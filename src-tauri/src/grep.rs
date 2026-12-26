//! Searching inside files (like Sakura Editor's Grep): regular expressions, file name patterns,
//! sub folders, and automatic encoding detection (UTF-8/16, Shift_JIS, EUC-JP, …).
//! Results stream to the UI as "grep-hits" events; "grep-done" ends a run.

use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use rayon::prelude::*;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{AppHandle, Emitter, State};

const MAX_HITS: usize = 20_000;
const MAX_FILE: u64 = 64 * 1024 * 1024;

#[derive(Default)]
pub struct GrepState(Arc<AtomicU64>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrepOpts {
    pattern: String,
    regex: bool,
    case_sensitive: bool,
    whole_word: bool,
    root: String,
    /// "*.txt;*.md" — empty means every file.
    include: String,
    subdirs: bool,
    hidden: bool,
    excludes: Vec<String>,
    /// Also search files that are only online, downloading them.
    #[serde(default)]
    online: bool,
    /// Also the text in Office and PDF files.
    #[serde(default)]
    documents: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GrepHit {
    path: String,
    line: usize,
    column: usize,
    /// The line split into [text, is_match] pieces, for highlighting.
    parts: Vec<(String, bool)>,
    encoding: &'static str,
    /// In a document: the cell, slide or page.
    #[serde(skip_serializing_if = "String::is_empty")]
    place: String,
}

#[derive(Serialize, Clone)]
struct HitsEvent {
    id: u64,
    hits: Vec<GrepHit>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DoneEvent {
    id: u64,
    files: usize,
    matched_files: usize,
    hits: usize,
    millis: u64,
    truncated: bool,
    cancelled: bool,
    /// Files left out because they are only online (reading would download them).
    online: usize,
    /// How much searching those too would download.
    online_bytes: u64,
    error: Option<String>,
}

/// Builds the matcher shared by Grep and the regex mode of file name search.
pub fn build_regex(pattern: &str, regex: bool, case_sensitive: bool, whole_word: bool) -> Result<Regex, String> {
    let mut p = if regex { pattern.to_string() } else { regex::escape(pattern) };
    if whole_word {
        p = format!(r"\b(?:{p})\b");
    }
    RegexBuilder::new(&p)
        .case_insensitive(!case_sensitive)
        .size_limit(50 << 20)
        .build()
        .map_err(|e| format!("正規表現が正しくありません: {}", e.to_string().lines().last().unwrap_or("")))
}

fn build_globs(include: &str) -> Result<Option<GlobSet>, String> {
    let pats: Vec<&str> = include.split([';', ',', ' ']).map(str::trim).filter(|s| !s.is_empty()).collect();
    if pats.is_empty() || pats == ["*"] || pats == ["*.*"] {
        return Ok(None);
    }
    let mut b = GlobSetBuilder::new();
    for p in pats {
        b.add(GlobBuilder::new(p).case_insensitive(true).literal_separator(true).build().map_err(|e| format!("ファイル指定 {p}: {e}"))?);
    }
    b.build().map(Some).map_err(|e| e.to_string())
}

/// Decodes text in whatever encoding it is in. None for binary files.
pub(crate) fn decode(bytes: &[u8]) -> Option<(String, &'static str)> {
    if let Some((enc, bom)) = encoding_rs::Encoding::for_bom(bytes) {
        let (text, _) = enc.decode_without_bom_handling(&bytes[bom..]);
        return Some((text.into_owned(), enc.name()));
    }
    // A NUL byte early on means binary (images, executables, …).
    if bytes.iter().take(8000).any(|&b| b == 0) {
        return None;
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return Some((s.to_string(), "UTF-8"));
    }
    let mut det = chardetng::EncodingDetector::new();
    det.feed(bytes, true);
    let enc = det.guess(Some(b"jp"), true);
    let (text, _, _) = enc.decode(bytes);
    Some((text.into_owned(), enc.name()))
}

fn search_file(path: &Path, re: &Regex, budget: &AtomicUsize, documents: bool) -> Vec<GrepHit> {
    let Ok(meta) = std::fs::metadata(path) else { return Vec::new() };
    if meta.len() > MAX_FILE {
        return Vec::new();
    }
    if let Some(kind) = crate::document::label(path) {
        let doc = documents.then(|| crate::document::read(path).ok()).flatten().map(crate::document::lines).unwrap_or_default();
        return search_lines(path, doc.iter().map(|(p, t)| (p.as_str(), t.as_str())), kind, re, budget);
    }
    let Ok(bytes) = std::fs::read(path) else { return Vec::new() };
    let Some((text, encoding)) = decode(&bytes) else { return Vec::new() };
    search_lines(path, text.split('\n').map(|l| ("", l.strip_suffix('\r').unwrap_or(l))), encoding, re, budget)
}

/// `lines`: where each is (in a document) and its text.
fn search_lines<'a>(path: &Path, lines: impl Iterator<Item = (&'a str, &'a str)>, encoding: &'static str, re: &Regex, budget: &AtomicUsize) -> Vec<GrepHit> {
    let mut hits = Vec::new();
    for (i, (place, line)) in lines.enumerate() {
        let mut matches = re.find_iter(line).filter(|m| !m.is_empty()).peekable();
        let Some(first) = matches.peek().map(|m| m.start()) else { continue };
        if budget.fetch_add(1, Ordering::Relaxed) >= MAX_HITS {
            break;
        }
        // Long lines (minified files): keep some context around the first match.
        let (from, to) = if line.len() > 600 {
            let from = line.floor_char_boundary(first.saturating_sub(120));
            (from, line.floor_char_boundary((from + 480).min(line.len())))
        } else {
            (0, line.len())
        };
        let mut parts = Vec::new();
        let mut at = from;
        for m in matches {
            if m.start() >= to {
                break;
            }
            let (s, e) = (m.start().max(at), m.end().min(to));
            if s > at {
                parts.push((line[at..s].to_string(), false));
            }
            if e > s {
                parts.push((line[s..e].to_string(), true));
            }
            at = e;
        }
        if at < to {
            parts.push((line[at..to].to_string(), false));
        }
        let column = line[..first].chars().count() + 1;
        hits.push(GrepHit { path: path.to_string_lossy().into_owned(), line: i + 1, column, parts, encoding, place: place.to_string() });
    }
    hits
}

#[tauri::command]
pub fn grep_start(app: AppHandle, state: State<GrepState>, id: u64, opts: GrepOpts) -> Result<(), String> {
    let re = build_regex(&opts.pattern, opts.regex, opts.case_sensitive, opts.whole_word)?;
    let globs = build_globs(&opts.include)?;
    let current = state.0.clone();
    current.store(id, Ordering::SeqCst);

    std::thread::spawn(move || {
        let started = Instant::now();
        let alive = || current.load(Ordering::SeqCst) == id;
        let excludes: std::collections::HashSet<String> = opts.excludes.iter().cloned().collect();

        // 1. Collect the files to look at.
        let mut walker = jwalk::WalkDir::new(&opts.root).skip_hidden(!opts.hidden).follow_links(false);
        if !opts.subdirs {
            walker = walker.max_depth(1);
        }
        let ex = excludes.clone();
        let files: Vec<PathBuf> = walker
            .process_read_dir(move |_, _, _, children| {
                children.retain(|e| e.as_ref().map(|e| !ex.contains(e.file_name.to_string_lossy().as_ref())).unwrap_or(false));
            })
            .into_iter()
            .flatten()
            .filter(|e| e.file_type.is_file())
            .filter(|e| globs.as_ref().is_none_or(|g| g.is_match(Path::new(&e.file_name))))
            .map(|e| e.path())
            .collect();

        // 2. Search them in parallel, sending results in batches.
        let budget = AtomicUsize::new(0);
        let matched_files = AtomicUsize::new(0);
        let online = AtomicUsize::new(0);
        let online_bytes = AtomicU64::new(0);
        let buffer: Mutex<(Vec<GrepHit>, Instant)> = Mutex::new((Vec::new(), Instant::now()));
        let flush = |force: bool| {
            let mut b = buffer.lock().unwrap();
            if !b.0.is_empty() && (force || b.0.len() >= 300 || b.1.elapsed().as_millis() > 120) {
                let hits = std::mem::take(&mut b.0);
                b.1 = Instant::now();
                let _ = app.emit("grep-hits", HitsEvent { id, hits });
            }
        };
        files.par_iter().for_each(|f| {
            if !alive() || budget.load(Ordering::Relaxed) >= MAX_HITS {
                return;
            }
            if let Ok(m) = std::fs::metadata(f)
                && m.len() <= MAX_FILE
                && crate::cloud::online_only(f, &m)
            {
                if !opts.online {
                    online.fetch_add(1, Ordering::Relaxed);
                    online_bytes.fetch_add(m.len(), Ordering::Relaxed);
                    return;
                }
                crate::cloud::allow(f);
            }
            let hits = search_file(f, &re, &budget, opts.documents);
            if !hits.is_empty() {
                matched_files.fetch_add(1, Ordering::Relaxed);
                buffer.lock().unwrap().0.extend(hits);
                flush(false);
            }
        });
        flush(true);
        let total = budget.load(Ordering::Relaxed).min(MAX_HITS);
        let _ = app.emit(
            "grep-done",
            DoneEvent {
                id,
                files: files.len(),
                matched_files: matched_files.load(Ordering::Relaxed),
                hits: total,
                millis: started.elapsed().as_millis() as u64,
                truncated: budget.load(Ordering::Relaxed) >= MAX_HITS,
                cancelled: !alive(),
                online: online.load(Ordering::Relaxed),
                online_bytes: online_bytes.load(Ordering::Relaxed),
                error: None,
            },
        );
    });
    Ok(())
}

#[tauri::command]
pub fn grep_cancel(state: State<GrepState>) {
    state.0.fetch_add(1_000_000, Ordering::SeqCst);
}

/// Opens a file at a line with the editor chosen in settings. `template` uses {path} and
/// {line}, e.g. `code -g {path}:{line}` or `sakura.exe -Y={line} {path}`.
#[tauri::command]
pub fn open_in_editor(template: String, path: String, line: usize) -> Result<(), String> {
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    for c in template.trim().chars() {
        match c {
            '"' => quoted = !quoted,
            c if c.is_whitespace() && !quoted => {
                if !cur.is_empty() {
                    args.push(std::mem::take(&mut cur));
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        args.push(cur);
    }
    let args: Vec<String> = args.into_iter().map(|a| a.replace("{path}", &path).replace("{line}", &line.to_string())).collect();
    let (prog, rest) = args.split_first().ok_or("エディタのコマンドが空です")?;
    #[cfg(target_os = "macos")]
    let prog = if prog == "code" && which("code").is_none() {
        // VS Code installed but its `code` command not added to PATH.
        "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code".to_string()
    } else {
        prog.clone()
    };
    std::process::Command::new(&prog)
        .args(rest)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("{prog} を起動できません: {e}"))
}

#[cfg(target_os = "macos")]
fn which(cmd: &str) -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|p| std::env::split_paths(&p).map(|d| d.join(cmd)).find(|f| f.is_file()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, bytes).unwrap();
        p
    }

    #[test]
    fn finds_text_in_japanese_encodings() {
        let dir = std::env::temp_dir().join(format!("folio-grep-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let text = "一行目\r\n会議の議事録です\r\n三行目";
        let (sjis, _, _) = encoding_rs::SHIFT_JIS.encode(text);
        let (euc, _, _) = encoding_rs::EUC_JP.encode(text);
        let mut utf16 = vec![0xFF, 0xFE];
        utf16.extend(text.encode_utf16().flat_map(|u| u.to_le_bytes()));
        let files = [
            write(&dir, "utf8.txt", text.as_bytes()),
            write(&dir, "sjis.txt", &sjis),
            write(&dir, "euc.txt", &euc),
            write(&dir, "utf16.txt", &utf16),
        ];
        let re = build_regex("議事.", true, false, false).unwrap();
        for f in &files {
            let hits = search_file(f, &re, &AtomicUsize::new(0), true);
            assert_eq!(hits.len(), 1, "{f:?}");
            assert_eq!(hits[0].line, 2, "{f:?}");
            assert_eq!(hits[0].column, 4, "{f:?}");
            let matched: String = hits[0].parts.iter().filter(|p| p.1).map(|p| p.0.as_str()).collect();
            assert_eq!(matched, "議事録", "{f:?}");
        }
        assert_eq!(search_file(&files[1], &re, &AtomicUsize::new(0), true)[0].encoding, "Shift_JIS");
        // Binary files are skipped.
        let bin = write(&dir, "bin.dat", b"\x00\x01\x02 \xE8\xAD\xB0\xE4\xBA\x8B");
        assert!(search_file(&bin, &re, &AtomicUsize::new(0), true).is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn literal_word_and_case_options() {
        let re = build_regex("a.b", false, false, false).unwrap();
        assert!(re.is_match("xA.Bx") && !re.is_match("axb"));
        let re = build_regex("cat", false, true, true).unwrap();
        assert!(re.is_match("a cat here") && !re.is_match("concatenate") && !re.is_match("Cat"));
        assert!(build_regex("(", true, false, false).is_err());
    }

    #[test]
    fn file_patterns() {
        let g = build_globs("*.txt; *.MD").unwrap().unwrap();
        assert!(g.is_match("a.txt") && g.is_match("b.md") && !g.is_match("c.rs"));
        assert!(build_globs("").unwrap().is_none());
    }
}
