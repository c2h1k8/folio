//! Shelves: named lists of files and folders gathered from anywhere, without moving them
//! (`folio://shelf?name=…`). Kept in shelf.json; items moved or renamed in Folio are followed.

use crate::tagstore::key;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Shelf {
    pub name: String,
    pub paths: Vec<String>,
}

static SHELVES: Mutex<Option<Vec<Shelf>>> = Mutex::new(None);
static APP: OnceLock<AppHandle> = OnceLock::new();

pub fn init(app: &AppHandle) {
    let _ = APP.set(app.clone());
}

/// An error means the list couldn't be read: nothing is saved over it then.
fn load() -> Result<Vec<Shelf>, String> {
    let dir = crate::persist::dir().ok_or("設定フォルダが見つかりません")?;
    match std::fs::read_to_string(dir.join("shelf.json")) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| format!("置き場の記録が壊れています（shelf.json）: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("置き場の記録を読めません: {e}")),
    }
}

/// Runs `f` on the shelves; when it says it changed them, they are saved and the windows told.
fn with<T>(f: impl FnOnce(&mut Vec<Shelf>) -> (T, bool)) -> Result<T, String> {
    let mut guard = SHELVES.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = match guard.as_ref() {
        Some(l) => l.clone(),
        None => load()?,
    };
    let (out, changed) = f(&mut list);
    if changed {
        crate::persist::write_json_file("shelf", &serde_json::to_string(&list).map_err(|e| e.to_string())?)?;
    }
    *guard = Some(list);
    drop(guard);
    if changed {
        if let Some(app) = APP.get() {
            let _ = app.emit("shelf-changed", ());
        }
    }
    Ok(out)
}

/// Puts items on a shelf (made when there is none of that name); returns those not on it before.
fn add(list: &mut Vec<Shelf>, name: &str, paths: Vec<String>) -> Vec<String> {
    let at = list.iter().position(|s| s.name == name).unwrap_or_else(|| {
        list.push(Shelf { name: name.into(), paths: Vec::new() });
        list.len() - 1
    });
    let mut have: HashSet<String> = list[at].paths.iter().map(|p| key(p)).collect();
    let new: Vec<String> = paths.into_iter().filter(|p| have.insert(key(p))).collect();
    list[at].paths.extend(new.iter().cloned());
    new
}

/// Where a path is after moves (of itself or of a folder it is in); None: where it was.
fn follow(path: &str, from: &HashMap<String, &str>) -> Option<String> {
    if let Some(to) = from.get(&key(path)) {
        return Some(to.to_string());
    }
    path.char_indices()
        .rev()
        .filter(|(i, c)| *i > 0 && matches!(c, '\\' | '/'))
        .find_map(|(i, _)| from.get(&key(&path[..i])).map(|to| format!("{}{}", to.trim_end_matches(['\\', '/']), &path[i..])))
}

/// Items were moved or renamed: their tags and their places on shelves go along.
pub fn moved(pairs: &[(String, String)]) {
    crate::tags::moved(pairs);
    crate::events::record(crate::events::Kind::Move, pairs);
    if pairs.is_empty() {
        return;
    }
    let from: HashMap<String, &str> = pairs.iter().map(|(f, t)| (key(f), t.as_str())).collect();
    let r = with(|list| {
        let mut changed = false;
        for p in list.iter_mut().flat_map(|s| s.paths.iter_mut()) {
            if let Some(to) = follow(p, &from) {
                *p = to;
                changed = true;
            }
        }
        ((), changed)
    });
    if let Err(e) = r {
        eprintln!("shelves: {e}");
    }
}

/// What is on a shelf and still there, and how many items can't be found (deleted, or on a
/// drive that isn't connected: those stay on the shelf).
pub fn items(name: &str) -> Result<(Vec<String>, usize), String> {
    let all = with(|l| (l.iter().find(|s| s.name == name).map(|s| s.paths.clone()).unwrap_or_default(), false))?;
    let n = all.len();
    let here: Vec<String> = all.into_iter().filter(|p| Path::new(p).exists()).collect();
    let gone = n - here.len();
    Ok((here, gone))
}

#[tauri::command]
pub fn shelf_list() -> Result<Vec<Shelf>, String> {
    with(|l| (l.clone(), false))
}

#[tauri::command]
pub fn shelf_add(name: String, paths: Vec<String>) -> Result<Vec<String>, String> {
    with(|l| (add(l, &name, paths), true))
}

/// Takes items off a shelf (the files stay where they are); returns those that were on it.
#[tauri::command]
pub fn shelf_remove(name: String, paths: Vec<String>) -> Result<Vec<String>, String> {
    let off: HashSet<String> = paths.iter().map(|p| key(p)).collect();
    with(|l| {
        let Some(s) = l.iter_mut().find(|s| s.name == name) else { return (Vec::new(), false) };
        let (gone, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut s.paths).into_iter().partition(|p| off.contains(&key(p)));
        s.paths = kept;
        let changed = !gone.is_empty();
        (gone, changed)
    })
}

#[tauri::command]
pub fn shelf_rename(name: String, to: String) -> Result<(), String> {
    with(|l| {
        if name != to && l.iter().any(|s| s.name == to) {
            return (Err("同じ名前の置き場があります".to_string()), false);
        }
        match l.iter_mut().find(|s| s.name == name) {
            Some(s) => s.name = to,
            None => l.push(Shelf { name: to, paths: Vec::new() }),
        }
        (Ok(()), true)
    })?
}

#[tauri::command]
pub fn shelf_delete(name: String) -> Result<(), String> {
    with(|l| {
        l.retain(|s| s.name != name);
        ((), true)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds_once_and_follows_moves() {
        let mut l = Vec::new();
        assert_eq!(add(&mut l, "仕事", vec!["/a/x.txt".into(), "/a/X.txt".into(), "/b/資料".into()]).len(), 2);
        assert!(add(&mut l, "仕事", vec!["/b/資料/".into()]).is_empty());
        assert_eq!(l.len(), 1);
        let pairs = [("/a".to_string(), "/z/new".to_string()), (r"C:\W\b.txt".to_string(), r"D:\c.txt".to_string())];
        let from: HashMap<String, &str> = pairs.iter().map(|(f, t)| (key(f), t.as_str())).collect();
        assert_eq!(follow("/a/x.txt", &from).as_deref(), Some("/z/new/x.txt"));
        assert_eq!(follow("/A", &from).as_deref(), Some("/z/new"));
        assert_eq!(follow(r"c:\w\B.txt", &from).as_deref(), Some(r"D:\c.txt"));
        assert_eq!(follow("/ab/x.txt", &from), None);
    }
}
