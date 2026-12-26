//! The text in Office, OpenDocument and PDF files, for the preview, searching inside files and
//! comparing. No Office program is needed.

use serde::Serialize;
use std::fs::File;
use std::io::{BufReader, Cursor, Read};
use std::path::Path;

/// A page, slide, sheet, or the whole text.
#[derive(Serialize, Default, Debug, PartialEq)]
pub struct Part {
    pub name: String,
    pub lines: Vec<String>,
    /// Sheets: the cells, instead of lines.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub cells: Vec<Vec<String>>,
    /// Sheets: row and column of the first cell (from 0).
    pub at: (u32, u32),
}

#[derive(Serialize, Debug)]
pub struct Document {
    /// "text", "slides", "sheets" or "pages"
    pub kind: &'static str,
    pub parts: Vec<Part>,
}

const MAX_FILE: u64 = 64 * 1024 * 1024;
/// One file inside a document, unpacked.
const MAX_XML: u64 = 128 * 1024 * 1024;

fn ext_of(path: &Path) -> String {
    path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

/// The kind of document, by its name (None: not one we read).
pub fn label(path: &Path) -> Option<&'static str> {
    // ("~$report.docx": the lock file Office keeps next to an open document.)
    if path.file_name().is_some_and(|n| n.to_string_lossy().starts_with("~$")) {
        return None;
    }
    Some(match ext_of(path).as_str() {
        "docx" | "docm" => "Word",
        "xlsx" | "xlsm" | "xlsb" | "xls" => "Excel",
        "pptx" | "pptm" => "PowerPoint",
        "odt" | "ods" | "odp" => "OpenDocument",
        "pdf" => "PDF",
        _ => return None,
    })
}

pub fn read(path: &Path) -> Result<Document, String> {
    let len = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
    if len > MAX_FILE {
        return Err("64 MB を超えるファイルは読み込みません".into());
    }
    // A broken file must not take Folio down with it.
    std::panic::catch_unwind(|| match ext_of(path).as_str() {
        "docx" | "docm" => word(path),
        "pptx" | "pptm" => slides(path),
        "xlsx" | "xlsm" | "xlsb" | "xls" | "ods" => sheets(path),
        "odt" | "odp" => open_document(path),
        _ => pdf(path),
    })
    .unwrap_or_else(|_| Err("読めないファイルです".into()))
}

/* ---------- zip + XML ---------- */

type Zip = zip::ZipArchive<BufReader<File>>;

fn open(path: &Path) -> Result<Zip, String> {
    // (With a password, Office puts the document in another container: not a zip.)
    zip::ZipArchive::new(BufReader::new(File::open(path).map_err(|e| e.to_string())?)).map_err(|_| "パスワード付きか、読めないファイルです".into())
}

fn xml(zip: &mut Zip, name: &str) -> Option<String> {
    let mut buf = Vec::new();
    zip.by_name(name).ok()?.take(MAX_XML).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).trim_start_matches('\u{feff}').to_string())
}

enum Node<'a> {
    Open(&'a str, &'a dyn Fn(&str) -> Option<String>),
    Close(&'a str),
    Text(&'a str),
}

/// Goes through the XML; names come without their prefix ("w:p" → "p").
fn walk(text: &str, mut f: impl FnMut(Node)) {
    use quick_xml::events::{BytesStart, Event};
    fn local(name: &str) -> String {
        name.rsplit(':').next().unwrap_or_default().to_string()
    }
    let open = |e: &BytesStart, f: &mut dyn FnMut(Node)| {
        let attr = |want: &str| {
            e.attributes().flatten().find(|a| AsRef::<str>::as_ref(&a.key) == want).map(|a| {
                let raw = a.value.to_string();
                quick_xml::escape::unescape(&raw).map(|v| v.into_owned()).unwrap_or(raw)
            })
        };
        f(Node::Open(&local(e.name().as_ref()), &attr));
    };
    let mut r = quick_xml::Reader::from_str(text);
    loop {
        match r.read_event() {
            Ok(Event::Start(e)) => open(&e, &mut f),
            Ok(Event::Empty(e)) => {
                open(&e, &mut f);
                f(Node::Close(&local(e.name().as_ref())));
            }
            Ok(Event::End(e)) => f(Node::Close(&local(e.name().as_ref()))),
            Ok(Event::Text(t)) => f(Node::Text(&t.xml10_content())),
            Ok(Event::CData(t)) => f(Node::Text(&t.xml10_content())),
            // &amp; and the like come on their own.
            Ok(Event::GeneralRef(t)) => {
                let raw = format!("&{};", t.xml10_content());
                if let Ok(v) = quick_xml::escape::unescape(&raw) {
                    f(Node::Text(&v));
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
}

/// The paragraphs of a Word or PowerPoint part: a table row is one line, its cells apart by tabs.
fn paragraphs(text: &str) -> Vec<String> {
    let mut lines = Vec::new();
    let (mut line, mut in_text, mut skip, mut rows, mut first_cell, mut first_par) = (String::new(), false, 0, 0, true, true);
    walk(text, |n| match n {
        // The same text again, for old programs.
        Node::Open("Fallback", _) => skip += 1,
        Node::Close("Fallback") => skip -= 1,
        _ if skip > 0 => {}
        Node::Open("t", _) => in_text = true,
        Node::Close("t") => in_text = false,
        Node::Text(t) if in_text => line.push_str(t),
        Node::Open("tab", _) if rows == 0 && !line.is_empty() => line.push('\t'),
        Node::Open("br" | "cr", _) => line.push(if rows > 0 { ' ' } else { '\n' }),
        Node::Open("tr", _) => {
            rows += 1;
            first_cell = true;
        }
        Node::Open("tc", _) => {
            if !std::mem::take(&mut first_cell) {
                line.push('\t');
            }
            first_par = true;
        }
        Node::Open("p", _) if rows > 0 => {
            if !std::mem::take(&mut first_par) {
                line.push(' ');
            }
        }
        Node::Close("tr") => {
            rows -= 1;
            lines.push(std::mem::take(&mut line));
        }
        Node::Close("p") if rows == 0 => lines.extend(std::mem::take(&mut line).split('\n').map(str::to_string)),
        _ => {}
    });
    if !line.is_empty() {
        lines.push(line);
    }
    lines
}

fn word(path: &Path) -> Result<Document, String> {
    let mut zip = open(path)?;
    let body = xml(&mut zip, "word/document.xml").ok_or("読めないファイルです")?;
    let mut parts = vec![Part { lines: paragraphs(&body), ..Default::default() }];
    for (file, name) in [("word/footnotes.xml", "脚注"), ("word/endnotes.xml", "文末脚注"), ("word/comments.xml", "コメント")] {
        let lines: Vec<String> = xml(&mut zip, file).map(|t| paragraphs(&t)).unwrap_or_default().into_iter().filter(|l| !l.trim().is_empty()).collect();
        if !lines.is_empty() {
            parts.push(Part { name: name.into(), lines, ..Default::default() });
        }
    }
    Ok(Document { kind: "text", parts })
}

/// Where the relations of a part point: (id, type, target).
fn relations(zip: &mut Zip, dir: &str, file: &str) -> Vec<(String, String, String)> {
    let mut out = Vec::new();
    walk(&xml(zip, &format!("{dir}/_rels/{file}.rels")).unwrap_or_default(), |n| {
        if let Node::Open("Relationship", a) = n
            && let (Some(id), Some(kind), Some(to)) = (a("Id"), a("Type"), a("Target"))
        {
            out.push((id, kind, to));
        }
    });
    out
}

fn slides(path: &Path) -> Result<Document, String> {
    let mut zip = open(path)?;
    let main = xml(&mut zip, "ppt/presentation.xml").ok_or("読めないファイルです")?;
    let rels = relations(&mut zip, "ppt", "presentation.xml");
    let mut files = Vec::new();
    walk(&main, |n| {
        if let Node::Open("sldId", a) = n
            && let Some(id) = a("r:id")
            && let Some((_, _, to)) = rels.iter().find(|r| r.0 == id)
        {
            files.push(to.rsplit('/').next().unwrap_or(to).to_string());
        }
    });
    let mut parts = Vec::new();
    for (i, file) in files.iter().enumerate() {
        let tidy = |t: String| paragraphs(&t).into_iter().filter(|l| !l.trim().is_empty()).collect::<Vec<_>>();
        let mut lines = xml(&mut zip, &format!("ppt/slides/{file}")).map(tidy).unwrap_or_default();
        let notes = relations(&mut zip, "ppt/slides", file).into_iter().find(|r| r.1.ends_with("/notesSlide"));
        if let Some((_, _, to)) = notes {
            let name = to.rsplit('/').next().unwrap_or(&to).to_string();
            let mut said = xml(&mut zip, &format!("ppt/notesSlides/{name}")).map(tidy).unwrap_or_default();
            // (The slide's number is on the notes page too.)
            said.retain(|l| *l != (i + 1).to_string());
            lines.extend(said.into_iter().map(|l| format!("［ノート］{l}")));
        }
        parts.push(Part { name: format!("スライド {}", i + 1), lines, ..Default::default() });
    }
    Ok(Document { kind: "slides", parts })
}

fn open_document(path: &Path) -> Result<Document, String> {
    let mut zip = open(path)?;
    let body = xml(&mut zip, "content.xml").ok_or("読めないファイルです")?;
    let slides = ext_of(path) == "odp";
    let mut parts = if slides { Vec::new() } else { vec![Part::default()] };
    // (Text can hold notes, which hold text.)
    let (mut line, mut depth, mut row, mut cell) = (String::new(), 0, 0, 0);
    walk(&body, |n| match n {
        Node::Open("page", _) if slides => {
            let name = format!("スライド {}", parts.len() + 1);
            parts.push(Part { name, ..Default::default() });
        }
        Node::Open("p" | "h", _) => depth += 1,
        Node::Close("p" | "h") => {
            depth -= 1;
            if depth == 0 && row == 0 {
                let l = std::mem::take(&mut line);
                if let Some(p) = parts.last_mut().filter(|_| !slides || !l.trim().is_empty()) {
                    p.lines.push(l);
                }
            }
        }
        Node::Open("table-row", _) => {
            row += 1;
            cell = 0;
        }
        Node::Open("table-cell", _) => {
            if cell > 0 {
                line.push('\t');
            }
            cell += 1;
        }
        Node::Close("table-row") => {
            row -= 1;
            let l = std::mem::take(&mut line);
            if let Some(p) = parts.last_mut() {
                p.lines.push(l);
            }
        }
        Node::Open("tab", _) => line.push('\t'),
        Node::Open("s", a) => line.push_str(&" ".repeat(a("text:c").and_then(|c| c.parse().ok()).unwrap_or(1usize).min(200))),
        Node::Open("line-break", _) => line.push(' '),
        Node::Text(t) if depth > 0 => line.push_str(t),
        _ => {}
    });
    Ok(Document { kind: if slides { "slides" } else { "text" }, parts })
}

/* ---------- sheets ---------- */

fn sheets(path: &Path) -> Result<Document, String> {
    use calamine::Reader;
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let mut book = calamine::open_workbook_auto_from_rs(Cursor::new(bytes)).map_err(|_| "パスワード付きか、読めないファイルです")?;
    let mut parts = Vec::new();
    for name in book.sheet_names() {
        // (Charts and macros are sheets too, without cells.)
        let Ok(range) = book.worksheet_range(&name) else { continue };
        let cells = range.rows().map(|r| r.iter().map(cell_text).collect()).collect();
        parts.push(Part { name, cells, at: range.start().unwrap_or((0, 0)), ..Default::default() });
    }
    Ok(Document { kind: "sheets", parts })
}

fn cell_text(c: &calamine::Data) -> String {
    use calamine::Data;
    match c {
        Data::Empty => String::new(),
        Data::DateTime(d) if d.is_datetime() => {
            let (y, mo, day, h, mi, s, _) = d.to_ymd_hms_milli();
            let date = format!("{y:04}/{mo:02}/{day:02}");
            match (h, mi, s) {
                (0, 0, 0) => date,
                // A time without a date.
                _ if d.as_f64() < 1.0 => format!("{h}:{mi:02}"),
                _ => format!("{date} {h}:{mi:02}"),
            }
        }
        // 0.1 + 0.2 is kept as 0.30000000000000004: as Excel shows it, 15 digits.
        Data::Float(f) => {
            let short: f64 = format!("{f:.14e}").parse().unwrap_or(*f);
            short.to_string()
        }
        other => other.to_string(),
    }
}

/// 0 → "A", 27 → "AB".
fn column(mut n: u32) -> String {
    let mut s = String::new();
    loop {
        s.insert(0, (b'A' + (n % 26) as u8) as char);
        if n < 26 {
            return s;
        }
        n = n / 26 - 1;
    }
}

/* ---------- PDF ---------- */

fn pdf(path: &Path) -> Result<Document, String> {
    let doc = lopdf::Document::load(path).map_err(|_| "読めないファイルです")?;
    if doc.is_encrypted() {
        return Err("パスワードで保護された PDF です".into());
    }
    let parts = doc
        .get_pages()
        .keys()
        .map(|n| Part {
            name: format!("{n} ページ"),
            lines: doc.extract_text(&[*n]).unwrap_or_default().lines().map(tidy).filter(|l| !l.trim().is_empty()).collect(),
            ..Default::default()
        })
        .collect();
    Ok(Document { kind: "pages", parts })
}

/// Spaces told as control characters, and "⼄" (a radical, in PDFs made from some fonts) for "乙".
fn tidy(line: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    let mut out = String::with_capacity(line.len());
    for c in line.chars() {
        match c {
            '\u{2e80}'..='\u{2fdf}' => out.extend(std::iter::once(c).nfkc()),
            c if c.is_control() && c != '\t' => out.push(' '),
            c => out.push(c),
        }
    }
    out
}

/* ---------- what the rest of Folio asks for ---------- */

/// Every line with the place it is at ("売上!B3", "スライド 2"; empty: nothing to say).
pub fn lines(doc: Document) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for p in doc.parts {
        for (r, row) in p.cells.iter().enumerate() {
            for (c, text) in row.iter().enumerate().filter(|(_, t)| !t.is_empty()) {
                out.push((format!("{}!{}{}", p.name, column(p.at.1 + c as u32), p.at.0 as usize + r + 1), text.replace(['\r', '\n'], " ")));
            }
        }
        out.extend(p.lines.into_iter().map(|l| (p.name.clone(), l)));
    }
    out
}

/// As one text, for comparing two documents.
pub fn as_text(doc: Document) -> String {
    let mut out = Vec::new();
    let titled = doc.parts.len() > 1 || doc.kind == "sheets";
    for p in doc.parts {
        if titled && !p.name.is_empty() {
            out.push(format!("【{}】", p.name));
        }
        out.extend(p.cells.iter().map(|r| r.join("\t").replace(['\r', '\n'], " ")));
        out.extend(p.lines);
    }
    out.join("\n")
}

/// The text of a document that is not a file here (an earlier version in git).
pub fn text_of_bytes(name: &Path, bytes: &[u8]) -> Result<String, String> {
    static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = std::env::temp_dir().join(format!("folio-old-{}-{n}.{}", std::process::id(), ext_of(name)));
    let text = std::fs::write(&tmp, bytes).map_err(|e| e.to_string()).and_then(|_| read(&tmp)).map(as_text);
    std::fs::remove_file(&tmp).ok();
    text
}

/// The start of a document, for the preview.
#[tauri::command]
pub async fn read_document(path: String) -> Result<Document, String> {
    const LINES: usize = 2000;
    tauri::async_runtime::spawn_blocking(move || {
        let mut doc = read(Path::new(&path))?;
        for p in &mut doc.parts {
            p.lines.truncate(LINES);
            p.cells.truncate(300);
            p.cells.iter_mut().for_each(|r| r.truncate(50));
        }
        doc.parts.truncate(200);
        Ok(doc)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn pack(name: &str, files: &[(&str, &str)]) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("folio-doc-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join(name);
        let mut z = zip::ZipWriter::new(File::create(&p).unwrap());
        for (n, t) in files {
            z.start_file(*n, zip::write::SimpleFileOptions::default()).unwrap();
            z.write_all(t.as_bytes()).unwrap();
        }
        z.finish().unwrap();
        p
    }

    #[test]
    fn reads_word() {
        let body = r#"<w:document><w:body><w:p><w:r><w:t>契約書 A&amp;B</w:t></w:r><w:r><w:tab/><w:t xml:space="preserve"> 第 1 条</w:t></w:r></w:p>
          <w:tbl><w:tr><w:tc><w:p><w:r><w:t>品名</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>単価</w:t></w:r></w:p><w:p><w:r><w:t>（円）</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
          <w:p><mc:AlternateContent><mc:Choice><w:t>図</w:t></mc:Choice><mc:Fallback><w:t>図</w:t></mc:Fallback></mc:AlternateContent></w:p></w:body></w:document>"#;
        let p = pack("a.docx", &[("word/document.xml", body), ("word/comments.xml", "<w:comments><w:p><w:t>要確認</w:t></w:p></w:comments>")]);
        let d = read(&p).unwrap();
        assert_eq!(d.parts[0].lines, ["契約書 A&B\t 第 1 条", "品名\t単価 （円）", "図"]);
        assert_eq!((d.parts[1].name.as_str(), d.parts[1].lines[0].as_str()), ("コメント", "要確認"));
        assert!(read(&pack("b.docx", &[("x", "")])).is_err());
    }

    #[test]
    fn reads_slides_in_order() {
        let rel = |id: &str, kind: &str, to: &str| format!(r#"<Relationship Id="{id}" Type="http://x/{kind}" Target="{to}"/>"#);
        let p = pack(
            "a.pptx",
            &[
                ("ppt/presentation.xml", r#"<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId3"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>"#),
                ("ppt/_rels/presentation.xml.rels", &format!("<Relationships>{}{}</Relationships>", rel("rId2", "slide", "slides/slide1.xml"), rel("rId3", "slide", "slides/slide2.xml"))),
                ("ppt/slides/slide1.xml", "<p:sld><a:p><a:r><a:t>あとの頁</a:t></a:r></a:p></p:sld>"),
                ("ppt/slides/slide2.xml", "<p:sld><a:p><a:r><a:t>表紙</a:t></a:r></a:p><a:p/></p:sld>"),
                ("ppt/slides/_rels/slide2.xml.rels", &rel("rId1", "notesSlide", "../notesSlides/notesSlide1.xml")),
                ("ppt/notesSlides/notesSlide1.xml", "<p:notes><a:p><a:t>挨拶から</a:t></a:p><a:p><a:t>1</a:t></a:p></p:notes>"),
            ],
        );
        let d = lines(read(&p).unwrap());
        let d: Vec<_> = d.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
        assert_eq!(d, [("スライド 1", "表紙"), ("スライド 1", "［ノート］挨拶から"), ("スライド 2", "あとの頁")]);
    }

    #[test]
    fn reads_sheets() {
        let p = pack(
            "a.xlsx",
            &[
                ("[Content_Types].xml", r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>"#),
                ("_rels/.rels", r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#),
                ("xl/workbook.xml", r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="売上" sheetId="1" r:id="rId1"/></sheets></workbook>"#),
                ("xl/_rels/workbook.xml.rels", r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#),
                ("xl/styles.xml", r#"<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>"#),
                ("xl/worksheets/sheet1.xml", r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="2"><c r="B2" t="inlineStr"><is><t>りんご</t></is></c><c r="C2"><v>0.30000000000000004</v></c><c r="D2" s="1"><v>46382</v></c></row></sheetData></worksheet>"#),
            ],
        );
        let d = lines(read(&p).unwrap());
        let d: Vec<_> = d.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
        assert_eq!(d, [("売上!B2", "りんご"), ("売上!C2", "0.3"), ("売上!D2", "2026/12/26")]);
        assert_eq!([column(0), column(25), column(26), column(701), column(702)], ["A", "Z", "AA", "ZZ", "AAA"]);
    }

    #[test]
    fn reads_open_document() {
        let p = pack("a.odt", &[("content.xml", r#"<o><text:h>題</text:h><text:p>あ<text:s text:c="2"/>い</text:p><table:table-row><table:table-cell><text:p>a</text:p></table:table-cell><table:table-cell><text:p>b</text:p></table:table-cell></table:table-row></o>"#)]);
        assert_eq!(read(&p).unwrap().parts[0].lines, ["題", "あ  い", "a\tb"]);
    }

    #[test]
    fn tidies_pdf_text() {
        assert_eq!(tidy("以下「\u{2f04}」\u{1}A\tB"), "以下「乙」 A\tB");
    }

    #[test]
    fn broken_files_are_only_errors() {
        let dir = std::env::temp_dir().join(format!("folio-doc-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for n in ["x.pdf", "x.docx", "x.xls", "x.xlsx", "x.odp"] {
            let p = dir.join(n);
            std::fs::write(&p, b"%PDF-1.7 broken \xD0\xCF\x11\xE0").unwrap();
            assert!(read(&p).is_err(), "{n}");
        }
        assert!(label(Path::new("~$a.docx")).is_none());
    }
}
