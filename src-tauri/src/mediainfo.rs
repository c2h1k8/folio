//! Facts about pictures, videos and sound, read from the head of each file: when it was taken,
//! its size in pixels, how long it plays.

use serde::Serialize;
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

#[derive(Serialize, Default, Clone, Debug, PartialEq)]
pub struct Info {
    /// "YYYY-MM-DD HH:MM:SS"
    taken: Option<String>,
    width: u32,
    height: u32,
    /// Milliseconds; 0 when it doesn't play.
    duration: u64,
}

const VIDEO: [&str; 6] = ["mp4", "mov", "m4v", "m4a", "mkv", "webm"];
const AUDIO: [&str; 9] = ["mp3", "flac", "wav", "ogg", "opus", "aac", "aiff", "aif", "wma"];

fn read(path: &Path) -> Info {
    let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    // (Reading an online-only file would download it.)
    if crate::cloud::is_online_only(path) {
        return Info::default();
    }
    if VIDEO.contains(&ext.as_str()) {
        let Ok(f) = File::open(path) else { return Info::default() };
        let len = f.metadata().map(|m| m.len()).unwrap_or(0);
        let mut r = BufReader::new(f);
        return if matches!(ext.as_str(), "mkv" | "webm") { matroska(&mut r) } else { mp4(&mut r, len) }.unwrap_or_default();
    }
    if AUDIO.contains(&ext.as_str()) {
        use lofty::file::AudioFile;
        let duration = lofty::read_from_path(path).map(|t| t.properties().duration().as_millis() as u64).unwrap_or(0);
        return Info { duration, ..Default::default() };
    }
    picture(path)
}

fn picture(path: &Path) -> Info {
    let exif = File::open(path).ok().and_then(|f| exif::Reader::new().read_from_container(&mut BufReader::new(f)).ok());
    let number = |tag| exif.as_ref().and_then(|e| e.get_field(tag, exif::In::PRIMARY)).and_then(|f| f.value.get_uint(0));
    let (mut width, mut height) = image::image_dimensions(path)
        .ok()
        // (HEIC and the like: as the camera wrote it.)
        .or_else(|| Some((number(exif::Tag::PixelXDimension)?, number(exif::Tag::PixelYDimension)?)))
        .unwrap_or((0, 0));
    // Turned by a quarter when shown.
    if number(exif::Tag::Orientation).is_some_and(|o| (5..=8).contains(&o)) {
        std::mem::swap(&mut width, &mut height);
    }
    Info { taken: exif.as_ref().and_then(crate::photos::taken_in), width, height, duration: 0 }
}

type Res<T> = std::io::Result<T>;
fn bytes<const N: usize>(r: &mut impl Read) -> Res<[u8; N]> {
    let mut b = [0; N];
    r.read_exact(&mut b)?;
    Ok(b)
}
fn be32(b: &[u8]) -> u32 {
    b.iter().take(4).fold(0, |n, x| n << 8 | *x as u32)
}
fn be64(b: &[u8]) -> u64 {
    b.iter().take(8).fold(0, |n, x| n << 8 | *x as u64)
}

/// MP4 / MOV: boxes of (length, name, contents). What we want is in moov (mvhd and trak/tkhd),
/// which may be at the end; everything else is stepped over.
fn mp4<R: Read + Seek>(r: &mut R, len: u64) -> Res<Info> {
    let mut info = Info::default();
    boxes(r, 0, len, &mut info, 0)?;
    Ok(info)
}

fn boxes<R: Read + Seek>(r: &mut R, mut at: u64, end: u64, info: &mut Info, depth: u8) -> Res<()> {
    // (The limit is for broken files.)
    for _ in 0..10_000 {
        if at + 8 > end {
            break;
        }
        r.seek(SeekFrom::Start(at))?;
        let head: [u8; 8] = bytes(r)?;
        let (mut size, mut start) = (be32(&head) as u64, at + 8);
        if size == 1 {
            size = be64(&bytes::<8>(r)?);
            start += 8;
        } else if size == 0 {
            size = end - at;
        }
        let stop = at.saturating_add(size);
        if stop < start || stop > end {
            break;
        }
        match &head[4..] {
            b"moov" | b"trak" if depth < 2 => boxes(r, start, stop, info, depth + 1)?,
            b"mvhd" => {
                let b: [u8; 32] = bytes(r)?;
                let (made, scale, long) = if b[0] == 1 { (be64(&b[4..]), be32(&b[20..]), be64(&b[24..])) } else { (be32(&b[4..]) as u64, be32(&b[12..]), be32(&b[16..]) as u64) };
                if scale > 0 && long != u32::MAX as u64 && long != u64::MAX {
                    info.duration = (long as u128 * 1000 / scale as u128) as u64;
                }
                info.taken = since_1904(made);
            }
            b"tkhd" => {
                let version = bytes::<1>(r)?[0];
                // The matrix (it may turn the picture), then width and height in 16.16.
                r.seek(SeekFrom::Start(start + if version == 1 { 52 } else { 40 }))?;
                let b: [u8; 44] = bytes(r)?;
                let (mut w, mut h) = (be32(&b[36..]) >> 16, be32(&b[40..]) >> 16);
                if be32(&b) == 0 && be32(&b[4..]) != 0 {
                    std::mem::swap(&mut w, &mut h);
                }
                if w as u64 * h as u64 > info.width as u64 * info.height as u64 {
                    (info.width, info.height) = (w, h);
                }
            }
            _ => {}
        }
        at = stop;
    }
    Ok(())
}

/// The time in a video is in UTC, in seconds since 1904; shown in local time by the caller.
fn since_1904(secs: u64) -> Option<String> {
    let unix = secs.checked_sub(2_082_844_800).filter(|s| *s > 0)?;
    Some(format!("@{unix}"))
}

/// Matroska / WebM: elements of (id, size, contents), sizes in a variable number of bytes.
fn matroska<R: Read + Seek>(r: &mut R) -> Res<Info> {
    fn vint(r: &mut impl Read, keep: bool) -> Res<(u64, bool)> {
        let first = bytes::<1>(r)?[0];
        let n = first.leading_zeros() as usize + 1;
        if n > 8 {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        let mut v = if keep { first as u64 } else { first as u64 & ((1u64 << (8 - n)) - 1) };
        for _ in 1..n {
            v = v << 8 | bytes::<1>(r)?[0] as u64;
        }
        // All ones: the size isn't known (live recordings).
        Ok((v, !keep && v == (1u64 << (7 * n)) - 1))
    }
    let (mut info, mut scale, mut long) = (Info::default(), 1_000_000u64, 0f64);
    for _ in 0..2000 {
        let Ok((id, _)) = vint(r, true) else { break };
        let (size, open) = vint(r, false)?;
        match id {
            // Segment, Info, Tracks, TrackEntry, Video: look inside.
            0x1853_8067 | 0x1549_A966 | 0x1654_AE6B | 0xAE | 0xE0 => {}
            // The first cluster of pictures: the facts come before it.
            0x1F43_B675 => break,
            0x2A_D7B1 | 0xB0 | 0xBA | 0x4489 if size <= 8 && !open => {
                let mut b = vec![0; size as usize];
                r.read_exact(&mut b)?;
                let n = b.iter().fold(0u64, |n, x| n << 8 | *x as u64);
                match id {
                    0x2A_D7B1 => scale = n,
                    0xB0 => info.width = info.width.max(n as u32),
                    0xBA => info.height = info.height.max(n as u32),
                    _ => long = if size == 4 { f32::from_bits(n as u32) as f64 } else { f64::from_bits(n) },
                }
            }
            _ if open => break,
            _ => {
                r.seek(SeekFrom::Current(size as i64))?;
            }
        }
    }
    info.duration = (long * scale as f64 / 1e6) as u64;
    Ok(info)
}

#[tauri::command]
pub async fn media_info(paths: Vec<String>) -> Vec<Info> {
    tauri::async_runtime::spawn_blocking(move || {
        use rayon::prelude::*;
        paths.par_iter().map(|p| read(Path::new(p))).collect()
    })
    .await
    .unwrap_or_default()
}

/// What the preview shows about one photo, video or song, as (name, value) in the order to show.
#[derive(Serialize, Default, Debug)]
pub struct Facts {
    info: Info,
    rows: Vec<(String, String)>,
    /// Latitude and longitude.
    place: Option<(f64, f64)>,
    /// The cover of a song, as a data: address.
    cover: Option<String>,
}

fn facts(path: &Path) -> Facts {
    let mut out = Facts { info: read(path), ..Default::default() };
    let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    if crate::cloud::is_online_only(path) {
        return out;
    }
    if AUDIO.contains(&ext.as_str()) || ext == "m4a" {
        song(path, &mut out);
    } else if !VIDEO.contains(&ext.as_str()) {
        let exif = File::open(path).ok().and_then(|f| exif::Reader::new().read_from_container(&mut BufReader::new(f)).ok());
        if let Some(e) = exif {
            shot(&e, &mut out);
        }
    }
    out
}

/// The camera and how the photo was taken.
fn shot(e: &exif::Exif, out: &mut Facts) {
    use exif::{In, Tag, Value};
    let text = |t: Tag| match &e.get_field(t, In::PRIMARY)?.value {
        Value::Ascii(v) => {
            let s = String::from_utf8_lossy(v.first()?).trim_matches(|c: char| c == '\0' || c.is_whitespace()).to_string();
            (!s.is_empty()).then_some(s)
        }
        _ => None,
    };
    let ratio = |t: Tag| match &e.get_field(t, In::PRIMARY)?.value {
        Value::Rational(v) => v.first().map(|r| r.to_f64()).filter(|n| n.is_finite() && *n > 0.0),
        _ => None,
    };
    let number = |t: Tag| e.get_field(t, In::PRIMARY).and_then(|f| f.value.get_uint(0)).filter(|n| *n > 0);
    let short = |n: f64| format!("{:.1}", n).trim_end_matches(".0").to_string();
    let camera = match (text(Tag::Make), text(Tag::Model)) {
        // (Many say the maker in the model's name too.)
        (Some(make), Some(model)) => {
            let first = make.split_whitespace().next().unwrap_or("").to_lowercase();
            Some(if model.to_lowercase().starts_with(&first) { model } else { format!("{make} {model}") })
        }
        (a, b) => b.or(a),
    };
    let how: Vec<String> = [
        ratio(Tag::FNumber).map(|n| format!("f/{}", short(n))),
        ratio(Tag::ExposureTime).map(|n| if n < 0.4 { format!("1/{} 秒", (1.0 / n).round()) } else { format!("{} 秒", short(n)) }),
        number(Tag::PhotographicSensitivity).map(|n| format!("ISO {n}")),
        number(Tag::FocalLengthIn35mmFilm).map(|n| format!("{n}mm（35mm 換算）")).or_else(|| ratio(Tag::FocalLength).map(|n| format!("{}mm", short(n)))),
    ]
    .into_iter()
    .flatten()
    .collect();
    for (name, value) in [("カメラ", camera), ("レンズ", text(Tag::LensModel)), ("撮影設定", (!how.is_empty()).then(|| how.join("・")))] {
        if let Some(v) = value {
            out.rows.push((name.into(), v));
        }
    }
    let degrees = |at: Tag, side: Tag, minus: &str| {
        let Value::Rational(v) = &e.get_field(at, In::PRIMARY)?.value else { return None };
        let [d, m, s] = [v.first()?.to_f64(), v.get(1)?.to_f64(), v.get(2)?.to_f64()];
        let n = d + m / 60.0 + s / 3600.0;
        n.is_finite().then(|| if text(side).as_deref() == Some(minus) { -n } else { n })
    };
    out.place = degrees(Tag::GPSLatitude, Tag::GPSLatitudeRef, "S")
        .zip(degrees(Tag::GPSLongitude, Tag::GPSLongitudeRef, "W"))
        // (0, 0: a camera without a fix.)
        .filter(|(a, b)| a.abs() <= 90.0 && b.abs() <= 180.0 && (*a != 0.0 || *b != 0.0));
}

/// Title, artist and so on, and the cover.
fn song(path: &Path, out: &mut Facts) {
    use base64::Engine;
    use lofty::file::{AudioFile, TaggedFileExt};
    use lofty::tag::{Accessor, ItemKey};
    const COVER_MAX: usize = 4 * 1024 * 1024;
    let Ok(file) = lofty::read_from_path(path) else { return };
    if let Some(tag) = file.primary_tag().or_else(|| file.first_tag()) {
        let year = tag.get_string(ItemKey::RecordingDate).or_else(|| tag.get_string(ItemKey::Year)).map(|s| s.chars().take(4).collect::<String>());
        let rows = [
            ("曲名", tag.title().map(|s| s.to_string())),
            ("アーティスト", tag.artist().map(|s| s.to_string())),
            ("アルバム", tag.album().map(|s| s.to_string())),
            ("トラック", tag.track().map(|n| n.to_string())),
            ("年", year),
            ("ジャンル", tag.genre().map(|s| s.to_string())),
        ];
        for (name, value) in rows {
            if let Some(v) = value.map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
                out.rows.push((name.into(), v));
            }
        }
        // (The kind is told from the bytes, not from what the file says.)
        out.cover = tag.pictures().iter().find(|p| p.data().len() <= COVER_MAX).and_then(|p| {
            let kind = image::guess_format(p.data()).ok()?.to_mime_type();
            Some(format!("data:{kind};base64,{}", base64::engine::general_purpose::STANDARD.encode(p.data())))
        });
    }
    let p = file.properties();
    let sound: Vec<String> = [
        p.audio_bitrate().filter(|n| *n > 0).map(|n| format!("{n} kbps")),
        p.sample_rate().filter(|n| *n > 0).map(|n| format!("{} kHz", n as f64 / 1000.0)),
        p.channels().map(|n| match n { 1 => "モノラル".into(), 2 => "ステレオ".into(), n => format!("{n} ch") }),
    ]
    .into_iter()
    .flatten()
    .collect();
    if !sound.is_empty() {
        out.rows.push(("音質".into(), sound.join("・")));
    }
}

#[tauri::command]
pub async fn media_facts(path: String) -> Facts {
    tauri::async_runtime::spawn_blocking(move || facts(Path::new(&path))).await.unwrap_or_default()
}

/// The whole text of a file for comparing (any encoding), or null for a binary file.
#[tauri::command]
pub async fn read_text(path: String) -> Result<Option<String>, String> {
    const MAX: u64 = 8 * 1024 * 1024;
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        let len = std::fs::metadata(p).map_err(|e| e.to_string())?.len();
        crate::cloud::allow(p);
        if crate::document::label(p).is_some() {
            return crate::document::read(p).map(|d| Some(crate::document::as_text(d)));
        }
        let mut buf = Vec::new();
        File::open(p).and_then(|f| f.take(MAX).read_to_end(&mut buf)).map_err(|e| e.to_string())?;
        if buf.iter().take(8000).any(|b| *b == 0) && !buf.starts_with(&[0xFF, 0xFE]) && !buf.starts_with(&[0xFE, 0xFF]) {
            return Ok(None);
        }
        if len > MAX {
            return Err("8 MB を超えるテキストは比較できません".into());
        }
        Ok(text_of(buf))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Text in any encoding; None for a binary file.
pub fn text_of(buf: Vec<u8>) -> Option<String> {
    let text = match String::from_utf8(buf) {
        Ok(t) => Some(t),
        Err(e) => crate::grep::decode(e.as_bytes()).map(|(t, _)| t),
    };
    text.filter(|t| !t.contains('\0')).map(|t| t.trim_start_matches('\u{feff}').to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn mp4_box(name: &[u8; 4], body: &[u8]) -> Vec<u8> {
        [&(body.len() as u32 + 8).to_be_bytes()[..], name, body].concat()
    }

    #[test]
    fn reads_mp4() {
        let mut mvhd = vec![0u8; 100];
        mvhd[4..8].copy_from_slice(&(2_082_844_800u32 + 1_000).to_be_bytes());
        mvhd[12..16].copy_from_slice(&600u32.to_be_bytes());
        mvhd[16..20].copy_from_slice(&(600u32 * 90).to_be_bytes());
        let mut tkhd = vec![0u8; 84];
        tkhd[44..48].copy_from_slice(&0x10000u32.to_be_bytes()); // turned by a quarter
        tkhd[76..80].copy_from_slice(&(1920u32 << 16).to_be_bytes());
        tkhd[80..84].copy_from_slice(&(1080u32 << 16).to_be_bytes());
        let moov = [mp4_box(b"mvhd", &mvhd), mp4_box(b"trak", &mp4_box(b"tkhd", &tkhd))].concat();
        let file = [mp4_box(b"ftyp", b"isom0000"), mp4_box(b"mdat", &[1; 50]), mp4_box(b"moov", &moov)].concat();
        let info = mp4(&mut Cursor::new(&file), file.len() as u64).unwrap();
        assert_eq!(info, Info { taken: Some("@1000".into()), width: 1080, height: 1920, duration: 90_000 });
        // Cut short, or nonsense: no answer, no panic.
        for n in 0..file.len() {
            let _ = mp4(&mut Cursor::new(&file[..n]), n as u64);
        }
        assert_eq!(mp4(&mut Cursor::new(vec![0xFF; 64]), 64).unwrap_or_default(), Info::default());
    }

    #[test]
    fn reads_matroska() {
        let el = |id: &[u8], body: &[u8]| [id, &[0x80 | body.len() as u8][..], body].concat();
        let info = el(&[0x15, 0x49, 0xA9, 0x66], &[el(&[0x2A, 0xD7, 0xB1], &[0x0F, 0x42, 0x40]), el(&[0x44, 0x89], &5000f32.to_be_bytes())].concat());
        let tracks = el(&[0x16, 0x54, 0xAE, 0x6B], &el(&[0xAE], &el(&[0xE0], &[el(&[0xB0], &[2, 128]), el(&[0xBA], &[1, 224])].concat())));
        let file = [el(&[0x1A, 0x45, 0xDF, 0xA3], &[1, 2, 3]), vec![0x18, 0x53, 0x80, 0x67, 0xFF], info, tracks].concat();
        assert_eq!(matroska(&mut Cursor::new(&file)).unwrap(), Info { taken: None, width: 640, height: 480, duration: 5000 });
        for n in 0..file.len() {
            let _ = matroska(&mut Cursor::new(&file[..n]));
        }
    }
}
