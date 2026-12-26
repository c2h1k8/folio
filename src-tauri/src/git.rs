//! Git status for the folder on screen: the branch, and a mark per item
//! (changed, new, staged, conflict, ignored items are left alone).
//! Uses the git command line, so it only works where git is installed.

use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::process::Command;

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitInfo {
    pub branch: String,
    /// Commits ahead / behind upstream.
    pub ahead: u32,
    pub behind: u32,
    /// Name of a direct child → "M" modified, "A" staged new, "?" untracked, "D" deleted, "U" conflict.
    pub items: HashMap<String, String>,
}

pub fn git(dir: &Path) -> Command {
    let mut c = Command::new("git");
    c.arg("-C").arg(dir).env("GIT_OPTIONAL_LOCKS", "0");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000);
    }
    c
}

/// Most important first, for folders that contain several kinds of change.
fn rank(s: &str) -> u8 {
    match s {
        "U" => 5,
        "M" => 4,
        "D" => 3,
        "A" => 2,
        "?" => 1,
        _ => 0,
    }
}

pub fn parse(out: &str, rel: &str) -> GitInfo {
    let mut info = GitInfo::default();
    let prefix = if rel.is_empty() { String::new() } else { format!("{rel}/") };
    let mut recs = out.split('\0');
    while let Some(rec) = recs.next() {
        if let Some(b) = rec.strip_prefix("## ") {
            let (head, track) = b.split_once(" [").unwrap_or((b, ""));
            info.branch = head.split("...").next().unwrap_or(head).replace("No commits yet on ", "").to_string();
            for part in track.trim_end_matches(']').split(", ") {
                if let Some(n) = part.strip_prefix("ahead ") {
                    info.ahead = n.parse().unwrap_or(0);
                } else if let Some(n) = part.strip_prefix("behind ") {
                    info.behind = n.parse().unwrap_or(0);
                }
            }
            continue;
        }
        if rec.len() < 4 {
            continue;
        }
        let (xy, path) = rec.split_at(3);
        let (x, y) = (xy.as_bytes()[0], xy.as_bytes()[1]);
        if x == b'R' || x == b'C' {
            recs.next(); // the old name follows a rename
        }
        let st = match (x, y) {
            (b'?', _) => "?",
            (b'U', _) | (_, b'U') | (b'A', b'A') | (b'D', b'D') => "U",
            (_, b'D') | (b'D', _) => "D",
            (_, b'M') | (b'M', _) | (b'R', _) | (b'T', _) | (_, b'T') => "M",
            (b'A', _) => "A",
            _ => continue,
        };
        let Some(rest) = path.strip_prefix(&prefix) else { continue };
        let child = rest.split('/').next().unwrap_or(rest).to_string();
        if child.is_empty() {
            continue;
        }
        let e = info.items.entry(child).or_default();
        if rank(st) > rank(e) {
            *e = st.to_string();
        }
    }
    info
}

#[tauri::command]
pub async fn git_status(path: String) -> Option<GitInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = Path::new(&path);
        // Slow on network shares: skipped there.
        if path.starts_with("\\\\") || !crate::tags::cheap_here(dir) {
            return None;
        }
        let top = git(dir).args(["rev-parse", "--show-prefix"]).output().ok()?;
        if !top.status.success() {
            return None;
        }
        let rel = String::from_utf8_lossy(&top.stdout).trim().trim_end_matches('/').to_string();
        let out = git(dir).args(["-c", "core.quotepath=off", "status", "--porcelain=v1", "-z", "-b", "--untracked-files=normal", "."]).output().ok()?;
        out.status.success().then(|| parse(&String::from_utf8_lossy(&out.stdout), &rel))
    })
    .await
    .ok()
    .flatten()
}

/* ---------- the changes in a repository ---------- */

#[derive(Serialize, Debug, PartialEq)]
pub struct Change {
    /// From the top of the repository, with "/".
    pub path: String,
    /// The name before a rename.
    pub old: Option<String>,
    /// As git tells them: staged, and in the folder ("M", "A", "D", "R", "?", "U"; "" for none).
    pub index: String,
    pub work: String,
}

#[derive(Serialize)]
pub struct Changes {
    root: String,
    /// The folder asked for, from the top ("" or "docs/").
    prefix: String,
    branch: String,
    ahead: u32,
    behind: u32,
    /// Whether the branch has a counterpart on a server.
    upstream: bool,
    files: Vec<Change>,
}

pub fn changes(out: &str) -> Vec<Change> {
    let mut list = Vec::new();
    let mut recs = out.split('\0');
    while let Some(rec) = recs.next() {
        if rec.starts_with("## ") || rec.len() < 4 || !rec.is_char_boundary(3) {
            continue;
        }
        let (xy, path) = rec.split_at(3);
        let old = xy[..2].contains(['R', 'C']).then(|| recs.next().unwrap_or_default().to_string());
        let (x, y) = (&xy[..1], &xy[1..2]);
        let conflict = x == "U" || y == "U" || xy.starts_with("AA") || xy.starts_with("DD");
        let (index, work) = match (x, y) {
            _ if conflict => ("", "U"),
            ("?", _) => ("", "?"),
            _ => (x.trim(), y.trim()),
        };
        list.push(Change { path: path.into(), old, index: index.into(), work: work.into() });
    }
    list
}

/// Runs git; the error is what it said.
pub fn run(dir: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    run_with(dir, args, &[])
}

pub fn run_with(dir: &Path, args: &[&str], env: &[(&str, &str)]) -> Result<Vec<u8>, String> {
    // (Never waits for a password nobody can type. In English, as the screen looks for some of its words.)
    let out = git(dir).env("GIT_TERMINAL_PROMPT", "0").env("LANGUAGE", "en").envs(env.iter().copied()).args(args).output().map_err(|e| format!("git を実行できません: {e}"))?;
    if out.status.success() {
        return Ok(out.stdout);
    }
    let said = String::from_utf8_lossy(&if out.stderr.is_empty() { out.stdout } else { out.stderr }).trim().to_string();
    Err(if said.is_empty() { "git が失敗しました".into() } else { said })
}

pub async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// `git args… -- files…`, a part at a time (a command line has a limit).
pub fn on_files(root: &str, args: &[&str], files: &[String]) -> Result<(), String> {
    for part in files.chunks(100) {
        // ("[a].txt" is a name here, not a pattern.)
        let mut all = vec!["--literal-pathspecs"];
        all.extend(args);
        all.push("--");
        all.extend(part.iter().map(String::as_str));
        run(Path::new(root), &all)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn git_changes(path: String) -> Result<Changes, String> {
    blocking(move || {
        let top = run(Path::new(&path), &["rev-parse", "--show-toplevel"]).map_err(|_| "Git で管理されているフォルダではありません")?;
        let root = String::from_utf8_lossy(&top).trim_end_matches(['\r', '\n']).to_string();
        let prefix = String::from_utf8_lossy(&run(Path::new(&path), &["rev-parse", "--show-prefix"])?).trim_end_matches(['\r', '\n']).to_string();
        let out = run(Path::new(&root), &["-c", "core.quotepath=off", "status", "--porcelain=v1", "-z", "-b", "--untracked-files=all"])?;
        let out = String::from_utf8_lossy(&out);
        let info = parse(&out, "");
        let upstream = out.split('\0').next().is_some_and(|h| h.contains("..."));
        let root = if cfg!(windows) { root.replace('/', "\\") } else { root };
        Ok(Changes { root, prefix, branch: info.branch, ahead: info.ahead, behind: info.behind, upstream, files: changes(&out) })
    })
    .await
}

const MAX_TEXT: usize = 8 * 1024 * 1024;

/// None: a binary (or very big) file. Documents are read as their text.
fn text(name: &str, b: Vec<u8>) -> Option<String> {
    let name = Path::new(name);
    if !b.is_empty() && crate::document::label(name).is_some() {
        return crate::document::text_of_bytes(name, &b).ok();
    }
    if b.len() > MAX_TEXT || b.iter().take(8000).any(|x| *x == 0) && !b.starts_with(&[0xFF, 0xFE]) { None } else { crate::mediainfo::text_of(b) }
}

/// A file as git keeps it ("HEAD:a.txt", ":a.txt"). Not there: empty, as for a new or deleted file.
pub fn text_at(dir: &Path, spec: &str, name: &str) -> Option<String> {
    text(name, run(dir, &["cat-file", "blob", spec]).unwrap_or_default())
}

pub fn text_of_file(path: &Path) -> Option<String> {
    text(&path.to_string_lossy(), std::fs::read(path).unwrap_or_default())
}

/// A change's two texts: before and after. `staged`: last commit → staged; otherwise staged → the
/// file as it is now.
#[tauri::command]
pub async fn git_sides(root: String, file: ChangeRef, staged: bool) -> Result<(Option<String>, Option<String>), String> {
    blocking(move || {
        let dir = Path::new(&root);
        let at = |spec: String| text_at(dir, &spec, &file.path);
        if staged {
            return Ok((at(format!("HEAD:{}", file.old.as_deref().unwrap_or(&file.path))), at(format!(":{}", file.path))));
        }
        let before = at(format!("{}{}", if file.work == "U" { ":2:" } else { ":" }, file.path));
        Ok((before, text_of_file(&dir.join(&file.path))))
    })
    .await
}

#[derive(serde::Deserialize)]
pub struct ChangeRef {
    pub path: String,
    pub old: Option<String>,
    pub index: String,
    pub work: String,
}

#[tauri::command]
pub async fn git_stage(root: String, files: Vec<String>, on: bool) -> Result<(), String> {
    blocking(move || {
        if on {
            return on_files(&root, &["add", "-A"], &files);
        }
        // Before the first commit there is nothing to go back to.
        let first = run(Path::new(&root), &["rev-parse", "--verify", "-q", "HEAD"]).is_err();
        on_files(&root, if first { &["rm", "-r", "-q", "--cached"] } else { &["reset", "-q", "HEAD"] }, &files)
    })
    .await
}

/// Puts files back as they were staged (or committed). The caller has put the changed ones in the trash.
#[tauri::command]
pub async fn git_restore(root: String, files: Vec<String>) -> Result<(), String> {
    blocking(move || on_files(&root, &["checkout", "-q"], &files)).await
}

#[tauri::command]
pub async fn git_commit(root: String, message: String, amend: bool, options: Vec<String>) -> Result<(), String> {
    blocking(move || {
        let mut args = vec!["commit", "-q", "-m", &message];
        if amend {
            args.push("--amend");
        }
        for o in &options {
            args.push(match o.as_str() {
                "noVerify" => "--no-verify",
                "signoff" => "--signoff",
                "sign" => "-S",
                _ => return Err("知らない設定です".into()),
            });
        }
        run(Path::new(&root), &args).map(|_| ())
    })
    .await
}

/// Push, or pull without making a merge. A new branch gets its counterpart on origin.
#[tauri::command]
pub async fn git_sync(root: String, push: bool, upstream: bool) -> Result<(), String> {
    blocking(move || {
        let args: &[&str] = if !push { &["pull", "--ff-only", "--prune", "-q"] } else if upstream { &["push", "-q"] } else { &["push", "-q", "-u", &crate::gitlog::main_server(Path::new(&root)), "HEAD"] };
        run(Path::new(&root), args).map(|_| ())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stages_and_restores() {
        let dir = std::env::temp_dir().join(format!("folio-git-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();
        let g = |a: &[&str]| run(&dir, a).unwrap();
        g(&["init", "-q", "-b", "main"]);
        for (k, v) in [("user.name", "t"), ("user.email", "t@example.com"), ("commit.gpgsign", "false"), ("core.autocrlf", "false")] {
            g(&["config", k, v]);
        }
        fn wait<T>(f: impl Future<Output = T>) -> T {
            tauri::async_runtime::block_on(f)
        }
        let status = || changes(&String::from_utf8(g(&["-c", "core.quotepath=off", "status", "--porcelain=v1", "-z", "-uall"])).unwrap()).into_iter().map(|c| format!("{}|{}|{}", c.path, c.index, c.work)).collect::<Vec<_>>();
        std::fs::write(dir.join("[a] 表.txt"), "1\n").unwrap();
        assert_eq!(status(), ["[a] 表.txt||?"]);
        let f = || vec!["[a] 表.txt".to_string()];
        wait(git_stage(root.clone(), f(), true)).unwrap();
        assert_eq!(status(), ["[a] 表.txt|A|"]);
        wait(git_stage(root.clone(), f(), false)).unwrap();
        assert_eq!(status(), ["[a] 表.txt||?"]);
        wait(git_stage(root.clone(), f(), true)).unwrap();
        tauri::async_runtime::block_on(git_commit(root.clone(), "最初".into(), false, vec!["signoff".into()])).unwrap();
        std::fs::write(dir.join("[a] 表.txt"), "2\n").unwrap();
        let c = || ChangeRef { path: "[a] 表.txt".into(), old: None, index: "".into(), work: "M".into() };
        let sides = |staged| tauri::async_runtime::block_on(git_sides(root.clone(), c(), staged)).unwrap();
        assert_eq!(sides(false), (Some("1\n".into()), Some("2\n".into())));
        wait(git_stage(root.clone(), f(), true)).unwrap();
        assert_eq!(sides(true), (Some("1\n".into()), Some("2\n".into())));
        wait(git_stage(root.clone(), f(), false)).unwrap();
        std::fs::remove_file(dir.join("[a] 表.txt")).unwrap();
        wait(git_restore(root.clone(), f())).unwrap();
        assert!(status().is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn lists_changes() {
        let l = changes("## main\0MM a\0R  新\0旧\0UU c\0?? d/e\0 D f\0");
        let l: Vec<_> = l.iter().map(|c| (c.path.as_str(), c.old.as_deref(), c.index.as_str(), c.work.as_str())).collect();
        assert_eq!(l, [("a", None, "M", "M"), ("新", Some("旧"), "R", ""), ("c", None, "", "U"), ("d/e", None, "", "?"), ("f", None, "", "D")]);
    }

    #[test]
    fn parses_porcelain() {
        let out = "## main...origin/main [ahead 2, behind 1]\0 M src/a.rs\0?? src/new/x.txt\0A  README.md\0R  src/b2.rs\0src/b.rs\0UU src/c.rs\0";
        let i = super::parse(out, "src");
        assert_eq!((i.branch.as_str(), i.ahead, i.behind), ("main", 2, 1));
        assert_eq!(i.items.get("a.rs").map(String::as_str), Some("M"));
        assert_eq!(i.items.get("new").map(String::as_str), Some("?"));
        assert_eq!(i.items.get("b2.rs").map(String::as_str), Some("M"));
        assert_eq!(i.items.get("c.rs").map(String::as_str), Some("U"));
        assert!(!i.items.contains_key("README.md"));
        let root = super::parse(out, "");
        assert_eq!(root.items.get("src").map(String::as_str), Some("U"));
        assert_eq!(root.items.get("README.md").map(String::as_str), Some("A"));
    }
}
