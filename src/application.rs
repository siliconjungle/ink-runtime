//! Static trusted application hosts. Both virtual machines and the native state
//! producer use the same public sum layout and acknowledge committed events.
use super::{put, toolchain};
use ink_core::LangResult;
use std::{fs, path::Path, process::Command};
#[path = "../hosts/application/native/pcm.rs"]
mod pcm;
pub fn validate_audio(bytes: &[u8]) -> LangResult<()> {
    pcm::read(bytes).map(|_| ())
}

pub fn emit_web(web: &Path) -> LangResult<()> {
    macro_rules! copy {($($name:literal),*)=>{$(put(web,$name,include_str!(concat!("../hosts/application/web/",$name)))?;)*}}
    copy!(
        "index.html",
        "application.mjs",
        "frame-report.mjs",
        "model-host.mjs",
        "platform.mjs",
        "gamepad.mjs",
        "assets.mjs",
        "device.mjs",
        "queue.mjs",
        "gl.mjs"
    );
    Ok(())
}

fn build(
    project: &Path, cargo: &str, wasm: bool, output: &Path,
    libraries: usize, embedded: &[&str],
) -> LangResult<()> {
    let (target, lock) = toolchain::target_dir(project)?;
    let input = if lock.is_some() {
        let shape = if wasm { "app-wasm" } else { "app-native" };
        toolchain::generated::project(project, &target, shape, libraries, embedded)
    } else {
        project.to_owned()
    };
    let mut cmd = Command::new(cargo);
    cmd.args(["build", "--release", "--locked", "--manifest-path"])
        .arg(input.join("Cargo.toml"))
        .arg("--target-dir")
        .arg(&target);
    if wasm {
        cmd.args(["--lib", "--target", "wasm32-unknown-unknown"]);
        toolchain::wasm_features(&mut cmd);
    } else {
        cmd.args(["--bin", "ink-application"]);
    }
    toolchain::portable_paths(&mut cmd, wasm, None)?;
    let result = cmd
        .output()
        .map_err(|e| format!("application toolchain {cargo}: {e}"))?;
    if !result.status.success() {
        return Err(String::from_utf8_lossy(&result.stderr).into_owned());
    }
    let file = if wasm {
        target.join("wasm32-unknown-unknown/release/compiled_state.wasm")
    } else {
        target.join(format!(
            "release/ink-application{}",
            std::env::consts::EXE_SUFFIX
        ))
    };
    fs::copy(file, output).map_err(|e| e.to_string())?;
    if wasm {
        toolchain::optimise_wasm(output)?;
    }
    if lock.is_none() {
        fs::remove_dir_all(target).map_err(|e| e.to_string())?;
    }
    Ok(())
}
pub fn emit_wasm(project: &Path, web: &Path, cargo: &str) -> LangResult<()> {
    put(
        project,
        "Cargo.lock",
        include_str!("../hosts/application/wasm.lock"),
    )?;
    put(web, "state-wasm.mjs", super::STATE_WASM_HOST)?;
    build(project, cargo, true, &web.join("model.wasm"), 0, &[])
}
pub fn emit_native(out: &Path, step: &str, timed: bool, cargo: &str) -> LangResult<()> {
    emit_native_with_buffers(out, step, timed, cargo, false)
}

/// Keep large immutable graphics buffers out of rustc. A portable installation
/// contains bin/ and assets/ together. The macOS bundle carries its own copy.
pub fn emit_native_with_buffers(
    out: &Path,
    step: &str,
    timed: bool,
    cargo: &str,
    external_buffers: bool,
) -> LangResult<()> {
    native_package(out, step, timed, cargo, external_buffers, &[])
}

/// Materialize a statically linked application and its local Rust dependencies.
/// Only helper libraries are split. State and actions remain private to the root.
pub fn emit_typed_native(
    out: &Path,
    step: &str,
    timed: bool,
    cargo: &str,
    mut model: ink_lowering_rust::native_app::Project,
) -> LangResult<()> {
    let project = out.join("native");
    fs::create_dir_all(project.join("src")).map_err(|e| format!("create native sources: {e}"))?;
    super::emit_initial_state(&project, None)?;
    model.source.push_str(super::INITIAL_STATE_INCLUDE);
    put(&project, "src/lib.rs", model.source)?;
    native_package(out, step, timed, cargo, true, &model.libraries)
}

fn write_crates(
    project: &Path,
    libraries: &[ink_lowering_rust::native_app::Library],
) -> LangResult<()> {
    use std::fmt::Write;
    let manifest = include_str!("../hosts/application/native/Cargo.template.toml");
    let lock = include_str!("../hosts/application/native/Cargo.lock");
    if libraries.is_empty() {
        put(project, "Cargo.toml", manifest)?;
        return put(project, "Cargo.lock", lock);
    }
    let mut names = std::collections::BTreeSet::new();
    let mut paths = String::new();
    let mut entries = String::new();
    let mut local = String::new();
    for (i, library) in libraries.iter().enumerate() {
        let name = &library.name;
        let expected = if i == 0 {
            "inkdata".into()
        } else {
            format!("inkbatch{}", i - 1)
        };
        if name != &expected || library.dependencies.iter().any(|d| !names.contains(d)) {
            return Err("invalid native application library graph".into());
        }
        names.insert(name.clone());
        let mut toml=format!("[package]\nname={name:?}\nversion=\"0.1.0\"\nedition=\"2021\"\npublish=false\n[lib]\npath=\"lib.rs\"\n[dependencies]\n");
        let mut deps = library.dependencies.clone();
        for dep in &deps {
            writeln!(toml, "{dep}={{path=\"../{dep}\"}}").unwrap();
        }
        if i == 0 {
            // Use the same exact versions and features as the root project.
            for dep in ["num-bigint", "serde_json", "sha2"] {
                let declaration = manifest
                    .lines()
                    .find(|line| {
                        line.split_once('=')
                            .is_some_and(|(key, _)| key.trim() == dep)
                    })
                    .ok_or("missing native data dependency")?;
                writeln!(toml, "{declaration}").unwrap();
                deps.push(dep.to_owned());
            }
        }
        writeln!(paths, "{name}={{path=\"{name}\"}}").unwrap();
        writeln!(local, " {name:?},").unwrap();
        writeln!(
            entries,
            "\n[[package]]\nname = {name:?}\nversion = \"0.1.0\"\ndependencies = ["
        )
        .unwrap();
        deps.sort();
        for d in deps {
            writeln!(entries, " {d:?},").unwrap();
        }
        entries.push_str("]\n");
        let dir = project.join(name);
        fs::create_dir_all(&dir).map_err(|e| format!("create native library {name}: {e}"))?;
        put(&dir, "Cargo.toml", toml)?;
        put(&dir, "lib.rs", &library.source)?;
    }
    let marker = "[dependencies]\n";
    let root = "name = \"compiled-state\"\nversion = \"0.1.0\"\ndependencies = [\n";
    if manifest.matches(marker).count() != 1 || lock.matches(root).count() != 1 {
        return Err("native application dependency template mismatch".into());
    }
    put(
        project,
        "Cargo.toml",
        manifest.replacen(marker, &format!("{marker}{paths}"), 1),
    )?;
    put(
        project,
        "Cargo.lock",
        lock.replacen(root, &format!("{root}{local}"), 1) + &entries,
    )
}

fn native_package(
    out: &Path,
    step: &str,
    timed: bool,
    cargo: &str,
    external_buffers: bool,
    libraries: &[ink_lowering_rust::native_app::Library],
) -> LangResult<()> {
    if step.is_empty() || !step.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return Err("invalid application step name".into());
    }
    let project = out.join("native");
    let src = project.join("src");
    let bin = out.join("bin");
    fs::create_dir(&bin).map_err(|e| e.to_string())?;
    macro_rules! copy {($($name:literal),*)=>{$(put(&src,$name,include_str!(concat!("../hosts/application/native/",$name)))?;)*}}
    copy!(
        "main.rs",
        "model.rs",
        "gpu.rs",
        "input.rs",
        "storage.rs",
        "pcm.rs",
        "audio.rs",
        "audio_check.rs",
        "controller_check.rs",
        "gpu_check.rs",
        "desktop.rs",
        "assets.rs"
    );
    for name in ["render.rs", "schema.rs", "frame.json", "shader.wgsl"] {
        fs::copy(out.join("render").join(name), src.join(name)).map_err(|e| e.to_string())?;
    }
    write_crates(&project, libraries)?;
    let descriptor = fs::read(out.join("app.json")).map_err(|e| e.to_string())?;
    let data: serde_json::Value = serde_json::from_slice(&descriptor).map_err(|e| e.to_string())?;
    let mut assets = format!(
        "pub const EXTERNAL_BUFFERS:bool={external_buffers};\npub const FILES:&[(&str,&[u8])]=&[\n"
    );
    let mut buffers = std::collections::BTreeSet::new();
    let mut embedded = Vec::new();
    for asset in data["assets"].as_array().ok_or("invalid assets")? {
        let hash = asset["sha256"].as_str().ok_or("invalid asset")?;
        if hash.len() != 64 || !hash.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err("invalid asset sha256".into());
        }
        if external_buffers && asset["kind"] == "buffer" {
            buffers.insert(hash);
            continue;
        }
        embedded.push(hash);
        assets.push_str(&format!(
            "({hash:?},include_bytes!(\"../../assets/{hash}\")),\n"
        ));
    }
    let input = if timed { "TimedInput" } else { "Input" };
    assets.push_str(&format!("];\npub const TIMED:bool={timed};\nuse compiled_state::ink_types::m_Ink::m_Application as app;
pub fn invoke(model:&mut compiled_state::State,sequence:u32,dt:f32,events:&[serde_json::Value])->Result<compiled_state::Outcome<app::l_Output>,String>{{
let input=app::l_{input}{{l_sequence:sequence,l_dt:dt,l_events:events.iter().map(compiled_state::Wire::from_json).collect::<Result<Vec<_>,_>>()?}};
model.invoke_l_{step}(input)
}}\n"));
    put(&src, "binding.rs", assets)?;
    let exe = bin.join(format!("ink-application{}", std::env::consts::EXE_SUFFIX));
    build(&project, cargo, false, &exe, libraries.len(), &embedded)?;
    if cfg!(target_os = "macos") {
        let id = data["id"].as_str().ok_or("invalid id")?;
        if !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return Err("invalid application identifier".into());
        }
        let package = bin.join("Ink.app");
        let contents = package.join("Contents");
        let dir = contents.join("MacOS");
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        fs::copy(&exe, dir.join("ink-application")).map_err(|e| e.to_string())?;
        if !buffers.is_empty() {
            let resources = contents.join("Resources/assets");
            fs::create_dir_all(&resources).map_err(|e| e.to_string())?;
            for hash in buffers {
                fs::copy(out.join("assets").join(hash), resources.join(hash))
                    .map_err(|e| format!("copy application buffer {hash}: {e}"))?;
            }
        }
        put(
            &contents,
            "Info.plist",
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>{id}</string>
<key>CFBundleExecutable</key><string>ink-application</string>
<key>CFBundleName</key><string>Ink</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>"#
            ),
        )?;
        let status = Command::new("codesign")
            .args(["--force", "--sign", "-"])
            .arg(package)
            .status()
            .map_err(|e| e.to_string())?;
        if !status.success() {
            return Err("failed to sign local application".into());
        }
    }
    Ok(())
}

/// The optional typed upload transport uses the existing Wasm registry and the
/// state action's compiler-supplied Rust entry. It grants no dynamic code access.
pub fn word_uploads(project: &Path, step: &str) -> LangResult<()> {
    web_step(project, step, true)
}

/// Emit a single bounded application entry point for the chosen response
/// transport. The serialized request can contain a full local storage load.
pub fn web_step(project: &Path, step: &str, words: bool) -> LangResult<()> {
    use std::io::Write;
    if step.is_empty() || !step.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return Err("invalid application step".into());
    }
    let template = if words {
        include_str!("../hosts/application/wasm-words.rs.in")
    } else {
        include_str!("../hosts/application/wasm-json.rs.in")
    };
    let adapter = template.replace("INK_APPLICATION_STEP", step);
    let mut file = fs::OpenOptions::new()
        .append(true)
        .open(project.join("src/lib.rs"))
        .map_err(|e| e.to_string())?;
    writeln!(file, "{adapter}").map_err(|e| e.to_string())
}
