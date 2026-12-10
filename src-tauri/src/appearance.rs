//! The window's material: the translucent sidebar of macOS (vibrancy) and Mica on Windows 11.
//! The page decides what shows it (the title bar, the sidebar and the gaps between the panes);
//! it only goes see-through when this says the material is really there.

use tauri::window::{Effect, EffectState, EffectsBuilder};
use tauri::{Manager, Theme};

/// Puts the material behind the main window in the app's theme. Returns whether the window now
/// has one (false on Windows 10, Linux, or when the system refused).
#[tauri::command]
pub fn window_material(app: tauri::AppHandle, dark: bool, on: bool) -> bool {
    let Some(w) = app.get_webview_window("main") else { return false };
    // The material follows the window's appearance, not the system's: keep them the same.
    let _ = w.set_theme(Some(if dark { Theme::Dark } else { Theme::Light }));
    if !on {
        let _ = w.set_effects(None);
        return false;
    }
    let Some(effect) = effect_for(dark) else { return false };
    let mut b = EffectsBuilder::new().effect(effect);
    if cfg!(target_os = "macos") {
        b = b.state(EffectState::FollowsWindowActiveState);
    }
    w.set_effects(b.build()).is_ok()
}

#[cfg(target_os = "macos")]
fn effect_for(_dark: bool) -> Option<Effect> {
    Some(Effect::Sidebar)
}

#[cfg(windows)]
fn effect_for(dark: bool) -> Option<Effect> {
    // Mica exists from Windows 11 (build 22000); on Windows 10 the window would just be see-through.
    let build: u32 = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE)
        .open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
        .and_then(|k| k.get_value::<String, _>("CurrentBuildNumber"))
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    (build >= 22000).then_some(if dark { Effect::MicaDark } else { Effect::MicaLight })
}

#[cfg(not(any(windows, target_os = "macos")))]
fn effect_for(_dark: bool) -> Option<Effect> {
    None
}
