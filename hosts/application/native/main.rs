mod assets;
mod audio;
mod binding;
mod desktop;
mod gpu;
mod input;
mod model;
mod pcm;
mod render;
mod storage;

use gpu::Renderer;
use model::{Command, Input, Model};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, io::Read, path::Path, process::ExitCode, sync::OnceLock, time::Instant};
fn manifest() -> &'static Value {
    static MANIFEST: OnceLock<Value> = OnceLock::new();
    MANIFEST.get_or_init(|| {
        serde_json::from_str(include_str!("../../app.json"))
            .expect("compiler application descriptor")
    })
}
fn load_trace(file: &Path) -> Result<Vec<Input>, String> {
    let mut bytes = vec![];
    let limit = 16 * 1024 * 1024;
    fs::File::open(file)
        .and_then(|f| f.take(limit + 1).read_to_end(&mut bytes))
        .map_err(|e| e.to_string())?;
    if bytes.len() > limit as usize {
        return Err("oversized application trace".into());
    }
    let inputs: Vec<Input> = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    if inputs.is_empty() || inputs.len() > 100_000 {
        return Err("expected 1 to 100000 inputs".into());
    }
    Ok(inputs)
}
fn replay(file: &Path, out: &Path, graphics: bool, recover: bool) -> Result<(), String> {
    let inputs = load_trace(file)?;
    let mut state = Model::new(None)?;
    let mut renderer = graphics.then(|| Renderer::new(None)).transpose()?;
    fs::create_dir(out).map_err(|e| format!("expected a fresh replay directory: {e}"))?;
    let mut frames = vec![];
    let mut pixels = vec![];
    let mut recovered = false;
    for (i, input) in inputs.iter().enumerate() {
        let frame = state.step(input, |_| Ok(()))?;
        if let Some(r) = &mut renderer {
            for effect in &frame.commands {
                if let Command::Upload(name, values) = effect {
                    r.upload(name, values)?;
                }
            }
            r.submit(frame.present)?;
            if frame.present {
                let bytes = r.pixels()?;
                let path = format!("frame-{i:06}.rgba");
                fs::write(out.join(&path), &bytes).map_err(|e| e.to_string())?;
                pixels.push(
                    json!({"step":i,"path":path,"sha256":format!("{:x}",Sha256::digest(&bytes))}),
                );
                if recover && !recovered && (i > 0 || inputs.len() == 1) {
                    let before = state.checkpoint()?;
                    r.simulate_loss()?;
                    r.submit(true)?;
                    if r.pixels()? != bytes || state.checkpoint()? != before {
                        return Err("device recreation changed replay".into());
                    }
                    recovered = true;
                }
            }
        }
        frames.push(frame.json());
        if matches!(frame.commands.last(), Some(Command::Quit)) {
            break;
        }
    }
    if recover && !recovered {
        return Err("recovery test requires a presented frame".into());
    }
    let snapshot = state.checkpoint()?;
    let digest = format!("{:x}", Sha256::digest(&snapshot));
    let summary = json!({"schema":1,"adapter":renderer.as_ref().map(Renderer::info),"recovered":recovered,"steps":frames.len(),"snapshot_sha256":digest});
    fs::write(out.join("model.snapshot"), snapshot).map_err(|e| e.to_string())?;
    fs::write(
        out.join("replay.json"),
        serde_json::to_vec(&json!({"summary":summary,"frames":frames,"pixels":pixels}))
            .map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    println!("{summary}");
    Ok(())
}
fn benchmark(file: &Path, count: usize, graphics: bool) -> Result<(), String> {
    let inputs = load_trace(file)?;
    if !(10..=100_000).contains(&count) {
        return Err("benchmark needs 10 to 100000 frames".into());
    }
    let start = Instant::now();
    let mut state = Model::new(None)?;
    let mut renderer = graphics.then(|| Renderer::new(None)).transpose()?;
    let init = start.elapsed().as_secs_f64() * 1e3;
    let mut samples = Vec::with_capacity(count);
    let mut measured = Instant::now();
    for i in 0..count + 32 {
        if i == 32 {
            if let Some(r) = &mut renderer {
                r.finish()?;
            }
            measured = Instant::now();
        }
        let a = Instant::now();
        let mut packet = inputs[i % inputs.len()].clone();
        packet.sequence = i as u32;
        let frame = state.step(&packet, |_| Ok(()))?;
        if matches!(frame.commands.last(), Some(Command::Quit)) {
            return Err("benchmark trace must not quit".into());
        }
        if let Some(r) = &mut renderer {
            for cmd in &frame.commands {
                if let Command::Upload(name, words) = cmd {
                    r.upload(name, words)?;
                }
            }
            r.submit(frame.present)?;
        }
        std::hint::black_box(&frame);
        if i >= 32 {
            samples.push(a.elapsed().as_secs_f64() * 1e3);
        }
    }
    if let Some(r) = &mut renderer {
        r.finish()?;
    }
    let elapsed = measured.elapsed().as_secs_f64() * 1e3;
    samples.sort_by(f64::total_cmp);
    let digest = format!("{:x}", Sha256::digest(state.checkpoint()?));
    println!(
        "{}",
        json!({"schema":1,"init_ms":init,"adapter":renderer.as_ref().map(Renderer::info),"frames":count,"elapsed_ms":elapsed,
        "fixture":manifest()["id"],"core":manifest()["core_sha256"],"shader":manifest()["shader_sha256"],
        "throughput_ms":elapsed/count as f64,"p50_ms":samples[count/2],"p95_ms":samples[count*95/100],
        "p99_ms":samples[count*99/100],"max_ms":samples[count-1],"final_state":digest})
    );
    Ok(())
}
fn run() -> Result<(), String> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    match args.as_slice(){
        []=>desktop::run(None),
        #[cfg(feature="application-proof")]
        [mode] if mode=="--check-audio"=>audio::check::run(),
        #[cfg(feature="application-proof")]
        [mode,ms] if matches!(mode.as_str(),"--check-controller"|"--check-controller-motion"|"--check-controller-fixture")=>
            input::check::run(ms.parse().map_err(|_|"expected milliseconds")?,mode!="--check-controller",mode=="--check-controller-fixture"),
        #[cfg(feature="application-proof")]
        [mode,backend,file] if matches!(mode.as_str(),"--check-gpu"|"--check-gpu-any")=>
            gpu::check::run(backend,Path::new(file),mode=="--check-gpu"),
        [mode,file] if mode=="--window-check"=>desktop::run(Some(load_trace(Path::new(file))?)),
        [mode,file,out] if matches!(mode.as_str(),"--replay"|"--replay-model"|"--replay-recovery")=>replay(Path::new(file),Path::new(out),mode!="--replay-model",mode=="--replay-recovery"),
        [mode,file,n] if matches!(mode.as_str(),"--benchmark"|"--benchmark-model")=>benchmark(Path::new(file),n.parse().map_err(|_|"expected frame count")?,mode=="--benchmark"),
        _=>Err("expected no arguments, --replay[-model|-recovery] TRACE FRESH_OUTPUT, or --benchmark[-model] TRACE FRAMES".into())
    }
}
fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("Ink application: {e}");
            ExitCode::FAILURE
        }
    }
}
