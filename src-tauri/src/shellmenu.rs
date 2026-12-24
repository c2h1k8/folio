//! Windows: the Explorer context menu for files and folders (Shift + right-click in Folio), with
//! the entries other apps add through the registry ("Open with Code", Sakura Editor, 7-Zip…).

#[cfg(windows)]
mod imp {
    use std::cell::RefCell;
    use std::path::PathBuf;
    use windows::core::{Interface, HSTRING, PCSTR, PCWSTR};
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
    use windows::Win32::Graphics::Gdi::ClientToScreen;
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::Common::ITEMIDLIST;
    use windows::Win32::UI::Shell::{
        DefSubclassProc, IContextMenu, IContextMenu2, IContextMenu3, IShellFolder, RemoveWindowSubclass, SHBindToParent,
        SHParseDisplayName, SetWindowSubclass, CMF_EXPLORE, CMF_EXTENDEDVERBS, CMF_NORMAL, CMIC_MASK_PTINVOKE,
        CMINVOKECOMMANDINFO, CMINVOKECOMMANDINFOEX,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreatePopupMenu, DestroyMenu, GetCursorPos, SetForegroundWindow, TrackPopupMenuEx, SW_SHOWNORMAL, TPM_RETURNCMD,
        TPM_RIGHTBUTTON, WM_DRAWITEM, WM_INITMENUPOPUP, WM_MEASUREITEM, WM_MENUCHAR,
    };

    const CMIC_MASK_UNICODE: u32 = 0x4000;
    const SUBCLASS_ID: usize = 0xF011;

    thread_local! {
        /// The menu being shown: submenus ("Send to", "Open with"…) are filled in and drawn by it.
        static MENU: RefCell<(Option<IContextMenu2>, Option<IContextMenu3>)> = const { RefCell::new((None, None)) };
    }

    unsafe extern "system" fn menu_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM, _id: usize, _data: usize) -> LRESULT {
        if matches!(msg, WM_INITMENUPOPUP | WM_DRAWITEM | WM_MEASUREITEM | WM_MENUCHAR) {
            let (cm2, cm3) = MENU.with(|m| m.borrow().clone());
            unsafe {
                if let Some(cm3) = cm3 {
                    let mut r = LRESULT(0);
                    if cm3.HandleMenuMsg2(msg, wp, lp, Some(&mut r)).is_ok() {
                        return r;
                    }
                } else if let Some(cm2) = cm2 {
                    if cm2.HandleMenuMsg(msg, wp, lp).is_ok() {
                        return LRESULT(if msg == WM_INITMENUPOPUP { 0 } else { 1 });
                    }
                }
            }
        }
        unsafe { DefSubclassProc(hwnd, msg, wp, lp) }
    }

    /// Shows the menu at `at` (pixels in the window; the mouse pointer when None) and runs the chosen entry. All items must be in one
    /// folder. Runs on the window's (OLE-initialised) thread.
    pub fn show(hwnd: HWND, files: Vec<PathBuf>, extended: bool, at: Option<(i32, i32)>) -> Result<(), String> {
        unsafe {
            let mut pidls: Vec<*mut ITEMIDLIST> = Vec::new();
            for f in &files {
                let mut p: *mut ITEMIDLIST = std::ptr::null_mut();
                let name = HSTRING::from(f.as_os_str());
                if SHParseDisplayName(PCWSTR(name.as_ptr()), None, &mut p, 0, None).is_ok() && !p.is_null() {
                    pidls.push(p);
                }
            }
            let result = (|| -> windows::core::Result<()> {
                if pidls.is_empty() {
                    return Ok(());
                }
                // The folder they are in, and each item relative to it.
                let mut children: Vec<*const ITEMIDLIST> = Vec::new();
                let mut folder: Option<IShellFolder> = None;
                for p in &pidls {
                    let mut last: *mut ITEMIDLIST = std::ptr::null_mut();
                    let f: IShellFolder = SHBindToParent(*p, Some(&mut last))?;
                    folder.get_or_insert(f);
                    children.push(last as *const _);
                }
                let cm: IContextMenu = folder.unwrap().GetUIObjectOf(hwnd, &children, None)?;
                let menu = CreatePopupMenu()?;
                let flags = CMF_NORMAL | CMF_EXPLORE | if extended { CMF_EXTENDEDVERBS } else { 0 };
                let shown = (|| -> windows::core::Result<()> {
                    cm.QueryContextMenu(menu, 0, 1, 0x7FFF, flags).ok()?;
                    MENU.with(|m| *m.borrow_mut() = (cm.cast().ok(), cm.cast().ok()));
                    let _ = SetWindowSubclass(hwnd, Some(menu_proc), SUBCLASS_ID, 0);
                    let mut pt = POINT::default();
                    match at {
                        Some((x, y)) => {
                            pt = POINT { x, y };
                            let _ = ClientToScreen(hwnd, &mut pt);
                        }
                        None => {
                            let _ = GetCursorPos(&mut pt);
                        }
                    }
                    let _ = SetForegroundWindow(hwnd);
                    let cmd = TrackPopupMenuEx(menu, (TPM_RETURNCMD | TPM_RIGHTBUTTON).0, pt.x, pt.y, hwnd, None).0;
                    let _ = RemoveWindowSubclass(hwnd, Some(menu_proc), SUBCLASS_ID);
                    MENU.with(|m| *m.borrow_mut() = (None, None));
                    if cmd <= 0 {
                        return Ok(());
                    }
                    // The verb is passed as the command's offset, the way Explorer does.
                    let id = (cmd - 1) as usize;
                    let dir = files[0].parent().map(|d| HSTRING::from(d.as_os_str())).unwrap_or_default();
                    let info = CMINVOKECOMMANDINFOEX {
                        cbSize: std::mem::size_of::<CMINVOKECOMMANDINFOEX>() as u32,
                        fMask: CMIC_MASK_UNICODE | CMIC_MASK_PTINVOKE,
                        hwnd,
                        lpVerb: PCSTR(id as *const u8),
                        lpVerbW: PCWSTR(id as *const u16),
                        lpDirectoryW: PCWSTR(dir.as_ptr()),
                        nShow: SW_SHOWNORMAL.0,
                        ptInvoke: pt,
                        ..Default::default()
                    };
                    cm.InvokeCommand(&info as *const CMINVOKECOMMANDINFOEX as *const CMINVOKECOMMANDINFO)
                })();
                let _ = DestroyMenu(menu);
                shown
            })();
            for p in pidls {
                CoTaskMemFree(Some(p as *const _));
            }
            result.map_err(|e| e.to_string())
        }
    }
}

/// Shift + right-click, or the keyboard (then with a place to show it): the OS context menu for
/// these items (Windows only).
#[tauri::command]
pub fn show_shell_menu(window: tauri::WebviewWindow, paths: Vec<String>, extended: bool, at: Option<(i32, i32)>) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::path::PathBuf;
        let files: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).filter(|p| p.is_absolute() && p.exists()).collect();
        if files.is_empty() {
            return Ok(());
        }
        let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as usize;
        window
            .run_on_main_thread(move || {
                let _ = imp::show(windows::Win32::Foundation::HWND(hwnd as *mut _), files, extended, at);
            })
            .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = (window, paths, extended, at);
        Err("この OS では使えません".into())
    }
}
