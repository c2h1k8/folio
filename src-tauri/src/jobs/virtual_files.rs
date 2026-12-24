//! Pasting "virtual" files: ones with no path on this computer, only a list of names and a way
//! to ask for each one's contents (files copied in a Remote Desktop session, Outlook
//! attachments, items inside a zip open in Explorer, a phone…). They are read from the
//! clipboard straight into the folder, as a job like any other copy.

use super::*;

/// One file or folder in the list on the clipboard.
pub struct Item {
    /// Relative path with "\" between folders, as given by the program that copied.
    pub path: String,
    pub is_dir: bool,
    pub size: Option<u64>,
    /// Milliseconds since the epoch.
    pub modified: Option<u64>,
}

type Sink<'a> = dyn FnMut(&[u8]) -> R<()> + 'a;
/// Hands the contents of item n to the sink, piece by piece.
pub(super) type Reader<'a> = dyn FnMut(usize, &mut Sink) -> R<()> + 'a;

/// The names come from another program, maybe from another computer: they must never lead
/// outside the destination folder.
fn parts(path: &str) -> R<Vec<String>> {
    let parts: Vec<String> = path
        .split(['\\', '/'])
        .map(|p| {
            let clean: String = p.chars().map(|c| if c.is_control() || ":*?\"<>|".contains(c) { '_' } else { c }).collect();
            // Windows drops dots and spaces at the end, which would also turn ".. " into "..".
            clean.trim_end_matches(['.', ' ']).to_string()
        })
        .collect();
    if parts.iter().any(|p| p.is_empty()) {
        return Err(Stop::Fail(format!("使用できない名前です: {path}")));
    }
    Ok(parts)
}

/// Where a folder of the list ended up.
#[derive(Clone)]
struct Folder {
    /// None: skipped, with everything in it.
    path: Option<PathBuf>,
    /// Made by this job (so undoing it undoes what is inside too).
    new: bool,
}

pub(super) fn paste(run: &mut Run, dest: &Path, items: &[Item], read: &mut Reader) -> R<()> {
    // All names are checked before anything is written.
    let names = items.iter().map(|i| parts(&i.path)).collect::<R<Vec<_>>>()?;
    let mut folders: HashMap<String, Folder> = HashMap::new();
    folders.insert(String::new(), Folder { path: Some(dest.to_path_buf()), new: false });
    for (i, (item, names)) in items.iter().zip(&names).enumerate() {
        run.check()?;
        let (name, above) = names.split_last().unwrap();
        let mut parent = folders[""].clone();
        // Folders are not always listed on their own: made as needed.
        let dirs = if item.is_dir { &names[..] } else { above };
        for n in 1..=dirs.len() {
            let key = dirs[..n].join("\\").to_lowercase();
            if !folders.contains_key(&key) {
                let made = folder(run, &parent, &dirs[n - 1], item)?;
                folders.insert(key.clone(), made);
            }
            parent = folders[&key].clone();
        }
        if !item.is_dir {
            file(run, &parent, name, item, &mut |sink| read(i, sink))?;
        }
    }
    Ok(())
}

fn created(run: &mut Run, parent: &Folder, path: &Path) {
    if !parent.new {
        run.out.created.push(path.to_string_lossy().into_owned());
    }
}

fn folder(run: &mut Run, parent: &Folder, name: &str, item: &Item) -> R<Folder> {
    let Some(dir) = &parent.path else { return Ok(parent.clone()) };
    let mut to = dir.join(name);
    if let Ok(there) = fs::symlink_metadata(&to) {
        match run.decide(Path::new(&item.path), &to, true, 0, item.modified.unwrap_or(0))? {
            Choice::Skip => {
                run.out.skipped += 1;
                return Ok(Folder { path: None, new: false });
            }
            Choice::KeepBoth | Choice::Ask => to = unique_target(dir, name.as_ref()),
            _ if there.is_dir() => return Ok(Folder { path: Some(to), new: false }),
            _ => replace(run, &to)?,
        }
    }
    fs::create_dir(&to).map_err(io(&to))?;
    created(run, parent, &to);
    Ok(Folder { path: Some(to), new: true })
}

fn replace(run: &mut Run, to: &Path) -> R<()> {
    trash::delete(to).map_err(|e| Stop::Fail(format!("{}: {e}", to.display())))?;
    run.out.replaced += 1;
    Ok(())
}

fn file(run: &mut Run, parent: &Folder, name: &str, item: &Item, read: &mut dyn FnMut(&mut Sink) -> R<()>) -> R<()> {
    let size = item.size.unwrap_or(0);
    let skip = |run: &mut Run| {
        run.done_bytes += size;
        run.done_files += 1;
    };
    let Some(dir) = &parent.path else {
        skip(run);
        return Ok(());
    };
    run.current = item.path.clone();
    run.emit(false);
    let mut to = dir.join(name);
    let mut replacing = false;
    if let Ok(there) = fs::symlink_metadata(&to) {
        let choice = run.decide(Path::new(&item.path), &to, false, size, item.modified.unwrap_or(0))?;
        if choice == Choice::Skip || (choice == Choice::Newer && item.modified.unwrap_or(0) <= mtime(&there)) {
            run.out.skipped += 1;
            skip(run);
            return Ok(());
        }
        if matches!(choice, Choice::KeepBoth | Choice::Ask) {
            to = unique_target(dir, name.as_ref());
        } else {
            replacing = true;
        }
    }
    // Written under another name first: a connection lost halfway leaves no broken file, and
    // the file being replaced stays until the new one is complete.
    let tmp = to.with_file_name(format!(".{}.folio-part", to.file_name().unwrap().to_string_lossy()));
    let result = (|| -> R<()> {
        let mut out = fs::File::create(&tmp).map_err(io(&to))?;
        let mut got = 0u64;
        read(&mut |bytes| {
            run.check()?;
            out.write_all(bytes).map_err(io(&to))?;
            got += bytes.len() as u64;
            run.done_bytes += bytes.len() as u64;
            run.total_bytes = run.total_bytes.max(run.done_bytes);
            run.emit(false);
            Ok(())
        })?;
        if got < size {
            return Err(Stop::Fail(format!("{}: 途中までしか受け取れませんでした", item.path)));
        }
        if let Some(ms) = item.modified {
            let _ = out.set_modified(UNIX_EPOCH + Duration::from_millis(ms));
        }
        drop(out);
        if replacing {
            replace(run, &to)?;
        }
        fs::rename(&tmp, &to).map_err(io(&to))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
        return result;
    }
    run.done_files += 1;
    created(run, parent, &to);
    Ok(())
}

/// Pastes the virtual files on the clipboard into the folder `dest`.
#[tauri::command]
pub fn job_paste_virtual(app: AppHandle, jobs: State<Jobs>, dest: String, policy: Choice) -> Result<u64, String> {
    let dest = PathBuf::from(&dest);
    if !dest.is_dir() {
        return Err(format!("コピー先が見つかりません: {}", dest.display()));
    }
    Ok(spawn(app, &jobs, false, policy, move |run| {
        #[cfg(windows)]
        {
            win::with_clipboard(|items, read| {
                run.total_bytes = items.iter().filter_map(|i| i.size).sum();
                run.total_files = items.iter().filter(|i| !i.is_dir).count() as u64;
                paste(run, &dest, items, read)
            })
        }
        #[cfg(not(windows))]
        {
            let _ = (run, &dest);
            Err(Stop::Fail("この OS では使えません".into()))
        }
    }))
}

#[cfg(windows)]
pub(super) mod win {
    use super::*;
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::{FILETIME, HGLOBAL};
    use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_DIRECTORY;
    use windows::Win32::System::Com::StructuredStorage::{CreateILockBytesOnHGlobal, GetHGlobalFromILockBytes, StgCreateDocfileOnILockBytes};
    use windows::Win32::System::Com::{
        IDataObject, IStream, DVASPECT_CONTENT, FORMATETC, STATFLAG_NONAME, STATSTG, STGMEDIUM, STGM_CREATE, STGM_READWRITE, STGM_SHARE_EXCLUSIVE, STREAM_SEEK_SET,
        TYMED_HGLOBAL, TYMED_ISTORAGE, TYMED_ISTREAM,
    };
    use windows::Win32::System::DataExchange::RegisterClipboardFormatW;
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
    use windows::Win32::System::Ole::{OleGetClipboard, OleInitialize, OleUninitialize, ReleaseStgMedium};
    use windows::Win32::UI::Shell::{FD_ATTRIBUTES, FD_FILESIZE, FD_WRITESTIME, FILEDESCRIPTORW};

    struct Ole;
    impl Drop for Ole {
        fn drop(&mut self) {
            unsafe { OleUninitialize() }
        }
    }

    struct Medium(STGMEDIUM);
    impl Drop for Medium {
        fn drop(&mut self) {
            unsafe { ReleaseStgMedium(&mut self.0) }
        }
    }

    fn fail(what: &str) -> impl Fn(windows::core::Error) -> Stop + '_ {
        move |e| Stop::Fail(format!("{what}: {}", e.message()))
    }

    fn get(data: &IDataObject, format: &str, index: i32, tymed: u32) -> windows::core::Result<Medium> {
        let name = HSTRING::from(format);
        let fmt = FORMATETC {
            cfFormat: unsafe { RegisterClipboardFormatW(PCWSTR(name.as_ptr())) } as u16,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: index,
            tymed,
        };
        unsafe { data.GetData(&fmt) }.map(Medium)
    }

    /// Runs `f` on the bytes of a global memory block.
    fn global<T>(h: HGLOBAL, f: impl FnOnce(&[u8]) -> T) -> Option<T> {
        unsafe {
            let p = GlobalLock(h) as *const u8;
            if p.is_null() {
                return None;
            }
            let out = f(std::slice::from_raw_parts(p, GlobalSize(h)));
            let _ = GlobalUnlock(h);
            Some(out)
        }
    }

    /// 100 ns since 1601 → ms since 1970.
    fn millis(t: FILETIME) -> Option<u64> {
        let t = ((t.dwHighDateTime as u64) << 32) | t.dwLowDateTime as u64;
        (t / 10_000).checked_sub(11_644_473_600_000)
    }

    /// FILEGROUPDESCRIPTORW: a count, then that many FILEDESCRIPTORW.
    fn list(bytes: &[u8]) -> Vec<Item> {
        let Some(n) = bytes.get(..4) else { return Vec::new() };
        let n = u32::from_le_bytes(n.try_into().unwrap()) as usize;
        let one = std::mem::size_of::<FILEDESCRIPTORW>();
        bytes[4..]
            .chunks_exact(one)
            .take(n)
            .map(|c| {
                let d = unsafe { std::ptr::read_unaligned(c.as_ptr() as *const FILEDESCRIPTORW) };
                let (flags, attrs, name) = (d.dwFlags as i32, d.dwFileAttributes, d.cFileName);
                let is_dir = flags & FD_ATTRIBUTES.0 != 0 && attrs & FILE_ATTRIBUTE_DIRECTORY.0 != 0;
                let len = name.iter().position(|c| *c == 0).unwrap_or(name.len());
                Item {
                    path: String::from_utf16_lossy(&name[..len]).trim_end_matches('\\').to_string(),
                    is_dir,
                    size: (!is_dir && flags & FD_FILESIZE.0 != 0).then(|| ((d.nFileSizeHigh as u64) << 32) | d.nFileSizeLow as u64),
                    modified: if flags & FD_WRITESTIME.0 != 0 { millis(d.ftLastWriteTime) } else { None },
                }
            })
            .collect()
    }

    fn stream(s: &IStream, name: &str, sink: &mut Sink) -> R<()> {
        // Some programs hand out a stream left at its end.
        let _ = unsafe { s.Seek(0, STREAM_SEEK_SET, None) };
        let mut buf = vec![0u8; 256 << 10];
        loop {
            let mut n = 0u32;
            unsafe { s.Read(buf.as_mut_ptr() as *mut _, buf.len() as u32, Some(&mut n)) }.ok().map_err(fail(name))?;
            if n == 0 {
                return Ok(());
            }
            sink(&buf[..n as usize])?;
        }
    }

    fn contents(data: &IDataObject, index: usize, item: &Item, sink: &mut Sink) -> R<()> {
        let name = item.path.as_str();
        let any = (TYMED_ISTREAM.0 | TYMED_HGLOBAL.0 | TYMED_ISTORAGE.0) as u32;
        let m = get(data, "FileContents", index as i32, any).map_err(fail(name))?;
        let none = || Stop::Fail(format!("{name}: 中身を受け取れませんでした"));
        unsafe {
            if m.0.tymed == TYMED_ISTREAM.0 as u32 {
                stream(m.0.u.pstm.as_ref().ok_or_else(none)?, name, sink)
            } else if m.0.tymed == TYMED_HGLOBAL.0 as u32 {
                // The block may be longer than the file.
                global(m.0.u.hGlobal, |b| sink(&b[..item.size.map_or(b.len(), |s| b.len().min(s as usize))])).unwrap_or_else(|| Err(none()))
            } else if m.0.tymed == TYMED_ISTORAGE.0 as u32 {
                // An Outlook message: a compound file, put together in memory.
                let from = m.0.u.pstg.as_ref().ok_or_else(none)?;
                let bytes = CreateILockBytesOnHGlobal(None, true).map_err(fail(name))?;
                let to = StgCreateDocfileOnILockBytes(&bytes, STGM_CREATE | STGM_READWRITE | STGM_SHARE_EXCLUSIVE, 0).map_err(fail(name))?;
                from.CopyTo(None, None, &to).map_err(fail(name))?;
                drop(to);
                let _ = bytes.Flush();
                let mut st = STATSTG::default();
                bytes.Stat(&mut st, STATFLAG_NONAME.0 as u32).map_err(fail(name))?;
                let h = GetHGlobalFromILockBytes(&bytes).map_err(fail(name))?;
                global(h, |b| sink(&b[..b.len().min(st.cbSize as usize)])).unwrap_or_else(|| Err(none()))
            } else {
                Err(none())
            }
        }
    }

    pub fn with_clipboard(f: impl FnOnce(&[Item], &mut Reader) -> R<()>) -> R<()> {
        const WHAT: &str = "クリップボードを読めません";
        unsafe { OleInitialize(None) }.map_err(fail(WHAT))?;
        let _ole = Ole; // dropped after everything obtained from the clipboard
        let mut tries = 0;
        let data = loop {
            // Another program may have the clipboard open for a moment.
            match unsafe { OleGetClipboard() } {
                Ok(d) => break d,
                Err(_) if tries < 10 => tries += 1,
                Err(e) => return Err(fail(WHAT)(e)),
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        let m = get(&data, "FileGroupDescriptorW", -1, TYMED_HGLOBAL.0 as u32).map_err(fail(WHAT))?;
        let items = global(unsafe { m.0.u.hGlobal }, list).unwrap_or_default();
        drop(m);
        if items.is_empty() {
            return Err(Stop::Fail("クリップボードにファイルがありません".into()));
        }
        f(&items, &mut |i, sink| contents(&data, i, &items[i], sink))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("folio-virtual-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }
    fn dir(path: &str) -> Item {
        Item { path: path.into(), is_dir: true, size: None, modified: None }
    }
    fn doc(path: &str, size: u64) -> Item {
        Item { path: path.into(), is_dir: false, size: Some(size), modified: Some(1_700_000_000_000) }
    }
    fn go(d: &Path, policy: Choice, items: &[Item]) -> (Run, R<()>) {
        let mut run = Run::new(None, 1, Arc::new(Ctl::default()), false, policy);
        let r = paste(&mut run, d, items, &mut |i, sink| {
            sink(b"ab")?;
            sink(format!("{i}").as_bytes())
        });
        (run, r)
    }

    #[test]
    fn makes_folders_and_files() {
        let d = temp("tree");
        let (run, r) = go(&d, Choice::Ask, &[dir("A"), dir("A\\B"), doc("A\\B\\x.txt", 3), doc("Not listed\\y.txt", 3), doc("z.txt", 3)]);
        r.unwrap();
        assert_eq!(fs::read_to_string(d.join("A/B/x.txt")).unwrap(), "ab2");
        assert_eq!(fs::read_to_string(d.join("Not listed/y.txt")).unwrap(), "ab3");
        assert_eq!(mtime(&fs::metadata(d.join("z.txt")).unwrap()), 1_700_000_000_000);
        assert_eq!((run.done_files, run.done_bytes), (3, 9));
        // Undo needs only the outermost new items.
        let p = |n: &str| d.join(n).to_string_lossy().into_owned();
        assert_eq!(run.out.created, [p("A"), p("Not listed"), p("z.txt")]);
        fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn existing_items() {
        let d = temp("clash");
        fs::create_dir(d.join("A")).unwrap();
        fs::write(d.join("A/x.txt"), "old").unwrap();
        let items = [dir("A"), doc("A\\x.txt", 3), doc("A\\new.txt", 3)];
        // The existing one is newer: kept; the folder is merged, so undo takes only the new file.
        let (run, r) = go(&d, Choice::Newer, &items);
        r.unwrap();
        assert_eq!(fs::read_to_string(d.join("A/x.txt")).unwrap(), "old");
        assert_eq!(run.out.created, [d.join("A").join("new.txt").to_string_lossy().into_owned()]);
        assert_eq!(run.out.skipped, 1);
        // A skipped folder takes everything in it along.
        let (run, r) = go(&d, Choice::Skip, &items);
        r.unwrap();
        assert!(run.out.created.is_empty());
        let (_, r) = go(&d, Choice::KeepBoth, &items);
        r.unwrap();
        assert_eq!(fs::read_to_string(d.join("A 2/x.txt")).unwrap(), "ab1");
        fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn never_leaves_the_folder() {
        let d = temp("escape");
        for bad in ["..\\x.txt", "A\\..\\..\\x.txt", "\\x.txt", "A\\.. \\x.txt", "../x.txt", ""] {
            let (run, r) = go(&d, Choice::Ask, &[doc("fine.txt", 3), doc(bad, 3)]);
            assert!(matches!(r, Err(Stop::Fail(_))), "{bad}");
            assert!(run.out.created.is_empty());
        }
        go(&d, Choice::Ask, &[doc("C:x.txt", 3)]).1.unwrap();
        assert!(d.join("C_x.txt").exists());
        fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn cut_short_leaves_nothing() {
        let d = temp("short");
        let (_, r) = go(&d, Choice::Ask, &[doc("x.txt", 100)]);
        assert!(matches!(r, Err(Stop::Fail(_))));
        assert_eq!(fs::read_dir(&d).unwrap().count(), 0);
        fs::remove_dir_all(&d).ok();
    }
}
