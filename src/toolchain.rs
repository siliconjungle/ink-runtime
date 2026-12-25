//! Physical toolchain invocation belongs to execution orchestration.
use ink_core::LangResult;
use std::{path::Path, process::Command};
mod portable;
mod remap;
pub(crate) mod generated;
pub(crate) use portable::configure as portable_paths;
pub(crate) fn target_dir(
    project: &Path,
) -> LangResult<(std::path::PathBuf, Option<std::fs::File>)> {
    let local = || (project.join("target"), None);
    if let Some(path) = std::env::var_os("INK_COMPILED_TARGET_DIR").filter(|v| !v.is_empty()) {
        shared_target(path.into())
    } else if let Some(cache) = std::env::var_os("INK_BUILD_CACHE").filter(|v| !v.is_empty()) {
        let path = std::path::PathBuf::from(cache).join("cargo-v1");
        // An optional cache must not turn a working build into a failure.
        shared_target(path).or_else(|_| Ok(local()))
    } else {
        Ok(local())
    }
}

fn shared_target(
    path: std::path::PathBuf,
) -> LangResult<(std::path::PathBuf, Option<std::fs::File>)> {
    std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    let path = path.canonicalize().map_err(|e| e.to_string())?;
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path.join(".artifact-lock"))
        .map_err(|e| e.to_string())?;
    // Cargo's own lock ends before our copy. Retain a separate lock through
    // publication so another project with the same crate name cannot replace
    // the shared output between successful compilation and copying it.
    lock.lock().map_err(|e| e.to_string())?;
    Ok((path, Some(lock)))
}
/// Every wasm32 build enables 128-bit SIMD so vectorised loops use it. All
/// current engines support it (Chrome 91, Firefox 89, Safari 16.4, Node 16.4).
/// RUSTFLAGS in the environment still overrides this, as Cargo documents.
pub(crate) fn wasm_features(command: &mut Command) {
    command.arg("--config").arg(format!(
        "target.{}.rustflags=[\"-C\",\"target-feature=+simd128\"]",
        ink_lowering_wasm::RUST_TARGET
    ));
}
/// With INK_WASM_OPT naming binaryen's wasm-opt, optimise a built module in
/// place. Opt-in, so a module's bytes never depend on what happens to be
/// installed. Fails the build if wasm-opt does.
pub(crate) fn optimise_wasm(module: &Path) -> LangResult<()> {
    let Some(tool) = std::env::var_os("INK_WASM_OPT") else { return Ok(()) };
    let optimised = module.with_extension("opt.wasm");
    let result = Command::new(&tool)
        .args(["-O3", "--enable-simd", "--enable-bulk-memory", "--enable-multivalue", "--enable-mutable-globals",
            "--enable-nontrapping-float-to-int", "--enable-reference-types", "--enable-sign-ext"])
        .arg(module)
        .arg("-o")
        .arg(&optimised)
        .output()
        .map_err(|e| format!("INK_WASM_OPT: {e}"))?;
    if !result.status.success() {
        let _ = std::fs::remove_file(&optimised);
        return Err(format!("wasm-opt: {}", String::from_utf8_lossy(&result.stderr)));
    }
    std::fs::rename(&optimised, module).map_err(|e| e.to_string())
}
/// A target CPU for native builds, such as `x86-64-v3` or `native`. Names
/// only: the value is placed in Cargo configuration.
fn native_cpu(command: &mut Command, cpu: &str) -> LangResult<()> {
    if cpu.is_empty() || !cpu.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)) {
        return Err(format!("invalid --cpu {cpu:?}"));
    }
    command.arg("--config").arg(format!("build.rustflags=[\"-C\",\"target-cpu={cpu}\"]"));
    Ok(())
}
/// Compile a generated Rust CPU fallback project for a browser GPU bundle.
pub fn gpu_cpu_wasm(project: &Path, output: &Path) -> LangResult<()> {
    gpu_cpu_wasm_with_cargo(project, output, &std::env::var("INK_CARGO").unwrap_or_else(|_| "cargo".into()))
}
/// Use the same explicitly requested toolchain for every nested CPU fallback.
pub fn gpu_cpu_wasm_with_cargo(project: &Path, output: &Path, cargo: &str) -> LangResult<()> {
    let (target,_cache_guard)=target_dir(project)?;
    let mut command = Command::new(cargo);
    command
        .args([
            "build",
            "--release",
            "--lib",
            "--target",
            ink_lowering_wasm::RUST_TARGET,
            "--manifest-path",
        ])
        .arg(project.join("Cargo.toml"))
        .arg("--target-dir")
        .arg(&target);
    wasm_features(&mut command);
    portable_paths(&mut command, true, None)?;
    let result = command.output().map_err(|e| e.to_string())?;
    if !result.status.success() {
        return Err(String::from_utf8_lossy(&result.stderr).into_owned());
    }
    std::fs::copy(
        target.join("wasm32-unknown-unknown/release/ink_packed_cpu.wasm"),
        output,
    )
    .map_err(|e| e.to_string())?;
    optimise_wasm(output)
}
pub fn complete_program(dir: &Path, wasm: bool, output: &Path, cargo: &str) -> LangResult<()> {
    complete_program_for(dir, wasm, output, cargo, None)
}
/// complete_program, optionally for a given native target CPU.
pub fn complete_program_for(dir: &Path, wasm: bool, output: &Path, cargo: &str, cpu: Option<&str>) -> LangResult<()> {
    let (target,_cache_guard)=target_dir(dir)?;
    let mut command = Command::new(cargo);
    command
        .arg("build")
        .arg("--release")
        .arg("--manifest-path")
        .arg(dir.join("Cargo.toml"))
        .arg("--target-dir")
        .arg(&target);
    if wasm {
        command.args(["--lib", "--target", ink_lowering_wasm::RUST_TARGET]);
        wasm_features(&mut command);
        if cpu.is_some() {
            return Err("--cpu applies to native builds".into());
        }
    } else {
        command.arg("--bin").arg("compiled-state");
        if let Some(cpu) = cpu {
            native_cpu(&mut command, cpu)?;
        }
    }
    portable_paths(&mut command, wasm, (!wasm).then_some(dir))?;
    let result = command.output().map_err(|e| format!("{cargo}: {e}"))?;
    if !result.status.success() {
        return Err(String::from_utf8_lossy(&result.stderr).into_owned());
    }
    let source = if wasm {
        target.join("wasm32-unknown-unknown/release/compiled_state.wasm")
    } else {
        target.join(format!(
            "release/compiled-state{}",
            std::env::consts::EXE_SUFFIX
        ))
    };
    std::fs::copy(source, output).map_err(|e| e.to_string())?;
    if wasm {
        optimise_wasm(output)?;
    }
    Ok(())
}
