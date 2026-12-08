//! Making Folio the default file manager, and receiving folders/files that the OS or other
//! apps ask Folio to open (command-line arguments, a second launch, macOS open events).

use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};

/// Paths that arrived before the UI was ready to receive them.
#[derive(Default)]
pub struct PendingOpens(pub Mutex<Vec<String>>);

/// Hands paths to the UI (it opens folders in a new tab and reveals files).
pub fn deliver(app: &AppHandle, paths: Vec<String>) {
    let background = paths.iter().any(|p| p == "--background");
    let paths: Vec<String> = paths.into_iter().filter(|p| !p.is_empty() && !p.starts_with('-')).collect();
    if paths.is_empty() {
        // Folio started again from the Start menu or a shortcut while resident: show the window.
        if !background {
            crate::resident::show_main_window(app);
        }
        return;
    }
    crate::resident::show_main_window(app);
    app.state::<PendingOpens>().0.lock().unwrap().extend(paths.clone());
    let _ = app.emit("open-paths", ());
}

/// The UI collects paths waiting to be opened (on start-up and on each "open-paths" event).
#[tauri::command]
pub fn take_pending_opens(state: State<PendingOpens>) -> Vec<String> {
    std::mem::take(&mut *state.0.lock().unwrap())
}

#[tauri::command]
pub fn is_default_filer(app: AppHandle) -> bool {
    imp::is_default(&app)
}

#[tauri::command]
pub fn set_default_filer(app: AppHandle, enable: bool) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err("開発版では設定できません。インストール版の Folio で設定してください".into());
    }
    imp::set(&app, enable)
}

#[cfg(target_os = "macos")]
mod imp {
    use core_foundation::base::TCFType;
    use core_foundation::string::{CFString, CFStringRef};
    use std::process::Command;
    use tauri::AppHandle;

    #[link(name = "CoreServices", kind = "framework")]
    unsafe extern "C" {
        fn LSSetDefaultRoleHandlerForContentType(content_type: CFStringRef, role: u32, bundle_id: CFStringRef) -> i32;
    }
    const ROLES_ALL: u32 = 0xFFFF_FFFF;

    fn set_folder_handler(bundle_id: &str) -> Result<(), String> {
        let ty = CFString::new("public.folder");
        let id = CFString::new(bundle_id);
        let rc = unsafe { LSSetDefaultRoleHandlerForContentType(ty.as_concrete_TypeRef(), ROLES_ALL, id.as_concrete_TypeRef()) };
        if rc == 0 { Ok(()) } else { Err(format!("フォルダの既定アプリを変更できませんでした (エラー {rc})")) }
    }

    pub fn is_default(app: &AppHandle) -> bool {
        Command::new("defaults")
            .args(["read", "-g", "NSFileViewer"])
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim() == app.config().identifier)
            .unwrap_or(false)
    }

    /// NSFileViewer makes "Show in Finder" in other apps open Folio; the folder handler makes
    /// folders opened from other apps (e.g. `open ~/Downloads`) open in Folio.
    pub fn set(app: &AppHandle, enable: bool) -> Result<(), String> {
        let id = app.config().identifier.clone();
        let status = if enable {
            Command::new("defaults").args(["write", "-g", "NSFileViewer", "-string", &id]).status()
        } else {
            Command::new("defaults").args(["delete", "-g", "NSFileViewer"]).status()
        }
        .map_err(|e| e.to_string())?;
        if enable && !status.success() {
            return Err("設定を書き込めませんでした".into());
        }
        // Best effort: recent macOS (26 at least) refuses to change the handler of public.folder
        // with paramErr (-50), even to set Finder again, and NSWorkspace's newer API refuses it
        // too. "Show in Finder" (NSFileViewer, above) still goes to Folio, so don't fail on it.
        if let Err(e) = set_folder_handler(if enable { &id } else { "com.apple.finder" }) {
            eprintln!("folder handler not changed: {e}");
        }
        Ok(())
    }
}

#[cfg(windows)]
mod imp {
    use tauri::AppHandle;
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    const KINDS: [&str; 2] = [r"Software\Classes\Directory\shell", r"Software\Classes\Drive\shell"];

    pub fn is_default(_app: &AppHandle) -> bool {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        hkcu.open_subkey(KINDS[0]).and_then(|k| k.get_value::<String, _>("")).map(|v| v == "folio").unwrap_or(false)
    }

    /// Registers an "open in Folio" verb for folders and drives of the current user and makes it
    /// the default. Turning it off removes Folio's keys, which restores Explorer.
    pub fn set(_app: &AppHandle, enable: bool) -> Result<(), String> {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        for base in KINDS {
            if enable {
                let (shell, _) = hkcu.create_subkey(base).map_err(|e| e.to_string())?;
                shell.set_value("", &"folio").map_err(|e| e.to_string())?;
                let (verb, _) = hkcu.create_subkey(format!(r"{base}\folio")).map_err(|e| e.to_string())?;
                verb.set_value("", &"Folio で開く").map_err(|e| e.to_string())?;
                verb.set_value("Icon", &exe.to_string_lossy().to_string()).map_err(|e| e.to_string())?;
                let (cmd, _) = hkcu.create_subkey(format!(r"{base}\folio\command")).map_err(|e| e.to_string())?;
                cmd.set_value("", &format!("\"{}\" \"%1\"", exe.display())).map_err(|e| e.to_string())?;
            } else {
                let _ = hkcu.delete_subkey_all(format!(r"{base}\folio"));
                if let Ok(shell) = hkcu.open_subkey_with_flags(base, winreg::enums::KEY_ALL_ACCESS) {
                    let _ = shell.delete_value("");
                }
            }
        }
        Ok(())
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod imp {
    use tauri::AppHandle;
    pub fn is_default(_app: &AppHandle) -> bool {
        false
    }
    pub fn set(_app: &AppHandle, _enable: bool) -> Result<(), String> {
        Err("この OS ではまだ対応していません".into())
    }
}
