//! Small JSON files in the app's config folder (settings, last session).
//! The folder is per app identifier, so the dev build and the installed app never share data.

use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

fn file(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    if !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("invalid name".into());
    }
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{name}.json")))
}

#[tauri::command]
pub fn load_json(app: AppHandle, name: String) -> Result<Option<String>, String> {
    let p = file(&app, &name)?;
    Ok(fs::read_to_string(p).ok())
}

/// Written to a temp file and renamed, so a crash mid-write never leaves a broken file.
#[tauri::command]
pub fn save_json(app: AppHandle, name: String, data: String) -> Result<(), String> {
    let p = file(&app, &name)?;
    let tmp = p.with_extension("json.tmp");
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn config_dir(app: AppHandle) -> String {
    app.path().app_config_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Settings export: writes text to a file the user chose in a save dialog.
#[tauri::command]
pub fn write_text_file(path: String, data: String) -> Result<(), String> {
    fs::write(&path, data).map_err(|e| format!("{path}: {e}"))
}

/// Settings import: reads a file the user chose (small files only).
#[tauri::command]
pub fn read_text_file(path: String) -> Result<String, String> {
    let meta = fs::metadata(&path).map_err(|e| format!("{path}: {e}"))?;
    if meta.len() > 8 * 1024 * 1024 {
        return Err("ファイルが大きすぎます".into());
    }
    fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))
}

static DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// Remembers the config folder for code that has no AppHandle at hand. Runs before the windows
/// are made: they can start asking for folders (and so tags) before the app's own `setup`.
pub fn init(app: &AppHandle) {
    if let Ok(d) = app.path().app_config_dir() {
        let _ = DIR.set(d);
    }
}

#[allow(dead_code)]
pub fn dir() -> Option<&'static std::path::Path> {
    DIR.get().map(PathBuf::as_path)
}

#[allow(dead_code)]
pub fn read_json_file(name: &str) -> Option<String> {
    fs::read_to_string(DIR.get()?.join(format!("{name}.json"))).ok()
}

#[allow(dead_code)]
pub fn write_json_file(name: &str, data: &str) -> Result<(), String> {
    let dir = DIR.get().ok_or("設定フォルダが見つかりません")?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let p = dir.join(format!("{name}.json"));
    let tmp = p.with_extension("json.tmp");
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &p).map_err(|e| e.to_string())
}
