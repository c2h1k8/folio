//! The launcher (Alfred / Keypirinha style): installed apps, browser bookmarks, system actions,
//! and running the user's own commands.

use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Serialize, Clone)]
pub struct App {
    /// Name shown (localised on macOS: "システム設定").
    pub name: String,
    /// The other name, for searching in English too ("System Settings").
    pub alt: Option<String>,
    pub path: String,
}

fn no_window(c: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000);
    }
    c
}

#[cfg(target_os = "macos")]
fn apps_imp() -> Vec<App> {
    let home = dirs::home_dir().unwrap_or_default();
    let roots: Vec<PathBuf> = vec![
        "/Applications".into(),
        "/System/Applications".into(),
        "/System/Library/CoreServices/Applications".into(),
        home.join("Applications"),
    ];
    let allowed = |p: &str| roots.iter().any(|r| p.starts_with(&*r.to_string_lossy())) && !p.trim_end_matches(".app").contains(".app/");
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    // Spotlight knows the localised names of every app in one call.
    if let Ok(o) = Command::new("mdfind").args(["-attr", "kMDItemDisplayName", "kMDItemContentType == 'com.apple.application-bundle'"]).output() {
        for line in String::from_utf8_lossy(&o.stdout).lines() {
            let Some((path, name)) = line.split_once("   kMDItemDisplayName = ") else { continue };
            if !allowed(path) || !seen.insert(path.to_string()) {
                continue;
            }
            let stem = Path::new(path).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            let name = name.trim().trim_end_matches(".app").to_string();
            let name = if name.is_empty() || name == "(null)" { stem.clone() } else { name };
            out.push(App { alt: (stem != name).then_some(stem), name, path: path.to_string() });
        }
    }
    // Spotlight may be off: also look in the folders themselves.
    for r in &roots {
        for e in walk_apps(r, 2) {
            let p = e.to_string_lossy().into_owned();
            if seen.insert(p.clone()) {
                let name = e.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
                out.push(App { name, alt: None, path: p });
            }
        }
    }
    out
}

#[cfg(target_os = "macos")]
fn walk_apps(dir: &Path, depth: u32) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else { return out };
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().is_some_and(|x| x == "app") {
            out.push(p);
        } else if depth > 1 && p.is_dir() {
            out.extend(walk_apps(&p, depth - 1));
        }
    }
    out
}

#[cfg(windows)]
fn apps_imp() -> Vec<App> {
    let mut roots = Vec::new();
    if let Some(p) = std::env::var_os("ProgramData") {
        roots.push(PathBuf::from(p).join(r"Microsoft\Windows\Start Menu\Programs"));
    }
    if let Some(p) = std::env::var_os("APPDATA") {
        roots.push(PathBuf::from(p).join(r"Microsoft\Windows\Start Menu\Programs"));
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for r in roots {
        for e in jwalk::WalkDir::new(&r).max_depth(4).into_iter().flatten() {
            let p = e.path();
            let ext = p.extension().map(|x| x.to_string_lossy().to_lowercase()).unwrap_or_default();
            if ext != "lnk" && ext != "url" && ext != "appref-ms" {
                continue;
            }
            let name = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            let lower = name.to_lowercase();
            if lower.contains("uninstall") || name.contains("アンインストール") || !seen.insert(lower) {
                continue;
            }
            out.push(App { name, alt: None, path: p.to_string_lossy().into_owned() });
        }
    }
    out
}

#[cfg(not(any(target_os = "macos", windows)))]
fn apps_imp() -> Vec<App> {
    Vec::new()
}

#[tauri::command]
pub async fn launcher_apps() -> Vec<App> {
    tauri::async_runtime::spawn_blocking(apps_imp).await.unwrap_or_default()
}

/* ---------- browser bookmarks ---------- */

#[derive(Serialize, Clone)]
pub struct Bookmark {
    pub name: String,
    pub url: String,
    /// Which browser, and the folder in it.
    pub source: String,
}

fn chromium_roots() -> Vec<(&'static str, PathBuf)> {
    let mut v = Vec::new();
    #[cfg(target_os = "macos")]
    if let Some(base) = dirs::home_dir().map(|h| h.join("Library/Application Support")) {
        for (name, rel) in [
            ("Chrome", "Google/Chrome"),
            ("Edge", "Microsoft Edge"),
            ("Brave", "BraveSoftware/Brave-Browser"),
            ("Vivaldi", "Vivaldi"),
            ("Arc", "Arc/User Data"),
        ] {
            v.push((name, base.join(rel)));
        }
    }
    #[cfg(windows)]
    if let Some(base) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        for (name, rel) in [
            ("Chrome", r"Google\Chrome\User Data"),
            ("Edge", r"Microsoft\Edge\User Data"),
            ("Brave", r"BraveSoftware\Brave-Browser\User Data"),
            ("Vivaldi", r"Vivaldi\User Data"),
        ] {
            v.push((name, base.join(rel)));
        }
    }
    v
}

fn walk_chromium(node: &serde_json::Value, folder: &str, browser: &str, out: &mut Vec<Bookmark>) {
    match node.get("type").and_then(|t| t.as_str()) {
        Some("url") => {
            if let (Some(name), Some(url)) = (node.get("name").and_then(|v| v.as_str()), node.get("url").and_then(|v| v.as_str())) {
                out.push(Bookmark { name: name.to_string(), url: url.to_string(), source: if folder.is_empty() { browser.to_string() } else { format!("{browser} / {folder}") } });
            }
        }
        _ => {
            let name = node.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let sub = if folder.is_empty() { name.to_string() } else { format!("{folder} / {name}") };
            for c in node.get("children").and_then(|c| c.as_array()).into_iter().flatten() {
                walk_chromium(c, &sub, browser, out);
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn safari(out: &mut Vec<Bookmark>) {
    // Needs Full Disk Access; silently skipped otherwise.
    let Some(p) = dirs::home_dir().map(|h| h.join("Library/Safari/Bookmarks.plist")) else { return };
    let Ok(v) = plist::Value::from_file(p) else { return };
    fn walk(v: &plist::Value, folder: &str, out: &mut Vec<Bookmark>) {
        let Some(d) = v.as_dictionary() else { return };
        if let (Some(url), Some(title)) = (d.get("URLString").and_then(|u| u.as_string()), d.get("URIDictionary").and_then(|u| u.as_dictionary()).and_then(|u| u.get("title")).and_then(|t| t.as_string())) {
            out.push(Bookmark { name: title.to_string(), url: url.to_string(), source: format!("Safari{}", if folder.is_empty() { String::new() } else { format!(" / {folder}") }) });
        }
        let title = d.get("Title").and_then(|t| t.as_string()).unwrap_or("");
        let sub = match title {
            "" | "BookmarksBar" | "BookmarksMenu" | "com.apple.ReadingList" => folder.to_string(),
            t => if folder.is_empty() { t.to_string() } else { format!("{folder} / {t}") },
        };
        for c in d.get("Children").and_then(|c| c.as_array()).into_iter().flatten() {
            walk(c, &sub, out);
        }
    }
    walk(&v, "", out);
}

fn bookmarks_imp() -> Vec<Bookmark> {
    let mut out = Vec::new();
    for (browser, root) in chromium_roots() {
        let Ok(rd) = std::fs::read_dir(&root) else { continue };
        for prof in rd.flatten() {
            let f = prof.path().join("Bookmarks");
            let Ok(text) = std::fs::read_to_string(&f) else { continue };
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
            for (_, r) in v.get("roots").and_then(|r| r.as_object()).into_iter().flatten() {
                walk_chromium(r, "", browser, &mut out);
            }
        }
    }
    #[cfg(target_os = "macos")]
    safari(&mut out);
    let mut seen = HashSet::new();
    out.retain(|b| seen.insert(b.url.clone()));
    out
}

#[tauri::command]
pub async fn launcher_bookmarks() -> Vec<Bookmark> {
    tauri::async_runtime::spawn_blocking(bookmarks_imp).await.unwrap_or_default()
}

/// Opens a web page (bookmark, web search) in the default browser. Only http(s) and mailto.
#[tauri::command]
pub async fn open_url(url: String) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:")) {
        return Err("開けない URL です".into());
    }
    // Off the main thread, like open_path: starting the browser can be slow.
    tauri::async_runtime::spawn_blocking(move || tauri_plugin_opener::open_url(url, None::<&str>).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/* ---------- system actions ---------- */

#[derive(Serialize)]
pub struct SysAction {
    id: &'static str,
    name: &'static str,
    /// Extra words to find it by.
    keywords: &'static str,
    /// Asks before running (shut down, empty the trash…).
    confirm: bool,
}

const fn a(id: &'static str, name: &'static str, keywords: &'static str, confirm: bool) -> SysAction {
    SysAction { id, name, keywords, confirm }
}

#[tauri::command]
pub fn launcher_system_actions() -> Vec<SysAction> {
    vec![
        a("lock", "画面をロック", "lock rokku", false),
        a("sleep", "スリープ", "sleep surIpu", false),
        a("displaysleep", "ディスプレイをスリープ", "display sleep", false),
        a("emptytrash", if cfg!(windows) { "ごみ箱を空にする" } else { "ゴミ箱を空にする" }, "empty trash gomibako", true),
        a("darkmode", "ダークモードを切り替え", "dark mode theme", false),
        a("screensaver", "スクリーンセーバー", "screensaver", false),
        a("ejectall", "外部ディスクをすべて取り出す", "eject unmount", false),
        a("logout", "ログアウト", "logout signout", true),
        a("restart", "再起動", "restart reboot saikidou", true),
        a("shutdown", "システム終了", "shutdown power off", true),
    ]
    .into_iter()
    .filter(|x| !(cfg!(windows) && matches!(x.id, "ejectall" | "screensaver" | "displaysleep")))
    .collect()
}

fn osascript(script: &str) -> Result<(), String> {
    let o = Command::new("osascript").arg("-e").arg(script).output().map_err(|e| e.to_string())?;
    if o.status.success() { Ok(()) } else { Err(String::from_utf8_lossy(&o.stderr).trim().to_string()) }
}

fn run(prog: &str, args: &[&str]) -> Result<(), String> {
    no_window(Command::new(prog).args(args)).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn launcher_system_action(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if cfg!(target_os = "macos") {
            match id.as_str() {
                "lock" => run("pmset", &["displaysleepnow"]),
                "sleep" => run("pmset", &["sleepnow"]),
                "displaysleep" => run("pmset", &["displaysleepnow"]),
                "emptytrash" => osascript("tell application \"Finder\" to empty trash"),
                "darkmode" => osascript("tell application \"System Events\" to tell appearance preferences to set dark mode to not dark mode"),
                "screensaver" => run("open", &["-a", "ScreenSaverEngine"]),
                "ejectall" => osascript("tell application \"Finder\" to eject (every disk whose ejectable is true)"),
                "logout" => osascript("tell application \"System Events\" to log out"),
                "restart" => osascript("tell application \"System Events\" to restart"),
                "shutdown" => osascript("tell application \"System Events\" to shut down"),
                _ => Err("不明な操作です".into()),
            }
        } else {
            match id.as_str() {
                "lock" => run("rundll32.exe", &["user32.dll,LockWorkStation"]),
                "sleep" => run("rundll32.exe", &["powrprof.dll,SetSuspendState", "0,1,0"]),
                "emptytrash" => run("powershell", &["-NoProfile", "-Command", "Clear-RecycleBin -Force -ErrorAction SilentlyContinue"]),
                "darkmode" => run(
                    "powershell",
                    &["-NoProfile", "-Command", "$k='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'; $v=1-(Get-ItemProperty $k).AppsUseLightTheme; Set-ItemProperty $k AppsUseLightTheme $v; Set-ItemProperty $k SystemUsesLightTheme $v"],
                ),
                "logout" => run("shutdown", &["/l"]),
                "restart" => run("shutdown", &["/r", "/t", "0"]),
                "shutdown" => run("shutdown", &["/s", "/t", "0"]),
                _ => Err("不明な操作です".into()),
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// `cmd /S /C "…"`: the command goes in exactly as written. (Passed as an ordinary argument, the
/// quotes around a path with spaces would become \", which cmd doesn't understand.)
#[cfg(windows)]
fn shell_cmd(command: &str) -> Command {
    use std::os::windows::process::CommandExt;
    let mut c = Command::new("cmd");
    c.raw_arg(format!("/S /C \"{command}\""));
    c
}
#[cfg(not(windows))]
fn shell_cmd(command: &str) -> Command {
    let mut c = Command::new("sh");
    c.arg("-c").arg(command);
    c
}

/// What a command printed: UTF-8, or Shift_JIS as Japanese Windows tools write it.
fn output_text(b: &[u8]) -> String {
    match std::str::from_utf8(b) {
        Ok(s) => s.to_string(),
        Err(_) if cfg!(windows) => encoding_rs::SHIFT_JIS.decode(b).0.into_owned(),
        Err(_) => String::from_utf8_lossy(b).into_owned(),
    }
}

/// Runs one of the user's own commands (Settings → ランチャー) with the shell, in the
/// background. Output is returned when `capture` (shown in the launcher), up to 64 KB.
#[tauri::command]
pub async fn launcher_run(command: String, cwd: Option<String>, capture: bool) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut c = if cfg!(windows) {
            shell_cmd(&command)
        } else {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
            let mut c = Command::new(shell);
            c.arg("-lc").arg(&command);
            c
        };
        no_window(&mut c);
        if let Some(d) = cwd.filter(|d| Path::new(d).is_dir()).or_else(|| dirs::home_dir().map(|h| h.to_string_lossy().into_owned())) {
            c.current_dir(d);
        }
        if !capture {
            c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
            return c.spawn().map(|_| String::new()).map_err(|e| e.to_string());
        }
        let o = c.output().map_err(|e| e.to_string())?;
        let mut text = output_text(&o.stdout);
        text.push_str(&output_text(&o.stderr));
        if text.len() > 64 * 1024 {
            let mut cut = 64 * 1024;
            while !text.is_char_boundary(cut) {
                cut -= 1;
            }
            text.truncate(cut);
        }
        if o.status.success() { Ok(text) } else { Err(if text.trim().is_empty() { format!("終了コード {}", o.status.code().unwrap_or(-1)) } else { text }) }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    #[test]
    fn chromium_bookmarks() {
        let v: serde_json::Value = serde_json::from_str(r#"{"name":"ブックマーク バー","type":"folder","children":[{"type":"url","name":"GitHub","url":"https://github.com"},{"type":"folder","name":"仕事","children":[{"type":"url","name":"社内","url":"https://example.com"}]}]}"#).unwrap();
        let mut out = Vec::new();
        super::walk_chromium(&v, "", "Chrome", &mut out);
        assert_eq!(out.len(), 2);
        assert_eq!(out[1].source, "Chrome / ブックマーク バー / 仕事");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn finds_apps() {
        let apps = super::apps_imp();
        assert!(apps.iter().any(|a| a.path.ends_with("Safari.app")));
    }
}
