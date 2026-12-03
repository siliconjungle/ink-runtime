//! Measurement identity for literal GPU implementations. Not proof authority.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

pub(crate) fn gpu_identity(manifest: &Value, shaders: &BTreeMap<String, String>) -> String {
    // The target-owned manifest includes every physical field, not a whitelist
    // that could silently omit a future dispatch/layout/resource capability.
    let bytes = serde_json::to_vec(&json!(["ink-gpu-implementation-v1", manifest, shaders])).unwrap();
    format!("{:x}", Sha256::digest(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn prices_bind_shader_bytes_and_metadata_only_changes() {
        let manifest = json!({"functions":[{"name":"f","graph":{"nodes":[{"shader":"a","dispatch":[1,1,1]}]},"layout":{"stride":4}}],"shaders":{"a":"claimed-hash"}});
        let shaders = BTreeMap::from([("a".into(), "@compute fn main() {}".into())]);
        let original = gpu_identity(&manifest, &shaders);
        assert_eq!(original, gpu_identity(&manifest.clone(), &shaders.clone()));
        let mut changed = shaders.clone(); changed.get_mut("a").unwrap().push('\n');
        assert_ne!(original, gpu_identity(&manifest, &changed));
        for replacement in [
            json!({"nodes":[{"shader":"a","dispatch":[2,1,1]}]}),
            json!({"nodes":[{"shader":"a","dispatch":[1,1,1]},{"shader":"a","dispatch":[1,1,1]}]}),
        ] {
            let mut changed=manifest.clone();changed["functions"][0]["graph"]=replacement;
            assert_ne!(original,gpu_identity(&changed,&shaders));
        }
        let mut changed=manifest.clone();changed["functions"][0]["layout"]["stride"]=json!(8);
        assert_ne!(original,gpu_identity(&changed,&shaders));
        let mut changed=manifest.clone();changed["future_resource_setting"]=json!(32);
        assert_ne!(original,gpu_identity(&changed,&shaders));
    }
}
