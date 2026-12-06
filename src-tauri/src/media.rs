//! Batch tools for files: convert / shrink images, merge PDFs.

use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::BufWriter;
use std::path::{Path, PathBuf};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageOpts {
    /// "same", "jpeg", "png" or "webp".
    pub format: String,
    /// Shrink to fit inside these (never enlarged); 0 = no limit.
    pub max_width: u32,
    pub max_height: u32,
    /// JPEG quality 1–100.
    pub quality: u8,
    /// Put results in a "変換済み" folder next to the originals (otherwise beside them, with `suffix`).
    pub subfolder: bool,
    pub suffix: String,
}

#[derive(Serialize)]
pub struct ImageResult {
    pub source: String,
    pub output: Option<String>,
    pub error: Option<String>,
}

fn decode(path: &Path) -> Result<image::DynamicImage, String> {
    match image::ImageReader::open(path).and_then(|r| r.with_guessed_format()).map_err(|e| e.to_string()).and_then(|r| r.decode().map_err(|e| e.to_string())) {
        Ok(img) => Ok(img),
        #[cfg(target_os = "macos")]
        Err(_) => {
            // HEIC and others the image crate can't read: macOS converts them.
            let tmp = std::env::temp_dir().join(format!("folio-img-{}-{}.png", std::process::id(), path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()));
            let ok = std::process::Command::new("sips").args(["-s", "format", "png"]).arg(path).arg("--out").arg(&tmp).output().map(|o| o.status.success()).unwrap_or(false);
            let r = if ok { image::open(&tmp).map_err(|e| e.to_string()) } else { Err("この形式の画像は読めません".into()) };
            let _ = fs::remove_file(&tmp);
            r
        }
        #[cfg(not(target_os = "macos"))]
        Err(e) => Err(format!("この形式の画像は読めません: {e}")),
    }
}

fn convert_one(src: &Path, o: &ImageOpts) -> Result<PathBuf, String> {
    let img = decode(src)?;
    let img = if (o.max_width > 0 && img.width() > o.max_width) || (o.max_height > 0 && img.height() > o.max_height) {
        let w = if o.max_width > 0 { o.max_width } else { u32::MAX };
        let h = if o.max_height > 0 { o.max_height } else { u32::MAX };
        img.resize(w, h, image::imageops::FilterType::Lanczos3)
    } else {
        img
    };
    let src_ext = src.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let ext = match o.format.as_str() {
        "jpeg" => "jpg".to_string(),
        "png" | "webp" => o.format.clone(),
        _ => match src_ext.as_str() {
            "jpg" | "jpeg" | "png" | "webp" | "gif" | "bmp" | "tif" | "tiff" => src_ext.clone(),
            _ => "jpg".to_string(), // HEIC etc. can't be written: JPEG
        },
    };
    let parent = src.parent().ok_or("親フォルダがありません")?;
    let dir = if o.subfolder { parent.join("変換済み") } else { parent.to_path_buf() };
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stem = src.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let name = if o.subfolder { format!("{stem}.{ext}") } else { format!("{stem}{}.{ext}", o.suffix) };
    let out = crate::jobs::unique_target(&dir, std::ffi::OsStr::new(&name));
    let w = BufWriter::new(File::create(&out).map_err(|e| e.to_string())?);
    let r = match ext.as_str() {
        "jpg" | "jpeg" => image::codecs::jpeg::JpegEncoder::new_with_quality(w, o.quality.clamp(1, 100)).encode_image(&image::DynamicImage::ImageRgb8(img.to_rgb8())),
        "webp" => img.to_rgba8().write_with_encoder(image::codecs::webp::WebPEncoder::new_lossless(w)),
        "png" => img.write_with_encoder(image::codecs::png::PngEncoder::new(w)),
        _ => {
            drop(w);
            img.save(&out)
        }
    };
    if let Err(e) = r {
        let _ = fs::remove_file(&out);
        return Err(e.to_string());
    }
    Ok(out)
}

#[tauri::command]
pub async fn image_batch(paths: Vec<String>, opts: ImageOpts) -> Vec<ImageResult> {
    tauri::async_runtime::spawn_blocking(move || {
        paths
            .par_iter()
            .map(|p| match convert_one(Path::new(p), &opts) {
                Ok(out) => ImageResult { source: p.clone(), output: Some(out.to_string_lossy().into_owned()), error: None },
                Err(e) => ImageResult { source: p.clone(), output: None, error: Some(e) },
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

/// Joins PDFs in the given order into `dest` (a free name is chosen if it exists).
#[tauri::command]
pub async fn pdf_merge(paths: Vec<String>, dest: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dest = PathBuf::from(&dest);
        let dest = crate::jobs::unique_target(dest.parent().ok_or("保存先がありません")?, dest.file_name().ok_or("名前がありません")?);
        let mut doc = merge(&paths)?;
        doc.save(&dest).map_err(|e| format!("保存できません: {e}"))?;
        Ok(dest.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The usual lopdf merge: renumber each document's objects, then one page tree for all pages.
fn merge(paths: &[String]) -> Result<lopdf::Document, String> {
    use lopdf::{Document, Object, ObjectId};
    let mut max_id = 1;
    let mut pages: Vec<(ObjectId, Object)> = Vec::new();
    let mut objects = std::collections::BTreeMap::new();
    for p in paths {
        let mut d = Document::load(p).map_err(|e| format!("{}: {e}", Path::new(p).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()))?;
        if d.is_encrypted() {
            return Err(format!("パスワード付きの PDF は結合できません: {p}"));
        }
        d.renumber_objects_with(max_id);
        max_id = d.max_id + 1;
        for (_, id) in d.get_pages() {
            pages.push((id, d.get_object(id).map_err(|e| e.to_string())?.clone()));
        }
        objects.extend(d.objects);
    }
    let mut out = Document::with_version("1.7");
    let mut catalog: Option<(ObjectId, Object)> = None;
    let mut tree: Option<(ObjectId, Object)> = None;
    for (id, obj) in &objects {
        match obj.type_name().unwrap_or(b"") {
            b"Catalog" => catalog = Some((catalog.map(|c| c.0).unwrap_or(*id), obj.clone())),
            b"Pages" => {
                if let Ok(dict) = obj.as_dict() {
                    let mut dict = dict.clone();
                    if let Some((_, old)) = &tree {
                        if let Ok(o) = old.as_dict() {
                            dict.extend(o);
                        }
                    }
                    tree = Some((tree.as_ref().map(|t| t.0).unwrap_or(*id), Object::Dictionary(dict)));
                }
            }
            b"Page" | b"Outlines" | b"Outline" => {}
            _ => {
                out.objects.insert(*id, obj.clone());
            }
        }
    }
    let (tree_id, tree_obj) = tree.ok_or("ページが見つかりません")?;
    let (cat_id, cat_obj) = catalog.ok_or("PDF の構造が読めません")?;
    for (id, obj) in &pages {
        if let Ok(dict) = obj.as_dict() {
            let mut dict = dict.clone();
            dict.set("Parent", tree_id);
            out.objects.insert(*id, Object::Dictionary(dict));
        }
    }
    let mut td = tree_obj.as_dict().map_err(|e| e.to_string())?.clone();
    td.set("Count", pages.len() as u32);
    td.set("Kids", pages.iter().map(|(id, _)| Object::Reference(*id)).collect::<Vec<_>>());
    out.objects.insert(tree_id, Object::Dictionary(td));
    let mut cd = cat_obj.as_dict().map_err(|e| e.to_string())?.clone();
    cd.set("Pages", tree_id);
    cd.remove(b"Outlines");
    out.objects.insert(cat_id, Object::Dictionary(cd));
    out.trailer.set("Root", cat_id);
    out.max_id = out.objects.len() as u32;
    out.renumber_objects();
    out.compress();
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::content::{Content, Operation};
    use lopdf::{dictionary, Document, Object, Stream};

    fn pdf(path: &Path, pages: usize) {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let mut kids = Vec::new();
        for i in 0..pages {
            let content = Content { operations: vec![Operation::new("BT", vec![]), Operation::new("Tj", vec![Object::string_literal(format!("p{i}"))]), Operation::new("ET", vec![])] };
            let cid = doc.add_object(Stream::new(dictionary! {}, content.encode().unwrap()));
            let page = doc.add_object(dictionary! { "Type" => "Page", "Parent" => pages_id, "Contents" => cid, "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()] });
            kids.push(page.into());
        }
        doc.objects.insert(pages_id, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => kids, "Count" => pages as u32 }));
        let cat = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", cat);
        doc.save(path).unwrap();
    }

    #[test]
    fn merges_in_order() {
        let d = std::env::temp_dir().join(format!("folio-pdf-{}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        pdf(&d.join("a.pdf"), 2);
        pdf(&d.join("b.pdf"), 3);
        let out = tauri::async_runtime::block_on(pdf_merge(vec![d.join("a.pdf").to_string_lossy().into(), d.join("b.pdf").to_string_lossy().into()], d.join("結合.pdf").to_string_lossy().into())).unwrap();
        let m = Document::load(&out).unwrap();
        assert_eq!(m.get_pages().len(), 5);
        fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn shrinks_and_converts() {
        let d = std::env::temp_dir().join(format!("folio-img-{}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        let src = d.join("写真.png");
        image::RgbaImage::from_pixel(400, 200, image::Rgba([200, 100, 50, 255])).save(&src).unwrap();
        let opts = ImageOpts { format: "jpeg".into(), max_width: 100, max_height: 0, quality: 80, subfolder: true, suffix: String::new() };
        let out = convert_one(&src, &opts).unwrap();
        assert!(out.ends_with("変換済み/写真.jpg"));
        let img = image::open(&out).unwrap();
        assert_eq!((img.width(), img.height()), (100, 50));
        fs::remove_dir_all(&d).ok();
    }
}
