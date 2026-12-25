//! Comparing two folders with everything inside them, and copying what is missing or newer from
//! one to the other. Names, sizes and dates are compared; files are not read (so cloud files
//! that are only online stay there while comparing).

use super::*;
use rayon::prelude::*;
use std::collections::BTreeMap;
use unicode_normalization::UnicodeNormalization;

/// FAT and SMB store times coarsely.
const TOLERANCE_MS: u64 = 2000;
/// Folders read at the same time: on a NAS most of the time is spent waiting.
const THREADS: usize = 8;

/// An item as seen from the first folder.
#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
enum Verdict {
    /// Only in the first folder.
    Only,
    /// Only in the second one.
    Other,
    Newer,
    Older,
    /// Same date but another size, or a file on one side and a folder on the other.
    Differ,
    /// A folder that couldn't be read.
    Error,
}

struct Diff {
    /// Index in `Compared::items` of the item directly in the compared folders.
    top: usize,
    state: Verdict,
    /// In the first folder (when it is there) and where it is or would be in the second.
    from: Option<PathBuf>,
    to: PathBuf,
    rel: String,
}

/// One item directly in the compared folders.
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    a: Option<String>,
    b: Option<String>,
    /// How the item itself differs (None: the same, or a folder on both sides).
    state: Option<Verdict>,
    /// For a folder on both sides: how many items inside differ, and a few of them.
    only: usize,
    other: usize,
    newer: usize,
    older: usize,
    differ: usize,
    errors: usize,
    examples: Vec<(String, Verdict)>,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Compared {
    items: Vec<Item>,
}

struct Found {
    path: PathBuf,
    meta: fs::Metadata,
}

/// Files the system leaves around, different everywhere and never worth copying.
fn junk(name: &str) -> bool {
    [".DS_Store", "Thumbs.db", "desktop.ini", "$RECYCLE.BIN", "System Volume Information", ".Spotlight-V100", ".Trashes", ".fseventsd"].iter().any(|j| j.eq_ignore_ascii_case(name))
}

/// Names that are one and the same to the file system: accents however they are stored, and any
/// case on Windows and macOS.
fn key(name: &str) -> String {
    let n: String = name.nfc().collect();
    if cfg!(any(windows, target_os = "macos")) { n.to_lowercase() } else { n }
}

fn read(dir: &Path) -> std::io::Result<BTreeMap<String, Found>> {
    let mut out = BTreeMap::new();
    for e in fs::read_dir(dir)? {
        let e = e?;
        let name = e.file_name().to_string_lossy().into_owned();
        if !junk(&name) {
            out.insert(key(&name), Found { path: e.path(), meta: e.metadata()? });
        }
    }
    Ok(out)
}

/// None: the same.
fn state(a: &Found, b: &Found) -> Option<Verdict> {
    let (ta, tb) = (a.meta.file_type(), b.meta.file_type());
    if ta.is_symlink() && tb.is_symlink() {
        return (fs::read_link(&a.path).ok() != fs::read_link(&b.path).ok()).then_some(Verdict::Differ);
    }
    if ta != tb {
        return Some(Verdict::Differ);
    }
    let (x, y) = (mtime(&a.meta), mtime(&b.meta));
    if x.abs_diff(y) < TOLERANCE_MS {
        (a.meta.len() != b.meta.len()).then_some(Verdict::Differ)
    } else if x > y {
        Some(Verdict::Newer)
    } else {
        Some(Verdict::Older)
    }
}

/// Folders on both sides still to compare.
struct Pair {
    top: Option<usize>,
    rel: String,
    a: PathBuf,
    b: PathBuf,
}

fn walk(run: &mut Run, a: &Path, b: &Path) -> R<(Vec<Item>, Vec<Diff>)> {
    let pool = rayon::ThreadPoolBuilder::new().num_threads(THREADS).build().map_err(|e| Stop::Fail(e.to_string()))?;
    let mut items: Vec<Item> = Vec::new();
    let mut diffs = Vec::new();
    run.scanning = true;
    let mut todo = vec![Pair { top: None, rel: String::new(), a: a.to_path_buf(), b: b.to_path_buf() }];
    while !todo.is_empty() {
        run.check()?;
        // From the end: deep folders first, so the list of what is left stays short.
        let batch = todo.split_off(todo.len().saturating_sub(THREADS * 4));
        let read: Vec<_> = pool.install(|| batch.into_par_iter().map(|p| (rayon::join(|| read(&p.a), || read(&p.b)), p)).collect());
        for ((la, lb), p) in read {
            let (la, mut lb) = match (la, lb) {
                (Ok(la), Ok(lb)) => (la, lb),
                (la, lb) => {
                    let Some(top) = p.top else {
                        // One of the compared folders themselves.
                        let (e, dir) = la.err().map(|e| (e, &p.a)).or(lb.err().map(|e| (e, &p.b))).unwrap();
                        return Err(io(dir)(e));
                    };
                    diffs.push(Diff { top, state: Verdict::Error, from: Some(p.a), to: p.b, rel: p.rel });
                    continue;
                }
            };
            run.done_files += (la.len() + lb.len()) as u64;
            run.current = p.a.to_string_lossy().into_owned();
            run.emit(false);
            let mut seen = |x: Option<Found>, y: Option<Found>| {
                let name = x.as_ref().or(y.as_ref()).unwrap().path.file_name().unwrap().to_os_string();
                let top = p.top.unwrap_or_else(|| {
                    let s = |f: &Option<Found>| f.as_ref().map(|f| f.path.to_string_lossy().into_owned());
                    items.push(Item { a: s(&x), b: s(&y), ..Default::default() });
                    items.len() - 1
                });
                let shown = name.to_string_lossy();
                let rel = if p.top.is_none() { String::new() } else if p.rel.is_empty() { shown.into_owned() } else { format!("{}/{shown}", p.rel) };
                let state = match (&x, &y) {
                    (Some(x), Some(y)) if x.meta.is_dir() && y.meta.is_dir() => {
                        todo.push(Pair { top: Some(top), rel, a: x.path.clone(), b: y.path.clone() });
                        return;
                    }
                    (Some(x), Some(y)) => state(x, y),
                    (Some(_), None) => Some(Verdict::Only),
                    _ => Some(Verdict::Other),
                };
                if let Some(state) = state {
                    diffs.push(Diff { top, state, from: x.map(|x| x.path), to: y.map(|y| y.path).unwrap_or_else(|| p.b.join(&name)), rel });
                }
            };
            for (k, x) in la {
                let y = lb.remove(&k);
                seen(Some(x), y);
            }
            for y in lb.into_values() {
                seen(None, Some(y));
            }
        }
    }
    Ok((items, diffs))
}

fn compare(run: &mut Run, a: &Path, b: &Path) -> R<Compared> {
    let (mut items, diffs) = walk(run, a, b)?;
    for d in diffs {
        let it = &mut items[d.top];
        if d.rel.is_empty() && d.state != Verdict::Error {
            it.state = Some(d.state);
            continue;
        }
        match d.state {
            Verdict::Only => it.only += 1,
            Verdict::Other => it.other += 1,
            Verdict::Newer => it.newer += 1,
            Verdict::Older => it.older += 1,
            Verdict::Differ => it.differ += 1,
            Verdict::Error => it.errors += 1,
        }
        if it.examples.len() < 6 {
            it.examples.push((d.rel, d.state));
        }
    }
    Ok(Compared { items })
}

/// Copies what is missing or older in `b` from `a`. Compared afresh, so nothing that changed
/// since the comparison on screen is overwritten by mistake.
fn sync(run: &mut Run, a: &Path, b: &Path) -> R<()> {
    let (_, diffs) = walk(run, a, b)?;
    let pairs: Vec<_> = diffs.into_iter().filter(|d| matches!(d.state, Verdict::Only | Verdict::Newer)).filter_map(|d| Some((d.from?, d.to))).collect();
    run.scanning = false;
    run.done_files = 0;
    run.copy_pairs(&pairs)
}

fn both(a: String, b: String) -> Result<(PathBuf, PathBuf), String> {
    let (a, b) = (PathBuf::from(a), PathBuf::from(b));
    if crate::casing::same_dir(&a, &b) {
        return Err("左右で同じフォルダを開いています".into());
    }
    for p in [&a, &b] {
        if !p.is_dir() {
            return Err(format!("フォルダが見つかりません: {}", p.display()));
        }
    }
    Ok((a, b))
}

/// Compares two folders, subfolders included. The result comes with "job-done".
#[tauri::command(async)]
pub fn job_compare(app: AppHandle, jobs: State<Jobs>, a: String, b: String) -> Result<u64, String> {
    let (a, b) = both(a, b)?;
    Ok(spawn(app, &jobs, false, Choice::Skip, move |run| {
        run.out.compared = Some(compare(run, &a, &b)?);
        Ok(())
    }))
}

/// One-way sync of `a` to `b`, subfolders included. Nothing is deleted in `b`; replaced files go
/// to the trash.
#[tauri::command(async)]
pub fn job_sync(app: AppHandle, jobs: State<Jobs>, a: String, b: String) -> Result<u64, String> {
    let (a, b) = both(a, b)?;
    if crate::casing::is_within(&a, &b) || crate::casing::is_within(&b, &a) {
        return Err("片方がもう片方の中にあるフォルダは同期できません".into());
    }
    Ok(spawn(app, &jobs, false, Choice::Newer, move |run| sync(run, &a, &b)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(p: PathBuf, text: &str, secs: u64) {
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, text).unwrap();
        fs::File::options().write(true).open(&p).unwrap().set_modified(UNIX_EPOCH + Duration::from_secs(secs)).unwrap();
    }
    fn run() -> Run {
        Run::new(None, 1, Arc::new(Ctl::default()), false, Choice::Newer)
    }

    #[test]
    fn compares_and_syncs_deep() {
        let d = std::env::temp_dir().join(format!("folio-compare-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        let (a, b) = (d.join("a"), d.join("b"));
        const T: u64 = 1_700_000_000;
        for r in [&a, &b] {
            write(r.join("same/x/1.txt"), "1", T);
            write(r.join("same.txt"), "1", T);
        }
        write(b.join("same/.DS_Store"), "junk", T);
        write(a.join("same/x/coarse.txt"), "1", T);
        write(b.join("same/x/coarse.txt"), "1", T + 1);
        write(a.join("deep/x/y/only.txt"), "1", T);
        write(a.join("deep/x/newer.txt"), "new", T + 100);
        write(b.join("deep/x/newer.txt"), "old", T);
        write(a.join("deep/older.txt"), "old", T);
        write(b.join("deep/older.txt"), "new", T + 100);
        write(b.join("deep/other.txt"), "1", T);
        write(a.join("clash"), "a file", T + 100);
        write(b.join("clash/in.txt"), "a folder", T);
        write(a.join("top.txt"), "1", T);

        let c = compare(&mut run(), &a, &b).unwrap();
        let get = |n: &str| c.items.iter().find(|i| i.a.as_deref().or(i.b.as_deref()).unwrap().ends_with(n)).unwrap().clone();
        let (same, deep) = (get("same"), get("deep"));
        assert_eq!((same.state, same.examples.len()), (None, 0));
        assert_eq!(get("same.txt").state, None);
        assert_eq!((deep.state, deep.only, deep.newer, deep.older, deep.other, deep.differ), (None, 1, 1, 1, 1, 0));
        assert_eq!(get("clash").state, Some(Verdict::Differ));
        assert_eq!(get("top.txt").state, Some(Verdict::Only));

        // Only copies whole new files here: replacing would use the real trash.
        fs::remove_file(b.join("deep/x/newer.txt")).unwrap();
        let mut r = run();
        sync(&mut r, &a, &b).unwrap();
        assert_eq!(r.out.created.len(), 3);
        let text = |p: &str| fs::read_to_string(b.join(p)).unwrap();
        assert_eq!((text("deep/x/y/only.txt"), text("deep/x/newer.txt"), text("deep/older.txt")), ("1".into(), "new".into(), "new".into()));
        assert!(b.join("clash/in.txt").exists() && b.join("deep/other.txt").exists());
        // Copied files keep their date: comparing again finds nothing left to copy.
        let c = compare(&mut run(), &a, &b).unwrap();
        assert!(c.items.iter().all(|i| i.only + i.newer == 0 && !matches!(i.state, Some(Verdict::Only | Verdict::Newer))));
        fs::remove_dir_all(&d).ok();
    }
}
