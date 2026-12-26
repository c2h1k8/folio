//! Photos: the date a picture was taken (EXIF), and moving files into dated folders.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

/// "YYYY-MM-DD HH:MM:SS" when the photo was taken, from EXIF (JPEG, HEIC, TIFF, PNG, WebP).
fn taken(path: &Path) -> Option<String> {
    let f = fs::File::open(path).ok()?;
    crate::cloud::allow(path);
    taken_in(&exif::Reader::new().read_from_container(&mut std::io::BufReader::new(f)).ok()?)
}

pub fn taken_in(exif: &exif::Exif) -> Option<String> {
    let field = [exif::Tag::DateTimeOriginal, exif::Tag::DateTimeDigitized, exif::Tag::DateTime]
        .iter()
        .find_map(|t| exif.get_field(*t, exif::In::PRIMARY))?;
    let exif::Value::Ascii(ref v) = field.value else { return None };
    let dt = exif::DateTime::from_ascii(v.first()?).ok()?;
    if dt.year == 0 {
        return None;
    }
    Some(format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}", dt.year, dt.month, dt.day, dt.hour, dt.minute, dt.second))
}

/// Shooting dates for each path (null when the file has none).
#[tauri::command]
pub async fn photo_dates(paths: Vec<String>) -> Vec<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        use rayon::prelude::*;
        paths.par_iter().map(|p| taken(Path::new(p))).collect()
    })
    .await
    .unwrap_or_default()
}

#[derive(Deserialize, Serialize, Clone)]
pub struct Move {
    from: String,
    to: String,
}

/// Moves each file to its full target path, creating folders as needed. Nothing is replaced.
/// When a name is taken: with `number` the file gets a free numbered name ("a 2.jpg"); without,
/// nothing moves at all. Returns what moved, with the names used (for undo).
#[tauri::command]
pub fn move_to_paths(items: Vec<Move>, number: Option<bool>) -> Result<Vec<Move>, String> {
    let number = number.unwrap_or(false);
    if !number {
        let mut seen = std::collections::HashSet::new();
        for m in &items {
            let to = PathBuf::from(&m.to);
            if to.exists() || !seen.insert(to.to_string_lossy().to_lowercase()) {
                return Err(format!("同じ名前の項目がすでにあります: {}", m.to));
            }
        }
    }
    let mut done = Vec::new();
    for mut m in items {
        let mut to = PathBuf::from(&m.to);
        if let Some(dir) = to.parent() {
            fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
            if number && to.exists() {
                to = crate::jobs::unique_target(dir, to.file_name().unwrap_or_default());
                m.to = to.to_string_lossy().into_owned();
            }
        }
        if let Err(e) = fs::rename(&m.from, &to) {
            // Another disk: copy, then remove the original.
            if fs::copy(&m.from, &to).and_then(|_| fs::remove_file(&m.from)).is_err() {
                crate::shelf::moved(&pairs(&done));
                return Err(format!("{}: {e}", m.from));
            }
        }
        done.push(m);
    }
    crate::shelf::moved(&pairs(&done));
    Ok(done)
}

fn pairs(done: &[Move]) -> Vec<(String, String)> {
    done.iter().map(|m| (m.from.clone(), m.to.clone())).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn moves_into_new_folders_and_refuses_clashes() {
        let base = std::env::temp_dir().join(format!("folio-photos-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        fs::write(base.join("a.jpg"), "a").unwrap();
        fs::write(base.join("b.jpg"), "b").unwrap();
        let s = |p: PathBuf| p.to_string_lossy().into_owned();
        let clash = move_to_paths(
            vec![
            Move { from: s(base.join("a.jpg")), to: s(base.join("2026/01/x.jpg")) },
            Move { from: s(base.join("b.jpg")), to: s(base.join("2026/01/x.jpg")) },
            ],
            None,
        );
        assert!(clash.is_err());
        assert!(base.join("a.jpg").exists(), "nothing moves when names clash");
        let done = move_to_paths(vec![Move { from: s(base.join("a.jpg")), to: s(base.join("2026/01/a.jpg")) }], None).unwrap();
        assert_eq!(done.len(), 1);
        assert!(base.join("2026/01/a.jpg").exists());
        // With numbering, a taken name gets a free one instead.
        let numbered = move_to_paths(vec![Move { from: s(base.join("b.jpg")), to: s(base.join("2026/01/a.jpg")) }], Some(true)).unwrap();
        assert_ne!(numbered[0].to, s(base.join("2026/01/a.jpg")));
        assert_eq!(fs::read_to_string(&numbered[0].to).unwrap(), "b");
        assert_eq!(taken(&base.join("2026/01/a.jpg")), None);
        fs::remove_dir_all(&base).unwrap();
    }
}
