//! Window snapping (Rectangle / FancyZones style): global shortcuts move the front window of
//! any app to a half, a third, a corner, the whole screen, or the next display.
//! macOS uses the Accessibility API (needs permission); Windows moves the window directly.

use serde::Serialize;
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    fn new(x: f64, y: f64, w: f64, h: f64) -> Self {
        Rect { x, y, w, h }
    }
    fn near(&self, o: &Rect) -> bool {
        (self.x - o.x).abs() < 12.0 && (self.y - o.y).abs() < 12.0 && (self.w - o.w).abs() < 16.0 && (self.h - o.h).abs() < 16.0
    }
    fn center(&self) -> (f64, f64) {
        (self.x + self.w / 2.0, self.y + self.h / 2.0)
    }
}

pub const ACTIONS: &[(&str, &str)] = &[
    ("left", "左半分"),
    ("right", "右半分"),
    ("top", "上半分"),
    ("bottom", "下半分"),
    ("maximize", "最大化"),
    ("almostMaximize", "ほぼ最大化"),
    ("center", "中央へ"),
    ("topLeft", "左上 1/4"),
    ("topRight", "右上 1/4"),
    ("bottomLeft", "左下 1/4"),
    ("bottomRight", "右下 1/4"),
    ("firstThird", "左 1/3"),
    ("centerThird", "中央 1/3"),
    ("lastThird", "右 1/3"),
    ("firstTwoThirds", "左 2/3"),
    ("lastTwoThirds", "右 2/3"),
    ("nextDisplay", "次のディスプレイへ"),
    ("restore", "元に戻す"),
];

/// Where the window goes, in the work area `a` (screen minus menu bar / dock / taskbar).
/// Pressing "left" again cycles ½ → ⅔ → ⅓ like Rectangle.
pub fn target(action: &str, a: Rect, cur: Rect) -> Option<Rect> {
    let (x, y, w, h) = (a.x, a.y, a.w, a.h);
    let half = |left: bool| {
        let cands = [w / 2.0, w * 2.0 / 3.0, w / 3.0];
        let at = |cw: f64| if left { Rect::new(x, y, cw, h) } else { Rect::new(x + w - cw, y, cw, h) };
        let i = cands.iter().position(|&cw| at(cw).near(&cur)).map(|i| (i + 1) % 3).unwrap_or(0);
        at(cands[i])
    };
    Some(match action {
        "left" => half(true),
        "right" => half(false),
        "top" => Rect::new(x, y, w, h / 2.0),
        "bottom" => Rect::new(x, y + h / 2.0, w, h / 2.0),
        "maximize" => a,
        "almostMaximize" => Rect::new(x + w * 0.05, y + h * 0.05, w * 0.9, h * 0.9),
        "center" => {
            let (cw, ch) = (cur.w.min(w), cur.h.min(h));
            Rect::new(x + (w - cw) / 2.0, y + (h - ch) / 2.0, cw, ch)
        }
        "topLeft" => Rect::new(x, y, w / 2.0, h / 2.0),
        "topRight" => Rect::new(x + w / 2.0, y, w / 2.0, h / 2.0),
        "bottomLeft" => Rect::new(x, y + h / 2.0, w / 2.0, h / 2.0),
        "bottomRight" => Rect::new(x + w / 2.0, y + h / 2.0, w / 2.0, h / 2.0),
        "firstThird" => Rect::new(x, y, w / 3.0, h),
        "centerThird" => Rect::new(x + w / 3.0, y, w / 3.0, h),
        "lastThird" => Rect::new(x + w * 2.0 / 3.0, y, w / 3.0, h),
        "firstTwoThirds" => Rect::new(x, y, w * 2.0 / 3.0, h),
        "lastTwoThirds" => Rect::new(x + w / 3.0, y, w * 2.0 / 3.0, h),
        _ => return None,
    })
}

/// Same relative place on another display.
fn moved_to(cur: Rect, from: Rect, to: Rect) -> Rect {
    let fx = (cur.x - from.x) / from.w;
    let fy = (cur.y - from.y) / from.h;
    let w = (cur.w / from.w * to.w).min(to.w);
    let h = (cur.h / from.h * to.h).min(to.h);
    Rect::new(to.x + fx * to.w, to.y + fy * to.h, w, h)
}

/// The frame each window had before Folio moved it ("restore").
fn previous() -> &'static Mutex<HashMap<String, Rect>> {
    static P: std::sync::OnceLock<Mutex<HashMap<String, Rect>>> = std::sync::OnceLock::new();
    P.get_or_init(Default::default)
}

/// Runs an action on the front window. `screens` are work areas, first = the main display.
fn plan(action: &str, key: &str, cur: Rect, screens: &[Rect]) -> Option<Rect> {
    let (cx, cy) = cur.center();
    let idx = screens.iter().position(|s| cx >= s.x && cx < s.x + s.w && cy >= s.y && cy < s.y + s.h).unwrap_or(0);
    let area = *screens.get(idx)?;
    let next = match action {
        "restore" => previous().lock().unwrap().remove(key)?,
        "nextDisplay" => {
            if screens.len() < 2 {
                return None;
            }
            moved_to(cur, area, screens[(idx + 1) % screens.len()])
        }
        _ => target(action, area, cur)?,
    };
    if action != "restore" {
        previous().lock().unwrap().entry(key.to_string()).or_insert(cur);
    }
    Some(next)
}

#[cfg(target_os = "macos")]
mod imp {
    use super::Rect;
    use core_foundation::base::{CFRelease, CFTypeRef, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::string::{CFString, CFStringRef};
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSScreen, NSWorkspace};
    use std::ffi::c_void;

    type AXUIElementRef = *const c_void;
    #[repr(C)]
    #[derive(Default)]
    struct CGPoint {
        x: f64,
        y: f64,
    }
    #[repr(C)]
    #[derive(Default)]
    struct CGSize {
        w: f64,
        h: f64,
    }
    const POINT: u32 = 1;
    const SIZE: u32 = 2;

    #[link(name = "ApplicationServices", kind = "framework")]
    unsafe extern "C" {
        fn AXUIElementCreateApplication(pid: i32) -> AXUIElementRef;
        fn AXUIElementCopyAttributeValue(el: AXUIElementRef, attr: CFStringRef, value: *mut CFTypeRef) -> i32;
        fn AXUIElementSetAttributeValue(el: AXUIElementRef, attr: CFStringRef, value: CFTypeRef) -> i32;
        fn AXValueCreate(kind: u32, ptr: *const c_void) -> CFTypeRef;
        fn AXValueGetValue(v: CFTypeRef, kind: u32, ptr: *mut c_void) -> bool;
        fn AXIsProcessTrustedWithOptions(opts: *const c_void) -> bool;
    }

    pub fn trusted(prompt: bool) -> bool {
        let key = CFString::new("AXTrustedCheckOptionPrompt");
        let dict = CFDictionary::from_CFType_pairs(&[(key.as_CFType(), CFBoolean::from(prompt).as_CFType())]);
        unsafe { AXIsProcessTrustedWithOptions(dict.as_concrete_TypeRef() as *const c_void) }
    }

    /// Work areas in top-left-origin coordinates (as the Accessibility API uses).
    fn screens(mtm: MainThreadMarker) -> Vec<Rect> {
        let list = NSScreen::screens(mtm);
        let Some(main_h) = list.firstObject().map(|s| s.frame().size.height) else { return Vec::new() };
        list.iter()
            .map(|s| {
                let v = s.visibleFrame();
                Rect { x: v.origin.x, y: main_h - (v.origin.y + v.size.height), w: v.size.width, h: v.size.height }
            })
            .collect()
    }

    unsafe fn get<T: Default>(win: AXUIElementRef, attr: &str, kind: u32) -> Option<T> {
        let mut v: CFTypeRef = std::ptr::null();
        let name = CFString::new(attr);
        if unsafe { AXUIElementCopyAttributeValue(win, name.as_concrete_TypeRef(), &mut v) } != 0 || v.is_null() {
            return None;
        }
        let mut out = T::default();
        let ok = unsafe { AXValueGetValue(v, kind, &mut out as *mut T as *mut c_void) };
        unsafe { CFRelease(v) };
        ok.then_some(out)
    }

    unsafe fn set<T>(win: AXUIElementRef, attr: &str, kind: u32, val: &T) {
        let name = CFString::new(attr);
        let v = unsafe { AXValueCreate(kind, val as *const T as *const c_void) };
        if !v.is_null() {
            unsafe {
                AXUIElementSetAttributeValue(win, name.as_concrete_TypeRef(), v);
                CFRelease(v);
            }
        }
    }

    pub fn apply(action: &str) -> Result<(), String> {
        let mtm = MainThreadMarker::new().ok_or("not on the main thread")?;
        if !trusted(false) {
            trusted(true);
            return Err("アクセシビリティの許可が必要です（システム設定 → プライバシーとセキュリティ → アクセシビリティで Folio をオン）".into());
        }
        let app = NSWorkspace::sharedWorkspace().frontmostApplication().ok_or("前面のアプリがありません")?;
        let pid = app.processIdentifier();
        unsafe {
            let ax = AXUIElementCreateApplication(pid);
            if ax.is_null() {
                return Err("ウインドウを取得できません".into());
            }
            let mut win: CFTypeRef = std::ptr::null();
            let attr = CFString::new("AXFocusedWindow");
            let r = AXUIElementCopyAttributeValue(ax, attr.as_concrete_TypeRef(), &mut win);
            CFRelease(ax as CFTypeRef);
            if r != 0 || win.is_null() {
                return Err("前面のウインドウがありません".into());
            }
            let pos: CGPoint = get(win, "AXPosition", POINT).unwrap_or_default();
            let size: CGSize = get(win, "AXSize", SIZE).unwrap_or_default();
            let cur = Rect { x: pos.x, y: pos.y, w: size.w, h: size.h };
            let key = format!("{pid}:{win:p}");
            if let Some(t) = super::plan(action, &key, cur, &screens(mtm)) {
                let p = CGPoint { x: t.x.round(), y: t.y.round() };
                let s = CGSize { w: t.w.round(), h: t.h.round() };
                // Position, size, then position again: some apps clamp the size to the old screen.
                set(win, "AXPosition", POINT, &p);
                set(win, "AXSize", SIZE, &s);
                set(win, "AXPosition", POINT, &p);
            }
            CFRelease(win);
        }
        Ok(())
    }
}

#[cfg(windows)]
mod imp {
    use super::Rect;
    use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM, RECT, TRUE};
    use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
    use windows_sys::Win32::Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, MonitorFromWindow, HDC, HMONITOR, MONITORINFO, MONITOR_DEFAULTTOPRIMARY};
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowRect, IsZoomed, SetWindowPos, ShowWindow, SWP_NOACTIVATE, SWP_NOZORDER, SW_MAXIMIZE, SW_RESTORE};

    pub fn trusted(_prompt: bool) -> bool {
        true
    }

    fn r(rc: &RECT) -> Rect {
        Rect { x: rc.left as f64, y: rc.top as f64, w: (rc.right - rc.left) as f64, h: (rc.bottom - rc.top) as f64 }
    }

    unsafe extern "system" fn each(mon: HMONITOR, _: HDC, _: *mut RECT, out: LPARAM) -> BOOL {
        let list = unsafe { &mut *(out as *mut Vec<(HMONITOR, Rect)>) };
        let mut mi: MONITORINFO = unsafe { std::mem::zeroed() };
        mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if unsafe { GetMonitorInfoW(mon, &mut mi) } != 0 {
            // Primary first.
            if mi.dwFlags & 1 != 0 {
                list.insert(0, (mon, r(&mi.rcWork)));
            } else {
                list.push((mon, r(&mi.rcWork)));
            }
        }
        TRUE
    }

    pub fn apply(action: &str) -> Result<(), String> {
        unsafe {
            let hwnd: HWND = GetForegroundWindow();
            if hwnd.is_null() {
                return Err("前面のウインドウがありません".into());
            }
            let mut mons: Vec<(HMONITOR, Rect)> = Vec::new();
            EnumDisplayMonitors(std::ptr::null_mut(), std::ptr::null(), Some(each), &mut mons as *mut _ as LPARAM);
            let _ = MonitorFromWindow(hwnd, MONITOR_DEFAULTTOPRIMARY);
            if action == "maximize" {
                ShowWindow(hwnd, SW_MAXIMIZE);
                return Ok(());
            }
            if IsZoomed(hwnd) != 0 {
                ShowWindow(hwnd, SW_RESTORE);
            }
            let mut wr: RECT = std::mem::zeroed();
            GetWindowRect(hwnd, &mut wr);
            // The visible frame is smaller than the window rect (invisible resize borders).
            let mut fr: RECT = std::mem::zeroed();
            let has_frame = DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS as u32, &mut fr as *mut _ as *mut _, std::mem::size_of::<RECT>() as u32) == 0;
            let (cur, inset) = if has_frame {
                (r(&fr), (fr.left - wr.left, fr.top - wr.top, wr.right - fr.right, wr.bottom - fr.bottom))
            } else {
                (r(&wr), (0, 0, 0, 0))
            };
            let screens: Vec<Rect> = mons.iter().map(|m| m.1).collect();
            let key = format!("{:p}", hwnd);
            if let Some(t) = super::plan(action, &key, cur, &screens) {
                let (l, tp, rt, b) = inset;
                SetWindowPos(
                    hwnd,
                    std::ptr::null_mut(),
                    t.x.round() as i32 - l,
                    t.y.round() as i32 - tp,
                    t.w.round() as i32 + l + rt,
                    t.h.round() as i32 + tp + b,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
        }
        Ok(())
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod imp {
    pub fn trusted(_: bool) -> bool {
        false
    }
    pub fn apply(_: &str) -> Result<(), String> {
        Err("この OS では使えません".into())
    }
}

/// Runs a snapping action on the main thread (where AppKit / the window APIs want it).
pub fn run(app: &AppHandle, action: String) {
    let h = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Err(e) = imp::apply(&action) {
            let _ = tauri::Emitter::emit(&h, "winmgmt-error", e);
        }
    });
}

#[derive(Default)]
pub struct WinHotkeys(Mutex<Vec<String>>);

#[derive(Serialize)]
pub struct HotkeyError {
    action: String,
    accel: String,
    error: String,
}

/// Registers the snapping shortcuts (action → accelerator); an empty map turns them all off.
#[tauri::command]
pub fn winmgmt_set_hotkeys(app: AppHandle, map: HashMap<String, String>) -> Vec<HotkeyError> {
    let gs = app.global_shortcut();
    let state = app.state::<WinHotkeys>();
    let mut cur = state.0.lock().unwrap();
    for old in cur.drain(..) {
        let _ = gs.unregister(old.as_str());
    }
    let mut errors = Vec::new();
    for (action, accel) in map {
        if accel.is_empty() || !ACTIONS.iter().any(|(a, _)| *a == action) {
            continue;
        }
        let act = action.clone();
        match gs.on_shortcut(accel.as_str(), move |app, _s, ev| {
            if ev.state == ShortcutState::Pressed {
                run(app, act.clone());
            }
        }) {
            Ok(()) => cur.push(accel),
            Err(e) => errors.push(HotkeyError { action, accel, error: e.to_string() }),
        }
    }
    errors
}

/// From the launcher: the quick window hides first, so the app behind it is in front again.
#[tauri::command]
pub fn winmgmt_apply(app: AppHandle, action: String) {
    let h = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(180));
        run(&h, action);
    });
}

/// macOS: whether Folio may move other apps' windows (asks for it when `prompt`).
#[tauri::command]
pub fn winmgmt_trusted(prompt: bool) -> bool {
    imp::trusted(prompt)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn halves_cycle_and_corners() {
        let a = Rect::new(0.0, 25.0, 1200.0, 800.0);
        let cur = Rect::new(100.0, 100.0, 500.0, 400.0);
        let l1 = target("left", a, cur).unwrap();
        assert_eq!(l1, Rect::new(0.0, 25.0, 600.0, 800.0));
        let l2 = target("left", a, l1).unwrap();
        assert_eq!(l2.w, 800.0);
        let l3 = target("left", a, l2).unwrap();
        assert_eq!(l3.w, 400.0);
        assert_eq!(target("left", a, l3).unwrap().w, 600.0);
        let r1 = target("right", a, cur).unwrap();
        assert_eq!((r1.x, r1.w), (600.0, 600.0));
        assert_eq!(target("bottomRight", a, cur).unwrap(), Rect::new(600.0, 425.0, 600.0, 400.0));
        let c = target("center", a, cur).unwrap();
        assert_eq!((c.x, c.y), (350.0, 225.0));
    }

    #[test]
    fn next_display_and_restore() {
        let screens = [Rect::new(0.0, 0.0, 1000.0, 800.0), Rect::new(1000.0, 0.0, 2000.0, 1000.0)];
        let cur = Rect::new(0.0, 0.0, 500.0, 800.0);
        let n = plan("nextDisplay", "t1", cur, &screens).unwrap();
        assert_eq!(n, Rect::new(1000.0, 0.0, 1000.0, 1000.0));
        assert_eq!(plan("restore", "t1", n, &screens).unwrap(), cur);
        assert!(plan("restore", "t1", cur, &screens).is_none());
    }
}
