//! Git beyond the changes at hand: history, branches, tags, stashes, and what is done with them.

use crate::git::{Change, ChangeRef, blocking, on_files, run, run_with, text_at, text_of_file};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/* ---------- history ---------- */

#[derive(Serialize, Debug, PartialEq)]
pub struct RefName {
    /// "branch", "remote", "tag" or "head" (when no branch is checked out)
    kind: &'static str,
    name: String,
    current: bool,
}

#[derive(Serialize, Debug)]
pub struct Commit {
    id: String,
    parents: Vec<String>,
    author: String,
    email: String,
    /// Milliseconds.
    at: i64,
    refs: Vec<RefName>,
    subject: String,
    /// History of one file: what it was called then, and what happened to it.
    file: Option<Change>,
}

#[derive(Deserialize)]
pub struct LogOpts {
    /// Only what leads to this branch, tag or commit (empty: everything).
    rev: String,
    /// The history of this file, from the top of the repository.
    file: String,
    query: String,
    /// What `query` is looked for in: "message", "author", "file" or "text" (added or removed lines).
    by: String,
    skip: usize,
    limit: usize,
}

const FORMAT: &str = "--format=%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1f";

fn ref_names(text: &str) -> Vec<RefName> {
    let mut out = Vec::new();
    for r in text.split(", ").filter(|r| !r.is_empty()) {
        let (current, r) = r.strip_prefix("HEAD -> ").map_or((false, r), |r| (true, r));
        let r = r.strip_prefix("tag: ").unwrap_or(r);
        let (kind, name) = if let Some(n) = r.strip_prefix("refs/heads/") {
            ("branch", n)
        } else if let Some(n) = r.strip_prefix("refs/tags/") {
            ("tag", n)
        } else if let Some(n) = r.strip_prefix("refs/remotes/").filter(|n| !n.ends_with("/HEAD")) {
            ("remote", n)
        } else if r == "HEAD" {
            ("head", "HEAD")
        } else {
            continue;
        };
        out.push(RefName { kind, name: name.into(), current });
    }
    out
}

/// "M\0path\0R100\0old\0new\0…"
pub fn name_status(text: &str) -> Vec<Change> {
    let mut out = Vec::new();
    let mut t = text.split('\0').map(|s| s.trim_start_matches('\n')).filter(|s| !s.is_empty());
    while let (Some(mark), Some(path)) = (t.next(), t.next()) {
        let mark = &mark[..1];
        let (path, old) = if mark == "R" || mark == "C" { (t.next().unwrap_or(path), Some(path.to_string())) } else { (path, None) };
        out.push(Change { path: path.into(), old, index: mark.into(), work: String::new() });
    }
    out
}

fn commits(text: &str) -> Vec<Commit> {
    text.split('\x1e')
        .filter_map(|rec| {
            let mut f = rec.splitn(8, '\x1f');
            let id = f.next().filter(|i| !i.trim().is_empty())?.to_string();
            Some(Commit {
                id,
                parents: f.next()?.split_whitespace().map(str::to_string).collect(),
                author: f.next()?.into(),
                email: f.next()?.into(),
                at: f.next()?.parse::<i64>().unwrap_or(0) * 1000,
                refs: ref_names(f.next()?),
                subject: f.next()?.into(),
                file: name_status(f.next().unwrap_or_default()).into_iter().next(),
            })
        })
        .collect()
}

/// A name or id given to git, never taken for an option.
pub fn rev(s: &str) -> Result<&str, String> {
    if s.is_empty() || s.starts_with('-') || s.chars().any(|c| c.is_control() || c.is_whitespace()) { Err(format!("使えない名前です: {s}")) } else { Ok(s) }
}

#[tauri::command]
pub async fn git_log(root: String, opts: LogOpts) -> Result<Vec<Commit>, String> {
    blocking(move || {
        let dir = Path::new(&root);
        if run(dir, &["rev-parse", "--verify", "-q", "HEAD"]).is_err() {
            return Ok(Vec::new()); // no commit yet
        }
        let mut args: Vec<String> = ["-c", "core.quotepath=off", "log", "-z", "--decorate=full", FORMAT].map(String::from).into();
        args.push(format!("--skip={}", opts.skip));
        args.push(format!("--max-count={}", opts.limit));
        let q = opts.query.trim();
        if !q.is_empty() {
            match opts.by.as_str() {
                "author" => args.extend(["-i".into(), "--fixed-strings".into(), format!("--author={q}")]),
                "text" => args.push(format!("-S{q}")),
                "file" => {}
                _ => args.extend(["-i".into(), "--fixed-strings".into(), format!("--grep={q}")]),
            }
        }
        if opts.file.is_empty() || opts.file.ends_with('/') {
            args.push("--topo-order".into());
        } else {
            args.extend(["--follow".into(), "--name-status".into()]);
        }
        if !opts.rev.is_empty() {
            args.push(rev(&opts.rev)?.into());
        } else if opts.file.is_empty() {
            args.extend(["--branches", "--remotes", "--tags", "HEAD"].map(String::from));
        }
        args.push("--".into());
        if !opts.file.is_empty() {
            args.insert(0, "--literal-pathspecs".into());
            args.push(opts.file.clone());
        } else if opts.by == "file" && !q.is_empty() {
            let q: String = q.chars().flat_map(|c| if "*?[]\\".contains(c) { vec!['\\', c] } else { vec![c] }).collect();
            args.push(format!(":(icase)*{q}*"));
        }
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        Ok(commits(&String::from_utf8_lossy(&run(dir, &args)?)))
    })
    .await
}

#[derive(Serialize)]
pub struct CommitInfo {
    message: String,
    files: Vec<Change>,
}

/// The whole message and the files of a commit (against its first parent). `stash`: the new
/// files a stash keeps apart are listed too, as "?".
#[tauri::command]
pub async fn git_commit_info(root: String, id: String, stash: bool) -> Result<CommitInfo, String> {
    blocking(move || {
        let dir = Path::new(&root);
        let id = rev(&id)?;
        let message = String::from_utf8_lossy(&run(dir, &["log", "-1", "--format=%B", id])?).trim().to_string();
        let parent = format!("{id}^1");
        let base = ["-c", "core.quotepath=off", "diff-tree", "-r", "-z", "-M", "--name-status", "--no-commit-id"];
        let ends: &[&str] = if run(dir, &["rev-parse", "--verify", "-q", &parent]).is_ok() { &[&parent, id] } else { &["--root", id] };
        let mut files = name_status(&String::from_utf8_lossy(&run(dir, &[&base[..], ends].concat())?));
        if stash && let Ok(new) = run(dir, &["ls-tree", "-r", "-z", "--name-only", &format!("{id}^3")]) {
            files.extend(String::from_utf8_lossy(&new).split('\0').filter(|p| !p.is_empty()).map(|p| Change { path: p.into(), old: None, index: "?".into(), work: String::new() }));
        }
        Ok(CommitInfo { message, files })
    })
    .await
}

/// A file before and after a commit; `now`: as it was in the commit, and as it is in the folder.
#[tauri::command]
pub async fn git_commit_sides(root: String, id: String, file: ChangeRef, now: bool) -> Result<(Option<String>, Option<String>), String> {
    blocking(move || {
        let dir = Path::new(&root);
        let id = rev(&id)?;
        let new = file.index == "?";
        let then = text_at(dir, &format!("{id}{}:{}", if new { "^3" } else { "" }, file.path), &file.path);
        if now {
            return Ok((then, text_of_file(&dir.join(&file.path))));
        }
        let before = if new { Some(String::new()) } else { text_at(dir, &format!("{id}^1:{}", file.old.as_deref().unwrap_or(&file.path)), &file.path) };
        Ok((before, then))
    })
    .await
}

/// Writes a new file; a number is added when the name is taken, unless `exact`.
fn write_new(mut to: PathBuf, bytes: &[u8], exact: bool) -> Result<String, String> {
    let (stem, ext) = (to.file_stem().unwrap_or_default().to_string_lossy().into_owned(), to.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default());
    let mut n = 2;
    loop {
        match std::fs::File::create_new(&to) {
            Ok(mut f) => {
                std::io::Write::write_all(&mut f, bytes).map_err(|e| e.to_string())?;
                return Ok(to.to_string_lossy().into_owned());
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && !exact => {
                to.set_file_name(format!("{stem} {n}{ext}"));
                n += 1;
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// Writes a file as it was in a commit. `dest`: the new file (a number is added when it is
/// there already, unless `exact`); empty: a copy to look at, in the temporary folder.
#[tauri::command]
pub async fn git_export(root: String, id: String, path: String, dest: String, exact: bool) -> Result<String, String> {
    blocking(move || {
        let bytes = run(Path::new(&root), &["cat-file", "--filters", &format!("{}:{path}", rev(&id)?)])?;
        let mut to = PathBuf::from(&dest);
        if dest.is_empty() {
            let dir = std::env::temp_dir().join("folio-git").join(id.replace(['^', '~', '/', ':'], "_"));
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            to = dir.join(path.rsplit('/').next().unwrap_or(&path));
            std::fs::write(&to, bytes).map_err(|e| e.to_string())?;
            return Ok(to.to_string_lossy().into_owned());
        }
        write_new(to, &bytes, exact)
    })
    .await
}

/* ---------- branches, tags, stashes ---------- */

#[derive(Serialize)]
pub struct Branch {
    pub name: String,
    pub id: String,
    current: bool,
    pub upstream: String,
    /// "ahead 2, behind 1", "gone" or "".
    track: String,
    at: i64,
}

#[derive(Serialize)]
pub struct Named {
    pub name: String,
    pub id: String,
    /// The tag itself, when it has a message of its own.
    object: String,
    at: i64,
}

/// Where branches are fetched from and sent to.
#[derive(Serialize)]
pub struct Server {
    pub name: String,
    pub url: String,
}

#[derive(Serialize)]
pub struct Stash {
    index: usize,
    pub id: String,
    at: i64,
    message: String,
}

#[derive(Serialize)]
pub struct Refs {
    pub branches: Vec<Branch>,
    pub remotes: Vec<Named>,
    tags: Vec<Named>,
    pub stashes: Vec<Stash>,
    pub servers: Vec<Server>,
    /// What is under way: "merge", "cherry-pick", "revert", "rebase", "am" (a patch), "unstash" or
    /// "patch" (only clashes left in the files), or "".
    pub state: &'static str,
}

#[tauri::command]
pub async fn git_refs(root: String) -> Result<Refs, String> {
    blocking(move || {
        let dir = Path::new(&root);
        let mut refs = Refs { branches: vec![], remotes: vec![], tags: vec![], stashes: vec![], servers: vec![], state: "" };
        let out = run(dir, &["for-each-ref", "--sort=-creatordate", "--format=%(refname)%1f%(objectname)%1f%(*objectname)%1f%(HEAD)%1f%(upstream:short)%1f%(upstream:track,nobracket)%1f%(creatordate:unix)", "refs/heads", "refs/remotes", "refs/tags"])?;
        for line in String::from_utf8_lossy(&out).lines() {
            let f: Vec<&str> = line.split('\x1f').collect();
            let [name, id, tagged, head, upstream, track, at] = f[..] else { continue };
            let at = at.parse::<i64>().unwrap_or(0) * 1000;
            let object = id.to_string();
            let id = if tagged.is_empty() { id } else { tagged }.to_string();
            if let Some(n) = name.strip_prefix("refs/heads/") {
                refs.branches.push(Branch { name: n.into(), id, current: head == "*", upstream: upstream.into(), track: track.into(), at });
            } else if let Some(n) = name.strip_prefix("refs/remotes/").filter(|n| !n.ends_with("/HEAD")) {
                refs.remotes.push(Named { name: n.into(), id, object, at });
            } else if let Some(n) = name.strip_prefix("refs/tags/") {
                refs.tags.push(Named { name: n.into(), id, object, at });
            }
        }
        let out = run(dir, &["stash", "list", "-z", "--format=%H%x1f%at%x1f%gs"])?;
        for (index, rec) in String::from_utf8_lossy(&out).split('\0').filter(|r| !r.is_empty()).enumerate() {
            let mut f = rec.splitn(3, '\x1f');
            let (id, at) = (f.next().unwrap_or_default().into(), f.next().and_then(|a| a.parse::<i64>().ok()).unwrap_or(0) * 1000);
            refs.stashes.push(Stash { index, id, at, message: f.next().unwrap_or_default().into() });
        }
        let git_dir = run(dir, &["rev-parse", "--absolute-git-dir"])?;
        let git_dir = PathBuf::from(String::from_utf8_lossy(&git_dir).trim_end_matches(['\r', '\n']));
        refs.state = [("rebase-merge", "rebase"), ("rebase-apply/applying", "am"), ("rebase-apply", "rebase"), ("CHERRY_PICK_HEAD", "cherry-pick"), ("REVERT_HEAD", "revert"), ("MERGE_HEAD", "merge")].iter().find(|(f, _)| git_dir.join(f).exists()).map_or("", |(_, s)| s);
        if refs.state.is_empty() {
            refs.state = crate::gitedit::clash(dir);
        }
        refs.servers = servers(dir);
        Ok(refs)
    })
    .await
}

fn servers(dir: &Path) -> Vec<Server> {
    let out = run(dir, &["remote"]).unwrap_or_default();
    let line = |b: Vec<u8>| String::from_utf8_lossy(&b).trim().to_string();
    String::from_utf8_lossy(&out).lines().map(|n| Server { name: n.into(), url: run(dir, &["remote", "get-url", "--", n]).map(line).unwrap_or_default() }).collect()
}

/// A branch whose branch on the server is gone.
#[derive(Serialize)]
pub struct Gone {
    pub name: String,
    id: String,
    subject: String,
    /// Commits not found in the main branch (0: merged, also when squashed or rebased).
    pub left: usize,
}

#[tauri::command]
pub async fn git_gone(root: String) -> Result<Vec<Gone>, String> {
    blocking(move || {
        let dir = Path::new(&root);
        let text = |args: &[&str]| run(dir, args).ok().map(|o| String::from_utf8_lossy(&o).trim().to_string());
        let out = run(dir, &["for-each-ref", "--format=%(refname:lstrip=2)%1f%(objectname)%1f%(upstream:track,nobracket)%1f%(worktreepath)%1f%(contents:subject)", "refs/heads"])?;
        let server = main_server(dir);
        let main = ["HEAD", "main", "master", "develop"].iter().map(|b| format!("refs/remotes/{server}/{b}")).find(|r| text(&["rev-parse", "--verify", "-q", r]).is_some()).unwrap_or("HEAD".into());
        let mut gone = Vec::new();
        for line in String::from_utf8_lossy(&out).lines() {
            let f: Vec<&str> = line.splitn(5, '\x1f').collect();
            // (One that is open somewhere can't go.)
            let [name, id, "gone", "", subject] = f[..] else { continue };
            gone.push(Gone { name: name.into(), id: id.into(), subject: subject.into(), left: not_in(dir, &main, id) });
        }
        Ok(gone)
    })
    .await
}

/// How many commits of `id` can't be found in `main`, by what they change where not by name.
fn not_in(dir: &Path, main: &str, id: &str) -> usize {
    let text = |args: &[&str]| run(dir, args).map(|o| String::from_utf8_lossy(&o).trim().to_string());
    let new = |of: &str| text(&["cherry", main, of]).map(|t| t.lines().filter(|l| l.starts_with('+')).count());
    let one_by_one = new(id).unwrap_or(1);
    if one_by_one == 0 {
        // (Merges aren't listed by cherry: what they settled counts only if the branch isn't in there.)
        return if run(dir, &["merge-base", "--is-ancestor", id, main]).is_ok() || text(&["rev-list", "--count", "--merges", &format!("{main}..{id}")]).is_ok_and(|n| n == "0") { 0 } else { 1 };
    }
    // Squashed: all of it as one commit, only to compare with.
    let squashed = || -> Result<usize, String> {
        let base = text(&["merge-base", main, id])?;
        let who = [("GIT_AUTHOR_NAME", "folio"), ("GIT_AUTHOR_EMAIL", "folio@localhost"), ("GIT_COMMITTER_NAME", "folio"), ("GIT_COMMITTER_EMAIL", "folio@localhost")];
        let all = run_with(dir, &["commit-tree", &format!("{id}^{{tree}}"), "-p", &base, "-m", "folio"], &who)?;
        new(String::from_utf8_lossy(&all).trim())
    };
    if squashed() == Ok(0) { 0 } else { one_by_one }
}

/// Where a new branch goes: "origin", or else the first there is.
pub fn main_server(dir: &Path) -> String {
    let out = run(dir, &["remote"]).unwrap_or_default();
    let out = String::from_utf8_lossy(&out);
    out.lines().find(|n| *n == "origin").or(out.lines().next()).unwrap_or("origin").to_string()
}

/// "origin/feature/x" → ("origin", "feature/x"). (A server's name may have a "/" too.)
fn on_server(dir: &Path, name: &str) -> Result<(String, String), String> {
    let l = servers(dir);
    let s = l.iter().filter(|s| name.strip_prefix(&s.name).is_some_and(|r| r.starts_with('/'))).max_by_key(|s| s.name.len()).ok_or_else(|| format!("Remote がわかりません: {name}"))?;
    Ok((s.name.clone(), rev(&name[s.name.len() + 1..])?.to_string()))
}

/* ---------- patches ---------- */

/// The tree without files, to compare with where there is no commit before.
const EMPTY: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/// Writes a patch to `dest`: of a commit (with its author and message), of a stash, or (no `id`)
/// of what isn't committed yet in `files`.
#[tauri::command]
pub async fn git_patch(root: String, id: String, stash: bool, files: Vec<String>, dest: String) -> Result<String, String> {
    blocking(move || {
        let dir = Path::new(&root);
        let diff = |from: &str, to: &str| run(dir, &["diff", "--binary", "--no-color", "--no-ext-diff", from, to]);
        let bytes = if stash {
            let id = rev(&id)?;
            let mut all = diff(&format!("{id}^1"), id)?;
            let new = format!("{id}^3");
            if run(dir, &["rev-parse", "--verify", "-q", &new]).is_ok() {
                all.extend(diff(EMPTY, &new)?);
            }
            all
        } else if !id.is_empty() {
            run(dir, &["format-patch", "-1", "--stdout", "--binary", rev(&id)?])?
        } else {
            // Through an index of its own: new files are in it too, and what is staged stays as it is.
            let git_dir = run(dir, &["rev-parse", "--absolute-git-dir"])?;
            let index = PathBuf::from(String::from_utf8_lossy(&git_dir).trim_end_matches(['\r', '\n'])).join("index");
            let tmp = std::env::temp_dir().join(format!("folio-index-{}", std::process::id()));
            std::fs::remove_file(&tmp).ok();
            if index.exists() {
                std::fs::copy(&index, &tmp).map_err(|e| e.to_string())?;
            }
            let at = tmp.to_string_lossy().into_owned();
            let env = [("GIT_INDEX_FILE", at.as_str())];
            let base = if run(dir, &["rev-parse", "--verify", "-q", "HEAD"]).is_ok() { "HEAD" } else { EMPTY };
            let names: Vec<String> = files.iter().map(|f| format!(":(top,literal){f}")).collect();
            let made = names
                .chunks(100)
                .try_for_each(|part| run_with(dir, &[&["add", "-A", "--"][..], &part.iter().map(String::as_str).collect::<Vec<_>>()].concat(), &env).map(|_| ()))
                .and_then(|_| {
                    let mut all = Vec::new();
                    for part in names.chunks(100) {
                        all.extend(run_with(dir, &[&["diff", "--cached", "--binary", "--no-color", "--no-ext-diff", base, "--"][..], &part.iter().map(String::as_str).collect::<Vec<_>>()].concat(), &env)?);
                    }
                    Ok(all)
                });
            std::fs::remove_file(&tmp).ok();
            made?
        };
        if bytes.is_empty() {
            return Err("パッチにする違いがありません".into());
        }
        let to = PathBuf::from(&dest);
        if !to.is_absolute() {
            return Err("保存する場所をフルパスで指定してください".into());
        }
        // (Whether to write over one has been asked by the system's own dialog.)
        std::fs::write(&to, &bytes).map_err(|e| e.to_string())?;
        Ok(dest)
    })
    .await
}

/// "Subject: [PATCH] =?UTF-8?q?=E4=BE=A1?=\n =?UTF-8?q?…?=" as it reads.
fn subject_of(text: &str) -> String {
    let Some((_, rest)) = text.split_once("\nSubject: ") else { return String::new() };
    let mut raw = String::new();
    for (i, l) in rest.lines().enumerate() {
        if i > 0 && !l.starts_with(' ') {
            break;
        }
        // (Between two encoded words the line break is no space.)
        raw.push_str(if i > 0 && l.starts_with(" =?") && raw.ends_with("?=") { l.trim_start() } else { l });
    }
    let raw = raw.strip_prefix("[PATCH]").unwrap_or(&raw).trim();
    let mut out = Vec::new();
    let mut parts = raw.split("=?UTF-8?q?");
    out.extend(parts.next().unwrap_or_default().bytes());
    for p in parts {
        let (word, after) = p.split_once("?=").unwrap_or((p, ""));
        let b = word.as_bytes();
        let mut i = 0;
        while i < b.len() {
            let hex = if b[i] == b'=' { word.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok()) } else { None };
            out.push(hex.unwrap_or(if b[i] == b'_' { b' ' } else { b[i] }));
            i += if hex.is_some() { 3 } else { 1 };
        }
        out.extend(after.bytes());
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchInfo {
    /// Made from a commit: it carries the author and the message.
    commit: bool,
    subject: String,
    /// "+3 −1 docs/a.txt"
    files: Vec<String>,
    /// It fits as it is.
    clean: bool,
}

#[tauri::command]
pub async fn git_patch_info(root: String, file: String) -> Result<PatchInfo, String> {
    blocking(move || {
        let dir = Path::new(&root);
        let text = String::from_utf8_lossy(&std::fs::read(&file).map_err(|e| format!("{file}: {e}"))?).into_owned();
        let commit = text.starts_with("From ") && text.contains("\nSubject: ");
        let subject = if commit {
            subject_of(&text)
        } else {
            String::new()
        };
        let stat = run(dir, &["-c", "core.quotepath=off", "apply", "--numstat", &file]).map_err(|_| "パッチとして読めないファイルです")?;
        let files = String::from_utf8_lossy(&stat)
            .lines()
            .filter_map(|l| {
                let mut f = l.splitn(3, '\t');
                let (a, d, name) = (f.next()?, f.next()?, f.next()?);
                Some(if a == "-" { format!("{name}（文字以外）") } else { format!("+{a} −{d}  {name}") })
            })
            .collect();
        Ok(PatchInfo { commit, subject, files, clean: run(dir, &["apply", "--check", &file]).is_ok() })
    })
    .await
}

/* ---------- doing things ---------- */

#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "camelCase")]
pub enum Action {
    Switch { name: String },
    /// Makes a local branch for one on a server, and switches to it.
    Track { name: String },
    /// Without a branch.
    Detach { id: String },
    Create { name: String, at: String, switch: bool },
    Rename { from: String, to: String },
    Delete { name: String, force: bool },
    /// Branches (name, commit) whose going was agreed to: left alone if they have moved since.
    Tidy { branches: Vec<(String, String)> },
    Merge { name: String },
    Tag { name: String, at: String },
    DeleteTag { name: String },
    PushTag { name: String },
    Fetch,
    /// Oldest first. `keep`: "commit", "staged" (no commit) or "files" (not even staged).
    CherryPick { ids: Vec<String>, merge: bool, keep: String },
    Revert { id: String, merge: bool },
    /// `mode`: "soft" (changes stay staged), "mixed" (changes stay) or "hard".
    Reset { id: String, mode: String },
    /// `files`: only these, from the top of the repository (empty: everything).
    StashPush { message: String, files: Vec<String>, untracked: bool },
    StashApply { index: usize, id: String, drop: bool },
    StashDrop { index: usize, id: String },
    /// Puts back a stash that was dropped.
    StashStore { id: String, message: String },
    /// A file in conflict: takes one side whole.
    Take { file: String, ours: bool },
    /// Puts the marks of a clash back, as they were at first.
    Remerge { file: String },
    /// `commit`: with its author and message; otherwise only the changes. `reverse` takes them out.
    ApplyPatch { file: String, commit: bool, reverse: bool },
    /// With the changes that aren't committed: put away, and brought back there.
    SwitchWith { name: String, track: bool, message: String },
    /// Puts the current branch's own commits on top of `onto`.
    Rebase { onto: String },
    /// `how`: "rebase" or "merge", when both sides have gone on.
    Pull { how: String },
    /// Replaces the branch on the server, if it is still at `seen`.
    ForcePush { seen: String },
    PushBranch { name: String, to: String },
    PushTags,
    /// "origin/name": removes it there.
    DeleteRemote { name: String },
    DeleteRemoteTag { name: String },
    Upstream { branch: String, to: String },
    RemoteAdd { name: String, url: String },
    RemoteUrl { name: String, url: String },
    RemoteRename { from: String, to: String },
    RemoteRemove { name: String },
    /// Into .gitignore; `what`: "file", "ext" or "folder".
    Ignore { files: Vec<String>, what: String },
    /// Out of git, but not out of the folder.
    Untrack { files: Vec<String> },
    Continue { state: String },
    /// Goes on without the commit (or patch) it stopped at.
    Skip { state: String },
    Abort { state: String },
}

fn new_name<'a>(dir: &Path, name: &'a str) -> Result<&'a str, String> {
    let name = rev(name)?;
    run(dir, &["check-ref-format", &format!("refs/heads/{name}")]).map_err(|_| format!("この名前は使えません: {name}"))?;
    Ok(name)
}

fn under_way(state: &str) -> Result<&str, String> {
    if ["merge", "cherry-pick", "revert", "rebase", "am"].contains(&state) { Ok(state) } else { Err("続ける操作がありません".into()) }
}

/// The stash's place, making sure it is still the same one there.
fn stash_at(dir: &Path, index: usize, id: &str) -> Result<String, String> {
    let name = format!("stash@{{{index}}}");
    let now = run(dir, &["rev-parse", "--verify", "-q", &name]).unwrap_or_default();
    if String::from_utf8_lossy(&now).trim() != id {
        return Err("スタッシュの一覧が変わっています。読み直してからやり直してください".into());
    }
    Ok(name)
}

fn act(dir: &Path, a: Action) -> Result<(), String> {
    use Action::*;
    let git = |args: &[&str]| run_with(dir, args, &[("GIT_EDITOR", "true")]).map(|_| ());
    match &a {
        Switch { name } => git(&["switch", "-q", rev(name)?]),
        Track { name } => git(&["switch", "-q", "--track", rev(name)?]),
        Detach { id } => git(&["switch", "-q", "--detach", rev(id)?]),
        Create { name, at, switch } => {
            let (name, at) = (new_name(dir, name)?, rev(at)?);
            if *switch { git(&["switch", "-q", "--no-track", "-c", name, at]) } else { git(&["branch", "--no-track", name, at]) }
        }
        Rename { from, to } => git(&["branch", "-m", rev(from)?, new_name(dir, to)?]),
        Delete { name, force } => git(&["branch", "-q", if *force { "-D" } else { "-d" }, rev(name)?]),
        Tidy { branches } => {
            for (name, id) in branches {
                if run(dir, &["rev-parse", "--verify", "-q", &format!("refs/heads/{}", rev(name)?)]).is_ok_and(|o| String::from_utf8_lossy(&o).trim() == id) {
                    git(&["branch", "-q", "-D", name])?;
                }
            }
            Ok(())
        }
        Merge { name } => git(&["merge", "-q", "--no-edit", rev(name)?]),
        Tag { name, at } => git(&["tag", new_name(dir, name)?, rev(at)?]),
        DeleteTag { name } => git(&["tag", "-d", rev(name)?]),
        PushTag { name } => git(&["push", "-q", &main_server(dir), &format!("refs/tags/{}", rev(name)?)]),
        Fetch => git(&["fetch", "-q", "--all", "--prune"]),
        CherryPick { ids, merge, keep } => {
            let ids = ids.iter().map(|i| rev(i)).collect::<Result<Vec<_>, _>>()?;
            let commit = keep == "commit";
            git(&[&["cherry-pick"][..], if commit { &[] } else { &["--no-commit"] }, if *merge { &["-m", "1"] } else { &[] }, &ids].concat())?;
            if keep == "files" {
                let mut files = Vec::new();
                for id in ids {
                    let names = run(dir, &["diff-tree", "-r", "-z", "--name-only", "--no-commit-id", &format!("{id}^1"), id])?;
                    files.extend(String::from_utf8_lossy(&names).split('\0').filter(|n| !n.is_empty()).map(str::to_string));
                }
                on_files(&dir.to_string_lossy(), &["reset", "-q", "HEAD"], &files)?;
            }
            Ok(())
        }
        Revert { id, merge } => git(&[&["revert", "--no-edit"][..], if *merge { &["-m", "1"] } else { &[] }, &[rev(id)?]].concat()),
        Reset { id, mode } => {
            let mode = match mode.as_str() {
                "soft" => "--soft",
                "hard" => "--hard",
                "keep" => "--keep",
                _ => "--mixed",
            };
            git(&["reset", "-q", mode, rev(id)?])
        }
        StashPush { message, files, untracked } => {
            let mut args = vec!["stash", "push", "-q", if *untracked { "-u" } else { "--no-include-untracked" }];
            if !message.trim().is_empty() {
                args.extend(["-m", message.trim()]);
            }
            if files.is_empty() {
                return git(&args);
            }
            // Through a file, as a command line has a limit. (Each is a name, not a pattern.)
            static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
            let list = std::env::temp_dir().join(format!("folio-stash-{}-{}", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
            std::fs::write(&list, files.iter().map(|f| format!(":(top,literal){f}\0")).collect::<String>()).map_err(|e| e.to_string())?;
            let from = format!("--pathspec-from-file={}", list.to_string_lossy());
            args.extend([from.as_str(), "--pathspec-file-nul"]);
            let done = git(&args);
            std::fs::remove_file(&list).ok();
            done
        }
        StashApply { index, id, drop } => crate::gitedit::unstash(dir, &stash_at(dir, *index, id)?, id, *drop, ""),
        StashDrop { index, id } => git(&["stash", "drop", "-q", &stash_at(dir, *index, id)?]),
        StashStore { id, message } => git(&["stash", "store", "-m", message, rev(id)?]),
        Take { file, ours } => {
            let root = dir.to_string_lossy();
            let one = std::slice::from_ref(file);
            // (The side may have deleted it.)
            let stage = if *ours { ":2:" } else { ":3:" };
            if run(dir, &["cat-file", "-e", &format!("{stage}{file}")]).is_err() {
                return on_files(&root, &["rm", "-q", "-f"], one);
            }
            on_files(&root, &["checkout", "-q", if *ours { "--ours" } else { "--theirs" }], one)?;
            on_files(&root, &["add"], one)
        }
        Remerge { file } => on_files(&dir.to_string_lossy(), &["checkout", "-q", "-m"], std::slice::from_ref(file)),
        ApplyPatch { file, commit: true, .. } => crate::gitedit::apply_mail(dir, file),
        ApplyPatch { file, reverse: true, .. } => git(&["apply", "-R", "--whitespace=nowarn", "--", file]),
        ApplyPatch { file, .. } => crate::gitedit::apply_patch(dir, file),
        Continue { state } => match git(&[under_way(state)?, "--continue"]) {
            // Settled so that nothing is left of it: on to the next.
            Err(e) if state != "merge" && state != "am" && (e.contains("is now empty") || e.contains("nothing to commit") || e.contains("No changes")) => git(&[state, "--skip"]),
            done => done,
        },
        Skip { state } => git(&[under_way(state)?, "--skip"]),
        Abort { state } if state == "unstash" || state == "patch" => crate::gitedit::back_out(dir),
        Abort { state } => git(&[under_way(state)?, "--abort"]),
        SwitchWith { name, track, message } => crate::gitedit::switch_with(dir, rev(name)?, *track, message),
        Rebase { onto } => git(&["rebase", "-q", "--autostash", rev(onto)?]),
        Pull { how } => git(if how == "rebase" { &["pull", "-q", "--rebase", "--autostash"] } else { &["pull", "-q", "--no-rebase", "--no-edit"] }),
        ForcePush { seen } => {
            let up = run(dir, &["rev-parse", "--abbrev-ref", "@{upstream}"])?;
            let (server, name) = on_server(dir, String::from_utf8_lossy(&up).trim())?;
            git(&["push", "-q", &format!("--force-with-lease=refs/heads/{name}:{}", rev(seen)?), &server, &format!("HEAD:refs/heads/{name}")])
        }
        PushBranch { name, to } => git(&["push", "-q", "-u", rev(to)?, &format!("refs/heads/{0}:refs/heads/{0}", rev(name)?)]),
        PushTags => git(&["push", "-q", &main_server(dir), "--tags"]),
        DeleteRemote { name } => {
            let (server, name) = on_server(dir, name)?;
            git(&["push", "-q", &server, "--delete", &format!("refs/heads/{name}")])
        }
        DeleteRemoteTag { name } => git(&["push", "-q", &main_server(dir), "--delete", &format!("refs/tags/{}", rev(name)?)]),
        Upstream { branch, to } if to.is_empty() => git(&["branch", "--unset-upstream", rev(branch)?]),
        Upstream { branch, to } => git(&["branch", "-q", &format!("--set-upstream-to={to}"), rev(branch)?]),
        RemoteAdd { name, url } => git(&["remote", "add", "--", rev(name)?, url.trim()]),
        RemoteUrl { name, url } => git(&["remote", "set-url", "--", rev(name)?, url.trim()]),
        RemoteRename { from, to } => git(&["remote", "rename", rev(from)?, rev(to)?]),
        RemoteRemove { name } => git(&["remote", "remove", rev(name)?]),
        Ignore { files, what } => crate::gitedit::ignore(dir, files, what),
        Untrack { files } => on_files(&dir.to_string_lossy(), &["rm", "-r", "-q", "--cached"], files),
    }
}

#[tauri::command]
pub async fn git_do(root: String, action: Action) -> Result<(), String> {
    blocking(move || act(Path::new(&root), action)).await
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub struct Repo(pub PathBuf);
    impl Repo {
        pub fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("folio-{name}-{}", std::process::id()));
            std::fs::remove_dir_all(&dir).ok();
            std::fs::create_dir_all(&dir).unwrap();
            let r = Repo(dir);
            r.git(&["init", "-q", "-b", "main"]);
            for (k, v) in [("user.name", "花子"), ("user.email", "t@example.com"), ("commit.gpgsign", "false"), ("core.autocrlf", "false")] {
                r.git(&["config", k, v]);
            }
            r
        }
        pub fn git(&self, a: &[&str]) -> String {
            String::from_utf8(run(&self.0, a).unwrap()).unwrap().trim().to_string()
        }
        pub fn commit(&self, file: &str, text: &str, msg: &str) -> String {
            std::fs::write(self.0.join(file), text).unwrap();
            self.git(&["add", "-A"]);
            self.git(&["commit", "-q", "-m", msg]);
            self.git(&["rev-parse", "HEAD"])
        }
        pub fn root(&self) -> String {
            self.0.to_string_lossy().into_owned()
        }
        pub fn act(&self, a: Action) -> Result<(), String> {
            super::act(&self.0, a)
        }
        pub fn read(&self, f: &str) -> String {
            std::fs::read_to_string(self.0.join(f)).unwrap_or_default()
        }
        fn log(&self, opts: serde_json::Value) -> Vec<Commit> {
            let mut o = serde_json::json!({"rev": "", "file": "", "query": "", "by": "message", "skip": 0, "limit": 100});
            o.as_object_mut().unwrap().extend(opts.as_object().unwrap().clone());
            wait(git_log(self.root(), serde_json::from_value(o).unwrap())).unwrap()
        }
        pub fn refs(&self) -> Refs {
            wait(git_refs(self.root())).unwrap()
        }
    }
    impl Drop for Repo {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).ok();
        }
    }
    pub fn wait<T>(f: impl Future<Output = T>) -> T {
        tauri::async_runtime::block_on(f)
    }
    pub fn s(x: &str) -> String {
        x.into()
    }

    #[test]
    fn branches_gone_from_the_server() {
        let far = Repo::new("gone-far");
        far.commit("a.txt", "1\n", "最初");
        let r = Repo::new("gone");
        r.git(&["remote", "add", "origin", &far.root()]);
        r.act(Action::Fetch).unwrap();
        r.git(&["reset", "-q", "--hard", "origin/main"]);
        let branch = |name: &str, files: &[&str]| {
            r.git(&["switch", "-q", "-c", name, "origin/main", "--no-track"]);
            for f in files {
                r.commit(f, "x\n", f);
            }
            r.git(&["push", "-q", "-u", "origin", name]);
        };
        branch("まとめて", &["b1", "b2"]);
        branch("そのまま", &["c1"]);
        branch("まだ", &["d1", "d2"]);
        branch("残っている", &["e1"]);
        branch("今いる", &["f1"]);
        // On the server: one squashed, one merged, and all but one deleted.
        far.git(&["merge", "-q", "--squash", "まとめて"]);
        far.git(&["commit", "-q", "-m", "まとめて (#1)"]);
        far.git(&["merge", "-q", "--no-ff", "--no-edit", "そのまま"]);
        for b in ["まとめて", "そのまま", "まだ", "今いる"] {
            far.git(&["branch", "-q", "-D", b]);
        }
        r.act(Action::Fetch).unwrap();
        let gone = wait(git_gone(r.root())).unwrap();
        let mut l: Vec<_> = gone.iter().map(|g| (g.name.as_str(), g.left)).collect();
        l.sort();
        let mut want = vec![("まとめて", 0), ("そのまま", 0), ("まだ", 2)];
        want.sort();
        assert_eq!(l, want);
        // One that has moved since stays.
        let id = |n: &str| gone.iter().find(|g| g.name == n).unwrap().id.clone();
        r.act(Action::Tidy { branches: vec![(s("まとめて"), id("まとめて")), (s("まだ"), id("そのまま"))] }).unwrap();
        let left: Vec<_> = r.refs().branches.into_iter().map(|b| b.name).collect();
        assert!(!left.contains(&s("まとめて")) && left.contains(&s("まだ")));
    }

    #[test]
    fn reads_history() {
        let r = Repo::new("log");
        assert!(r.log(serde_json::json!({})).is_empty());
        let one = r.commit("旧.txt", "1\n2\n3\n", "最初");
        r.git(&["mv", "旧.txt", "新 [1].txt"]);
        let two = r.commit("b.txt", "b\n", "名前を変える");
        r.git(&["tag", "-a", "v1", "-m", "x"]);
        let l = r.log(serde_json::json!({}));
        assert_eq!(l.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), ["名前を変える", "最初"]);
        assert_eq!((l[0].author.as_str(), &l[0].parents), ("花子", &vec![one.clone()]));
        assert_eq!(l[0].refs.iter().map(|r| (r.kind, r.name.as_str(), r.current)).collect::<Vec<_>>(), [("branch", "main", true), ("tag", "v1", false)]);
        // A file is followed through its new name.
        let l = r.log(serde_json::json!({"file": "新 [1].txt"}));
        assert_eq!(l.iter().map(|c| c.file.as_ref().unwrap().path.as_str()).collect::<Vec<_>>(), ["新 [1].txt", "旧.txt"]);
        for (by, q, n) in [("message", "名前", 1), ("author", "花", 2), ("file", "b.T", 1), ("file", "[1]", 1), ("text", "b", 1), ("message", "-x", 0)] {
            assert_eq!(r.log(serde_json::json!({"by": by, "query": q})).len(), n, "{by} {q}");
        }
        let info = wait(git_commit_info(r.root(), two.clone(), false)).unwrap();
        assert_eq!(info.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["b.txt", "新 [1].txt"]);
        assert_eq!(wait(git_commit_info(r.root(), one.clone(), false)).unwrap().files.len(), 1);
        let f = |p: &str| ChangeRef { path: s(p), old: None, index: s("M"), work: s("") };
        assert_eq!(wait(git_commit_sides(r.root(), two, f("b.txt"), false)).unwrap(), (Some(s("")), Some(s("b\n"))));
        let dest = r.0.join("取り出し.txt").to_string_lossy().into_owned();
        let out = |exact| wait(git_export(r.root(), one.clone(), s("旧.txt"), dest.clone(), exact));
        assert!(out(false).unwrap().ends_with("取り出し.txt"));
        assert!(out(false).unwrap().ends_with("取り出し 2.txt"));
        assert!(out(true).is_err());
        assert_eq!(r.read("取り出し 2.txt"), "1\n2\n3\n");
        let bad = LogOpts { rev: s("--output=x"), file: s(""), query: s(""), by: s(""), skip: 0, limit: 1 };
        assert!(wait(git_log(r.root(), bad)).is_err());
    }

    #[test]
    fn branches_and_conflicts() {
        let r = Repo::new("branch");
        r.commit("a.txt", "1\n", "最初");
        r.act(Action::Create { name: s("作業"), at: s("main"), switch: true }).unwrap();
        let other = r.commit("a.txt", "作業\n", "作業側");
        let extra = r.commit("b.txt", "b\n", "追加");
        r.act(Action::Switch { name: s("main") }).unwrap();
        assert!(r.act(Action::Create { name: s("a..b"), at: s("main"), switch: false }).is_err());
        assert!(r.act(Action::Delete { name: s("作業"), force: false }).is_err());
        // One commit from another branch.
        r.act(Action::CherryPick { ids: vec![extra.clone()], merge: false, keep: s("commit") }).unwrap();
        assert_eq!(r.read("b.txt"), "b\n");
        r.act(Action::Revert { id: s("HEAD"), merge: false }).unwrap();
        assert_eq!(r.read("b.txt"), "");
        // Without a commit: staged, or only in the files.
        for (keep, want) in [("staged", "A  b.txt"), ("files", "?? b.txt")] {
            r.act(Action::CherryPick { ids: vec![extra.clone()], merge: false, keep: s(keep) }).unwrap();
            assert_eq!((r.git(&["status", "--short"]).as_str(), r.refs().state), (want, ""));
            r.git(&["reset", "-q", "--hard"]);
            std::fs::remove_file(r.0.join("b.txt")).ok();
        }
        // A clash: given up, settled as it was (nothing left of it), then settled for real.
        r.commit("a.txt", "main\n", "main 側");
        assert!(r.act(Action::CherryPick { ids: vec![other.clone()], merge: false, keep: s("commit") }).is_err());
        assert_eq!(r.refs().state, "cherry-pick");
        r.act(Action::Abort { state: s("cherry-pick") }).unwrap();
        assert_eq!((r.read("a.txt").as_str(), r.refs().state), ("main\n", ""));
        assert!(r.act(Action::CherryPick { ids: vec![other.clone(), extra], merge: false, keep: s("commit") }).is_err());
        r.act(Action::Take { file: s("a.txt"), ours: true }).unwrap();
        r.act(Action::Continue { state: s("cherry-pick") }).unwrap();
        assert_eq!((r.read("a.txt").as_str(), r.read("b.txt").as_str(), r.refs().state), ("main\n", "b\n", ""));
        assert!(r.act(Action::Merge { name: s("作業") }).is_err());
        r.act(Action::Take { file: s("a.txt"), ours: false }).unwrap();
        r.act(Action::Continue { state: s("merge") }).unwrap();
        assert_eq!((r.read("a.txt").as_str(), r.refs().state), ("作業\n", ""));
        assert_eq!(r.log(serde_json::json!({}))[0].parents.len(), 2);
        r.act(Action::Delete { name: s("作業"), force: false }).unwrap();
        let refs = r.refs();
        assert_eq!(refs.branches.iter().map(|b| (b.name.as_str(), b.current)).collect::<Vec<_>>(), [("main", true)]);
    }

    #[test]
    fn stashes_some_files() {
        let r = Repo::new("stash-some");
        r.commit("a.txt", "1\n", "最初");
        r.commit("[1] 表.txt", "1\n", "次");
        r.commit("1.txt", "1\n", "次");
        for f in ["a.txt", "[1] 表.txt", "1.txt", "新 1.txt", "新 2.txt"] {
            std::fs::write(r.0.join(f), "2\n").unwrap();
        }
        r.git(&["add", "a.txt", "[1] 表.txt"]);
        r.act(Action::StashPush { message: s(""), files: vec![s("[1] 表.txt"), s("新 1.txt")], untracked: true }).unwrap();
        assert_eq!(r.git(&["-c", "core.quotepath=off", "status", "--short"]), "M 1.txt\nM  a.txt\n?? \"新 2.txt\"");
        let st = &r.refs().stashes[0];
        let files = wait(git_commit_info(r.root(), st.id.clone(), true)).unwrap().files;
        // (What is staged elsewhere is noted in a stash too, but not taken away.)
        assert!(files.iter().any(|f| f.path == "[1] 表.txt") && files.iter().any(|f| f.path == "新 1.txt") && !files.iter().any(|f| f.path == "1.txt" || f.path == "新 2.txt"), "{files:?}");
        r.act(Action::StashApply { index: 0, id: st.id.clone(), drop: true }).unwrap();
        assert_eq!((r.read("[1] 表.txt").as_str(), r.read("新 1.txt").as_str(), r.read("1.txt").as_str()), ("2\n", "2\n", "2\n"));
    }

    #[test]
    fn patches() {
        let r = Repo::new("patch");
        r.commit("a.txt", "1\n2\n3\n", "最初");
        std::fs::write(r.0.join("a.txt"), "1\n二\n3\n").unwrap();
        std::fs::write(r.0.join("新 [1].txt"), "n\n").unwrap();
        std::fs::write(r.0.join("別.txt"), "x\n").unwrap();
        let out = std::env::temp_dir().join(format!("folio-patch-out-{}", std::process::id()));
        std::fs::create_dir_all(&out).unwrap();
        let dest = |n: &str| out.join(n).to_string_lossy().into_owned();
        let make = |id: &str, stash, files: &[&str], n: &str| wait(git_patch(r.root(), s(id), stash, files.iter().map(|f| s(f)).collect(), dest(n)));
        let info = |f: &str| wait(git_patch_info(r.root(), s(f))).unwrap();
        // Of changes: the chosen files only, and nothing gets staged.
        let p = make("", false, &["a.txt", "新 [1].txt"], "変更.patch").unwrap();
        assert_eq!(r.git(&["diff", "--cached", "--name-only"]), "");
        assert_eq!((info(&p).files.len(), info(&p).commit), (2, false));
        r.act(Action::StashPush { message: s("x"), files: vec![], untracked: true }).unwrap();
        assert!(info(&p).clean);
        r.act(Action::ApplyPatch { file: p.clone(), commit: false, reverse: false }).unwrap();
        assert_eq!((r.read("a.txt").as_str(), r.read("新 [1].txt").as_str()), ("1\n二\n3\n", "n\n"));
        r.act(Action::ApplyPatch { file: p, commit: false, reverse: true }).unwrap();
        assert_eq!((r.read("a.txt").as_str(), r.0.join("新 [1].txt").exists()), ("1\n2\n3\n", false));
        // Of a stash, new files too.
        let id = r.refs().stashes[0].id.clone();
        assert_eq!(info(&make(&id, true, &[], "スタッシュ.patch").unwrap()).files.len(), 3);
        // Of a commit: comes back as one, by the same author.
        let c = r.commit("a.txt", "1\n2\n参\n", "三を漢字にする、とても長い題名なので途中で折り返されるはずのコミット");
        let p = make(&c, false, &[], "コミット.patch").unwrap();
        r.act(Action::Reset { id: s("HEAD~1"), mode: s("hard") }).unwrap();
        assert_eq!((info(&p).commit, info(&p).subject.as_str()), (true, "三を漢字にする、とても長い題名なので途中で折り返されるはずのコミット"));
        r.act(Action::ApplyPatch { file: p.clone(), commit: true, reverse: false }).unwrap();
        assert_eq!((r.read("a.txt").as_str(), r.git(&["log", "-1", "--format=%an"]).as_str()), ("1\n2\n参\n", "花子"));
        // It clashes: stopped half way, and given up.
        r.act(Action::Reset { id: s("HEAD~1"), mode: s("hard") }).unwrap();
        r.commit("a.txt", "1\n2\nさん\n", "ひらがな");
        assert!(!info(&p).clean);
        assert!(r.act(Action::ApplyPatch { file: p, commit: true, reverse: false }).is_err());
        assert_eq!(r.refs().state, "am");
        r.act(Action::Abort { state: s("am") }).unwrap();
        assert_eq!((r.read("a.txt").as_str(), r.refs().state), ("1\n2\nさん\n", ""));
        std::fs::remove_dir_all(&out).ok();
    }

    #[test]
    fn stashes() {
        let r = Repo::new("stash");
        r.commit("a.txt", "1\n", "最初");
        std::fs::write(r.0.join("a.txt"), "2\n").unwrap();
        r.git(&["add", "a.txt"]);
        std::fs::write(r.0.join("新.txt"), "n\n").unwrap();
        r.act(Action::StashPush { message: s("既存だけ"), files: vec![], untracked: false }).unwrap();
        assert_eq!((r.read("a.txt").as_str(), r.0.join("新.txt").exists()), ("1\n", true));
        let id = r.refs().stashes[0].id.clone();
        r.act(Action::StashApply { index: 0, id, drop: true }).unwrap();
        r.act(Action::StashPush { message: s("途中"), files: vec![], untracked: true }).unwrap();
        assert_eq!((r.read("a.txt").as_str(), r.0.join("新.txt").exists()), ("1\n", false));
        let st = r.refs().stashes;
        assert_eq!((st.len(), st[0].message.as_str()), (1, "On main: 途中"));
        let id = st[0].id.clone();
        let files = wait(git_commit_info(r.root(), id.clone(), true)).unwrap().files;
        assert_eq!(files.iter().map(|f| (f.path.as_str(), f.index.as_str())).collect::<Vec<_>>(), [("a.txt", "M"), ("新.txt", "?")]);
        assert!(r.act(Action::StashDrop { index: 0, id: s("別") }).is_err());
        r.act(Action::StashDrop { index: 0, id: id.clone() }).unwrap();
        r.act(Action::StashStore { id: id.clone(), message: s("On main: 途中") }).unwrap();
        r.act(Action::StashApply { index: 0, id, drop: true }).unwrap();
        assert_eq!((r.git(&["-c", "core.quotepath=off", "status", "--short"]).as_str(), r.refs().stashes.len()), ("M  a.txt\n?? 新.txt", 0));
    }
}
