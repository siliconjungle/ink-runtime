//! Files are named by digest; an application key never becomes a host path.
//! Alternate complete slots under a cooperative lock. No replace-over-open or
//! directory rename dependency on Windows. Readers validate before advancing.
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};
const MAGIC: &[u8] = b"INKDATA1";
pub(crate) const MAX: usize = 4 * 1024 * 1024;
pub struct Storage {
    dir: PathBuf,
    guards: BTreeMap<String, Observation>,
}
// Recovery can reuse a torn slot's generation. Include the existing
// INKDATA1 checksum so a different repair cannot inherit its identity.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Observation {
    Unknown,
    Absent,
    Present {
        generation: u64,
        digest: [u8; 32],
        damaged: bool,
    },
}
impl Observation {
    fn head(record: Option<&Record>, damaged: bool) -> Self {
        match record {
            Some(r) => Self::Present {
                generation: r.generation,
                digest: r.digest,
                damaged,
            },
            None if !damaged => Self::Absent,
            None => Self::Unknown,
        }
    }
}
struct Record {
    slot: usize,
    generation: u64,
    digest: [u8; 32],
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
        digest: digest.try_into().unwrap(),
        data: bytes.split_off(16),
    }))
}
impl Storage {
    pub fn open() -> Result<Self, String> {
        let app = crate::manifest()["id"].as_str().unwrap();
        let dirs =
            directories::ProjectDirs::from("org", "Ink", &format!("ink-{:x}", Sha256::digest(app)))
                .ok_or("no application data directory")?;
        let keys = crate::manifest()
            .get("guarded_storage")
            .map(|value| serde_json::from_value::<Vec<String>>(value.clone()))
            .transpose()
            .map_err(|e| e.to_string())?
            .unwrap_or_default();
        Ok(Self::session(dirs.data_local_dir().join("records-v1"), keys))
    }
    fn session(dir: PathBuf, keys: Vec<String>) -> Self {
        Self {
            dir,
            guards: keys.into_iter().map(|k| (k, Observation::Unknown)).collect(),
        }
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
    pub fn store(&mut self, key: &str, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() > MAX {
            return Err("oversized stored value".into());
        }
        let expected = self.guards.get(key).copied();
        let committed = self.locked(key, |paths, good, damaged| {
            if let Some(base) = expected {
                if base == Observation::Unknown || base != Observation::head(good.last(), damaged) {
                    return Err("stale checkpoint".into());
                }
            }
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
            let digest: [u8; 32] = Sha256::digest(&record).into();
            record.extend_from_slice(&digest);
            let mut file = File::create(&paths[slot]).map_err(|e| e.to_string())?;
            file.write_all(&record)
                .and_then(|_| file.sync_all())
                .map_err(|e| e.to_string())?;
            #[cfg(unix)]
            File::open(&self.dir)
                .and_then(|d| d.sync_all())
                .map_err(|e| e.to_string())?;
            Ok(Observation::Present {
                generation: next,
                digest,
                damaged: false,
            })
        })?;
        if let Some(base) = self.guards.get_mut(key) {
            *base = committed;
        }
        Ok(())
    }
    pub fn load(&mut self, key: &str) -> Result<(Vec<u8>, bool), String> {
        if let Some(base) = self.guards.get_mut(key) {
            *base = Observation::Unknown;
        }
        let (head, damaged) = self.locked(key, |_, mut good, damaged| Ok((good.pop(), damaged)))?;
        if let Some(base) = self.guards.get_mut(key) {
            *base = Observation::head(head.as_ref(), damaged);
        }
        match head {
            Some(r) => Ok((r.data, damaged)),
            None if damaged => Err("no valid storage generation".into()),
            None => Err("storage key not found".into()),
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn directory(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ink-store-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        dir
    }
    #[test]
    fn torn_current_falls_back_to_prior_and_is_repairable() {
        let mut db = Storage::session(directory("ordinary"), vec![]);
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

    fn session(dir: &Path) -> Storage {
        Storage::session(dir.to_owned(), vec!["run".into()])
    }

    #[test]
    fn guarded_first_save_and_interleaved_writers() {
        let dir = directory("writers");
        let mut a = session(&dir);
        let mut b = session(&dir);
        assert_eq!(a.store("run", b"x").unwrap_err(), "stale checkpoint");
        for writer in [&mut a, &mut b] {
            assert_eq!(writer.load("run").unwrap_err(), "storage key not found");
        }
        a.store("run", b"first").unwrap();
        assert_eq!(b.store("run", b"lost").unwrap_err(), "stale checkpoint");
        for writer in [&mut a, &mut b] {
            assert_eq!(writer.load("run").unwrap(), (b"first".to_vec(), false));
        }
        a.store("run", b"second").unwrap();
        assert_eq!(b.store("run", b"lost").unwrap_err(), "stale checkpoint");
        assert_eq!(b.store("run", b"retry").unwrap_err(), "stale checkpoint");
        a.store("run", b"third").unwrap();
        assert_eq!(b.load("run").unwrap(), (b"third".to_vec(), false));
        b.store("run", b"fourth").unwrap();
        assert_eq!(a.load("run").unwrap(), (b"fourth".to_vec(), false));
        a.store("settings", b"light").unwrap();
        b.store("settings", b"dark").unwrap();
        assert_eq!(a.load("settings").unwrap(), (b"dark".to_vec(), false));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn guarded_repair_reusing_generation_rejects_old_and_competing_writers() {
        let dir = directory("repair");
        let mut legacy = Storage::session(dir.clone(), vec![]);
        legacy.store("run", b"first").unwrap();
        legacy.store("run", b"second").unwrap();
        let mut before = session(&dir);
        assert_eq!(before.load("run").unwrap(), (b"second".to_vec(), false));
        let current = dir.join(format!("{:x}.1", Sha256::digest("run")));
        fs::write(&current, b"incomplete").unwrap();
        let mut a = session(&dir);
        let mut b = session(&dir);
        for writer in [&mut a, &mut b] {
            assert_eq!(writer.load("run").unwrap(), (b"first".to_vec(), true));
        }
        a.store("run", b"repair").unwrap();
        assert_eq!(read(&current, 1).unwrap().unwrap().generation, 1);
        assert_eq!(before.store("run", b"old").unwrap_err(), "stale checkpoint");
        assert_eq!(b.store("run", b"lost").unwrap_err(), "stale checkpoint");
        assert_eq!(b.load("run").unwrap(), (b"repair".to_vec(), false));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn malformed_guarded_slot_is_not_an_absent_key() {
        let dir = directory("invalid");
        let mut a = session(&dir);
        let path = dir.join(format!("{:x}.0", Sha256::digest("run")));
        assert_eq!(a.load("run").unwrap_err(), "storage key not found");
        fs::write(&path, b"broken").unwrap();
        assert_eq!(a.store("run", b"lost").unwrap_err(), "stale checkpoint");
        assert_eq!(fs::read(&path).unwrap(), b"broken");
        assert_eq!(a.load("run").unwrap_err(), "no valid storage generation");
        fs::remove_file(&path).unwrap();
        assert_eq!(a.store("run", b"retry").unwrap_err(), "stale checkpoint");
        assert!(!path.exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
