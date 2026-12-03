use ink_core::{core::CheckedModule,syntax};
use std::{fs,process::Command};

#[test]
fn generated_gpu_host_is_standalone_inside_an_unrelated_cargo_workspace(){
    let parent=std::env::temp_dir().join(format!("ink-generated-workspace-{}",std::process::id()));
    fs::create_dir_all(&parent).unwrap();
    fs::write(parent.join("Cargo.toml"),"[workspace]\nmembers=[]\n").unwrap();
    let module=CheckedModule::from_source(syntax::parse("module nested_export;fn increment(values:List<u32>)->List<u32>{return values.map(fn(value)=>value+1);}").unwrap()).unwrap();
    let output=parent.join("generated");ink_runtime::emit_gpu(module.program(),&output).unwrap();
    let native=output.join("native");
    let cargo=std::env::var("INK_CARGO").unwrap_or_else(|_|env!("CARGO").into());
    let result=Command::new(cargo).args(["metadata","--offline","--locked","--no-deps","--format-version","1","--manifest-path"]).arg(native.join("Cargo.toml")).output().unwrap();
    assert!(result.status.success(),"{}",String::from_utf8_lossy(&result.stderr));
    let metadata:serde_json::Value=serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(fs::canonicalize(metadata["workspace_root"].as_str().unwrap()).unwrap(),fs::canonicalize(native).unwrap());
    assert_eq!(metadata["packages"][0]["name"],"ink-gpu-program");
    fs::remove_dir_all(parent).unwrap();
}
