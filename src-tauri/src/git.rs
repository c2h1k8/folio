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

fn git(dir: &Path) -> Command {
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

#[cfg(test)]
mod tests {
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
