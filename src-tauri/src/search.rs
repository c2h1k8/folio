//! Everything-style instant file search: every file and folder name under the chosen roots is
//! kept in memory, built in the background on launch and kept current with a file watcher.

use notify::{EventKind, RecursiveMode, Watcher};
use rayon::prelude::*;
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, RwLock};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tauri::State;
use unicode_normalization::UnicodeNormalization;

struct Item {
    /// Full path, NFC-normalized (macOS stores many Japanese names decomposed).
    path: Box<str>,
    /// Byte offset where the file name starts in `path`.
    name_at: u32,
    is_dir: bool,
}

impl Item {
    fn name(&self) -> &str {
        &self.path[self.name_at as usize..]
    }
}

#[derive(Clone, Default)]
struct Config {
    roots: Vec<PathBuf>,
    excludes: HashSet<String>,
    hidden: bool,
}

#[derive(Default)]
pub struct SearchIndex {
    items: Arc<RwLock<Vec<Item>>>,
    config: Arc<RwLock<Config>>,
    building: Arc<AtomicBool>,
    /// Bumped on every reconfigure so an outdated background build stops.
    generation: Arc<AtomicU64>,
    watcher: Mutex<Option<notify::RecommendedWatcher>>,
}

fn nfc(s: &str) -> String {
    if s.is_ascii() { s.to_string() } else { s.nfc().collect() }
}

fn make_item(path: &Path, is_dir: bool) -> Item {
    let p = nfc(&path.to_string_lossy());
    let name_at = p.rfind(['/', '\\']).map(|i| i + 1).unwrap_or(0) as u32;
    Item { path: p.into_boxed_str(), name_at, is_dir }
}

impl Config {
    /// Whether a path (below a root) should be left out of the index.
    fn skip(&self, path: &Path) -> bool {
        let root = self.roots.iter().find(|r| path.starts_with(r));
        let rel = root.and_then(|r| path.strip_prefix(r).ok()).unwrap_or(path);
        rel.components().any(|c| {
            let n = c.as_os_str().to_string_lossy();
            (!self.hidden && n.starts_with('.')) || self.excludes.contains(n.as_ref())
        })
    }
}

fn walk(cfg: &Config, root: &Path, out: &mut Vec<Item>, gen_now: impl Fn() -> bool, mut flush: impl FnMut(&mut Vec<Item>)) {
    let excludes = cfg.excludes.clone();
    let hidden = cfg.hidden;
    let walker = jwalk::WalkDir::new(root)
        .skip_hidden(!hidden)
        .follow_links(false)
        .process_read_dir(move |_, _, _, children| {
            children.retain(|e| {
                e.as_ref()
                    .map(|e| !excludes.contains(e.file_name.to_string_lossy().as_ref()))
                    .unwrap_or(false)
            });
        });
    for entry in walker.into_iter().flatten() {
        if entry.depth == 0 {
            continue;
        }
        out.push(make_item(&entry.path(), entry.file_type.is_dir()));
        if out.len() >= 20_000 {
            if !gen_now() {
                return;
            }
            flush(out);
        }
    }
}

fn default_roots() -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = dirs::home_dir().into_iter().collect();
    #[cfg(target_os = "macos")]
    roots.push(PathBuf::from("/Applications"));
    roots
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    indexed: usize,
    building: bool,
    roots: Vec<String>,
}

/// (Re)builds the index for the given roots and starts watching them.
/// Empty `roots` means the defaults (home folder, plus Applications on macOS).
#[tauri::command]
pub fn search_configure(state: State<SearchIndex>, roots: Vec<String>, excludes: Vec<String>, hidden: bool) -> Status {
    let roots: Vec<PathBuf> = if roots.is_empty() { default_roots() } else { roots.into_iter().map(PathBuf::from).collect() };
    let roots: Vec<PathBuf> = roots.into_iter().filter(|r| r.is_dir()).collect();
    let cfg = Config { roots: roots.clone(), excludes: excludes.into_iter().collect(), hidden };
    *state.config.write().unwrap() = cfg.clone();

    let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
    state.items.write().unwrap().clear();
    state.building.store(true, Ordering::SeqCst);

    let (items, building, gen_ref) = (state.items.clone(), state.building.clone(), state.generation.clone());
    let build_cfg = cfg.clone();
    std::thread::spawn(move || {
        let cfg = build_cfg;
        let current = || gen_ref.load(Ordering::SeqCst) == generation;
        for root in &cfg.roots {
            let mut buf = Vec::new();
            walk(&cfg, root, &mut buf, current, |b| items.write().unwrap().append(b));
            if !current() {
                return;
            }
            items.write().unwrap().append(&mut buf);
        }
        if current() {
            items.write().unwrap().shrink_to_fit();
            building.store(false, Ordering::SeqCst);
        }
    });

    start_watcher(&state, &cfg);
    status_of(&state)
}

fn start_watcher(state: &SearchIndex, cfg: &Config) {
    let (tx, rx) = mpsc::channel::<PathBuf>();
    let Ok(mut watcher) = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(ev) = res else { return };
        // Content changes don't affect names; only creations, deletions and renames matter.
        if matches!(ev.kind, EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(notify::event::ModifyKind::Name(_)) | EventKind::Any) {
            for p in ev.paths {
                let _ = tx.send(p);
            }
        }
    }) else {
        return;
    };
    for r in &cfg.roots {
        let _ = watcher.watch(r, RecursiveMode::Recursive);
    }
    *state.watcher.lock().unwrap() = Some(watcher);

    let (items, config) = (state.items.clone(), state.config.clone());
    std::thread::spawn(move || {
        // Batch changes for half a second, then apply them together. Ends when the watcher is replaced.
        while let Ok(first) = rx.recv() {
            let mut changed = HashSet::from([first]);
            let deadline = Instant::now() + Duration::from_millis(500);
            while let Some(left) = deadline.checked_duration_since(Instant::now()) {
                match rx.recv_timeout(left) {
                    Ok(p) => {
                        changed.insert(p);
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => break,
                    Err(_) => return,
                }
            }
            let cfg = config.read().unwrap().clone();
            apply_changes(&items, &cfg, changed);
        }
    });
}

/// Re-reads each changed path: drop it (and anything below it) from the index, then add back
/// whatever exists there now.
fn apply_changes(items: &RwLock<Vec<Item>>, cfg: &Config, changed: HashSet<PathBuf>) {
    let changed: Vec<PathBuf> = changed.into_iter().filter(|p| !cfg.skip(p)).collect();
    if changed.is_empty() {
        return;
    }
    let keys: HashSet<String> = changed.iter().map(|p| nfc(&p.to_string_lossy())).collect();
    let mut fresh = Vec::new();
    for p in &changed {
        if let Ok(meta) = std::fs::symlink_metadata(p) {
            fresh.push(make_item(p, meta.is_dir()));
            if meta.is_dir() {
                walk(cfg, p, &mut fresh, || true, |_| {});
            }
        }
    }
    let mut list = items.write().unwrap();
    list.retain(|it| {
        let path: &str = &it.path;
        // Remove the path itself and everything under it.
        !keys.iter().any(|k| path == k || (path.starts_with(k.as_str()) && matches!(path.as_bytes().get(k.len()), Some(b'/') | Some(b'\\'))))
    });
    list.append(&mut fresh);
}

#[tauri::command]
pub fn search_status(state: State<SearchIndex>) -> Status {
    status_of(&state)
}

fn status_of(state: &SearchIndex) -> Status {
    Status {
        indexed: state.items.read().unwrap().len(),
        building: state.building.load(Ordering::SeqCst),
        roots: state.config.read().unwrap().roots.iter().map(|r| r.to_string_lossy().into_owned()).collect(),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    path: String,
    name: String,
    parent: String,
    is_dir: bool,
    size: u64,
    modified: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    hits: Vec<Hit>,
    total: usize,
    indexed: usize,
    building: bool,
    millis: u64,
}

/// ASCII case-insensitive substring test without allocating (`needle` is already lowercase).
fn contains_ci(hay: &str, needle: &str) -> bool {
    let (h, n) = (hay.as_bytes(), needle.as_bytes());
    n.is_empty() || (h.len() >= n.len() && h.windows(n.len()).any(|w| w.eq_ignore_ascii_case(n)))
}

/// Space-separated terms must all match the name (or the full path when a term contains a
/// path separator). `kind`: "all" | "dir" | "file". `scope`: only results under this folder.
#[tauri::command]
pub async fn search_query(
    state: State<'_, SearchIndex>,
    query: String,
    kind: String,
    scope: Option<String>,
    limit: usize,
    regex: Option<bool>,
    case_sensitive: Option<bool>,
) -> Result<SearchResult, String> {
    let started = Instant::now();
    let case_sensitive = case_sensitive.unwrap_or(false);
    // Regex mode: one pattern matched against the name (or the full path if it mentions a separator).
    let re = if regex.unwrap_or(false) && !query.trim().is_empty() {
        Some(crate::grep::build_regex(query.trim(), true, case_sensitive, false)?)
    } else {
        None
    };
    let path_re = query.contains(['/', '\\']);
    let q = if case_sensitive { nfc(&query) } else { nfc(&query.to_lowercase()) };
    let items = state.items.clone();
    let building = state.building.load(Ordering::SeqCst);
    let scope = scope.map(|s| nfc(&s));

    let (hits, total, indexed) = tauri::async_runtime::spawn_blocking(move || {
        let terms: Vec<&str> = q.split_whitespace().collect();
        let list = items.read().unwrap();
        let indexed = list.len();
        if terms.is_empty() && re.is_none() {
            return (Vec::new(), 0, indexed);
        }
        let first = terms.first().copied().unwrap_or("");
        let mut found: Vec<(u8, usize, usize)> = list
            .par_iter()
            .enumerate()
            .filter_map(|(i, it)| {
                if (kind == "dir" && !it.is_dir) || (kind == "file" && it.is_dir) {
                    return None;
                }
                if let Some(sc) = &scope {
                    let p: &str = &it.path;
                    if !(p.starts_with(sc.as_str()) && matches!(p.as_bytes().get(sc.len()), Some(b'/') | Some(b'\\'))) {
                        return None;
                    }
                }
                let name = it.name();
                if let Some(re) = &re {
                    return re.is_match(if path_re { &it.path } else { name }).then_some((2, it.path.len(), i));
                }
                for t in &terms {
                    let hay = if t.contains(['/', '\\']) { &*it.path } else { name };
                    let ok = if case_sensitive { hay.contains(t) } else { contains_ci(hay, t) };
                    if !ok {
                        return None;
                    }
                }
                // Exact name first, then names starting with the query, then the rest.
                let rank = if name.eq_ignore_ascii_case(&q) {
                    0
                } else if name.len() >= first.len() && name.as_bytes()[..first.len()].eq_ignore_ascii_case(first.as_bytes()) {
                    1
                } else {
                    2
                };
                Some((rank, it.path.len(), i))
            })
            .collect();
        let total = found.len();
        if found.len() > limit {
            found.select_nth_unstable(limit);
            found.truncate(limit);
        }
        found.sort_unstable();
        let hits = found
            .into_iter()
            .map(|(_, _, i)| {
                let it = &list[i];
                let meta = std::fs::metadata(&*it.path).ok();
                Hit {
                    path: it.path.to_string(),
                    name: it.name().to_string(),
                    parent: it.path[..(it.name_at as usize).saturating_sub(1)].to_string(),
                    is_dir: it.is_dir,
                    size: meta.as_ref().filter(|m| m.is_file()).map(|m| m.len()).unwrap_or(0),
                    modified: meta
                        .and_then(|m| m.modified().ok())
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0),
                }
            })
            .collect();
        (hits, total, indexed)
    })
    .await
    .map_err(|e| e.to_string())?;

    Ok(SearchResult { hits, total, indexed, building, millis: started.elapsed().as_millis() as u64 })
}
