//! Which programs have a file open (why it can't be moved, renamed or deleted on Windows).

use serde::Serialize;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct User {
    pid: u32,
    name: String,
    /// "app"; "system": part of the OS; "self": Folio. Only an app can be closed from here.
    kind: &'static str,
}

/// The most files looked at in a folder.
#[cfg(windows)]
const MAX: usize = 3000;

#[cfg(windows)]
fn users(paths: &[String]) -> Result<Vec<User>, String> {
    use windows_sys::Win32::{Foundation::{ERROR_MORE_DATA, ERROR_SUCCESS}, System::RestartManager::*};
    let mut files: Vec<Vec<u16>> = Vec::new();
    for p in paths {
        // (Folders can't be asked about, only the files in them.)
        for e in jwalk::WalkDir::new(p).skip_hidden(false).follow_links(false).into_iter().flatten().filter(|e| e.file_type.is_file()) {
            if files.len() == MAX {
                break;
            }
            files.push(e.path().to_string_lossy().encode_utf16().chain(Some(0)).collect());
        }
    }
    if files.is_empty() {
        return Ok(Vec::new());
    }
    let mut session = 0u32;
    let mut key = [0u16; CCH_RM_SESSION_KEY as usize + 1];
    let r = unsafe { RmStartSession(&mut session, 0, key.as_mut_ptr()) };
    if r != ERROR_SUCCESS {
        return Err(std::io::Error::from_raw_os_error(r as i32).to_string());
    }
    let out = (|| {
        let fail = |r: u32| Err(std::io::Error::from_raw_os_error(r as i32).to_string());
        for some in files.chunks(500) {
            let list: Vec<*const u16> = some.iter().map(|f| f.as_ptr()).collect();
            let r = unsafe { RmRegisterResources(session, list.len() as u32, list.as_ptr(), 0, std::ptr::null(), 0, std::ptr::null()) };
            if r != ERROR_SUCCESS {
                return fail(r);
            }
        }
        let (mut need, mut why) = (0u32, 0u32);
        let mut list: Vec<RM_PROCESS_INFO> = Vec::new();
        // The number may grow between asking for it and getting them.
        for _ in 0..5 {
            let mut n = list.len() as u32;
            let r = unsafe { RmGetList(session, &mut need, &mut n, if list.is_empty() { std::ptr::null_mut() } else { list.as_mut_ptr() }, &mut why) };
            if r == ERROR_SUCCESS {
                list.truncate(n as usize);
                return Ok(list
                    .iter()
                    .map(|p| {
                        let text = |t: &[u16]| String::from_utf16_lossy(&t[..t.iter().position(|c| *c == 0).unwrap_or(t.len())]);
                        let pid = p.Process.dwProcessId;
                        let kind = if pid == std::process::id() { "self" } else if [RmService, RmExplorer, RmCritical].contains(&p.ApplicationType) { "system" } else { "app" };
                        User { pid, name: text(&p.strAppName), kind }
                    })
                    .collect());
            }
            if r != ERROR_MORE_DATA {
                return fail(r);
            }
            list.resize(need as usize + 4, unsafe { std::mem::zeroed() });
        }
        Err("使用中のアプリを調べられませんでした".into())
    })();
    unsafe { RmEndSession(session) };
    out
}

#[cfg(unix)]
fn users(paths: &[String]) -> Result<Vec<User>, String> {
    let mut out: Vec<User> = Vec::new();
    for p in paths {
        let mut c = std::process::Command::new("lsof");
        c.args(["-w", "+c", "0", "-F", "pcL"]);
        if std::path::Path::new(p).is_dir() {
            c.arg("+D");
        } else {
            c.arg("--");
        }
        let r = c.arg(p).output().map_err(|e| format!("lsof: {e}"))?;
        for u in parse(&String::from_utf8_lossy(&r.stdout)) {
            if !out.iter().any(|o| o.pid == u.pid) {
                out.push(u);
            }
        }
    }
    Ok(out)
}

/// p123 / cName / Luser, and lines about each file.
#[cfg(unix)]
fn parse(text: &str) -> Vec<User> {
    let mut out: Vec<User> = Vec::new();
    for l in text.lines() {
        match (l.get(..1), l.get(1..)) {
            (Some("p"), Some(n)) => {
                if let Ok(pid) = n.parse() {
                    out.push(User { pid, name: String::new(), kind: if pid == std::process::id() { "self" } else { "app" } });
                }
            }
            (Some("c"), Some(n)) => {
                if let Some(u) = out.last_mut() {
                    u.name = n.replace("\\x20", " ");
                    if ["Finder", "launchd", "WindowServer", "mds", "mds_stores", "mdworker_shared"].contains(&u.name.as_str()) {
                        u.kind = "system";
                    }
                }
            }
            (Some("L"), Some("root")) => {
                if let Some(u) = out.last_mut() {
                    u.kind = "system";
                }
            }
            _ => {}
        }
    }
    out
}

#[tauri::command]
pub async fn who_uses(paths: Vec<String>) -> Result<Vec<User>, String> {
    tauri::async_runtime::spawn_blocking(move || users(&paths)).await.map_err(|e| e.to_string())?
}

/// Asks a program that has these files open to close, as its × button does; `force` ends it.
#[tauri::command]
pub async fn close_user(paths: Vec<String>, pid: u32, force: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Looked up again: the number may belong to another program by now.
        if !users(&paths)?.iter().any(|u| u.pid == pid && u.kind == "app") {
            return Ok(());
        }
        #[cfg(windows)]
        let mut c = {
            use std::os::windows::process::CommandExt;
            let mut c = std::process::Command::new("taskkill");
            c.args(["/PID", &pid.to_string()]).creation_flags(0x0800_0000);
            if force {
                c.arg("/F");
            }
            c
        };
        #[cfg(unix)]
        let mut c = {
            let mut c = std::process::Command::new("kill");
            c.args([if force { "-KILL" } else { "-TERM" }, &pid.to_string()]);
            c
        };
        let r = c.output().map_err(|e| e.to_string())?;
        if r.status.success() {
            Ok(())
        } else if force {
            Err("終了できませんでした（管理者として動いているアプリかもしれません）".into())
        } else {
            Err("閉じるように頼めませんでした。アプリの側で閉じるか、強制的に終了してください".into())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_who_has_a_file_open() {
        let d = std::env::temp_dir().join(format!("folio-inuse-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let p = d.join("a.txt");
        std::fs::write(&p, "a").unwrap();
        let s = |p: &std::path::Path| p.canonicalize().unwrap().to_string_lossy().trim_start_matches(r"\\?\").to_string();
        assert_eq!(users(&[s(&p)]).unwrap(), []);
        let open = std::fs::File::open(&p).unwrap();
        for at in [&p, &d] {
            let u = users(&[s(at)]).unwrap();
            assert!(u.len() == 1 && u[0].pid == std::process::id() && u[0].kind == "self", "{u:?}");
        }
        drop(open);
        std::fs::remove_dir_all(&d).unwrap();
    }
}
