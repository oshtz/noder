use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const TEMP_SUFFIX: &str = ".tmp";

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Returns true for the hidden temp files `write_atomic` creates next to its
/// target (`.<name>.<pid>.<nonce>.tmp`), so directory listings can skip them.
pub fn is_temp_file(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with('.') && name.ends_with(TEMP_SUFFIX))
}

fn temp_path_for(path: &Path) -> io::Result<PathBuf> {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid target file name"))?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temp_name = format!(
        ".{}.{}.{}-{}{}",
        file_name,
        std::process::id(),
        nanos,
        counter,
        TEMP_SUFFIX
    );
    Ok(path.with_file_name(temp_name))
}

/// Writes `contents` to `path` atomically: the bytes go to a temp file in the
/// same directory, are flushed to disk, and the temp file is then renamed over
/// the target. A crash mid-write leaves the previous file intact.
pub fn write_atomic(path: &Path, contents: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }

    let temp_path = temp_path_for(path)?;
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)?;
        file.write_all(contents)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp_path, path)
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    result
}

#[cfg(test)]
pub mod test_support {
    use super::*;

    /// Unique scratch directory under the OS temp dir, removed on drop.
    pub struct TestDir(pub PathBuf);

    impl TestDir {
        pub fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system time should be after epoch")
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "noder-{}-test-{}-{}-{}",
                label,
                std::process::id(),
                nanos,
                TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&dir).expect("test dir should be created");
            TestDir(dir)
        }

        pub fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::TestDir;
    use super::*;

    fn entries(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .expect("dir should be readable")
            .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn write_atomic_creates_and_replaces_without_leaving_temp_files() {
        let dir = TestDir::new("atomic");
        let target = dir.path().join("data.json");

        write_atomic(&target, b"first").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "first");

        write_atomic(&target, b"second").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "second");

        assert_eq!(entries(dir.path()), vec!["data.json".to_string()]);
    }

    #[test]
    fn write_atomic_creates_missing_parent_directories() {
        let dir = TestDir::new("atomic-parent");
        let target = dir.path().join("nested").join("deeper").join("data.json");

        write_atomic(&target, b"{}").unwrap();

        assert_eq!(fs::read_to_string(&target).unwrap(), "{}");
    }

    #[test]
    fn write_atomic_failure_keeps_existing_file_and_cleans_up() {
        let dir = TestDir::new("atomic-fail");
        // The target is a non-empty directory, so the final rename must fail.
        let target = dir.path().join("occupied");
        fs::create_dir_all(target.join("child")).unwrap();

        assert!(write_atomic(&target, b"data").is_err());

        assert!(target.join("child").is_dir());
        assert_eq!(entries(dir.path()), vec!["occupied".to_string()]);
    }

    #[test]
    fn recognises_its_own_temp_files() {
        let temp = temp_path_for(Path::new("/some/dir/flow.json")).unwrap();
        assert!(is_temp_file(&temp));
        assert_eq!(temp.parent(), Some(Path::new("/some/dir")));
        assert!(!is_temp_file(Path::new("/some/dir/flow.json")));
        assert!(!is_temp_file(Path::new("/some/dir/notes.tmp")));
    }
}
