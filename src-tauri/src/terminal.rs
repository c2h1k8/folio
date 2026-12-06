//! A terminal inside Folio: the user's shell in a pty, opened in the folder on screen.
//! Output goes to the window as `term-data` events; xterm.js draws it.

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};

struct Term {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
}

#[derive(Default, Clone)]
pub struct Terminals(Arc<Mutex<HashMap<String, Term>>>);

#[derive(Serialize, Clone)]
struct Data<'a> {
    id: &'a str,
    data: String,
}

/// Bytes that end in the middle of a UTF-8 character wait for the next read.
fn split_utf8(buf: &mut Vec<u8>) -> String {
    let cut = match std::str::from_utf8(buf) {
        Ok(_) => buf.len(),
        Err(e) if e.error_len().is_none() => e.valid_up_to(),
        Err(_) => buf.len(),
    };
    let rest = buf.split_off(cut);
    let s = String::from_utf8_lossy(buf).into_owned();
    *buf = rest;
    s
}

#[tauri::command]
pub fn term_open(app: AppHandle, state: State<Terminals>, id: String, cwd: String, cols: u16, rows: u16) -> Result<(), String> {
    let pair = native_pty_system().openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }).map_err(|e| e.to_string())?;
    let mut cmd = CommandBuilder::new_default_prog();
    if std::path::Path::new(&cwd).is_dir() {
        cmd.cwd(&cwd);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    if cfg!(target_os = "macos") && std::env::var_os("LANG").is_none() {
        cmd.env("LANG", "ja_JP.UTF-8");
    }
    let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    state.0.lock().unwrap().insert(id.clone(), Term { master: pair.master, writer, child });
    let terms = state.inner().clone();
    std::thread::spawn(move || {
        let mut chunk = [0u8; 16 * 1024];
        let mut pending = Vec::new();
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&chunk[..n]);
                    let data = split_utf8(&mut pending);
                    if !data.is_empty() {
                        let _ = app.emit("term-data", Data { id: &id, data });
                    }
                }
            }
        }
        terms.0.lock().unwrap().remove(&id);
        let _ = app.emit("term-exit", &id);
    });
    Ok(())
}

#[tauri::command]
pub fn term_write(state: State<Terminals>, id: String, data: String) -> Result<(), String> {
    let mut map = state.0.lock().unwrap();
    let t = map.get_mut(&id).ok_or("ターミナルが終了しています")?;
    t.writer.write_all(data.as_bytes()).and_then(|_| t.writer.flush()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn term_resize(state: State<Terminals>, id: String, cols: u16, rows: u16) {
    if let Some(t) = state.0.lock().unwrap().get(&id) {
        let _ = t.master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
    }
}

#[tauri::command]
pub fn term_close(state: State<Terminals>, id: String) {
    if let Some(mut t) = state.0.lock().unwrap().remove(&id) {
        let _ = t.child.kill();
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn keeps_split_characters() {
        let bytes = "あい".as_bytes();
        let mut buf = bytes[..4].to_vec();
        assert_eq!(super::split_utf8(&mut buf), "あ");
        buf.extend_from_slice(&bytes[4..]);
        assert_eq!(super::split_utf8(&mut buf), "い");
        assert!(buf.is_empty());
    }
}
