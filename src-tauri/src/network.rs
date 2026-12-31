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

/// WebDAV addresses ("https://…", "webdav://…", "davs://…"): the protocol to reach them with.
#[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
fn dav_scheme(scheme: &str) -> Option<&'static str> {
    match scheme {
        "http" | "webdav" | "dav" => Some("http"),
        "https" | "webdavs" | "davs" => Some("https"),
        _ => None,
    }
}

/// A network share in the output of `mount`: server, share and where it is mounted.
#[cfg(target_os = "macos")]
#[derive(Clone, Debug, PartialEq)]
struct Mounted {
    host: String,
    share: String,
    point: String,
}

/// Undoes the %XX escapes `mount` uses for spaces and Japanese in share names.
#[cfg(target_os = "macos")]
fn unescape(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = (b[i] == b'%').then(|| b.get(i + 1..i + 3)).flatten();
        match hex.and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok()) {
            Some(c) => {
                out.push(c);
                i += 3;
            }
            None => {
                out.push(b[i]);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Reads the SMB / AFP lines of `mount`: "//user@host/share on /Volumes/share (smbfs, …)".
#[cfg(target_os = "macos")]
fn parse_mounts(table: &str) -> Vec<Mounted> {
    table
        .lines()
        .filter_map(|line| {
            let (src, rest) = line.split_once(" on ")?;
            let (point, opts) = rest.rsplit_once(" (")?;
            if !matches!(opts.split([',', ')']).next()?, "smbfs" | "afpfs") {
                return None;
            }
            let src = src.split_once("://").map_or(src, |(_, r)| r).trim_start_matches('/');
            let (host, share) = src.split_once('/')?;
            let host = host.rsplit('@').next().unwrap_or(host);
            Some(Mounted { host: unescape(host), share: unescape(share), point: point.to_string() })
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn mounts() -> Vec<Mounted> {
    std::process::Command::new("/sbin/mount")
        .output()
        .map(|o| parse_mounts(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or_default()
}

/// Whether two addresses are the same server. Finder connects by the announced name
/// ("NAS._smb._tcp.local", also "NAS - SMB/CIFS._smb._tcp.local"), Folio by "NAS.local".
#[cfg(target_os = "macos")]
fn same_host(a: &str, b: &str) -> bool {
    fn bare(h: &str) -> String {
        let h = unescape(h).to_lowercase();
        let h = h.trim_end_matches('.');
        let h = h.strip_suffix(".local").unwrap_or(h);
        let h = h.strip_suffix("._smb._tcp").or_else(|| h.strip_suffix("._afpovertcp._tcp")).unwrap_or(h);
        h.strip_suffix(" - smb/cifs").unwrap_or(h).to_string()
    }
    bare(a) == bare(b)
}

/// The mounted share meant by an address. Without a share name: the one that was just mounted,
/// or the server's only one (with several there is no telling which was picked).
#[cfg(target_os = "macos")]
fn find_mounted(now: &[Mounted], before: &[Mounted], host: &str, share: Option<&str>) -> Option<String> {
    let of_host: Vec<&Mounted> = now.iter().filter(|m| same_host(&m.host, host)).collect();
    if let Some(share) = share {
        let share = unescape(share).to_lowercase();
        return of_host.iter().find(|m| m.share.to_lowercase() == share).map(|m| m.point.clone());
    }
    if let Some(m) = of_host.iter().find(|m| !before.contains(m)) {
        return Some(m.point.clone());
    }
    match of_host[..] {
        [only] => Some(only.point.clone()),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
fn connect(scheme: &str, host: &str, rest: &[String]) -> Result<Option<String>, String> {
    let dav = dav_scheme(scheme);
    let mut url = format!("{}://{host}", dav.unwrap_or(scheme));
    // A WebDAV folder is mounted as a whole (its path is part of the address); an SMB / AFP
    // share is mounted and the folders below it are opened inside the mount.
    let in_url = if dav.is_some() { rest.len() } else { 1 };
    for p in rest.iter().take(in_url) {
        url.push('/');
        url.push_str(p);
    }
    // "mount volume" shows the standard macOS login (with "remember in Keychain") and,
    // when no share is given, the share picker. Unlike `open smb://…` it opens no Finder window.
    let esc = url.replace('\\', "\\\\").replace('"', "\\\"");
    let before = mounts();
    let out = std::process::Command::new("osascript")
        .args(["-e", &format!("POSIX path of (mount volume \"{esc}\")")])
        .output()
        .map_err(|e| e.to_string())?;
    let mut path = String::from_utf8_lossy(&out.stdout).trim().trim_end_matches('/').to_string();
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        if err.contains("-128") {
            return Err("接続をキャンセルしました".into());
        }
        // For a share that is already connected (from Finder, say) "mount volume" returns nothing,
        // which osascript reports as error -2763: open it where it is mounted.
        let share = if dav.is_none() { rest.first().map(String::as_str) } else { None };
        let found = if dav.is_none() { find_mounted(&mounts(), &before, host, share) } else { None };
        if let Some(point) = found {
            path = point;
        } else if share.is_none() && dav.is_none() && err.contains("-2763") {
            return Err(format!("{url} の共有はすでに接続済みです。サイドバーから開いてください"));
        } else {
            // Keep the system's reason (e.g. "-43" for a share that doesn't exist): it is the only
            // clue to why the connection failed.
            let reason = err.trim().rsplit("execution error: ").next().unwrap_or("").trim();
            return Err(if reason.is_empty() {
                format!("{url} に接続できませんでした")
            } else {
                format!("{url} に接続できませんでした（{reason}）")
            });
        }
    }
    for p in rest.iter().skip(in_url) {
        path.push('/');
        path.push_str(p);
    }
    Ok(Some(path))
}

#[cfg(windows)]
fn connect(scheme: &str, host: &str, rest: &[String]) -> Result<Option<String>, String> {
    // WebDAV goes through Windows' WebClient service: \\host@SSL@port\DavWWWRoot\folder.
    if let Some(proto) = dav_scheme(scheme) {
        let (name, port) = match host.rsplit_once(':') {
            Some((h, p)) if !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()) => (h, Some(p)),
            _ => (host, None),
        };
        let mut root = format!(r"\\{name}");
        if proto == "https" {
            root.push_str("@SSL");
        }
        if let Some(p) = port {
            root.push('@');
            root.push_str(p);
        }
        root.push_str(r"\DavWWWRoot");
        return wnet_connect(&root, rest)
            .map_err(|e| format!("{e}（WebDAV には Windows の WebClient サービスが必要です）"));
    }
    let server = format!(r"\\{host}");
    let Some(share) = rest.first() else {
        // No share given: show the server itself; list_dir lists its shares.
        return Ok(Some(server));
    };
    wnet_connect(&format!(r"{server}\{share}"), &rest[1..])
}

/// Connects `root` (a share, or a WebDAV folder) and returns the folder `rest` inside it.
#[cfg(windows)]
fn wnet_connect(root: &str, rest: &[String]) -> Result<Option<String>, String> {
    use windows_sys::Win32::Foundation::{ERROR_ALREADY_ASSIGNED, ERROR_SESSION_CREDENTIAL_CONFLICT, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::WNet::{WNetAddConnection2W, CONNECT_INTERACTIVE, NETRESOURCEW, RESOURCETYPE_DISK};

    let mut remote: Vec<u16> = root.encode_utf16().chain(Some(0)).collect();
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
        return Err(format!("{root} に接続できませんでした (エラー {rc})"));
    }
    let mut full = root.to_string();
    for p in rest {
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

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    const TABLE: &str = "/dev/disk1s1s1 on / (apfs, sealed, local, read-only, journaled)
//me@NAS-3.local/Public on /Volumes/Public (smbfs, nodev, nosuid, mounted by me)
//GUEST:@NAS-3%20-%20SMB%2FCIFS._smb._tcp.local/My%20Docs on /Volumes/My Docs (smbfs, nodev)
//me@other.local/Public on /Volumes/Public-1 (smbfs, nodev)";

    #[test]
    fn finds_a_share_that_is_already_connected() {
        let m = parse_mounts(TABLE);
        assert_eq!(m.len(), 3);
        let find = |h, s| find_mounted(&m, &m, h, s);
        assert_eq!(find("nas-3.local", Some("public")).as_deref(), Some("/Volumes/Public"));
        assert_eq!(find("NAS-3.local", Some("My Docs")).as_deref(), Some("/Volumes/My Docs"));
        assert_eq!(find("other.local", Some("Public")).as_deref(), Some("/Volumes/Public-1"));
        assert_eq!(find("NAS-3.local", Some("Music")), None);
    }

    #[test]
    fn without_a_share_opens_only_what_is_certain() {
        let m = parse_mounts(TABLE);
        assert_eq!(find_mounted(&m, &m, "other.local", None).as_deref(), Some("/Volumes/Public-1"));
        assert_eq!(find_mounted(&m, &m, "NAS-3.local", None), None);
        assert_eq!(find_mounted(&m, &m[..1], "NAS-3.local", None).as_deref(), Some("/Volumes/My Docs"));
    }

    /// Needs a real server: FOLIO_TEST_SERVER=smb://nas.local/share cargo test -- --ignored
    #[test]
    #[ignore]
    fn connects_twice_to_a_real_share() {
        let url = std::env::var("FOLIO_TEST_SERVER").unwrap();
        let (scheme, host, rest) = parse_target(&url).unwrap();
        let first = connect(&scheme, &host, &rest).unwrap();
        assert!(first.is_some());
        assert_eq!(connect(&scheme, &host, &rest).unwrap(), first);
    }
}
