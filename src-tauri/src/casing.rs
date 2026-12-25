//! Upper and lower case in paths. Windows ignores it, so the same item can come in under
//! different spellings; these tell that they are the same, and find the spelling on disk.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// Folders already looked up by `real_case`.
pub type Known = HashMap<PathBuf, PathBuf>;

/// Whether case is ignored. Also in tests, so that they check this on any system.
const IGNORED: bool = cfg!(any(windows, test));

/// The characters to compare a path by.
pub fn folded(s: &str) -> impl Iterator<Item = char> + '_ {
    s.chars().flat_map(|c| {
        let lower = (IGNORED && !c.is_ascii()).then(|| c.to_lowercase());
        let plain = lower.is_none().then(|| if IGNORED { c.to_ascii_lowercase() } else { c });
        plain.into_iter().chain(lower.into_iter().flatten())
    })
}

pub fn fold(s: &str) -> String {
    folded(s).collect()
}

fn folded_parts(p: &Path) -> Vec<String> {
    p.components().map(|c| fold(&c.as_os_str().to_string_lossy())).collect()
}

/// Whether two paths are the same folder, however they are spelled or reached.
pub fn same_dir(a: &Path, b: &Path) -> bool {
    folded_parts(a) == folded_parts(b) || matches!((a.canonicalize(), b.canonicalize()), (Ok(x), Ok(y)) if x == y)
}

/// Whether two paths are the same item (a link is not the same as what it leads to).
pub fn same_item(a: &Path, b: &Path) -> bool {
    let (Some(x), Some(y)) = (a.file_name(), b.file_name()) else { return same_dir(a, b) };
    let (Some(da), Some(db)) = (a.parent(), b.parent()) else { return false };
    let names = x == y || (x.to_string_lossy().to_lowercase() == y.to_string_lossy().to_lowercase() && one_file(a, b));
    names && same_dir(da, db)
}

/// For names that differ only by case: a Mac disk can be of either kind.
#[cfg(unix)]
fn one_file(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    matches!((a.symlink_metadata(), b.symlink_metadata()), (Ok(x), Ok(y)) if (x.dev(), x.ino()) == (y.dev(), y.ino()))
}
#[cfg(not(unix))]
fn one_file(_: &Path, _: &Path) -> bool {
    true
}

/// Whether the folder `inner` is `outer` or somewhere in it.
pub fn is_within(inner: &Path, outer: &Path) -> bool {
    let within = |i: &Path, o: &Path| folded_parts(i).starts_with(&folded_parts(o));
    if within(inner, outer) {
        return true;
    }
    // A link itself can go anywhere, also into the folder it leads to.
    let outer = match (outer.parent().map(Path::canonicalize), outer.file_name()) {
        (Some(Ok(d)), Some(n)) => d.join(n),
        _ => return false,
    };
    inner.canonicalize().is_ok_and(|i| within(&i, &outer))
}

/// The path spelled as on disk. Not `canonicalize`, which also turns mapped drives and links
/// into where they lead.
#[cfg(windows)]
pub fn real_case(path: &Path, known: &mut Known) -> PathBuf {
    use std::path::Component::{CurDir, ParentDir};
    if path.components().any(|c| matches!(c, CurDir | ParentDir)) {
        return path.to_path_buf();
    }
    // Without a separator at the end, which the lookup doesn't take.
    let path = &path.components().collect::<PathBuf>();
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        // The root: "c:\\" or "\\\\server\\share\\".
        let root = path.to_string_lossy();
        return if root.as_bytes().get(1) == Some(&b':') { root.to_uppercase().into() } else { path.to_path_buf() };
    };
    if let Some(p) = known.get(path) {
        return p.clone();
    }
    let real = real_case(parent, known).join(name_on_disk(path).unwrap_or_else(|| name.to_os_string()));
    known.insert(path.to_path_buf(), real.clone());
    real
}

#[cfg(not(windows))]
pub fn real_case(path: &Path, _known: &mut Known) -> PathBuf {
    path.to_path_buf()
}

#[cfg(windows)]
fn name_on_disk(path: &Path) -> Option<std::ffi::OsString> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{FindClose, FindFirstFileW, WIN32_FIND_DATAW};
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut data: WIN32_FIND_DATAW = unsafe { std::mem::zeroed() };
    let h = unsafe { FindFirstFileW(wide.as_ptr(), &mut data) };
    if h == INVALID_HANDLE_VALUE {
        return None;
    }
    unsafe { FindClose(h) };
    let len = data.cFileName.iter().position(|&c| c == 0)?;
    Some(std::ffi::OsString::from_wide(&data.cFileName[..len]))
}
