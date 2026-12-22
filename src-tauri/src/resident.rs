//! Staying resident: a menu bar / tray icon, a global shortcut that pops up the quick search
//! window from any app, and hiding (instead of quitting) when the main window is closed.

use std::sync::Mutex;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

#[derive(Default)]
pub struct Hotkey(Mutex<Option<String>>);

#[cfg(target_os = "macos")]
fn set_dock<R: Runtime>(app: &AppHandle<R>, visible: bool) {
    // A Dock icon only while the main window is open, like other menu bar apps.
    let policy = if visible { tauri::ActivationPolicy::Regular } else { tauri::ActivationPolicy::Accessory };
    let _ = app.set_activation_policy(policy);
}
#[cfg(not(target_os = "macos"))]
fn set_dock<R: Runtime>(_app: &AppHandle<R>, _visible: bool) {}

pub fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    set_dock(app, true);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        let _ = w.emit("main-shown", ());
    }
}

#[tauri::command]
pub fn show_main(app: AppHandle) {
    show_main_window(&app);
}

/// Closing the main window while resident: hide it and keep running in the menu bar / tray.
#[tauri::command]
pub fn hide_main(app: AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.hide();
    }
    set_dock(&app, false);
}

pub fn toggle_quick<R: Runtime>(app: &AppHandle<R>) {
    let Some(w) = app.get_webview_window("quick") else { return };
    if w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) {
        let _ = w.hide();
        return;
    }
    // Center on the monitor the mouse is on, slightly above the middle like Spotlight.
    if let (Ok(Some(mon)), Ok(size)) = (w.cursor_position().and_then(|p| w.monitor_from_point(p.x, p.y)), w.outer_size()) {
        let (mp, ms) = (mon.position(), mon.size());
        let x = mp.x + (ms.width as i32 - size.width as i32) / 2;
        let y = mp.y + (ms.height as i32 / 4).max(40);
        let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
    } else {
        let _ = w.center();
    }
    let _ = w.show();
    let _ = w.set_focus();
    let _ = w.emit("quick-show", ());
}

#[tauri::command]
pub fn hide_quick(app: AppHandle) {
    if let Some(w) = app.get_webview_window("quick") {
        let _ = w.hide();
    }
}

/// Quick search result chosen: show it in the main window (folder in a tab, file selected).
#[tauri::command]
pub fn open_in_main(app: AppHandle, paths: Vec<String>) {
    hide_quick(app.clone());
    show_main_window(&app);
    crate::default_app::deliver(&app, paths);
}

/// "Alt+Space", "CommandOrControl+Shift+Space"…; empty = no global shortcut.
#[tauri::command]
pub fn set_quick_hotkey(app: AppHandle, state: tauri::State<Hotkey>, accel: String) -> Result<(), String> {
    let gs = app.global_shortcut();
    let mut current = state.0.lock().unwrap();
    if let Some(old) = current.take() {
        let _ = gs.unregister(old.as_str());
    }
    if accel.is_empty() {
        return Ok(());
    }
    gs.on_shortcut(accel.as_str(), |app, _shortcut, event| {
        if event.state == ShortcutState::Pressed {
            toggle_quick(app);
        }
    })
    .map_err(|e| format!("ショートカット {accel} を登録できません（ほかのアプリが使っている可能性があります）: {e}"))?;
    *current = Some(accel);
    Ok(())
}

pub fn build_tray<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "tray-open", "Folio を開く", true, None::<&str>)?;
    let search = MenuItem::with_id(app, "tray-search", "クイック検索…", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "tray-settings", "設定…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "tray-quit", "Folio を終了", true, None::<&str>)?;
    let sep = || PredefinedMenuItem::separator(app);
    let menu = Menu::with_items(app, &[&open, &search, &sep()?, &settings, &sep()?, &quit])?;

    // macOS tints a black image to suit the menu bar. Elsewhere it's shown as it is, so it's the
    // app's icon in the default colour until the page sends one in the accent colour (appicon.rs).
    let tray = TrayIconBuilder::with_id("folio");
    #[cfg(target_os = "macos")]
    let tray = tray.icon_templated(Image::from_bytes(include_bytes!("../icons/tray.png"))?);
    #[cfg(not(target_os = "macos"))]
    let tray = tray.icon(Image::from_bytes(include_bytes!("../icons/32x32.png"))?);
    tray
        .tooltip("Folio")
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-open" => show_main_window(app),
            "tray-search" => toggle_quick(app),
            "tray-settings" => {
                show_main_window(app);
                let _ = app.emit("menu", "settings");
            }
            "tray-quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            // Windows: a left click on the tray icon opens Folio.
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                if !cfg!(target_os = "macos") {
                    show_main_window(tray.app_handle());
                }
            }
        })
        .build(app)?;
    Ok(())
}
