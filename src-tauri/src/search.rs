//! Everything-style instant file search: every file and folder name under the chosen roots is
//! kept in memory, built in the background on launch and kept current with a file watcher.
//!
//! Memory layout (Folio stays resident, so this matters): folder paths are stored once in a
//! folder table, and names live in one shared string arena. Each item is 24 bytes plus its
//! name, roughly 55 MB for a million items instead of ~130 MB with a full path per item.

use notify::{EventKind, RecursiveMode, Watcher};
use rayon::prelude::*;
use serde::Serialize;
use crate::casing::{fold, folded, real_case};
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

/// A folder path that is the same whatever its case where the system ignores it. Compared as
/// it goes, so a second spelling of every path needn't be kept in memory.
struct DirKey(Arc<str>);

impl PartialEq for DirKey {
    fn eq(&self, o: &DirKey) -> bool {
        self.0 == o.0 || folded(&self.0).eq(folded(&o.0))
    }
}
impl Eq for DirKey {}
impl std::hash::Hash for DirKey {
    fn hash<H: std::hash::Hasher>(&self, h: &mut H) {
        let mut buf = [0u8; 4];
        folded(&self.0).for_each(|c| h.write(c.encode_utf8(&mut buf).as_bytes()));
    }
}

#[derive(Default)]
struct Index {
    items: Vec<Item>,
    names: String,
    /// Folder paths (NFC); None once removed.
    dirs: Vec<Option<Arc<str>>>,
    dir_ids: HashMap<DirKey, u32>,
    /// Bytes in `names` no longer used by any item.
    garbage: usize,
}

impl Index {
    fn clear(&mut self) {
        *self = Index::default();
    }

    fn dir_id(&mut self, path: &str) -> u32 {
        let a: Arc<str> = Arc::from(path);
        if let Some(&id) = self.dir_ids.get(&DirKey(a.clone())) {
            return id;
        }
        let id = self.dirs.len() as u32;
        self.dirs.push(Some(a.clone()));
        self.dir_ids.insert(DirKey(a), id);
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

/// Leaves out roots given twice, or inside another root that covers them: their items would be
/// in the index twice. A root in a folder the outer one skips (hidden, excluded, a link) stays.
fn distinct_roots(cfg: &Config) -> Vec<PathBuf> {
    let parts = |p: &Path| p.components().map(|c| fold(&nfc(&c.as_os_str().to_string_lossy()))).collect::<Vec<_>>();
    let covers = |outer: &Path, inner: &Path| {
        let n = outer.components().count();
        if !parts(inner).starts_with(&parts(outer)) {
            return false;
        }
        let mut at: PathBuf = inner.components().take(n).collect();
        inner.components().skip(n).all(|c| {
            at.push(c);
            let name = c.as_os_str().to_string_lossy();
            (cfg.hidden || !name.starts_with('.')) && !cfg.excludes.contains(name.as_ref()) && !at.is_symlink()
        })
    };
    let r = &cfg.roots;
    (0..r.len())
        .filter(|&i| !(0..r.len()).any(|j| j != i && covers(&r[j], &r[i]) && (j < i || !covers(&r[i], &r[j]))))
        .map(|i| r[i].clone())
        .collect()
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
    let mut known = Default::default();
    let roots = roots.iter().map(|r| real_case(r, &mut known)).collect();
    let mut cfg = Config { roots, excludes: excludes.into_iter().collect(), hidden };
    cfg.roots = distinct_roots(&cfg);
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

    let (index, config, building) = (state.index.clone(), state.config.clone(), state.building.clone());
    std::thread::spawn(move || {
        // Batch changes for half a second, then apply them together. Ends when the watcher is replaced.
        while let Ok(first) = rx.recv() {
            let mut changed: HashMap<PathBuf, bool> = HashMap::from([first]);
            let deadline = Instant::now() + Duration::from_millis(500);
            // While the first build is still walking, hold the changes back: the walk may add the
            // same entries, and applying them afterwards (from the disk as it is then) is enough.
            while building.load(Ordering::SeqCst) || deadline > Instant::now() {
                let left = deadline.checked_duration_since(Instant::now()).unwrap_or(Duration::from_millis(200));
                match rx.recv_timeout(left) {
                    Ok((p, s)) => *changed.entry(p).or_default() |= s,
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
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
    let keys: Vec<(String, bool)> = changed.iter().map(|(p, s)| (fold(&nfc(&p.to_string_lossy())), *s)).collect();
    let subtree: HashSet<&str> = keys.iter().filter(|(_, s)| *s).map(|(k, _)| k.as_str()).collect();

    // Look at the disk before taking the lock.
    let mut fresh: Vec<Found> = Vec::new();
    let mut known = Default::default();
    for (p, structural) in &changed {
        let Ok(meta) = std::fs::symlink_metadata(p) else { continue };
        // Changes can be reported in another case than the name has, or (after a rename that
        // only changes the case) under the old name too.
        let p = &real_case(p, &mut known);
        let (Some(parent), Some(name)) = (p.parent(), p.file_name()) else { continue };
        fresh.push(Found { parent: Arc::from(parent), name: name.to_owned(), is_dir: meta.is_dir(), meta: Meta::of(&meta) });
        if *structural && meta.is_dir() {
            walk(cfg, p, || true, |b| fresh.extend(b));
        }
    }
    // A new folder and the files in it often come in the same batch (an unzip, a download):
    // the folder's walk finds those files again. Each path goes in once.
    let mut fresh_paths: HashSet<(String, String)> = HashSet::new();
    fresh.retain(|f| fresh_paths.insert((fold(&nfc(&f.parent.to_string_lossy())), fold(&nfc(&f.name.to_string_lossy())))));

    let mut idx = index.write().unwrap();
    // Folders at or below a structurally changed path go away entirely.
    let dead: HashSet<u32> = idx
        .dirs
        .iter()
        .enumerate()
        .filter_map(|(i, d)| {
            let d = fold(d.as_deref()?);
            let d = d.as_str();
            let hit = subtree.contains(d)
                || d.char_indices().filter(|(_, c)| *c == '/' || *c == '\\').any(|(j, _)| j > 0 && subtree.contains(&d[..j]));
            hit.then_some(i as u32)
        })
        .collect();
    // The changed items themselves, by (folder id, name), and whatever is about to be added
    // again, so nothing already in the index ends up there twice.
    let own: HashSet<(u32, &str)> = keys
        .iter()
        .filter_map(|(k, _)| split_parent(k))
        .chain(fresh_paths.iter().map(|(p, n)| (p.as_str(), n.as_str())))
        .filter_map(|(parent, name)| Some((*idx.dir_ids.get(&DirKey(Arc::from(parent)))?, name)))
        .collect();
    let own_dirs: HashSet<u32> = own.iter().map(|(d, _)| *d).collect();
    let mut garbage = 0;
    let Index { items, names, .. } = &mut *idx;
    items.retain(|it| {
        let name = &names[it.name_off as usize..it.name_off as usize + it.name_len as usize];
        let keep = !dead.contains(&it.dir) && !(own_dirs.contains(&it.dir) && own.contains(&(it.dir, fold(name).as_str())));
        if !keep {
            garbage += it.name_len as usize;
        }
        keep
    });
    idx.garbage += garbage;
    for d in dead {
        if let Some(path) = idx.dirs[d as usize].take() {
            idx.dir_ids.remove(&DirKey(path));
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
    /// Found only through the folders it is in (sorted after the names that match).
    #[serde(skip)]
    pub by_folder: bool,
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
/// A regex against a full path. On Windows "/" works as the separator too ("projA/.*\\.md$"),
/// so one pattern fits both systems; "\\\\" still matches the real separator.
fn path_matches(re: &regex::Regex, path: &str) -> bool {
    re.is_match(path) || (path.contains('\\') && re.is_match(&path.replace('\\', "/")))
}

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

/// One space-separated piece of a query; `"two words"` is one piece, taken literally.
#[derive(Debug, Clone, PartialEq)]
struct Token {
    text: String,
    quoted: bool,
}

fn tokens(query: &str) -> Vec<Token> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let (mut quoted, mut in_quotes) = (false, false);
    for c in query.chars() {
        if c == '"' {
            in_quotes = !in_quotes;
            quoted = true;
        } else if c.is_whitespace() && !in_quotes {
            if !cur.is_empty() {
                out.push(Token { text: std::mem::take(&mut cur), quoted });
            }
            quoted = false;
        } else {
            cur.push(c);
        }
    }
    if !cur.is_empty() {
        out.push(Token { text: cur, quoted });
    }
    out
}

/// Written like a regex (the same test as `looksLikeRegex` in searchSyntax.ts): ^ at the start,
/// $ at the end, .* / .+, \. or an escape such as \d not followed by a letter ("work\data" is a
/// path), or |. Nothing that turns up in file names in practice; "(" "[" "+" alone don't count.
fn looks_like_regex(t: &str) -> bool {
    let b = t.as_bytes();
    if t.starts_with('^') || t.contains('|') || t.contains(".*") || t.contains(".+") || t.contains("\\.") {
        return true;
    }
    if t.len() > 1 && t.ends_with('$') && b[b.len() - 2] != b'\\' {
        return true;
    }
    b.windows(2).enumerate().any(|(i, w)| {
        w[0] == b'\\' && matches!(w[1], b'd' | b'w' | b's' | b'b' | b'D' | b'W' | b'S' | b'B') && !b.get(i + 2).is_some_and(|c| c.is_ascii_alphanumeric())
    })
}

fn take_filters(query: &str) -> Result<(Vec<Token>, Filters), String> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let mut f = Filters::default();
    let mut rest = Vec::new();
    for tok in tokens(query) {
        let lower = tok.text.to_lowercase();
        let Some((key, val)) = lower.split_once(':').filter(|(k, v)| !tok.quoted && !v.is_empty() && matches!(*k, "ext" | "dm" | "size" | "type")) else {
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
    Ok((rest, f))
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

/// The order of the results. Applied to every match before the list is cut to `limit`, so
/// "newest first" really is the newest of them all.
#[derive(Default, Clone, Copy, PartialEq, Debug, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SortBy {
    /// Exact name, then names starting with the query, then the rest, then found via folders.
    #[default]
    Relevance,
    Name,
    Path,
    Modified,
    Size,
}

#[derive(Default)]
pub struct QueryOpts {
    pub query: String,
    pub kind: String,
    pub scope: Option<String>,
    pub limit: usize,
    pub regex: bool,
    pub case_sensitive: bool,
    pub migemo: bool,
    /// Don't read terms that look like a regex as one: the person asked for the text as written.
    pub literal: bool,
    /// Words must be in the file name: a folder's name doesn't count (the パス switch off).
    pub name_only: bool,
    pub sort: SortBy,
    /// Reversed (Z→A, newest / largest first).
    pub desc: bool,
}

/// One space-separated term of a name search.
enum Term {
    /// Plain text: in the name, or in a folder above it.
    Word(String),
    /// With "*" or "?": a wildcard pattern for the whole name ("*.pdf", "IMG_????").
    Glob(regex::Regex),
    /// With a separator ("projA/"): anywhere in the full path, "/" standing for either separator.
    Path(String),
    /// Written like a regex ("^IMG_\\d+"): the name, or the full path when it has a "/".
    Regex(regex::Regex, bool),
}

impl Term {
    fn new(tok: &Token, case_sensitive: bool, literal: bool) -> Result<Term, String> {
        let raw = nfc(&tok.text);
        if !tok.quoted && !literal && looks_like_regex(&raw) {
            let re = crate::grep::build_regex(&raw, true, case_sensitive, false).map_err(|e| format!("正規表現として読めません（{raw}）: {e}"))?;
            return Ok(Term::Regex(re, raw.contains('/')));
        }
        let t = if case_sensitive { raw } else { raw.to_lowercase() };
        let t = t.as_str();
        if tok.quoted {
            return Ok(Term::Word(t.to_string()));
        }
        Ok(Term::plain(t, case_sensitive))
    }

    fn plain(t: &str, case_sensitive: bool) -> Term {
        if t.contains(['/', '\\']) {
            return Term::Path(t.replace('\\', "/"));
        }
        if t.contains(['*', '?']) {
            let mut p = String::from("^");
            for c in t.chars() {
                match c {
                    '*' => p.push_str(".*"),
                    '?' => p.push('.'),
                    c => p.push_str(&regex::escape(&c.to_string())),
                }
            }
            p.push('$');
            if let Ok(re) = regex::RegexBuilder::new(&p).case_insensitive(!case_sensitive).build() {
                return Term::Glob(re);
            }
        }
        Term::Word(t.to_string())
    }
}

/// A path with "/" as its separator, so one way of writing a path works on every system.
fn slashed(path: &str) -> String {
    if path.contains('\\') { path.replace('\\', "/") } else { path.to_string() }
}

/// Space-separated terms must all be found: a word in the name or in a folder above it (at least
/// one term in the name), "*" / "?" as wildcards for the name, a term with a separator in the full
/// path, a term written like a regex as a regex (unless `literal`); "re:" (`regex`) makes the whole
/// query one regex. `kind`: "all" | "dir" | "file". `scope`: only results under this folder.
/// With Migemo, a romaji term also matches Japanese ("kaigi" → 会議).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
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
    literal: Option<bool>,
    name_only: Option<bool>,
    sort: Option<SortBy>,
    desc: Option<bool>,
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
        literal: literal.unwrap_or(false),
        name_only: name_only.unwrap_or(false),
        sort: sort.unwrap_or_default(),
        desc: desc.unwrap_or(false),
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
    let QueryOpts { query, kind, scope, limit, regex, case_sensitive, migemo: use_migemo, literal, name_only, sort, desc } = opts;
    let (toks, filters) = take_filters(&query)?;
    // "re:" (regex = true): what is left is one pattern, spaces and all, matched against the name, or
    // against the full path when it has a "/" (no name can contain one). A "\\" is an escape there.
    let whole: String = toks.iter().map(|t| t.text.as_str()).collect::<Vec<_>>().join(" ");
    let re = if regex && !whole.trim().is_empty() {
        Some(crate::grep::build_regex(whole.trim(), true, case_sensitive, false)?)
    } else {
        None
    };
    let path_re = whole.contains('/');
    let q = if case_sensitive { nfc(&whole) } else { nfc(&whole.to_lowercase()) };
    let scope = scope.map(|s| fold(&nfc(&s)));
    // Otherwise each term on its own: a word, a wildcard, a path or a regex, all of them required.
    let terms: Vec<Term> = if re.is_some() { Vec::new() } else { toks.iter().map(|t| Term::new(t, case_sensitive, literal)).collect::<Result<_, _>>()? };
    // Migemo alternatives for romaji terms.
    let alts: Vec<Option<regex::Regex>> = terms
        .iter()
        .map(|t| {
            let Term::Word(t) = t else { return None };
            if !use_migemo {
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
            .map(|d| d.as_deref().map(fold).is_some_and(|d| d == *sc || (d.starts_with(sc.as_str()) && (sc.ends_with(['/', '\\']) || matches!(d.as_bytes().get(sc.len()), Some(b'/' | b'\\'))))))
            .collect()
    });
    let first = match terms.first() {
        Some(Term::Word(t)) => t.as_str(),
        _ => "",
    };
    let has = |hay: &str, t: &str| if case_sensitive { hay.contains(t) } else { contains_ci(hay, t) };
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
            let dir = idx.dir(it);
            let plen = dir.len() + 1 + name.len();
            if let Some(re) = &re {
                if path_re {
                    return path_matches(re, &idx.path(it)).then_some((2, plen, i));
                }
                if re.is_match(name) {
                    return Some((2, plen, i));
                }
                return (!name_only && path_matches(re, dir)).then_some((3, plen, i));
            }
            // Each term must be found: a word in the name or, failing that, in a folder above it;
            // a wildcard pattern in the name; a term with a separator anywhere in the path.
            let mut full: Option<String> = None;
            let (mut in_name, mut in_folder, mut via_migemo) = (false, false, false);
            for (t, alt) in terms.iter().zip(&alts) {
                match t {
                    Term::Path(t) => {
                        let path = full.get_or_insert_with(|| slashed(&idx.path(it)));
                        if !has(path, t) {
                            return None;
                        }
                    }
                    Term::Glob(g) => {
                        if !g.is_match(name) {
                            return None;
                        }
                        in_name = true;
                    }
                    Term::Regex(r, true) => {
                        if !path_matches(r, &idx.path(it)) {
                            return None;
                        }
                    }
                    Term::Regex(r, false) => {
                        if r.is_match(name) {
                            in_name = true;
                        } else if !name_only && path_matches(r, dir) {
                            in_folder = true;
                        } else {
                            return None;
                        }
                    }
                    Term::Word(t) => {
                        if has(name, t) {
                            in_name = true;
                        } else if alt.as_ref().is_some_and(|r| r.is_match(name)) {
                            (in_name, via_migemo) = (true, true);
                        } else if !name_only && (has(dir, t) || alt.as_ref().is_some_and(|r| r.is_match(dir))) {
                            in_folder = true;
                        } else {
                            return None;
                        }
                    }
                }
            }
            // Exact name first, then names starting with the query, then the rest, then the files
            // found (partly) through their folders.
            let rank = if in_folder || (!in_name && !terms.is_empty() && terms.iter().all(|t| matches!(t, Term::Path(_) | Term::Regex(_, true)))) {
                3
            } else if via_migemo {
                2
            } else if name.eq_ignore_ascii_case(&q) {
                0
            } else if !first.is_empty() && name.len() >= first.len() && name.as_bytes()[..first.len()].eq_ignore_ascii_case(first.as_bytes()) {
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
    // The chosen order first; ties (and "relevance") by rank, then shorter paths.
    fn lower(s: &str) -> impl Iterator<Item = u8> + '_ {
        s.bytes().map(|b| b.to_ascii_lowercase())
    }
    let by = |a: &(u8, usize, usize), b: &(u8, usize, usize)| {
        let (x, y) = (&idx.items[a.2], &idx.items[b.2]);
        let o = match sort {
            SortBy::Relevance => std::cmp::Ordering::Equal,
            SortBy::Name => lower(idx.name(x)).cmp(lower(idx.name(y))),
            SortBy::Path => lower(idx.dir(x)).cmp(lower(idx.dir(y))).then_with(|| lower(idx.name(x)).cmp(lower(idx.name(y)))),
            SortBy::Modified => x.mtime.cmp(&y.mtime),
            // Folders have no size of their own: after the files, either way.
            SortBy::Size => x.is_dir.cmp(&y.is_dir).then_with(|| if desc { y.size.cmp(&x.size) } else { x.size.cmp(&y.size) }),
        };
        let o = if desc && sort != SortBy::Size { o.reverse() } else { o };
        o.then_with(|| a.cmp(b))
    };
    if found.len() > limit {
        found.select_nth_unstable_by(limit, by);
        found.truncate(limit);
    }
    found.sort_unstable_by(by);
    let hits = found
        .into_iter()
        .map(|(rank, _, i)| {
            let it = &idx.items[i];
            Hit {
                by_folder: rank == 3,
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
    fn changes_never_add_a_path_twice() {
        let dir = std::env::temp_dir().join(format!("folio-dup-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("new")).unwrap();
        std::fs::write(dir.join("new/a.txt"), "x").unwrap();
        std::fs::write(dir.join("b.txt"), "x").unwrap();
        let root = nfc(&dir.to_string_lossy());
        // b.txt is already there (the first build saw it just before the watcher did).
        let lock = RwLock::new(build(&[(&format!("{root}/b.txt"), false)]));
        let cfg = Config { roots: vec![dir.clone()], ..Default::default() };
        // A new folder and its file, reported together; b.txt reported as created.
        apply_changes(&lock, &cfg, HashMap::from([(dir.join("new"), true), (dir.join("new/a.txt"), true), (dir.join("b.txt"), true)]));
        apply_changes(&lock, &cfg, HashMap::from([(dir.join("new/a.txt"), false)]));
        let idx = lock.read().unwrap();
        let mut paths: Vec<String> = idx.items.iter().map(|it| idx.path(it)).collect();
        paths.sort();
        assert_eq!(paths, [format!("{root}/b.txt"), format!("{root}/new"), format!("{root}/new/a.txt")]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_path_in_another_case_is_the_same_item() {
        let dir = std::env::temp_dir().join(format!("folio-case-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("Sub")).unwrap();
        std::fs::write(dir.join("Sub/A.txt"), "x").unwrap();
        let root = nfc(&dir.to_string_lossy());
        // Known under other spellings; the disk has "Sub" and "A.txt".
        let lock = RwLock::new(build(&[(&format!("{root}/sub"), true), (&format!("{root}/SUB/a.TXT"), false), (&format!("{root}/sub/other.txt"), false)]));
        let cfg = Config { roots: vec![dir.clone()], ..Default::default() };
        let names = || {
            let idx = lock.read().unwrap();
            let mut v: Vec<String> = idx.items.iter().map(|it| idx.name(it).to_string()).collect();
            v.sort();
            v
        };
        apply_changes(&lock, &cfg, HashMap::from([(dir.join("Sub/A.txt"), false)]));
        assert_eq!(names(), ["A.txt", "other.txt", "sub"]);
        apply_changes(&lock, &cfg, HashMap::from([(dir.join("Sub"), true)]));
        assert_eq!(names(), ["A.txt", "Sub"]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn overlapping_roots_are_indexed_once() {
        let of = |roots: &[&str]| {
            let cfg = Config { roots: roots.iter().map(PathBuf::from).collect(), excludes: ["skip".to_string()].into(), hidden: false };
            distinct_roots(&cfg).iter().map(|p| p.to_string_lossy().into_owned()).collect::<Vec<_>>()
        };
        assert_eq!(of(&["/w/a", "/W/A", "/w/ab", "/w/a/b"]), ["/w/a", "/w/ab"]);
        assert_eq!(of(&["/w/a/b", "/w"]), ["/w"]);
        // Not reached from /w, so they stay.
        assert_eq!(of(&["/w", "/w/.hidden/x", "/w/skip/y"]), ["/w", "/w/.hidden/x", "/w/skip/y"]);
    }

    fn run(lock: &RwLock<Index>, query: &str, regex: bool) -> Vec<String> {
        let opts = QueryOpts { query: query.into(), kind: "all".into(), scope: None, limit: 50, regex, case_sensitive: false, migemo: false, literal: false, name_only: false, ..Default::default() };
        run_query(lock, &crate::migemo::Migemo::default(), opts).unwrap().0.into_iter().map(|h| h.path).collect()
    }


    fn run_with(lock: &RwLock<Index>, query: &str, name_only: bool) -> Vec<String> {
        let opts = QueryOpts { query: query.into(), kind: "all".into(), scope: None, limit: 50, regex: false, case_sensitive: false, migemo: false, literal: false, name_only, ..Default::default() };
        run_query(lock, &crate::migemo::Migemo::default(), opts).unwrap().0.into_iter().map(|h| h.path).collect()
    }

    #[test]
    fn sorts_every_match_before_the_limit() {
        let mut idx = Index::default();
        for (dir, name, is_dir, size, mtime) in [("/w/b", "Report-c.pdf", false, 30, 300), ("/w/a", "report-a.pdf", false, 10, 100), ("/w/c", "report-b.pdf", false, 20, 200), ("/w/a", "reports", true, 0, 50)] {
            let id = idx.dir_id(dir);
            idx.push(id, name, is_dir, Meta { size, mtime });
        }
        let lock = RwLock::new(idx);
        let q = |sort, desc, limit| {
            let opts = QueryOpts { query: "report".into(), kind: "all".into(), limit, sort, desc, ..Default::default() };
            run_query(&lock, &crate::migemo::Migemo::default(), opts).unwrap().0.into_iter().map(|h| h.name).collect::<Vec<_>>()
        };
        assert_eq!(q(SortBy::Name, false, 10), ["report-a.pdf", "report-b.pdf", "Report-c.pdf", "reports"]);
        assert_eq!(q(SortBy::Name, true, 10), ["reports", "Report-c.pdf", "report-b.pdf", "report-a.pdf"]);
        assert_eq!(q(SortBy::Path, false, 10), ["report-a.pdf", "reports", "Report-c.pdf", "report-b.pdf"]);
        // The newest of all matches, not the newest of the first ones found.
        assert_eq!(q(SortBy::Modified, true, 1), ["Report-c.pdf"]);
        assert_eq!(q(SortBy::Modified, false, 2), ["reports", "report-a.pdf"]);
        // Folders after the files, both ways.
        assert_eq!(q(SortBy::Size, true, 10), ["Report-c.pdf", "report-b.pdf", "report-a.pdf", "reports"]);
        assert_eq!(q(SortBy::Size, false, 10), ["report-a.pdf", "report-b.pdf", "Report-c.pdf", "reports"]);
    }

    #[test]
    fn words_match_the_path_names_first() {
        let lock = RwLock::new(build(&[
            ("/w/projA/readme.md", false),
            ("/w/projB/readme.md", false),
            ("/w/projA/projA-notes.md", false),
            ("/w/projA/src/main.rs", false),
        ]));
        // A folder's name is enough: no "/" needed. Names that match come first.
        let a = run(&lock, "proja", false);
        assert_eq!(a[0], "/w/projA/projA-notes.md");
        assert_eq!(a.len(), 3);
        assert_eq!(run(&lock, "proja readme", false), ["/w/projA/readme.md"]);
        assert_eq!(run(&lock, "readme proja", false), ["/w/projA/readme.md"]);
        assert_eq!(run(&lock, "proja .md", false), ["/w/projA/projA-notes.md", "/w/projA/readme.md"]);
        assert_eq!(run(&lock, "src", false), ["/w/projA/src/main.rs"]);
        // "/" still works, "\\" too.
        assert_eq!(run(&lock, "proja/", false).len(), 3);
        assert_eq!(run(&lock, r"proja\src main", false), ["/w/projA/src/main.rs"]);
        // Regexes too: the name, else the folders.
        assert_eq!(run(&lock, r"^proj[a]-\w+", false), ["/w/projA/projA-notes.md"]);
        assert_eq!(run(&lock, r"^ma.+ proj.$", false), Vec::<String>::new());
        assert_eq!(run(&lock, r"^ma.+ src$", false), ["/w/projA/src/main.rs"]);
        // The パス switch off: every word in the name.
        assert!(run_with(&lock, "proja readme", true).is_empty());
        assert_eq!(run_with(&lock, "proja", true), ["/w/projA/projA-notes.md"]);
        assert!(run(&lock, "projc readme", false).is_empty());
    }

    #[test]
    fn regex_terms_mix_with_words_and_filters() {
        let lock = RwLock::new(build(&[("/w/projA/IMG_001.jpg", false), ("/w/projB/IMG_002.jpg", false), ("/w/projA/IMG_x.jpg", false), ("/w/projA/my notes.txt", false)]));
        // Typed as a regex: no switch, and still AND with the other terms.
        assert_eq!(run(&lock, r"^img_\d+ proja", false), ["/w/projA/IMG_001.jpg"]);
        assert_eq!(run(&lock, r"^IMG_\d+ ext:jpg", false).len(), 2);
        // Quotes: one term with a space, never a regex.
        assert_eq!(run(&lock, r#""my notes""#, false), ["/w/projA/my notes.txt"]);
        assert!(run(&lock, r#""^img""#, false).is_empty());
        for (t, want) in [(r"^IMG", true), (r"a$", true), (r"x.*y", true), (r"\d+", true), (r"a|b", true), (r"work\data", false), (r"report(1)", false), ("C++", false), ("[2024]", false)] {
            assert_eq!(looks_like_regex(t), want, "{t}");
        }
    }

    #[test]
    fn wildcards_match_the_whole_name() {
        let lock = RwLock::new(build(&[("/w/a.pdf", false), ("/w/a.pdf.bak", false), ("/w/IMG_0001.JPG", false), ("/w/IMG_12.jpg", false)]));
        assert_eq!(run(&lock, "*.pdf", false), ["/w/a.pdf"]);
        assert_eq!(run(&lock, "img_????.jpg", false), ["/w/IMG_0001.JPG"]);
    }

    #[test]
    fn regex_on_name_unless_it_has_a_slash() {
        let lock = RwLock::new(build(&[("/w/projA/IMG_001.jpg", false), ("/w/projB/IMG_002.jpg", false)]));
        let mut v = run(&lock, r"^IMG_\d+", true);
        v.sort();
        // "\d" is an escape, not a path: matched against the name, so "^" works.
        assert_eq!(v, ["/w/projA/IMG_001.jpg", "/w/projB/IMG_002.jpg"]);
        assert_eq!(run(&lock, r"proja/.*\.jpg$", true), ["/w/projA/IMG_001.jpg"]);
        assert!(path_matches(&regex::Regex::new("projA/a").unwrap(), r"C:\w\projA\a.md"));
    }

    #[test]
    fn filters_parse() {
        let (q, f) = take_filters("report ext:pdf;XLSX size:>1.5mb dm:7d").unwrap();
        assert_eq!(q, [Token { text: "report".into(), quoted: false }]);
        assert_eq!(f.exts, ["pdf", "xlsx"]);
        assert_eq!(f.size_min, Some(1_500_000));
        assert!(f.modified_after.is_some());
        assert!(take_filters("dm:soon").is_err());
        assert_eq!(take_filters("http://x").unwrap().0[0].text, "http://x");
        assert_eq!(tokens(r#"a "b c" d"#).iter().map(|t| t.text.as_str()).collect::<Vec<_>>(), ["a", "b c", "d"]);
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

