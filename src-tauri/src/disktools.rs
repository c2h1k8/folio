//! Duplicate files and the trash, shown as folder-like views (folio://dupes, folio://trash).

use std::collections::HashMap;
use std::fs::{self, File};
use std::hash::{Hash, Hasher};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};

/// Files below `root` with exactly the same contents, in groups (oldest first in each group).
/// Sizes and the first 16 KB narrow the candidates; the final check compares every byte.
/// Files that are only online are left out (comparing would download them); also returns how many.
pub fn duplicates(root: &Path, min_size: u64, hidden: bool) -> (Vec<Vec<PathBuf>>, usize) {
    let mut online = 0;
    let mut by_size: HashMap<u64, Vec<PathBuf>> = HashMap::new();
    for e in jwalk::WalkDir::new(root).skip_hidden(!hidden).follow_links(false).into_iter().flatten() {
        if !e.file_type.is_file() {
            continue;
        }
        let Ok(meta) = e.metadata() else { continue };
        if meta.len() >= min_size && crate::cloud::online_only(&e.path(), &meta) {
            online += 1;
        } else if meta.len() >= min_size {
            by_size.entry(meta.len()).or_default().push(e.path());
        }
    }
    let mut groups: Vec<Vec<PathBuf>> = Vec::new();
    for (_, files) in by_size.into_iter().filter(|(_, f)| f.len() > 1) {
        let mut by_head: HashMap<u64, Vec<PathBuf>> = HashMap::new();
        for f in files {
            if let Some(h) = head_hash(&f) {
                by_head.entry(h).or_default().push(f);
            }
        }
        for (_, cands) in by_head.into_iter().filter(|(_, c)| c.len() > 1) {
            // Each candidate joins the first group whose first file has the same bytes.
            let mut same: Vec<Vec<PathBuf>> = Vec::new();
            for f in cands {
                match same.iter_mut().find(|g| same_contents(&g[0], &f)) {
                    Some(g) => g.push(f),
                    None => same.push(vec![f]),
                }
            }
            groups.extend(same.into_iter().filter(|g| g.len() > 1));
        }
    }
    let mtime = |p: &PathBuf| fs::metadata(p).and_then(|m| m.modified()).ok();
    for g in &mut groups {
        g.sort_by(|a, b| mtime(a).cmp(&mtime(b)).then_with(|| a.cmp(b)));
    }
    // Biggest waste first.
    let size = |g: &Vec<PathBuf>| fs::metadata(&g[0]).map(|m| m.len()).unwrap_or(0) * (g.len() as u64 - 1);
    groups.sort_by_key(|g| std::cmp::Reverse(size(g)));
    (groups, online)
}

fn head_hash(p: &Path) -> Option<u64> {
    let mut buf = vec![0u8; 16 * 1024];
    let mut f = File::open(p).ok()?;
    let mut n = 0;
    while n < buf.len() {
        match f.read(&mut buf[n..]) {
            Ok(0) => break,
            Ok(k) => n += k,
            Err(_) => return None,
        }
    }
    let mut h = std::collections::hash_map::DefaultHasher::new();
    buf[..n].hash(&mut h);
    Some(h.finish())
}

fn same_contents(a: &Path, b: &Path) -> bool {
    let (Ok(fa), Ok(fb)) = (File::open(a), File::open(b)) else { return false };
    let (mut ra, mut rb) = (BufReader::with_capacity(1 << 16, fa), BufReader::with_capacity(1 << 16, fb));
    let (mut ba, mut bb) = (vec![0u8; 1 << 16], vec![0u8; 1 << 16]);
    loop {
        let na = read_full(&mut ra, &mut ba);
        let nb = read_full(&mut rb, &mut bb);
        match (na, nb) {
            (Some(x), Some(y)) if x == y => {
                if ba[..x] != bb[..y] {
                    return false;
                }
                if x == 0 {
                    return true;
                }
            }
            _ => return false,
        }
    }
}

fn read_full(r: &mut impl Read, buf: &mut [u8]) -> Option<usize> {
    let mut n = 0;
    while n < buf.len() {
        match r.read(&mut buf[n..]) {
            Ok(0) => break,
            Ok(k) => n += k,
            Err(_) => return None,
        }
    }
    Some(n)
}

/* ---------- trash ---------- */

/// An item in the trash: where it is now, and where it came from when known.
pub struct TrashEntry {
    pub path: PathBuf,
    pub original: Option<PathBuf>,
    /// The name before deletion, when the OS reports it (Windows keeps `$R…` names in the bin).
    pub name: Option<String>,
    /// Seconds since the epoch; 0 when unknown.
    pub deleted: i64,
}

#[cfg(target_os = "macos")]
pub fn trash_list() -> Result<Vec<TrashEntry>, String> {
    let dir = dirs::home_dir().ok_or("ホームフォルダが見つかりません")?.join(".Trash");
    let rd = fs::read_dir(&dir).map_err(|e| {
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            "ゴミ箱の中を見るには、システム設定 → プライバシーとセキュリティ → フルディスクアクセス で Folio をオンにしてください".to_string()
        } else {
            e.to_string()
        }
    })?;
    let log = trash_log();
    Ok(rd
        .flatten()
        .filter(|e| e.file_name() != ".DS_Store")
        .map(|e| {
            let path = e.path();
            let original = log.get(&path.to_string_lossy().into_owned()).map(PathBuf::from);
            TrashEntry { path, original, name: None, deleted: 0 }
        })
        .collect())
}

#[cfg(windows)]
pub fn trash_list() -> Result<Vec<TrashEntry>, String> {
    Ok(trash::os_limited::list()
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|t| TrashEntry {
            original: Some(t.original_path()),
            name: Some(t.name.to_string_lossy().into_owned()),
            path: PathBuf::from(&t.id),
            deleted: t.time_deleted,
        })
        .collect())
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn trash_list() -> Result<Vec<TrashEntry>, String> {
    Err("この OS では対応していません".into())
}

/// Puts items back where they came from. Returns the places they went to.
#[cfg(windows)]
pub fn trash_restore(paths: &[String]) -> Result<Vec<String>, String> {
    let all = trash::os_limited::list().map_err(|e| e.to_string())?;
    let pick: Vec<_> = all.into_iter().filter(|t| paths.iter().any(|p| p.eq_ignore_ascii_case(&t.id.to_string_lossy()))).collect();
    if pick.is_empty() {
        return Err("ごみ箱に見つかりません".into());
    }
    let back: Vec<String> = pick.iter().map(|t| t.original_path().to_string_lossy().into_owned()).collect();
    trash::os_limited::restore_all(pick).map_err(|e| e.to_string())?;
    Ok(back)
}

#[cfg(target_os = "macos")]
pub fn trash_restore(paths: &[String]) -> Result<Vec<String>, String> {
    let log = trash_log();
    let mut back = Vec::new();
    let mut unknown = 0;
    for p in paths {
        let Some(orig) = log.get(p) else {
            unknown += 1;
            continue;
        };
        let dest = PathBuf::from(orig);
        if dest.exists() {
            return Err(format!("元の場所に同じ名前の項目があります: {orig}"));
        }
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::rename(p, &dest).map_err(|e| format!("{orig}: {e}"))?;
        back.push(orig.clone());
    }
    if !back.is_empty() {
        forget_trashed(paths);
    }
    if back.is_empty() && unknown > 0 {
        return Err("元の場所がわかりません（Folio 以外でゴミ箱に入れた項目）。移動先を選んで戻してください".into());
    }
    Ok(back)
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn trash_restore(_paths: &[String]) -> Result<Vec<String>, String> {
    Err("この OS では対応していません".into())
}

/// Deletes items in the trash for good. Returns how many were deleted.
#[cfg(windows)]
pub fn trash_purge(paths: &[String]) -> Result<usize, String> {
    let all = trash::os_limited::list().map_err(|e| e.to_string())?;
    let pick: Vec<_> = all.into_iter().filter(|t| paths.iter().any(|p| p.eq_ignore_ascii_case(&t.id.to_string_lossy()))).collect();
    if pick.is_empty() {
        return Err("ごみ箱に見つかりません".into());
    }
    let n = pick.len();
    trash::os_limited::purge_all(pick).map_err(|e| e.to_string())?;
    Ok(n)
}

#[cfg(target_os = "macos")]
pub fn trash_purge(paths: &[String]) -> Result<usize, String> {
    let trash = dirs::home_dir().ok_or("ホームフォルダが見つかりません")?.join(".Trash");
    let mut n = 0;
    for p in paths {
        let path = Path::new(p);
        // Only ever delete what is directly inside the trash.
        if path.parent() != Some(trash.as_path()) {
            return Err(format!("ゴミ箱の中の項目ではありません: {p}"));
        }
        let meta = fs::symlink_metadata(path).map_err(|e| format!("{p}: {e}"))?;
        if meta.is_dir() { fs::remove_dir_all(path) } else { fs::remove_file(path) }.map_err(|e| format!("{p}: {e}"))?;
        n += 1;
    }
    forget_trashed(paths);
    Ok(n)
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn trash_purge(_paths: &[String]) -> Result<usize, String> {
    Err("この OS では対応していません".into())
}

#[tauri::command]
pub async fn trash_purge_items(paths: Vec<String>) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || trash_purge(&paths)).await.map_err(|e| e.to_string())?
}

/// macOS: where items Folio put in the trash came from (trashed path → original path).
/// Finder keeps its own "Put Back" record, but other apps can't read it.
#[allow(dead_code)]
fn trash_log() -> HashMap<String, String> {
    crate::persist::read_json_file("trashlog").and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

#[allow(dead_code)]
pub fn remember_trashed(pairs: impl IntoIterator<Item = (String, String)>) {
    let mut log = trash_log();
    for (trashed, original) in pairs {
        if !trashed.is_empty() {
            log.insert(trashed, original);
        }
    }
    // Forget items that are no longer in the trash.
    log.retain(|t, _| Path::new(t).exists());
    if let Ok(s) = serde_json::to_string(&log) {
        let _ = crate::persist::write_json_file("trashlog", &s);
    }
}

#[allow(dead_code)]
fn forget_trashed(paths: &[String]) {
    let mut log = trash_log();
    for p in paths {
        log.remove(p);
    }
    if let Ok(s) = serde_json::to_string(&log) {
        let _ = crate::persist::write_json_file("trashlog", &s);
    }
}

#[tauri::command]
pub async fn trash_restore_items(paths: Vec<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || trash_restore(&paths)).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_identical_files_only() {
        let dir = std::env::temp_dir().join(format!("folio-dupes-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("sub")).unwrap();
        let big: Vec<u8> = (0..40_000u32).map(|i| (i % 251) as u8).collect();
        let mut other = big.clone();
        *other.last_mut().unwrap() ^= 1; // same size and same first 16 KB, different end
        fs::write(dir.join("a.bin"), &big).unwrap();
        fs::write(dir.join("sub/b.bin"), &big).unwrap();
        fs::write(dir.join("c.bin"), &other).unwrap();
        fs::write(dir.join("small1.txt"), b"hi").unwrap();
        fs::write(dir.join("small2.txt"), b"hi").unwrap();
        let (groups, _) = duplicates(&dir, 10, false);
        assert_eq!(groups.len(), 1);
        let mut names: Vec<_> = groups[0].iter().map(|p| p.file_name().unwrap().to_string_lossy().into_owned()).collect();
        names.sort();
        assert_eq!(names, ["a.bin", "b.bin"]);
        let (with_small, _) = duplicates(&dir, 1, false);
        assert_eq!(with_small.len(), 2);
        fs::remove_dir_all(&dir).unwrap();
    }
}
