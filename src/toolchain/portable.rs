use super::remap;
use ink_core::LangResult;
use std::{env, ffi::OsString, path::Path, process::Command};

fn append(flags: &[String], encoded: Option<OsString>, plain: Option<OsString>) -> OsString {
    let mut merged = encoded.unwrap_or_else(|| {
        plain
            .unwrap_or_default()
            .to_string_lossy()
            .split(' ')
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\x1f")
            .into()
    });
    for flag in flags {
        if !merged.is_empty() {
            merged.push("\x1f");
        }
        merged.push(flag);
    }
    merged
}

/// A native program also links its local Rust library. Rust can expand
/// cross-crate panic sites to absolute locations in the generated project.
/// Share one output parent across sibling builds to preserve Cargo's cache.
pub(crate) fn configure(
    command: &mut Command,
    wasm: bool,
    native_program: Option<&Path>,
) -> LangResult<()> {
    let project = native_program
        .map(std::path::absolute)
        .transpose()
        .map_err(|e| e.to_string())?;
    let parent = project
        .as_deref()
        .map(|p| p.parent().filter(|d| d.parent().is_some()).unwrap_or(p));
    let flags = remap::flags(parent, None)?;
    if flags.is_empty() {
        return Ok(());
    }
    let encoded = env::var_os("CARGO_ENCODED_RUSTFLAGS");
    let plain = env::var_os("RUSTFLAGS");
    if encoded.is_some() || plain.is_some() {
        command.env("CARGO_ENCODED_RUSTFLAGS", append(&flags, encoded, plain));
        command.env_remove("RUSTFLAGS");
    } else {
        // Append to Cargo's existing array, preserving the requested CPU or
        // wasm SIMD option. An explicit RUSTFLAGS above still takes precedence.
        let table = if wasm {
            format!("target.{}", ink_lowering_wasm::RUST_TARGET)
        } else {
            "build".into()
        };
        let args = serde_json::to_string(&flags).map_err(|e| e.to_string())?;
        command
            .arg("--config")
            .arg(format!("{table}.rustflags={args}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn existing_flags_survive_remapping_with_cargo_precedence() {
        let path = "--remap-path-prefix=/path with space/a=b=/cargo";
        let suffix = [path.to_string()];
        let r = append(&suffix, None, Some("-C  opt-level=1".into()));
        assert_eq!(r, OsString::from(format!("-C\x1fopt-level=1\x1f{path}")));
        let e = append(&suffix, Some("-L\x1f/a b".into()), Some("ignored".into()));
        assert_eq!(e, OsString::from(format!("-L\x1f/a b\x1f{path}")));
        assert_eq!(
            append(&suffix, Some("".into()), Some("ignored".into())),
            path
        );
    }
}
