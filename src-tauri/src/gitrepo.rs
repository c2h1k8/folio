//! Git around the repository itself: repositories in repositories (submodules, subtrees), more
//! working folders, big files (LFS), Git Flow, and many repositories at a glance.

use crate::git::{blocking, run, run_with};
use crate::gitlog::rev;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

fn out(dir: &Path, args: &[&str]) -> Result<String, String> {
    Ok(String::from_utf8_lossy(&run(dir, args)?).trim_end_matches(['\r', '\n']).to_string())
}

fn config(dir: &Path, key: &str) -> String {
    out(dir, &["config", "--get", key]).unwrap_or_default()
}

/* ---------- what there is ---------- */

#[derive(Serialize)]
pub struct Submodule {
    path: String,
    url: String,
    /// "new" (not fetched yet), "moved" (at another commit than recorded), "clash" or "".
    state: &'static str,
    id: String,
}

#[derive(Serialize)]
pub struct Worktree {
    path: String,
    /// "" when no branch is checked out there.
    branch: String,
    /// The one on screen.
    here: bool,
    /// The first one: can't be removed.
    main: bool,
}

/// The branches Git Flow works with, kept where git-flow itself keeps them.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Flow {
    main: String,
    develop: String,
    feature: String,
    release: String,
    hotfix: String,
    /// Before the version in a tag's name.
    tag: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Extras {
    submodules: Vec<Submodule>,
    worktrees: Vec<Worktree>,
    flow: Option<Flow>,
    lfs: bool,
    lfs_patterns: Vec<String>,
    name: String,
    email: String,
    /// The name and address are set for this repository only.
    own: bool,
    /// What a commit message starts with (commit.template).
    template: String,
    diff_tool: String,
    merge_tool: String,
}

fn submodules(dir: &Path) -> Vec<Submodule> {
    if !dir.join(".gitmodules").exists() {
        return vec![];
    }
    // "submodule.<name>.path\n<value>\0"
    let all = run(dir, &["config", "-z", "-f", ".gitmodules", "--get-regexp", r"^submodule\..*\.(path|url)$"]).unwrap_or_default();
    let mut found: Vec<(String, String, String)> = Vec::new();
    for rec in String::from_utf8_lossy(&all).split('\0') {
        let Some((key, value)) = rec.split_once('\n') else { continue };
        let Some((name, what)) = key.trim_start_matches("submodule.").rsplit_once('.') else { continue };
        let i = found.iter().position(|f| f.0 == name).unwrap_or_else(|| {
            found.push((name.into(), String::new(), String::new()));
            found.len() - 1
        });
        if what == "path" { found[i].1 = value.into() } else { found[i].2 = value.into() }
    }
    // "+1a2b… path (describe)"
    let status = String::from_utf8_lossy(&run(dir, &["-c", "core.quotepath=off", "submodule", "status"]).unwrap_or_default()).into_owned();
    found
        .into_iter()
        .filter(|f| !f.1.is_empty())
        .map(|(_, path, url)| {
            let line = status.lines().find(|l| l.get(1..).and_then(|l| l.split_once(' ')).is_some_and(|(_, p)| p == path || p.starts_with(&format!("{path} ("))));
            let state = match line.and_then(|l| l.chars().next()) {
                Some('+') => "moved",
                Some('U') => "clash",
                Some(' ') => "",
                _ => "new",
            };
            Submodule { state, id: line.and_then(|l| l.get(1..)?.split(' ').next()).unwrap_or_default().into(), path, url }
        })
        .collect()
}

fn worktrees(dir: &Path) -> Vec<Worktree> {
    let all = run(dir, &["worktree", "list", "--porcelain"]).unwrap_or_default();
    let real = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.into());
    let here = real(dir);
    let mut list: Vec<Worktree> = Vec::new();
    for l in String::from_utf8_lossy(&all).lines() {
        if let Some(p) = l.strip_prefix("worktree ") {
            let path = if cfg!(windows) { p.replace('/', "\\") } else { p.into() };
            list.push(Worktree { here: real(Path::new(&path)) == here, path, branch: String::new(), main: list.is_empty() });
        } else if let (Some(b), Some(w)) = (l.strip_prefix("branch refs/heads/"), list.last_mut()) {
            w.branch = b.into();
        }
    }
    list
}

fn flow(dir: &Path) -> Option<Flow> {
    let c = |k: &str, or: &str| Some(config(dir, &format!("gitflow.{k}"))).filter(|v| !v.is_empty()).unwrap_or_else(|| or.into());
    let main = c("branch.master", "");
    (!main.is_empty()).then(|| Flow { main, develop: c("branch.develop", "develop"), feature: c("prefix.feature", "feature/"), release: c("prefix.release", "release/"), hotfix: c("prefix.hotfix", "hotfix/"), tag: config(dir, "gitflow.prefix.versiontag") })
}

fn lfs_patterns(dir: &Path) -> Vec<String> {
    let text = std::fs::read_to_string(dir.join(".gitattributes")).unwrap_or_default();
    text.lines().filter(|l| l.split_whitespace().any(|w| w == "filter=lfs")).filter_map(|l| l.split_whitespace().next()).map(|p| p.replace("[[:space:]]", " ")).collect()
}

#[tauri::command]
pub async fn git_extras(root: String) -> Result<Extras, String> {
    blocking(move || {
        let dir = Path::new(&root);
        let template = config(dir, "commit.template");
        let template = if template.is_empty() { String::new() } else { out(dir, &["config", "--type=path", "--get", "commit.template"]).ok().and_then(|p| std::fs::read_to_string(dir.join(p)).ok()).unwrap_or_default() };
        let tool = |kind: &str| Some(config(dir, &format!("{kind}.tool"))).filter(|t| !t.is_empty()).unwrap_or_else(|| config(dir, &format!("{kind}.guitool")));
        Ok(Extras {
            submodules: submodules(dir),
            worktrees: worktrees(dir),
            flow: flow(dir),
            lfs: run(dir, &["lfs", "version"]).is_ok(),
            lfs_patterns: lfs_patterns(dir),
            name: config(dir, "user.name"),
            email: config(dir, "user.email"),
            own: run(dir, &["config", "--local", "--get", "user.email"]).is_ok() || run(dir, &["config", "--local", "--get", "user.name"]).is_ok(),
            // (Lines starting with "#" are only for whoever writes it.)
            template: template.lines().filter(|l| !l.starts_with('#')).collect::<Vec<_>>().join("\n").trim().to_string(),
            diff_tool: tool("diff"),
            merge_tool: tool("merge"),
        })
    })
    .await
}

/// The folders that were put in as subtrees, from what `git subtree` writes into its commits.
#[tauri::command]
pub async fn git_subtrees(root: String) -> Result<Vec<String>, String> {
    blocking(move || {
        let dir = Path::new(&root);
        let all = run(dir, &["log", "--grep=^git-subtree-dir: ", "--format=%B"]).unwrap_or_default();
        let mut l: Vec<String> = String::from_utf8_lossy(&all).lines().filter_map(|l| l.strip_prefix("git-subtree-dir: ")).map(|p| p.trim().trim_end_matches('/').to_string()).filter(|p| dir.join(p).is_dir()).collect();
        l.sort();
        l.dedup();
        Ok(l)
    })
    .await
}

/// Branches that are in the current one already.
#[tauri::command]
pub async fn git_merged(root: String) -> Result<Vec<String>, String> {
    blocking(move || {
        let dir = Path::new(&root);
        let all = out(dir, &["for-each-ref", "--merged=HEAD", "--format=%(HEAD)%(worktreepath)%1f%(refname:short)", "refs/heads"])?;
        let keep = flow(dir).map(|f| [f.main, f.develop]).unwrap_or_default();
        Ok(all.lines().filter_map(|l| l.strip_prefix(" \x1f")).filter(|n| !["main", "master", "develop"].contains(n) && !keep.iter().any(|k| k == n)).map(str::to_string).collect())
    })
    .await
}

/* ---------- doing things ---------- */

#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "camelCase")]
pub enum More {
    SubmoduleAdd { url: String, path: String },
    /// `path` empty: all. `latest`: the newest on the server instead of what is recorded.
    SubmoduleUpdate { path: String, latest: bool },
    /// Without `force` it refuses when something would be lost.
    SubmoduleRemove { path: String, force: bool },
    /// `how`: "add", "pull" or "push".
    Subtree { how: String, path: String, url: String, branch: String },
    /// `create`: with a new branch of that name.
    WorktreeAdd { path: String, branch: String, create: bool },
    WorktreeRemove { path: String, force: bool },
    LfsTrack { pattern: String },
    LfsUntrack { pattern: String },
    LfsPull,
    FlowInit { flow: Flow },
    /// `kind`: "feature", "release" or "hotfix".
    FlowStart { kind: String, name: String },
    FlowFinish { kind: String, name: String },
    /// For this repository only; both empty: as everywhere else.
    User { name: String, email: String },
    /// Opens the tool set up in git. `merge`: waits until the clash is settled there.
    Tool { file: String, staged: bool, merge: bool },
}

/// A folder inside the repository, never an option or a way out of it.
fn inside(p: &str) -> Result<&str, String> {
    let bad = p.is_empty() || p.starts_with('-') || Path::new(p).is_absolute() || p.split(['/', '\\']).any(|x| x == ".." || x == ".git");
    if bad { Err(format!("使えない場所です: {p}")) } else { Ok(p) }
}

fn address(url: &str) -> Result<&str, String> {
    let url = url.trim();
    // ("ext::…" would run a command.)
    if url.is_empty() || url.starts_with('-') || url.contains("::") { Err(format!("使えない URL です: {url}")) } else { Ok(url) }
}

fn has(dir: &Path, branch: &str) -> bool {
    run(dir, &["rev-parse", "--verify", "-q", &format!("refs/heads/{branch}")]).is_ok()
}

fn clean(dir: &Path) -> Result<(), String> {
    if run(dir, &["status", "--porcelain", "--untracked-files=no"])?.is_empty() { Ok(()) } else { Err("まだコミットしていない変更があります。先にコミットするか退避してください".into()) }
}

fn parts(f: &Flow, kind: &str) -> Result<(String, String), String> {
    match kind {
        "feature" => Ok((f.feature.clone(), f.develop.clone())),
        "release" => Ok((f.release.clone(), f.develop.clone())),
        "hotfix" => Ok((f.hotfix.clone(), f.main.clone())),
        _ => Err("知らない種類です".into()),
    }
}

/// Every step is left out when it is done already: after a clash was settled, it is simply run again.
fn finish(dir: &Path, f: &Flow, kind: &str, name: &str) -> Result<(), String> {
    clean(dir)?;
    let branch = format!("{}{}", parts(f, kind)?.0, rev(name)?);
    if !has(dir, &branch) {
        return Err(format!("ブランチ「{branch}」がありません"));
    }
    let git = |args: &[&str]| run_with(dir, args, &[("GIT_EDITOR", "true")]).map(|_| ());
    let into = |target: &str| {
        git(&["switch", "-q", rev(target)?])?;
        if run(dir, &["merge-base", "--is-ancestor", &branch, "HEAD"]).is_ok() { Ok(()) } else { git(&["merge", "-q", "--no-ff", "--no-edit", &branch]) }
    };
    if kind != "feature" {
        into(&f.main)?;
        let tag = format!("{}{name}", f.tag);
        if run(dir, &["rev-parse", "--verify", "-q", &format!("refs/tags/{tag}")]).is_err() {
            git(&["tag", "-a", "-m", &tag, rev(&tag)?])?;
        }
    }
    into(&f.develop)?;
    git(&["branch", "-q", "-D", &branch])
}

fn more(dir: &Path, a: More) -> Result<(), String> {
    use More::*;
    let git = |args: &[&str]| run_with(dir, args, &[("GIT_EDITOR", "true")]).map(|_| ());
    let need = || flow(dir).ok_or("Git Flow の設定がまだありません".to_string());
    match &a {
        SubmoduleAdd { url, path } => git(&["submodule", "--quiet", "add", "--", address(url)?, inside(path)?]),
        SubmoduleUpdate { path, latest } => {
            let mut args = vec!["submodule", "--quiet", "update", "--init", "--recursive"];
            if *latest {
                args.push("--remote");
            }
            args.push("--");
            if !path.is_empty() {
                args.push(inside(path)?);
            }
            git(&["submodule", "--quiet", "sync", "--recursive"])?;
            git(&args)
        }
        SubmoduleRemove { path, force } => {
            let path = inside(path)?;
            let f: &[&str] = if *force { &["-f"] } else { &[] };
            git(&[&["submodule", "--quiet", "deinit"][..], f, &["--", path]].concat())?;
            git(&[&["rm", "-q"][..], f, &["--", path]].concat())
        }
        Subtree { how, path, url, branch } => {
            clean(dir)?;
            let how = ["add", "pull", "push"].into_iter().find(|h| h == how).ok_or("知らない操作です")?;
            let prefix = format!("--prefix={}", inside(path)?);
            git(&[&["subtree", how, &prefix][..], if how == "push" { &[] } else { &["--squash"] }, &[address(url)?, rev(branch)?]].concat())
        }
        WorktreeAdd { path, branch, create } => {
            if !Path::new(path).is_absolute() {
                return Err("フォルダをフルパスで指定してください".into());
            }
            let branch = rev(branch)?;
            if *create { git(&["worktree", "add", "-q", "-b", branch, "--", path]) } else { git(&["worktree", "add", "-q", "--", path, branch]) }
        }
        WorktreeRemove { path, force } => git(&[&["worktree", "remove"][..], if *force { &["--force"] } else { &[] }, &["--", path]].concat()),
        LfsTrack { pattern } => {
            git(&["lfs", "install", "--local"])?;
            git(&["lfs", "track", "--", pattern.trim()])
        }
        LfsUntrack { pattern } => git(&["lfs", "untrack", "--", pattern]),
        LfsPull => git(&["lfs", "pull"]),
        FlowInit { flow: f } => {
            for b in [&f.main, &f.develop] {
                run(dir, &["check-ref-format", &format!("refs/heads/{}", rev(b)?)]).map_err(|_| format!("この名前は使えません: {b}"))?;
            }
            if !has(dir, &f.main) {
                return Err(format!("ブランチ「{}」がありません", f.main));
            }
            if !has(dir, &f.develop) {
                git(&["branch", "--no-track", &f.develop, &f.main])?;
            }
            for (k, v) in [("branch.master", &f.main), ("branch.develop", &f.develop), ("prefix.feature", &f.feature), ("prefix.release", &f.release), ("prefix.hotfix", &f.hotfix), ("prefix.versiontag", &f.tag)] {
                git(&["config", "--local", &format!("gitflow.{k}"), v])?;
            }
            Ok(())
        }
        FlowStart { kind, name } => {
            let (prefix, from) = parts(&need()?, kind)?;
            git(&["switch", "-q", "--no-track", "-c", rev(&format!("{prefix}{name}"))?, &from])
        }
        FlowFinish { kind, name } => finish(dir, &need()?, kind, name),
        User { name, email } => {
            for (k, v) in [("user.name", name.trim()), ("user.email", email.trim())] {
                if v.is_empty() {
                    // (Not set is as good as taken out.)
                    git(&["config", "--local", "--unset-all", k]).ok();
                } else {
                    git(&["config", "--local", k, v])?;
                }
            }
            Ok(())
        }
        Tool { file, merge: true, .. } => git(&["-c", "mergetool.keepBackup=false", "--literal-pathspecs", "mergetool", "--no-prompt", "--", file]),
        Tool { file, staged, .. } => {
            // (Goes on by itself: the tool stays open as long as it is looked at.)
            let mut c = crate::git::git(dir);
            c.args(["--literal-pathspecs", "difftool", "--no-prompt"]);
            if *staged {
                c.arg("--cached");
            }
            let mut child = c.args(["--", file]).stdin(std::process::Stdio::null()).spawn().map_err(|e| format!("git を実行できません: {e}"))?;
            std::thread::spawn(move || child.wait());
            Ok(())
        }
    }
}

#[tauri::command]
pub async fn git_more(root: String, action: More) -> Result<(), String> {
    blocking(move || more(Path::new(&root), action)).await
}

/* ---------- many repositories ---------- */

#[derive(Serialize)]
pub struct Glance {
    root: String,
    branch: String,
    ahead: u32,
    behind: u32,
    changes: usize,
    clashes: usize,
    /// When the last commit was made, and what it says.
    at: i64,
    subject: String,
    /// The first server's address.
    url: String,
    error: String,
}

fn glance(root: String) -> Glance {
    let dir = Path::new(&root);
    let mut g = Glance { root: root.clone(), branch: String::new(), ahead: 0, behind: 0, changes: 0, clashes: 0, at: 0, subject: String::new(), url: String::new(), error: String::new() };
    if !dir.is_dir() {
        g.error = "フォルダが見つかりません".into();
        return g;
    }
    match run(dir, &["-c", "core.quotepath=off", "status", "--porcelain=v1", "-z", "-b"]) {
        Ok(o) => {
            let o = String::from_utf8_lossy(&o);
            let info = crate::git::parse(&o, "");
            (g.branch, g.ahead, g.behind) = (info.branch, info.ahead, info.behind);
            let l = crate::git::changes(&o);
            g.clashes = l.iter().filter(|c| c.work == "U").count();
            g.changes = l.len();
        }
        Err(e) => g.error = e,
    }
    if let Ok(l) = out(dir, &["log", "-1", "--format=%at%x1f%s"]) && let Some((at, s)) = l.split_once('\x1f') {
        (g.at, g.subject) = (at.parse::<i64>().unwrap_or(0) * 1000, s.into());
    }
    g.url = out(dir, &["remote", "get-url", "--", &crate::gitlog::main_server(dir)]).unwrap_or_default();
    g
}

/// How each of these stands; `fetch`: asks their servers first.
#[tauri::command]
pub async fn git_overview(roots: Vec<String>, fetch: bool) -> Result<Vec<Glance>, String> {
    blocking(move || {
        let next = std::sync::atomic::AtomicUsize::new(0);
        let done = std::sync::Mutex::new(Vec::new());
        std::thread::scope(|s| {
            for _ in 0..6.min(roots.len()) {
                s.spawn(|| {
                    while let Some(r) = roots.get(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)) {
                        let failed = if fetch && Path::new(r).is_dir() { run(Path::new(r), &["fetch", "-q", "--all", "--prune"]).err() } else { None };
                        let mut g = glance(r.clone());
                        if let (Some(e), true) = (failed, g.error.is_empty()) {
                            g.error = format!("Remote を確認できませんでした: {e}");
                        }
                        done.lock().unwrap().push(g);
                    }
                });
            }
        });
        let mut l = done.into_inner().unwrap();
        l.sort_by_key(|g| roots.iter().position(|r| *r == g.root));
        Ok(l)
    })
    .await
}

/// Repositories in a folder, a few levels down.
#[tauri::command]
pub async fn git_find(path: String) -> Result<Vec<String>, String> {
    blocking(move || {
        let mut found = Vec::new();
        let mut todo = vec![(PathBuf::from(path), 0)];
        while let Some((dir, deep)) = todo.pop() {
            if dir.join(".git").exists() {
                found.push(dir.to_string_lossy().into_owned());
                continue;
            }
            if deep == 4 || found.len() >= 300 {
                continue;
            }
            for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
                let name = e.file_name();
                let name = name.to_string_lossy();
                if e.file_type().is_ok_and(|t| t.is_dir()) && !name.starts_with('.') && !["node_modules", "target", "Library", "AppData"].contains(&&*name) {
                    todo.push((e.path(), deep + 1));
                }
            }
        }
        found.sort();
        Ok(found)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gitlog::{Action, tests::{Repo, s, wait}};

    #[test]
    fn repositories_inside() {
        let part = Repo::new("part");
        part.commit("p.txt", "1\n", "部品");
        let r = Repo::new("whole");
        r.commit("a.txt", "1\n", "最初");
        // (Git doesn't take one from a folder on this computer without being told so.)
        let far = if cfg!(windows) { part.root().replace('\\', "/") } else { part.root() };
        run(&r.0, &["-c", "protocol.file.allow=always", "submodule", "--quiet", "add", "--", &far, "部品 1"]).unwrap();
        r.git(&["commit", "-qm", "部品を入れる"]);
        let l = submodules(&r.0);
        assert_eq!((l.len(), l[0].path.as_str(), l[0].state, l[0].url.as_str()), (1, "部品 1", "", far.as_str()));
        let inner = r.0.join("部品 1");
        for (k, v) in [("user.name", "t"), ("user.email", "t@example.com"), ("commit.gpgsign", "false")] {
            run(&inner, &["config", k, v]).unwrap();
        }
        run(&inner, &["commit", "-q", "--allow-empty", "-m", "進める"]).unwrap();
        assert_eq!(submodules(&r.0)[0].state, "moved");
        more(&r.0, More::SubmoduleUpdate { path: s("部品 1"), latest: false }).unwrap();
        assert_eq!(submodules(&r.0)[0].state, "");
        std::fs::write(inner.join("p.txt"), "書きかけ\n").unwrap();
        assert!(more(&r.0, More::SubmoduleRemove { path: s("部品 1"), force: false }).is_err());
        assert_eq!(std::fs::read_to_string(inner.join("p.txt")).unwrap(), "書きかけ\n");
        more(&r.0, More::SubmoduleRemove { path: s("部品 1"), force: true }).unwrap();
        assert!(submodules(&r.0).is_empty() && !inner.join("p.txt").exists());
        assert!(more(&r.0, More::SubmoduleAdd { url: s("ext::sh -c x"), path: s("x") }).is_err());
        assert!(more(&r.0, More::SubmoduleAdd { url: far.clone(), path: s("../x") }).is_err());
        r.git(&["commit", "-qam", "外す"]);

        more(&r.0, More::Subtree { how: s("add"), path: s("libs/part"), url: far.clone(), branch: s("main") }).unwrap();
        assert_eq!((r.read("libs/part/p.txt").as_str(), wait(git_subtrees(r.root())).unwrap()), ("1\n", vec![s("libs/part")]));
        part.commit("p.txt", "2\n", "部品 2");
        more(&r.0, More::Subtree { how: s("pull"), path: s("libs/part"), url: far, branch: s("main") }).unwrap();
        assert_eq!(r.read("libs/part/p.txt"), "2\n");
    }

    #[test]
    fn more_folders() {
        let r = Repo::new("tree");
        r.commit("a.txt", "1\n", "最初");
        let other = r.0.with_file_name(format!("folio-tree 2-{}", std::process::id()));
        std::fs::remove_dir_all(&other).ok();
        let path = other.to_string_lossy().into_owned();
        more(&r.0, More::WorktreeAdd { path: path.clone(), branch: s("別"), create: true }).unwrap();
        let l = worktrees(&r.0);
        assert_eq!(l.iter().map(|w| (w.branch.as_str(), w.here, w.main)).collect::<Vec<_>>(), [("main", true, true), ("別", false, false)]);
        std::fs::write(other.join("b.txt"), "x").unwrap();
        assert!(more(&r.0, More::WorktreeRemove { path: path.clone(), force: false }).is_err());
        more(&r.0, More::WorktreeRemove { path, force: true }).unwrap();
        assert!(!other.exists() && worktrees(&r.0).len() == 1);
        assert_eq!(wait(git_merged(r.root())).unwrap(), ["別"]);
        // At a glance, and found.
        std::fs::write(r.0.join("b.txt"), "x").unwrap();
        let l = wait(git_overview(vec![r.root(), s("/nowhere/at all")], false)).unwrap();
        assert_eq!((l[0].branch.as_str(), l[0].changes, l[0].subject.as_str(), l[1].error.is_empty()), ("main", 1, "最初", false));
        assert_eq!(wait(git_find(r.root())).unwrap(), [r.root()]);
    }

    #[test]
    fn flows() {
        let r = Repo::new("flow");
        r.commit("a.txt", "1\n", "最初");
        assert!(more(&r.0, More::FlowStart { kind: s("feature"), name: s("x") }).is_err());
        let f = Flow { main: s("main"), develop: s("develop"), feature: s("feature/"), release: s("release/"), hotfix: s("hotfix/"), tag: s("v") };
        more(&r.0, More::FlowInit { flow: f.clone() }).unwrap();
        assert_eq!(flow(&r.0), Some(f));
        more(&r.0, More::FlowStart { kind: s("feature"), name: s("検索") }).unwrap();
        r.commit("b.txt", "b\n", "検索を追加");
        more(&r.0, More::FlowFinish { kind: s("feature"), name: s("検索") }).unwrap();
        assert_eq!((r.git(&["branch", "--show-current"]).as_str(), r.read("b.txt").as_str(), r.git(&["branch", "--format=%(refname:short)"]).as_str()), ("develop", "b\n", "develop\nmain"));
        // A release that clashes on its way back: settled, and simply finished again.
        more(&r.0, More::FlowStart { kind: s("release"), name: s("1.0") }).unwrap();
        r.commit("a.txt", "release\n", "版を上げる");
        r.git(&["switch", "-q", "develop"]);
        r.commit("a.txt", "develop\n", "進める");
        assert!(more(&r.0, More::FlowFinish { kind: s("release"), name: s("1.0") }).is_err());
        assert_eq!(r.refs().state, "merge");
        r.act(Action::Take { file: s("a.txt"), ours: false }).unwrap();
        r.act(Action::Continue { state: s("merge") }).unwrap();
        more(&r.0, More::FlowFinish { kind: s("release"), name: s("1.0") }).unwrap();
        assert_eq!((r.git(&["show", "v1.0:a.txt"]).as_str(), r.git(&["branch", "--format=%(refname:short)"]).as_str(), r.git(&["show", "main:a.txt"]).as_str()), ("release", "develop\nmain", "release"));
        // Who commits here.
        more(&r.0, More::User { name: s("太郎"), email: s("") }).unwrap();
        let e = wait(git_extras(r.root())).unwrap();
        assert_eq!((e.name.as_str(), e.own), ("太郎", true));
        std::fs::write(r.0.join(".gitattributes"), "*.psd filter=lfs diff=lfs merge=lfs -text\n*.txt text\n").unwrap();
        assert_eq!(lfs_patterns(&r.0), ["*.psd"]);
    }
}
