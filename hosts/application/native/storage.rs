//! Files are named by digest; an application key never becomes a host path.
//! Alternate complete slots under a cooperative lock. No replace-over-open or
//! directory rename dependency on Windows. Readers validate before advancing.
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};
const MAGIC: &[u8] = b"INKDATA1";
pub(crate) const MAX: usize = 4 * 1024 * 1024;
pub struct Storage {
    dir: PathBuf,
}
struct Record {
    slot: usize,
    generation: u64,
    data: Vec<u8>,
}
fn read(path: &Path, slot: usize) -> Result<Option<Record>, String> {
    let mut bytes = vec![];
    match File::open(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
        Ok(file) => file
            .take((MAX + 49) as u64)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?,
    };
    if !(48..=MAX + 48).contains(&bytes.len()) || &bytes[..8] != MAGIC {
        return Err("invalid application storage slot".into());
    }
    let digest = bytes.split_off(bytes.len() - 32);
    if digest[..] != Sha256::digest(&bytes)[..] {
        return Err("application storage checksum".into());
    }
    let generation = u64::from_le_bytes(bytes[8..16].try_into().unwrap());
    if (generation % 2) as usize != slot {
        return Err("storage generation mismatch".into());
    }
    Ok(Some(Record {
        slot,
        generation,
        data: bytes.split_off(16),
    }))
}
impl Storage {
    pub fn open() -> Result<Self, String> {
        let app = crate::manifest()["id"].as_str().unwrap();
        let dirs =
            directories::ProjectDirs::from("org", "Ink", &format!("ink-{:x}", Sha256::digest(app)))
                .ok_or("no application data directory")?;
        Ok(Self {
            dir: dirs.data_local_dir().join("records-v1"),
        })
    }
    fn locked<T>(
        &self,
        key: &str,
        operation: impl FnOnce(&[PathBuf; 2], Vec<Record>, bool) -> Result<T, String>,
    ) -> Result<T, String> {
        if key.is_empty()
            || key.len() > 96
            || !key.as_bytes()[0].is_ascii_alphanumeric()
            || key.contains("..")
            || !key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return Err("invalid storage key".into());
        }
        fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.dir.join(".lock"))
            .map_err(|e| e.to_string())?;
        fs2::FileExt::try_lock_exclusive(&lock)
            .map_err(|e| format!("application storage busy: {e}"))?;
        let paths = [0, 1].map(|slot| self.dir.join(format!("{:x}.{slot}", Sha256::digest(key))));
        let mut good = vec![];
        let mut damaged = false;
        for (slot, path) in paths.iter().enumerate() {
            match read(path, slot) {
                Ok(Some(r)) => good.push(r),
                Ok(None) => (),
                Err(_) => damaged = true,
            }
        }
        good.sort_by_key(|r| r.generation);
        operation(&paths, good, damaged)
    }
    pub fn store(&self, key: &str, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() > MAX {
            return Err("oversized stored value".into());
        }
        self.locked(key, |paths, good, _| {
            let next = good.last().map_or(Ok(0), |r| {
                r.generation
                    .checked_add(1)
                    .ok_or("storage generation exhausted")
            })?;
            let slot = next as usize % 2;
            if good.last().is_some_and(|r| r.slot == slot) {
                return Err("overlapping storage generations".into());
            }
            let mut record = MAGIC.to_vec();
            record.extend_from_slice(&next.to_le_bytes());
            record.extend_from_slice(bytes);
            record.extend_from_slice(&Sha256::digest(&record));
            let mut file = File::create(&paths[slot]).map_err(|e| e.to_string())?;
            file.write_all(&record)
                .and_then(|_| file.sync_all())
                .map_err(|e| e.to_string())?;
            #[cfg(unix)]
            File::open(&self.dir)
                .and_then(|d| d.sync_all())
                .map_err(|e| e.to_string())?;
            Ok(())
        })
    }
    pub fn load(&self, key: &str) -> Result<(Vec<u8>, bool), String> {
        self.locked(key, |_, mut good, damaged| {
            good.pop().map(|r| (r.data, damaged)).ok_or_else(|| {
                if damaged {
                    "no valid storage generation".into()
                } else {
                    "storage key not found".into()
                }
            })
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn torn_current_falls_back_to_prior_and_is_repairable() {
        let dir = std::env::temp_dir().join(format!(
            "ink-store-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let db = Storage { dir };
        assert!(db.store("../outside", b"x").is_err());
        db.store("key", b"one").unwrap();
        db.store("key", b"two").unwrap();
        assert_eq!(db.load("key").unwrap(), (b"two".to_vec(), false));
        fs::write(
            db.dir.join(format!("{:x}.1", Sha256::digest("key"))),
            b"incomplete",
        )
        .unwrap();
        assert_eq!(db.load("key").unwrap(), (b"one".to_vec(), true));
        db.store("key", b"three").unwrap();
        assert_eq!(db.load("key").unwrap(), (b"three".to_vec(), false));
        assert_eq!(MAX, 4_194_304);
        let full = vec![0xa5; MAX];
        db.store("key", &full).unwrap();
        assert!(db.store("key", &vec![1; MAX + 1]).is_err());
        assert_eq!(db.load("key").unwrap(), (full, false));
        assert!(db.load("missing").is_err());
        fs::remove_dir_all(db.dir).unwrap();
    }
}
