//! Folders kept in sync by a cloud service (Google Drive, OneDrive, Dropbox, iCloud Drive, Box…),
//! and files that are only online: reading those downloads them, so Folio never does it unasked.

use std::collections::HashSet;
use std::fs::Metadata;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, RwLock};

/// A synced folder: the service, and whose it is (told apart by this when a service has several).
struct Found {
    service: String,
    account: String,
    path: PathBuf,
}

/// Synced folders as (name, path), each folder once. The account is in the name only when the
/// same service appears more than once.
pub fn folders() -> Vec<(String, PathBuf)> {
    let mut found = imp::find();
    // Older clients keep a plain folder in the home folder. Used only for services not found yet.
    if let Some(home) = dirs::home_dir() {
        for (dir, service) in [("Dropbox", "Dropbox"), ("Google Drive", "Google Drive"), ("My Drive", "Google Drive"), ("マイドライブ", "Google Drive"), ("OneDrive", "OneDrive"), ("Box", "Box")] {
            let path = home.join(dir);
            if !found.iter().any(|f| f.service == service) && path.is_dir() {
                found.push(Found { service: service.into(), account: String::new(), path });
            }
        }
    }
    label(found)
}

fn label(found: Vec<Found>) -> Vec<(String, PathBuf)> {
    let mut seen = HashSet::new();
    let found: Vec<Found> = found.into_iter().filter(|f| seen.insert(key(&f.path))).collect();
    let mut out: Vec<(String, PathBuf)> = found
        .iter()
        .map(|f| {
            let several = found.iter().filter(|o| o.service == f.service).count() > 1;
            let name = if several && !f.account.is_empty() { format!("{}（{}）", f.service, f.account) } else { f.service.clone() };
            (name, f.path.clone())
        })
        .collect();
    out.sort_by_key(|(name, _)| name.to_lowercase());
    out
}

/// The same for every path to one folder (~/Dropbox is often a link to the real one).
fn key(p: &Path) -> String {
    let real = p.canonicalize().unwrap_or_else(|_| p.to_path_buf()).to_string_lossy().into_owned();
    if cfg!(windows) { real.trim_start_matches(r"\\?\").trim_end_matches('\\').to_lowercase() } else { real }
}

/// "GoogleDrive" → "Google Drive".
#[cfg(any(windows, target_os = "macos", test))]
fn service_name(id: &str) -> String {
    match id {
        "GoogleDrive" | "GoogleDriveFS" => "Google Drive",
        "iCloudDrive" => "iCloud Drive",
        "iCloudPhotos" => "iCloud Photos",
        "ProtonDrive" => "Proton Drive",
        other => other,
    }
    .into()
}

/// A folder in ~/Library/CloudStorage: "GoogleDrive-me@example.com" → service and account.
#[cfg(any(target_os = "macos", test))]
fn parse_storage(name: &str) -> (String, String) {
    let (id, account) = name.split_once('-').unwrap_or((name, ""));
    let account = match account.strip_prefix("SharedLibraries-") {
        Some(org) => format!("{org} 共有"),
        None if account == "Personal" => "個人用".into(),
        None => account.into(),
    };
    (service_name(id), account)
}

/// Whether the system marks the file as only online.
#[cfg(target_os = "macos")]
fn marked_online(meta: &Metadata) -> bool {
    use std::os::macos::fs::MetadataExt;
    const SF_DATALESS: u32 = 0x4000_0000; // <sys/stat.h>
    meta.is_file() && meta.st_flags() & SF_DATALESS != 0
}

#[cfg(windows)]
fn marked_online(meta: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    // FILE_ATTRIBUTE_OFFLINE, _RECALL_ON_OPEN, _RECALL_ON_DATA_ACCESS
    const ONLINE: u32 = 0x1000 | 0x4_0000 | 0x40_0000;
    meta.is_file() && meta.file_attributes() & ONLINE != 0
}

#[cfg(not(any(windows, target_os = "macos")))]
fn marked_online(_meta: &Metadata) -> bool {
    false
}

/// Drives a sync app streams from without marking what is only online (Google Drive on Windows).
/// Every file there may be online, until the user has let Folio read it.
static STREAMED: RwLock<Vec<PathBuf>> = RwLock::new(Vec::new());
/// Files on those drives the user let Folio read, since it started.
static ALLOWED: LazyLock<RwLock<HashSet<PathBuf>>> = LazyLock::new(Default::default);

fn may_be_online(path: &Path) -> bool {
    STREAMED.read().unwrap().iter().any(|d| path.starts_with(d)) && !ALLOWED.read().unwrap().contains(path)
}

/// Whether reading the file would (or, on a streamed drive, could) download it.
pub fn online_only(path: &Path, meta: &Metadata) -> bool {
    marked_online(meta) || (meta.is_file() && may_be_online(path))
}

/// `online_only` for a path (false when it can't be read).
pub fn is_online_only(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| online_only(path, &m))
}

/// The user agreed to download this file: don't ask again for it.
pub fn allow(path: &Path) {
    if may_be_online(path) {
        ALLOWED.write().unwrap().insert(path.to_path_buf());
    }
}

/// Downloads an online-only file, when the user asks to see it: the first read makes the sync
/// app fetch it, and returns when it is there.
#[tauri::command]
pub async fn cloud_fetch(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Read;
        std::fs::File::open(&path).and_then(|mut f| f.read(&mut [0u8; 1])).map_err(|e| e.to_string())?;
        allow(Path::new(&path));
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
pub struct Online {
    paths: Vec<String>,
    /// Their sizes together.
    bytes: u64,
}

/// Which of these files are only online, to ask before an operation that reads them.
#[tauri::command]
pub async fn cloud_online(paths: Vec<String>) -> Online {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Online { paths: Vec::new(), bytes: 0 };
        for p in paths {
            let path = Path::new(&p);
            if let Ok(m) = std::fs::metadata(path)
                && online_only(path, &m)
            {
                out.bytes += m.len();
                out.paths.push(p);
            }
        }
        out
    })
    .await
    .unwrap_or(Online { paths: Vec::new(), bytes: 0 })
}

#[cfg(target_os = "macos")]
mod imp {
    use super::{Found, parse_storage};

    pub fn find() -> Vec<Found> {
        let Some(lib) = dirs::home_dir().map(|h| h.join("Library")) else { return Vec::new() };
        let mut out = vec![Found { service: "iCloud Drive".into(), account: String::new(), path: lib.join("Mobile Documents/com~apple~CloudDocs") }];
        for e in std::fs::read_dir(lib.join("CloudStorage")).into_iter().flatten().flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if !name.starts_with('.') {
                let (service, account) = parse_storage(&name);
                out.push(Found { service, account, path: e.path() });
            }
        }
        out.retain(|f| f.path.is_dir());
        out
    }
}

#[cfg(windows)]
mod imp {
    use super::{Found, service_name};
    use std::path::{Path, PathBuf};
    use winreg::RegKey;
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};

    pub fn find() -> Vec<Found> {
        let mut out = Vec::new();
        google_drives(&mut out);
        *super::STREAMED.write().unwrap() = out.iter().map(|f| f.path.clone()).collect();
        onedrive(&mut out);
        dropbox(&mut out);
        sync_roots(&mut out);
        out.retain(|f| f.path.is_dir());
        out
    }

    /// Google Drive makes a drive of its own, labelled "Google Drive" (with several accounts,
    /// "me@example.com - Google…").
    fn google_drives(out: &mut Vec<Found>) {
        for letter in b'A'..=b'Z' {
            let root = format!("{}:\\", letter as char);
            let Some(label) = volume_label(&root) else { continue };
            if label.contains("Google Drive") || label.contains(" - Google") {
                let account = label.split_once(" - ").map(|(a, _)| a.to_string()).unwrap_or_default();
                out.push(Found { service: "Google Drive".into(), account, path: root.into() });
            }
        }
    }

    fn volume_label(root: &str) -> Option<String> {
        use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, GetVolumeInformationW};
        const DRIVE_REMOVABLE: u32 = 2;
        const DRIVE_FIXED: u32 = 3;
        let wide: Vec<u16> = root.encode_utf16().chain([0]).collect();
        let mut buf = [0u16; 261];
        unsafe {
            // Network drives are left alone: one that is unreachable takes long to answer.
            if !matches!(GetDriveTypeW(wide.as_ptr()), DRIVE_REMOVABLE | DRIVE_FIXED) {
                return None;
            }
            let null = std::ptr::null_mut();
            if GetVolumeInformationW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32, null, null, null, std::ptr::null_mut(), 0) == 0 {
                return None;
            }
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Some(String::from_utf16_lossy(&buf[..len]))
    }

    fn onedrive(out: &mut Vec<Found>) {
        let Ok(accounts) = RegKey::predef(HKEY_CURRENT_USER).open_subkey(r"Software\Microsoft\OneDrive\Accounts") else { return };
        for id in accounts.enum_keys().flatten() {
            let Ok(k) = accounts.open_subkey(&id) else { continue };
            let Ok(path) = k.get_value::<String, _>("UserFolder") else { continue };
            if path.is_empty() {
                continue;
            }
            let account = if id == "Personal" { "個人用".into() } else { k.get_value("DisplayName").unwrap_or(id) };
            out.push(Found { service: "OneDrive".into(), account, path: path.into() });
        }
    }

    fn dropbox(out: &mut Vec<Found>) {
        let info = [dirs::data_local_dir(), dirs::config_dir()].into_iter().flatten().find_map(|d| std::fs::read_to_string(d.join(r"Dropbox\info.json")).ok());
        let Some(serde_json::Value::Object(map)) = info.and_then(|s| serde_json::from_str(&s).ok()) else { return };
        for (id, v) in map {
            if let Some(path) = v.get("path").and_then(|p| p.as_str()) {
                let account = if id == "personal" { "個人用".into() } else { "会社用".into() };
                out.push(Found { service: "Dropbox".into(), account, path: path.into() });
            }
        }
    }

    /// Every sync app that registers its folder with Explorer: iCloud Drive, Box…
    fn sync_roots(out: &mut Vec<Found>) {
        let Ok(roots) = RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager") else { return };
        let home = dirs::home_dir();
        let users = home.as_deref().and_then(Path::parent);
        for id in roots.enum_keys().flatten() {
            let Ok(k) = roots.open_subkey(format!(r"{id}\UserSyncRoots")) else { continue };
            for (sid, _) in k.enum_values().flatten() {
                let Ok(path) = k.get_value::<String, _>(&sid).map(PathBuf::from) else { continue };
                // The list covers every user of this computer.
                if users.is_some_and(|u| path.starts_with(u)) && !home.as_ref().is_some_and(|h| path.starts_with(h)) {
                    continue;
                }
                let account = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                out.push(Found { service: service_name(id.split('!').next().unwrap_or(&id)), account, path });
            }
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod imp {
    pub fn find() -> Vec<super::Found> {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(service: &str, account: &str, path: &str) -> Found {
        Found { service: service.into(), account: account.into(), path: path.into() }
    }

    #[test]
    fn reads_storage_folder_names() {
        let p = |n: &str| parse_storage(n);
        assert_eq!(p("GoogleDrive-me@example.com"), ("Google Drive".into(), "me@example.com".into()));
        assert_eq!(p("OneDrive-Personal"), ("OneDrive".into(), "個人用".into()));
        assert_eq!(p("OneDrive-SharedLibraries-Acme"), ("OneDrive".into(), "Acme 共有".into()));
        assert_eq!(p("Dropbox"), ("Dropbox".into(), String::new()));
    }

    #[test]
    fn names_the_account_only_when_needed() {
        let names = |f| label(f).into_iter().map(|(n, _)| n).collect::<Vec<_>>();
        assert_eq!(names(vec![found("OneDrive", "個人用", "/x/a"), found("Dropbox", "", "/x/d")]), ["Dropbox", "OneDrive"]);
        assert_eq!(names(vec![found("OneDrive", "A", "/x/a"), found("OneDrive", "B", "/x/b")]), ["OneDrive（A）", "OneDrive（B）"]);
        // The same folder found twice is one entry.
        assert_eq!(names(vec![found("OneDrive", "A", "/x/a"), found("OneDrive", "B", "/x/a")]), ["OneDrive"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_a_folder_is_the_same_folder() {
        let dir = std::env::temp_dir().join(format!("folio-cloud-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("real")).unwrap();
        std::os::unix::fs::symlink(dir.join("real"), dir.join("link")).unwrap();
        assert_eq!(key(&dir.join("real")), key(&dir.join("link")));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn files_on_a_streamed_drive_need_permission_once() {
        let dir = std::env::temp_dir().join(format!("folio-streamed-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (a, b) = (dir.join("a.txt"), dir.join("b.txt"));
        std::fs::write(&a, b"a").unwrap();
        std::fs::write(&b, b"b").unwrap();
        assert!(!is_online_only(&a));
        STREAMED.write().unwrap().push(dir.clone());
        assert!(is_online_only(&a) && is_online_only(&b) && !is_online_only(&dir));
        allow(&a);
        assert!(!is_online_only(&a) && is_online_only(&b));
        STREAMED.write().unwrap().retain(|d| d != &dir);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Prints what is found on this computer: cargo test cloud_here -- --ignored --nocapture
    #[test]
    #[ignore]
    fn cloud_here() {
        for (name, path) in folders() {
            let files = std::fs::read_dir(&path).unwrap().flatten().filter_map(|e| e.metadata().ok()).filter(|m| m.is_file());
            let (n, online) = files.fold((0, 0), |(n, o), m| (n + 1, o + marked_online(&m) as usize));
            println!("{name}: {} (files at the top: {n}, online only: {online})", path.display());
        }
    }
}
