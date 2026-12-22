//! The app's icon in the accent colour, while it runs: the tray icon and the main window's icons
//! (taskbar, Alt+Tab). The page draws them; the icon inside the exe stays in the default colour.
//! Windows only: on macOS the menu bar icon is a template and the Dock shows the app's own.

#[derive(serde::Deserialize)]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct IconImage {
    size: u32,
    /// size × size × 4 bytes.
    rgba: Vec<u8>,
}

#[tauri::command]
pub fn set_app_icon(app: tauri::AppHandle, small: IconImage, big: IconImage) -> Result<(), String> {
    #[cfg(windows)]
    {
        use tauri::Manager;
        for i in [&small, &big] {
            if i.size == 0 || i.size > 256 || i.rgba.len() != (i.size * i.size * 4) as usize {
                return Err("アイコンの大きさが正しくありません".into());
            }
        }
        if let Some(w) = app.get_webview_window("main") {
            win::set_window_icons(w.hwnd().map_err(|e| e.to_string())?.0 as _, &small, &big)?;
        }
        if let Some(tray) = app.tray_by_id("folio") {
            tray.set_icon(Some(tauri::image::Image::new_owned(small.rgba, small.size, small.size))).map_err(|e| e.to_string())?;
        }
    }
    #[cfg(not(windows))]
    let _ = (app, small, big);
    Ok(())
}

#[cfg(windows)]
mod win {
    use super::IconImage;
    use std::sync::Mutex;
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{CreateIcon, DestroyIcon, HICON, ICON_BIG, ICON_SMALL, SendMessageW, WM_SETICON};

    /// The icons in use (handles, small and big): freed once the window has the next ones.
    static CURRENT: Mutex<Option<[usize; 2]>> = Mutex::new(None);

    /// Tauri's own `set_icon` only sets the small one; the taskbar and Alt+Tab show the big one.
    pub fn set_window_icons(hwnd: HWND, small: &IconImage, big: &IconImage) -> Result<(), String> {
        let new = [create(small)?, create(big)?];
        unsafe {
            SendMessageW(hwnd, WM_SETICON, ICON_SMALL as usize, new[0] as isize);
            SendMessageW(hwnd, WM_SETICON, ICON_BIG as usize, new[1] as isize);
        }
        let old = CURRENT.lock().unwrap().replace(new.map(|h| h as usize));
        for h in old.into_iter().flatten() {
            unsafe { DestroyIcon(h as HICON) };
        }
        Ok(())
    }

    fn create(i: &IconImage) -> Result<HICON, String> {
        // Windows wants BGRA. With 32-bit colour the alpha decides what shows; the mask is still required.
        let bgra: Vec<u8> = i.rgba.chunks_exact(4).flat_map(|p| [p[2], p[1], p[0], p[3]]).collect();
        let mask = vec![0u8; (i.size.div_ceil(16) * 2 * i.size) as usize];
        let icon = unsafe { CreateIcon(std::ptr::null_mut(), i.size as i32, i.size as i32, 1, 32, mask.as_ptr(), bgra.as_ptr()) };
        if icon.is_null() { Err(std::io::Error::last_os_error().to_string()) } else { Ok(icon) }
    }
}
