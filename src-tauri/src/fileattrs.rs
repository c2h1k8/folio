//! The dates and attributes of files: looking them up and changing them, so that it can be undone.

use serde::{Deserialize, Serialize};
use std::fs::{self, FileTimes};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// What isn't given stays as it is. Times are milliseconds since 1970.
#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Attrs {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    modified: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    created: Option<i64>,
    /// Read-only; on a Mac, locked.
    #[serde(skip_serializing_if = "Option::is_none")]
    readonly: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hidden: Option<bool>,
    /// Windows only.
    #[serde(skip_serializing_if = "Option::is_none")]
    system: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    archive: Option<bool>,
}

/// The same for many items.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Change {
    #[serde(flatten)]
    to: Attrs,
    /// Moves both dates by this many milliseconds.
    shift: Option<i64>,
    /// Also everything in the folders.
    inside: bool,
}

#[derive(Serialize, Default)]
pub struct Changed {
    /// As it was, for undo.
    before: Vec<Attrs>,
    failed: Vec<String>,
}

fn ms(t: std::io::Result<SystemTime>) -> Option<i64> {
    let t = t.ok()?;
    Some(match t.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_millis() as i64,
        Err(e) => -(e.duration().as_millis() as i64),
    })
}

fn time(ms: i64) -> SystemTime {
    let d = Duration::from_millis(ms.unsigned_abs());
    if ms < 0 { UNIX_EPOCH - d } else { UNIX_EPOCH + d }
}

#[cfg(windows)]
mod bits {
    pub const READONLY: u32 = 0x1;
    pub const HIDDEN: u32 = 0x2;
    pub const SYSTEM: u32 = 0x4;
    pub const ARCHIVE: u32 = 0x20;
    pub fn of(m: &std::fs::Metadata) -> u32 {
        std::os::windows::fs::MetadataExt::file_attributes(m)
    }
}
#[cfg(target_os = "macos")]
mod bits {
    pub const READONLY: u32 = 0x2; // UF_IMMUTABLE
    pub const HIDDEN: u32 = 0x8000; // UF_HIDDEN
    pub const SYSTEM: u32 = 0;
    pub const ARCHIVE: u32 = 0;
    pub fn of(m: &std::fs::Metadata) -> u32 {
        std::os::macos::fs::MetadataExt::st_flags(m)
    }
}
#[cfg(not(any(windows, target_os = "macos")))]
mod bits {
    pub const READONLY: u32 = 0;
    pub const HIDDEN: u32 = 0;
    pub const SYSTEM: u32 = 0;
    pub const ARCHIVE: u32 = 0;
    pub fn of(_: &std::fs::Metadata) -> u32 {
        0
    }
}

fn get(path: &str) -> Result<Attrs, String> {
    let m = fs::metadata(path).map_err(|e| format!("{path}: {e}"))?;
    let f = bits::of(&m);
    let on = |bit: u32| (bit != 0).then_some(f & bit != 0);
    Ok(Attrs { path: path.into(), modified: ms(m.modified()), created: ms(m.created()), readonly: on(bits::READONLY), hidden: on(bits::HIDDEN), system: on(bits::SYSTEM), archive: on(bits::ARCHIVE) })
}

fn times(a: &Attrs) -> Option<FileTimes> {
    if a.modified.is_none() && a.created.is_none() {
        return None;
    }
    let mut t = FileTimes::new();
    #[cfg(any(windows, target_os = "macos"))]
    if let Some(c) = a.created {
        #[cfg(target_os = "macos")]
        use std::os::macos::fs::FileTimesExt;
        #[cfg(windows)]
        use std::os::windows::fs::FileTimesExt;
        t = t.set_created(time(c));
    }
    // (Last: on a Mac a modification date before the creation date moves that one too.)
    if let Some(m) = a.modified {
        t = t.set_modified(time(m));
    }
    Some(t)
}

/// The flags as they should be.
fn wanted(now: u32, a: &Attrs) -> u32 {
    let mut f = now;
    for (bit, to) in [(bits::READONLY, a.readonly), (bits::HIDDEN, a.hidden), (bits::SYSTEM, a.system), (bits::ARCHIVE, a.archive)] {
        match to {
            Some(true) => f |= bit,
            Some(false) => f &= !bit,
            None => {}
        }
    }
    f
}

#[cfg(windows)]
fn put(a: &Attrs) -> std::io::Result<()> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{FileBasicInfo, SetFileInformationByHandle, FILE_BASIC_INFO};
    // Read and write attributes (also of a read-only file), folders too.
    let f = fs::OpenOptions::new().access_mode(0x80 | 0x100).custom_flags(0x0200_0000).open(&a.path)?;
    if let Some(t) = times(a) {
        f.set_times(t)?;
    }
    let now = bits::of(&f.metadata()?);
    let to = wanted(now, a);
    if to != now {
        // Only those that can be set this way; none at all is written as "normal".
        let to = match to & (0x1 | 0x2 | 0x4 | 0x20 | 0x100 | 0x1000 | 0x2000 | 0x8_0000 | 0x10_0000) {
            0 => 0x80,
            n => n,
        };
        let info = FILE_BASIC_INFO { CreationTime: 0, LastAccessTime: 0, LastWriteTime: 0, ChangeTime: 0, FileAttributes: to };
        let ok = unsafe { SetFileInformationByHandle(f.as_raw_handle() as _, FileBasicInfo, &info as *const _ as _, std::mem::size_of::<FILE_BASIC_INFO>() as u32) };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn put(a: &Attrs) -> std::io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(Path::new(&a.path).as_os_str().as_bytes())?;
    let flags = |f: u32| if unsafe { libc::chflags(path.as_ptr(), f as _) } == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) };
    let now = bits::of(&fs::metadata(&a.path)?);
    let to = wanted(now, a);
    let times = times(a);
    // Nothing about a locked file can be changed.
    let mut is = now;
    if now & bits::READONLY != 0 && (to != now || times.is_some()) {
        is = now & !bits::READONLY;
        flags(is)?;
    }
    let done = times.map_or(Ok(()), |t| fs::File::open(&a.path)?.set_times(t));
    let to = if done.is_ok() { to } else { now };
    if to != is {
        flags(to)?;
    }
    done
}

#[cfg(not(any(windows, target_os = "macos")))]
fn put(a: &Attrs) -> std::io::Result<()> {
    times(a).map_or(Ok(()), |t| fs::File::open(&a.path)?.set_times(t))
}

fn put_all(items: Vec<Attrs>) -> Changed {
    let mut out = Changed::default();
    for a in items {
        let was = match get(&a.path) {
            Ok(w) => w,
            Err(e) => {
                out.failed.push(e);
                continue;
            }
        };
        // Both dates: setting one may move the other.
        let dates = a.modified.is_some() || a.created.is_some();
        let before = Attrs {
            path: a.path.clone(),
            modified: was.modified.filter(|_| dates),
            created: was.created.filter(|_| dates),
            readonly: was.readonly.filter(|_| a.readonly.is_some()),
            hidden: was.hidden.filter(|_| a.hidden.is_some()),
            system: was.system.filter(|_| a.system.is_some()),
            archive: was.archive.filter(|_| a.archive.is_some()),
        };
        match put(&a) {
            Ok(()) => out.before.push(before),
            Err(e) => {
                // Not half of it.
                let _ = put(&before);
                out.failed.push(format!("{}: {e}", a.path));
            }
        }
    }
    out
}

fn change(paths: Vec<String>, c: Change) -> Changed {
    let mut all = Vec::new();
    for p in paths {
        if c.inside && Path::new(&p).is_dir() {
            // Contents first: changing them touches the date of the folder. (Links are left alone.)
            let mut l: Vec<String> = jwalk::WalkDir::new(&p).skip_hidden(false).follow_links(false).into_iter().flatten().filter(|e| !e.file_type.is_symlink()).map(|e| e.path().to_string_lossy().into_owned()).collect();
            l.reverse();
            all.extend(l);
        } else {
            all.push(p);
        }
    }
    let mut seen = std::collections::HashSet::new();
    all.retain(|p| seen.insert(p.clone()));
    let items = all.into_iter().map(|path| {
        let mut a = Attrs { path, ..c.to.clone() };
        // On a folder, "read-only" means something else on Windows.
        if cfg!(windows) && a.readonly.is_some() && Path::new(&a.path).is_dir() {
            a.readonly = None;
        }
        if let (Some(by), Ok(was)) = (c.shift, get(&a.path)) {
            a.modified = was.modified.map(|t| t + by);
            a.created = was.created.map(|t| t + by);
        }
        a
    });
    put_all(items.collect())
}

async fn work<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn attrs_get(paths: Vec<String>) -> Result<Vec<Attrs>, String> {
    work(move || paths.iter().map(|p| get(p)).collect()).await?
}

/// Every item to its own dates and attributes; gives back what they were.
#[tauri::command]
pub async fn attrs_put(items: Vec<Attrs>) -> Result<Changed, String> {
    work(move || put_all(items)).await
}

#[tauri::command]
pub async fn attrs_change(paths: Vec<String>, change: Change) -> Result<Changed, String> {
    work(move || self::change(paths, change)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_and_attributes_change_and_come_back() {
        let d = std::env::temp_dir().join(format!("folio-attrs-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("sub")).unwrap();
        fs::write(d.join("a.txt"), "a").unwrap();
        fs::write(d.join("sub/b.txt"), "b").unwrap();
        let s = |p: &str| d.join(p).to_string_lossy().into_owned();
        let old = get(&s("a.txt")).unwrap();
        // Earlier than it was made, read-only and hidden, in one go.
        let to: Change = serde_json::from_str(r#"{"modified":1000000000000,"created":900000000000,"readonly":true,"hidden":true,"inside":true}"#).unwrap();
        let r = change(vec![s("")], to);
        assert!(r.failed.is_empty(), "{:?}", r.failed);
        assert_eq!(r.before.len(), 4);
        for p in ["a.txt", "sub/b.txt", "sub"] {
            let now = get(&s(p)).unwrap();
            assert_eq!((now.modified, now.created, now.hidden), (Some(1_000_000_000_000), Some(900_000_000_000), Some(true)), "{p}");
        }
        assert_eq!(get(&s("a.txt")).unwrap().readonly, Some(true));
        // Dates of a read-only file can still be moved.
        let m = change(vec![s("a.txt")], Change { shift: Some(-3_600_000), ..Default::default() });
        assert!(m.failed.is_empty(), "{:?}", m.failed);
        let now = get(&s("a.txt")).unwrap();
        assert_eq!((now.modified, now.created, now.readonly), (Some(999_996_400_000), Some(899_996_400_000), Some(true)));
        // Back, last change first.
        assert!(put_all(m.before).failed.is_empty());
        let again = put_all(r.before);
        assert!(again.failed.is_empty());
        assert_eq!(get(&s("a.txt")).unwrap(), old);
        assert_eq!(again.before.len(), 4);
        assert_eq!(put_all(vec![Attrs { path: s("none"), ..Default::default() }]).failed.len(), 1);
        fs::remove_dir_all(&d).unwrap();
    }
}
