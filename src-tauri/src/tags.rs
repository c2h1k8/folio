//! Tags / colour labels. macOS: the same tags as Finder (stored with the file, found with
//! Spotlight). Windows has no file tags, so Folio keeps its own list (tags.json).
//! Colours use Finder's numbering: 0 none, 1 grey, 2 green, 3 purple, 4 blue, 5 yellow,
//! 6 red, 7 orange.

use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Tag {
    pub name: String,
    pub color: u8,
}

#[cfg(target_os = "macos")]
mod imp {
    use super::Tag;
    use std::collections::HashSet;
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Mutex, OnceLock};

    const KEY: &str = "com.apple.metadata:_kMDItemUserTags";

    pub fn read(path: &Path) -> Vec<Tag> {
        let Ok(Some(raw)) = xattr::get(path, KEY) else { return Vec::new() };
        let Ok(list) = plist::from_bytes::<Vec<String>>(&raw) else { return Vec::new() };
        list.into_iter()
            .map(|s| match s.rsplit_once('\n') {
                Some((name, c)) => Tag { name: name.to_string(), color: c.parse().unwrap_or(0) },
                None => Tag { name: s, color: 0 },
            })
            .collect()
    }

    pub fn write(path: &Path, tags: &[Tag]) -> Result<(), String> {
        if tags.is_empty() {
            let _ = xattr::remove(path, KEY);
            return Ok(());
        }
        let list: Vec<String> = tags.iter().map(|t| format!("{}\n{}", t.name, t.color)).collect();
        let mut buf = Vec::new();
        plist::to_writer_binary(&mut buf, &list).map_err(|e| e.to_string())?;
        xattr::set(path, KEY, &buf).map_err(|e| format!("{}: {e}", path.display()))
    }

    /// Spotlight finds tagged files anywhere it indexes.
    pub fn find(name: &str) -> Vec<String> {
        let q = format!("kMDItemUserTags == '{}'", name.replace('\'', "\\'"));
        std::process::Command::new("mdfind")
            .arg(q)
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).lines().map(str::to_string).collect())
            .unwrap_or_default()
    }

    /// Tags are stored with the file and move with it.
    pub fn moved(_pairs: &[(String, String)]) {}

    /// Tagged items Folio has come across: Spotlight indexes new tags with a delay, and doesn't
    /// look into cloud folders (Google Drive…) at all. Those are remembered (tagged.json).
    pub fn recent() -> &'static Mutex<HashSet<String>> {
        static R: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
        R.get_or_init(|| Mutex::new(crate::persist::read_json_file("tagged").and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()))
    }
    static NEW: AtomicBool = AtomicBool::new(false);
    fn unindexed(p: &str) -> bool {
        p.contains("/Library/CloudStorage/") || p.starts_with("/Volumes/")
    }

    pub fn seen(path: &Path) {
        let p = path.to_string_lossy().into_owned();
        let keep = unindexed(&p);
        if recent().lock().unwrap().insert(p) && keep {
            NEW.store(true, Ordering::Relaxed);
        }
    }

    /// Saves what `seen` added.
    pub fn keep_seen() {
        if NEW.swap(false, Ordering::Relaxed) {
            let list: Vec<String> = recent().lock().unwrap().iter().filter(|p| unindexed(p)).cloned().collect();
            let _ = serde_json::to_string(&list).map(|s| crate::persist::write_json_file("tagged", &s));
        }
    }

    /// Reading tags means a call per file: skipped on network shares, where it is slow.
    pub fn cheap_here(dir: &Path) -> bool {
        let Ok(c) = std::ffi::CString::new(dir.to_string_lossy().as_bytes()) else { return false };
        let mut st: libc::statfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::statfs(c.as_ptr(), &mut st) } != 0 {
            return false;
        }
        let ty: String = st.f_fstypename.iter().take_while(|&&b| b != 0).map(|&b| b as u8 as char).collect();
        !matches!(ty.as_str(), "smbfs" | "afpfs" | "nfs" | "webdav" | "cifs")
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::Tag;
    use crate::tagstore::{self, Tagged, Tags};
    use std::path::Path;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    #[derive(Default)]
    struct Store {
        /// None until it could be read.
        tags: Option<Tags>,
        failed: Option<(Instant, String)>,
    }
    static STORE: Mutex<Store> = Mutex::new(Store { tags: None, failed: None });

    /// Works on the list, reading it first if that hasn't succeeded yet (again after a while if
    /// it failed: a virus scanner may have held the file).
    fn with<T>(f: impl FnOnce(&mut Tags) -> Result<T, String>) -> Result<T, String> {
        let mut s = STORE.lock().unwrap_or_else(|e| e.into_inner());
        if s.tags.is_none() {
            if let Some((at, e)) = &s.failed {
                if at.elapsed() < Duration::from_secs(1) {
                    return Err(e.clone());
                }
            }
            match crate::persist::dir().ok_or_else(|| "設定フォルダが見つかりません".to_string()).and_then(tagstore::load) {
                Ok(t) => s.tags = Some(t),
                Err(e) => {
                    s.failed = Some((Instant::now(), e.clone()));
                    return Err(e);
                }
            }
        }
        f(s.tags.as_mut().unwrap())
    }
    /// Kept in memory only once it is on disk.
    fn commit(now: &mut Tags, new: Tags) -> Result<(), String> {
        tagstore::save(crate::persist::dir().ok_or("設定フォルダが見つかりません")?, &new)?;
        *now = new;
        Ok(())
    }

    pub fn read(path: &Path) -> Vec<Tag> {
        let path = path.to_string_lossy();
        with(|s| {
            let Some(t) = s.get_mut(&tagstore::key(&path)) else { return Ok(Vec::new()) };
            // Seen on disk: this is how it is spelled there.
            if t.path != path {
                t.path = path.into_owned();
            }
            Ok(t.tags.clone())
        })
        .unwrap_or_default()
    }

    pub fn write(path: &Path, tags: &[Tag]) -> Result<(), String> {
        let path = path.to_string_lossy().into_owned();
        with(|s| {
            let mut new = s.clone();
            if tags.is_empty() {
                new.remove(&tagstore::key(&path));
            } else {
                new.insert(tagstore::key(&path), Tagged { path, tags: tags.to_vec() });
            }
            commit(s, new)
        })
    }

    pub fn find(name: &str) -> Vec<String> {
        let paths: Vec<String> = with(|s| Ok(s.values().filter(|t| t.tags.iter().any(|t| t.name == name)).map(|t| t.path.clone()).collect())).unwrap_or_default();
        let mut known = crate::casing::Known::new();
        paths.into_iter().filter(|p| Path::new(p).exists()).map(|p| crate::casing::real_case(Path::new(&p), &mut known).to_string_lossy().into_owned()).collect()
    }

    /// The tags of moved or renamed items go along with them.
    pub fn moved(pairs: &[(String, String)]) {
        let r = with(|s| match tagstore::moved(s, pairs) {
            Some(new) => commit(s, new),
            None => Ok(()),
        });
        if let Err(e) = r {
            eprintln!("tags of moved items: {e}");
        }
    }

    pub fn seen(_path: &Path) {}
    pub fn keep_seen() {}

    pub fn cheap_here(_dir: &Path) -> bool {
        true
    }
}

pub use imp::{cheap_here, keep_seen, moved, read, seen};

/// Items with this tag: the index plus what was just tagged, checked against the files
/// themselves so a tag that was just removed disappears at once.
pub fn find(name: &str) -> Vec<String> {
    let mut all = imp::find(name);
    #[cfg(target_os = "macos")]
    all.extend(imp::recent().lock().unwrap().iter().cloned());
    let mut seen = std::collections::HashSet::new();
    all.retain(|p| seen.insert(p.clone()) && imp::read(Path::new(p)).iter().any(|t| t.name == name));
    all
}

/// Adds or removes one tag on each path.
#[tauri::command]
pub async fn set_tag(paths: Vec<String>, tag: Tag, on: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        for p in paths {
            let path = Path::new(&p);
            let mut tags = imp::read(path);
            tags.retain(|t| t.name != tag.name);
            if on {
                tags.push(tag.clone());
            }
            imp::write(path, &tags)?;
            if on {
                seen(path);
            }
        }
        keep_seen();
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    #[test]
    fn finder_tags_round_trip() {
        let f = std::env::temp_dir().join(format!("folio-tag-{}", std::process::id()));
        std::fs::write(&f, "x").unwrap();
        let tags = vec![Tag { name: "レッド".into(), color: 6 }, Tag { name: "案件A".into(), color: 4 }];
        imp::write(&f, &tags).unwrap();
        assert_eq!(read(&f), tags);
        imp::write(&f, &[]).unwrap();
        assert!(read(&f).is_empty());
        std::fs::remove_file(f).ok();
    }
}
