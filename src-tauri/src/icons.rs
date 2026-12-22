//! File icons as the OS shows them (the icon of the app that opens the file), served through
//! the `icon:` protocol so <img> tags can load them lazily:
//!   icon://localhost/<px>/e/<ext>    icon for a file type (cached per extension)
//!   icon://localhost/<px>/f/<path>   icon of one file (apps, .exe, shortcuts)
//! (On Windows the webview uses http://icon.localhost/… for the same thing.)

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::http::{Request, Response};
use tauri::{AppHandle, Runtime, UriSchemeResponder};

#[derive(Default, Clone)]
pub struct IconCache(Arc<Mutex<HashMap<String, Option<Arc<Vec<u8>>>>>>);

enum Target {
    Ext(String),
    File(String),
    Dir,
    /// A preview of the content (photos, videos, PDF…).
    Thumb(String),
}

pub fn decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse(path: &str) -> Option<(u32, Target)> {
    let mut it = path.trim_start_matches('/').splitn(3, '/');
    let px: u32 = it.next()?.parse().ok()?;
    let kind = it.next()?;
    let rest = decode(it.next().unwrap_or(""));
    let px = px.clamp(16, 256);
    match kind {
        "e" => Some((px, Target::Ext(rest.to_lowercase()))),
        "f" if !rest.is_empty() => Some((px, Target::File(rest))),
        "d" => Some((px, Target::Dir)),
        "t" if !rest.is_empty() => Some((px.max(64), Target::Thumb(rest))),
        _ => None,
    }
}

fn respond(responder: UriSchemeResponder, png: Option<Arc<Vec<u8>>>) {
    let res = match png {
        Some(bytes) => Response::builder()
            .status(200)
            .header("Content-Type", "image/png")
            .header("Cache-Control", "max-age=3600")
            .header("Access-Control-Allow-Origin", "*")
            .body(bytes.to_vec()),
        None => Response::builder().status(404).header("Access-Control-Allow-Origin", "*").body(Vec::new()),
    };
    responder.respond(res.unwrap());
}

pub fn handle<R: Runtime>(app: &AppHandle<R>, cache: IconCache, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let Some((px, target)) = parse(request.uri().path()) else {
        return respond(responder, None);
    };
    let key = match &target {
        Target::Ext(e) => format!("{px}:e:{e}"),
        Target::File(p) => format!("{px}:f:{p}"),
        Target::Dir => format!("{px}:d"),
        Target::Thumb(p) => format!("{px}:t:{p}"),
    };
    if let Some(hit) = cache.0.lock().unwrap().get(&key).cloned() {
        return respond(responder, hit);
    }
    if let Target::Thumb(_) = &target {
        // Thumbnails are slow (they read the file): a few at a time on a small pool, and kept on
        // disk so a folder opens instantly the next time.
        let work = move || {
            let Target::Thumb(path) = &target else { unreachable!() };
            let png = thumb::get(path, px).map(Arc::new);
            if png.is_some() {
                cache.0.lock().unwrap().insert(key, png.clone());
            }
            respond(responder, png);
        };
        thumb::pool().spawn(work);
        return;
    }
    // A program's own icon is inside the file: not worth downloading it for.
    if let Target::File(p) = &target
        && crate::cloud::is_online_only(std::path::Path::new(p))
    {
        return respond(responder, None);
    }
    let work = move || {
        let png = imp::icon_png(&target, px).map(Arc::new);
        cache.0.lock().unwrap().insert(key, png.clone());
        respond(responder, png);
    };
    // AppKit drawing is done on the main thread; the Windows shell API on a worker thread.
    #[cfg(target_os = "macos")]
    let _ = app.run_on_main_thread(work);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        std::thread::spawn(work);
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::Target;
    use objc2::AnyThread;
    use objc2_app_kit::{
        NSBitmapImageFileType, NSBitmapImageRep, NSCompositingOperation, NSDeviceRGBColorSpace, NSGraphicsContext,
        NSWorkspace,
    };
    use objc2_foundation::{NSDictionary, NSPoint, NSRect, NSSize, NSString};

    pub fn icon_png(target: &Target, px: u32) -> Option<Vec<u8>> {
        let ws = NSWorkspace::sharedWorkspace();
        #[allow(deprecated)]
        let image = match target {
            Target::Ext(e) => ws.iconForFileType(&NSString::from_str(if e.is_empty() { "public.data" } else { e })),
            Target::File(p) => ws.iconForFile(&NSString::from_str(p)),
            Target::Dir => ws.iconForFileType(&NSString::from_str("public.folder")),
            Target::Thumb(_) => return None,
        };
        let px_i = px as isize;
        unsafe {
            let rep = NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
                NSBitmapImageRep::alloc(),
                std::ptr::null_mut(),
                px_i,
                px_i,
                8,
                4,
                true,
                false,
                NSDeviceRGBColorSpace,
                0,
                0,
            )?;
            let ctx = NSGraphicsContext::graphicsContextWithBitmapImageRep(&rep)?;
            NSGraphicsContext::saveGraphicsState_class();
            NSGraphicsContext::setCurrentContext(Some(&ctx));
            let rect = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(px as f64, px as f64));
            image.drawInRect_fromRect_operation_fraction(rect, NSRect::ZERO, NSCompositingOperation::SourceOver, 1.0);
            ctx.flushGraphics();
            NSGraphicsContext::restoreGraphicsState_class();
            let data = rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new())?;
            Some(data.to_vec())
        }
    }
}

#[cfg(windows)]
mod imp {
    use super::Target;
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::Graphics::Gdi::{
        CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetObjectW, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
        DIB_RGB_COLORS, HBITMAP, HDC,
    };
    use windows_sys::Win32::Storage::FileSystem::{FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL};
    use windows_sys::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
    use windows_sys::Win32::UI::Shell::{
        SHGetFileInfoW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON, SHGFI_SMALLICON, SHGFI_USEFILEATTRIBUTES,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO};

    pub fn icon_png(target: &Target, px: u32) -> Option<Vec<u8>> {
        unsafe {
            CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
        }
        let (path, extra, attrs) = match target {
            Target::Ext(e) => (format!("folio.{e}"), SHGFI_USEFILEATTRIBUTES, FILE_ATTRIBUTE_NORMAL),
            Target::File(p) => (p.clone(), 0, 0),
            Target::Dir => ("folio".to_string(), SHGFI_USEFILEATTRIBUTES, FILE_ATTRIBUTE_DIRECTORY),
            Target::Thumb(_) => return None,
        };
        let wide: Vec<u16> = path.encode_utf16().chain(Some(0)).collect();
        let size = if px > 20 { SHGFI_LARGEICON } else { SHGFI_SMALLICON };
        let mut info: SHFILEINFOW = unsafe { zeroed() };
        let rc = unsafe {
            SHGetFileInfoW(wide.as_ptr(), attrs, &mut info, size_of::<SHFILEINFOW>() as u32, SHGFI_ICON | size | extra)
        };
        if rc == 0 || info.hIcon.is_null() {
            return None;
        }
        let out = unsafe { hicon_to_png(info.hIcon) };
        unsafe { DestroyIcon(info.hIcon) };
        out
    }

    pub(super) unsafe fn bits(dc: HDC, bmp: HBITMAP, w: i32, h: i32) -> Option<Vec<u8>> {
        let mut bi: BITMAPINFO = zeroed();
        bi.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
        bi.bmiHeader.biWidth = w;
        bi.bmiHeader.biHeight = -h; // top-down
        bi.bmiHeader.biPlanes = 1;
        bi.bmiHeader.biBitCount = 32;
        bi.bmiHeader.biCompression = BI_RGB;
        let mut buf = vec![0u8; (w * h * 4) as usize];
        let lines = GetDIBits(dc, bmp, 0, h as u32, buf.as_mut_ptr() as *mut c_void, &mut bi, DIB_RGB_COLORS);
        (lines != 0).then_some(buf)
    }

    unsafe fn hicon_to_png(icon: HICON) -> Option<Vec<u8>> {
        let mut ii: ICONINFO = zeroed();
        if GetIconInfo(icon, &mut ii) == 0 {
            return None;
        }
        let result = (|| {
            if ii.hbmColor.is_null() {
                return None;
            }
            let mut bm: BITMAP = zeroed();
            if GetObjectW(ii.hbmColor, size_of::<BITMAP>() as i32, &mut bm as *mut BITMAP as *mut c_void) == 0 {
                return None;
            }
            let (w, h) = (bm.bmWidth, bm.bmHeight);
            let dc = CreateCompatibleDC(std::ptr::null_mut());
            let color = bits(dc, ii.hbmColor, w, h);
            // Old icons without an alpha channel: transparency comes from the mask.
            let mask = color.as_ref().filter(|c| c.chunks(4).all(|p| p[3] == 0)).and_then(|_| bits(dc, ii.hbmMask, w, h));
            DeleteDC(dc);
            let mut rgba = color?;
            for (i, p) in rgba.chunks_mut(4).enumerate() {
                p.swap(0, 2); // BGRA → RGBA
                if let Some(m) = &mask {
                    p[3] = if m[i * 4] == 0 { 255 } else { 0 };
                }
            }
            let mut out = Vec::new();
            {
                let mut enc = png::Encoder::new(&mut out, w as u32, h as u32);
                enc.set_color(png::ColorType::Rgba);
                enc.set_depth(png::BitDepth::Eight);
                enc.write_header().ok()?.write_image_data(&rgba).ok()?;
            }
            Some(out)
        })();
        if !ii.hbmColor.is_null() {
            DeleteObject(ii.hbmColor);
        }
        if !ii.hbmMask.is_null() {
            DeleteObject(ii.hbmMask);
        }
        result
    }
}

mod thumb {
    use std::hash::{Hash, Hasher};
    use std::path::{Path, PathBuf};
    use std::sync::OnceLock;
    use std::time::UNIX_EPOCH;

    pub fn pool() -> &'static rayon::ThreadPool {
        static P: OnceLock<rayon::ThreadPool> = OnceLock::new();
        P.get_or_init(|| rayon::ThreadPoolBuilder::new().num_threads(4).thread_name(|i| format!("thumb-{i}")).build().unwrap())
    }

    fn cache_file(path: &str, px: u32) -> Option<PathBuf> {
        let meta = std::fs::metadata(path).ok()?;
        let mut h = std::collections::hash_map::DefaultHasher::new();
        (path, px, meta.len(), meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_secs()).hash(&mut h);
        Some(dirs::cache_dir()?.join("folio-thumbs").join(format!("{:016x}.png", h.finish())))
    }

    pub fn get(path: &str, px: u32) -> Option<Vec<u8>> {
        let cached = cache_file(path, px);
        if let Some(bytes) = cached.as_ref().and_then(|c| std::fs::read(c).ok()) {
            return Some(bytes);
        }
        // Making a thumbnail reads the file, which would download one that is only online.
        // (Windows can still give a picture it already has.)
        let online = crate::cloud::is_online_only(Path::new(path));
        if online && !cfg!(windows) {
            return None;
        }
        let png = make(Path::new(path), px, online)?;
        if let Some(c) = cached {
            let _ = std::fs::create_dir_all(c.parent().unwrap());
            let _ = std::fs::write(c, &png);
        }
        Some(png)
    }

    /// Quick Look makes the same thumbnails Finder shows (photos, RAW, HEIC, video, PDF, Office…).
    #[cfg(target_os = "macos")]
    fn make(path: &Path, px: u32, _cached_only: bool) -> Option<Vec<u8>> {
        static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!("folio-ql-{}-{}", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
        std::fs::create_dir_all(&dir).ok()?;
        let ok = std::process::Command::new("qlmanage")
            .args(["-t", "-s", &px.to_string(), "-o"])
            .arg(&dir)
            .arg(path)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        let out = ok.then(|| std::fs::read_dir(&dir).ok()?.flatten().next().and_then(|e| std::fs::read(e.path()).ok())).flatten();
        let _ = std::fs::remove_dir_all(&dir);
        out
    }

    /// The shell's thumbnail cache (the same pictures Explorer shows).
    #[cfg(windows)]
    fn make(path: &Path, px: u32, cached_only: bool) -> Option<Vec<u8>> {
        use windows::core::HSTRING;
        use windows::Win32::Foundation::SIZE;
        use windows::Win32::System::Com::{CoInitializeEx, IBindCtx, COINIT_APARTMENTTHREADED};
        use windows::Win32::UI::Shell::{IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_BIGGERSIZEOK, SIIGBF_INCACHEONLY, SIIGBF_THUMBNAILONLY};
        use windows_sys::Win32::Graphics::Gdi::{CreateCompatibleDC, DeleteDC, DeleteObject, GetObjectW, BITMAP};
        unsafe {
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let factory: IShellItemImageFactory = SHCreateItemFromParsingName(&HSTRING::from(path.as_os_str()), None::<&IBindCtx>).ok()?;
            let mut flags = SIIGBF_THUMBNAILONLY | SIIGBF_BIGGERSIZEOK;
            if cached_only {
                flags |= SIIGBF_INCACHEONLY;
            }
            let hbmp = factory.GetImage(SIZE { cx: px as i32, cy: px as i32 }, flags).ok()?;
            let raw = hbmp.0;
            let mut bm: BITMAP = std::mem::zeroed();
            let got = GetObjectW(raw, std::mem::size_of::<BITMAP>() as i32, &mut bm as *mut BITMAP as *mut core::ffi::c_void);
            let result = (|| {
                if got == 0 {
                    return None;
                }
                let (w, h) = (bm.bmWidth, bm.bmHeight.abs());
                let dc = CreateCompatibleDC(std::ptr::null_mut());
                let px = super::imp::bits(dc, raw, w, h);
                DeleteDC(dc);
                let mut rgba = px?;
                let opaque = rgba.chunks(4).all(|p| p[3] == 0);
                for p in rgba.chunks_mut(4) {
                    p.swap(0, 2);
                    if opaque {
                        p[3] = 255;
                    }
                }
                let mut out = Vec::new();
                {
                    let mut enc = png::Encoder::new(&mut out, w as u32, h as u32);
                    enc.set_color(png::ColorType::Rgba);
                    enc.set_depth(png::BitDepth::Eight);
                    enc.write_header().ok()?.write_image_data(&rgba).ok()?;
                }
                Some(out)
            })();
            DeleteObject(raw);
            result
        }
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    fn make(_path: &Path, _px: u32, _cached_only: bool) -> Option<Vec<u8>> {
        None
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod imp {
    use super::Target;
    pub fn icon_png(_target: &Target, _px: u32) -> Option<Vec<u8>> {
        None
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    #[test]
    fn renders_type_and_app_icons() {
        for (name, t) in [
            ("pdf", super::Target::Ext("pdf".into())),
            ("txt", super::Target::Ext("txt".into())),
            ("none", super::Target::Ext("".into())),
            ("dir", super::Target::Dir),
            ("app", super::Target::File("/System/Applications/Calculator.app".into())),
        ] {
            let png = super::imp::icon_png(&t, 64).expect(name);
            assert_eq!(&png[1..4], b"PNG");
            if let Ok(dir) = std::env::var("ICON_OUT") {
                std::fs::write(format!("{dir}/{name}.png"), png).unwrap();
            }
        }
    }
    #[test]
    fn parses_paths() {
        let (px, t) = super::parse("/32/f/%2FUsers%2Fa%20b%2Fx.app").unwrap();
        assert_eq!(px, 32);
        assert!(matches!(t, super::Target::File(p) if p == "/Users/a b/x.app"));
    }
}
