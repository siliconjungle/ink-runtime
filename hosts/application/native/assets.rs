use crate::{binding, manifest};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::BTreeMap;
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

fn external(entry: &Value, len: usize) -> Result<std::fs::File, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let path = buffer_path(&exe, entry["sha256"].as_str().ok_or("missing buffer hash")?)?;
    let file = std::fs::File::open(path).map_err(|e| format!("open asset buffer: {e}"))?;
    if file.metadata().map_err(|e| e.to_string())?.len() != len as u64 {
        return Err("asset length".into());
    }
    Ok(file)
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
    let mut file = external(entry, len)?;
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
    if binding::EXTERNAL_BUFFERS && entry(name, None)?["kind"] == "buffer" {
        return WordBuffer::open(name)?
            .initialize(&mut vec![0; UPLOAD_BYTES], |_, _| {})
            .map(drop);
    }
    verified(entry(name, None)?).map(drop)
}

pub const UPLOAD_BYTES: usize = 256 * 1024;

pub struct WordBuffer {
    entry: &'static Value,
    pub len: usize,
    file: Option<std::fs::File>,
}

impl WordBuffer {
    pub fn open(name: &str) -> Result<Self, String> {
        let entry = entry(name, Some("buffer"))?;
        let len = size(entry)?;
        if len == 0 || len % 4 != 0 {
            return Err("invalid word buffer".into());
        }
        let file = binding::EXTERNAL_BUFFERS
            .then(|| external(entry, len))
            .transpose()?;
        Ok(Self { entry, len, file })
    }

    /// Write only to a private, unsubmitted destination. The caller must
    /// discard it on error, including a mismatch in the very last block.
    pub fn initialize(
        self,
        scratch: &mut [u8],
        mut write: impl FnMut(usize, &[u8]),
    ) -> Result<u32, String> {
        if let Some(file) = self.file {
            return copy_verified(file, self.len, &self.entry["sha256"], scratch, write);
        }
        let data = verified(self.entry)?;
        write(0, &data);
        Ok(u32::from_le_bytes(data[..4].try_into().unwrap()))
    }
}

fn copy_verified(
    mut source: impl Read,
    len: usize,
    hash: &Value,
    scratch: &mut [u8],
    mut write: impl FnMut(usize, &[u8]),
) -> Result<u32, String> {
    if scratch.len() < 4 || len < 4 {
        return Err("invalid word buffer".into());
    }
    let mut digest = Sha256::new();
    let mut first = 0;
    for start in (0..len).step_by(scratch.len()) {
        let n = (len - start).min(scratch.len());
        let block = &mut scratch[..n];
        source.read_exact(block).map_err(|e| e.to_string())?;
        if start == 0 {
            first = u32::from_le_bytes(block[..4].try_into().unwrap());
        }
        digest.update(&*block);
        write(start, block);
    }
    if *hash != format!("{:x}", digest.finalize()) {
        return Err("asset integrity".into());
    }
    Ok(first)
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

#[derive(Default)]
pub struct BufferUse {
    pub index16: bool,
    pub packets: bool,
}

// Packet and index sources are pass inputs even if neither entry point
// references them. Merge uses across the selected and fallback frames so
// device recovery can select either without losing part of a packet.
fn frame_buffers(root: &Value) -> Result<BTreeMap<&str, BufferUse>, String> {
    let mut used = BTreeMap::<&str, BufferUse>::new();
    for frame in std::iter::once(root).chain(root.get("fallback")) {
        for pass in frame["passes"].as_array().unwrap() {
            for binding in pass["bindings"].as_array().unwrap() {
                if !matches!(binding["resource"].as_str(), Some("FloatTexture" | "UintTexture")) {
                    used.entry(binding["source"].as_str().unwrap()).or_default();
                }
            }
            let draw = &pass["draw"];
            if let Some(indices) = draw["index16"].as_str() {
                let packets = draw["packed_count"].as_str().ok_or("missing indexed draw packets")?;
                used.entry(indices).or_default().index16 = true;
                used.entry(packets).or_default().packets = true;
            }
        }
    }
    Ok(used)
}

pub fn buffers() -> Result<BTreeMap<&'static str, BufferUse>, String> {
    frame_buffers(&manifest()["frame"])
}

#[test]
fn indexed_inputs_include_unbound_sources_and_merge_fallback_roles() {
    let mut frame = serde_json::json!({
        "passes": [
            {"bindings": [], "draw": {"index16": "mesh", "packed_count": "rows"}},
            {"bindings": [
                {"resource": "ReadOnlyStorage", "source": "plain"},
                {"resource": "FloatTexture", "source": "image"}
            ], "draw": {"packed_count": "plain"}}
        ],
        "fallback": {"passes": [
            {"bindings": [], "draw": {"index16": "small", "packed_count": "mesh"}}
        ]}
    });
    let used = frame_buffers(&frame).unwrap();
    assert_eq!(used.len(), 4);
    assert!(used["mesh"].index16 && used["mesh"].packets);
    assert!(used["rows"].packets && !used["rows"].index16);
    assert!(used["small"].index16 && !used["small"].packets);
    assert!(!used["plain"].index16 && !used["plain"].packets);
    frame["passes"][0]["draw"]["packed_count"] = Value::Null;
    assert!(frame_buffers(&frame).is_err());
}

#[test]
fn buffer_upload_preserves_the_first_word_and_short_final_block() {
    let bytes: Vec<u8> = (1..=28).collect();
    for len in [4, 8, 12, 16, 20, 28] {
        let input = &bytes[..len];
        let hash = Value::from(format!("{:x}", Sha256::digest(input)));
        let mut output = Vec::new();
        let word = copy_verified(input, len, &hash, &mut [0; 8], |start, block| {
            assert_eq!(start, output.len());
            assert!(!block.is_empty() && block.len() <= 8);
            output.extend_from_slice(block);
        })
        .unwrap();
        assert_eq!(word, 0x04030201);
        assert_eq!(input, output);
    }
}

#[test]
fn buffer_upload_rejects_short_and_corrupted_inputs() {
    let bytes = [0x83; 20];
    let hash = Value::from(format!("{:x}", Sha256::digest(bytes)));
    let transfer = |input: &[u8]| copy_verified(input, bytes.len(), &hash, &mut [0; 8], |_, _| {});
    for last in [0, 4, 8, 16, 19] {
        assert!(transfer(&bytes[..last]).is_err());
    }
    for index in [0, 8, 19] {
        let mut changed = bytes;
        changed[index] ^= 0x80;
        assert_eq!(transfer(&changed).unwrap_err(), "asset integrity");
    }
    assert!(copy_verified(&bytes[..], bytes.len(), &hash, &mut [], |_, _| {}).is_err());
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
