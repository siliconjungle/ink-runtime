use ink_core::{core::CheckedModule,laws,optimisation,planning,registry,syntax};
use ink_runtime::ComputeLimits;
use serde_json::Value;
use std::{collections::BTreeMap,fs,path::Path};
fn source(mixed:bool)->String {
    let mut s=String::from("module Capacity;fn leaf(x:f32)->f32{let y=x*1.25;return y+0.5;}");
    let mut previous="leaf".to_string();
    for i in 0..6 {let next=format!("layer{i}");s+=&format!("fn {next}(x:f32)->f32{{return {previous}({previous}(x));}}");previous=next;}
    if mixed {s+="state Counter:u32=0;change increment()->u32 reads(Counter) writes(Counter){Counter=Counter+1;return Counter;}query current()->u32 reads(Counter){return Counter;}";}
    s
}
fn manifest(path:&Path)->Value{serde_json::from_slice(&fs::read(path.join("manifest.json")).unwrap()).unwrap()}
fn bundle(path:&Path)->std::path::PathBuf {
    let m=manifest(path);
    if m["runtime_abi"]=="ink-module-v1" {
        let f=m["functions"].as_array().unwrap().iter().find(|f|f["name"]=="layer5").unwrap();
        assert_eq!(f["gpu"],true);path.join(f["bundle"].as_str().unwrap())
    }else{path.to_path_buf()}
}
fn inventory(path:&Path)->BTreeMap<String,Vec<u8>> {
    fn walk(base:&Path,p:&Path,out:&mut BTreeMap<String,Vec<u8>>) {
        for entry in fs::read_dir(p).unwrap(){let p=entry.unwrap().path();if p.is_dir(){walk(base,&p,out)}else{out.insert(p.strip_prefix(base).unwrap().to_str().unwrap().into(),fs::read(p).unwrap());}}
    }
    let mut out=BTreeMap::new();walk(path,path,&mut out);out
}
fn selected(m:&CheckedModule)->optimisation::CheckedSelection {
    let knowledge=registry::from_catalogue(&laws::Catalogue{schema:1,semantics:laws::SEMANTICS.into(),roots:vec![],objects:Default::default()}).unwrap();
    optimisation::check(m,&optimisation::Package{schema:1,semantics:optimisation::SEMANTICS.into(),input_core_sha256:m.identity().unwrap(),knowledge,applications:vec![],action_replacement:None,contract_refinement:None}).unwrap()
}
fn planned(m:&CheckedModule)->planning::CheckedPlan {
    planning::check(m,&planning::Package{schema:1,semantics:planning::SEMANTICS.into(),input_core_sha256:m.identity().unwrap(),steps:vec![]}).unwrap()
}
#[test]
fn capacity_reaches_pure_and_complete_selected_and_planned_device_entries() {
    let root=std::env::temp_dir().join(format!("ink-compute-limits-{}",std::process::id()));
    let limit=ComputeLimits{max_grouped_scalar_float_ops:Some(64)};
    for mixed in [false,true] {
        let module=CheckedModule::from_source(syntax::parse(&source(mixed)).unwrap()).unwrap();
        let selected=selected(&module);let planned=planned(&module);
        for mode in ["source","selected","planned","module"] {
            let base=root.join(format!("{mixed}-{mode}"));
            for variant in ["default","none","bounded"] {
                let dir=base.join(variant);let limits=if variant=="bounded"{limit}else{ComputeLimits::default()};
                match (mode,variant) {
                    ("source","default")=>ink_runtime::emit_gpu(module.program(),&dir),
                    ("source",_)=>ink_runtime::emit_gpu_with_limits(module.program(),&dir,limits),
                    ("selected","default")=>ink_runtime::emit_selected(&selected,&dir),
                    ("selected",_)=>ink_runtime::emit_selected_with_limits(&selected,&dir,limits),
                    ("planned","default")=>ink_runtime::emit_planned(&planned,&dir),
                    ("planned",_)=>ink_runtime::emit_planned_with_limits(&planned,&dir,limits),
                    ("module","default")=>ink_runtime::module::emit(&module,&dir),
                    ("module",_)=>ink_runtime::module::emit_with_limits(&module,&dir,limits),
                    _=>unreachable!(),
                }.unwrap();
            }
            assert_eq!(inventory(&base.join("default")),inventory(&base.join("none")),"{mixed} {mode}");
            let a=bundle(&base.join("default"));let b=bundle(&base.join("bounded"));
            let ma=manifest(&a);let mb=manifest(&b);
            for key in ["core_sha256","cpu_rust_sha256","javascript_sha256","runtime_host_sha256"]{assert_eq!(ma[key],mb[key],"{mixed} {mode} {key}");}
            assert_ne!(ma["gpu_implementation_sha256"],mb["gpu_implementation_sha256"]);
            let nodes=|m:&Value|m["functions"].as_array().unwrap().iter().find(|f|f["name"]=="layer5").unwrap()["graph"]["nodes"].as_array().unwrap().len();
            assert_eq!(nodes(&ma),1);assert!(nodes(&mb)>1);
            assert_eq!(fs::read(a.join("program.mjs")).unwrap(),fs::read(b.join("program.mjs")).unwrap());
            assert_eq!(fs::read(a.join("cpu/src/lib.rs")).unwrap(),fs::read(b.join("cpu/src/lib.rs")).unwrap());
            if mixed {assert_eq!(fs::read(base.join("default/program.mjs")).unwrap(),fs::read(base.join("bounded/program.mjs")).unwrap());}
        }
    }
    fs::remove_dir_all(root).unwrap();
}
#[test]
fn invalid_capacity_is_not_swallowed_by_complete_module_fallback() {
    let module=CheckedModule::from_source(syntax::parse(&source(true)).unwrap()).unwrap();
    let dir=std::env::temp_dir().join(format!("ink-invalid-capacity-{}",std::process::id()));assert!(!dir.exists());
    let zero=ComputeLimits{max_grouped_scalar_float_ops:Some(0)};
    let selected=selected(&module);let planned=planned(&module);
    for result in [ink_runtime::emit_gpu_with_limits(module.program(),&dir,zero),ink_runtime::emit_selected_with_limits(&selected,&dir,zero),ink_runtime::emit_planned_with_limits(&planned,&dir,zero),ink_runtime::module::emit_with_limits(&module,&dir,zero),ink_runtime::module::emit_selected_with_limits(&selected,&dir,zero),ink_runtime::module::emit_planned_with_limits(&planned,&dir,zero)] {
        assert!(result.err().unwrap().contains("positive"));assert!(!dir.exists());
    }
}

#[test]
fn routed_source_and_checked_plans_preserve_scalar_output_and_validate_limits() {
    use ink_core::source_routing::{self,Stage,ValueRef};
    let module=CheckedModule::from_source(syntax::parse("module RoutedCapacity;fn first(xs:List<u32>)->u32{return sum(xs);}fn second(x:u32)->u32{return x*2;}fn entry(xs:List<u32>)->u32{return second(first(xs));}").unwrap()).unwrap();
    let package=source_routing::Package{schema:1,semantics:source_routing::SEMANTICS.into(),input_core_sha256:module.identity().unwrap(),entry:"entry".into(),stages:vec![Stage{id:"a".into(),function:"first".into(),backend:"gpu".into(),domain:"gpu".into(),arguments:vec![ValueRef::Input(0)]},Stage{id:"b".into(),function:"second".into(),backend:"rust".into(),domain:"cpu".into(),arguments:vec![ValueRef::Stage("a".into())]}],output:ValueRef::Stage("b".into())};
    let route=source_routing::check(&module,&package).unwrap();
    let plan=planning::check(&module,&planning::Package{schema:1,semantics:planning::SEMANTICS.into(),input_core_sha256:module.identity().unwrap(),steps:vec![planning::Step::Routing(planning::Route{package,equivalence:None})]}).unwrap();
    let root=std::env::temp_dir().join(format!("ink-routed-capacity-{}",std::process::id()));
    for planned in [false,true] {
        let output=root.join(if planned{"planned"}else{"source"});let baseline=output.join("default");let bounded=output.join("bounded");
        if planned {ink_runtime::emit_routed_planned(&plan,&baseline).unwrap();ink_runtime::emit_routed_planned_with_limits(&plan,&bounded,ComputeLimits{max_grouped_scalar_float_ops:Some(1)}).unwrap();}
        else {ink_runtime::emit_routed(&route,&baseline).unwrap();ink_runtime::emit_routed_with_limits(&route,&bounded,ComputeLimits{max_grouped_scalar_float_ops:Some(1)}).unwrap();}
        assert_eq!(inventory(&baseline),inventory(&bounded));
    }
    let zero=ComputeLimits{max_grouped_scalar_float_ops:Some(0)};
    let invalid=root.join("invalid");
    assert!(ink_runtime::emit_routed_with_limits(&route,&invalid,zero).err().unwrap().contains("positive"));
    assert!(ink_runtime::emit_routed_planned_with_limits(&plan,&invalid,zero).err().unwrap().contains("positive"));assert!(!invalid.exists());
    fs::remove_dir_all(root).unwrap();
}
