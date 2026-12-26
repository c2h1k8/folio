//! Filesystem commands exposed to the UI.

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub(crate) name: String,
    path: String,
    is_dir: bool,
    is_symlink: bool,
    hidden: bool,
    size: u64,
    /// Milliseconds since the Unix epoch; 0 when unknown.
    modified: u64,
    /// Creation time in ms since the Unix epoch; 0 when the file system doesn't record it.
    created: u64,
    ext: String,
    /// Search results and tag views: the folder each item is in.
    #[serde(skip_serializing_if = "Option::is_none")]
    dir: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tags: Vec<crate::tags::Tag>,
    /// Duplicate view: which group of identical files this one belongs to (1, 2, …).
    #[serde(skip_serializing_if = "Option::is_none")]
    group: Option<u32>,
    /// Search results: 1 for items found only through their folders, so name order lists the
    /// items whose own name matched first.
    #[serde(skip_serializing_if = "Option::is_none")]
    rank: Option<u8>,
    /// Trash view: where the item came from, when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    original: Option<String>,
    /// Only online (OneDrive, Google Drive…): reading the file would download it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    online: bool,
}

#[derive(Serialize)]
pub struct Crumb {
    name: String,
    path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub(crate) path: String,
    parent: Option<String>,
    crumbs: Vec<Crumb>,
    pub(crate) entries: Vec<Entry>,
}

#[derive(Serialize)]
pub struct Place {
    name: String,
    path: String,
    kind: String,
    /// A volume Folio can eject or disconnect (never the startup disk or an internal drive).
    ejectable: bool,
}

/// An item of a folder that is not on this computer (SFTP).
pub fn remote_entry(name: String, path: String, is_dir: bool, is_symlink: bool, size: u64, modified: u64) -> Entry {
    let ext = if is_dir { String::new() } else { Path::new(&name).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default() };
    Entry {
        hidden: name.starts_with('.'),
        ext,
        name,
        path,
        is_dir,
        is_symlink,
        size,
        modified,
        created: 0,
        dir: None,
        tags: Vec::new(),
        group: None,
        rank: None,
        original: None,
        online: false,
    }
}

/// A listing of a folder that is not on this computer: crumbs are (name, path) from the top.
pub fn remote_listing(path: String, parent: Option<String>, crumbs: Vec<(String, String)>, entries: Vec<Entry>) -> Listing {
    Listing { path, parent, crumbs: crumbs.into_iter().map(|(name, path)| Crumb { name, path }).collect(), entries }
}

fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

#[cfg(windows)]
fn is_hidden(name: &str, meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
    name.starts_with('.') || meta.file_attributes() & FILE_ATTRIBUTE_HIDDEN != 0
}

/// By its name, or as Finder hides it.
#[cfg(target_os = "macos")]
fn is_hidden(name: &str, meta: &fs::Metadata) -> bool {
    use std::os::macos::fs::MetadataExt;
    name.starts_with('.') || meta.st_flags() & 0x8000 != 0
}

#[cfg(not(any(windows, target_os = "macos")))]
fn is_hidden(name: &str, _meta: &fs::Metadata) -> bool {
    name.starts_with('.')
}

/// A file time as milliseconds since the Unix epoch (0 when unavailable).
fn millis(t: std::io::Result<std::time::SystemTime>) -> u64 {
    t.ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn crumbs_for(path: &Path) -> Vec<Crumb> {
    let mut out: Vec<Crumb> = path
        .ancestors()
        .map(|p| {
            let name = p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| s(p));
            Crumb { name, path: s(p) }
        })
        .collect();
    out.reverse();
    out
}

/// An item found while reading a folder; None when it can't be looked at (gone meanwhile).
fn entry_of(item: &fs::DirEntry, with_tags: bool) -> Option<Entry> {
    let name = item.file_name().to_string_lossy().into_owned();
    let p = item.path();
    let lmeta = item.metadata().or_else(|_| fs::symlink_metadata(&p)).ok()?;
    let is_symlink = lmeta.file_type().is_symlink();
    // Follow links so a link to a folder behaves like a folder.
    let meta = if is_symlink { fs::metadata(&p).unwrap_or(lmeta) } else { lmeta };
    let is_dir = meta.is_dir();
    let tags = if with_tags { crate::tags::read(&p) } else { Vec::new() };
    if !tags.is_empty() {
        crate::tags::seen(&p);
    }
    Some(Entry {
        hidden: is_hidden(&name, &meta),
        ext: if is_dir { String::new() } else { p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default() },
        name,
        tags,
        path: s(&p),
        is_dir,
        is_symlink,
        size: if is_dir { 0 } else { meta.len() },
        modified: millis(meta.modified()),
        created: millis(meta.created()),
        dir: None,
        group: None,
        rank: None,
        original: None,
        online: crate::cloud::online_only(&p, &meta),
    })
}

fn read_listing(path: &Path) -> Result<Listing, String> {
    let rd = fs::read_dir(path).map_err(|e| format!("{}: {e}", s(path)))?;
    let with_tags = crate::tags::cheap_here(path);
    let entries = rd.flatten().filter_map(|item| entry_of(&item, with_tags)).collect();
    crate::tags::keep_seen();
    Ok(Listing {
        path: s(path),
        parent: path.parent().map(s),
        crumbs: crumbs_for(path),
        entries,
    })
}

/// The most files a flat view lists.
const FLAT_MAX: usize = 20_000;

/// Every file below `root`, each with the folder it is in (relative to `root`); true when there
/// were more than `max`. Level by level, so that when it stops early the files near the top are
/// there. Links to folders are not followed (they can lead back up).
fn flat_entries(root: &Path, hidden: bool, max: usize) -> Result<(Vec<Entry>, bool), String> {
    use rayon::prelude::*;
    fs::read_dir(root).map_err(|e| format!("{}: {e}", s(root)))?;
    let with_tags = crate::tags::cheap_here(root);
    let mut out: Vec<Entry> = Vec::new();
    let mut level = vec![root.to_path_buf()];
    let mut more = false;
    'levels: while !level.is_empty() {
        let mut next = Vec::new();
        // In batches: a folder with very many subfolders stops at the limit too.
        for batch in level.chunks(256) {
            if out.len() >= max {
                more = true;
                break 'levels;
            }
            let read: Vec<Vec<Entry>> = batch
                .par_iter()
                .map(|dir| {
                    let rel = dir.strip_prefix(root).ok().filter(|r| !r.as_os_str().is_empty()).map(s);
                    // (A folder that can't be read is left out, not an error for the whole view.)
                    let items = fs::read_dir(dir).map(|rd| rd.flatten().collect::<Vec<_>>()).unwrap_or_default();
                    items
                        .iter()
                        .filter_map(|i| entry_of(i, with_tags))
                        .filter(|e| hidden || !e.hidden)
                        .map(|mut e| {
                            e.dir = rel.clone();
                            e
                        })
                        .collect()
                })
                .collect();
            for e in read.into_iter().flatten() {
                if !e.is_dir {
                    out.push(e);
                } else if !e.is_symlink {
                    next.push(PathBuf::from(e.path));
                }
            }
        }
        level = next;
    }
    more |= out.len() > max;
    out.truncate(max);
    crate::tags::keep_seen();
    Ok((out, more))
}

/// The parameters of a `folio://kind?a=b&c=d` view.
fn view_params(query: &str) -> std::collections::HashMap<String, String> {
    query
        .split('&')
        .filter_map(|kv| kv.split_once('='))
        .map(|(k, v)| (k.to_string(), crate::icons::decode(&v.replace('+', " "))))
        .collect()
}

/// The folder a flat view (`folio://flat?root=…`) shows the files of, and whether hidden ones too.
pub fn flat_root(path: &str) -> Option<(PathBuf, bool)> {
    let params = view_params(path.strip_prefix("folio://flat?")?);
    Some((PathBuf::from(params.get("root")?), params.get("hidden").is_some_and(|h| h == "1")))
}

/// `folio://flat?root=…&hidden=1`: the files of a folder and all its subfolders in one list.
fn flat_listing(path: &str) -> Result<Listing, String> {
    let (root, hidden) = flat_root(path).ok_or_else(|| format!("開けません: {path}"))?;
    if !root.is_dir() {
        return Err(format!("フォルダが見つかりません: {}", s(&root)));
    }
    let (entries, more) = flat_entries(&root, hidden, FLAT_MAX)?;
    // The way there stays in the path bar, so one click leads back to the folder.
    let mut crumbs = crumbs_for(&root);
    let name = if more { format!("サブフォルダの中も（最初の {FLAT_MAX} 件）") } else { "サブフォルダの中も".to_string() };
    crumbs.push(Crumb { name, path: path.to_string() });
    Ok(Listing { path: path.to_string(), parent: None, crumbs, entries })
}

/// Inside a zip file: shown like a folder.
fn zip_listing(path: &Path, zip: &Path, inner: &str) -> Result<Listing, String> {
    let entries = crate::archive::list(zip, inner)?
        .into_iter()
        .map(|z| Entry {
            ext: if z.is_dir { String::new() } else { Path::new(&z.name).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default() },
            hidden: z.name.starts_with('.') || z.name == "__MACOSX",
            name: z.name,
            path: z.path,
            is_dir: z.is_dir,
            is_symlink: false,
            size: z.size,
            modified: z.modified,
            created: 0,
            dir: None,
            tags: Vec::new(),
            group: None,
            rank: None,
            original: None,
            online: false,
        })
        .collect();
    Ok(Listing { path: s(path), parent: path.parent().map(s), crumbs: crumbs_for(path), entries })
}

/// Listing runs off the main thread so slow network shares never freeze the UI.
#[tauri::command]
pub async fn list_dir(
    search: tauri::State<'_, crate::search::SearchIndex>,
    migemo: tauri::State<'_, crate::migemo::Migemo>,
    sftp: tauri::State<'_, crate::sftp::Sftp>,
    path: String,
) -> Result<Listing, String> {
    if path.starts_with("sftp://") {
        return crate::sftp::list(&sftp, &path).await;
    }
    if path.starts_with("folio://") {
        let (search, migemo) = (search.inner().clone(), migemo.inner().clone());
        return tauri::async_runtime::spawn_blocking(move || virtual_listing(&path, &search, &migemo)).await.map_err(|e| e.to_string())?;
    }
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(shares) = crate::network::list_shares(&path) {
            return shares.map(|list| share_listing(&path, list));
        }
        let p = PathBuf::from(&path);
        if !p.is_dir() {
            if let Some((zip, inner)) = crate::archive::split(&path) {
                return zip_listing(&p, &zip, &inner);
            }
            return Err(format!("フォルダが見つかりません: {path}"));
        }
        // However it was typed or saved, a folder has one path: the one on disk.
        read_listing(&crate::casing::real_case(&p, &mut Default::default()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn home_dir() -> String {
    dirs::home_dir().map(|p| s(&p)).unwrap_or_else(|| "/".into())
}

/// Off the main thread: a sync app or a drive that doesn't answer must not freeze the UI.
#[tauri::command]
pub async fn places() -> Vec<Place> {
    tauri::async_runtime::spawn_blocking(find_places).await.unwrap_or_default()
}

fn find_places() -> Vec<Place> {
    let mut out = Vec::new();
    let mut push = |name: &str, p: Option<PathBuf>, kind: &str| {
        if let Some(p) = p.filter(|p| p.is_dir()) {
            out.push(Place { name: name.into(), path: s(&p), kind: kind.into(), ejectable: false });
        }
    };
    push("ホーム", dirs::home_dir(), "home");
    push("デスクトップ", dirs::desktop_dir(), "desktop");
    push("書類", dirs::document_dir(), "documents");
    push("ダウンロード", dirs::download_dir(), "downloads");
    push("ピクチャ", dirs::picture_dir(), "pictures");
    push("ミュージック", dirs::audio_dir(), "music");
    push("ムービー", dirs::video_dir(), "videos");

    let cloud = crate::cloud::folders();
    out.extend(cloud.iter().map(|(name, p)| Place { name: name.clone(), path: s(p), kind: "cloud".into(), ejectable: false }));

    // Volumes: local disks, USB drives and mounted network shares (SMB/NFS/AFP).
    #[cfg(target_os = "macos")]
    if let Ok(rd) = fs::read_dir("/Volumes") {
        for v in rd.flatten() {
            let p = v.path();
            out.push(Place {
                name: v.file_name().to_string_lossy().into_owned(),
                ejectable: crate::eject::ejectable(&p),
                path: s(&p),
                kind: "volume".into(),
            });
        }
    }
    #[cfg(windows)]
    for letter in b'A'..=b'Z' {
        let root = format!("{}:\\", letter as char);
        // Google Drive's own drive is listed with the cloud folders.
        if Path::new(&root).exists() && !cloud.iter().any(|(_, p)| p == Path::new(&root)) {
            let ejectable = crate::eject::ejectable(Path::new(&root));
            out.push(Place { name: root.clone(), path: root, kind: "volume".into(), ejectable });
        }
    }
    #[cfg(target_os = "linux")]
    {
        out.push(Place { name: "/".into(), path: "/".into(), kind: "volume".into(), ejectable: false });
        for base in ["/media", "/mnt"] {
            if let Ok(rd) = fs::read_dir(base) {
                for v in rd.flatten() {
                    out.push(Place {
                        name: v.file_name().to_string_lossy().into_owned(),
                        path: s(&v.path()),
                        kind: "volume".into(),
                        ejectable: false,
                    });
                }
            }
        }
    }
    out
}

/// Off the main thread: launching a slow app can take seconds (ShellExecute waits), and the
/// main thread must stay free meanwhile, e.g. to hide the quick window.
#[tauri::command]
pub async fn open_path(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || tauri_plugin_opener::open_path(path, None::<&str>).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/// Shows the item in Finder / Explorer. On macOS this asks Finder directly, because when Folio
/// is the default file viewer the usual "reveal" would come back to Folio.
#[tauri::command]
pub fn reveal_path(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let esc = path.replace('\\', "\\\\").replace('"', "\\\"");
        let script = format!("tell application \"Finder\"\nreveal POSIX file \"{esc}\"\nactivate\nend tell");
        std::process::Command::new("osascript").args(["-e", &script]).spawn().map(|_| ()).map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    tauri_plugin_opener::reveal_item_in_dir(path).map_err(|e| e.to_string())
}

#[derive(Serialize, serde::Deserialize, Clone)]
pub struct Trashed {
    original: String,
    /// Where it is in the trash (macOS), for undo; empty when unknown.
    trashed: String,
}

/// Moves items to the OS trash / Recycle Bin, so "Put Back" keeps working, and reports where
/// they went so Folio can undo it.
#[tauri::command]
pub async fn trash_paths(paths: Vec<String>) -> Result<Vec<Trashed>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let done = trash_imp::delete(paths)?;
        crate::events::record(crate::events::Kind::Trash, &done.iter().map(|t| (t.original.clone(), String::new())).collect::<Vec<_>>());
        Ok(done)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn untrash(items: Vec<Trashed>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let back: Vec<_> = items.iter().map(|t| (String::new(), t.original.clone())).collect();
        trash_imp::restore(items)?;
        crate::events::record(crate::events::Kind::Untrash, &back);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(target_os = "macos")]
mod trash_imp {
    use super::Trashed;
    use std::process::Command;

    /// Finder does the deleting (so Put Back works) and tells where each item went.
    const DELETE: &str = r#"on run argv
set out to {}
tell application "Finder"
repeat with p in argv
set r to delete (POSIX file (contents of p) as alias)
set end of out to POSIX path of (r as alias)
end repeat
end tell
set AppleScript's text item delimiters to linefeed
return out as text
end run"#;

    const RESTORE: &str = r#"on run argv
tell application "Finder"
repeat with i from 1 to (count argv) by 3
set moved to move (POSIX file (item i of argv) as alias) to (POSIX file (item (i + 1) of argv) as alias)
if name of moved is not (item (i + 2) of argv) then set name of moved to (item (i + 2) of argv)
end repeat
end tell
end run"#;

    fn osa(script: &str, args: &[String]) -> Result<String, String> {
        let out = Command::new("osascript").arg("-e").arg(script).args(args).output().map_err(|e| e.to_string())?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).trim_end().to_string())
        } else {
            let err = String::from_utf8_lossy(&out.stderr);
            Err(err.split(": ").last().unwrap_or(&err).trim().to_string())
        }
    }

    pub fn delete(paths: Vec<String>) -> Result<Vec<Trashed>, String> {
        let out = osa(DELETE, &paths)?;
        let places: Vec<&str> = out.lines().collect();
        let done: Vec<Trashed> = paths
            .into_iter()
            .enumerate()
            .map(|(i, original)| Trashed { original, trashed: places.get(i).map(|p| p.trim_end_matches('/').to_string()).unwrap_or_default() })
            .collect();
        crate::disktools::remember_trashed(done.iter().map(|t| (t.trashed.clone(), t.original.clone())));
        Ok(done)
    }

    pub fn restore(items: Vec<Trashed>) -> Result<(), String> {
        let mut args = Vec::new();
        for it in items.iter().filter(|i| !i.trashed.is_empty()) {
            let p = std::path::Path::new(&it.original);
            args.push(it.trashed.clone());
            args.push(p.parent().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default());
            args.push(p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
        }
        if args.is_empty() {
            return Err("ゴミ箱の中の場所がわかりません".into());
        }
        osa(RESTORE, &args).map(|_| ())
    }
}

#[cfg(not(target_os = "macos"))]
mod trash_imp {
    use super::Trashed;

    pub fn delete(paths: Vec<String>) -> Result<Vec<Trashed>, String> {
        trash::delete_all(&paths).map_err(|e| e.to_string())?;
        Ok(paths.into_iter().map(|original| Trashed { original, trashed: String::new() }).collect())
    }

    #[cfg(windows)]
    pub fn restore(items: Vec<Trashed>) -> Result<(), String> {
        use trash::os_limited;
        let all = os_limited::list().map_err(|e| e.to_string())?;
        let mut pick = Vec::new();
        for it in &items {
            // The most recently deleted item that came from this exact place.
            if let Some(found) = all
                .iter()
                .filter(|t| t.original_path().to_string_lossy().eq_ignore_ascii_case(&it.original))
                .max_by_key(|t| t.time_deleted)
            {
                pick.push(found.clone());
            }
        }
        if pick.is_empty() {
            return Err("ごみ箱に見つかりません".into());
        }
        os_limited::restore_all(pick).map_err(|e| e.to_string())
    }

    #[cfg(not(windows))]
    pub fn restore(_items: Vec<Trashed>) -> Result<(), String> {
        Err("この OS では元に戻せません".into())
    }
}

#[derive(Serialize)]
pub struct Size {
    bytes: u64,
    files: u64,
}

/// Total size of a folder (all files below it), read in parallel.
#[tauri::command]
pub async fn dir_size(path: String) -> Result<Size, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (bytes, files) = jwalk::WalkDir::new(&path)
            .skip_hidden(false)
            .follow_links(false)
            .into_iter()
            .flatten()
            .filter(|e| !e.file_type.is_dir())
            .fold((0u64, 0u64), |(b, f), e| (b + e.metadata().map(|m| m.len()).unwrap_or(0), f + 1));
        Size { bytes, files }
    })
    .await
    .map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub struct Space {
    free: u64,
    total: u64,
}

#[tauri::command]
pub async fn disk_space(path: String) -> Option<Space> {
    tauri::async_runtime::spawn_blocking(move || space_of(&path)).await.ok().flatten()
}

#[cfg(unix)]
fn space_of(path: &str) -> Option<Space> {
    let c = std::ffi::CString::new(path).ok()?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    let unit = st.f_frsize as u64;
    Some(Space { free: st.f_bavail as u64 * unit, total: st.f_blocks as u64 * unit })
}

#[cfg(windows)]
fn space_of(path: &str) -> Option<Space> {
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = path.encode_utf16().chain(Some(0)).collect();
    let (mut free, mut total, mut _all) = (0u64, 0u64, 0u64);
    let ok = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, &mut total, &mut _all) };
    (ok != 0).then_some(Space { free, total })
}

pub(crate) fn validate_name(name: &str) -> Result<(), String> {
    let bad = name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || (cfg!(windows) && name.chars().any(|c| "\\:*?\"<>|".contains(c)));
    if bad { Err(format!("使用できない名前です: {name}")) } else { Ok(()) }
}

#[tauri::command]
pub fn rename_path(path: String, new_name: String) -> Result<String, String> {
    validate_name(&new_name)?;
    let from = PathBuf::from(&path);
    let to = from.with_file_name(&new_name);
    // Allow case-only renames (same file on case-insensitive filesystems).
    let same_file = from.to_string_lossy().to_lowercase() == to.to_string_lossy().to_lowercase();
    if to.exists() && !same_file {
        return Err(format!("同じ名前の項目がすでにあります: {new_name}"));
    }
    fs::rename(&from, &to).map_err(|e| e.to_string())?;
    crate::shelf::moved(&[(path, s(&to))]);
    Ok(s(&to))
}

#[tauri::command]
pub fn create_dir(parent: String, name: String) -> Result<String, String> {
    validate_name(&name)?;
    let p = Path::new(&parent).join(&name);
    if p.exists() {
        return Err(format!("同じ名前の項目がすでにあります: {name}"));
    }
    fs::create_dir(&p).map_err(|e| e.to_string())?;
    Ok(s(&p))
}

/// `\\server` on Windows: its shares shown as folders.
fn share_listing(path: &str, shares: Vec<String>) -> Listing {
    let root = path.trim_end_matches(['\\', '/']).to_string();
    let host = root.trim_start_matches('\\').to_string();
    Listing {
        path: root.clone(),
        parent: None,
        crumbs: vec![Crumb { name: host, path: root }],
        entries: shares
            .into_iter()
            .map(|p| Entry {
                name: p.rsplit('\\').next().unwrap_or(&p).to_string(),
                path: p,
                is_dir: true,
                is_symlink: false,
                hidden: false,
                size: 0,
                modified: 0,
                created: 0,
                ext: String::new(),
                dir: None,
                tags: Vec::new(),
                group: None,
                rank: None,
                original: None,
                online: false,
            })
            .collect(),
    }
}

/// Entries for paths found elsewhere (search results, tagged files).
fn entries_for(paths: impl IntoIterator<Item = String>) -> Vec<Entry> {
    paths
        .into_iter()
        .filter_map(|p| {
            let path = PathBuf::from(&p);
            let meta = fs::metadata(&path).ok()?;
            let name = path.file_name()?.to_string_lossy().into_owned();
            let is_dir = meta.is_dir();
            let online = crate::cloud::online_only(&path, &meta);
            Some(Entry {
                hidden: is_hidden(&name, &meta),
                ext: if is_dir { String::new() } else { path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default() },
                tags: crate::tags::read(&path),
                dir: path.parent().map(s),
                name,
                path: p,
                is_dir,
                is_symlink: false,
                size: if is_dir { 0 } else { meta.len() },
                modified: millis(meta.modified()),
                created: millis(meta.created()),
                group: None,
                rank: None,
                original: None,
                online,
            })
        })
        .collect()
}

/// `folio://search?q=…&kind=…&regex=1`, `folio://tag?name=…`, `folio://flat?root=…`: views that look like folders.
fn virtual_listing(path: &str, search: &crate::search::SearchIndex, migemo: &crate::migemo::Migemo) -> Result<Listing, String> {
    let rest = path.strip_prefix("folio://").unwrap_or(path);
    let (kind, query) = rest.split_once('?').unwrap_or((rest, ""));
    if kind == "flat" {
        return flat_listing(path);
    }
    let params = view_params(query);
    let get = |k: &str| params.get(k).cloned().unwrap_or_default();
    let (title, entries) = match kind {
        "search" => {
            let hits = search.query(
                migemo,
                crate::search::QueryOpts {
                    query: get("q"),
                    kind: params.get("kind").cloned().unwrap_or_else(|| "all".into()),
                    scope: params.get("scope").cloned(),
                    limit: 5000,
                    regex: get("regex") == "1",
                    case_sensitive: get("case") == "1",
                    migemo: get("migemo") == "1",
                    literal: get("literal") == "1",
                    name_only: get("nameonly") == "1",
                    ..Default::default()
                },
            )?;
            let title = params.get("title").cloned().unwrap_or_else(|| format!("検索: {}", get("q")));
            let by_folder: std::collections::HashSet<String> = hits.iter().filter(|h| h.by_folder).map(|h| h.path.clone()).collect();
            let mut entries = entries_for(hits.into_iter().map(|h| h.path));
            for e in &mut entries {
                if by_folder.contains(&e.path) {
                    e.rank = Some(1);
                }
            }
            (title, entries)
        }
        "shelf" => {
            let (paths, gone) = crate::shelf::items(&get("name"))?;
            let note = if gone > 0 { format!("（見つからない {gone} 件を除く）") } else { String::new() };
            (format!("置き場: {}{note}", get("name")), entries_for(paths))
        }
        "tag" => (format!("タグ: {}", get("name")), entries_for(crate::tags::find(&get("name")))),
        "dupes" => {
            let root = PathBuf::from(get("root"));
            if !root.is_dir() {
                return Err(format!("フォルダが見つかりません: {}", get("root")));
            }
            let min = get("min").parse().unwrap_or(1024);
            let (groups, online) = crate::disktools::duplicates(&root, min, get("hidden") == "1");
            let mut entries = Vec::new();
            for (i, g) in groups.into_iter().enumerate() {
                for mut e in entries_for(g.into_iter().map(|p| s(&p))) {
                    e.group = Some(i as u32 + 1);
                    // The folder relative to where the search started ("." for the top).
                    let parent = PathBuf::from(&e.path).parent().map(|p| p.to_path_buf()).unwrap_or_default();
                    e.dir = Some(match parent.strip_prefix(&root) {
                        Ok(rel) if rel.as_os_str().is_empty() => ".".to_string(),
                        Ok(rel) => s(rel),
                        Err(_) => s(&parent),
                    });
                    entries.push(e);
                }
            }
            let name = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| s(&root));
            let left_out = if online > 0 { format!("（オンラインのみの {online} 件を除く）") } else { String::new() };
            (format!("重複: {name}{left_out}"), entries)
        }
        "trash" => {
            let items = crate::disktools::trash_list()?;
            let mut entries = Vec::new();
            for it in items {
                let deleted = it.deleted;
                let original = it.original.as_ref().map(|p| s(p));
                // The shell's id for a Recycle Bin item is not always a path we can stat:
                // list it anyway, from what the bin reports, so it can still be restored.
                let found = entries_for([s(&it.path)]).pop().or_else(|| {
                    let name = it.name.clone()?;
                    let is_dir = it.path.is_dir();
                    Some(Entry {
                        ext: if is_dir { String::new() } else { Path::new(&name).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default() },
                        hidden: false,
                        name,
                        path: s(&it.path),
                        is_dir,
                        is_symlink: false,
                        size: 0,
                        modified: 0,
                        created: 0,
                        dir: None,
                        tags: Vec::new(),
                        group: None,
                        rank: None,
                        original: None,
                        online: false,
                    })
                });
                if let Some(mut e) = found {
                    // Show the original name and place (Windows keeps $R… names in the bin).
                    if let Some(o) = &it.original {
                        if let Some(n) = o.file_name() {
                            e.name = n.to_string_lossy().into_owned();
                        }
                        e.dir = o.parent().map(s);
                    } else {
                        e.dir = None;
                    }
                    if deleted > 0 {
                        e.modified = deleted as u64 * 1000;
                    }
                    e.original = original;
                    entries.push(e);
                }
            }
            ("ゴミ箱".to_string(), entries)
        }
        _ => return Err(format!("開けません: {path}")),
    };
    Ok(Listing { path: path.to_string(), parent: None, crumbs: vec![Crumb { name: title, path: path.to_string() }], entries })
}

#[tauri::command]
pub fn create_file(parent: String, name: String) -> Result<String, String> {
    validate_name(&name)?;
    let p = Path::new(&parent).join(&name);
    fs::OpenOptions::new().write(true).create_new(true).open(&p).map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => format!("同じ名前の項目がすでにあります: {name}"),
        _ => e.to_string(),
    })?;
    Ok(s(&p))
}

#[tauri::command]
pub fn open_terminal(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").args(["-a", "Terminal", &path]).spawn();
    #[cfg(windows)]
    let r = {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_CONSOLE: u32 = 0x10;
        // Windows Terminal when installed, otherwise PowerShell.
        std::process::Command::new("wt")
            .args(["-d", &path])
            .spawn()
            .or_else(|_| {
                std::process::Command::new("powershell")
                    .args(["-NoExit", "-Command", &format!("Set-Location -LiteralPath '{}'", path.replace('\'', "''"))])
                    .creation_flags(CREATE_NEW_CONSOLE)
                    .spawn()
            })
    };
    #[cfg(not(any(windows, target_os = "macos")))]
    let r = std::process::Command::new("x-terminal-emulator").current_dir(&path).spawn();
    r.map(|_| ()).map_err(|e| format!("ターミナルを開けません: {e}"))
}

/// Runs a command in a new window of a terminal outside Folio: on Windows `kind` picks the Command
/// Prompt ("cmd") or PowerShell ("powershell"); elsewhere it is the OS terminal app. With
/// `keep_open` false the window closes when the command ends.
#[tauri::command]
pub fn run_in_shell_window(command: String, cwd: Option<String>, kind: String, keep_open: bool) -> Result<(), String> {
    let dir = cwd
        .filter(|d| std::path::Path::new(d).is_dir())
        .or_else(|| dirs::home_dir().map(|h| h.to_string_lossy().into_owned()))
        .unwrap_or_else(|| ".".into());
    #[cfg(windows)]
    let r = {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_CONSOLE: u32 = 0x10;
        let mut c = if kind == "powershell" {
            let mut c = std::process::Command::new("powershell");
            c.arg("-NoLogo");
            if keep_open {
                c.arg("-NoExit");
            }
            c.args(["-Command", &command]);
            c
        } else {
            // cmd parses its own command line: pass it as is, not quoted the way Rust quotes args.
            let mut c = std::process::Command::new("cmd");
            c.raw_arg(format!("/{} {}", if keep_open { "K" } else { "C" }, command));
            c
        };
        c.current_dir(&dir).creation_flags(CREATE_NEW_CONSOLE).spawn()
    };
    #[cfg(target_os = "macos")]
    let r = {
        let _ = kind;
        let q = |s: &str| format!("'{}'", s.replace('\'', "'\\''"));
        let line = format!("cd {} && {}{}", q(&dir), command, if keep_open { "" } else { "; exit" });
        let esc = line.replace('\\', "\\\\").replace('"', "\\\"");
        std::process::Command::new("osascript")
            .args(["-e", &format!("tell application \"Terminal\"\nactivate\ndo script \"{esc}\"\nend tell")])
            .spawn()
    };
    #[cfg(not(any(windows, target_os = "macos")))]
    let r = {
        let _ = kind;
        let script = if keep_open { format!("{command}; exec \"${{SHELL:-sh}}\"") } else { command };
        std::process::Command::new("x-terminal-emulator").current_dir(&dir).args(["-e", "sh", "-c", &script]).spawn()
    };
    r.map(|_| ()).map_err(|e| format!("ターミナルを開けません: {e}"))
}

/// macOS Quick Look (the same preview Finder shows on Space).
#[tauri::command]
pub fn quick_look(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("qlmanage")
            .args(["-p", &path])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        Err("unsupported".into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    kind: String,
    pub(crate) text: Option<String>,
    count: Option<usize>,
    truncated: bool,
    /// Folders: the first items (folders first, then by name).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    items: Vec<PreviewItem>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewItem {
    name: String,
    is_dir: bool,
}

/// The first items of a folder for the preview, and how many there are.
fn folder_preview(p: &Path) -> (Option<usize>, Vec<PreviewItem>) {
    let Ok(rd) = fs::read_dir(p) else { return (None, Vec::new()) };
    folder_items(rd.flatten().map(|e| (e.file_name().to_string_lossy().into_owned(), e.file_type().map(|t| t.is_dir()).unwrap_or(false))))
}

fn folder_items(items: impl Iterator<Item = (String, bool)>) -> (Option<usize>, Vec<PreviewItem>) {
    let mut all: Vec<PreviewItem> = items.map(|(name, is_dir)| PreviewItem { name, is_dir }).filter(|i| !i.name.starts_with('.')).collect();
    let count = all.len();
    all.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    all.truncate(40);
    (Some(count), all)
}

/// Whether a file really is a PDF: "%PDF-" within its first 1024 bytes (where readers look for
/// it). The preview shows a .pdf in a frame only then: the webview's file server guesses the type
/// from the contents and falls back to HTML, so a page named .pdf would otherwise run in Folio.
#[tauri::command]
pub async fn is_pdf(path: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || pdf_header(Path::new(&path))).await.unwrap_or(false)
}

fn pdf_header(path: &Path) -> bool {
    use std::io::Read;
    let mut head = Vec::with_capacity(1024);
    let Ok(f) = fs::File::open(path) else { return false };
    if f.take(1024).read_to_end(&mut head).is_err() {
        return false;
    }
    head.windows(5).any(|w| w == b"%PDF-")
}

#[cfg(test)]
mod pdf_tests {
    #[test]
    fn tells_pdf_from_other_contents() {
        let dir = std::env::temp_dir();
        let pdf = dir.join("folio-test-real.pdf");
        let fake = dir.join("folio-test-fake.pdf");
        std::fs::write(&pdf, b"%PDF-1.7\n%...").unwrap();
        std::fs::write(&fake, b"<html><script>alert(1)</script></html>").unwrap();
        assert!(super::pdf_header(&pdf));
        assert!(!super::pdf_header(&fake));
        assert!(!super::pdf_header(&dir.join("folio-test-missing.pdf")));
    }
}

/// Content for the preview pane: the start of text files, or the item count of folders.
#[tauri::command]
pub async fn read_preview(path: String) -> Result<Preview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        let meta = fs::metadata(&p).map_err(|e| e.to_string())?;
        if meta.is_dir() {
            let (count, items) = folder_preview(&p);
            return Ok(Preview { kind: "dir".into(), text: None, count, truncated: false, items });
        }
        use std::io::Read;
        let mut buf = Vec::with_capacity(PREVIEW_LIMIT.min(meta.len() as usize));
        fs::File::open(&p)
            .and_then(|f| f.take(PREVIEW_LIMIT as u64).read_to_end(&mut buf))
            .map_err(|e| e.to_string())?;
        Ok(file_preview(&buf, meta.len()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// How much of a file the preview reads.
pub const PREVIEW_LIMIT: usize = 128 * 1024;

/// The preview of a file from its first bytes (at most PREVIEW_LIMIT) and its full size.
pub fn file_preview(buf: &[u8], len: u64) -> Preview {
    // UTF-8 (allowing a char cut at the limit); otherwise whatever encoding it is in
    // (UTF-16 with a BOM, Shift_JIS, EUC-JP…, as in grep). Binary files have NUL bytes.
    let text = match std::str::from_utf8(buf) {
        Ok(t) => Some(t.to_string()),
        Err(e) if buf.len() == PREVIEW_LIMIT && e.valid_up_to() + 4 > buf.len() => Some(String::from_utf8_lossy(&buf[..e.valid_up_to()]).into_owned()),
        Err(_) => crate::grep::decode(buf).map(|(t, _)| t),
    }
    .filter(|t| !t.contains('\0'));
    match text {
        Some(t) => Preview { kind: "text".into(), text: Some(t), count: None, truncated: len as usize > PREVIEW_LIMIT, items: Vec::new() },
        None => Preview { kind: "binary".into(), text: None, count: None, truncated: false, items: Vec::new() },
    }
}

/// The preview of a folder from (name, is folder) of what is in it.
pub fn dir_preview(items: impl Iterator<Item = (String, bool)>) -> Preview {
    let (count, items) = folder_items(items);
    Preview { kind: "dir".into(), text: None, count, truncated: false, items }
}

/// The server URL behind a network path, so a dropped connection can be re-established.
/// macOS: read from the mount table (e.g. "//user@nas/share on /Volumes/share (smbfs, ...)").
/// Windows: the UNC share itself.
#[tauri::command]
pub async fn mount_source(path: String) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || mount_source_of(&path)).await.ok().flatten()
}

#[cfg(target_os = "macos")]
fn mount_source_of(path: &str) -> Option<String> {
    let out = std::process::Command::new("mount").output().ok()?;
    let table = String::from_utf8_lossy(&out.stdout);
    let mut best: Option<(usize, String)> = None;
    for line in table.lines() {
        let Some((src, rest)) = line.split_once(" on ") else { continue };
        let Some((point, opts)) = rest.split_once(" (") else { continue };
        let fstype = opts.split(',').next().unwrap_or("").trim();
        let scheme = match fstype {
            "smbfs" => "smb",
            "afpfs" => "afp",
            "nfs" => "nfs",
            "webdav" => "https",
            _ => continue,
        };
        if path != point && !path.starts_with(&format!("{point}/")) {
            continue;
        }
        let url = if scheme == "nfs" {
            src.split_once(':').map(|(h, p)| format!("nfs://{h}{p}"))?
        } else if src.contains("://") {
            src.to_string()
        } else {
            format!("{scheme}:{src}")
        };
        if best.as_ref().is_none_or(|(len, _)| point.len() > *len) {
            best = Some((point.len(), url));
        }
    }
    best.map(|(_, u)| u)
}

#[cfg(windows)]
fn mount_source_of(path: &str) -> Option<String> {
    let rest = path.strip_prefix(r"\\")?;
    let mut parts = rest.split('\\').filter(|p| !p.is_empty());
    Some(format!(r"\\{}\{}", parts.next()?, parts.next()?))
}

#[cfg(not(any(windows, target_os = "macos")))]
fn mount_source_of(_path: &str) -> Option<String> {
    None
}

/// Which of the given paths are folders (used when files are dropped onto favorites).
#[tauri::command]
pub fn dirs_of(paths: Vec<String>) -> Vec<String> {
    paths
        .into_iter()
        .map(|p| {
            let path = PathBuf::from(&p);
            if path.is_dir() { p } else { path.parent().map(s).unwrap_or(p) }
        })
        .collect()
}

#[cfg(test)]
mod preview_tests {
    use super::*;

    #[test]
    fn previews_text_in_other_encodings() {
        let (sjis, _, _) = encoding_rs::SHIFT_JIS.encode("こんにちは、世界。日本語のメモです。");
        let p = file_preview(&sjis, sjis.len() as u64);
        assert_eq!(p.kind, "text");
        assert_eq!(p.text.as_deref(), Some("こんにちは、世界。日本語のメモです。"));

        let mut utf16 = vec![0xFF, 0xFE];
        utf16.extend("メモ\r\nabc".encode_utf16().flat_map(u16::to_le_bytes));
        let p = file_preview(&utf16, utf16.len() as u64);
        assert_eq!(p.kind, "text");
        assert_eq!(p.text.as_deref(), Some("メモ\r\nabc"));
    }

    #[test]
    fn binary_stays_binary() {
        let p = file_preview(&[0x89, b'P', b'N', b'G', 0, 0, 0, 0x0d, 0xff, 0xfe], 10);
        assert_eq!(p.kind, "binary");
    }
}

#[cfg(test)]
mod flat_tests {
    use super::*;

    #[test]
    fn flat_view_lists_files_of_all_subfolders() {
        let d = std::env::temp_dir().join(format!("folio-flat-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("a/b")).unwrap();
        fs::create_dir_all(d.join(".git")).unwrap();
        for p in ["top.txt", "a/one.txt", "a/b/two.txt", ".git/config"] {
            fs::write(d.join(p), "1").unwrap();
        }
        // A link back up must not send it round in circles.
        #[cfg(unix)]
        std::os::unix::fs::symlink(&d, d.join("a/loop")).unwrap();
        let list = |hidden, max| {
            let (e, more) = flat_entries(&d, hidden, max).unwrap();
            let mut v: Vec<_> = e.into_iter().map(|e| (e.name, e.dir.map(|d| d.replace('\\', "/")))).collect();
            v.sort();
            (v, more)
        };
        let f = |n: &str, d: Option<&str>| (n.to_string(), d.map(str::to_string));
        assert_eq!(list(false, 100), (vec![f("one.txt", Some("a")), f("top.txt", None), f("two.txt", Some("a/b"))], false));
        assert_eq!(list(true, 100).0.len(), 4);
        // Cut short: the files nearest the top are the ones that stay.
        assert_eq!(list(false, 1), (vec![f("top.txt", None)], true));
        let root = "/日本 語/a&b";
        let url = "folio://flat?root=%2F%E6%97%A5%E6%9C%AC+%E8%AA%9E%2Fa%26b&hidden=1";
        assert_eq!(flat_root(url), Some((PathBuf::from(root), true)));
        assert_eq!(flat_root("folio://trash"), None);
        fs::remove_dir_all(&d).ok();
    }
}
