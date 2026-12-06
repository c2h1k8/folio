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
    use std::path::Path;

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
    use std::collections::HashMap;
    use std::path::Path;
    use std::sync::{Mutex, OnceLock};

    fn store() -> &'static Mutex<HashMap<String, Vec<Tag>>> {
        static S: OnceLock<Mutex<HashMap<String, Vec<Tag>>>> = OnceLock::new();
        S.get_or_init(|| {
            let map = crate::persist::read_json_file("tags").and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
            Mutex::new(map)
        })
    }
    fn key(path: &Path) -> String {
        path.to_string_lossy().to_lowercase()
    }

    pub fn read(path: &Path) -> Vec<Tag> {
        store().lock().unwrap().get(&key(path)).cloned().unwrap_or_default()
    }

    pub fn write(path: &Path, tags: &[Tag]) -> Result<(), String> {
        let mut s = store().lock().unwrap();
        if tags.is_empty() {
            s.remove(&key(path));
        } else {
            s.insert(key(path), tags.to_vec());
        }
        let json = serde_json::to_string(&*s).map_err(|e| e.to_string())?;
        crate::persist::write_json_file("tags", &json)
    }

    pub fn find(name: &str) -> Vec<String> {
        let s = store().lock().unwrap();
        s.iter().filter(|(p, t)| t.iter().any(|t| t.name == name) && Path::new(p).exists()).map(|(p, _)| p.clone()).collect()
    }

    pub fn cheap_here(_dir: &Path) -> bool {
        true
    }
}

pub use imp::{cheap_here, read};

/// Paths tagged in Folio this session: Spotlight indexes new tags with a delay.
fn recent() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static R: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> = std::sync::OnceLock::new();
    R.get_or_init(Default::default)
}

/// Items with this tag: the index plus what was just tagged, checked against the files
/// themselves so a tag that was just removed disappears at once.
pub fn find(name: &str) -> Vec<String> {
    let mut all = imp::find(name);
    all.extend(recent().lock().unwrap().iter().cloned());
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
            recent().lock().unwrap().insert(p.clone());
        }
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
