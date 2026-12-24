//! Dropping files on a file: on a program to open them with it, on a shortcut, a script, a zip…
//! On Windows the file type's own drop handler does the work, so it behaves exactly as when
//! dropped in Explorer. On macOS apps open what is dropped on them.

use std::path::PathBuf;

/// Extensions of the files that take a drop (exe, bat, lnk, zip…, and whatever other programs
/// have registered).
#[tauri::command(async)]
pub fn drop_exts() -> Vec<String> {
    #[cfg(windows)]
    {
        use winreg::enums::{HKEY_CLASSES_ROOT, HKEY_CURRENT_USER};
        use winreg::RegKey;
        let classes = RegKey::predef(HKEY_CLASSES_ROOT);
        let user = RegKey::predef(HKEY_CURRENT_USER);
        let takes = |key: &str| !key.is_empty() && classes.open_subkey(format!("{key}\\shellex\\DropHandler")).is_ok();
        classes
            .enum_keys()
            .flatten()
            .filter(|k| k.len() > 1 && k.starts_with('.'))
            .filter(|ext| {
                // The program the user chose for the type, else the type's default.
                let chosen = user
                    .open_subkey(format!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\{ext}\\UserChoice"))
                    .and_then(|k| k.get_value::<String, _>("ProgId"))
                    .or_else(|_| classes.open_subkey(ext).and_then(|k| k.get_value::<String, _>("")))
                    .unwrap_or_default();
                takes(&chosen) || takes(ext) || takes(&format!("SystemFileAssociations\\{ext}"))
            })
            .map(|ext| ext[1..].to_lowercase())
            .collect()
    }
    #[cfg(not(windows))]
    Vec::new()
}

/// Drops `paths` on the file `target`.
#[tauri::command]
pub async fn drop_on(window: tauri::WebviewWindow, target: String, paths: Vec<String>, ctrl: bool, shift: bool) -> Result<(), String> {
    let files: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).filter(|p| p.is_absolute() && p.exists()).collect();
    if files.is_empty() {
        return Err("ファイルが見つかりません".into());
    }
    #[cfg(windows)]
    {
        let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as usize;
        let (tx, rx) = tokio::sync::oneshot::channel();
        // On the window's thread: it is set up for OLE, and it keeps running messages, which
        // some handlers need after the drop itself.
        window
            .run_on_main_thread(move || {
                let _ = tx.send(imp::drop_on(hwnd, &target, &files, ctrl, shift));
            })
            .map_err(|e| e.to_string())?;
        rx.await.map_err(|e| e.to_string())?
    }
    #[cfg(target_os = "macos")]
    {
        let _ = (window, ctrl, shift);
        let out = std::process::Command::new("open").arg("-a").arg(&target).args(&files).output().map_err(|e| e.to_string())?;
        if out.status.success() { Ok(()) } else { Err(String::from_utf8_lossy(&out.stderr).trim().to_string()) }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (window, target, ctrl, shift);
        Err("この OS では使えません".into())
    }
}

#[cfg(windows)]
mod imp {
    use std::path::PathBuf;
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::{HWND, POINT, POINTL};
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::System::Ole::{IDropTarget, DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_LINK, DROPEFFECT_MOVE, DROPEFFECT_NONE};
    use windows::Win32::System::SystemServices::{MK_CONTROL, MK_LBUTTON, MK_SHIFT, MODIFIERKEYS_FLAGS};
    use windows::Win32::UI::Shell::Common::ITEMIDLIST;
    use windows::Win32::UI::Shell::{IShellFolder, SHBindToParent, SHParseDisplayName};
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

    pub fn drop_on(hwnd: usize, target: &str, files: &[PathBuf], ctrl: bool, shift: bool) -> Result<(), String> {
        run(HWND(hwnd as *mut _), target, files, ctrl, shift).map_err(|e| e.message().to_string())?.then_some(()).ok_or_else(|| "ここでは受け取れないファイルです".into())
    }

    /// False when the target refuses the files.
    fn run(hwnd: HWND, target: &str, files: &[PathBuf], ctrl: bool, shift: bool) -> windows::core::Result<bool> {
        unsafe {
            let name = HSTRING::from(target);
            let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
            SHParseDisplayName(PCWSTR(name.as_ptr()), None, &mut pidl, 0, None)?;
            let handler = (|| -> windows::core::Result<IDropTarget> {
                let mut child: *mut ITEMIDLIST = std::ptr::null_mut();
                let folder: IShellFolder = SHBindToParent(pidl, Some(&mut child))?;
                folder.GetUIObjectOf(hwnd, &[child as *const _], None)
            })();
            CoTaskMemFree(Some(pidl as *const _));
            let handler = handler?;
            let data = crate::dragout::imp::data_object(files)?;

            let mut keys = MODIFIERKEYS_FLAGS(0);
            if ctrl {
                keys |= MK_CONTROL;
            }
            if shift {
                keys |= MK_SHIFT;
            }
            let mut p = POINT::default();
            let _ = GetCursorPos(&mut p);
            let at = POINTL { x: p.x, y: p.y };
            let allowed = DROPEFFECT_COPY | DROPEFFECT_MOVE | DROPEFFECT_LINK;
            // The steps of a real drag: in with the button down, then let go.
            let mut effect: DROPEFFECT = allowed;
            handler.DragEnter(&data, keys | MK_LBUTTON, at, &mut effect)?;
            if effect != DROPEFFECT_NONE {
                effect = allowed;
                handler.DragOver(keys | MK_LBUTTON, at, &mut effect)?;
            }
            if effect == DROPEFFECT_NONE {
                let _ = handler.DragLeave();
                return Ok(false);
            }
            effect = allowed;
            handler.Drop(&data, keys, at, &mut effect)?;
            Ok(true)
        }
    }
}
