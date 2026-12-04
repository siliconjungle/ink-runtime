//! Bounded assembly of independently emitted immutable library instances.
use ink_core::LangResult;
use ink_lowering_js::LibraryEmission;
use serde_json::{json,Value};
use std::{collections::{BTreeMap,BTreeSet},fs,path::Path,sync::Arc};

pub fn emit_javascript_libraries(libraries:&[(String,Arc<LibraryEmission>)],directory:&Path)->LangResult<Value>{
    if libraries.is_empty()||libraries.len()>32 {return Err("immutable library bundle budget".into());}
    let mut names=BTreeSet::new();let mut pending=vec![];
    for (name,library) in libraries {
        if name.is_empty()||name.len()>128||!names.insert(name) {return Err("immutable library bundle name".into());}
        pending.push(library.clone());
    }
    let mut instances=BTreeSet::new();
    let mut artifacts=BTreeMap::<String,Arc<LibraryEmission>>::new();
    let mut bytes=0usize;
    while let Some(library)=pending.pop(){
        if !instances.insert(Arc::as_ptr(&library) as usize){continue;}
        if instances.len()>64 {return Err("immutable library instance budget".into());}
        let name=library.filename();
        if !name.starts_with("ink-library-")||!name.ends_with(".mjs")||!name.bytes().all(|c|c.is_ascii_alphanumeric()||c==b'-'||c==b'.'){
            return Err("invalid immutable library artifact filename".into());
        }
        if let Some(old)=artifacts.get(name){
            if old.emission().javascript!=library.emission().javascript||old.checked().bytes()?!=library.checked().bytes()? {
                return Err("immutable library artifact name collision".into());
            }
        }else{
            bytes=bytes.checked_add(library.emission().javascript.len()).ok_or("immutable library byte budget")?;
            if bytes>8_000_000||artifacts.len()>=32{return Err("immutable library byte/count budget".into());}
            artifacts.insert(name.into(),library.clone());
        }
        pending.extend(library.dependencies().iter().cloned());
    }
    // Compute all dependency heights, including shared paths reached later.
    let mut heights=BTreeMap::new();
    while heights.len()<artifacts.len(){
        let ready=artifacts.iter().find(|(name,library)|!heights.contains_key(name.as_str())&&library.dependencies().iter().all(|d|heights.contains_key(d.filename())))
            .ok_or("immutable library dependency cycle")?;
        let height=1+ready.1.dependencies().iter().map(|d|heights[d.filename()]).max().unwrap_or(0usize);
        if height>16{return Err("immutable library dependency depth budget".into());}
        heights.insert(ready.0.clone(),height);
    }
    fs::create_dir_all(directory).map_err(|e|e.to_string())?;
    let mut files=vec![];
    for (name,library) in &artifacts {
        fs::write(directory.join(name),&library.emission().javascript).map_err(|e|e.to_string())?;
        let metadata=serde_json::to_vec_pretty(&library.emission().manifest).map_err(|e|e.to_string())?;
        fs::write(directory.join(format!("{name}.plan.json")),&metadata).map_err(|e|e.to_string())?;
        files.push(json!({"path":name,"bytes":library.emission().javascript.len(),"metadata_bytes":metadata.len(),
            "source":library.checked().identity()?,"implementation":library.emission().manifest["javascript_sha256"]}));
    }
    let mut entry=String::new();let mut exports=vec![];
    for (index,(name,library)) in libraries.iter().enumerate(){
        entry+=&format!("import * as library{index} from {};\n",serde_json::to_string(&format!("./{}",library.filename())).map_err(|e|e.to_string())?);
        exports.push(format!("[{},library{index}]",serde_json::to_string(name).map_err(|e|e.to_string())?));
    }
    entry+=&format!("export const libraries=Object.freeze(Object.fromEntries([{}]));\n",exports.join(","));
    fs::write(directory.join("entry.mjs"),&entry).map_err(|e|e.to_string())?;
    let manifest=json!({"schema":1,"kind":"ink-immutable-library-bundle-v1","libraries":libraries.iter().map(|(name,library)|json!({"name":name,"path":library.filename()})).collect::<Vec<_>>(),
        "files":files,"entry_bytes":entry.len(),"scope":"Checked source policy correspondence; fixed private capture policies; generated codecs, JS emission and execution remain trusted; no profitability authority"});
    fs::write(directory.join("manifest.json"),serde_json::to_vec_pretty(&manifest).map_err(|e|e.to_string())?).map_err(|e|e.to_string())?;
    Ok(manifest)
}
