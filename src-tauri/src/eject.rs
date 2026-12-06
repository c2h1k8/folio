//! Ejecting a volume from the sidebar: USB drives, disk images and network shares.
//! The startup disk and internal drives are never offered.

use std::path::Path;
#[cfg(any(target_os = "macos", windows))]
use std::process::Command;

/// Whether `path` (a volume root from `places`) can be ejected or disconnected.
pub fn ejectable(path: &Path) -> bool {
    imp::ejectable(path)
}

/// Ejects the volume at `path` (a local disk) or disconnects it (a network share).
#[tauri::command]
pub async fn eject_volume(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        if !imp::ejectable(p) {
            return Err("この場所は取り出せません".into());
        }
        imp::eject(p)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(target_os = "macos")]
mod imp {
    use super::*;
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    // From <sys/mount.h>.
    const MNT_LOCAL: u32 = 0x0000_1000;
    const MNT_ROOTFS: u32 = 0x0000_4000;

    fn mount_flags(path: &Path) -> Option<u32> {
        let c = CString::new(path.as_os_str().as_bytes()).ok()?;
        let mut st: libc::statfs = unsafe { std::mem::zeroed() };
        (unsafe { libc::statfs(c.as_ptr(), &mut st) } == 0).then_some(st.f_flags)
    }

    pub fn ejectable(path: &Path) -> bool {
        // /Volumes/<startup disk> is a link to /, the root file system.
        mount_flags(path).is_some_and(|f| f & MNT_ROOTFS == 0)
    }

    pub fn eject(path: &Path) -> Result<(), String> {
        let local = mount_flags(path).is_some_and(|f| f & MNT_LOCAL != 0);
        // A local volume: eject its whole disk, as Finder does. A share: just unmount it.
        let verb = if local { "eject" } else { "unmount" };
        let o = Command::new("diskutil").arg(verb).arg(path).output().map_err(|e| e.to_string())?;
        if o.status.success() {
            return Ok(());
        }
        let msg = String::from_utf8_lossy(&o.stderr).trim().to_string();
        let msg = if msg.is_empty() { String::from_utf8_lossy(&o.stdout).trim().to_string() } else { msg };
        if msg.contains("dissent") || msg.contains("busy") || msg.contains("in use") {
            Err(format!("使用中のため取り出せません。開いているファイルやアプリを閉じてください（{msg}）"))
        } else {
            Err(format!("取り出せません: {msg}"))
        }
    }
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::process::CommandExt;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::NetworkManagement::WNet::WNetCancelConnection2W;
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;

    // GetDriveTypeW results.
    const DRIVE_REMOVABLE: u32 = 2;
    const DRIVE_REMOTE: u32 = 4;
    const DRIVE_CDROM: u32 = 5;
    const CONNECT_UPDATE_PROFILE: u32 = 1;
    const ERROR_OPEN_FILES: u32 = 2401;
    const ERROR_DEVICE_IN_USE: u32 = 2404;

    fn wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    /// "E" from "E:\", or None for anything but a drive root.
    fn letter(path: &Path) -> Option<char> {
        let s = path.to_str()?;
        let mut c = s.chars();
        let l = c.next().filter(|l| l.is_ascii_alphabetic())?;
        matches!(c.as_str(), ":" | ":\\" | ":/").then_some(l.to_ascii_uppercase())
    }

    fn drive_type(l: char) -> u32 {
        unsafe { GetDriveTypeW(wide(&format!("{l}:\\")).as_ptr()) }
    }

    pub fn ejectable(path: &Path) -> bool {
        // USB external hard disks report DRIVE_FIXED like internal ones, so they are not offered.
        letter(path).is_some_and(|l| matches!(drive_type(l), DRIVE_REMOVABLE | DRIVE_REMOTE | DRIVE_CDROM))
    }

    pub fn eject(path: &Path) -> Result<(), String> {
        let l = letter(path).ok_or("ドライブではありません")?;
        if drive_type(l) == DRIVE_REMOTE {
            // fForce = 0: refuse while files on the share are open.
            let r = unsafe { WNetCancelConnection2W(wide(&format!("{l}:")).as_ptr(), CONNECT_UPDATE_PROFILE, 0) };
            return match r {
                0 => Ok(()),
                ERROR_OPEN_FILES | ERROR_DEVICE_IN_USE => Err("使用中のため切断できません。開いているファイルを閉じてください".into()),
                e => Err(format!("切断できません（エラー {e}）")),
            };
        }
        // The same "Eject" as Explorer's context menu. It reports nothing back, so watch the
        // drive go away instead.
        let script = format!("(New-Object -ComObject Shell.Application).Namespace(17).ParseName('{l}:\\').InvokeVerb('Eject')");
        Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .creation_flags(0x0800_0000)
            .output()
            .map_err(|e| e.to_string())?;
        let root = format!("{l}:\\");
        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            if !Path::new(&root).exists() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        Err("取り外せませんでした。開いているファイルやアプリを閉じてから、もう一度試してください".into())
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod imp {
    use super::*;

    pub fn ejectable(_: &Path) -> bool {
        false
    }

    pub fn eject(_: &Path) -> Result<(), String> {
        Err("この OS では取り出しに対応していません".into())
    }
}
