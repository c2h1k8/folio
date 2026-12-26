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
use zip::unstable::write::FileOptionsExt;
use zip::{AesMode, CompressionMethod, ZipArchive, ZipWriter};

/// Errors the screen answers by asking for a password.
const NEEDS_PASSWORD: &str = "password-needed";
const WRONG_PASSWORD: &str = "password-wrong";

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
    locked: bool,
}

fn items(ar: &mut ZipArchive<BufReader<File>>) -> Vec<Item> {
    (0..ar.len())
        .filter_map(|i| {
            let f = ar.by_index_raw(i).ok()?;
            let name = decode_name(f.name_raw());
            let modified = f
                .last_modified()
                .and_then(|d| {
                    let local = crate::localtime::seconds(d.year() as i64, d.month() as i64, d.day() as i64, d.hour() as i64, d.minute() as i64, d.second() as i64);
                    u64::try_from(crate::localtime::from_local(local)).ok()
                })
                .unwrap_or(0)
                * 1000;
            Some(Item { locked: f.encrypted(), is_dir: f.is_dir() || name.ends_with('/'), name: name.trim_end_matches('/').to_string(), index: i, size: f.size(), modified })
        })
        .collect()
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
/// Nothing is left behind when it fails.
fn extract_into(ar: &mut ZipArchive<BufReader<File>>, all: &[Item], inner: &str, dest_dir: &Path, password: Option<&str>) -> Result<PathBuf, String> {
    let leaf = inner.rsplit('/').next().unwrap_or(inner);
    let top = crate::jobs::unique_target(dest_dir, std::ffi::OsStr::new(leaf));
    write_items(ar, all, inner, &top, password).inspect_err(|_| remove(&top))?;
    Ok(top)
}

/// Takes away what was only just made here.
fn remove(made: &Path) {
    let _ = if made.is_dir() { fs::remove_dir_all(made) } else { fs::remove_file(made) };
}

fn write_items(ar: &mut ZipArchive<BufReader<File>>, all: &[Item], inner: &str, top: &Path, password: Option<&str>) -> Result<(), String> {
    let prefix = format!("{inner}/");
    for it in all.iter().filter(|it| it.name == inner || it.name.starts_with(&prefix)) {
        let rel = it.name.strip_prefix(inner).unwrap_or("").trim_start_matches('/');
        let target = if rel.is_empty() { top.to_path_buf() } else { top.join(safe_rel(rel).ok_or_else(|| format!("危険な名前を含むため展開しません: {}", it.name))?) };
        if it.is_dir {
            fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        // A wrong password isn't always noticed at once: then what comes out makes no sense.
        let unreadable = |e: String| if it.locked { WRONG_PASSWORD.to_string() } else { e };
        let mut f = match (it.locked, password) {
            (true, None) => return Err(NEEDS_PASSWORD.into()),
            (true, Some(p)) => ar.by_index_decrypt(it.index, p.as_bytes()),
            _ => ar.by_index(it.index),
        }
        .map_err(|e| match e {
            zip::result::ZipError::InvalidPassword => WRONG_PASSWORD.to_string(),
            e => e.to_string(),
        })?;
        let mut out = File::create(&target).map_err(|e| format!("{}: {e}", target.display()))?;
        let mut buf = vec![0u8; 1 << 17];
        loop {
            let n = io::Read::read(&mut f, &mut buf).map_err(|e| unreadable(e.to_string()))?;
            if n == 0 {
                break;
            }
            io::Write::write_all(&mut out, &buf[..n]).map_err(|e| format!("{}: {e}", target.display()))?;
        }
        if it.modified > 0 {
            let _ = out.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(it.modified));
        }
    }
    Ok(())
}

/// Copies items out of an archive (paths inside a zip) into a folder.
#[tauri::command]
pub async fn zip_extract(sources: Vec<String>, dest: String, password: Option<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out: Vec<PathBuf> = Vec::new();
        let done = sources.iter().try_for_each(|src| {
            let (zip, inner) = split(src).ok_or_else(|| format!("zip の中ではありません: {src}"))?;
            let mut ar = open(&zip)?;
            let all = items(&mut ar);
            out.push(extract_into(&mut ar, &all, &inner, Path::new(&dest), password.as_deref())?);
            Ok(())
        });
        // (All or nothing: it may be tried again with a password.)
        done.inspect_err(|_: &String| out.iter().for_each(|p| remove(p)))?;
        Ok(out.iter().map(|p| p.to_string_lossy().into_owned()).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Extracts a whole archive next to it: into its single top folder if it has one, otherwise
/// into a folder named after the archive.
#[tauri::command]
pub async fn zip_extract_here(path: String, password: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(kind) = other_kind(&path) {
            return extract_other_here(Path::new(&path), kind, password.as_deref()).map(|p| p.to_string_lossy().into_owned());
        }
        let zip = PathBuf::from(&path);
        let parent = zip.parent().ok_or("親フォルダがありません")?.to_path_buf();
        let mut ar = open(&zip)?;
        let all = items(&mut ar);
        let tops: std::collections::HashSet<&str> = all.iter().map(|it| it.name.split('/').next().unwrap_or("")).collect();
        let single_dir = tops.len() == 1 && all.iter().any(|it| it.name.contains('/') || it.is_dir);
        let top = if single_dir {
            let name = *tops.iter().next().unwrap();
            extract_into(&mut ar, &all, name, &parent, password.as_deref())?
        } else {
            let stem = zip.file_stem().map(|s| s.to_os_string()).unwrap_or_default();
            let dir = crate::jobs::unique_target(&parent, &stem);
            fs::create_dir(&dir).map_err(|e| e.to_string())?;
            for t in tops {
                extract_into(&mut ar, &all, t, &dir, password.as_deref()).inspect_err(|_| remove(&dir))?;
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
pub async fn zip_open(path: String, password: Option<String>) -> Result<(), String> {
    let file = tauri::async_runtime::spawn_blocking(move || {
        let (zip, inner) = split(&path).ok_or("zip の中ではありません")?;
        let dir = std::env::temp_dir().join("folio-zip").join(format!("{:x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)));
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let mut ar = open(&zip)?;
        let all = items(&mut ar);
        extract_into(&mut ar, &all, &inner, &dir, password.as_deref())
    })
    .await
    .map_err(|e| e.to_string())??;
    tauri_plugin_opener::open_path(&file, None::<&str>).map_err(|e| e.to_string())
}

/// With the date of the file (zip files keep local times, from 1980 on).
fn dated<'k>(o: zip::write::FileOptions<'k, 'static, ()>, path: &Path) -> zip::write::FileOptions<'k, 'static, ()> {
    let made = fs::metadata(path).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).and_then(|d| {
        let (y, m, d, h, mi, s) = crate::localtime::civil(crate::localtime::to_local(d.as_secs() as i64));
        zip::DateTime::from_date_and_time(u16::try_from(y).ok()?, m as u8, d as u8, h as u8, mi as u8, s as u8).ok()
    });
    match made {
        Some(t) => o.last_modified_time(t),
        None => o,
    }
}

/// Compresses items into `dest` (a .zip path; a free name is chosen if it exists). With a password:
/// `strong` is AES-256, otherwise the old way that Explorer can open.
#[tauri::command]
pub async fn zip_create(paths: Vec<String>, dest: String, password: Option<String>, strong: bool) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dest = PathBuf::from(&dest);
        let dest = crate::jobs::unique_target(dest.parent().ok_or("保存先がありません")?, dest.file_name().ok_or("名前がありません")?);
        let file = File::create(&dest).map_err(|e| format!("{}: {e}", dest.display()))?;
        let mut zw = ZipWriter::new(BufWriter::new(file));
        let result = (|| -> Result<(), String> {
            let plain = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated).large_file(true);
            let locked = match password.as_deref().filter(|p| !p.is_empty()) {
                None => plain,
                Some(p) if strong => plain.with_aes_encryption(AesMode::Aes256, p),
                Some(p) => plain.with_deprecated_encryption(p.as_bytes()).map_err(|e| e.to_string())?,
            };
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
                        zw.add_directory(format!("{rel}/"), dated(plain, &path)).map_err(|e| e.to_string())?;
                    } else if e.file_type.is_file() {
                        zw.start_file(rel, dated(locked, &path)).map_err(|e| e.to_string())?;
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
        let zip = tauri::async_runtime::block_on(zip_create(vec![src.to_string_lossy().into()], d.join("out.zip").to_string_lossy().into(), None, true)).unwrap();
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
        let got = tauri::async_runtime::block_on(zip_extract(vec![format!("{zip}{SEP}資料{SEP}sub")], out.to_string_lossy().into(), None)).unwrap();
        assert_eq!(fs::read_to_string(Path::new(&got[0]).join("会議.txt")).unwrap(), "議事録");
        let here = tauri::async_runtime::block_on(zip_extract_here(zip.clone(), None)).unwrap();
        assert!(Path::new(&here).join("a.txt").exists());
        assert!(safe_rel("../evil").is_none() && safe_rel("/abs").is_none());
        fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn passwords_and_dates() {
        let d = std::env::temp_dir().join(format!("folio-zip-pw-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("資料")).unwrap();
        fs::write(d.join("資料/a.txt"), "hello".repeat(1000)).unwrap();
        let when = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        File::options().write(true).open(d.join("資料/a.txt")).unwrap().set_modified(when).unwrap();
        for strong in [true, false] {
            let zip = tauri::async_runtime::block_on(zip_create(vec![d.join("資料").to_string_lossy().into()], d.join("p.zip").to_string_lossy().into(), Some("ひみつ1".into()), strong)).unwrap();
            assert_eq!(list(Path::new(&zip), "資料").unwrap()[0].modified, 1_700_000_000_000);
            let out = d.join(format!("out{strong}"));
            fs::create_dir(&out).unwrap();
            let get = |p: Option<&str>| tauri::async_runtime::block_on(zip_extract(vec![format!("{zip}{SEP}資料")], out.to_string_lossy().into(), p.map(Into::into)));
            assert_eq!(get(None).unwrap_err(), NEEDS_PASSWORD);
            for n in 0..20 {
                assert_eq!(get(Some(&format!("x{n}"))).unwrap_err(), WRONG_PASSWORD);
            }
            assert_eq!(fs::read_dir(&out).unwrap().count(), 0, "nothing is left behind");
            let got = PathBuf::from(&get(Some("ひみつ1")).unwrap()[0]).join("a.txt");
            assert_eq!(fs::read_to_string(&got).unwrap(), "hello".repeat(1000));
            assert_eq!(fs::metadata(&got).unwrap().modified().unwrap(), when);
        }
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn shift_jis_names() {
        let (raw, _, _) = encoding_rs::SHIFT_JIS.encode("報告書.docx");
        assert_eq!(decode_name(&raw), "報告書.docx");
    }
}

/* ---------- tar / tar.gz / 7z (extract only) ---------- */

#[derive(Clone, Copy, PartialEq, Debug)]
enum OtherKind {
    Tar,
    TarGz,
    SevenZ,
}

/// The archive formats other than zip that "extract here" understands, and the name without
/// the extension ("a.tar.gz" → "a").
fn other_kind(path: &str) -> Option<OtherKind> {
    let lower = path.to_lowercase();
    if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
        Some(OtherKind::TarGz)
    } else if lower.ends_with(".tar") {
        Some(OtherKind::Tar)
    } else if lower.ends_with(".7z") {
        Some(OtherKind::SevenZ)
    } else {
        None
    }
}

fn stem_of(path: &Path) -> std::ffi::OsString {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let lower = name.to_lowercase();
    let cut = [".tar.gz", ".tgz", ".tar", ".7z"].iter().find(|e| lower.ends_with(*e)).map(|e| name.len() - e.len()).unwrap_or(name.len());
    std::ffi::OsString::from(&name[..cut])
}

/// Extracts next to the archive. A single top folder is kept as is; otherwise the contents go
/// into a new folder named after the archive. Both libraries refuse entries that would land
/// outside the folder ("../", absolute paths).
fn extract_other_here(archive: &Path, kind: OtherKind, password: Option<&str>) -> Result<PathBuf, String> {
    let parent = archive.parent().ok_or("親フォルダがありません")?;
    let dir = crate::jobs::unique_target(parent, &stem_of(archive));
    fs::create_dir(&dir).map_err(|e| e.to_string())?;
    let res = match kind {
        OtherKind::Tar | OtherKind::TarGz => {
            let f = fs::File::open(archive).map_err(|e| e.to_string())?;
            let reader: Box<dyn std::io::Read> = if kind == OtherKind::TarGz { Box::new(flate2::read::GzDecoder::new(f)) } else { Box::new(f) };
            let mut ar = tar::Archive::new(reader);
            ar.set_preserve_permissions(false);
            ar.unpack(&dir).map_err(|e| e.to_string())
        }
        OtherKind::SevenZ => match password {
            None => sevenz_rust2::decompress_file(archive, &dir),
            Some(p) => sevenz_rust2::decompress_file_with_password(archive, &dir, p.into()),
        }
        .map_err(|e| match e {
            sevenz_rust2::Error::PasswordRequired => NEEDS_PASSWORD.into(),
            sevenz_rust2::Error::MaybeBadPassword(_) | sevenz_rust2::Error::ChecksumVerificationFailed if password.is_some() => WRONG_PASSWORD.into(),
            e => e.to_string(),
        }),
    };
    if let Err(e) = res {
        let _ = fs::remove_dir_all(&dir);
        return Err(e);
    }
    // One folder inside: move it up instead of nesting it in another folder.
    let inside: Vec<_> = fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten().filter(|e| e.file_name() != "__MACOSX").collect();
    if inside.len() == 1 && inside[0].path().is_dir() {
        let only = inside[0].path();
        let name = only.file_name().map(|n| n.to_os_string()).unwrap_or_default();
        let tmp = crate::jobs::unique_target(parent, &std::ffi::OsString::from(".folio-extract"));
        fs::rename(&only, &tmp).map_err(|e| e.to_string())?;
        let _ = fs::remove_dir_all(&dir);
        // Named after the folder inside, once the temporary folder no longer takes the name.
        let target = crate::jobs::unique_target(parent, &name);
        fs::rename(&tmp, &target).map_err(|e| e.to_string())?;
        return Ok(target);
    }
    Ok(dir)
}

#[cfg(test)]
mod other_tests {
    use super::*;

    #[test]
    fn extracts_tar_gz_with_single_top_folder() {
        let base = std::env::temp_dir().join(format!("folio-tar-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("src/proj/sub")).unwrap();
        fs::write(base.join("src/proj/a.txt"), "A").unwrap();
        fs::write(base.join("src/proj/sub/b.txt"), "B").unwrap();
        let out = base.join("proj.tar.gz");
        {
            let gz = flate2::write::GzEncoder::new(fs::File::create(&out).unwrap(), flate2::Compression::default());
            let mut t = tar::Builder::new(gz);
            t.append_dir_all("proj", base.join("src/proj")).unwrap();
            t.into_inner().unwrap().finish().unwrap();
        }
        assert_eq!(other_kind(out.to_str().unwrap()), Some(OtherKind::TarGz));
        let got = extract_other_here(&out, OtherKind::TarGz, None).unwrap();
        assert_eq!(got.file_name().unwrap(), "proj");
        assert_eq!(fs::read_to_string(got.join("sub/b.txt")).unwrap(), "B");
        // Again: the name is taken, so a numbered folder is made.
        let again = extract_other_here(&out, OtherKind::TarGz, None).unwrap();
        assert_ne!(again, got);
        assert!(again.join("a.txt").exists());
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn seven_zip_with_a_password() {
        let d = std::env::temp_dir().join(format!("folio-7z-pw-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("src")).unwrap();
        fs::write(d.join("src/a.txt"), "A").unwrap();
        let z = d.join("p.7z");
        sevenz_rust2::compress_to_path_encrypted(d.join("src"), &z, "pw".into()).unwrap();
        assert_eq!(extract_other_here(&z, OtherKind::SevenZ, None).unwrap_err(), NEEDS_PASSWORD);
        assert_eq!(extract_other_here(&z, OtherKind::SevenZ, Some("no")).unwrap_err(), WRONG_PASSWORD);
        let got = extract_other_here(&z, OtherKind::SevenZ, Some("pw")).unwrap();
        assert_eq!(fs::read_to_string(got.join("a.txt")).unwrap(), "A");
        fs::remove_dir_all(&d).unwrap();
    }
}
