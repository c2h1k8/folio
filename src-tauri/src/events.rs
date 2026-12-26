//! What Folio did to files (events.jsonl, one line each), to tell where a file came from.

use crate::tagstore::key;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// Also a rename.
    Move,
    Copy,
    /// Made by Folio; `from` says how ("新規フォルダ", "展開"…).
    Create,
    Trash,
    Untrash,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Event {
    /// Milliseconds since the Unix epoch.
    at: u64,
    kind: Kind,
    from: String,
    to: String,
}

/// Beyond this many the oldest are dropped (when Folio starts).
const MAX: usize = 50_000;
static LOG: Mutex<Option<Vec<Event>>> = Mutex::new(None);

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn load(dir: &Path) -> Vec<Event> {
    let file = dir.join("events.jsonl");
    // (A line cut short by a crash is left out.)
    let mut list: Vec<Event> = std::fs::read(&file)
        .map(|b| String::from_utf8_lossy(&b).lines().filter_map(|l| serde_json::from_str(l).ok()).collect())
        .unwrap_or_default();
    if list.len() > MAX {
        list.drain(..list.len() - MAX * 4 / 5);
        let tmp = dir.join("events.jsonl.tmp");
        if std::fs::write(&tmp, lines(&list)).is_ok() {
            let _ = std::fs::rename(&tmp, &file);
        }
    }
    list
}

fn lines(list: &[Event]) -> String {
    list.iter().filter_map(|e| serde_json::to_string(e).ok()).map(|l| l + "\n").collect()
}

/// Notes what was done. Never fails the operation itself.
pub fn record(kind: Kind, pairs: &[(String, String)]) {
    let Some(dir) = crate::persist::dir().filter(|_| !pairs.is_empty()) else { return };
    let mut guard = LOG.lock().unwrap_or_else(|e| e.into_inner());
    let log = guard.get_or_insert_with(|| load(dir));
    let at = now();
    let new: Vec<Event> = pairs.iter().map(|(from, to)| Event { at, kind, from: from.clone(), to: to.clone() }).collect();
    let r = std::fs::create_dir_all(dir)
        .and_then(|_| std::fs::OpenOptions::new().create(true).append(true).open(dir.join("events.jsonl")))
        // (Starts on a line of its own, whatever a crash left behind; empty lines are skipped.)
        .and_then(|mut f| f.write_all(format!("\n{}", lines(&new)).as_bytes()));
    if let Err(e) = r {
        eprintln!("events: {e}");
    }
    log.extend(new);
}

fn with<T>(f: impl FnOnce(&[Event]) -> T) -> T {
    let mut guard = LOG.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        *guard = crate::persist::dir().map(load);
    }
    f(guard.as_deref().unwrap_or_default())
}

/// `path` as seen from `base`: Some("") when it is `base`, Some("/x") when it is inside.
fn below<'a>(path: &'a str, base: &str) -> Option<&'a str> {
    if key(path) == key(base) {
        return Some("");
    }
    path.char_indices()
        .filter(|(i, c)| *i > 0 && matches!(c, '\\' | '/'))
        .find(|(i, _)| key(&path[..*i]) == key(base))
        .map(|(i, _)| &path[i..])
}

fn join(base: &str, rest: &str) -> String {
    if rest.is_empty() { base.to_string() } else { format!("{}{rest}", base.trim_end_matches(['\\', '/'])) }
}

/// Goes back from `path` to where the file started. Returns the steps, newest first, and the
/// copies made of it on the way (event number, path). `born`: when the file was created.
fn trace(log: &[Event], path: &str, born: u64) -> (Vec<Event>, Vec<(usize, String)>) {
    let mut cur = path.to_string();
    let mut steps: Vec<Event> = Vec::new();
    let mut copies = Vec::new();
    let mut in_trash = 0;
    let mut copied = false;
    for (n, e) in log.iter().enumerate().rev() {
        let came = below(&cur, &e.to).map(str::to_string);
        let left = below(&cur, &e.from).map(str::to_string);
        // It came along with a folder: only if it was there by then (not put in later).
        let later = |rest: &str| !rest.is_empty() && !copied && born > e.at + 2000;
        match e.kind {
            Kind::Untrash if came.is_some() => in_trash += 1,
            Kind::Trash if left.is_some() => {
                // What was here went to the trash and never came back: ours is another file.
                if in_trash == 0 {
                    break;
                }
                in_trash -= 1;
            }
            Kind::Move | Kind::Copy if came.is_some() => {
                let rest = came.unwrap_or_default();
                if later(&rest) {
                    break;
                }
                let step = Event { from: join(&e.from, &rest), to: cur, ..e.clone() };
                cur = step.from.clone();
                copied |= e.kind == Kind::Copy;
                // Moved and moved back (undone): as if nothing happened.
                match steps.last() {
                    Some(s) if s.kind == Kind::Move && e.kind == Kind::Move && s.to == step.from => {
                        steps.pop();
                    }
                    _ => steps.push(step),
                }
            }
            Kind::Move if left.is_some() => break,
            Kind::Copy if left.is_some() => copies.push((n, join(&e.to, &left.unwrap_or_default()))),
            Kind::Create if came.as_deref() == Some("") => {
                steps.push(e.clone());
                break;
            }
            _ => {}
        }
    }
    (steps, copies)
}

/// Where something that was at `path` after event `n` is now; None: in the trash.
fn follow(log: &[Event], n: usize, path: String) -> Option<String> {
    let mut cur = Some(path.clone());
    let mut trashed = path;
    for e in &log[n + 1..] {
        match (&cur, e.kind) {
            (Some(c), Kind::Move) => {
                if let Some(rest) = below(c, &e.from) {
                    cur = Some(join(&e.to, rest));
                }
            }
            (Some(c), Kind::Trash) if below(c, &e.from).is_some() => {
                trashed = c.clone();
                cur = None;
            }
            (None, Kind::Untrash) if below(&trashed, &e.to).is_some() => cur = Some(trashed.clone()),
            _ => {}
        }
    }
    cur
}

#[derive(Serialize)]
pub struct Origin {
    /// Newest first.
    steps: Vec<Event>,
    /// Copies of it that are still there.
    copies: Vec<String>,
    /// The address it was downloaded from, and the page the link was on.
    url: Option<String>,
    page: Option<String>,
}

#[tauri::command]
pub async fn origin(path: String) -> Result<Origin, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let born = std::fs::symlink_metadata(&path)
            .and_then(|m| m.created())
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let (steps, mut copies) = with(|log| {
            let (steps, copies) = trace(log, &path, born);
            let now: Vec<String> = copies.into_iter().filter_map(|(n, p)| follow(log, n, p)).collect();
            (steps, now)
        });
        let mut seen = std::collections::HashSet::from([key(&path)]);
        copies.retain(|p| seen.insert(key(p)));
        copies.truncate(20);
        copies.retain(|p| Path::new(p).exists());
        let mut web = web_source(Path::new(&path)).into_iter().filter(|u| u.starts_with("https://") || u.starts_with("http://"));
        Origin { steps, copies, url: web.next(), page: web.next() }
    })
    .await
    .map_err(|e| e.to_string())
}

/// Something was made by Folio (a new folder, an extracted archive…).
#[tauri::command]
pub fn note_created(paths: Vec<String>, how: String) {
    record(Kind::Create, &paths.into_iter().map(|p| (how.clone(), p)).collect::<Vec<_>>());
}

/// Names in `dir` that Folio itself changed since `since`: no news to the user.
#[tauri::command]
pub fn own_changes(dir: String, since: u64) -> Vec<String> {
    with(|log| own(log, &dir, since))
}

fn own(log: &[Event], dir: &str, since: u64) -> Vec<String> {
    log.iter()
        .rev()
        .take_while(|e| e.at >= since)
        .flat_map(|e| [&e.from, &e.to])
        .filter_map(|p| below(p, dir))
        .filter_map(|rest| rest.split(['\\', '/']).find(|s| !s.is_empty()))
        .map(str::to_string)
        .collect()
}

/// The addresses the system noted when the file was downloaded: the file's own, then the page's.
#[cfg(target_os = "macos")]
fn web_source(path: &Path) -> Vec<String> {
    let Ok(Some(raw)) = xattr::get(path, "com.apple.metadata:kMDItemWhereFroms") else { return Vec::new() };
    let Ok(v) = plist::Value::from_reader(std::io::Cursor::new(raw)) else { return Vec::new() };
    v.into_array().unwrap_or_default().into_iter().filter_map(|x| x.into_string()).collect()
}

#[cfg(windows)]
fn web_source(path: &Path) -> Vec<String> {
    let mut stream = path.as_os_str().to_os_string();
    stream.push(":Zone.Identifier");
    std::fs::read(stream).map(|b| zone_urls(&String::from_utf8_lossy(&b))).unwrap_or_default()
}

#[cfg(not(any(target_os = "macos", windows)))]
fn web_source(_path: &Path) -> Vec<String> {
    Vec::new()
}

#[cfg(any(windows, test))]
fn zone_urls(text: &str) -> Vec<String> {
    let get = |name: &str| text.lines().find_map(|l| l.trim().strip_prefix(name).map(str::to_string));
    [get("HostUrl="), get("ReferrerUrl=")].into_iter().flatten().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn log(list: &[(Kind, &str, &str)]) -> Vec<Event> {
        list.iter().enumerate().map(|(i, (kind, from, to))| Event { at: (i as u64 + 1) * 10_000, kind: *kind, from: from.to_string(), to: to.to_string() }).collect()
    }
    fn froms(l: &[Event], path: &str, born: u64) -> Vec<String> {
        trace(l, path, born).0.into_iter().map(|e| e.from).collect()
    }

    #[test]
    fn goes_back_through_moves_and_copies() {
        use Kind::*;
        let l = log(&[
            (Move, "/dl/a.pdf", "/work/a.pdf"),
            (Move, "/work/a.pdf", "/work/請求書.pdf"),
            (Copy, "/work/請求書.pdf", "/bak/請求書.pdf"),
            (Move, "/work", "/job"),
            (Move, "/bak/請求書.pdf", "/bak/old.pdf"),
        ]);
        assert_eq!(froms(&l, "/job/請求書.pdf", 0), ["/work/請求書.pdf", "/work/a.pdf", "/dl/a.pdf"]);
        assert_eq!(froms(&l, "/bak/old.pdf", 30_000), ["/bak/請求書.pdf", "/work/請求書.pdf", "/work/a.pdf", "/dl/a.pdf"]);
        let copies = trace(&l, "/job/請求書.pdf", 0).1;
        assert_eq!(copies.into_iter().map(|(n, p)| follow(&l, n, p)).collect::<Vec<_>>(), [Some("/bak/old.pdf".to_string())]);
        // Put into the moved folder afterwards; another file under a name that was left.
        assert!(froms(&l, "/job/new.txt", 90_000).is_empty());
        assert!(froms(&l, "/work/a.pdf", 0).is_empty());
    }

    #[test]
    fn undone_moves_and_the_trash() {
        use Kind::*;
        let l = log(&[(Move, "/a/x", "/b/x"), (Move, "/b/x", "/c/x"), (Move, "/c/x", "/b/x")]);
        assert_eq!(froms(&l, "/b/x", 0), ["/a/x"]);
        let l = log(&[(Create, "新規ファイル", "/a/x"), (Trash, "/a/x", ""), (Untrash, "", "/a/x")]);
        assert_eq!(froms(&l, "/a/x", 0), ["新規ファイル"]);
        assert!(froms(&l[..2], "/a/x", 0).is_empty());
        assert_eq!(own(&l, "/a", 15_000), ["x", "x"]);
        assert_eq!(below(r"C:\Work\a.txt", r"c:\work\"), Some(r"\a.txt"));
        assert_eq!(below("/ab/x", "/a"), None);
    }

    #[test]
    fn reads_the_mark_of_the_web() {
        let t = "[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=https://e.jp/\r\nHostUrl=https://e.jp/a.zip\r\n";
        assert_eq!(zone_urls(t), ["https://e.jp/a.zip", "https://e.jp/"]);
    }
}
