//! Headless hardware qualification for a trusted, generated application.
use super::*;
use crate::{
    load_trace,
    model::{Command, Model},
};
use sha2::{Digest, Sha256};
use std::{path::Path, time::Instant};

fn verify(info: &Value, expected: &str, hardware: bool) -> Result<(), String> {
    if !matches!(expected, "metal" | "dx12" | "vulkan")
        || !info["backend"]
            .as_str()
            .is_some_and(|x| x.eq_ignore_ascii_case(expected))
    {
        return Err(format!(
            "expected backend {expected}, got {}",
            info["backend"]
        ));
    }
    if hardware
        && !matches!(
            info["device_type"].as_str(),
            Some("DiscreteGpu" | "IntegratedGpu")
        )
    {
        return Err(format!("hardware check rejected {}", info["device_type"]));
    }
    Ok(())
}

pub fn run(backend: &str, file: &Path, hardware: bool) -> Result<(), String> {
    let inputs = load_trace(file)?;
    let mut model = Model::new(None)?;
    let mut r = Renderer::new(None)?;
    let info = r.info();
    verify(&info, backend, hardware)?;
    let mut rendered = 0;
    let mut seen = 0;
    let mut restart = None;
    let mut pixels = Sha256::new();
    for input in &inputs {
        let frame = model.step(input, |_| Ok(()))?;
        seen += 1;
        r.requests(&frame.events, frame.present)?;
        for c in &frame.commands {
            r.render_command(c)?;
        }
        r.submit_for_replay(frame.present, rendered == 1 && frame.present)?;
        if frame.present {
            let image = r.pixels()?;
            if image.is_empty() {
                return Err("empty image".into());
            }
            pixels.update(&image);
            rendered += 1;
            if rendered == 2 {
                let before = model.checkpoint()?;
                r.finish()?;
                let start = Instant::now();
                // Require the existing driver's loss notification to fire before
                // rebuilding, otherwise the check could pass by rebuilding twice.
                r.host.device.destroy();
                while !r.host.lost.load(Ordering::Acquire) {
                    let _ = r.host.device.poll(wgpu::PollType::Poll);
                    if start.elapsed() > Duration::from_secs(5) {
                        return Err("missing device loss notification".into());
                    }
                    std::thread::sleep(Duration::from_millis(1));
                }
                if r.host.check().is_ok() {
                    return Err("lost device accepted".into());
                }
                r.recover()?;
                let new_info = r.info();
                verify(&new_info, backend, hardware)?;
                r.submit(true)?;
                if image != r.pixels()? || before != model.checkpoint()? {
                    return Err("recreated device changed pixels or model".into());
                }
                restart = Some(start.elapsed().as_micros());
            }
        }
        if matches!(frame.commands.last(), Some(Command::Quit)) {
            break;
        }
    }
    if rendered < 3 {
        return Err("GPU check requires at least three presented frames".into());
    }
    r.finish()?;
    println!(
        "{}",
        json!({"format":"ink-gpu-check-v1","os":std::env::consts::OS,
       "architecture":std::env::consts::ARCH,"fixture":crate::manifest()["id"],
       "core":crate::manifest()["core_sha256"],"backend":info["backend"],"device_type":info["device_type"],
       "required_hardware":hardware,"steps":seen,"presented":rendered,"forced_loss":true,"notification":true,
       "rebuild_and_redraw_us":restart,"pixels_sha256":format!("{:x}",pixels.finalize()),
       "snapshot_sha256":format!("{:x}",Sha256::digest(model.checkpoint()?))})
    );
    Ok(())
}

#[test]
fn hardware_rejects_mismatched_or_software_adapters() {
    let real = json!({"backend":"Dx12","device_type":"DiscreteGpu"});
    assert!(verify(&real, "dx12", true).is_ok());
    assert!(verify(&real, "vulkan", true).is_err());
    for kind in ["Other", "Cpu", "VirtualGpu", ""] {
        let soft = json!({"backend":"Vulkan","device_type":kind});
        assert!(verify(&soft, "vulkan", true).is_err());
        assert!(verify(&soft, "vulkan", false).is_ok());
    }
}
