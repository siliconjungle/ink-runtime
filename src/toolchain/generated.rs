//! Immutable generated Rust inputs for successive builds under an explicit
//! Cargo target directory. Cargo still validates its own fingerprints, lock,
//! compiler, dependencies, target and flags. Nothing here caches an executable.
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
};

/// Keep exactly one previous generation for each project shape. The caller
/// holds target_dir's artifact lock through staging, Cargo and publication.
/// Only regular files from the NEW project determine the compilation inputs.
/// Copies stay independent of the app the user receives.
pub(crate) struct Workspace {
    root: PathBuf,
    same: usize,
    changed: usize,
}

fn regular(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
}

fn directory(path: &Path) -> io::Result<()> {
    match fs::create_dir(path) {
        Ok(()) => Ok(()),
        Err(e)
            if e.kind() == io::ErrorKind::AlreadyExists && fs::symlink_metadata(path)?.is_dir() =>
        {
            Ok(())
        }
        Err(e) => Err(e),
    }
}

// Embedded files may be large. Keep memory bounded even on the legacy
// native path, which compiles buffer assets into the binary.
fn same_contents(a: &Path, b: &Path) -> io::Result<bool> {
    let mut a = fs::File::open(a)?;
    let mut b = fs::File::open(b)?;
    let mut left = vec![0u8; 64 * 1024];
    let mut right = vec![0u8; 64 * 1024];
    loop {
        let n = a.read(&mut left)?;
        if n == 0 {
            return Ok(b.read(&mut right)? == 0);
        }
        b.read_exact(&mut right[..n])?;
        if left[..n] != right[..n] {
            return Ok(false);
        }
    }
}

impl Workspace {
    fn copy(&mut self, src: &Path, dst: &Path, prev: &Path) -> io::Result<()> {
        if !regular(src) {
            return Err(io::Error::other("unexpected generated input"));
        }
        if regular(prev)
            && fs::metadata(prev)?.len() == fs::metadata(src)?.len()
            && same_contents(src, prev)?
            && fs::hard_link(prev, dst).is_ok()
        {
            self.same += 1;
        } else {
            // Write changed files with a fresh mtime, including reversions
            // where the requested source predates the last build.
            io::copy(&mut fs::File::open(src)?, &mut fs::File::create_new(dst)?)?;
            self.changed += 1;
        }
        Ok(())
    }

    fn tree(&mut self, src: &Path, dst: &Path, prev: &Path) -> io::Result<()> {
        if !fs::symlink_metadata(src)?.is_dir() {
            return Err(io::Error::other("unexpected input directory"));
        }
        fs::create_dir(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            let name = entry.file_name();
            let to = dst.join(&name);
            let old = prev.join(&name);
            if entry.file_type()?.is_dir() {
                self.tree(&entry.path(), &to, &old)?;
            } else {
                self.copy(&entry.path(), &to, &old)?;
            }
        }
        Ok(())
    }

    fn prepare(
        project: &Path,
        target: &Path,
        shape: &str,
        library_count: usize,
        embedded: &[&str],
    ) -> io::Result<Self> {
        let project = &fs::canonicalize(project)?;
        let parent = fs::canonicalize(target)?.join(".ink-generated-v1");
        if parent.starts_with(project) || project.starts_with(&parent) {
            return Err(io::Error::other("cache overlaps the generated sources"));
        }
        directory(&parent)?;
        let root = parent.join(shape);
        directory(&root)?;
        let mark = root.join(".ink-cache");
        let stamp = b"ink/generated-rust-1\n";
        if fs::read_dir(&root)?.next().is_none() {
            fs::write(&mark, stamp)?;
        }
        if !regular(&mark) || fs::read(&mark)? != stamp {
            return Err(io::Error::other("unrecognized workspace format"));
        }
        let prev = root.join("current");
        let next = root.join("incoming");
        if prev.try_exists()? && !fs::symlink_metadata(&prev)?.is_dir() {
            return Err(io::Error::other("unexpected generated project path"));
        }
        // Both directories are private, disposable compiler output. A crash
        // during the previous copy cannot supply any new inputs to this one.
        if next.try_exists()? {
            if !fs::symlink_metadata(&next)?.is_dir() {
                return Err(io::Error::other("unexpected staging path"));
            }
            fs::remove_dir_all(&next)?;
        }
        fs::create_dir(&next)?;
        let mut work = Self {
            root: prev.join("project"),
            same: 0,
            changed: 0,
        };
        let dst = next.join("project");
        fs::create_dir(&dst)?;
        for name in ["Cargo.toml", "Cargo.lock", "build.rs"] {
            let path = project.join(name);
            if path.try_exists()? {
                work.copy(&path, &dst.join(name), &prev.join("project").join(name))?;
            }
        }
        work.tree(
            &project.join("src"),
            &dst.join("src"),
            &prev.join("project/src"),
        )?;
        for n in 0..library_count {
            let name = if n == 0 {
                "inkdata".to_owned()
            } else {
                format!("inkbatch{}", n - 1)
            };
            work.tree(
                &project.join(&name),
                &dst.join(&name),
                &prev.join("project").join(&name),
            )?;
        }
        if shape == "app-native" {
            let app = project
                .parent()
                .ok_or_else(|| io::Error::other("missing app root"))?;
            work.copy(
                &app.join("app.json"),
                &next.join("app.json"),
                &prev.join("app.json"),
            )?;
            fs::create_dir(next.join("assets"))?;
            for hash in embedded {
                if hash.len() != 64 || !hash.bytes().all(|c| c.is_ascii_hexdigit()) {
                    return Err(io::Error::other("invalid embedded asset name"));
                }
                let file = Path::new("assets").join(hash);
                if !next.join(&file).exists() {
                    work.copy(&app.join(&file), &next.join(&file), &prev.join(&file))?;
                }
            }
        }
        if prev.try_exists()? {
            fs::remove_dir_all(&prev)?;
        }
        fs::rename(next, prev)?;
        Ok(work)
    }
}

/// Caching is optional. Failures while staging, including read-only storage,
/// just use the freshly generated source tree. Compilation failures propagate.
pub(crate) fn project(
    project: &Path,
    target: &Path,
    shape: &str,
    libraries: usize,
    embedded: &[&str],
) -> PathBuf {
    if !std::env::var_os("INK_BUILD_CACHE").is_some_and(|v| !v.is_empty()) {
        return project.to_owned();
    }
    let log = std::env::var_os("INK_BUILD_CACHE_LOG").is_some_and(|v| !v.is_empty());
    match Workspace::prepare(project, target, shape, libraries, embedded) {
        Ok(w) => {
            if log {
                eprintln!(
                    "ink build cache: {shape} Rust inputs: {} unchanged, {} written",
                    w.same, w.changed
                );
            }
            w.root
        }
        Err(e) => {
            if log {
                eprintln!("ink build cache: using generated {shape} inputs directly ({e})");
            }
            project.to_owned()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let path = std::env::temp_dir().join(format!(
                "ink-immutable-{}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed),
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn app(root: &Path, name: &str) -> PathBuf {
        let project = root.join(name);
        fs::create_dir_all(project.join("src")).unwrap();
        for file in [
            "Cargo.toml",
            "Cargo.lock",
            "build.rs",
            "src/lib.rs",
            "src/shader.wgsl",
        ] {
            fs::write(project.join(file), file).unwrap();
        }
        project
    }

    #[test]
    fn preserves_only_byte_identical_files_and_discards_retired_sources() {
        let temp = Temp::new();
        let root = &temp.0;
        let first = app(root, "first");
        let second = app(root, "second");
        let target = root.join("target");
        fs::create_dir(&target).unwrap();
        fs::write(root.join("app.json"), "app").unwrap();
        fs::create_dir(root.join("assets")).unwrap();
        let music = "a".repeat(64);
        let gpu = "b".repeat(64);
        fs::write(root.join("assets").join(&music), b"embedded").unwrap();
        fs::write(root.join("assets").join(&gpu), b"external").unwrap();
        for dir in ["inkdata", "inkbatch0"] {
            fs::create_dir(first.join(dir)).unwrap();
            fs::write(first.join(dir).join("lib.rs"), dir).unwrap();
        }
        let initial =
            Workspace::prepare(&first, &target, "app-native", 2, &[&music, &music]).unwrap();
        assert_eq!((initial.same, initial.changed), (0, 9));
        let assets = initial.root.parent().unwrap().join("assets");
        assert!(!assets.join(&gpu).exists());
        assert_eq!(fs::read(assets.join(&music)).unwrap(), b"embedded");
        // Editing the returned package cannot mutate the compiler input.
        fs::write(first.join("src/lib.rs"), "evil").unwrap();
        let saved = initial.root.join("src/lib.rs");
        assert_eq!(fs::read(&saved).unwrap(), b"src/lib.rs");
        let prior = fs::metadata(&saved).unwrap();
        fs::write(second.join("src/shader.wgsl"), "SRC/SHADER.WGSL").unwrap();
        let update = Workspace::prepare(&second, &target, "app-native", 0, &[]).unwrap();
        assert_eq!(initial.root, update.root);
        assert_eq!((update.same, update.changed), (5, 1));
        assert_eq!(
            fs::metadata(&saved).unwrap().modified().unwrap(),
            prior.modified().unwrap()
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(fs::metadata(&saved).unwrap().ino(), prior.ino());
        }
        assert!(!update.root.join("inkbatch0").exists());
        assert!(!assets.join(&music).exists());
        assert_eq!(
            fs::read(update.root.join("src/shader.wgsl")).unwrap(),
            b"SRC/SHADER.WGSL"
        );
        fs::write(&saved, "SRC/LIB.RS").unwrap();
        let repaired = Workspace::prepare(&second, &target, "app-native", 0, &[]).unwrap();
        assert_eq!(repaired.changed, 1);
        assert_eq!(fs::read(&saved).unwrap(), b"src/lib.rs");
    }

    #[test]
    fn incomplete_staging_and_unrelated_directories_do_not_replace_a_project() {
        let temp = Temp::new();
        let root = &temp.0;
        let first = app(root, "app");
        let target = root.join("target");
        fs::create_dir(&target).unwrap();
        let initial = Workspace::prepare(&first, &target, "app-wasm", 0, &[]).unwrap();
        assert_eq!(initial.changed, 5);
        fs::write(first.join("src/lib.rs"), b"update").unwrap();
        assert!(Workspace::prepare(&first, &target, "app-wasm", 1, &[]).is_err());
        assert_eq!(
            fs::read(initial.root.join("src/lib.rs")).unwrap(),
            b"src/lib.rs"
        );
        let repaired = Workspace::prepare(&first, &target, "app-wasm", 0, &[]).unwrap();
        assert_eq!((repaired.same, repaired.changed), (4, 1));
        let other = target.join(".ink-generated-v1/app-native/current");
        fs::create_dir_all(&other).unwrap();
        fs::write(other.join("untouched"), "mine").unwrap();
        assert!(Workspace::prepare(&first, &target, "app-native", 0, &[]).is_err());
        assert_eq!(fs::read(other.join("untouched")).unwrap(), b"mine");
    }
}
