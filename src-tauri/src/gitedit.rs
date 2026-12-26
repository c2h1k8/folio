//! Git, the finer work: some lines of a file, who wrote a line, putting commits in order,
//! backing out of a clash, a commit as a folder, making and fetching repositories.

use crate::git::{ChangeRef, blocking, on_files, run, run_with, text_at, text_of_file};
use crate::gitlog::rev;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

fn out(dir: &Path, args: &[&str]) -> Result<String, String> {
    Ok(String::from_utf8_lossy(&run(dir, args)?).trim_end_matches(['\r', '\n']).to_string())
}

pub fn git_dir(dir: &Path) -> Result<PathBuf, String> {
    Ok(PathBuf::from(out(dir, &["rev-parse", "--absolute-git-dir"])?))
}

fn names(bytes: &[u8]) -> Vec<String> {
    String::from_utf8_lossy(bytes).split('\0').filter(|n| !n.is_empty()).map(str::to_string).collect()
}

/// A temporary file of our own, gone when dropped.
struct Temp(PathBuf);
impl Temp {
    fn new(what: &str) -> Self {
        static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        Temp(std::env::temp_dir().join(format!("folio-{what}-{}-{}", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::Relaxed))))
    }
    fn text(&self) -> String {
        self.0.to_string_lossy().into_owned()
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        std::fs::remove_file(&self.0).ok();
    }
}

/* ---------- some lines of a file ---------- */

/// Lines from `from` up to `to` (not included) of the text before ("a") or after ("b").
#[derive(Deserialize)]
pub struct Piece {
    side: char,
    from: usize,
    to: usize,
}

/// Cut as the screen cuts them (\r\n, \r or \n), each with its own ending.
fn cut(b: &[u8]) -> Vec<(&[u8], &[u8])> {
    let mut v = Vec::new();
    let (mut from, mut i) = (0, 0);
    while i < b.len() {
        let n = match b[i] {
            b'\r' if b.get(i + 1) == Some(&b'\n') => 2,
            b'\r' | b'\n' => 1,
            _ => 0,
        };
        if n > 0 {
            v.push((&b[from..i], &b[i..i + n]));
            from = i + n;
        }
        i += n.max(1);
    }
    v.push((&b[from..], &b[..0]));
    v
}

fn build(a: &[u8], b: &[u8], pieces: &[Piece]) -> Result<Vec<u8>, String> {
    let (a, b) = (cut(a), cut(b));
    let eol = a.iter().chain(&b).map(|l| l.1).find(|e| !e.is_empty()).unwrap_or(b"\n");
    let mut lines = Vec::new();
    for p in pieces {
        lines.extend_from_slice((if p.side == 'a' { &a } else { &b }).get(p.from..p.to).ok_or("行の位置が合いません")?);
    }
    let mut all = Vec::new();
    for (i, (text, end)) in lines.iter().enumerate() {
        all.extend_from_slice(text);
        // (A last line without an ending, that isn't the last any more.)
        let open = end.is_empty() && !text.is_empty() && lines[i + 1..].iter().any(|l| !l.0.is_empty() || !l.1.is_empty());
        all.extend_from_slice(if open { eol } else { end });
    }
    Ok(all)
}

/// The same lines as on screen? (The file may have been changed since.)
fn as_shown(bytes: &[u8], shown: &str) -> Result<(), String> {
    if bytes.contains(&0) || bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]) {
        return Err("この文字コードのファイルは、行ごとには扱えません。ファイル全体で行ってください".into());
    }
    let text = crate::mediainfo::text_of(bytes.to_vec()).ok_or("文字として読めないファイルです")?;
    let lines = |t: &str| cut(t.as_bytes()).iter().map(|l| l.0.to_vec()).collect::<Vec<_>>();
    if lines(&text) == lines(shown) { Ok(()) } else { Err("ファイルの中身が変わっています。読み直してから、もう一度行ってください".into()) }
}

fn mode_of(dir: &Path, path: &str) -> String {
    let now = run(dir, &["--literal-pathspecs", "ls-files", "-s", "-z", "--", path]).unwrap_or_default();
    if let Some(m) = String::from_utf8_lossy(&now).split(' ').next().filter(|m| m.len() == 6) {
        return m.to_string();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if std::fs::metadata(dir.join(path)).is_ok_and(|m| m.permissions().mode() & 0o100 != 0) {
            return "100755".into();
        }
    }
    "100644".into()
}

/// `how`: "stage" / "unstage" change what is staged; "discard" gives what the file is to become.
fn lines_of(dir: &Path, file: &ChangeRef, how: &str, a: &str, b: &str, pieces: &[Piece]) -> Result<Vec<u8>, String> {
    let full = dir.join(&file.path);
    if crate::document::label(&full).is_some() {
        return Err("Word や Excel などのファイルは、行ごとには扱えません".into());
    }
    let blob = |spec: String| run(dir, &["cat-file", "blob", &spec]).unwrap_or_default();
    let (before, after) = match how {
        "unstage" => (blob(format!("HEAD:{}", file.old.as_deref().unwrap_or(&file.path))), blob(format!(":{}", file.path))),
        "discard" => (run(dir, &["cat-file", "--filters", &format!(":{}", file.path)])?, std::fs::read(&full).map_err(|e| e.to_string())?),
        _ => {
            // As git would keep it (line endings and so on).
            let now = if full.exists() { blob(out(dir, &["hash-object", "-w", &format!("--path={}", file.path), "--", &file.path])?) } else { Vec::new() };
            (blob(format!(":{}", file.path)), now)
        }
    };
    as_shown(&before, a)?;
    as_shown(&after, b)?;
    let new = build(&before, &after, pieces)?;
    if how != "discard" {
        let tmp = Temp::new("lines");
        std::fs::write(&tmp.0, &new).map_err(|e| e.to_string())?;
        let id = out(dir, &["hash-object", "-w", "--no-filters", "--", &tmp.text()])?;
        run(dir, &["update-index", "--add", "--cacheinfo", &format!("{},{id},{}", mode_of(dir, &file.path), file.path)])?;
    }
    Ok(new)
}

/// Stages, unstages or takes back some lines. `a` / `b`: the two texts as they are on screen;
/// `pieces`: what the text is to be made of. Taking back puts the file as it was in the trash.
#[tauri::command]
pub async fn git_lines(root: String, file: ChangeRef, how: String, a: String, b: String, pieces: Vec<Piece>) -> Result<Vec<crate::fs_ops::Trashed>, String> {
    let full = Path::new(&root).join(&file.path);
    let discard = how == "discard";
    let new = blocking(move || lines_of(Path::new(&root), &file, &how, &a, &b, &pieces)).await?;
    if !discard {
        return Ok(vec![]);
    }
    let rights = std::fs::metadata(&full).map_err(|e| e.to_string())?.permissions();
    let trashed = crate::fs_ops::trash_paths(vec![full.to_string_lossy().into_owned()]).await?;
    if let Err(e) = std::fs::write(&full, new) {
        std::fs::remove_file(&full).ok();
        crate::fs_ops::untrash(trashed).await?;
        return Err(e.to_string());
    }
    std::fs::set_permissions(&full, rights).ok();
    Ok(trashed)
}

/* ---------- who wrote a line ---------- */

#[derive(Serialize, Default, Clone)]
pub struct Writer {
    /// "" for what isn't committed yet.
    id: String,
    author: String,
    at: i64,
    subject: String,
    /// What the file was called in it.
    path: String,
    /// The commit before it, and the file's name there.
    before: Option<(String, String)>,
}

#[derive(Serialize)]
pub struct Blame {
    commits: Vec<Writer>,
    /// Which of them wrote the line, and the line.
    lines: Vec<(usize, String)>,
}

/// `at`: as of this commit (empty: the file as it is now).
#[tauri::command]
pub async fn git_blame(root: String, at: String, path: String) -> Result<Blame, String> {
    blocking(move || {
        let dir = Path::new(&root);
        let mut args = vec!["-c", "core.quotepath=off", "blame", "--porcelain"];
        if !at.is_empty() {
            args.push(rev(&at)?);
        }
        args.extend(["--", &path]);
        let raw = run(dir, &args)?;
        let mut commits: Vec<Writer> = Vec::new();
        let mut place = std::collections::HashMap::new();
        let mut who = Vec::new();
        let mut text = Vec::new();
        let mut now = 0;
        let mut head = true;
        for l in raw.split(|c| *c == b'\n') {
            if let Some(t) = l.strip_prefix(b"\t") {
                who.push(now);
                text.extend_from_slice(t.strip_suffix(b"\r").unwrap_or(t));
                text.push(b'\n');
                head = true;
                continue;
            }
            let l = String::from_utf8_lossy(l);
            let (key, value) = l.split_once(' ').unwrap_or((&l, ""));
            if head {
                if key.is_empty() {
                    continue;
                }
                now = *place.entry(key.to_string()).or_insert_with(|| {
                    commits.push(Writer { id: if key.bytes().all(|c| c == b'0') { String::new() } else { key.into() }, ..Default::default() });
                    commits.len() - 1
                });
                head = false;
                continue;
            }
            let c = &mut commits[now];
            match key {
                "author" => c.author = value.into(),
                "author-time" => c.at = value.parse::<i64>().unwrap_or(0) * 1000,
                "summary" => c.subject = value.into(),
                "filename" => c.path = value.into(),
                "previous" => c.before = value.split_once(' ').map(|(i, p)| (i.into(), p.into())),
                _ => {}
            }
        }
        if text.iter().take(8000).any(|c| *c == 0) {
            return Err("文字として読めないファイルです".into());
        }
        let text = crate::mediainfo::text_of(text).ok_or("文字として読めないファイルです")?;
        let lines = who.into_iter().zip(text.split('\n').map(str::to_string)).collect();
        Ok(Blame { commits, lines })
    })
    .await
}

/* ---------- two states against each other ---------- */

/// The files that differ between two commits; `to` empty: up to the files as they are now.
#[tauri::command]
pub async fn git_between(root: String, from: String, to: String) -> Result<Vec<crate::git::Change>, String> {
    blocking(move || {
        let mut args = vec!["-c", "core.quotepath=off", "diff", "-z", "-M", "--name-status", "--no-ext-diff", rev(&from)?];
        if !to.is_empty() {
            args.push(rev(&to)?);
        }
        args.push("--");
        Ok(crate::gitlog::name_status(&String::from_utf8_lossy(&run(Path::new(&root), &args)?)))
    })
    .await
}

#[tauri::command]
pub async fn git_between_sides(root: String, from: String, to: String, file: ChangeRef) -> Result<(Option<String>, Option<String>), String> {
    blocking(move || {
        let dir = Path::new(&root);
        let old = file.old.as_deref().unwrap_or(&file.path);
        let a = text_at(dir, &format!("{}:{old}", rev(&from)?), old);
        let b = if to.is_empty() { text_of_file(&dir.join(&file.path)) } else { text_at(dir, &format!("{}:{}", rev(&to)?, file.path), &file.path) };
        Ok((a, b))
    })
    .await
}

/* ---------- clashes, one at a time ---------- */

/// Settles the clash number `n` of a file, which has `of` of them: "ours", "theirs", "both" or
/// "swapped" (theirs first).
fn settle(b: &[u8], n: usize, of: usize, how: &str) -> Result<Vec<u8>, String> {
    let is = |t: &[u8], c: u8| t.len() >= 7 && t[..7].iter().all(|x| *x == c) && (t.len() == 7 || t[7] == b' ');
    // What is outside, and for each clash: its lines as they are, one side, the other.
    let (mut all, mut whole, mut ours, mut theirs) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    let (mut part, mut seen) = (0, 0);
    for (t, end) in cut(b) {
        let line = [t, end].concat();
        if part == 0 && is(t, b'<') && t.len() > 7 {
            part = 1;
            whole.clone_from(&line);
            ours.clear();
            theirs.clear();
            continue;
        }
        if part == 0 {
            all.extend(line);
            continue;
        }
        whole.extend_from_slice(&line);
        match part {
            1 if is(t, b'|') => part = 2,
            1 | 2 if t == b"=======" => part = 3,
            3 if is(t, b'>') => {
                part = 0;
                match how {
                    _ if seen != n => all.append(&mut whole),
                    "ours" => all.append(&mut ours),
                    "theirs" => all.append(&mut theirs),
                    "swapped" => {
                        all.append(&mut theirs);
                        all.append(&mut ours);
                    }
                    _ => {
                        all.append(&mut ours);
                        all.append(&mut theirs);
                    }
                }
                seen += 1;
            }
            1 => ours.extend(line),
            3 => theirs.extend(line),
            _ => {}
        }
    }
    if part != 0 || seen != of { Err("ファイルの中身が変わっています。読み直してから、もう一度行ってください".into()) } else { Ok(all) }
}

#[tauri::command]
pub async fn git_settle(root: String, path: String, n: usize, of: usize, how: String) -> Result<(), String> {
    blocking(move || {
        let full = Path::new(&root).join(path);
        let new = settle(&std::fs::read(&full).map_err(|e| e.to_string())?, n, of, &how)?;
        std::fs::write(full, new).map_err(|e| e.to_string())
    })
    .await
}

/* ---------- putting commits in order ---------- */

/// The whole messages of a range of commits, newest first: (id, message).
#[tauri::command]
pub async fn git_messages(root: String, range: String) -> Result<Vec<(String, String)>, String> {
    blocking(move || {
        let all = run(Path::new(&root), &["log", "-z", "--format=%H%x1f%B", rev(&range)?, "--"])?;
        Ok(names(&all).iter().filter_map(|r| r.split_once('\x1f')).map(|(i, m)| (i.into(), m.trim().into())).collect())
    })
    .await
}

#[derive(Deserialize)]
pub struct Todo {
    id: String,
    /// "pick", "fixup" (into the one before), "edit" (stops there) or "drop"
    how: String,
    /// The message it gets, with all that went into it so far.
    message: Option<String>,
}

fn quoted(p: &Path) -> String {
    let p = p.to_string_lossy();
    let p = if cfg!(windows) { p.trim_start_matches(r"\\?\").replace('\\', "/") } else { p.into_owned() };
    format!("'{}'", p.replace('\'', r"'\''"))
}

/// Rewrites everything after `base` (empty: from the very first commit), oldest first in `items`.
#[tauri::command]
pub async fn git_rewrite(root: String, base: String, items: Vec<Todo>) -> Result<(), String> {
    blocking(move || {
        let dir = Path::new(&root);
        let range = if base.is_empty() { "HEAD".to_string() } else { format!("{}..HEAD", rev(&base)?) };
        let mut there: Vec<String> = out(dir, &["rev-list", &range])?.lines().map(str::to_string).collect();
        let mut given: Vec<String> = items.iter().map(|t| t.id.clone()).collect();
        there.sort();
        given.sort();
        if there != given {
            return Err("履歴が変わっています。読み直してから、もう一度行ってください".into());
        }
        if !out(dir, &["rev-list", "--merges", "--max-count=1", &range])?.is_empty() {
            return Err("マージを含む範囲は整理できません。マージより後のコミットを選んでください".into());
        }
        if items.iter().find(|t| t.how != "drop").is_some_and(|t| t.how == "fixup") {
            return Err("一番古いコミットは、前とまとめられません".into());
        }
        // (Kept until the next time: a rebase that stops half way still needs them.)
        let keep = git_dir(dir)?.join("folio-rebase");
        std::fs::remove_dir_all(&keep).ok();
        std::fs::create_dir_all(&keep).map_err(|e| e.to_string())?;
        let mut todo = String::new();
        for (i, t) in items.iter().enumerate() {
            let how = ["pick", "fixup", "edit", "drop"].into_iter().find(|h| *h == t.how).ok_or("知らない操作です")?;
            todo += &format!("{how} {}\n", t.id);
            if let Some(m) = &t.message {
                let f = keep.join(format!("message-{i}"));
                std::fs::write(&f, m).map_err(|e| e.to_string())?;
                todo += &format!("exec git commit --amend -q -F {}\n", quoted(&f));
            }
        }
        if items.iter().all(|t| t.how == "drop") {
            todo += "noop\n";
        }
        let list = keep.join("todo");
        std::fs::write(&list, todo).map_err(|e| e.to_string())?;
        let editor = format!("cp {}", quoted(&list));
        let onto = if base.is_empty() { "--root" } else { &base };
        run_with(dir, &["rebase", "-q", "-i", "--autostash", onto], &[("GIT_SEQUENCE_EDITOR", &editor), ("GIT_EDITOR", "true")]).map(|_| ())
    })
    .await
}

/* ---------- backing out of a clash that git itself has no way back from ---------- */

/// How things stood before a stash or a patch was put into the files.
#[derive(Serialize, Deserialize, Default)]
struct Before {
    /// "unstash" or "patch"
    state: String,
    stash: String,
    /// The branch (or commit) to go back to; "" when it wasn't left.
    from: String,
    /// Already changed, or new, before the patch: not ours to touch.
    others: Vec<String>,
}

fn note(dir: &Path) -> Result<PathBuf, String> {
    Ok(git_dir(dir)?.join("folio-before.json"))
}

fn unmerged(dir: &Path) -> bool {
    run(dir, &["ls-files", "-u", "-z"]).is_ok_and(|o| !o.is_empty())
}

fn remember(dir: &Path, b: &Before) -> Result<(), String> {
    std::fs::write(note(dir)?, serde_json::to_vec(b).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

/// "unstash", "patch", or "" when there is nothing (left) to back out of.
pub fn clash(dir: &Path) -> &'static str {
    let Ok(f) = note(dir) else { return "" };
    let Some(b) = std::fs::read(&f).ok().and_then(|b| serde_json::from_slice::<Before>(&b).ok()) else { return "" };
    if !unmerged(dir) {
        std::fs::remove_file(f).ok();
        return "";
    }
    if b.state == "patch" { "patch" } else { "unstash" }
}

fn clean(dir: &Path) -> bool {
    run(dir, &["status", "--porcelain", "--untracked-files=no"]).is_ok_and(|o| o.is_empty())
}

pub fn unstash(dir: &Path, name: &str, id: &str, drop: bool, from: &str) -> Result<(), String> {
    let git = |args: &[&str]| run_with(dir, args, &[("GIT_EDITOR", "true")]).map(|_| ());
    let what = if drop { "pop" } else { "apply" };
    let was_clean = clean(dir);
    // What the system puts into folders by itself: back already, it would stand in the way.
    if let Ok(l) = run(dir, &["ls-tree", "-r", "-z", "--name-only", &format!("{id}^3")]) {
        for n in names(&l).iter().filter(|n| [".DS_Store", "Thumbs.db", "desktop.ini"].contains(&n.rsplit('/').next().unwrap_or_default())) {
            std::fs::remove_file(dir.join(n)).ok();
        }
    }
    let done = if was_clean {
        // (--index: what was staged comes back staged. Not possible when it clashes: then without.)
        match git(&["stash", what, "-q", "--index", name]) {
            Err(e) if e.contains("without --index") => git(&["stash", what, "-q", name]),
            done => done,
        }
    } else {
        git(&["stash", what, "-q", name])
    };
    if done.is_err() && was_clean && unmerged(dir) {
        remember(dir, &Before { state: "unstash".into(), stash: id.into(), from: from.into(), ..Default::default() })?;
    }
    done
}

/// Puts the changes away, switches, and brings them back.
pub fn switch_with(dir: &Path, name: &str, track: bool, message: &str) -> Result<(), String> {
    let from = out(dir, &["symbolic-ref", "-q", "--short", "HEAD"]).or_else(|_| out(dir, &["rev-parse", "HEAD"]))?;
    run(dir, &["stash", "push", "-q", "-u", "-m", message])?;
    let id = out(dir, &["rev-parse", "stash@{0}"])?;
    let args: &[&str] = if track { &["switch", "-q", "--track", name] } else { &["switch", "-q", name] };
    if let Err(e) = run(dir, args) {
        unstash(dir, "stash@{0}", &id, true, "")?;
        return Err(e);
    }
    unstash(dir, "stash@{0}", &id, true, &from)
}

fn untracked(dir: &Path) -> Result<Vec<String>, String> {
    Ok(names(&run(dir, &["ls-files", "-o", "-z", "--exclude-standard"])?))
}

/// Only the changes of a patch. Where it doesn't fit as it is, it is merged with what it was made from.
pub fn apply_patch(dir: &Path, file: &str) -> Result<(), String> {
    if run(dir, &["apply", "--whitespace=nowarn", "--", file]).is_ok() {
        return Ok(());
    }
    let mut others = names(&run(dir, &["diff-files", "--name-only", "-z"])?);
    others.extend(untracked(dir)?);
    let index = git_dir(dir)?.join("index");
    let kept = index.with_file_name("folio-before-index");
    std::fs::copy(&index, &kept).map_err(|e| e.to_string())?;
    let done = run(dir, &["apply", "--3way", "--whitespace=nowarn", "--", file]).map(|_| ());
    if done.is_err() && unmerged(dir) {
        remember(dir, &Before { state: "patch".into(), others, ..Default::default() })?;
    } else {
        std::fs::remove_file(kept).ok();
    }
    done.map_err(|e| if e.contains("does not match index") { format!("パッチが変えるファイルに、ステージしていない変更があります。先にコミットするか退避してください。\n{e}") } else { e })
}

/// A patch as a commit. One that can't even be merged leaves nothing behind.
pub fn apply_mail(dir: &Path, file: &str) -> Result<(), String> {
    run(dir, &["am", "-q", "--3way", "--keep-cr", "--", file]).map(|_| ()).map_err(|e| {
        if unmerged(dir) || !git_dir(dir).is_ok_and(|g| g.join("rebase-apply/applying").exists()) {
            return e;
        }
        match run(dir, &["am", "--abort"]) {
            Ok(_) => format!("このパッチは、今のファイルに当てられませんでした。適用前の状態に戻しています。\n{e}"),
            Err(more) => format!("{e}\n{more}"),
        }
    })
}

/// Back to how it was before the stash or the patch.
pub fn back_out(dir: &Path) -> Result<(), String> {
    let f = note(dir)?;
    let b: Before = serde_json::from_slice(&std::fs::read(&f).map_err(|_| "元に戻すための記録がありません")?).map_err(|e| e.to_string())?;
    if b.state == "patch" {
        let index = git_dir(dir)?.join("index");
        let kept = index.with_file_name("folio-before-index");
        // (What the clash made of the files, seen from how they were staged.)
        std::fs::copy(&kept, &index).map_err(|e| e.to_string())?;
        run(dir, &["update-index", "-q", "--refresh"]).ok();
        let theirs = |l: Vec<String>| l.into_iter().filter(|n| !b.others.contains(n)).collect::<Vec<_>>();
        on_files(&dir.to_string_lossy(), &["checkout", "-q"], &theirs(names(&run(dir, &["diff-files", "--name-only", "-z"])?)))?;
        for n in theirs(untracked(dir)?) {
            std::fs::remove_file(dir.join(n)).ok();
        }
        std::fs::remove_file(kept).ok();
        std::fs::remove_file(f).ok();
        return Ok(());
    }
    let id = rev(&b.stash)?;
    // The stash has to be there still, as it is all there is of the changes.
    let place = || -> Result<Option<usize>, String> { Ok(out(dir, &["stash", "list", "--format=%H"])?.lines().position(|l| l == id)) };
    if place()?.is_none() {
        return Err("退避した変更がスタッシュに見つからないため、元に戻せません".into());
    }
    run(dir, &["reset", "-q", "--hard"])?;
    // The new files it brought, as long as nobody has touched them.
    let new = format!("{id}^3");
    if let Ok(l) = run(dir, &["ls-tree", "-r", "-z", "--name-only", &new]) {
        for n in names(&l) {
            let same = out(dir, &["hash-object", &format!("--path={n}"), "--", &n]).is_ok_and(|h| out(dir, &["rev-parse", &format!("{new}:{n}")]).is_ok_and(|w| w == h));
            if same {
                std::fs::remove_file(dir.join(&n)).ok();
            }
        }
    }
    std::fs::remove_file(f).ok();
    if b.from.is_empty() {
        return Ok(());
    }
    let from = rev(&b.from)?;
    run(dir, &["switch", "-q", from]).or_else(|_| run(dir, &["switch", "-q", "--detach", from]))?;
    let at = place()?.ok_or("退避した変更が見つかりません")?;
    unstash(dir, &format!("stash@{{{at}}}"), id, true, "")
}

/* ---------- files git is to leave alone ---------- */

/// `what`: "file", "ext" (all with its extension) or "folder" (the one it is in).
fn pattern(path: &str, what: &str) -> Option<String> {
    let safe = |s: &str| {
        let mut t: String = s.chars().flat_map(|c| if "\\*?[".contains(c) { vec!['\\', c] } else { vec![c] }).collect();
        if t.ends_with(' ') {
            t.insert(t.len() - 1, '\\');
        }
        t
    };
    match what {
        "ext" => path.rsplit('/').next()?.rsplit_once('.').filter(|(_, e)| !e.is_empty()).map(|(_, e)| format!("*.{}", safe(e))),
        "folder" => path.trim_end_matches('/').rsplit_once('/').map(|(d, _)| format!("/{}/", safe(d))),
        _ => Some(format!("/{}", safe(path))),
    }
}

pub fn ignore(dir: &Path, paths: &[String], what: &str) -> Result<(), String> {
    let f = dir.join(".gitignore");
    let mut text = match std::fs::read(&f) {
        Ok(b) => String::from_utf8(b).map_err(|_| ".gitignore が UTF-8 ではないため、書き足せません")?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.to_string()),
    };
    let eol = if text.contains("\r\n") { "\r\n" } else { "\n" };
    for p in paths {
        let line = pattern(p, what).ok_or("拡張子やフォルダがないファイルです")?;
        if text.lines().any(|l| l == line) {
            continue;
        }
        if !text.is_empty() && !text.ends_with('\n') {
            text += eol;
        }
        text += &line;
        text += eol;
    }
    std::fs::write(f, text).map_err(|e| e.to_string())
}

/* ---------- a commit as a folder; new repositories ---------- */

/// All files as they were in a commit: a folder in the temporary folder, or a zip at `dest`.
#[tauri::command]
pub async fn git_folder(root: String, id: String, dest: String) -> Result<String, String> {
    blocking(move || {
        let dir = Path::new(&root);
        if !dest.is_empty() {
            run(dir, &["archive", "--format=zip", "-o", &dest, rev(&id)?])?;
            return Ok(dest);
        }
        let short = out(dir, &["rev-parse", "--short", &format!("{}^{{commit}}", rev(&id)?)])?;
        let name = dir.file_name().unwrap_or_default().to_string_lossy().into_owned();
        // (Two repositories of the same name don't share it.)
        let place = std::env::temp_dir().join("folio-git").join(format!("{:x}", {
            use std::hash::{Hash, Hasher};
            let mut h = std::collections::hash_map::DefaultHasher::new();
            root.hash(&mut h);
            h.finish()
        }));
        let to = place.join(format!("{name} {short}"));
        if to.is_dir() {
            return Ok(to.to_string_lossy().into_owned());
        }
        let half = place.join(format!("{short}.part"));
        std::fs::remove_dir_all(&half).ok();
        std::fs::create_dir_all(&half).map_err(|e| e.to_string())?;
        let index = Temp::new("tree");
        let at = index.text();
        let env = [("GIT_INDEX_FILE", at.as_str())];
        run_with(dir, &["read-tree", &id], &env)?;
        run_with(dir, &["checkout-index", "-a", "-q", &format!("--prefix={}/", half.to_string_lossy().replace('\\', "/"))], &env)?;
        std::fs::rename(&half, &to).map_err(|e| e.to_string())?;
        Ok(to.to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command]
pub async fn git_init(path: String) -> Result<(), String> {
    blocking(move || run(Path::new(&path), &["init", "-q"]).map(|_| ())).await
}

/// "Receiving objects:  45% (450/1000), 1.2 MiB" → (450, 1000)
fn counted(line: &str) -> Option<(u64, u64)> {
    let (_, rest) = line.split_once('(')?;
    let (a, b) = rest.split_once(')')?.0.split_once('/')?;
    Some((a.parse().ok()?, b.parse().ok()?))
}

/// Copies a repository from a server into the folder `parent`, as a job.
#[tauri::command]
pub fn git_clone(app: tauri::AppHandle, jobs: tauri::State<crate::jobs::Jobs>, parent: String, url: String, name: String) -> Result<u64, String> {
    let to = Path::new(&parent).join(&name);
    if name.is_empty() || name.contains(['/', '\\']) || name == "." || name == ".." || url.starts_with('-') {
        return Err("使えない名前か URL です".into());
    }
    if to.exists() {
        return Err(format!("「{name}」は、もうあります"));
    }
    let mut job = crate::jobs::Outside::new(app, &jobs);
    let id = job.id;
    tauri::async_runtime::spawn(async move {
        let mut c = crate::git::git(Path::new(&parent));
        c.args(["clone", "--progress", "--", &url, &name]).env("GIT_TERMINAL_PROMPT", "0").env("LANGUAGE", "en").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::piped());
        let mut child = match c.spawn() {
            Ok(c) => c,
            Err(e) => return job.finish(false, Some(format!("git を実行できません: {e}"))),
        };
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut err = child.stderr.take().unwrap();
        std::thread::spawn(move || {
            let (mut buf, mut line) = ([0u8; 4096], Vec::new());
            while let Ok(n) = std::io::Read::read(&mut err, &mut buf) {
                if n == 0 {
                    break;
                }
                for c in &buf[..n] {
                    if *c == b'\r' || *c == b'\n' {
                        tx.send(String::from_utf8_lossy(&line).into_owned()).ok();
                        line.clear();
                    } else {
                        line.push(*c);
                    }
                }
            }
            tx.send(String::from_utf8_lossy(&line).into_owned()).ok();
        });
        let mut said = String::new();
        let mut cancelled = false;
        loop {
            match tokio::time::timeout(std::time::Duration::from_millis(200), rx.recv()).await {
                Ok(None) => break,
                Ok(Some(l)) => {
                    if let Some((a, b)) = counted(&l) {
                        (job.done_files, job.total_files) = (a, b);
                        job.current = name.clone();
                        job.emit(false);
                    } else if l.starts_with("fatal:") || l.starts_with("error:") || l.contains("denied") {
                        said += &format!("{l}\n");
                    }
                }
                Err(_) => {}
            }
            if !job.go_on().await {
                cancelled = true;
                child.kill().ok();
                break;
            }
        }
        let ok = child.wait().is_ok_and(|s| s.success());
        if cancelled {
            // (It wasn't there before: all of it is ours.)
            std::fs::remove_dir_all(&to).ok();
        }
        job.finish(cancelled, (!ok && !cancelled).then(|| if said.is_empty() { "クローンに失敗しました".into() } else { said.trim().to_string() }));
    });
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gitlog::{Action, tests::{Repo, s, wait}};

    fn change(path: &str, index: &str, work: &str) -> ChangeRef {
        ChangeRef { path: s(path), old: None, index: s(index), work: s(work) }
    }
    fn p(side: char, from: usize, to: usize) -> Piece {
        Piece { side, from, to }
    }

    #[test]
    fn some_lines() {
        assert_eq!(build(b"1\r\n2\r\n", b"1\n2", &[p('a', 0, 1), p('b', 1, 2), p('b', 0, 1)]).unwrap(), b"1\r\n2\r\n1\n");
        assert_eq!(build(b"1\n2", b"1\n2\n3", &[p('a', 0, 2), p('b', 2, 3)]).unwrap(), b"1\n2\n3");
        let r = Repo::new("lines");
        r.commit("表 1.txt", "1\n2\n3\n", "最初");
        let new = "一\n2\n3\n4\n";
        std::fs::write(r.0.join("表 1.txt"), new).unwrap();
        // Only the last line.
        let old = "1\n2\n3\n";
        lines_of(&r.0, &change("表 1.txt", "", "M"), "stage", old, new, &[p('a', 0, 3), p('b', 3, 4), p('a', 3, 4)]).unwrap();
        let staged = "1\n2\n3\n4\n";
        assert_eq!(r.git(&["show", ":表 1.txt"]), staged.trim());
        assert_eq!(r.read("表 1.txt"), new);
        // Taken back out of what is staged.
        lines_of(&r.0, &change("表 1.txt", "M", "M"), "unstage", old, staged, &[p('b', 0, 3), p('b', 4, 5)]).unwrap();
        assert_eq!(r.git(&["diff", "--cached", "--name-only"]), "");
        // Out of the file: only the first line.
        assert_eq!(lines_of(&r.0, &change("表 1.txt", "", "M"), "discard", old, new, &[p('a', 0, 1), p('b', 1, 5)]).unwrap(), staged.as_bytes());
        // Changed since it was shown.
        assert!(lines_of(&r.0, &change("表 1.txt", "", "M"), "stage", old, "x\n", &[]).is_err());
        // A new file, in part.
        std::fs::write(r.0.join("新.txt"), "a\nb\n").unwrap();
        lines_of(&r.0, &change("新.txt", "", "?"), "stage", "", "a\nb\n", &[p('b', 1, 3)]).unwrap();
        assert_eq!(r.git(&["show", ":新.txt"]), "b");
    }

    #[test]
    fn settles_clashes() {
        let t = b"0\r\n<<<<<<< HEAD\r\na\r\n||||||| b\r\nx\r\n=======\r\nb\r\n>>>>>>> o\r\n1\r\n<<<<<<< HEAD\r\n=======\r\nc\r\n>>>>>>> o\r\n";
        let one = settle(t, 0, 2, "both").unwrap();
        assert!(one.starts_with(b"0\r\na\r\nb\r\n1\r\n<<<<<<< HEAD"));
        assert_eq!(settle(&one, 0, 1, "ours").unwrap(), b"0\r\na\r\nb\r\n1\r\n");
        assert_eq!(settle(&one, 0, 1, "swapped").unwrap(), b"0\r\na\r\nb\r\n1\r\nc\r\n");
        assert!(settle(t, 0, 1, "ours").is_err());
    }

    #[test]
    fn line_endings() {
        let r = Repo::new("crlf");
        r.git(&["config", "core.autocrlf", "true"]);
        r.commit("a.txt", "1\r\n2\r\n", "最初");
        std::fs::write(r.0.join("a.txt"), "1\r\n二\r\n3\r\n").unwrap();
        lines_of(&r.0, &change("a.txt", "", "M"), "stage", "1\n2\n", "1\r\n二\r\n3\r\n", &[p('a', 0, 2), p('b', 2, 3), p('a', 2, 3)]).unwrap();
        assert_eq!(run(&r.0, &["cat-file", "blob", ":a.txt"]).unwrap(), b"1\n2\n3\n");
        assert_eq!(lines_of(&r.0, &change("a.txt", "", "M"), "discard", "1\r\n2\r\n3\r\n", "1\r\n二\r\n3\r\n", &[p('a', 0, 4)]).unwrap(), b"1\r\n2\r\n3\r\n");
    }

    #[test]
    fn who_wrote_it() {
        let r = Repo::new("blame");
        let one = r.commit("a.txt", "1\n2\n", "最初");
        r.git(&["mv", "a.txt", "表 2.txt"]);
        r.git(&["commit", "-qm", "名前"]);
        let two = r.commit("表 2.txt", "1\n二\n", "二にする");
        std::fs::write(r.0.join("表 2.txt"), "1\n二\n3\n").unwrap();
        let b = wait(git_blame(r.root(), s(""), s("表 2.txt"))).unwrap();
        let by: Vec<_> = b.lines.iter().map(|(i, l)| (b.commits[*i].id.as_str(), l.as_str())).collect();
        assert_eq!(by, [(one.as_str(), "1"), (two.as_str(), "二"), ("", "3")]);
        let w = b.commits.iter().find(|c| c.id == two).unwrap();
        assert_eq!((w.author.as_str(), w.subject.as_str(), w.before.as_ref().unwrap().1.as_str()), ("花子", "二にする", "表 2.txt"));
        assert_eq!(wait(git_blame(r.root(), one.clone(), s("a.txt"))).unwrap().lines.len(), 2);
        // Two states against each other.
        let l = wait(git_between(r.root(), one.clone(), s(""))).unwrap();
        assert!(l.iter().any(|c| c.path == "表 2.txt"));
        let l = wait(git_between(r.root(), two.clone(), s(""))).unwrap();
        assert_eq!((l[0].path.as_str(), l[0].index.as_str()), ("表 2.txt", "M"));
        assert_eq!(wait(git_between_sides(r.root(), two, s(""), change("表 2.txt", "M", ""))).unwrap(), (Some(s("1\n二\n")), Some(s("1\n二\n3\n"))));
    }

    #[test]
    fn puts_in_order() {
        let r = Repo::new("todo it's");
        let base = r.commit("0.txt", "0\n", "最初");
        let ids: Vec<_> = ["a", "b", "c", "d"].iter().map(|n| r.commit(&format!("{n}.txt"), n, n)).collect();
        let t = |i: usize, how: &str, m: Option<&str>| Todo { id: ids[i].clone(), how: s(how), message: m.map(s) };
        assert_eq!(wait(git_messages(r.root(), format!("{base}..HEAD"))).unwrap()[0], (ids[3].clone(), s("d")));
        let subjects = || r.git(&["log", "--reverse", "--format=%s"]).replace('\n', " ");
        assert!(wait(git_rewrite(r.root(), base.clone(), vec![t(0, "pick", None)])).is_err());
        // Something not committed is still there after.
        std::fs::write(r.0.join("0.txt"), "書きかけ\n").unwrap();
        wait(git_rewrite(r.root(), base.clone(), vec![t(1, "pick", Some("ビー\n\nit's \"b\"")), t(0, "pick", None), t(2, "fixup", Some("a と c")), t(3, "drop", None)])).unwrap();
        assert_eq!((subjects().as_str(), r.read("0.txt").as_str()), ("最初 ビー a と c", "書きかけ\n"));
        assert_eq!((r.0.join("c.txt").exists(), r.0.join("d.txt").exists()), (true, false));
        r.git(&["checkout", "-q", "0.txt"]);
        // From the first commit on, and stopping at one.
        let all: Vec<_> = r.git(&["rev-list", "--reverse", "HEAD"]).lines().map(s).collect();
        let items = |l: Vec<(usize, &str)>| l.into_iter().map(|(i, how)| Todo { id: all[i].clone(), how: s(how), message: None }).collect::<Vec<_>>();
        wait(git_rewrite(r.root(), s(""), items(vec![(0, "pick"), (1, "edit"), (2, "pick")]))).unwrap();
        assert_eq!(r.refs().state, "rebase");
        r.act(Action::Continue { state: s("rebase") }).unwrap();
        assert_eq!((subjects().as_str(), r.refs().state), ("最初 ビー a と c", ""));
        let all: Vec<_> = r.git(&["rev-list", "--reverse", "HEAD"]).lines().map(s).collect();
        wait(git_rewrite(r.root(), all[0].clone(), all[1..].iter().map(|i| Todo { id: i.clone(), how: s("drop"), message: None }).collect())).unwrap();
        assert_eq!(subjects(), "最初");
    }

    #[test]
    fn backs_out() {
        let r = Repo::new("back");
        r.commit("a.txt", "1\n", "最初");
        r.git(&["branch", "other"]);
        r.git(&["switch", "-q", "other"]);
        r.commit("a.txt", "other\n", "other");
        r.git(&["switch", "-q", "main"]);
        // Switching with changes that clash: back on the old branch, everything as it was.
        std::fs::write(r.0.join("a.txt"), "main の書きかけ\n").unwrap();
        std::fs::write(r.0.join("新.txt"), "n\n").unwrap();
        std::fs::write(r.0.join(".DS_Store"), "1").unwrap();
        assert!(r.act(Action::SwitchWith { name: s("other"), track: false, message: s("x") }).is_err());
        assert_eq!((r.refs().state, r.refs().stashes.len(), r.git(&["branch", "--show-current"]).as_str()), ("unstash", 1, "other"));
        std::fs::write(r.0.join(".DS_Store"), "2").unwrap();
        r.act(Action::Abort { state: s("unstash") }).unwrap();
        std::fs::remove_file(r.0.join(".DS_Store")).unwrap();
        assert_eq!((r.git(&["branch", "--show-current"]).as_str(), r.read("a.txt").as_str(), r.read("新.txt").as_str(), r.refs().stashes.len(), r.refs().state), ("main", "main の書きかけ\n", "n\n", 0, ""));
        // No clash: the changes come along.
        r.git(&["checkout", "-q", "a.txt"]);
        r.act(Action::SwitchWith { name: s("other"), track: false, message: s("x") }).unwrap();
        assert_eq!((r.read("新.txt").as_str(), r.refs().stashes.len()), ("n\n", 0));

        // A patch, changes only, that clashes. What was staged and half written stays.
        let patch = r.0.with_extension("patch");
        r.commit("b.txt", "b\n", "b");
        std::fs::write(r.0.join("a.txt"), "パッチ\n").unwrap();
        std::fs::write(r.0.join("patched.txt"), "p\n").unwrap();
        r.git(&["add", "-A"]);
        std::fs::write(&patch, run(&r.0, &["diff", "--cached", "--binary"]).unwrap()).unwrap();
        r.git(&["reset", "-q", "--hard"]);
        r.commit("a.txt", "手元\n", "手元");
        std::fs::write(r.0.join("staged.txt"), "s\n").unwrap();
        r.git(&["add", "staged.txt"]);
        std::fs::write(r.0.join("b.txt"), "b 書きかけ\n").unwrap();
        std::fs::write(r.0.join("mine.txt"), "m\n").unwrap();
        let before = r.git(&["status", "--short"]);
        let file = patch.to_string_lossy().into_owned();
        assert!(r.act(Action::ApplyPatch { file: file.clone(), commit: false, reverse: false }).is_err());
        assert_eq!(r.refs().state, "patch");
        r.act(Action::Abort { state: s("patch") }).unwrap();
        assert_eq!((r.git(&["status", "--short"]), r.read("a.txt").as_str(), r.read("b.txt").as_str(), r.refs().state), (before, "手元\n", "b 書きかけ\n", ""));

        // One that can't be merged at all, as a commit: nothing is left under way.
        let other = Repo::new("back-other");
        other.commit("a.txt", "x\ny\n", "o");
        let c = other.commit("a.txt", "x\nz\n", "o2");
        std::fs::write(&patch, run(&other.0, &["format-patch", "-1", "--stdout", &c]).unwrap()).unwrap();
        r.git(&["stash", "-q", "-u"]);
        let e = r.act(Action::ApplyPatch { file, commit: true, reverse: false }).unwrap_err();
        assert!(e.contains("適用前の状態"), "{e}");
        assert_eq!((r.refs().state, r.git(&["status", "--short"]).as_str()), ("", ""));
        std::fs::remove_file(patch).ok();
    }

    #[test]
    fn leaves_alone() {
        assert_eq!(pattern("a/b [1].log", "file").unwrap(), "/a/b \\[1].log");
        assert_eq!(pattern("a/b.log", "ext").unwrap(), "*.log");
        assert_eq!(pattern("a/c/b.log", "folder").unwrap(), "/a/c/");
        assert!(pattern("b", "ext").is_none() && pattern("b", "folder").is_none());
        let r = Repo::new("ignore");
        r.commit(".gitignore", "x\r\ny", "最初");
        std::fs::write(r.0.join("b [1].log"), "").unwrap();
        r.act(Action::Ignore { files: vec![s("b [1].log"), s("b [1].log")], what: s("file") }).unwrap();
        assert_eq!(r.read(".gitignore"), "x\r\ny\r\n/b \\[1].log\r\n");
        assert_eq!(r.git(&["status", "--short"]), "M .gitignore");
        // Followed so far: no longer, but the file stays.
        r.commit("c.txt", "c", "c");
        r.act(Action::Untrack { files: vec![s("c.txt")] }).unwrap();
        assert_eq!((r.git(&["status", "--short", "--", "c.txt"]).as_str(), r.read("c.txt").as_str()), ("D  c.txt\n?? c.txt", "c"));
    }

    #[test]
    fn servers() {
        let far = Repo::new("far");
        far.git(&["config", "receive.denyCurrentBranch", "ignore"]);
        far.commit("a.txt", "1\n", "最初");
        let r = Repo::new("near");
        r.act(Action::RemoteAdd { name: s("本家"), url: far.root() }).unwrap();
        r.act(Action::Fetch).unwrap();
        assert_eq!((r.refs().servers[0].name.as_str(), r.refs().remotes[0].name.as_str()), ("本家", "本家/main"));
        r.git(&["reset", "-q", "--hard", "本家/main"]);
        r.act(Action::Upstream { branch: s("main"), to: s("本家/main") }).unwrap();
        // Both went on: put on top, or merged.
        far.commit("b.txt", "b\n", "向こう");
        let mine = r.commit("c.txt", "c\n", "こちら");
        assert!(wait(crate::git::git_sync(r.root(), false, true)).is_err());
        r.act(Action::Pull { how: s("rebase") }).unwrap();
        assert_eq!(r.git(&["log", "--format=%s"]), "こちら\n向こう\n最初");
        r.act(Action::Reset { id: mine, mode: s("hard") }).unwrap();
        r.act(Action::Pull { how: s("merge") }).unwrap();
        assert_eq!(r.git(&["rev-list", "--count", "--merges", "HEAD"]), "1");
        // Over what is there, but only what has been seen.
        r.git(&["reset", "-q", "--hard", "本家/main~1"]);
        let seen = r.refs().remotes[0].id.clone();
        far.commit("d.txt", "d\n", "知らないうちに");
        assert!(r.act(Action::ForcePush { seen }).is_err());
        r.act(Action::Fetch).unwrap();
        r.act(Action::ForcePush { seen: r.refs().remotes[0].id.clone() }).unwrap();
        assert_eq!(far.git(&["rev-parse", "main"]), r.git(&["rev-parse", "HEAD"]));
        // A branch there, made and removed.
        r.git(&["branch", "f/x"]);
        r.act(Action::PushBranch { name: s("f/x"), to: s("本家") }).unwrap();
        assert!(r.refs().branches.iter().any(|b| b.name == "f/x" && b.upstream == "本家/f/x"));
        r.act(Action::DeleteRemote { name: s("本家/f/x") }).unwrap();
        assert!(!far.git(&["branch"]).contains("f/x"));
        r.act(Action::RemoteUrl { name: s("本家"), url: s("https://example.com/x.git") }).unwrap();
        r.act(Action::RemoteRename { from: s("本家"), to: s("origin") }).unwrap();
        assert_eq!((r.refs().servers[0].name.as_str(), r.refs().servers[0].url.as_str()), ("origin", "https://example.com/x.git"));
        r.act(Action::RemoteRemove { name: s("origin") }).unwrap();
        assert!(r.refs().servers.is_empty());
    }

    #[test]
    fn as_a_folder() {
        let r = Repo::new("folder");
        let one = r.commit("表 1.txt", "1\n", "最初");
        r.commit("表 1.txt", "2\n", "次");
        let at = wait(git_folder(r.root(), one.clone(), s(""))).unwrap();
        assert_eq!(std::fs::read_to_string(Path::new(&at).join("表 1.txt")).unwrap(), "1\n");
        assert_eq!((r.git(&["status", "--short"]).as_str(), r.read("表 1.txt").as_str()), ("", "2\n"));
        assert_eq!(wait(git_folder(r.root(), one, s(""))).unwrap(), at);
        std::fs::remove_dir_all(Path::new(&at).parent().unwrap()).ok();
        assert_eq!(counted("Receiving objects:  45% (450/1000), 1.2 MiB | 1 MiB/s"), Some((450, 1000)));
    }
}
