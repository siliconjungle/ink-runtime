use ink_core::{core::CheckedModule,syntax};
use std::{fs,process::Command};
#[test]
fn complete_module_native_workspace_resolves_its_embedded_lock_without_changes(){
 let root=std::env::temp_dir().join(format!("ink-module-lock-{}",std::process::id()));
 let module=CheckedModule::from_source(syntax::parse("module locked_module;state Count:u32=0;query current()->u32 reads(Count){return Count;}").unwrap()).unwrap();
 ink_runtime::module::emit(&module,&root).unwrap();
 let native=root.join("native");let before=fs::read(native.join("Cargo.lock")).unwrap();
 let cargo=std::env::var("INK_CARGO").unwrap_or_else(|_|env!("CARGO").into());
 let result=Command::new(cargo).args(["metadata","--locked","--format-version","1","--manifest-path"]).arg(native.join("Cargo.toml")).output().unwrap();
 assert!(result.status.success(),"{}",String::from_utf8_lossy(&result.stderr));
 assert_eq!(fs::read(native.join("Cargo.lock")).unwrap(),before);
 fs::remove_dir_all(root).unwrap();
}
