//! Folder change notifications, one watcher per open tab.

use notify::RecursiveMode;
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, Debouncer};
use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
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
    if debouncer.watcher().watch(Path::new(&path), RecursiveMode::NonRecursive).is_err() {
        return false;
    }
    map.insert(id, debouncer);
    true
}

#[tauri::command]
pub fn unwatch_dir(state: State<Watchers>, id: String) {
    state.0.lock().unwrap().remove(&id);
}
