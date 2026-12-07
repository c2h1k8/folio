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

/// Downloads the dictionary (about 2 MB). On Windows PowerShell goes first: it uses the system
/// proxy (and its sign-in) and the Windows certificate store, as company networks need; curl
/// does neither. curl is the fallback there, and the only way elsewhere.
#[tauri::command]
pub async fn migemo_install(app: AppHandle, state: State<'_, Migemo>) -> Result<(), String> {
    let p = dict_path(&app).ok_or("保存先がありません")?;
    let me = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(p.parent().unwrap()).map_err(|e| e.to_string())?;
        let tmp = p.with_extension("download");
        let mut errors = Vec::new();
        #[cfg(windows)]
        match download_powershell(&tmp) {
            Ok(()) => return install_file(&me, &tmp, &p, true),
            Err(e) => errors.push(format!("PowerShell: {e}")),
        }
        match download_curl(&tmp) {
            Ok(()) => install_file(&me, &tmp, &p, true),
            Err(e) => {
                errors.push(format!("curl: {e}"));
                let _ = std::fs::remove_file(&tmp);
                Err(format!(
                    "ダウンロードに失敗しました（プロキシや証明書の設定で止められている可能性があります）。ブラウザで辞書を保存して「ファイルから読み込む」で入れられます。\n{}",
                    errors.join("\n")
                ))
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The dictionary from a file the user saved (when the network blocks the download).
#[tauri::command]
pub async fn migemo_install_file(app: AppHandle, state: State<'_, Migemo>, path: String) -> Result<(), String> {
    let p = dict_path(&app).ok_or("保存先がありません")?;
    let me = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(p.parent().unwrap()).map_err(|e| e.to_string())?;
        install_file(&me, std::path::Path::new(&path), &p, false)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Checks the file, puts it in place (moved if `take`, else copied) and loads it.
fn install_file(me: &Migemo, from: &std::path::Path, to: &std::path::Path, take: bool) -> Result<(), String> {
    let bytes = std::fs::read(from).map_err(|e| e.to_string())?;
    // The dictionary is about 2 MB; a proxy's HTML error page is small and starts with "<".
    if bytes.len() < 100_000 || bytes.starts_with(b"<") {
        if take {
            let _ = std::fs::remove_file(from);
        }
        return Err("辞書ファイルが正しくありません（migemo-compact-dict を選んでください）".into());
    }
    if take {
        std::fs::rename(from, to).map_err(|e| e.to_string())?;
    } else {
        std::fs::write(to, &bytes).map_err(|e| e.to_string())?;
    }
    *me.dict.write().unwrap() = Some(CompactDictionary::new(&bytes));
    me.cache.lock().unwrap().clear();
    Ok(())
}

fn no_window(cmd: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // no console window
    }
    let _ = cmd;
}

#[cfg(windows)]
fn download_powershell(to: &std::path::Path) -> Result<(), String> {
    let quote = |s: &str| format!("'{}'", s.replace('\'', "''"));
    let script = format!(
        "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; \
         [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; \
         [Net.WebRequest]::DefaultWebProxy.Credentials = [Net.CredentialCache]::DefaultNetworkCredentials; \
         Invoke-WebRequest -UseBasicParsing -Uri {} -OutFile {}",
        quote(DICT_URL),
        quote(&to.to_string_lossy())
    );
    let mut cmd = std::process::Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &script]);
    no_window(&mut cmd);
    let out = cmd.output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().lines().next().unwrap_or("失敗").to_string())
    }
}

fn download_curl(to: &std::path::Path) -> Result<(), String> {
    let mut cmd = std::process::Command::new("curl");
    cmd.args(["-fsSL", "--retry", "2"]);
    // Windows' curl checks revocation through Schannel, which company proxies often block.
    #[cfg(windows)]
    cmd.arg("--ssl-revoke-best-effort");
    cmd.arg("-o").arg(to).arg(DICT_URL);
    no_window(&mut cmd);
    let out = cmd.output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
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
