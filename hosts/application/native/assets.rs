use crate::{binding, manifest};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub fn bytes(name: &str, kind: Option<&str>) -> Result<&'static [u8], String> {
    let entry = manifest()["assets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["name"] == name && kind.is_none_or(|k| e["kind"] == k))
        .ok_or_else(|| format!("unknown application asset {name}"))?;
    let hash = entry["sha256"].as_str().unwrap();
    let bytes = binding::FILES
        .iter()
        .find(|(h, _)| *h == hash)
        .ok_or("missing asset")?
        .1;
    Ok(bytes)
}
pub fn verify(name: &str) -> Result<(), String> {
    let data = bytes(name, None)?;
    let hash = format!("{:x}", Sha256::digest(data));
    if !manifest()["assets"]
        .as_array()
        .unwrap()
        .iter()
        .any(|a| a["name"] == name && a["sha256"] == hash)
    {
        return Err("asset integrity".into());
    }
    Ok(())
}

pub fn stream(value: &Value) -> Result<Vec<u8>, String> {
    let name = value["asset"].as_str().ok_or("expected asset")?;
    let data = bytes(name, None)?;
    let offset = value["offset"].as_u64().ok_or("invalid offset")? as usize;
    let n = value["length"].as_u64().ok_or("invalid length")? as usize;
    if n == 0 || n > 262144 || offset > data.len() || n > data.len() - offset {
        return Err("invalid asset range".into());
    }
    let entry = manifest()["assets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["name"] == name)
        .unwrap();
    for i in offset / 65536..=(offset + n - 1) / 65536 {
        let part = &data[i * 65536..((i + 1) * 65536).min(data.len())];
        if entry["chunks"][i] != format!("{:x}", Sha256::digest(part)) {
            return Err("asset chunk integrity".into());
        }
    }
    Ok(data[offset..offset + n].to_vec())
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
        verify(name)?;
        let words = bytes(name, Some("buffer"))?
            .chunks_exact(4)
            .map(|b| u32::from_le_bytes(b.try_into().unwrap()))
            .collect();
        buffers.insert(name.to_owned(), words);
    }
    Ok(buffers)
}
