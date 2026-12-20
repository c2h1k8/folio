//! Folder change notifications, one watcher per open tab.

use notify::RecursiveMode;
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, Debouncer};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

#[derive(Default)]
pub struct Watchers(Mutex<HashMap<String, Debouncer<notify::RecommendedWatcher>>>);

#[derive(Clone, Serialize)]
struct FsChange {
    id: String,
    path: String,
}

/// The trash view's virtual path; watching it watches the OS trash folders instead.
const TRASH_URL: &str = "folio://trash";

/// Starts watching `path` for tab `id`, replacing any earlier watcher of that tab.
/// Returns false when the OS cannot watch it (common on network shares); the UI then polls.
#[tauri::command]
pub fn watch_dir(app: AppHandle, state: State<Watchers>, id: String, path: String) -> bool {
    let mut map = state.0.lock().unwrap();
    map.remove(&id);
    let (eid, epath) = (id.clone(), path.clone());
    let Ok(mut debouncer) = new_debouncer(Duration::from_millis(250), move |res: DebounceEventResult| {
        if res.is_ok() {
            let _ = app.emit("fs-change", FsChange { id: eid.clone(), path: epath.clone() });
        }
    }) else {
        return false;
    };
    let targets = if path == TRASH_URL { trash_dirs() } else { vec![PathBuf::from(&path)] };
    let mut any = false;
    for t in &targets {
        any |= debouncer.watcher().watch(t, RecursiveMode::NonRecursive).is_ok();
    }
    if !any {
        return false;
    }
    map.insert(id, debouncer);
    true
}

#[tauri::command]
pub fn unwatch_dir(state: State<Watchers>, id: String) {
    state.0.lock().unwrap().remove(&id);
}

/// The folders the OS keeps trashed items in, for watching the trash view.
#[cfg(target_os = "macos")]
fn trash_dirs() -> Vec<PathBuf> {
    dirs::home_dir().map(|h| vec![h.join(".Trash")]).unwrap_or_default()
}

/// Windows: the current user's `X:\$Recycle.Bin\<SID>` on every local disk.
/// Other users' folders there can't be opened, so the readable ones are ours.
/// (Only fixed drives: a disconnected network drive could hang here.)
#[cfg(windows)]
fn trash_dirs() -> Vec<PathBuf> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, GetLogicalDrives};
    const DRIVE_FIXED: u32 = 3;
    let mask = unsafe { GetLogicalDrives() };
    (0..26u8)
        .filter(|i| mask & (1 << i) != 0)
        .map(|i| (b'A' + i) as char)
        .filter(|l| {
            let root: Vec<u16> = std::ffi::OsStr::new(&format!("{l}:\\")).encode_wide().chain(Some(0)).collect();
            (unsafe { GetDriveTypeW(root.as_ptr()) }) == DRIVE_FIXED
        })
        .filter_map(|l| std::fs::read_dir(format!("{l}:\\$Recycle.Bin")).ok())
        .flat_map(|rd| rd.flatten().map(|e| e.path()))
        .filter(|p| p.is_dir() && std::fs::read_dir(p).is_ok())
        .collect()
}

#[cfg(not(any(windows, target_os = "macos")))]
fn trash_dirs() -> Vec<PathBuf> {
    dirs::data_dir().map(|d| vec![d.join("Trash").join("files")]).unwrap_or_default()
}
