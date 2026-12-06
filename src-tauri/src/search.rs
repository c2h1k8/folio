//! Everything-style instant file search: every file and folder name under the chosen roots is
//! kept in memory, built in the background on launch and kept current with a file watcher.
//!
//! Memory layout (Folio stays resident, so this matters): folder paths are stored once in a
//! folder table, and names live in one shared string arena. Each item is 24 bytes plus its
//! name, roughly 55 MB for a million items instead of ~130 MB with a full path per item.

use notify::{EventKind, RecursiveMode, Watcher};
use rayon::prelude::*;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::State;
use unicode_normalization::UnicodeNormalization;

const SEP: char = if cfg!(windows) { '\\' } else { '/' };

#[derive(Clone, Copy)]
struct Item {
    dir: u32,
    name_off: u32,
    name_len: u16,
    is_dir: bool,
    /// Seconds since the Unix epoch.
    mtime: u32,
    size: u64,
}

#[derive(Default)]
struct Index {
    items: Vec<Item>,
    names: String,
    /// Folder paths (NFC); None once removed.
    dirs: Vec<Option<Arc<str>>>,
    dir_ids: HashMap<Arc<str>, u32>,
    /// Bytes in `names` no longer used by any item.
    garbage: usize,
}

impl Index {
    fn clear(&mut self) {
        *self = Index::default();
    }

    fn dir_id(&mut self, path: &str) -> u32 {
        if let Some(&id) = self.dir_ids.get(path) {
            return id;
        }
        let a: Arc<str> = Arc::from(path);
        let id = self.dirs.len() as u32;
        self.dirs.push(Some(a.clone()));
        self.dir_ids.insert(a, id);
        id
    }

    fn push(&mut self, dir: u32, name: &str, is_dir: bool, meta: Meta) {
        let name = if name.len() > u16::MAX as usize { &name[..name.floor_char_boundary(u16::MAX as usize)] } else { name };
        let name_off = self.names.len() as u32;
        self.names.push_str(name);
        self.items.push(Item { dir, name_off, name_len: name.len() as u16, is_dir, mtime: meta.mtime, size: meta.size });
    }

    fn name(&self, it: &Item) -> &str {
        &self.names[it.name_off as usize..it.name_off as usize + it.name_len as usize]
    }

    fn dir(&self, it: &Item) -> &str {
        self.dirs[it.dir as usize].as_deref().unwrap_or("")
    }

    fn path(&self, it: &Item) -> String {
        join(self.dir(it), self.name(it))
    }

    /// Drops dead names from the arena once they take up more than half of it.
    fn maybe_compact(&mut self) {
        if self.garbage < 1 << 20 || self.garbage * 2 < self.names.len() {
            return;
        }
        let mut names = String::with_capacity(self.names.len() - self.garbage);
        for it in &mut self.items {
            let off = names.len() as u32;
            names.push_str(&self.names[it.name_off as usize..it.name_off as usize + it.name_len as usize]);
            it.name_off = off;
        }
        self.names = names;
        self.garbage = 0;
    }
}

fn join(dir: &str, name: &str) -> String {
    let mut p = String::with_capacity(dir.len() + 1 + name.len());
    p.push_str(dir);
    if !dir.ends_with(['/', '\\']) {
        p.push(SEP);
    }
    p.push_str(name);
    p
}

#[derive(Default, Clone, Copy, Debug)]
struct Meta {
    size: u64,
    mtime: u32,
}

impl Meta {
    fn of(m: &std::fs::Metadata) -> Meta {
        let mtime = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs() as u32).unwrap_or(0);
        Meta { size: if m.is_file() { m.len() } else { 0 }, mtime }
    }
}

#[derive(Clone, Default)]
struct Config {
    roots: Vec<PathBuf>,
    excludes: HashSet<String>,
    hidden: bool,
}

#[derive(Default, Clone)]
pub struct SearchIndex {
    index: Arc<RwLock<Index>>,
    config: Arc<RwLock<Config>>,
    building: Arc<AtomicBool>,
    /// Bumped on every reconfigure so an outdated background build stops.
    generation: Arc<AtomicU64>,
    watcher: Arc<Mutex<Option<notify::RecommendedWatcher>>>,
}

fn nfc(s: &str) -> String {
    if s.is_ascii() { s.to_string() } else { s.nfc().collect() }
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

/// One found entry, before it goes into the index.
struct Found {
    parent: Arc<Path>,
    name: std::ffi::OsString,
    is_dir: bool,
    meta: Meta,
}

type Walk = jwalk::WalkDirGeneric<((), Meta)>;

/// Walks `root` (sizes and dates are read in jwalk's parallel workers), handing batches to `sink`.
fn walk(cfg: &Config, root: &Path, alive: impl Fn() -> bool, mut sink: impl FnMut(Vec<Found>)) {
    let excludes = cfg.excludes.clone();
    let walker = Walk::new(root).skip_hidden(!cfg.hidden).follow_links(false).process_read_dir(move |_, _, _, children| {
        children.retain(|e| e.as_ref().map(|e| !excludes.contains(e.file_name.to_string_lossy().as_ref())).unwrap_or(false));
        for c in children.iter_mut().flatten() {
            if let Ok(m) = c.metadata() {
                c.client_state = Meta::of(&m);
            }
        }
    });
    let mut batch = Vec::with_capacity(4096);
    for e in walker.into_iter().flatten() {
        if e.depth == 0 {
            continue;
        }
        batch.push(Found { parent: e.parent_path.clone(), name: e.file_name, is_dir: e.file_type.is_dir(), meta: e.client_state });
        if batch.len() >= 20_000 {
            if !alive() {
                return;
            }
            sink(std::mem::replace(&mut batch, Vec::with_capacity(4096)));
        }
    }
    sink(batch);
}

/// Adds found entries; consecutive entries usually share a folder, so its id is looked up once.
fn insert(index: &RwLock<Index>, found: Vec<Found>) {
    let mut idx = index.write().unwrap();
    let mut last: Option<(Arc<Path>, u32)> = None;
    for f in found {
        let dir = match &last {
            Some((p, id)) if Arc::ptr_eq(p, &f.parent) => *id,
            _ => {
                let id = idx.dir_id(&nfc(&f.parent.to_string_lossy()));
                last = Some((f.parent.clone(), id));
                id
            }
        };
        idx.push(dir, &nfc(&f.name.to_string_lossy()), f.is_dir, f.meta);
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
    state.index.write().unwrap().clear();
    state.building.store(true, Ordering::SeqCst);

    let (index, building, gen_ref) = (state.index.clone(), state.building.clone(), state.generation.clone());
    let build_cfg = cfg.clone();
    std::thread::spawn(move || {
        let cfg = build_cfg;
        let current = || gen_ref.load(Ordering::SeqCst) == generation;
        for root in &cfg.roots {
            walk(&cfg, root, current, |batch| {
                if current() {
                    insert(&index, batch)
                }
            });
            if !current() {
                return;
            }
        }
        if current() {
            let mut idx = index.write().unwrap();
            idx.items.shrink_to_fit();
            idx.names.shrink_to_fit();
            building.store(false, Ordering::SeqCst);
        }
    });

    start_watcher(&state, &cfg);
    status_of(&state)
}

fn start_watcher(state: &SearchIndex, cfg: &Config) {
    // (path, structural): structural = created / removed / renamed, so a folder is walked again;
    // otherwise only the item's own size and date are refreshed.
    let (tx, rx) = mpsc::channel::<(PathBuf, bool)>();
    let Ok(mut watcher) = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(ev) = res else { return };
        let structural = match ev.kind {
            EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(notify::event::ModifyKind::Name(_)) | EventKind::Any | EventKind::Other => true,
            EventKind::Modify(_) => false,
            EventKind::Access(_) => return,
        };
        for p in ev.paths {
            let _ = tx.send((p, structural));
        }
    }) else {
        return;
    };
    for r in &cfg.roots {
        let _ = watcher.watch(r, RecursiveMode::Recursive);
    }
    *state.watcher.lock().unwrap() = Some(watcher);

    let (index, config) = (state.index.clone(), state.config.clone());
    std::thread::spawn(move || {
        // Batch changes for half a second, then apply them together. Ends when the watcher is replaced.
        while let Ok(first) = rx.recv() {
            let mut changed: HashMap<PathBuf, bool> = HashMap::from([first]);
            let deadline = Instant::now() + Duration::from_millis(500);
            while let Some(left) = deadline.checked_duration_since(Instant::now()) {
                match rx.recv_timeout(left) {
                    Ok((p, s)) => *changed.entry(p).or_default() |= s,
                    Err(mpsc::RecvTimeoutError::Timeout) => break,
                    Err(_) => return,
                }
            }
            let cfg = config.read().unwrap().clone();
            apply_changes(&index, &cfg, changed);
        }
    });
}

fn split_parent(p: &str) -> Option<(&str, &str)> {
    let i = p.rfind(['/', '\\'])?;
    let parent = if i == 0 || (cfg!(windows) && p[..i].ends_with(':')) { &p[..=i] } else { &p[..i] };
    Some((parent, &p[i + 1..]))
}

/// Re-reads each changed path: drop it (and, for structural changes, anything below it) from
/// the index, then add back whatever exists there now. Cost is one pass over the index,
/// however many paths changed.
fn apply_changes(index: &RwLock<Index>, cfg: &Config, changed: HashMap<PathBuf, bool>) {
    let changed: Vec<(PathBuf, bool)> = changed.into_iter().filter(|(p, _)| !cfg.skip(p)).collect();
    if changed.is_empty() {
        return;
    }
    let keys: Vec<(String, bool)> = changed.iter().map(|(p, s)| (nfc(&p.to_string_lossy()), *s)).collect();
    let subtree: HashSet<&str> = keys.iter().filter(|(_, s)| *s).map(|(k, _)| k.as_str()).collect();

    // Look at the disk before taking the lock.
    let mut fresh: Vec<Found> = Vec::new();
    for (p, structural) in &changed {
        let Ok(meta) = std::fs::symlink_metadata(p) else { continue };
        let (Some(parent), Some(name)) = (p.parent(), p.file_name()) else { continue };
        fresh.push(Found { parent: Arc::from(parent), name: name.to_owned(), is_dir: meta.is_dir(), meta: Meta::of(&meta) });
        if *structural && meta.is_dir() {
            walk(cfg, p, || true, |b| fresh.extend(b));
        }
    }

    let mut idx = index.write().unwrap();
    // Folders at or below a structurally changed path go away entirely.
    let dead: HashSet<u32> = idx
        .dirs
        .iter()
        .enumerate()
        .filter_map(|(i, d)| {
            let d = d.as_deref()?;
            let hit = subtree.contains(d)
                || d.char_indices().filter(|(_, c)| *c == '/' || *c == '\\').any(|(j, _)| j > 0 && subtree.contains(&d[..j]));
            hit.then_some(i as u32)
        })
        .collect();
    // The changed items themselves, by (folder id, name).
    let own: HashSet<(u32, &str)> = keys
        .iter()
        .filter_map(|(k, _)| {
            let (parent, name) = split_parent(k)?;
            Some((*idx.dir_ids.get(parent)?, name))
        })
        .collect();
    let mut garbage = 0;
    let Index { items, names, .. } = &mut *idx;
    items.retain(|it| {
        let name = &names[it.name_off as usize..it.name_off as usize + it.name_len as usize];
        let keep = !dead.contains(&it.dir) && !own.contains(&(it.dir, name));
        if !keep {
            garbage += it.name_len as usize;
        }
        keep
    });
    idx.garbage += garbage;
    for d in dead {
        if let Some(path) = idx.dirs[d as usize].take() {
            idx.dir_ids.remove(&path);
        }
    }
    drop(idx);
    insert(index, fresh);
    index.write().unwrap().maybe_compact();
}

#[tauri::command]
pub fn search_status(state: State<SearchIndex>) -> Status {
    status_of(&state)
}

fn status_of(state: &SearchIndex) -> Status {
    Status {
        indexed: state.index.read().unwrap().items.len(),
        building: state.building.load(Ordering::SeqCst),
        roots: state.config.read().unwrap().roots.iter().map(|r| r.to_string_lossy().into_owned()).collect(),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub path: String,
    pub name: String,
    pub parent: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u64,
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

/// Everything-style filters mixed into the query: `ext:pdf;xlsx`, `dm:7d` (modified within),
/// `size:>100mb`, `type:dir`. Whatever is left is the name query.
#[derive(Default, Debug)]
struct Filters {
    exts: Vec<String>,
    modified_after: Option<u32>,
    size_min: Option<u64>,
    size_max: Option<u64>,
    kind: Option<bool>,
}

fn parse_size(s: &str) -> Option<u64> {
    let s = s.trim().to_lowercase();
    let split = s.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(s.len());
    let n: f64 = s[..split].parse().ok()?;
    let unit = match s[split..].trim_end_matches('b') {
        "" => 1.0,
        "k" => 1e3,
        "m" => 1e6,
        "g" => 1e9,
        "t" => 1e12,
        _ => return None,
    };
    Some((n * unit) as u64)
}

fn parse_age(s: &str, now: u64) -> Option<u32> {
    let day = 86_400u64;
    let secs = match s {
        "today" | "今日" => now % day + 1,
        "yesterday" | "昨日" => now % day + day,
        _ => {
            let split = s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
            let n: u64 = s[..split].parse().ok()?;
            n * match &s[split..] {
                "h" => 3600,
                "" | "d" => day,
                "w" => 7 * day,
                "m" => 30 * day,
                "y" => 365 * day,
                _ => return None,
            }
        }
    };
    Some(now.saturating_sub(secs) as u32)
}

fn take_filters(query: &str) -> Result<(String, Filters), String> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let mut f = Filters::default();
    let mut rest = Vec::new();
    for tok in query.split_whitespace() {
        let lower = tok.to_lowercase();
        let Some((key, val)) = lower.split_once(':').filter(|(k, v)| !v.is_empty() && matches!(*k, "ext" | "dm" | "size" | "type")) else {
            rest.push(tok);
            continue;
        };
        match key {
            "ext" => f.exts.extend(val.split([';', ',']).filter(|e| !e.is_empty()).map(|e| e.trim_start_matches('.').to_string())),
            "dm" => f.modified_after = Some(parse_age(val, now).ok_or(format!("dm: の指定が読めません: {val}（例: dm:7d, dm:today）"))?),
            "size" => {
                let bad = || format!("size: の指定が読めません: {val}（例: size:>100mb）");
                if let Some(v) = val.strip_prefix('>') {
                    f.size_min = Some(parse_size(v).ok_or_else(bad)?);
                } else if let Some(v) = val.strip_prefix('<') {
                    f.size_max = Some(parse_size(v).ok_or_else(bad)?);
                } else {
                    f.size_min = Some(parse_size(val).ok_or_else(bad)?);
                }
            }
            "type" => f.kind = Some(matches!(val, "dir" | "folder" | "フォルダ")),
            _ => unreachable!(),
        }
    }
    Ok((rest.join(" "), f))
}

impl Filters {
    fn active(&self) -> bool {
        !self.exts.is_empty() || self.modified_after.is_some() || self.size_min.is_some() || self.size_max.is_some() || self.kind.is_some()
    }
    fn pass(&self, it: &Item, name: &str) -> bool {
        if let Some(k) = self.kind {
            if it.is_dir != k {
                return false;
            }
        }
        if !self.exts.is_empty() {
            let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
            if it.is_dir || !self.exts.iter().any(|e| e.eq_ignore_ascii_case(ext)) {
                return false;
            }
        }
        if self.modified_after.is_some_and(|t| it.mtime < t) {
            return false;
        }
        if self.size_min.is_some_and(|m| it.is_dir || it.size < m) || self.size_max.is_some_and(|m| it.is_dir || it.size > m) {
            return false;
        }
        true
    }
}

pub struct QueryOpts {
    pub query: String,
    pub kind: String,
    pub scope: Option<String>,
    pub limit: usize,
    pub regex: bool,
    pub case_sensitive: bool,
    pub migemo: bool,
}

/// Space-separated terms must all match the name (or the full path when a term contains a
/// path separator). `kind`: "all" | "dir" | "file". `scope`: only results under this folder.
/// With Migemo, a romaji term also matches Japanese ("kaigi" → 会議).
#[tauri::command]
pub async fn search_query(
    state: State<'_, SearchIndex>,
    migemo: State<'_, crate::migemo::Migemo>,
    query: String,
    kind: String,
    scope: Option<String>,
    limit: usize,
    regex: Option<bool>,
    case_sensitive: Option<bool>,
    use_migemo: Option<bool>,
) -> Result<SearchResult, String> {
    let started = Instant::now();
    let building = state.building.load(Ordering::SeqCst);
    let index = state.index.clone();
    let mg = migemo.inner().clone();
    let opts = QueryOpts {
        query,
        kind,
        scope,
        limit,
        regex: regex.unwrap_or(false),
        case_sensitive: case_sensitive.unwrap_or(false),
        migemo: use_migemo.unwrap_or(false),
    };
    let (hits, total, indexed) = tauri::async_runtime::spawn_blocking(move || run_query(&index, &mg, opts)).await.map_err(|e| e.to_string())??;
    Ok(SearchResult { hits, total, indexed, building, millis: started.elapsed().as_millis() as u64 })
}

impl SearchIndex {
    pub fn query(&self, migemo: &crate::migemo::Migemo, opts: QueryOpts) -> Result<Vec<Hit>, String> {
        run_query(&self.index, migemo, opts).map(|r| r.0)
    }
}

fn run_query(index: &RwLock<Index>, migemo: &crate::migemo::Migemo, opts: QueryOpts) -> Result<(Vec<Hit>, usize, usize), String> {
    let QueryOpts { query, kind, scope, limit, regex, case_sensitive, migemo: use_migemo } = opts;
    let (query, filters) = take_filters(&query)?;
    // Regex mode: one pattern matched against the name (or the full path if it mentions a separator).
    let re = if regex && !query.trim().is_empty() {
        Some(crate::grep::build_regex(query.trim(), true, case_sensitive, false)?)
    } else {
        None
    };
    let path_re = query.contains(['/', '\\']);
    let q = if case_sensitive { nfc(&query) } else { nfc(&query.to_lowercase()) };
    let scope = scope.map(|s| nfc(&s));
    let terms: Vec<&str> = q.split_whitespace().collect();
    // Migemo alternatives for romaji terms.
    let alts: Vec<Option<regex::Regex>> = terms
        .iter()
        .map(|t| {
            if !use_migemo || re.is_some() {
                return None;
            }
            let p = migemo.pattern(t)?;
            regex::RegexBuilder::new(&p).case_insensitive(true).build().ok()
        })
        .collect();
    let idx = index.read().unwrap();
    let indexed = idx.items.len();
    if terms.is_empty() && re.is_none() && !filters.active() {
        return Ok((Vec::new(), 0, indexed));
    }
    // Folders inside the scope, decided once per folder rather than per item.
    let in_scope: Option<Vec<bool>> = scope.as_ref().map(|sc| {
        idx.dirs
            .iter()
            .map(|d| d.as_deref().is_some_and(|d| d == sc || (d.starts_with(sc.as_str()) && (sc.ends_with(['/', '\\']) || matches!(d.as_bytes().get(sc.len()), Some(b'/' | b'\\'))))))
            .collect()
    });
    let first = terms.first().copied().unwrap_or("");
    let mut found: Vec<(u8, usize, usize)> = idx
        .items
        .par_iter()
        .enumerate()
        .filter_map(|(i, it)| {
            if (kind == "dir" && !it.is_dir) || (kind == "file" && it.is_dir) {
                return None;
            }
            if in_scope.as_ref().is_some_and(|s| !s[it.dir as usize]) {
                return None;
            }
            let name = idx.name(it);
            if !filters.pass(it, name) {
                return None;
            }
            let plen = idx.dir(it).len() + 1 + name.len();
            if let Some(re) = &re {
                let ok = if path_re { re.is_match(&idx.path(it)) } else { re.is_match(name) };
                return ok.then_some((2, plen, i));
            }
            let mut full: Option<String> = None;
            let mut via_migemo = false;
            for (t, alt) in terms.iter().zip(&alts) {
                let hay: &str = if t.contains(['/', '\\']) { full.get_or_insert_with(|| idx.path(it)) } else { name };
                let ok = if case_sensitive { hay.contains(t) } else { contains_ci(hay, t) };
                if !ok {
                    if alt.as_ref().is_some_and(|r| r.is_match(name)) {
                        via_migemo = true;
                        continue;
                    }
                    return None;
                }
            }
            // Exact name first, then names starting with the query, then the rest.
            let rank = if via_migemo {
                2
            } else if name.eq_ignore_ascii_case(&q) {
                0
            } else if name.len() >= first.len() && name.as_bytes()[..first.len()].eq_ignore_ascii_case(first.as_bytes()) {
                1
            } else if first.starts_with('.') && name.len() >= first.len() && name.as_bytes()[name.len() - first.len()..].eq_ignore_ascii_case(first.as_bytes()) {
                // ".js" finds files ending in .js before "package.json".
                1
            } else {
                2
            };
            Some((rank, plen, i))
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
            let it = &idx.items[i];
            Hit {
                path: idx.path(it),
                name: idx.name(it).to_string(),
                parent: idx.dir(it).to_string(),
                is_dir: it.is_dir,
                size: it.size,
                modified: it.mtime as u64 * 1000,
            }
        })
        .collect();
    Ok((hits, total, indexed))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build(paths: &[(&str, bool)]) -> Index {
        let mut idx = Index::default();
        for (p, d) in paths {
            let (parent, name) = split_parent(p).unwrap();
            let id = idx.dir_id(parent);
            idx.push(id, name, *d, Meta::default());
        }
        idx
    }

    #[test]
    fn paths_round_trip() {
        let idx = build(&[("/a/b.txt", false), ("/c", true), ("/a/d/e.md", false)]);
        let paths: Vec<String> = idx.items.iter().map(|it| idx.path(it)).collect();
        assert_eq!(paths, ["/a/b.txt", "/c", "/a/d/e.md"]);
    }

    #[test]
    fn removes_subtrees_in_one_pass() {
        let dir = std::env::temp_dir().join(format!("folio-index-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("keep")).unwrap();
        std::fs::write(dir.join("keep/x.txt"), "x").unwrap();
        let root = nfc(&dir.to_string_lossy());
        let lock = RwLock::new(build(&[
            (&format!("{root}/gone"), true),
            (&format!("{root}/gone/a.txt"), false),
            (&format!("{root}/gone/sub/b.txt"), false),
            (&format!("{root}/keep"), true),
        ]));
        let cfg = Config { roots: vec![dir.clone()], ..Default::default() };
        apply_changes(&lock, &cfg, HashMap::from([(dir.join("gone"), true), (dir.join("keep"), true)]));
        let idx = lock.read().unwrap();
        let mut paths: Vec<String> = idx.items.iter().map(|it| idx.path(it)).collect();
        paths.sort();
        assert_eq!(paths, [format!("{root}/keep"), format!("{root}/keep/x.txt")]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn filters_parse() {
        let (q, f) = take_filters("report ext:pdf;XLSX size:>1.5mb dm:7d").unwrap();
        assert_eq!(q, "report");
        assert_eq!(f.exts, ["pdf", "xlsx"]);
        assert_eq!(f.size_min, Some(1_500_000));
        assert!(f.modified_after.is_some());
        assert!(take_filters("dm:soon").is_err());
        assert_eq!(take_filters("http://x").unwrap().0, "http://x");
    }
}

#[cfg(test)]
mod bench {
    use super::*;
    /// cargo test --release --lib search::bench -- --ignored --nocapture
    #[test]
    #[ignore]
    fn index_home() {
        let cfg = Config { roots: default_roots(), excludes: ["node_modules", ".git", "Caches", ".Trash", "Library"].map(String::from).into(), hidden: false };
        let lock = RwLock::new(Index::default());
        let t = Instant::now();
        for r in &cfg.roots {
            walk(&cfg, r, || true, |b| insert(&lock, b));
        }
        let idx = lock.read().unwrap();
        let dir_bytes: usize = idx.dirs.iter().flatten().map(|d| d.len() + 16 + 40).sum();
        let mine = idx.items.capacity() * std::mem::size_of::<Item>() + idx.names.capacity() + dir_bytes;
        let full_paths: usize = idx.items.iter().map(|it| idx.path(it).len() + 16 + 24).sum();
        println!(
            "items {} dirs {} build {:?} | memory ~{} MB (old layout ~{} MB)",
            idx.items.len(),
            idx.dirs.len(),
            t.elapsed(),
            mine >> 20,
            full_paths >> 20
        );
        let t = Instant::now();
        let n = idx.items.par_iter().filter(|it| contains_ci(idx.name(it), "report")).count();
        println!("scan for 'report': {n} hits in {:?}", t.elapsed());
    }
}
