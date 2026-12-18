//! Stable compiler-generated diagnostic paths in portable Rust artifacts.
//! Shared by the CLI's bundled guest build and generated project builds.
//! This file is also compiled standalone by the build script.
use std::path::{Path, PathBuf};

fn add(
    roots: &mut Vec<(PathBuf, &'static str)>,
    path: &Path,
    label: &'static str,
) -> Result<(), String> {
    let path = std::path::absolute(path).map_err(|e| format!("resolve build path: {e}"))?;
    for p in [Some(path.clone()), path.canonicalize().ok()]
        .into_iter()
        .flatten()
    {
        if p.parent().is_some() && !roots.iter().any(|(other, _)| other == &p) {
            roots.push((p, label));
        }
    }
    Ok(())
}

pub(super) fn flags(checkout: Option<&Path>, target: Option<&Path>) -> Result<Vec<String>, String> {
    let mut roots = Vec::new();
    if let Some(root) = checkout {
        add(&mut roots, root, "/ink")?;
    }
    if let Some(cargo) = std::env::var_os("CARGO_HOME").filter(|s| !s.is_empty()) {
        add(&mut roots, Path::new(&cargo), "/cargo")?;
    }
    if let Some(home) = std::env::home_dir() {
        add(&mut roots, &home.join(".cargo"), "/cargo")?;
    }
    if let Some(dir) = target {
        add(&mut roots, dir, "/target")?;
    }
    // rustc uses the last matching prefix. More specific paths win even
    // when the cache or build directory lives under the source tree.
    roots.sort_by_key(|(p, _)| p.components().count());
    roots
        .into_iter()
        .map(|(p, to)| {
            let from = p
                .to_str()
                .ok_or("build directory must be UTF-8 for path remapping")?;
            if from.contains('\x1f') {
                return Err("build directory contains Cargo's rustflags separator".into());
            }
            Ok(format!("--remap-path-prefix={from}={to}"))
        })
        .collect()
}
