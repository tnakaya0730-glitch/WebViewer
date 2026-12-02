//! Atomic outputs: everything is written next to the destination under a `.partial-<pid>-<seq>`
//! name and renamed into place only after the pipeline finished. Drop guards remove the
//! partial output on error, panic or cancellation *before* the commit.
//!
//! Commit with `--force` never deletes the existing output before the new one is in place:
//! the old output is first renamed to `<out>.old-<pid>-<seq>`, the staged output is renamed to
//! `<out>`, and only then is the backup deleted. If the second rename fails the backup is
//! renamed back and the staged output is kept (its path is part of the error), so a failed
//! commit can never destroy both outputs.

use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread::sleep;
use std::time::Duration;

use crate::{CancelToken, OptimizerError, Result};

/// Checks conversion paths before creating any output or scratch directories.
pub(crate) fn check_overlap(input: &Path, output: &Path, temp_dir: Option<&Path>) -> Result<()> {
    // Components normally elide a trailing `.`, which is unsafe as a staging target.
    let leaf = output
        .as_os_str()
        .as_encoded_bytes()
        .rsplit(|&byte| byte == b'/' || cfg!(windows) && byte == b'\\')
        .find(|part| !part.is_empty());
    if output.file_name().is_none() || matches!(leaf, Some(b"." | b"..")) {
        return Err(OptimizerError::InvalidInput(format!("output must name a file or directory: {}", output.display())));
    }
    let target = ResolvedPath::new(output)?;
    if target.contains(&ResolvedPath::new(input)?) {
        return Err(OptimizerError::InvalidInput(format!("output overlaps the input: {}", output.display())));
    }
    if let Some(dir) = temp_dir
        && target.contains(&ResolvedPath::new(dir)?)
    {
        return Err(OptimizerError::InvalidInput(format!("scratch directory overlaps the output: {}", dir.display())));
    }
    Ok(())
}

struct ResolvedPath {
    path: PathBuf,
    existing_components: usize,
    absolute: PathBuf,
    lexical_fallback: bool,
}

impl ResolvedPath {
    fn new(path: &Path) -> Result<Self> {
        #[cfg(not(target_os = "wasi"))]
        return Self::resolve(path, Path::canonicalize);
        #[cfg(target_os = "wasi")]
        {
            if !path.is_absolute() {
                return Err(OptimizerError::InvalidInput("WASI paths must be absolute".into()));
            }
            let normalized = lexical_normalize(path);
            Ok(Self { path: normalized, existing_components: 0, absolute: path.to_path_buf(), lexical_fallback: true })
        }
    }

    #[cfg(not(target_os = "wasi"))]
    fn resolve(path: &Path, canonicalize: impl Fn(&Path) -> io::Result<PathBuf>) -> Result<Self> {
        let from_io = |error| OptimizerError::io(path, error);
        let absolute = std::path::absolute(path).map_err(from_io)?;
        let mut ancestor = absolute.as_path();
        let mut tail = Vec::new();
        let mut lexical_fallback = false;
        let mut resolved = loop {
            match canonicalize(ancestor) {
                Ok(existing) => break existing,
                Err(error) if matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => {
                    let Some(parent) = ancestor.parent() else { return Err(from_io(error)) };
                    tail.push(ancestor.components().next_back().unwrap());
                    ancestor = parent;
                }
                Err(_) => {
                    // Some filesystems can open paths without supporting canonicalization.
                    lexical_fallback = true;
                    break lexical_normalize(ancestor);
                }
            }
        };
        let lexical_ancestor = lexical_fallback;
        let mut existing_components = if lexical_ancestor { 0 } else { resolved.components().count() };
        let mut missing = 0;
        for component in tail.into_iter().rev() {
            match component {
                Component::ParentDir => {
                    resolved.pop();
                    if missing > 0 {
                        missing -= 1;
                    } else if !lexical_ancestor {
                        existing_components = resolved.components().count();
                    }
                }
                Component::Normal(name) => {
                    resolved.push(name);
                    // A collapsed missing segment can lead back to an existing path.
                    if missing == 0 && !lexical_ancestor {
                        match canonicalize(&resolved) {
                            Ok(existing) => {
                                resolved = existing;
                                existing_components = resolved.components().count();
                                continue;
                            }
                            Err(error) if matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => {}
                            Err(_) => lexical_fallback = true,
                        }
                    }
                    missing += 1;
                }
                _ => {}
            }
        }
        Ok(Self { path: resolved, existing_components, absolute, lexical_fallback })
    }

    fn contains(&self, other: &Self) -> bool {
        path_contains(&self.path, &other.path, self.existing_components.min(other.existing_components))
            || ((self.lexical_fallback || other.lexical_fallback)
                && path_contains(&lexical_normalize(&self.absolute), &lexical_normalize(&other.absolute), 0))
    }
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        if component == Component::ParentDir {
            normalized.pop();
        } else {
            normalized.push(component.as_os_str());
        }
    }
    normalized
}

fn path_contains(path: &Path, other: &Path, fold_from: usize) -> bool {
    let mut components = other.components();
    path.components().enumerate().all(|(i, part)| {
        components.next().is_some_and(|other_part| {
            part == other_part
                || (cfg!(any(windows, target_os = "macos"))
                    && i >= fold_from
                    && part.as_os_str().to_string_lossy().to_lowercase()
                        == other_part.as_os_str().to_string_lossy().to_lowercase())
        })
    })
}

/// Fails with [`OptimizerError::OutputExists`] unless `force` is set or `path` is free.
pub fn check_output(path: &Path, force: bool) -> Result<()> {
    if !force && fs::symlink_metadata(path).is_ok() {
        return Err(OptimizerError::OutputExists(path.to_path_buf()));
    }
    Ok(())
}

/// Retries an operation that Windows may reject while another process (an indexer,
/// an antivirus scanner, a viewer) briefly holds the file open.
pub fn retry_io<T>(mut operation: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    let mut delay = Duration::from_millis(10);
    for _ in 0..8 {
        match operation() {
            Err(error) if transient(&error) => {
                sleep(delay);
                delay = (delay * 2).min(Duration::from_millis(500));
            }
            other => return other,
        }
    }
    operation()
}

fn transient(error: &io::Error) -> bool {
    // ERROR_ACCESS_DENIED (5), ERROR_SHARING_VIOLATION (32), ERROR_LOCK_VIOLATION (33).
    matches!(error.kind(), io::ErrorKind::PermissionDenied) || matches!(error.raw_os_error(), Some(5 | 32 | 33)) && cfg!(windows)
}

fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(suffix);
    path.with_file_name(name)
}

fn staging_path(path: &Path, kind: &str) -> PathBuf {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let seq = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    #[cfg(not(target_os = "wasi"))]
    let pid = std::process::id();
    #[cfg(target_os = "wasi")]
    let pid = 0;
    sibling(path, &format!(".{kind}-{pid}-{seq}"))
}

fn remove_any(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => retry_io(|| fs::remove_dir_all(path)),
        Ok(_) => retry_io(|| fs::remove_file(path)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn ensure_parent(path: &Path) -> Result<()> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent).map_err(|e| OptimizerError::io(parent, e))?;
    }
    Ok(())
}

#[cfg(not(target_os = "wasi"))]
fn rename(from: &Path, to: &Path) -> io::Result<()> {
    retry_io(|| fs::rename(from, to))
}

#[cfg(target_os = "wasi")]
fn rename(_: &Path, _: &Path) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}

/// Moves `partial` to `target`, replacing an existing `target` (only with `force`) through
/// a `<target>.old-<pid>-<seq>` backup. `rename` is injectable for failure tests.
///
/// On error `partial` is left untouched and the previous `target` is restored when possible.
fn swap_into_place(
    partial: &Path,
    target: &Path,
    force: bool,
    mut rename: impl FnMut(&Path, &Path) -> io::Result<()>,
) -> Result<()> {
    let failed =
        |message: String| OptimizerError::CommitFailed { target: target.to_path_buf(), partial: partial.to_path_buf(), message };
    if fs::symlink_metadata(partial).is_err() {
        return Err(failed("the staged output is missing".into()));
    }
    let backup = if fs::symlink_metadata(target).is_ok() {
        if !force {
            return Err(failed("the output appeared while converting (use --force to replace it)".into()));
        }
        let backup = staging_path(target, "old");
        // A backup left by a crashed run with the same pid is stale.
        remove_any(&backup).map_err(|e| failed(format!("cannot clear stale backup {}: {e}", backup.display())))?;
        rename(target, &backup)
            .map_err(|e| failed(format!("cannot move the existing output aside to {}: {e}", backup.display())))?;
        Some(backup)
    } else {
        None
    };
    match rename(partial, target) {
        Ok(()) => {
            if let Some(backup) = backup {
                // Best effort: the new output is in place; a leftover backup is harmless.
                let _ = remove_any(&backup);
            }
            Ok(())
        }
        Err(error) => {
            let restored = match &backup {
                None => String::new(),
                Some(backup) => match rename(backup, target) {
                    Ok(()) => "; the previous output was restored".to_string(),
                    Err(e) => format!("; the previous output could not be restored and is at {} ({e})", backup.display()),
                },
            };
            Err(failed(format!("{error}{restored}")))
        }
    }
}

/// A single output file staged as `<out>.partial-<pid>-<seq>`.
pub struct PartialFile {
    target: PathBuf,
    partial: PathBuf,
    force: bool,
    /// Committed, or kept after a failed commit: the drop guard must not delete it.
    keep: bool,
}

impl PartialFile {
    /// Prepares `<target>.partial-<pid>-<seq>`; fails early when `target` exists without `force`.
    pub fn new(target: &Path, force: bool) -> Result<Self> {
        check_output(target, force)?;
        ensure_parent(target)?;
        let partial = staging_path(target, "partial");
        remove_any(&partial).map_err(|e| OptimizerError::io(&partial, e))?;
        Ok(Self { target: target.to_path_buf(), partial, force, keep: false })
    }

    /// Path to write to.
    pub fn path(&self) -> &Path {
        &self.partial
    }

    /// Opens a new buffered output. The caller flushes and syncs it before commit.
    pub fn create(&self) -> Result<io::BufWriter<fs::File>> {
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&self.partial)
            .map(io::BufWriter::new)
            .map_err(|error| OptimizerError::io(&self.partial, error))
    }

    /// Writes the whole content to the partial file.
    pub fn write_all(&self, bytes: &[u8]) -> Result<()> {
        fs::write(&self.partial, bytes).map_err(|e| OptimizerError::io(&self.partial, e))
    }

    /// Moves the partial file into place (see the module documentation for `--force`).
    pub fn commit(self) -> Result<PathBuf> {
        self.commit_with(rename)
    }

    fn commit_with(mut self, rename: impl FnMut(&Path, &Path) -> io::Result<()>) -> Result<PathBuf> {
        // Whatever happens from here on, the finished output is never deleted.
        self.keep = true;
        swap_into_place(&self.partial, &self.target, self.force, rename)?;
        Ok(self.target.clone())
    }
}

impl Drop for PartialFile {
    fn drop(&mut self) {
        if !self.keep {
            let _ = remove_any(&self.partial);
        }
    }
}

/// Owns a unique scratch directory without a commit operation.
#[cfg(any(feature = "copc", feature = "sog"))]
pub(crate) struct ScratchDir {
    path: PathBuf,
    files: AtomicU64,
}

#[cfg(any(feature = "copc", feature = "sog"))]
impl ScratchDir {
    #[cfg(all(feature = "sog", any(target_os = "wasi", test)))]
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn new(output: &Path, temp_dir: Option<&Path>) -> Result<Self> {
        let base = temp_dir.map_or_else(|| output.to_path_buf(), |dir| dir.join("webviewer-opt"));
        ensure_parent(&base)?;
        loop {
            let path = staging_path(&base, "scratch");
            match fs::create_dir(&path) {
                Ok(()) => return Ok(Self { path, files: AtomicU64::new(0) }),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(OptimizerError::io(path, error)),
            }
        }
    }

    pub(crate) fn error(&self, error: io::Error) -> OptimizerError {
        OptimizerError::io(&self.path, error)
    }

    pub(crate) fn file(&self, expected_bytes: u64) -> Result<fs::File> {
        use io::Seek;

        let path = self.path.join(self.files.fetch_add(1, Ordering::Relaxed).to_string());
        let mut options = fs::OpenOptions::new();
        options.read(true).write(true).create_new(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x0400_0000).attributes(0x0000_0100); // DELETE_ON_CLOSE, TEMPORARY
        }
        let mut file = options.open(&path).map_err(|error| OptimizerError::io(&path, error))?;
        #[cfg(any(unix, target_os = "wasi"))]
        fs::remove_file(&path).map_err(|error| OptimizerError::io(&path, error))?;
        file.set_len(expected_bytes).map_err(|error| OptimizerError::io(&path, error))?;
        file.rewind().map_err(|error| OptimizerError::io(&path, error))?;
        Ok(file)
    }
}

#[cfg(any(feature = "copc", feature = "sog"))]
impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = remove_any(&self.path);
    }
}

/// A directory output staged as `<out>.partial-<pid>-<seq>`.
pub struct PartialDir {
    target: PathBuf,
    partial: PathBuf,
    force: bool,
    keep: bool,
    direct: bool,
}

impl PartialDir {
    /// Creates an empty `<target>.partial-<pid>-<seq>` directory.
    pub fn new(target: &Path, force: bool) -> Result<Self> {
        check_output(target, force)?;
        ensure_parent(target)?;
        let partial = staging_path(target, "partial");
        remove_any(&partial).map_err(|e| OptimizerError::io(&partial, e))?;
        fs::create_dir_all(&partial).map_err(|e| OptimizerError::io(&partial, e))?;
        Ok(Self { target: target.to_path_buf(), partial, force, keep: false, direct: false })
    }

    /// Writes into a fresh output directory. The caller publishes its manifest last.
    #[cfg(feature = "sog")]
    pub(crate) fn direct(target: &Path) -> Result<Self> {
        check_output(target, false)?;
        ensure_parent(target)?;
        fs::create_dir(target).map_err(|error| OptimizerError::io(target, error))?;
        Ok(Self { target: target.to_path_buf(), partial: target.to_path_buf(), force: false, keep: false, direct: true })
    }

    /// Staging directory.
    pub fn path(&self) -> &Path {
        &self.partial
    }

    /// Writes `bytes` to `relative` inside the staging directory, creating parents.
    pub fn write(&self, relative: &str, bytes: &[u8]) -> Result<()> {
        self.write_checked(relative, bytes, None)
    }

    /// Writes a staged file while the conversion is active.
    #[cfg(feature = "sog")]
    pub(crate) fn write_cancellable(&self, relative: &str, bytes: &[u8], cancel: &CancelToken) -> Result<()> {
        self.write_checked(relative, bytes, Some(cancel))
    }

    fn write_checked(&self, relative: &str, bytes: &[u8], cancel: Option<&CancelToken>) -> Result<()> {
        let relative = Path::new(relative);
        if !relative.components().all(|component| matches!(component, Component::Normal(_))) {
            return Err(OptimizerError::InvalidInput("invalid relative staging path".into()));
        }
        let mut path = self.partial.clone();
        if let Some(parent) = relative.parent() {
            for component in parent.components() {
                if let Some(cancel) = cancel {
                    cancel.check()?;
                }
                path.push(component);
                match fs::create_dir(&path) {
                    Ok(()) => (),
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists && path.is_dir() => (),
                    Err(error) => return Err(OptimizerError::io(&path, error)),
                }
            }
        }
        if let Some(cancel) = cancel {
            cancel.check()?;
        }
        let path = self.partial.join(relative);
        fs::write(&path, bytes).map_err(|e| OptimizerError::io(&path, e))
    }

    /// Renames the staging directory into place (see the module documentation for `--force`).
    pub fn commit(self) -> Result<PathBuf> {
        self.commit_with(rename)
    }

    fn commit_with(mut self, rename: impl FnMut(&Path, &Path) -> io::Result<()>) -> Result<PathBuf> {
        self.keep = true;
        if !self.direct {
            swap_into_place(&self.partial, &self.target, self.force, rename)?;
        }
        Ok(self.target.clone())
    }
}

impl Drop for PartialDir {
    fn drop(&mut self) {
        if !self.keep {
            let _ = remove_any(&self.partial);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("webviewer-opt-atomic-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> =
            fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    }

    #[test]
    fn falls_back_to_lexical_paths_when_a_filesystem_cannot_canonicalize() {
        let dir = scratch("lexical-fallback");
        let output = dir.join("scene");
        fs::create_dir(&output).unwrap();
        let input = output.join("source.ply");
        fs::write(&input, b"source").unwrap();
        let unsupported = || io::Error::new(io::ErrorKind::Unsupported, "cannot canonicalize this path");
        let fallback = ResolvedPath::resolve(&dir.join("missing/../scene"), |_| Err(unsupported())).unwrap();
        assert_eq!(fallback.path, output);
        assert!(fallback.contains(&ResolvedPath::new(&input).unwrap()));

        let requested = output.join("scratch");
        let first = std::cell::Cell::new(true);
        let fallback = ResolvedPath::resolve(&requested, |path| {
            if path.file_name().is_some_and(|name| name == "scratch") {
                if first.replace(false) { Err(io::ErrorKind::NotFound.into()) } else { Err(unsupported()) }
            } else {
                path.canonicalize()
            }
        })
        .unwrap();
        assert!(!first.get());
        assert!(fallback.lexical_fallback);
        assert!(ResolvedPath::new(&output).unwrap().contains(&fallback));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn staging_the_same_target_twice_keeps_independent_outputs() {
        let dir = scratch("same-target");
        let target = dir.join("out");
        let first = PartialDir::new(&target, false).unwrap();
        first.write("first", b"one").unwrap();
        let second = PartialDir::new(&target, false).unwrap();
        second.write("second", b"two").unwrap();
        assert_ne!(first.path(), second.path());
        assert_eq!(fs::read(first.path().join("first")).unwrap(), b"one");
        assert_eq!(fs::read(second.path().join("second")).unwrap(), b"two");
        drop(second);
        first.commit().unwrap();
        assert_eq!(fs::read(target.join("first")).unwrap(), b"one");
        fs::remove_dir_all(dir).unwrap();
    }

    /// Fails the rename of the staged output onto the target; every other rename succeeds.
    fn failing_final_move(partial: PathBuf) -> impl FnMut(&Path, &Path) -> io::Result<()> {
        move |from, to| {
            if from == partial { Err(io::Error::other("injected rename failure")) } else { fs::rename(from, to) }
        }
    }

    #[test]
    fn partial_file_commits_and_cleans_up() {
        let dir = scratch("file");
        let target = dir.join("out.bin");
        {
            let partial = PartialFile::new(&target, false).unwrap();
            partial.write_all(b"abandoned").unwrap();
            assert!(partial.path().exists());
            assert!(partial.path().to_string_lossy().contains(&format!(".partial-{}-", std::process::id())));
        }
        assert!(names(&dir).is_empty(), "the drop guard removes an uncommitted partial");
        let partial = PartialFile::new(&target, false).unwrap();
        partial.write_all(b"hello").unwrap();
        partial.commit().unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"hello");
        assert!(matches!(PartialFile::new(&target, false), Err(OptimizerError::OutputExists(_))));
        let partial = PartialFile::new(&target, true).unwrap();
        partial.write_all(b"again").unwrap();
        partial.commit().unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"again");
        assert_eq!(names(&dir), vec!["out.bin"], "no backup or partial left behind");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn partial_dir_commits_replaces_and_cleans_up() {
        let dir = scratch("dir");
        let target = dir.join("tiles");
        {
            let partial = PartialDir::new(&target, false).unwrap();
            partial.write("a/b.txt", b"x").unwrap();
        }
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
        let partial = PartialDir::new(&target, false).unwrap();
        partial.write("a/b.txt", b"x").unwrap();
        partial.commit().unwrap();
        assert!(matches!(PartialDir::new(&target, false), Err(OptimizerError::OutputExists(_))));
        let partial = PartialDir::new(&target, true).unwrap();
        partial.write("c.txt", b"y").unwrap();
        partial.commit().unwrap();
        assert!(target.join("c.txt").exists());
        assert!(!target.join("a").exists());
        assert_eq!(names(&dir), vec!["tiles"], "no backup or partial left behind");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_forced_dir_swap_restores_the_old_output_and_keeps_the_new_one() {
        let dir = scratch("dir-rollback");
        let target = dir.join("tiles");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("old.txt"), b"old").unwrap();
        let partial = PartialDir::new(&target, true).unwrap();
        partial.write("new.txt", b"new").unwrap();
        let staged = partial.path().to_path_buf();
        let error = partial.commit_with(failing_final_move(staged.clone())).unwrap_err();
        let message = error.to_string();
        assert!(matches!(error, OptimizerError::CommitFailed { .. }), "{error:?}");
        assert_eq!(error.code(), "commit_failed");
        assert!(message.contains(&staged.display().to_string()), "the error names the kept output: {message}");
        assert!(message.contains("restored"), "{message}");
        assert_eq!(fs::read(target.join("old.txt")).unwrap(), b"old", "the previous output is back in place");
        assert_eq!(fs::read(staged.join("new.txt")).unwrap(), b"new", "the staged output survives the drop guard");
        let backup_prefix = format!("tiles.old-{}-", std::process::id());
        assert!(!names(&dir).iter().any(|name| name.starts_with(&backup_prefix)));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_forced_file_swap_restores_the_old_output_and_keeps_the_new_one() {
        let dir = scratch("file-rollback");
        let target = dir.join("out.sog");
        fs::write(&target, b"old").unwrap();
        let partial = PartialFile::new(&target, true).unwrap();
        partial.write_all(b"new").unwrap();
        let staged = partial.path().to_path_buf();
        let error = partial.commit_with(failing_final_move(staged.clone())).unwrap_err();
        assert!(error.to_string().contains(&staged.display().to_string()), "{error}");
        assert_eq!(fs::read(&target).unwrap(), b"old");
        assert_eq!(fs::read(&staged).unwrap(), b"new");
        assert_eq!(names(&dir).len(), 2, "{:?}", names(&dir));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_move_aside_leaves_both_outputs_untouched() {
        let dir = scratch("aside");
        let target = dir.join("out.bin");
        fs::write(&target, b"old").unwrap();
        let partial = PartialFile::new(&target, true).unwrap();
        partial.write_all(b"new").unwrap();
        let staged = partial.path().to_path_buf();
        let error = partial.commit_with(|_: &Path, _: &Path| Err(io::Error::other("locked"))).unwrap_err();
        assert!(error.to_string().contains("move the existing output aside"), "{error}");
        assert_eq!(fs::read(&target).unwrap(), b"old");
        assert_eq!(fs::read(&staged).unwrap(), b"new");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_swap_without_previous_output_keeps_the_staged_output() {
        let dir = scratch("fresh");
        let target = dir.join("tiles");
        let partial = PartialDir::new(&target, false).unwrap();
        partial.write("x.txt", b"x").unwrap();
        let staged = partial.path().to_path_buf();
        assert!(partial.commit_with(failing_final_move(staged.clone())).is_err());
        assert!(!target.exists());
        assert_eq!(fs::read(staged.join("x.txt")).unwrap(), b"x");
        fs::remove_dir_all(dir).unwrap();
    }
}
