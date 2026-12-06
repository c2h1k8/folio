//! Migemo: typing romaji finds Japanese names ("kaigi" → 会議・かいぎ・カイギ…).
//! The dictionary (GPL, from oguna/migemo-compact-dict-latest) is not shipped with Folio: the
//! user downloads it from Settings, and it is kept in the app's data folder.

use rustmigemo::migemo::compact_dictionary::CompactDictionary;
use rustmigemo::migemo::query::query;
use rustmigemo::migemo::regex_generator::RegexOperator;
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use tauri::{AppHandle, Manager, State};

const DICT_URL: &str = "https://github.com/oguna/migemo-compact-dict-latest/releases/download/v0.2/migemo-compact-dict";

#[derive(Default, Clone)]
pub struct Migemo {
    dict: Arc<RwLock<Option<CompactDictionary>>>,
    cache: Arc<Mutex<HashMap<String, String>>>,
}

fn dict_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("migemo-compact-dict"))
}

impl Migemo {
    pub fn load(&self, app: &AppHandle) {
        let Some(p) = dict_path(app) else { return };
        let me = self.clone();
        std::thread::spawn(move || {
            if let Ok(bytes) = std::fs::read(&p) {
                *me.dict.write().unwrap() = Some(CompactDictionary::new(&bytes));
                me.cache.lock().unwrap().clear();
            }
        });
    }

    /// Regex for one romaji word, or None when it isn't one (or no dictionary).
    pub fn pattern(&self, word: &str) -> Option<String> {
        if word.len() < 2 || !word.bytes().all(|b| b.is_ascii_alphabetic() || b == b'-') {
            return None;
        }
        let word = word.to_ascii_lowercase();
        if let Some(p) = self.cache.lock().unwrap().get(&word) {
            return Some(p.clone());
        }
        let guard = self.dict.read().unwrap();
        let dict = guard.as_ref()?;
        let p = query(word.clone(), dict, &RegexOperator::Default);
        let mut cache = self.cache.lock().unwrap();
        if cache.len() > 2000 {
            cache.clear();
        }
        cache.insert(word, p.clone());
        Some(p)
    }

    pub fn ready(&self) -> bool {
        self.dict.read().unwrap().is_some()
    }
}

#[derive(Serialize)]
pub struct Status {
    installed: bool,
    ready: bool,
}

#[tauri::command]
pub fn migemo_status(app: AppHandle, state: State<Migemo>) -> Status {
    Status { installed: dict_path(&app).is_some_and(|p| p.exists()), ready: state.ready() }
}

#[tauri::command]
pub fn migemo_query(state: State<Migemo>, word: String) -> Option<String> {
    state.pattern(&word)
}

/// Downloads the dictionary (about 2 MB) with the OS's curl (macOS, Windows 10+).
#[tauri::command]
pub async fn migemo_install(app: AppHandle, state: State<'_, Migemo>) -> Result<(), String> {
    let p = dict_path(&app).ok_or("保存先がありません")?;
    let me = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(p.parent().unwrap()).map_err(|e| e.to_string())?;
        let tmp = p.with_extension("download");
        let mut cmd = std::process::Command::new("curl");
        cmd.args(["-fsSL", "--retry", "2", "-o"]).arg(&tmp).arg(DICT_URL);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // no console window
        }
        let out = cmd.output().map_err(|e| format!("ダウンロードできません: {e}"))?;
        if !out.status.success() {
            return Err(format!("ダウンロードに失敗しました: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }
        let bytes = std::fs::read(&tmp).map_err(|e| e.to_string())?;
        if bytes.len() < 100_000 {
            let _ = std::fs::remove_file(&tmp);
            return Err("辞書ファイルが正しくありません".into());
        }
        std::fs::rename(&tmp, &p).map_err(|e| e.to_string())?;
        *me.dict.write().unwrap() = Some(CompactDictionary::new(&bytes));
        me.cache.lock().unwrap().clear();
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn migemo_uninstall(app: AppHandle, state: State<Migemo>) {
    if let Some(p) = dict_path(&app) {
        let _ = std::fs::remove_file(p);
    }
    *state.dict.write().unwrap() = None;
}

#[cfg(test)]
mod tests {
    /// Needs the dictionary: MIGEMO_DICT=/path/to/migemo-compact-dict cargo test migemo
    #[test]
    fn romaji_finds_japanese() {
        let Ok(p) = std::env::var("MIGEMO_DICT") else { return };
        let m = super::Migemo::default();
        *m.dict.write().unwrap() = Some(super::CompactDictionary::new(&std::fs::read(p).unwrap()));
        let re = regex::Regex::new(&m.pattern("kaigi").unwrap()).unwrap();
        assert!(re.is_match("会議資料.xlsx") && re.is_match("かいぎ") && !re.is_match("報告"));
        assert!(m.pattern("a").is_none() && m.pattern("abc1").is_none());
    }
}
