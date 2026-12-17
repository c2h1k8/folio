//! Dragging files out of Folio into other apps (Finder / Explorer, mail, chat, editors…).
//! Folio's own drag & drop uses mouse events; when a file drag reaches the window's edge the
//! UI calls `drag_out`, which hands it to the OS as a real file drag.
//! Copy or move is left to where the files land, exactly as for a drag from Finder / Explorer:
//! moved on the same drive, copied to another, Option / Ctrl to copy, ⌘ / Shift to move.
//! macOS part adapted from the `drag` crate by CrabNebula (MIT / Apache-2.0).

use std::path::PathBuf;

#[cfg(target_os = "macos")]
mod imp {
    use objc2::rc::Retained;
    use objc2::runtime::{NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{define_class, msg_send, AnyThread, DefinedClass, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{NSApp, NSDragOperation, NSDraggingContext, NSDraggingItem, NSDraggingSession, NSDraggingSource, NSEvent, NSEventModifierFlags, NSEventType, NSImage, NSWindow, NSWorkspace};
    use objc2_foundation::{NSMutableArray, NSPoint, NSRect, NSSize, NSString, NSURL};
    use std::path::PathBuf;

    struct Ivars {
        mode: NSDragOperation,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "FolioDragSource"]
        #[ivars = Ivars]
        struct Source;

        unsafe impl NSObjectProtocol for Source {}

        unsafe impl NSDraggingSource for Source {
            #[unsafe(method(draggingSession:sourceOperationMaskForDraggingContext:))]
            unsafe fn mask(&self, _session: &NSDraggingSession, _context: NSDraggingContext) -> NSDragOperation {
                self.ivars().mode
            }
        }
    );

    impl Source {
        fn new(mode: NSDragOperation, mtm: MainThreadMarker) -> Retained<Self> {
            let this = Self::alloc(mtm).set_ivars(Ivars { mode });
            unsafe { msg_send![super(this), init] }
        }
    }

    /// Must run on the main thread.
    pub fn start(ns_window: *mut std::ffi::c_void, files: Vec<PathBuf>) -> Result<(), String> {
        let mtm = MainThreadMarker::new().ok_or("not on the main thread")?;
        let window = unsafe { &*(ns_window as *const NSWindow) };
        let view = window.contentView().ok_or("no view")?;
        let at: NSPoint = window.mouseLocationOutsideOfEventStream();
        let ws = NSWorkspace::sharedWorkspace();
        let items = NSMutableArray::new();
        for (i, f) in files.iter().enumerate() {
            let path = NSString::from_str(&f.to_string_lossy());
            let url = NSURL::fileURLWithPath(&path);
            let img: Retained<NSImage> = ws.iconForFile(&path);
            let size = NSSize::new(48.0, 48.0);
            img.setSize(size);
            let off = (i.min(4) * 6) as f64;
            let rect = NSRect::new(NSPoint::new(at.x - 24.0 + off, at.y - 24.0 - off), size);
            let item = NSDraggingItem::initWithPasteboardWriter(NSDraggingItem::alloc(), &ProtocolObject::from_retained(url));
            unsafe { item.setDraggingFrame_contents(rect, Some(&*img)) };
            items.addObject(&*item);
        }
        let ts = NSApp(mtm).currentEvent().map(|e| e.timestamp()).unwrap_or(0.0);
        let ev = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
            NSEventType::LeftMouseDragged,
            at,
            NSEventModifierFlags::empty(),
            ts,
            window.windowNumber(),
            None,
            0,
            1,
            1.0,
        )
        .ok_or("no event")?;
        let mode = NSDragOperation::Copy | NSDragOperation::Move | NSDragOperation::Generic;
        let source = Source::new(mode, mtm);
        let _ = view.beginDraggingSessionWithItems_event_source(&items, &ev, &ProtocolObject::<dyn NSDraggingSource>::from_retained(source));
        Ok(())
    }
}

#[cfg(windows)]
mod imp {
    use std::path::PathBuf;
    use windows::core::{implement, BOOL, HRESULT, HSTRING, PCWSTR};
    use windows::Win32::Foundation::{DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, S_OK};
    use windows::Win32::System::Com::{CoTaskMemFree, IDataObject};
    use windows::Win32::System::Ole::{DoDragDrop, IDropSource, IDropSource_Impl, DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_LINK, DROPEFFECT_MOVE};
    use windows::Win32::System::SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS};
    use windows::Win32::UI::Shell::Common::ITEMIDLIST;
    use windows::Win32::UI::Shell::{BHID_DataObject, SHCreateShellItemArrayFromIDLists, SHParseDisplayName};

    #[implement(IDropSource)]
    struct Source;

    impl IDropSource_Impl for Source_Impl {
        fn QueryContinueDrag(&self, escape: BOOL, keys: MODIFIERKEYS_FLAGS) -> HRESULT {
            if escape.as_bool() {
                DRAGDROP_S_CANCEL
            } else if keys.0 & MK_LBUTTON.0 == 0 {
                DRAGDROP_S_DROP
            } else {
                S_OK
            }
        }
        fn GiveFeedback(&self, _effect: DROPEFFECT) -> HRESULT {
            DRAGDROP_S_USEDEFAULTCURSORS
        }
    }

    /// Must run on the window's (OLE-initialised) thread.
    pub fn start(files: Vec<PathBuf>) -> Result<(), String> {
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
                let list: Vec<*const ITEMIDLIST> = pidls.iter().map(|p| *p as *const _).collect();
                let arr = SHCreateShellItemArrayFromIDLists(&list)?;
                let data: IDataObject = arr.BindToHandler(None, &BHID_DataObject)?;
                let source: IDropSource = Source.into();
                // Every effect is allowed, as in Explorer's own drags (some apps, Google Chat among
                // them, refuse a drag that offers only "copy"); the target picks one from the drive
                // and the keys held, as it would for a drag from Explorer.
                let allowed = DROPEFFECT_COPY | DROPEFFECT_MOVE | DROPEFFECT_LINK;
                let mut effect = DROPEFFECT(0);
                let _ = DoDragDrop(&data, &source, allowed, &mut effect);
                Ok(())
            })();
            for p in pidls {
                CoTaskMemFree(Some(p as *const _));
            }
            result.map_err(|e| e.to_string())
        }
    }
}

#[tauri::command]
pub fn drag_out(window: tauri::WebviewWindow, paths: Vec<String>) -> Result<(), String> {
    let files: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).filter(|p| p.is_absolute() && p.exists()).collect();
    if files.is_empty() {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        let w = window.ns_window().map_err(|e| e.to_string())? as usize;
        window.run_on_main_thread(move || {
            let _ = imp::start(w as *mut _, files);
        })
        .map_err(|e| e.to_string())
    }
    #[cfg(windows)]
    {
        window.run_on_main_thread(move || {
            let _ = imp::start(files);
        })
        .map_err(|e| e.to_string())
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = (window, files);
        Err("この OS では使えません".into())
    }
}
