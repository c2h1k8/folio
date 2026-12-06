//! Filesystem commands exposed to the UI.

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    name: String,
    path: String,
    is_dir: bool,
    is_symlink: bool,
    hidden: bool,
    size: u64,
    /// Milliseconds since the Unix epoch; 0 when unknown.
    modified: u64,
    ext: String,
}

#[derive(Serialize)]
pub struct Crumb {
    name: String,
    path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    path: String,
    parent: Option<String>,
    crumbs: Vec<Crumb>,
    entries: Vec<Entry>,
}

#[derive(Serialize)]
pub struct Place {
    name: String,
    path: String,
    kind: String,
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

#[cfg(not(windows))]
fn is_hidden(name: &str, _meta: &fs::Metadata) -> bool {
    name.starts_with('.')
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

fn read_listing(path: &Path) -> Result<Listing, String> {
    let rd = fs::read_dir(path).map_err(|e| format!("{}: {e}", s(path)))?;
    let mut entries = Vec::new();
    for item in rd.flatten() {
        let name = item.file_name().to_string_lossy().into_owned();
        let p = item.path();
        let Ok(lmeta) = item.metadata().or_else(|_| fs::symlink_metadata(&p)) else {
            continue;
        };
        let is_symlink = lmeta.file_type().is_symlink();
        // Follow links so a link to a folder behaves like a folder.
        let meta = if is_symlink {
            fs::metadata(&p).unwrap_or(lmeta)
        } else {
            lmeta
        };
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let is_dir = meta.is_dir();
        let ext = if is_dir {
            String::new()
        } else {
            p.extension()
                .map(|e| e.to_string_lossy().to_lowercase())
                .unwrap_or_default()
        };
        entries.push(Entry {
            hidden: is_hidden(&name, &meta),
            name,
            path: s(&p),
            is_dir,
            is_symlink,
            size: if is_dir { 0 } else { meta.len() },
            modified,
            ext,
        });
    }
    Ok(Listing {
        path: s(path),
        parent: path.parent().map(s),
        crumbs: crumbs_for(path),
        entries,
    })
}

/// Listing runs off the main thread so slow network shares never freeze the UI.
#[tauri::command]
pub async fn list_dir(path: String) -> Result<Listing, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(shares) = crate::network::list_shares(&path) {
            return shares.map(|list| share_listing(&path, list));
        }
        let p = PathBuf::from(&path);
        if !p.is_dir() {
            return Err(format!("フォルダが見つかりません: {path}"));
        }
        read_listing(&p)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn home_dir() -> String {
    dirs::home_dir().map(|p| s(&p)).unwrap_or_else(|| "/".into())
}

#[tauri::command]
pub fn places() -> Vec<Place> {
    let mut out = Vec::new();
    let mut push = |name: &str, p: Option<PathBuf>, kind: &str| {
        if let Some(p) = p.filter(|p| p.is_dir()) {
            out.push(Place { name: name.into(), path: s(&p), kind: kind.into() });
        }
    };
    push("ホーム", dirs::home_dir(), "home");
    push("デスクトップ", dirs::desktop_dir(), "desktop");
    push("書類", dirs::document_dir(), "documents");
    push("ダウンロード", dirs::download_dir(), "downloads");
    push("ピクチャ", dirs::picture_dir(), "pictures");
    push("ミュージック", dirs::audio_dir(), "music");
    push("ムービー", dirs::video_dir(), "videos");

    // Volumes: local disks, USB drives and mounted network shares (SMB/NFS/AFP).
    #[cfg(target_os = "macos")]
    if let Ok(rd) = fs::read_dir("/Volumes") {
        for v in rd.flatten() {
            let p = v.path();
            out.push(Place {
                name: v.file_name().to_string_lossy().into_owned(),
                path: s(&p),
                kind: "volume".into(),
            });
        }
    }
    #[cfg(windows)]
    for letter in b'A'..=b'Z' {
        let root = format!("{}:\\", letter as char);
        if Path::new(&root).exists() {
            out.push(Place { name: root.clone(), path: root, kind: "volume".into() });
        }
    }
    #[cfg(target_os = "linux")]
    {
        out.push(Place { name: "/".into(), path: "/".into(), kind: "volume".into() });
        for base in ["/media", "/mnt"] {
            if let Ok(rd) = fs::read_dir(base) {
                for v in rd.flatten() {
                    out.push(Place {
                        name: v.file_name().to_string_lossy().into_owned(),
                        path: s(&v.path()),
                        kind: "volume".into(),
                    });
                }
            }
        }
    }
    out
}

#[tauri::command]
pub fn open_path(path: String) -> Result<(), String> {
    tauri_plugin_opener::open_path(path, None::<&str>).map_err(|e| e.to_string())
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

/// Moves items to the OS trash / Recycle Bin, so "Put Back" keeps working.
#[tauri::command]
pub async fn trash_paths(paths: Vec<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || trash::delete_all(&paths).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

fn validate_name(name: &str) -> Result<(), String> {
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

/// Finds a free name like "report 2.txt" when the target already exists.
fn unique_target(dir: &Path, name: &std::ffi::OsStr) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let orig = Path::new(name);
    let stem = orig.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = orig.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    (2..)
        .map(|n| dir.join(format!("{stem} {n}{ext}")))
        .find(|p| !p.exists())
        .expect("unbounded range always yields")
}

fn copy_recursive(from: &Path, to: &Path) -> std::io::Result<()> {
    let meta = fs::symlink_metadata(from)?;
    if meta.is_dir() {
        fs::create_dir(to)?;
        for item in fs::read_dir(from)? {
            let item = item?;
            copy_recursive(&item.path(), &to.join(item.file_name()))?;
        }
    } else if meta.file_type().is_symlink() {
        let target = fs::read_link(from)?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, to)?;
        #[cfg(windows)]
        {
            if fs::metadata(from).map(|m| m.is_dir()).unwrap_or(false) {
                std::os::windows::fs::symlink_dir(target, to)?;
            } else {
                std::os::windows::fs::symlink_file(target, to)?;
            }
        }
    } else {
        fs::copy(from, to)?;
    }
    Ok(())
}

fn transfer(sources: Vec<String>, dest: String, is_move: bool) -> Result<Vec<String>, String> {
    let dest_dir = PathBuf::from(&dest);
    if !dest_dir.is_dir() {
        return Err(format!("コピー先が見つかりません: {dest}"));
    }
    let mut created = Vec::new();
    for src in sources {
        let from = PathBuf::from(&src);
        let Some(name) = from.file_name() else { continue };
        if dest_dir.starts_with(&from) {
            return Err(format!("フォルダをそれ自身の中にコピーできません: {src}"));
        }
        // Moving within the same folder is a no-op.
        if is_move && from.parent() == Some(dest_dir.as_path()) {
            continue;
        }
        let to = unique_target(&dest_dir, name);
        let res = if is_move {
            // rename is instant on the same volume; across volumes fall back to copy + delete.
            fs::rename(&from, &to).or_else(|_| {
                copy_recursive(&from, &to)?;
                if from.is_dir() { fs::remove_dir_all(&from) } else { fs::remove_file(&from) }
            })
        } else {
            copy_recursive(&from, &to)
        };
        res.map_err(|e| format!("{src}: {e}"))?;
        created.push(s(&to));
    }
    Ok(created)
}

#[tauri::command]
pub async fn copy_paths(sources: Vec<String>, dest: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || transfer(sources, dest, false))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn move_paths(sources: Vec<String>, dest: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || transfer(sources, dest, true))
        .await
        .map_err(|e| e.to_string())?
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
                ext: String::new(),
            })
            .collect(),
    }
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
    text: Option<String>,
    count: Option<usize>,
    truncated: bool,
}

/// Content for the preview pane: the start of text files, or the item count of folders.
#[tauri::command]
pub async fn read_preview(path: String) -> Result<Preview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        let meta = fs::metadata(&p).map_err(|e| e.to_string())?;
        if meta.is_dir() {
            let count = fs::read_dir(&p).map(|rd| rd.count()).ok();
            return Ok(Preview { kind: "dir".into(), text: None, count, truncated: false });
        }
        const LIMIT: usize = 128 * 1024;
        use std::io::Read;
        let mut buf = Vec::with_capacity(LIMIT.min(meta.len() as usize));
        fs::File::open(&p)
            .and_then(|f| f.take(LIMIT as u64).read_to_end(&mut buf))
            .map_err(|e| e.to_string())?;
        // Text if valid UTF-8 (allowing a char cut at the limit) and free of NUL bytes.
        let text = match std::str::from_utf8(&buf) {
            Ok(t) => Some(t.to_string()),
            Err(e) if buf.len() == LIMIT && e.valid_up_to() + 4 > buf.len() => {
                Some(String::from_utf8_lossy(&buf[..e.valid_up_to()]).into_owned())
            }
            Err(_) => None,
        }
        .filter(|t| !t.contains('\0'));
        Ok(match text {
            Some(t) => Preview { kind: "text".into(), text: Some(t), count: None, truncated: meta.len() as usize > LIMIT },
            None => Preview { kind: "binary".into(), text: None, count: None, truncated: false },
        })
    })
    .await
    .map_err(|e| e.to_string())?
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
