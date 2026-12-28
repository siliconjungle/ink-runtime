//! Complete module assembly. Each eligible acyclic pure closure can use the
//! packed GPU adapter; values and effects outside that ABI use complete hosts.
use ink_core::{core::CheckedModule, syntax::*, LangResult};
use ink_lowering_rust::state_native::{self, TableStorage};
use serde_json::json;
use std::{fs, path::Path};
fn closure(p: &Program, name: &str) -> LangResult<CheckedModule> {
    if p.contracts.precondition_checks.contains_key(name) {
        return Err("contract precondition ingress uses the complete host".into());
    }
    let dependencies = ink_core::analysis::function_dependencies(p, name, 100000)?;
    let names = dependencies.functions;
    let types = dependencies.named_types;
    let mut sub = p.clone();
    sub.functions.retain(|f| names.contains(&f.name));
    sub.records.retain(|n, _| types.contains(n));
    sub.ids.retain(|n| types.contains(n));
    sub.enums.retain(|n, _| types.contains(n));
    sub.states.clear();
    sub.frozen.clear();
    sub.actions.clear();
    sub.keeps.clear();
    sub.events.clear();
    sub.rules.clear();
    // The complete module was checked before extracting this literal closure.
    // Internal calls already have checked caller obligations.
    sub.contracts=Default::default();
    if p.termination.measures.keys().any(|name| names.contains(name)) {
        return Err("authored recursive measures execute on the complete CPU host".into());
    }
    // This closure contains none of the measured definitions. Their exact-source
    // evidence is inapplicable to a different module and grants no device scope.
    sub.termination=Default::default();
    CheckedModule::from_source(sub)
}
fn gpu_entry_eligible(entry: &serde_json::Value) -> bool {
    entry["shader"].is_string() || entry["graph"].is_object() || entry["gpu"].is_object()
}

pub fn emit(module: &CheckedModule, dir: &Path) -> LangResult<()> {
    emit_with_limits(module, dir, super::ComputeLimits::default())
}
pub fn emit_with_limits(module: &CheckedModule, dir: &Path, limits: super::ComputeLimits) -> LangResult<()> {
    limits.validate()?;
    emit_checked(module, None, None, dir, limits)
}
pub fn emit_selected(selected: &ink_core::optimisation::CheckedSelection, dir: &Path) -> LangResult<()> {
    emit_selected_with_limits(selected, dir, super::ComputeLimits::default())
}
pub fn emit_selected_with_limits(selected: &ink_core::optimisation::CheckedSelection, dir: &Path, limits: super::ComputeLimits) -> LangResult<()> {
    limits.validate()?;
    super::remove_c_artifacts(dir)?;
    emit_checked(selected.module(), Some(selected), None, dir, limits)
}
pub fn emit_planned(plan: &ink_core::planning::CheckedPlan, dir: &Path) -> LangResult<()> {
    emit_planned_with_limits(plan, dir, super::ComputeLimits::default())
}
pub fn emit_planned_with_limits(plan: &ink_core::planning::CheckedPlan, dir: &Path, limits: super::ComputeLimits) -> LangResult<()> {
    limits.validate()?;
    plan.require_record_elision_capability(false)?;
    plan.require_source_storage_capability(false,false)?;
    emit_checked(plan.module(), None, Some(plan), dir, limits)
}
fn emit_checked(
    module: &CheckedModule,
    selected: Option<&ink_core::optimisation::CheckedSelection>,
    plan:Option<&ink_core::planning::CheckedPlan>,
    dir: &Path, limits: super::ComputeLimits,
) -> LangResult<()> {
    let p = module.program();
    fs::create_dir_all(dir.join("native/src")).map_err(|e| e.to_string())?;
    let cpu = dir.join("cpu");
    // This package imports the module through its ES interface. Keep the
    // standalone source format independently selectable for text consumers.
    let encoding = ink_lowering_js::MetadataEncoding::Parsed;
    let js = if let Some(plan) = plan {
        super::emit_rust_project(&state_native::project_planned(plan)?, &cpu)?;
        ink_lowering_js::lower_planned_with_metadata(plan, encoding)?
    } else if let Some(selected) = selected {
        super::emit_rust_project(&state_native::project_selected(selected, TableStorage::Ordered)?, &cpu)?;
        ink_lowering_js::lower_selected_with_metadata(selected, encoding)?
    } else {
        super::emit_rust_project(&state_native::project_checked(module, TableStorage::Ordered)?, &cpu)?;
        ink_lowering_js::lower_with_metadata(module, encoding)?
    };
    super::put(dir, "program.mjs", js.javascript)?;
    super::put(dir, "state-wasm.mjs", super::STATE_WASM_HOST)?;
    super::emit_durable_hosts(dir)?;
    super::put(dir, "ink-gpu.mjs", include_str!("../hosts/ink-module.mjs"))?;
    let mut functions = vec![];
    let mut mods = String::new();
    let mut cases = String::new();
    
    let mut fields = String::new();
    let mut init = String::new();
    for (i, f) in p.functions.iter().enumerate() {
        let folder = format!("gpu/f{i}");
        let result = closure(p,&f.name).and_then(|sub|{
            super::assemble_entry(&sub,&dir.join(&folder),None,None,Some(&f.name),limits)?;
            super::put(&dir.join(&folder),"core.json",sub.bytes()?)
        });
        let capability = match result {
            Ok(()) => {
                let manifest: serde_json::Value = serde_json::from_slice(
                    &fs::read(dir.join(&folder).join("manifest.json"))
                        .map_err(|e| e.to_string())?,
                )
                .map_err(|e| e.to_string())?;
                let entry = manifest["functions"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|e| e["name"] == f.name)
                    .unwrap();
                let eligible = gpu_entry_eligible(entry);
                if eligible {
                    fields.push_str(&format!("part{i}:part{i}::Engine,"));
                    init.push_str(&format!("part{i}:part{i}::Engine::new(),"));
                    mods.push_str(&format!(
                        "#[path=\"../../{folder}/native/src/lib.rs\"] mod part{i};\n"
                    ));
                    cases.push_str(&format!("{:?}=>{{if let Some(options)=options{{self.part{i}.configure_selection(options.clone())?;}}self.part{i}.call(name,args,part{i}::Backend::parse(backend)?) }},\n",f.name));
                    json!({"name":f.name,"bundle":format!("{folder}/"),"gpu":true,"strategy":manifest["collection_strategy"],"fallback_reason":null})
                } else {
                    json!({"name":f.name,"gpu":false,"fallback_reason":entry["fallback_reason"]})
                }
            }
            Err(reason) => json!({"name":f.name,"gpu":false,"fallback_reason":reason}),
        };
        functions.push(capability);
    }
    let mut manifest = json!({"schema":3,"runtime_abi":"ink-module-v1","core_sha256":module.identity()?,"core_semantics":module.semantics(),"functions":functions,"actions":p.actions.iter().map(|a|json!({"name":a.name,"gpu":false,"fallback_reason":"transactional state, domain errors and ordered event publication execute on the host"})).collect::<Vec<_>>(),"javascript":null,"cpu":"cpu/compiled_state.wasm","trust":"literal source closures, target emission, host adapters, runtimes and toolchains remain trusted; capability is not a proof or profitability claim"});
    manifest["javascript"] = js.manifest;
    if let Some(selected) = selected {
        manifest["selection"] =
            serde_json::to_value(selected.evidence()).map_err(|e| e.to_string())?;
    }
    super::put(
        dir,
        "manifest.json",
        serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?,
    )?;
    let abi_dependency = include_str!("../hosts/native/Cargo.toml")
        .lines()
        .find(|line| line.starts_with("ink-abi ="))
        .ok_or("missing shared native ABI dependency")?;
    super::put(dir,"native/Cargo.toml","[package]\nname=\"ink-module-program\"\nversion=\"0.1.0\"\nedition=\"2021\"\nautolib=false\n[dependencies]\nnum-bigint=\"=0.4.8\"\nsha2=\"=0.10.9\"\ncompiled-state={path=\"../cpu\"}\nwgpu=\"=30.0.1\"\npollster=\"0.4\"\nserde_json={version=\"1\",features=[\"float_roundtrip\"]}\n[workspace]\n".replace("[dependencies]\n",&format!("[dependencies]\n{abi_dependency}\n")))?;
    // Retain the pinned dependency graph for offline stateful host builds,
    // including versions Cargo may no longer select for a fresh resolution.
    super::put(dir, "native/Cargo.lock", include_str!("../hosts/native/module.Cargo.lock"))?;
    let code=format!("{mods}\nstruct GpuEngines{{{fields}}}impl GpuEngines{{fn new()->Self{{Self{{{init}}}}} fn call(&mut self,name:&str,args:&serde_json::Value,backend:&str,options:Option<&serde_json::Value>)->Result<serde_json::Value,String>{{match name{{{cases}_=>Err(\"CPU-only function\".into())}}}}}}\n{}",include_str!("../hosts/native/module-main.rs"));
    super::put(dir, "native/src/state-cli.rs", super::NATIVE_STATE_CLI)?;
    super::put(dir, "native/src/main.rs", code)
}

#[cfg(test)]
mod tests {
    use super::gpu_entry_eligible;
    use serde_json::json;
    #[test]
    fn closure_retains_transitive_owned_types_and_enum_constants() {
        let p=ink_core::syntax::parse("module closure_types;record Item{value:u32,}record Work{items:Buffer<Item>,}enum E{A,B,}fn f(work:Work)->Bool{return E.A!=E.B;}").unwrap();
        let checked=super::closure(&p,"f").unwrap();
        assert!(checked.program().records.contains_key("Item"));
        assert!(checked.program().enums.contains_key("E"));
    }
    #[test]
    fn lexical_record_receivers_do_not_retain_unrelated_global_types() {
        let p=ink_core::syntax::parse("module shadows;record Alias{items:List<f64>,}record Point{x:f32,}fn f(Alias:Point)->f32{return Alias.x;}").unwrap();
        let checked=super::closure(&p,"f").unwrap();
        assert!(checked.program().records.contains_key("Point"));
        assert!(!checked.program().records.contains_key("Alias"));
        let emission=ink_lowering_gpu::compute::lower(&checked).unwrap();
        assert!(emission.manifest["functions"][0]["fallback_reason"].is_null());
    }
    #[test]
    fn graph_only_gpu_entries_are_eligible_in_mixed_modules() {
        assert!(gpu_entry_eligible(
            &json!({"shader":null,"graph_required":true,"graph":{"nodes":[{"shader":"fold.wgsl"}]}})
        ));
        assert!(gpu_entry_eligible(
            &json!({"shader":"map.wgsl","graph":null})
        ));
        assert!(!gpu_entry_eligible(
            &json!({"shader":null,"graph":null,"fallback_reason":"unsupported carrier"})
        ));
        assert!(gpu_entry_eligible(
            &json!({"gpu":{"aggregate":"sum","list_param":0,"stages":[]}})
        ));
        assert!(!gpu_entry_eligible(&json!({})));
    }
}
