//! Copy / move as background jobs: progress (bytes, files, speed), pause, cancel, and a
//! question to the user when an item with the same name already exists.
//!
//! Events: "job-progress", "job-conflict" (the job waits for `job_resolve`), "job-done".

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};

pub mod compare;
pub mod virtual_files;

#[derive(Default)]
pub struct Jobs {
    next: AtomicU64,
    map: Mutex<HashMap<u64, Arc<Ctl>>>,
}

#[derive(Default)]
struct Ctl {
    cancel: AtomicBool,
    pause: AtomicBool,
    answer: Mutex<Option<(Choice, bool)>>,
    cv: Condvar,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Choice {
    Ask,
    /// Files: replace (the old one goes to the trash). Folders: merge into the existing one.
    Replace,
    Skip,
    KeepBoth,
    /// Replace only when the incoming item is newer.
    Newer,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pair {
    from: String,
    to: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Progress {
    id: u64,
    total_bytes: u64,
    done_bytes: u64,
    total_files: u64,
    done_files: u64,
    current: String,
    bytes_per_sec: u64,
    paused: bool,
    scanning: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Conflict {
    id: u64,
    from: String,
    to: String,
    is_dir: bool,
    from_size: u64,
    from_modified: u64,
    to_size: u64,
    to_modified: u64,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Done {
    id: u64,
    /// (source, where it ended up), without what was already there: what undo needs.
    moved: Vec<(String, String)>,
    created: Vec<String>,
    skipped: usize,
    /// Items that were replaced went to the trash.
    replaced: usize,
    cancelled: bool,
    error: Option<String>,
    /// The result of comparing two folders.
    #[serde(skip_serializing_if = "Option::is_none")]
    compared: Option<compare::Compared>,
}

struct Run {
    /// None in tests.
    app: Option<AppHandle>,
    id: u64,
    ctl: Arc<Ctl>,
    is_move: bool,
    policy: Choice,
    total_bytes: u64,
    total_files: u64,
    done_bytes: u64,
    done_files: u64,
    started: Instant,
    last_emit: Instant,
    current: String,
    /// Still finding out what there is to do.
    scanning: bool,
    out: Done,
}

#[derive(Debug)]
enum Stop {
    Cancelled,
    Fail(String),
}
type R<T> = Result<T, Stop>;

fn io(path: &Path) -> impl Fn(std::io::Error) -> Stop + '_ {
    move |e| Stop::Fail(format!("{}: {e}", path.display()))
}

fn mtime(m: &fs::Metadata) -> u64 {
    m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Finds a free name like "report 2.txt".
pub fn unique_target(dir: &Path, name: &std::ffi::OsStr) -> PathBuf {
    let first = dir.join(name);
    if fs::symlink_metadata(&first).is_err() {
        return first;
    }
    let orig = Path::new(name);
    let stem = orig.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = orig.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    (2..).map(|n| dir.join(format!("{stem} {n}{ext}"))).find(|p| fs::symlink_metadata(p).is_err()).unwrap()
}

#[cfg(unix)]
fn same_device(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (fs::metadata(a), fs::metadata(b)) {
        (Ok(x), Ok(y)) => x.dev() == y.dev(),
        _ => false,
    }
}
#[cfg(windows)]
fn same_device(a: &Path, b: &Path) -> bool {
    let root = |p: &Path| p.components().next().map(|c| c.as_os_str().to_string_lossy().to_lowercase());
    root(a) == root(b)
}

impl Run {
    fn new(app: Option<AppHandle>, id: u64, ctl: Arc<Ctl>, is_move: bool, policy: Choice) -> Self {
        Run {
            app,
            id,
            ctl,
            is_move,
            policy,
            total_bytes: 0,
            total_files: 0,
            done_bytes: 0,
            done_files: 0,
            started: Instant::now(),
            last_emit: Instant::now() - Duration::from_secs(1),
            current: String::new(),
            scanning: false,
            out: Done { id, ..Default::default() },
        }
    }

    fn send<T: Serialize + Clone>(&self, event: &str, payload: T) {
        if let Some(app) = &self.app {
            let _ = app.emit(event, payload);
        }
    }

    fn check(&mut self) -> R<()> {
        while self.ctl.pause.load(Ordering::Relaxed) && !self.ctl.cancel.load(Ordering::Relaxed) {
            self.emit(true);
            std::thread::sleep(Duration::from_millis(150));
        }
        if self.ctl.cancel.load(Ordering::Relaxed) { Err(Stop::Cancelled) } else { Ok(()) }
    }

    fn emit(&mut self, force: bool) {
        if !force && self.last_emit.elapsed() < Duration::from_millis(120) {
            return;
        }
        self.last_emit = Instant::now();
        let secs = self.started.elapsed().as_secs_f64().max(0.001);
        self.send(
            "job-progress",
            Progress {
                id: self.id,
                total_bytes: self.total_bytes,
                done_bytes: self.done_bytes,
                total_files: self.total_files,
                done_files: self.done_files,
                current: self.current.clone(),
                bytes_per_sec: (self.done_bytes as f64 / secs) as u64,
                paused: self.ctl.pause.load(Ordering::Relaxed),
                scanning: self.scanning,
            },
        );
    }

    /// Copies (or moves) each item to its place.
    fn copy_pairs(&mut self, pairs: &[(PathBuf, PathBuf)]) -> R<()> {
        (self.total_bytes, self.total_files) = pairs.iter().map(|(f, _)| tally(f)).fold((0, 0), |a, b| (a.0 + b.0, a.1 + b.1));
        self.started = Instant::now();
        for (from, to) in pairs {
            self.put(from, to, true)?;
        }
        Ok(())
    }

    fn restore(&mut self, pairs: &[(PathBuf, PathBuf)]) -> R<()> {
        // A folder merged into another one is gone once everything in it has moved.
        for dir in pairs.iter().filter_map(|(_, to)| to.parent()) {
            fs::create_dir_all(dir).map_err(io(dir))?;
        }
        self.copy_pairs(pairs)
    }

    /// What to do about an existing `to`: from the policy, an earlier "apply to all", or by asking.
    fn decide(&mut self, from: &Path, to: &Path, is_dir: bool, size: u64, modified: u64) -> R<Choice> {
        if self.policy != Choice::Ask {
            return Ok(self.policy);
        }
        let to_meta = fs::symlink_metadata(to).map_err(io(to))?;
        *self.ctl.answer.lock().unwrap() = None;
        self.send(
            "job-conflict",
            Conflict {
                id: self.id,
                from: from.to_string_lossy().into_owned(),
                to: to.to_string_lossy().into_owned(),
                is_dir: is_dir && to_meta.is_dir(),
                from_size: size,
                from_modified: modified,
                to_size: to_meta.len(),
                to_modified: mtime(&to_meta),
            },
        );
        let mut answer = self.ctl.answer.lock().unwrap();
        loop {
            if self.ctl.cancel.load(Ordering::Relaxed) {
                return Err(Stop::Cancelled);
            }
            if let Some((choice, all)) = *answer {
                if all {
                    self.policy = choice;
                }
                return Ok(choice);
            }
            answer = self.ctl.cv.wait_timeout(answer, Duration::from_millis(200)).unwrap().0;
        }
    }

    /// Copies (or moves) `from` to exactly `to`, resolving a clash at `to` first.
    /// Returns where it ended up, or None when skipped.
    ///
    /// With `record`, notes for undo what is new at the destination: the item itself, or, for a
    /// folder merged into an existing one, only what was put into it (never what was there).
    fn put(&mut self, from: &Path, to: &Path, record: bool) -> R<Option<PathBuf>> {
        self.check()?;
        let meta = fs::symlink_metadata(from).map_err(io(from))?;
        let mut to = to.to_path_buf();
        let mut merge = false;
        if fs::symlink_metadata(&to).is_ok() {
            // Onto itself: never "replace", which would throw the only copy away.
            if crate::casing::same_item(from, &to) {
                if self.is_move {
                    if from.file_name() != to.file_name() {
                        fs::rename(from, &to).map_err(io(from))?; // only the case changes
                        if record {
                            self.note(from, &to);
                        }
                    }
                    self.count_done(&to, &meta);
                    return Ok(Some(to));
                }
                let to = unique_target(to.parent().unwrap(), to.file_name().unwrap());
                return self.put(from, &to, record);
            }
            let choice = self.decide(from, &to, meta.is_dir(), meta.len(), mtime(&meta))?;
            let to_meta = fs::symlink_metadata(&to).map_err(io(&to))?;
            let both_dirs = meta.is_dir() && to_meta.is_dir();
            match choice {
                Choice::Skip => return self.skip(&meta),
                Choice::KeepBoth | Choice::Ask => to = unique_target(to.parent().unwrap(), to.file_name().unwrap()),
                Choice::Newer if !both_dirs && mtime(&meta) <= mtime(&to_meta) => return self.skip(&meta),
                _ if both_dirs => merge = true,
                _ => {
                    trash::delete(&to).map_err(|e| Stop::Fail(format!("{}: {e}", to.display())))?;
                    self.out.replaced += 1;
                }
            }
        }
        // Moving on the same volume: a rename, instant whatever the size.
        if self.is_move && !merge && same_device(from, to.parent().unwrap_or(&to)) && fs::rename(from, &to).is_ok() {
            self.count_done(from, &meta);
            if record {
                self.note(from, &to);
            }
            return Ok(Some(to));
        }
        if meta.is_dir() {
            if !merge {
                fs::create_dir(&to).map_err(io(&to))?;
            }
            let mut children: Vec<_> = fs::read_dir(from).map_err(io(from))?.flatten().collect();
            children.sort_by_key(|c| c.file_name());
            for c in children {
                self.put(&c.path(), &to.join(c.file_name()), record && merge)?;
            }
            let _ = fs::set_permissions(&to, meta.permissions());
            if self.is_move {
                // Only if everything inside went (skipped items keep the folder).
                let _ = fs::remove_dir(from);
            }
        } else if meta.file_type().is_symlink() {
            let target = fs::read_link(from).map_err(io(from))?;
            #[cfg(unix)]
            std::os::unix::fs::symlink(&target, &to).map_err(io(&to))?;
            #[cfg(windows)]
            {
                let r = if fs::metadata(from).map(|m| m.is_dir()).unwrap_or(false) {
                    std::os::windows::fs::symlink_dir(&target, &to)
                } else {
                    std::os::windows::fs::symlink_file(&target, &to)
                };
                r.map_err(io(&to))?;
            }
            if self.is_move {
                fs::remove_file(from).map_err(io(from))?;
            }
            self.done_files += 1;
        } else {
            self.copy_file(from, &to, &meta)?;
            if self.is_move {
                fs::remove_file(from).map_err(io(from))?;
            }
        }
        if record && !merge {
            self.note(from, &to);
        }
        Ok(Some(to))
    }

    fn note(&mut self, from: &Path, to: &Path) {
        let to = to.to_string_lossy().into_owned();
        self.out.created.push(to.clone());
        self.out.moved.push((from.to_string_lossy().into_owned(), to));
    }

    fn skip(&mut self, meta: &fs::Metadata) -> R<Option<PathBuf>> {
        self.out.skipped += 1;
        if meta.is_file() {
            self.done_bytes += meta.len();
            self.done_files += 1;
        }
        Ok(None)
    }

    fn count_done(&mut self, from: &Path, meta: &fs::Metadata) {
        let (bytes, files) = if meta.is_dir() { tally(from) } else { (meta.len(), 1) };
        self.done_bytes += bytes;
        self.done_files += files;
        self.emit(false);
    }

    fn copy_file(&mut self, from: &Path, to: &Path, meta: &fs::Metadata) -> R<()> {
        self.current = from.to_string_lossy().into_owned();
        self.emit(false);
        let len = meta.len();
        // Small files, and files on the same disk (APFS clones them instantly), go through the
        // OS copy, which also keeps extended attributes (Finder tags…). Big files to another
        // disk or a NAS are copied in chunks so progress, pause and cancel work mid-file.
        if len < 8 << 20 || same_device(from, to.parent().unwrap_or(to)) {
            fs::copy(from, to).map_err(io(from))?;
            self.done_bytes += len;
            self.done_files += 1;
            return Ok(());
        }
        let tmp = to.with_file_name(format!(".{}.folio-part", to.file_name().unwrap().to_string_lossy()));
        let result = (|| -> R<()> {
            let mut src = fs::File::open(from).map_err(io(from))?;
            let mut dst = fs::File::create(&tmp).map_err(io(to))?;
            let mut buf = vec![0u8; 4 << 20];
            loop {
                self.check()?;
                let n = src.read(&mut buf).map_err(io(from))?;
                if n == 0 {
                    break;
                }
                dst.write_all(&buf[..n]).map_err(io(to))?;
                self.done_bytes += n as u64;
                self.emit(false);
            }
            dst.flush().map_err(io(to))?;
            let _ = dst.set_modified(meta.modified().unwrap_or(UNIX_EPOCH));
            drop(dst);
            let _ = fs::set_permissions(&tmp, meta.permissions());
            copy_xattrs(from, &tmp);
            fs::rename(&tmp, to).map_err(io(to))
        })();
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
        } else {
            self.done_files += 1;
        }
        result
    }
}

#[cfg(target_os = "macos")]
fn copy_xattrs(from: &Path, to: &Path) {
    if let Ok(names) = xattr::list(from) {
        for n in names {
            if let Ok(Some(v)) = xattr::get(from, &n) {
                let _ = xattr::set(to, &n, &v);
            }
        }
    }
}
#[cfg(not(target_os = "macos"))]
fn copy_xattrs(_from: &Path, _to: &Path) {}

/// Total bytes and files below a path.
fn tally(path: &Path) -> (u64, u64) {
    let Ok(meta) = fs::symlink_metadata(path) else { return (0, 0) };
    if !meta.is_dir() {
        return (meta.len(), 1);
    }
    jwalk::WalkDir::new(path)
        .skip_hidden(false)
        .follow_links(false)
        .into_iter()
        .flatten()
        .filter(|e| !e.file_type.is_dir())
        .fold((0, 0), |(b, f), e| (b + e.metadata().map(|m| m.len()).unwrap_or(0), f + 1))
}

fn start(app: AppHandle, jobs: &Jobs, is_move: bool, policy: Choice, pairs: Vec<(PathBuf, PathBuf)>) -> u64 {
    spawn(app, jobs, is_move, policy, move |run| {
        run.copy_pairs(&pairs)
    })
}

/// Runs `work` as a job on its own thread and reports how it ended.
fn spawn(app: AppHandle, jobs: &Jobs, is_move: bool, policy: Choice, work: impl FnOnce(&mut Run) -> R<()> + Send + 'static) -> u64 {
    let id = jobs.next.fetch_add(1, Ordering::SeqCst) + 1;
    let ctl = Arc::new(Ctl::default());
    jobs.map.lock().unwrap().insert(id, ctl.clone());
    std::thread::spawn(move || {
        let _ = app.emit(
            "job-progress",
            Progress { id, total_bytes: 0, done_bytes: 0, total_files: 0, done_files: 0, current: String::new(), bytes_per_sec: 0, paused: false, scanning: true },
        );
        let mut run = Run::new(Some(app.clone()), id, ctl, is_move, policy);
        match work(&mut run) {
            Ok(()) => {}
            Err(Stop::Cancelled) => run.out.cancelled = true,
            Err(Stop::Fail(e)) => run.out.error = Some(e),
        }
        if is_move {
            crate::shelf::moved(&run.out.moved);
        } else {
            crate::events::record(crate::events::Kind::Copy, &run.out.moved);
        }
        run.emit(true);
        let _ = app.emit("job-done", run.out.clone());
        use tauri::Manager;
        app.state::<Jobs>().map.lock().unwrap().remove(&id);
    });
    id
}

/* ---------- jobs run elsewhere (SFTP) ---------- */

/// A job whose work is done by other code (copies to / from a server): it shows in the same
/// job list, with progress, pause and cancel.
pub struct Outside {
    app: AppHandle,
    pub id: u64,
    ctl: Arc<Ctl>,
    started: Instant,
    last_emit: Instant,
    pub total_bytes: u64,
    pub total_files: u64,
    pub done_bytes: u64,
    pub done_files: u64,
    pub current: String,
    pub moved: Vec<(String, String)>,
}

impl Outside {
    pub fn new(app: AppHandle, jobs: &Jobs) -> Self {
        let id = jobs.next.fetch_add(1, Ordering::SeqCst) + 1;
        let ctl = Arc::new(Ctl::default());
        jobs.map.lock().unwrap().insert(id, ctl.clone());
        let _ = app.emit(
            "job-progress",
            Progress { id, total_bytes: 0, done_bytes: 0, total_files: 0, done_files: 0, current: String::new(), bytes_per_sec: 0, paused: false, scanning: true },
        );
        Outside { app, id, ctl, started: Instant::now(), last_emit: Instant::now() - Duration::from_secs(1), total_bytes: 0, total_files: 0, done_bytes: 0, done_files: 0, current: String::new(), moved: Vec::new() }
    }

    /// Waits while paused; false once cancelled.
    pub async fn go_on(&mut self) -> bool {
        while self.ctl.pause.load(Ordering::Relaxed) && !self.ctl.cancel.load(Ordering::Relaxed) {
            self.emit(true);
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        !self.ctl.cancel.load(Ordering::Relaxed)
    }

    pub fn emit(&mut self, force: bool) {
        if !force && self.last_emit.elapsed() < Duration::from_millis(120) {
            return;
        }
        self.last_emit = Instant::now();
        let secs = self.started.elapsed().as_secs_f64().max(0.001);
        let _ = self.app.emit(
            "job-progress",
            Progress {
                id: self.id,
                total_bytes: self.total_bytes,
                done_bytes: self.done_bytes,
                total_files: self.total_files,
                done_files: self.done_files,
                current: self.current.clone(),
                bytes_per_sec: (self.done_bytes as f64 / secs) as u64,
                paused: self.ctl.pause.load(Ordering::Relaxed),
                scanning: false,
            },
        );
    }

    /// Reports the end (an error, or cancelled) and forgets the job.
    pub fn finish(mut self, cancelled: bool, error: Option<String>) {
        self.emit(true);
        // (A move to or from a server is a copy too: the file here is a new one.)
        crate::events::record(crate::events::Kind::Copy, &self.moved);
        let created = self.moved.iter().map(|(_, to)| to.clone()).collect();
        let done = Done { id: self.id, moved: std::mem::take(&mut self.moved), created, skipped: 0, replaced: 0, cancelled, error, compared: None };
        let _ = self.app.emit("job-done", done);
        use tauri::Manager;
        self.app.state::<Jobs>().map.lock().unwrap().remove(&self.id);
    }
}

/// Copies or moves `sources` into the folder `dest`.
#[tauri::command]
pub fn job_transfer(app: AppHandle, jobs: State<Jobs>, sources: Vec<String>, dest: String, is_move: bool, policy: Choice) -> Result<u64, String> {
    let dest_dir = PathBuf::from(&dest);
    if !dest_dir.is_dir() {
        return Err(format!("コピー先が見つかりません: {dest}"));
    }
    let mut pairs = Vec::new();
    for src in sources {
        let from = PathBuf::from(&src);
        let Some(name) = from.file_name() else { continue };
        if crate::casing::is_within(&dest_dir, &from) {
            return Err(format!("フォルダをそれ自身の中に入れることはできません: {src}"));
        }
        let here = from.parent().is_some_and(|p| crate::casing::same_dir(p, &dest_dir));
        if is_move && here {
            continue; // already there
        }
        // Copying into the same folder is "duplicate": always a new name.
        let to = if here { unique_target(&dest_dir, name) } else { dest_dir.join(name) };
        pairs.push((from, to));
    }
    Ok(start(app, &jobs, is_move, policy, pairs))
}

/// Moves items to exact places (undo of a move or rename).
#[tauri::command]
pub fn job_restore(app: AppHandle, jobs: State<Jobs>, pairs: Vec<Pair>) -> u64 {
    let pairs: Vec<_> = pairs.into_iter().map(|p| (PathBuf::from(p.from), PathBuf::from(p.to))).collect();
    spawn(app, &jobs, true, Choice::Ask, move |run| run.restore(&pairs))
}

#[tauri::command]
pub fn job_control(jobs: State<Jobs>, id: u64, action: String) {
    if let Some(ctl) = jobs.map.lock().unwrap().get(&id) {
        match action.as_str() {
            "pause" => ctl.pause.store(true, Ordering::Relaxed),
            "resume" => ctl.pause.store(false, Ordering::Relaxed),
            _ => {
                ctl.cancel.store(true, Ordering::Relaxed);
                ctl.cv.notify_all();
            }
        }
    }
}

#[tauri::command]
pub fn job_resolve(jobs: State<Jobs>, id: u64, choice: Choice, apply_all: bool) {
    if let Some(ctl) = jobs.map.lock().unwrap().get(&id) {
        *ctl.answer.lock().unwrap() = Some((choice, apply_all));
        ctl.cv.notify_all();
    }
}

/// Renames many items at once. Goes through temporary names first, so swaps and chains
/// ("a"→"b", "b"→"c") work. Returns (old path, new path) for undo.
#[tauri::command]
pub fn rename_batch(items: Vec<Pair>) -> Result<Vec<(String, String)>, String> {
    let mut plan = Vec::new();
    let sources: std::collections::HashSet<String> = items.iter().map(|p| crate::casing::fold(&p.from)).collect();
    let mut targets = std::collections::HashSet::new();
    for p in &items {
        crate::fs_ops::validate_name(&p.to)?;
        let from = PathBuf::from(&p.from);
        let to = from.with_file_name(&p.to);
        if from == to {
            continue;
        }
        let case_only = from.to_string_lossy().to_lowercase() == to.to_string_lossy().to_lowercase();
        if !targets.insert(to.to_string_lossy().to_lowercase()) {
            return Err(format!("同じ名前が重なります: {}", p.to));
        }
        if to.exists() && !case_only && !sources.contains(&crate::casing::fold(&to.to_string_lossy())) {
            return Err(format!("同じ名前の項目がすでにあります: {}", p.to));
        }
        plan.push((from, to));
    }
    let mut staged = Vec::new();
    for (i, (from, to)) in plan.iter().enumerate() {
        let tmp = from.with_file_name(format!(".folio-rename-{}-{i}", std::process::id()));
        if let Err(e) = fs::rename(from, &tmp) {
            for (f, t, _) in staged.iter().rev() {
                let _ = fs::rename(t, f);
            }
            return Err(format!("{}: {e}", from.display()));
        }
        staged.push((from.clone(), tmp, to.clone()));
    }
    let mut done = Vec::new();
    for (from, tmp, to) in &staged {
        if let Err(e) = fs::rename(tmp, to) {
            let _ = fs::rename(tmp, from);
            crate::shelf::moved(&done);
            return Err(format!("{}: {e}", to.display()));
        }
        done.push((from.to_string_lossy().into_owned(), to.to_string_lossy().into_owned()));
    }
    crate::shelf::moved(&done);
    Ok(done)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Undo must leave alone what was in a folder before another one was merged into it.
    #[test]
    fn merging_notes_only_what_is_new() {
        for is_move in [false, true] {
            let d = std::env::temp_dir().join(format!("folio-merge-{is_move}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&d);
            let (a, b) = (d.join("from/A"), d.join("to/A"));
            fs::create_dir_all(a.join("both/new")).unwrap();
            fs::create_dir_all(b.join("both")).unwrap();
            for p in [a.join("x.txt"), a.join("both/y.txt"), a.join("both/new/z.txt"), b.join("mine.txt"), b.join("both/mine.txt")] {
                fs::write(p, "1").unwrap();
            }
            let mut run = Run::new(None, 1, Arc::new(Ctl::default()), is_move, Choice::Replace);
            run.copy_pairs(&[(a.clone(), b.clone())]).unwrap();
            let p = |n: &str| b.join(n).to_string_lossy().into_owned();
            assert_eq!(run.out.created, [p("both").clone() + std::path::MAIN_SEPARATOR_STR + "new", p("both").clone() + std::path::MAIN_SEPARATOR_STR + "y.txt", p("x.txt")]);
            assert_eq!(a.exists(), !is_move);
            if is_move {
                // Undo, as the app does it.
                let back: Vec<_> = run.out.moved.iter().map(|(f, t)| (PathBuf::from(t), PathBuf::from(f))).collect();
                Run::new(None, 2, Arc::new(Ctl::default()), true, Choice::Ask).restore(&back).unwrap();
                assert!(a.join("x.txt").exists() && a.join("both/y.txt").exists() && a.join("both/new/z.txt").exists());
                assert!(!a.join("mine.txt").exists() && !b.join("x.txt").exists());
            }
            assert!(b.join("mine.txt").exists() && b.join("both/mine.txt").exists());
            fs::remove_dir_all(&d).ok();
        }
    }

    /// The same place under another spelling (or through a link) is still the same item.
    #[test]
    fn never_replaces_an_item_with_itself() {
        let d = std::env::temp_dir().join(format!("folio-self-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("Work/sub")).unwrap();
        fs::write(d.join("Work/a.txt"), "only copy").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(d.join("Work"), d.join("link")).unwrap();
        assert!(crate::casing::is_within(&d.join("work/SUB"), &d.join("Work")));
        assert!(!crate::casing::is_within(&d.join("Work"), &d.join("Work/sub")));
        for other in ["Work", "work", "link"] {
            let to = d.join(other).join("a.txt");
            if !to.exists() {
                continue; // a disk that tells upper and lower case apart
            }
            for is_move in [true, false] {
                let mut run = Run::new(None, 1, Arc::new(Ctl::default()), is_move, Choice::Replace);
                run.copy_pairs(&[(d.join("Work/a.txt"), to.clone())]).unwrap();
                assert_eq!(run.out.replaced, 0);
                assert_eq!(fs::read_to_string(d.join("Work/a.txt")).unwrap(), "only copy");
                assert_eq!(d.join("Work/a 2.txt").exists(), !is_move);
                let _ = fs::remove_file(d.join("Work/a 2.txt"));
            }
        }
        fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn batch_rename_swaps_and_chains() {
        let d = std::env::temp_dir().join(format!("folio-rename-{}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        for n in ["a", "b", "c"] {
            fs::write(d.join(n), n).unwrap();
        }
        let p = |n: &str| d.join(n).to_string_lossy().into_owned();
        // a→b, b→a (swap), c→d
        let done = rename_batch(vec![
            Pair { from: p("a"), to: "b".into() },
            Pair { from: p("b"), to: "a".into() },
            Pair { from: p("c"), to: "d".into() },
        ])
        .unwrap();
        assert_eq!(done.len(), 3);
        assert_eq!(fs::read_to_string(d.join("b")).unwrap(), "a");
        assert_eq!(fs::read_to_string(d.join("a")).unwrap(), "b");
        assert_eq!(fs::read_to_string(d.join("d")).unwrap(), "c");
        assert!(rename_batch(vec![Pair { from: p("a"), to: "x".into() }, Pair { from: p("b"), to: "x".into() }]).is_err());
        fs::remove_dir_all(&d).ok();
    }
}
