//! Folio's own list of tags (tags.json), for systems whose files can't hold tags: path → tags.
//! It is the only copy, so it is never replaced by one that started from a failed read, and the
//! version before the last change is kept (tags.bak.json).

use crate::tags::Tag;
use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

#[derive(Clone, Debug, PartialEq)]
pub struct Tagged {
    /// As on disk. (Lists from before 0.16 hold lowercase paths, put right when seen.)
    pub path: String,
    pub tags: Vec<Tag>,
}

/// By `key(path)`.
pub type Tags = HashMap<String, Tagged>;

pub fn key(path: &str) -> String {
    let p = path.to_lowercase();
    if p.len() > 3 { p.trim_end_matches(['\\', '/']).to_string() } else { p }
}

fn parse(json: &str) -> Option<Tags> {
    let map: HashMap<String, Vec<Tag>> = serde_json::from_str(json).ok()?;
    Some(map.into_iter().map(|(path, tags)| (key(&path), Tagged { path, tags })).collect())
}

/// An error means the list couldn't be read, not that there are no tags.
pub fn load(dir: &Path) -> Result<Tags, String> {
    let file = dir.join("tags.json");
    let missing = match fs::read(&file) {
        Ok(b) => {
            if let Some(t) = std::str::from_utf8(&b).ok().and_then(parse) {
                return Ok(t);
            }
            let _ = fs::copy(&file, dir.join("tags.broken.json"));
            false
        }
        Err(e) if e.kind() == ErrorKind::NotFound => true,
        Err(e) => return Err(format!("タグの記録を読めません: {e}")),
    };
    match fs::read_to_string(dir.join("tags.bak.json")) {
        Ok(s) => parse(&s).ok_or_else(|| "タグの記録が壊れています（tags.json）".into()),
        Err(e) if e.kind() == ErrorKind::NotFound && missing => Ok(Tags::new()),
        Err(e) => Err(format!("タグの記録を読めません: {e}")),
    }
}

pub fn save(dir: &Path, tags: &Tags) -> Result<(), String> {
    let err = |e: std::io::Error| format!("タグを保存できません: {e}");
    fs::create_dir_all(dir).map_err(err)?;
    let file = dir.join("tags.json");
    // Only a good version is worth keeping.
    if fs::read_to_string(&file).ok().and_then(|s| parse(&s)).is_some() {
        fs::copy(&file, dir.join("tags.bak.json")).map_err(err)?;
    }
    let map: HashMap<&str, &Vec<Tag>> = tags.values().map(|t| (t.path.as_str(), &t.tags)).collect();
    let tmp = dir.join("tags.json.tmp");
    fs::write(&tmp, serde_json::to_string(&map).map_err(|e| e.to_string())?).map_err(err)?;
    fs::rename(&tmp, &file).map_err(err)
}

/// Items were moved or renamed (all at once, so swaps work): their tags, and those of what is
/// inside them, go along. Tags left from an earlier item at the new place go away.
/// None: nothing to change.
pub fn moved(tags: &Tags, pairs: &[(String, String)]) -> Option<Tags> {
    let from: HashMap<String, &str> = pairs.iter().map(|(f, t)| (key(f), t.as_str())).collect();
    let to: HashMap<String, ()> = pairs.iter().map(|(_, t)| (key(t), ())).collect();
    // The path itself, then each folder it is in.
    let above = |k: &str| -> Vec<usize> {
        std::iter::once(k.len()).chain(k.char_indices().rev().filter(|(i, c)| *i > 0 && matches!(c, '\\' | '/')).map(|(i, _)| i)).collect()
    };
    let mut out = Tags::new();
    let mut arrived = Vec::new();
    let mut changed = false;
    for (k, t) in tags {
        let ends = above(k);
        if let Some((depth, dest)) = ends.iter().enumerate().find_map(|(d, &i)| from.get(&k[..i]).map(|to| (d, *to))) {
            // The last `depth` names of the path, whose length in bytes can differ by case.
            let tail = if depth == 0 { "" } else { &t.path[t.path.char_indices().rev().filter(|(_, c)| matches!(c, '\\' | '/')).nth(depth - 1).map_or(t.path.len(), |(i, _)| i)..] };
            arrived.push(Tagged { path: format!("{}{tail}", dest.trim_end_matches(['\\', '/'])), tags: t.tags.clone() });
            changed = true;
        } else if ends.iter().any(|&i| to.contains_key(&k[..i])) {
            changed = true;
        } else {
            out.insert(k.clone(), t.clone());
        }
    }
    out.extend(arrived.into_iter().map(|t| (key(&t.path), t)));
    changed.then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(items: &[(&str, &str)]) -> Tags {
        items.iter().map(|(p, t)| (key(p), Tagged { path: p.to_string(), tags: vec![Tag { name: t.to_string(), color: 6 }] })).collect()
    }
    fn shown(t: &Tags) -> Vec<(String, String)> {
        let mut v: Vec<_> = t.values().map(|t| (t.path.clone(), t.tags[0].name.clone())).collect();
        v.sort();
        v
    }
    fn pairs(p: &[(&str, &str)]) -> Vec<(String, String)> {
        p.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }
    fn strs(v: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs(v)
    }

    #[test]
    fn tags_follow_moves() {
        let t = list(&[(r"C:\W\A.txt", "a"), (r"c:\w\dir\sub\x.txt", "x"), (r"C:\W\Dir", "d"), (r"C:\W\Dir2", "other"), (r"C:\W\b.txt", "b")]);
        let r = moved(&t, &pairs(&[(r"c:\W\a.TXT", r"D:\Z\New.txt"), (r"C:\W\Dir", r"D:\Dir")])).unwrap();
        assert_eq!(shown(&r), strs(&[(r"C:\W\Dir2", "other"), (r"C:\W\b.txt", "b"), (r"D:\Dir", "d"), (r"D:\Dir\sub\x.txt", "x"), (r"D:\Z\New.txt", "a")]));
        // A swap, a rename that only changes the case, and an item landing on a stale entry.
        let r = moved(&t, &pairs(&[(r"C:\W\A.txt", r"C:\W\b.txt"), (r"C:\W\b.txt", r"C:\W\A.txt"), (r"C:\W\Dir", r"C:\W\DIR"), (r"C:\W\untagged", r"C:\W\Dir2")])).unwrap();
        assert_eq!(shown(&r), strs(&[(r"C:\W\A.txt", "b"), (r"C:\W\DIR", "d"), (r"C:\W\DIR\sub\x.txt", "x"), (r"C:\W\b.txt", "a")]));
        assert!(moved(&t, &pairs(&[(r"C:\other", r"C:\else")])).is_none());
    }

    #[test]
    fn a_failed_read_never_loses_the_list() {
        let d = std::env::temp_dir().join(format!("folio-tagstore-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        assert!(load(&d).unwrap().is_empty());
        let (one, two) = (list(&[(r"C:\A", "a")]), list(&[(r"C:\A", "a"), (r"C:\B", "b")]));
        save(&d, &one).unwrap();
        save(&d, &two).unwrap();
        assert_eq!(load(&d).unwrap(), two);
        // Broken or gone: the version before.
        fs::write(d.join("tags.json"), "{\"C:").unwrap();
        assert_eq!(load(&d).unwrap(), one);
        save(&d, &two).unwrap();
        fs::write(d.join("tags.json"), "").unwrap();
        assert_eq!(load(&d).unwrap(), one, "a broken list must not replace the good one kept");
        fs::remove_file(d.join("tags.json")).unwrap();
        assert_eq!(load(&d).unwrap(), one);
        // Nothing readable: an error, not an empty list.
        fs::write(d.join("tags.json"), "x").unwrap();
        fs::remove_file(d.join("tags.bak.json")).unwrap();
        assert!(load(&d).is_err());
        fs::remove_dir_all(&d).ok();
    }
}
