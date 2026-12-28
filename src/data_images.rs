//! Complete bundle assembly for explicitly checked finite data images.
use std::{fs, path::Path};
use ink_core::{core::CheckedModule, data_images::CheckedImages, LangResult};
use ink_lowering_js::{Emission, MetadataEncoding};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub fn emit_javascript_data_images(module: &CheckedModule, images: &CheckedImages, output: &Path) -> LangResult<(Emission, Value)> {
    emit_javascript_data_images_with_metadata(module, images, output, MetadataEncoding::Literal)
}

pub fn emit_javascript_data_images_with_metadata(
    module: &CheckedModule,
    images: &CheckedImages,
    output: &Path,
    encoding: MetadataEncoding,
) -> LangResult<(Emission, Value)> {
    let bundle = ink_lowering_js::lower_data_images_with_metadata(module, images, encoding)?;
    let directory = output.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    fs::create_dir_all(directory).map_err(|e| e.to_string())?;
    let mut files = vec![];
    for (name, emission) in &bundle.providers {
        // Provider names are literal lowerer outputs; reject any unexpected
        // path rather than interpreting it as a host destination capability.
        if Path::new(name).components().count() != 1 || !name.starts_with("ink-data-image-") || !name.ends_with(".mjs") {
            return Err("invalid data image provider filename".into());
        }
        let metadata = serde_json::to_vec_pretty(&emission.manifest).map_err(|e| e.to_string())?;
        for (path, bytes) in [(name.clone(), emission.javascript.as_bytes()), (format!("{name}.plan.json"), metadata.as_slice())] {
            fs::write(directory.join(&path), bytes).map_err(|e| e.to_string())?;
            files.push(json!({"path":path,"bytes":bytes.len(),"sha256":format!("{:x}",Sha256::digest(bytes))}));
        }
    }
    fs::write(output, &bundle.program.javascript).map_err(|e| e.to_string())?;
    let receipt = json!({"schema":1,"kind":"ink-exact-data-images-v1","source":module.identity()?,
        "providers":files,"scope":"Complete finite reference comparison; generated JavaScript and host execution remain trusted. Include main module and every sidecar in artifact costs."});
    Ok((bundle.program, receipt))
}
