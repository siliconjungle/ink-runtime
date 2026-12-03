// One mode parser shared by scalar and compute native hosts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Backend {
    Auto,
    Cpu,
    Gpu,
    GpuRequired,
}
impl Backend {
    pub fn parse(s: &str) -> Result<Self, String> {
        match s {
            "auto" => Ok(Self::Auto),
            "cpu" => Ok(Self::Cpu),
            "gpu" => Ok(Self::Gpu),
            "gpu-required" => Ok(Self::GpuRequired),
            _ => Err("backend must be auto, cpu, gpu or gpu-required".into()),
        }
    }
}

// Keep this tuple identical to browser profileScope. Missing compiled physical
// identity cannot match a measured profile; explicit backend selection remains.
pub fn profile_scope(manifest: &serde_json::Value, entry: &str) -> serde_json::Value {
    let gpu = match manifest["gpu_implementation_sha256"].as_str() {
        Some(gpu) if gpu.len() == 64 && gpu.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) => gpu,
        _ => return serde_json::Value::Null,
    };
    serde_json::json!(["ink-complete-call-v3", manifest["core_sha256"],
        manifest["cpu_rust_sha256"], manifest["javascript_sha256"],
        manifest["runtime_host_sha256"], gpu, entry]).to_string().into()
}
