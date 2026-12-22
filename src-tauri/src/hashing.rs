//! Checksums of files (SHA-256 and MD5), to check a download or a copy on a NAS.

use md5::Md5;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::Read;

#[derive(serde::Serialize)]
pub struct FileHash {
    path: String,
    size: u64,
    sha256: String,
    md5: String,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hash_one(path: &str) -> Result<FileHash, String> {
    let mut f = File::open(path).map_err(|e| format!("{path}: {e}"))?;
    if f.metadata().map(|m| m.is_dir()).unwrap_or(false) {
        return Err(format!("フォルダのハッシュ値は計算できません: {path}"));
    }
    crate::cloud::allow(std::path::Path::new(path));
    let (mut sha, mut md) = (Sha256::new(), Md5::new());
    let mut buf = vec![0u8; 1 << 20];
    let mut size = 0u64;
    loop {
        let n = f.read(&mut buf).map_err(|e| format!("{path}: {e}"))?;
        if n == 0 {
            break;
        }
        size += n as u64;
        sha.update(&buf[..n]);
        md.update(&buf[..n]);
    }
    Ok(FileHash { path: path.to_string(), size, sha256: hex(&sha.finalize()), md5: hex(&md.finalize()) })
}

/// Both checksums of each file, read once. Runs off the main thread (big files take a while).
#[tauri::command]
pub async fn file_hashes(paths: Vec<String>) -> Result<Vec<FileHash>, String> {
    tauri::async_runtime::spawn_blocking(move || paths.iter().map(|p| hash_one(p)).collect())
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    #[test]
    fn known_values() {
        let dir = std::env::temp_dir().join("folio-hash-test.txt");
        std::fs::write(&dir, b"abc").unwrap();
        let h = super::hash_one(dir.to_str().unwrap()).unwrap();
        assert_eq!(h.sha256, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert_eq!(h.md5, "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(h.size, 3);
    }
}
