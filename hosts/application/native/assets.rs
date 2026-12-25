use crate::{binding, manifest};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Seek, SeekFrom};

pub fn entry(name: &str, kind: Option<&str>) -> Result<&'static Value, String> {
    manifest()["assets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["name"] == name && kind.is_none_or(|k| e["kind"] == k))
        .ok_or_else(|| format!("unknown application asset {name}"))
}

fn embedded(entry: &Value) -> Result<&'static [u8], String> {
    let hash = entry["sha256"].as_str().unwrap();
    let bytes = binding::FILES
        .iter()
        .find(|(h, _)| *h == hash)
        .ok_or("missing asset")?
        .1;
    Ok(bytes)
}
pub fn audio(name: &str) -> Result<&'static [u8], String> {
    embedded(entry(name, Some("audio"))?)
}

// The package manifest, including lengths and hashes, is compiled into the
// binary. External buffers are addressed relative to the executable, never
// to the process's working directory or an application-supplied path.
fn buffer_path(exe: &std::path::Path, hash: &str) -> Result<std::path::PathBuf, String> {
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("invalid buffer hash".into());
    }
    let dir = exe.parent().ok_or("missing executable directory")?;
    let contents = dir.parent().ok_or("missing package root")?;
    let root = if dir.ends_with("MacOS") && contents.ends_with("Contents") {
        contents.join("Resources")
    } else {
        contents.to_owned()
    };
    Ok(root.join("assets").join(hash))
}

fn size(entry: &Value) -> Result<usize, String> {
    entry["size"]
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .ok_or("invalid asset size".into())
}

fn range(entry: &Value, start: usize, end: usize) -> Result<Cow<'static, [u8]>, String> {
    let len = size(entry)?;
    if start > end || end > len {
        return Err("invalid asset range".into());
    }
    if !binding::EXTERNAL_BUFFERS || entry["kind"] != "buffer" {
        let data = embedded(entry)?;
        if data.len() != len {
            return Err("asset length".into());
        }
        return Ok(Cow::Borrowed(&data[start..end]));
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let path = buffer_path(&exe, entry["sha256"].as_str().ok_or("missing buffer hash")?)?;
    let mut file = std::fs::File::open(path).map_err(|e| format!("open asset buffer: {e}"))?;
    if file.metadata().map_err(|e| e.to_string())?.len() != len as u64 {
        return Err("asset length".into());
    }
    file.seek(SeekFrom::Start(start as u64))
        .map_err(|e| e.to_string())?;
    let mut data = vec![0; end - start];
    file.read_exact(&mut data).map_err(|e| e.to_string())?;
    Ok(Cow::Owned(data))
}

fn verified(entry: &Value) -> Result<Cow<'static, [u8]>, String> {
    let data = range(entry, 0, size(entry)?)?;
    if entry["sha256"] != format!("{:x}", Sha256::digest(&data)) {
        return Err("asset integrity".into());
    }
    Ok(data)
}

pub fn verify(name: &str) -> Result<(), String> {
    verified(entry(name, None)?).map(drop)
}

pub fn verified_buffer(name: &str) -> Result<Cow<'static, [u8]>, String> {
    let data = verified(entry(name, Some("buffer"))?)?;
    if data.is_empty() || data.len() % 4 != 0 {
        return Err("invalid word buffer".into());
    }
    Ok(data)
}

pub fn stream(value: &Value) -> Result<Vec<u8>, String> {
    let name = value["asset"].as_str().ok_or("expected asset")?;
    let entry = entry(name, None)?;
    let len = size(entry)?;
    let offset = value["offset"].as_u64().ok_or("invalid offset")? as usize;
    let n = value["length"].as_u64().ok_or("invalid length")? as usize;
    if n == 0 || n > 262144 || offset > len || n > len - offset {
        return Err("invalid asset range".into());
    }
    let start = offset / 65536 * 65536;
    let end = (offset + n).div_ceil(65536).saturating_mul(65536).min(len);
    let data = range(entry, start, end)?;
    for (index, part) in data.chunks(65536).enumerate() {
        let i = start / 65536 + index;
        if entry["chunks"][i] != format!("{:x}", Sha256::digest(part)) {
            return Err("asset chunk integrity".into());
        }
    }
    Ok(data[offset - start..offset - start + n].to_vec())
}
pub type Words = BTreeMap<String, Vec<u32>>;
pub fn buffers() -> Result<Words, String> {
    let mut used = BTreeSet::new();
    let root = &manifest()["frame"];
    for frame in std::iter::once(root).chain(root.get("fallback")) {
        for pass in frame["passes"].as_array().unwrap() {
            for binding in pass["bindings"].as_array().unwrap() {
                if binding["resource"] != "FloatTexture" {
                    used.insert(binding["source"].as_str().unwrap());
                }
            }
        }
    }
    let mut buffers = BTreeMap::new();
    for name in used {
        entry(name, Some("buffer"))?;
        buffers.insert(name.to_owned(), Vec::new());
    }
    Ok(buffers)
}

#[test]
fn buffer_locations_follow_package_layout() {
    use std::path::Path;
    let hash = "5a".repeat(32);
    for (exe, assets) in [
        ("game/bin/ink-application", "game/assets"),
        (
            "Ink.app/Contents/MacOS/ink-application",
            "Ink.app/Contents/Resources/assets",
        ),
    ] {
        assert_eq!(
            buffer_path(Path::new(exe), &hash).unwrap(),
            Path::new(assets).join(&hash)
        );
        assert!(buffer_path(Path::new(exe), "../asset").is_err());
    }
}
