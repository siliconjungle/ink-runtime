use ink_core::{core::CheckedModule,syntax};
use serde_json::{json,Value};
use std::fs;
#[path="../hosts/native/backend.rs"]
#[allow(dead_code)]
mod native_backend;
#[test]
fn emitted_scalar_and_packed_hosts_bind_physical_identity() {
    let root=std::env::temp_dir().join(format!("ink-physical-identity-{}",std::process::id()));
    for (name,source) in [
        ("scalar","module scalar;fn total(xs:List<u32>)->u32{return sum(xs);}"),
        ("packed","module packed;fn inc(xs:List<f32>)->List<f32>{return xs.map(fn(x)=>x+1.0);}"),
    ] {
        let checked=CheckedModule::from_source(syntax::parse(source).unwrap()).unwrap();
        let dir=root.join(name);ink_runtime::emit_gpu(checked.program(),&dir).unwrap();
        let m:Value=serde_json::from_slice(&fs::read(dir.join("manifest.json")).unwrap()).unwrap();
        for field in ["gpu_implementation_sha256","runtime_host_sha256"] {
            assert_eq!(m[field].as_str().unwrap().len(),64,"{name} {field}");
        }
        let scope=native_backend::profile_scope(&m,"inc");
        let expected=json!(["ink-complete-call-v3",m["core_sha256"],m["cpu_rust_sha256"],m["javascript_sha256"],m["runtime_host_sha256"],m["gpu_implementation_sha256"],"inc"]).to_string();
        assert_eq!(scope,json!(expected));
        for invalid in [Value::Null,json!(""),json!("a".repeat(63)),json!("A".repeat(64)),json!("g".repeat(64))] {
            let mut changed=m.clone();changed["gpu_implementation_sha256"]=invalid;
            assert!(native_backend::profile_scope(&changed,"inc").is_null());
        }
    }
    fs::remove_dir_all(root).unwrap();
}
