//! zip files: look inside like a folder, copy things out, extract, and compress.
//! A path inside an archive is the archive's path followed by the inner path:
//! `/Users/a/photos.zip/2024/img.jpg`.
//! Names written by Windows' built-in zip are often Shift_JIS without a UTF-8 flag; they are
//! decoded so Japanese names come out right.

use serde::Serialize;
use std::fs::{self, File};
use std::io::{self, BufReader, BufWriter};
use std::path::{Component, Path, PathBuf};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const SEP: char = if cfg!(windows) { '\\' } else { '/' };

/// Splits "…/a.zip/inner/x" into the archive and the inner path ("inner/x", '/'-separated).
pub fn split(path: &str) -> Option<(PathBuf, String)> {
    let p = Path::new(path);
    for anc in p.ancestors() {
        let is_zip = anc.extension().is_some_and(|e| e.eq_ignore_ascii_case("zip"));
        if is_zip && anc.is_file() {
            let inner = p.strip_prefix(anc).ok()?.to_string_lossy().replace('\\', "/");
            return Some((anc.to_path_buf(), inner.trim_matches('/').to_string()));
        }
    }
    None
}

fn decode_name(raw: &[u8]) -> String {
    let s = match std::str::from_utf8(raw) {
        Ok(s) => s.to_string(),
        Err(_) => encoding_rs::SHIFT_JIS.decode(raw).0.into_owned(),
    };
    s.replace('\\', "/")
}

/// Safe relative path for extraction (no "..", no absolute paths).
fn safe_rel(name: &str) -> Option<PathBuf> {
    let p = Path::new(name);
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::Normal(n) => out.push(n),
            Component::CurDir => {}
            _ => return None,
        }
    }
    (!out.as_os_str().is_empty()).then_some(out)
}

fn open(zip: &Path) -> Result<ZipArchive<BufReader<File>>, String> {
    let f = File::open(zip).map_err(|e| format!("{}: {e}", zip.display()))?;
    ZipArchive::new(BufReader::new(f)).map_err(|e| format!("{}: {e}", zip.display()))
}

struct Item {
    name: String,
    index: usize,
    is_dir: bool,
    size: u64,
    modified: u64,
}

fn items(ar: &mut ZipArchive<BufReader<File>>) -> Vec<Item> {
    (0..ar.len())
        .filter_map(|i| {
            let f = ar.by_index_raw(i).ok()?;
            let name = decode_name(f.name_raw());
            let modified = f
                .last_modified()
                .and_then(|d| {
                    let days = days_from_civil(d.year() as i64, d.month() as i64, d.day() as i64);
                    let secs = days * 86_400 + d.hour() as i64 * 3600 + d.minute() as i64 * 60 + d.second() as i64;
                    u64::try_from(secs).ok()
                })
                .unwrap_or(0)
                * 1000;
            Some(Item { is_dir: f.is_dir() || name.ends_with('/'), name: name.trim_end_matches('/').to_string(), index: i, size: f.size(), modified })
        })
        .collect()
}

/// Days since 1970-01-01 for a civil date (zip times have no time zone: shown as stored).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ZipEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u64,
}

/// The direct children of `inner` inside the archive (folders implied by deeper names too).
pub fn list(zip: &Path, inner: &str) -> Result<Vec<ZipEntry>, String> {
    let mut ar = open(zip)?;
    let prefix = if inner.is_empty() { String::new() } else { format!("{inner}/") };
    let base = zip.to_string_lossy().into_owned();
    let mut seen = std::collections::HashMap::<String, ZipEntry>::new();
    for it in items(&mut ar) {
        let Some(rest) = it.name.strip_prefix(&prefix) else { continue };
        if rest.is_empty() {
            continue;
        }
        let (child, deeper) = match rest.split_once('/') {
            Some((c, _)) => (c, true),
            None => (rest, false),
        };
        let is_dir = deeper || it.is_dir;
        let rel = format!("{prefix}{child}");
        let path = format!("{base}{SEP}{}", rel.replace('/', &SEP.to_string()));
        let e = seen.entry(child.to_string()).or_insert(ZipEntry { name: child.to_string(), path, is_dir, size: 0, modified: 0 });
        e.is_dir |= is_dir;
        if !deeper {
            e.size = it.size;
            e.modified = it.modified;
        }
    }
    Ok(seen.into_values().collect())
}

/// Writes every item at or below `inner` into `dest_dir`, keeping the last name component.
fn extract_into(ar: &mut ZipArchive<BufReader<File>>, all: &[Item], inner: &str, dest_dir: &Path) -> Result<PathBuf, String> {
    let leaf = inner.rsplit('/').next().unwrap_or(inner);
    let top = crate::jobs::unique_target(dest_dir, std::ffi::OsStr::new(leaf));
    let prefix = format!("{inner}/");
    for it in all.iter().filter(|it| it.name == inner || it.name.starts_with(&prefix)) {
        let rel = it.name.strip_prefix(inner).unwrap_or("").trim_start_matches('/');
        let target = if rel.is_empty() { top.clone() } else { top.join(safe_rel(rel).ok_or_else(|| format!("危険な名前を含むため展開しません: {}", it.name))?) };
        if it.is_dir {
            fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut f = ar.by_index(it.index).map_err(|e| e.to_string())?;
        let mut out = BufWriter::new(File::create(&target).map_err(|e| format!("{}: {e}", target.display()))?);
        io::copy(&mut f, &mut out).map_err(|e| e.to_string())?;
    }
    Ok(top)
}

/// Copies items out of an archive (paths inside a zip) into a folder.
#[tauri::command]
pub async fn zip_extract(sources: Vec<String>, dest: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        for src in sources {
            let (zip, inner) = split(&src).ok_or_else(|| format!("zip の中ではありません: {src}"))?;
            let mut ar = open(&zip)?;
            let all = items(&mut ar);
            out.push(extract_into(&mut ar, &all, &inner, Path::new(&dest))?.to_string_lossy().into_owned());
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Extracts a whole archive next to it: into its single top folder if it has one, otherwise
/// into a folder named after the archive.
#[tauri::command]
pub async fn zip_extract_here(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let zip = PathBuf::from(&path);
        let parent = zip.parent().ok_or("親フォルダがありません")?.to_path_buf();
        let mut ar = open(&zip)?;
        let all = items(&mut ar);
        let tops: std::collections::HashSet<&str> = all.iter().map(|it| it.name.split('/').next().unwrap_or("")).collect();
        let single_dir = tops.len() == 1 && all.iter().any(|it| it.name.contains('/') || it.is_dir);
        let top = if single_dir {
            let name = *tops.iter().next().unwrap();
            extract_into(&mut ar, &all, name, &parent)?
        } else {
            let stem = zip.file_stem().map(|s| s.to_os_string()).unwrap_or_default();
            let dir = crate::jobs::unique_target(&parent, &stem);
            fs::create_dir(&dir).map_err(|e| e.to_string())?;
            for t in tops {
                extract_into(&mut ar, &all, t, &dir)?;
            }
            dir
        };
        Ok(top.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Opens a file that is inside an archive: extracted to a temp folder, then opened.
#[tauri::command]
pub async fn zip_open(path: String) -> Result<(), String> {
    let file = tauri::async_runtime::spawn_blocking(move || {
        let (zip, inner) = split(&path).ok_or("zip の中ではありません")?;
        let dir = std::env::temp_dir().join("folio-zip").join(format!("{:x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)));
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let mut ar = open(&zip)?;
        let all = items(&mut ar);
        extract_into(&mut ar, &all, &inner, &dir)
    })
    .await
    .map_err(|e| e.to_string())??;
    tauri_plugin_opener::open_path(&file, None::<&str>).map_err(|e| e.to_string())
}

/// Compresses items into `dest` (a .zip path; a free name is chosen if it exists).
#[tauri::command]
pub async fn zip_create(paths: Vec<String>, dest: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dest = PathBuf::from(&dest);
        let dest = crate::jobs::unique_target(dest.parent().ok_or("保存先がありません")?, dest.file_name().ok_or("名前がありません")?);
        let file = File::create(&dest).map_err(|e| format!("{}: {e}", dest.display()))?;
        let mut zw = ZipWriter::new(BufWriter::new(file));
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated).large_file(true);
        let result = (|| -> Result<(), String> {
            for p in &paths {
                let root = PathBuf::from(p);
                let base = root.parent().unwrap_or(Path::new(""));
                for e in jwalk::WalkDir::new(&root).skip_hidden(false).follow_links(false).sort(true).into_iter().flatten() {
                    let path = e.path();
                    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                    if name == ".DS_Store" || name.starts_with("._") {
                        continue;
                    }
                    let rel = path.strip_prefix(base).map_err(|e| e.to_string())?.to_string_lossy().replace('\\', "/");
                    if e.file_type.is_dir() {
                        zw.add_directory(format!("{rel}/"), opts).map_err(|e| e.to_string())?;
                    } else if e.file_type.is_file() {
                        zw.start_file(rel, opts).map_err(|e| e.to_string())?;
                        let mut f = File::open(&path).map_err(|e| format!("{}: {e}", path.display()))?;
                        io::copy(&mut f, &mut zw).map_err(|e| e.to_string())?;
                    }
                }
            }
            zw.finish().map_err(|e| e.to_string())?;
            Ok(())
        })();
        if let Err(e) = result {
            let _ = fs::remove_file(&dest);
            return Err(e);
        }
        Ok(dest.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compress_list_extract_round_trip() {
        let d = std::env::temp_dir().join(format!("folio-zip-test-{}", std::process::id()));
        let src = d.join("資料");
        fs::create_dir_all(src.join("sub")).unwrap();
        fs::write(src.join("a.txt"), "hello").unwrap();
        fs::write(src.join("sub/会議.txt"), "議事録").unwrap();
        let zip = tauri::async_runtime::block_on(zip_create(vec![src.to_string_lossy().into()], d.join("out.zip").to_string_lossy().into())).unwrap();
        let top = list(Path::new(&zip), "").unwrap();
        assert_eq!(top.len(), 1);
        assert!(top[0].is_dir && top[0].name == "資料");
        let inner = list(Path::new(&zip), "資料").unwrap();
        let mut names: Vec<_> = inner.iter().map(|e| (e.name.clone(), e.is_dir)).collect();
        names.sort();
        assert_eq!(names, [("a.txt".to_string(), false), ("sub".to_string(), true)]);
        // Browsing path → split back into archive + inner.
        let (z, i) = split(&format!("{zip}{SEP}資料{SEP}sub")).unwrap();
        assert_eq!((z.to_string_lossy().into_owned(), i.as_str()), (zip.clone(), "資料/sub"));
        let out = d.join("x");
        fs::create_dir_all(&out).unwrap();
        let got = tauri::async_runtime::block_on(zip_extract(vec![format!("{zip}{SEP}資料{SEP}sub")], out.to_string_lossy().into())).unwrap();
        assert_eq!(fs::read_to_string(Path::new(&got[0]).join("会議.txt")).unwrap(), "議事録");
        let here = tauri::async_runtime::block_on(zip_extract_here(zip.clone())).unwrap();
        assert!(Path::new(&here).join("a.txt").exists());
        assert!(safe_rel("../evil").is_none() && safe_rel("/abs").is_none());
        fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn shift_jis_names() {
        let (raw, _, _) = encoding_rs::SHIFT_JIS.encode("報告書.docx");
        assert_eq!(decode_name(&raw), "報告書.docx");
    }
}
