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
