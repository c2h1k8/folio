//! NAS / file server support: discovery on the LAN, connecting (mounting) shares,
//! and on Windows listing the shares of `\\server`.

use serde::Serialize;
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

#[derive(Serialize)]
pub struct Server {
    name: String,
    host: String,
    url: String,
}

/// Finds SMB servers (NAS, Macs, Windows PCs with Bonjour) announced over mDNS.
#[tauri::command]
pub async fn discover_servers() -> Vec<Server> {
    tauri::async_runtime::spawn_blocking(|| {
        let Ok(daemon) = mdns_sd::ServiceDaemon::new() else { return Vec::new() };
        let Ok(rx) = daemon.browse("_smb._tcp.local.") else { return Vec::new() };
        let deadline = Instant::now() + Duration::from_millis(2500);
        let mut found = BTreeMap::new();
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            match rx.recv_timeout(left) {
                Ok(mdns_sd::ServiceEvent::ServiceResolved(info)) => {
                    let host = info.get_hostname().trim_end_matches('.').to_string();
                    let name = info.get_fullname().split("._smb").next().unwrap_or(&host).to_string();
                    found.insert(host.clone(), Server { name, url: format!("smb://{host}"), host });
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
        let _ = daemon.shutdown();
        found.into_values().collect()
    })
    .await
    .unwrap_or_default()
}

/// Splits "smb://host/share/dir", "\\host\share", "//host/share" or "host/share" into (scheme, host, rest).
fn parse_target(input: &str) -> Option<(String, String, Vec<String>)> {
    let s = input.trim();
    let (scheme, rest) = match s.find("://") {
        Some(i) => (s[..i].to_lowercase(), &s[i + 3..]),
        None => ("smb".to_string(), s.trim_start_matches(['\\', '/'])),
    };
    let mut parts = rest.split(['/', '\\']).filter(|p| !p.is_empty()).map(String::from);
    let host = parts.next()?;
    // Drop "user@" — the OS asks for credentials and keeps them in the keychain / credential manager.
    let host = host.rsplit('@').next().unwrap_or(&host).to_string();
    Some((scheme, host, parts.collect()))
}

/// Connects to a server and returns the folder to open. On macOS the share is mounted under
/// /Volumes (the system asks for credentials and can keep them in the Keychain). On Windows the
/// share is connected (Windows asks for credentials if needed) and its UNC path is returned.
#[tauri::command]
pub async fn connect_server(url: String) -> Result<Option<String>, String> {
    let (scheme, host, rest) = parse_target(&url).ok_or("サーバのアドレスを入力してください")?;
    tauri::async_runtime::spawn_blocking(move || connect(&scheme, &host, &rest))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(target_os = "macos")]
fn connect(scheme: &str, host: &str, rest: &[String]) -> Result<Option<String>, String> {
    let mut url = format!("{scheme}://{host}");
    for p in rest.iter().take(1) {
        url.push('/');
        url.push_str(p);
    }
    // "mount volume" shows the standard macOS login (with "remember in Keychain") and,
    // when no share is given, the share picker. Unlike `open smb://…` it opens no Finder window.
    let esc = url.replace('\\', "\\\\").replace('"', "\\\"");
    let out = std::process::Command::new("osascript")
        .args(["-e", &format!("POSIX path of (mount volume \"{esc}\")")])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        if err.contains("-128") {
            return Err("接続をキャンセルしました".into());
        }
        // Keep the system's reason (e.g. "-43" for a share that doesn't exist): it is the only
        // clue to why the connection failed.
        let reason = err.trim().rsplit("execution error: ").next().unwrap_or("").trim();
        return Err(if reason.is_empty() {
            format!("{url} に接続できませんでした")
        } else {
            format!("{url} に接続できませんでした（{reason}）")
        });
    }
    let mut path = String::from_utf8_lossy(&out.stdout).trim().trim_end_matches('/').to_string();
    for p in rest.iter().skip(1) {
        path.push('/');
        path.push_str(p);
    }
    Ok(Some(path))
}

#[cfg(windows)]
fn connect(_scheme: &str, host: &str, rest: &[String]) -> Result<Option<String>, String> {
    use windows_sys::Win32::Foundation::{ERROR_ALREADY_ASSIGNED, ERROR_SESSION_CREDENTIAL_CONFLICT, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::WNet::{WNetAddConnection2W, CONNECT_INTERACTIVE, NETRESOURCEW, RESOURCETYPE_DISK};

    let server = format!(r"\\{host}");
    let Some(share) = rest.first() else {
        // No share given: show the server itself; list_dir lists its shares.
        return Ok(Some(server));
    };
    let share_path = format!(r"{server}\{share}");
    let mut remote: Vec<u16> = share_path.encode_utf16().chain(Some(0)).collect();
    let res = NETRESOURCEW {
        dwScope: 0,
        dwType: RESOURCETYPE_DISK,
        dwDisplayType: 0,
        dwUsage: 0,
        lpLocalName: std::ptr::null_mut(),
        lpRemoteName: remote.as_mut_ptr(),
        lpComment: std::ptr::null_mut(),
        lpProvider: std::ptr::null_mut(),
    };
    // CONNECT_INTERACTIVE lets Windows show its own credential prompt when the share needs a login.
    let rc = unsafe { WNetAddConnection2W(&res, std::ptr::null(), std::ptr::null(), CONNECT_INTERACTIVE) };
    if rc != NO_ERROR && rc != ERROR_ALREADY_ASSIGNED && rc != ERROR_SESSION_CREDENTIAL_CONFLICT {
        return Err(format!("{share_path} に接続できませんでした (エラー {rc})"));
    }
    let mut full = share_path;
    for p in &rest[1..] {
        full.push('\\');
        full.push_str(p);
    }
    Ok(Some(full))
}

#[cfg(not(any(windows, target_os = "macos")))]
fn connect(_scheme: &str, _host: &str, _rest: &[String]) -> Result<Option<String>, String> {
    Err("この OS ではまだサーバ接続に対応していません。OS 側でマウントしてください".into())
}

/// For `\\server` (no share) on Windows: the server's disk shares as folders.
#[cfg(windows)]
pub fn list_shares(path: &str) -> Option<Result<Vec<String>, String>> {
    use windows_sys::Win32::NetworkManagement::NetManagement::{NetApiBufferFree, MAX_PREFERRED_LENGTH};
    use windows_sys::Win32::Storage::FileSystem::{NetShareEnum, SHARE_INFO_1, STYPE_DISKTREE, STYPE_MASK};

    let trimmed = path.trim_end_matches(['\\', '/']);
    let host = trimmed.strip_prefix(r"\\")?;
    if host.is_empty() || host.contains(['\\', '/']) {
        return None;
    }
    let server: Vec<u16> = trimmed.encode_utf16().chain(Some(0)).collect();
    let mut buf: *mut u8 = std::ptr::null_mut();
    let (mut read, mut total) = (0u32, 0u32);
    let rc = unsafe { NetShareEnum(server.as_ptr(), 1, &mut buf, MAX_PREFERRED_LENGTH, &mut read, &mut total, std::ptr::null_mut()) };
    if rc != 0 {
        return Some(Err(format!("{trimmed} の共有一覧を取得できません (エラー {rc})")));
    }
    let mut shares = Vec::new();
    unsafe {
        let items = std::slice::from_raw_parts(buf as *const SHARE_INFO_1, read as usize);
        for it in items {
            if it.shi1_type & STYPE_MASK != STYPE_DISKTREE {
                continue;
            }
            let mut len = 0;
            while *it.shi1_netname.add(len) != 0 {
                len += 1;
            }
            let name = String::from_utf16_lossy(std::slice::from_raw_parts(it.shi1_netname, len));
            if !name.ends_with('$') {
                shares.push(format!(r"{trimmed}\{name}"));
            }
        }
        NetApiBufferFree(buf as *const _);
    }
    Some(Ok(shares))
}

#[cfg(not(windows))]
pub fn list_shares(_path: &str) -> Option<Result<Vec<String>, String>> {
    None
}
