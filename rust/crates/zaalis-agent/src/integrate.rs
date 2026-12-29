//! Bringing a sub-agent's isolated work back into the parent workspace.
//!
//! Both `merge_agent` and the Swarm merge queue go through here, for Git
//! worktrees and for the snapshot copies used outside Git. The rules are the
//! same: the sub-agent starts from what the parent really has on disk (including
//! uncommitted work), everything it changed comes back (deletions and files
//! written by commands included), and a file the parent changed meanwhile is a
//! conflict, never silently overwritten.

use std::collections::{BTreeMap, BTreeSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use zaalis_core::{Result, Workspace as AgentWorkspace, ZaalisError};
use zaalis_fs::{diff_lines, Workspace, ALWAYS_SKIPPED_DIRS};
use zaalis_git::GitRepository;

/// One file as it changed in the parent workspace.
#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct FileChange {
    pub path: String,
    pub diff: String,
    pub added: u32,
    pub removed: u32,
}

/// An applied integration that can still be undone.
#[derive(Debug)]
pub(crate) struct Applied {
    pub files: Vec<FileChange>,
    undo: Vec<(PathBuf, Option<Vec<u8>>)>,
}

impl Applied {
    /// Put every touched file back exactly as it was before the integration.
    pub(crate) fn undo(&self) -> Result<()> {
        for (path, bytes) in &self.undo {
            match bytes {
                Some(bytes) => {
                    if let Some(parent) = path.parent() {
                        std::fs::create_dir_all(parent)?;
                    }
                    std::fs::write(path, bytes)?;
                }
                None if path.exists() => std::fs::remove_file(path)?,
                None => {}
            }
        }
        Ok(())
    }
}

/// Paths the isolated workspace changed since its baseline. No side effects.
pub(crate) fn pending_paths(root: &Workspace, isolated: &AgentWorkspace) -> Result<Vec<String>> {
    match isolated {
        AgentWorkspace::Worktree { path, .. } => {
            let diff = GitRepository::open(root.root())?
                .diff_worktree_against_base(Path::new(path), None)?;
            let mut paths = BTreeSet::new();
            paths.extend(diff.files_changed);
            paths.extend(diff.files_deleted);
            Ok(paths.into_iter().collect())
        }
        AgentWorkspace::Snapshot { path } => {
            let snapshot = Path::new(path);
            let base = read_manifest(snapshot)?;
            let current = hash_tree(snapshot)?;
            let mut paths: BTreeSet<String> = base.keys().cloned().collect();
            paths.extend(current.keys().cloned());
            paths.retain(|name| base.get(name) != current.get(name));
            Ok(paths.into_iter().collect())
        }
        AgentWorkspace::Direct => Ok(Vec::new()),
    }
}

/// The pending changes as text, for a reviewer that cannot open the worktree.
pub(crate) fn pending_patch(root: &Workspace, isolated: &AgentWorkspace) -> Result<String> {
    match isolated {
        AgentWorkspace::Worktree { path, .. } => {
            let diff = GitRepository::open(root.root())?
                .diff_worktree_against_base(Path::new(path), None)?;
            Ok(String::from_utf8_lossy(&diff.patch).into_owned())
        }
        AgentWorkspace::Snapshot { path } => {
            let mut out = String::new();
            for name in pending_paths(root, isolated)? {
                let before = std::fs::read(root.root().join(&name)).ok();
                let after = std::fs::read(Path::new(path).join(&name)).ok();
                out.push_str(&describe_change(&name, before.as_deref(), after.as_deref()).diff);
            }
            Ok(out)
        }
        AgentWorkspace::Direct => Ok(String::new()),
    }
}

/// Apply every pending change to the parent workspace, all or nothing.
pub(crate) fn apply(root: &Workspace, isolated: &AgentWorkspace) -> Result<Applied> {
    let paths = pending_paths(root, isolated)?;
    let mut undo = Vec::with_capacity(paths.len());
    for name in &paths {
        // Refuses a path that would leave the workspace.
        let target = root.resolve(name)?.absolute().to_path_buf();
        let before = target.is_file().then(|| std::fs::read(&target)).transpose()?;
        undo.push((target, before));
    }

    match isolated {
        AgentWorkspace::Worktree { path, .. } => {
            let repo = GitRepository::open(root.root())?;
            let diff = repo.diff_worktree_against_base(Path::new(path), None)?;
            repo.apply_patch_check(&diff.patch)?;
            repo.apply_patch(&diff.patch)?;
        }
        AgentWorkspace::Snapshot { path } => apply_snapshot(root, Path::new(path), &paths)?,
        AgentWorkspace::Direct => {}
    }

    let files = paths
        .iter()
        .zip(&undo)
        .map(|(name, (target, before))| {
            let after = std::fs::read(target).ok();
            describe_change(name, before.as_deref(), after.as_deref())
        })
        .collect();
    Ok(Applied { files, undo })
}

/// Record that the pending changes are now part of the parent, so a member that
/// keeps working is only integrated for what it does next.
pub(crate) fn accept(root: &Workspace, isolated: &AgentWorkspace) -> Result<()> {
    match isolated {
        AgentWorkspace::Worktree { path, .. } => {
            GitRepository::open(root.root())?.mark_baseline(Path::new(path))
        }
        AgentWorkspace::Snapshot { path } => write_manifest(Path::new(path)),
        AgentWorkspace::Direct => Ok(()),
    }
}

/// Remove an isolated workspace whose content is no longer needed.
pub(crate) fn discard(root: &Workspace, isolated: Option<&AgentWorkspace>) {
    match isolated {
        Some(AgentWorkspace::Worktree { path, branch }) => {
            if let Ok(repo) = GitRepository::open(root.root()) {
                let _ = repo.discard_worktree(Path::new(path), branch);
            }
        }
        Some(AgentWorkspace::Snapshot { path }) => {
            let _ = std::fs::remove_dir_all(path);
            let _ = std::fs::remove_file(manifest_path(Path::new(path)));
        }
        _ => {}
    }
}

fn apply_snapshot(root: &Workspace, snapshot: &Path, paths: &[String]) -> Result<()> {
    let base = read_manifest(snapshot)?;
    // Check every file before writing any of them.
    let mut conflicts = Vec::new();
    for name in paths {
        let parent = hash_file(&root.root().join(name))?;
        let child = hash_file(&snapshot.join(name))?;
        if parent != child && parent != base.get(name).copied() {
            conflicts.push(name.as_str());
        }
    }
    if !conflicts.is_empty() {
        return Err(ZaalisError::invalid(format!(
            "conflit : modifié à la fois par le parent et le sous-agent : {}",
            conflicts.join(", ")
        )));
    }
    for name in paths {
        let source = snapshot.join(name);
        let target = root.resolve(name)?.absolute().to_path_buf();
        if source.is_file() {
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::copy(&source, &target)?;
        } else if target.is_file() {
            std::fs::remove_file(&target)?;
        }
    }
    Ok(())
}

fn describe_change(path: &str, before: Option<&[u8]>, after: Option<&[u8]>) -> FileChange {
    let text = |bytes: Option<&[u8]>| {
        String::from_utf8_lossy(bytes.unwrap_or_default()).replace("\r\n", "\n")
    };
    let diff = diff_lines(&text(before), &text(after));
    FileChange {
        path: path.to_owned(),
        diff: diff.to_unified(path),
        added: diff.added,
        removed: diff.removed,
    }
}

fn manifest_path(snapshot: &Path) -> PathBuf {
    let mut name = snapshot.as_os_str().to_os_string();
    name.push(".base.json");
    PathBuf::from(name)
}

/// Remember what a snapshot contained when it was handed to the sub-agent.
pub(crate) fn write_manifest(snapshot: &Path) -> Result<()> {
    let manifest = hash_tree(snapshot)?;
    std::fs::write(manifest_path(snapshot), serde_json::to_vec(&manifest)?)?;
    Ok(())
}

fn read_manifest(snapshot: &Path) -> Result<BTreeMap<String, u64>> {
    Ok(serde_json::from_slice(&std::fs::read(manifest_path(snapshot))?)?)
}

fn hash_file(path: &Path) -> Result<Option<u64>> {
    if !path.is_file() {
        return Ok(None);
    }
    let mut hasher = DefaultHasher::new();
    std::fs::read(path)?.hash(&mut hasher);
    Ok(Some(hasher.finish()))
}

fn hash_tree(root: &Path) -> Result<BTreeMap<String, u64>> {
    let mut out = BTreeMap::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(directory) = stack.pop() {
        for entry in std::fs::read_dir(&directory)? {
            let entry = entry?;
            let name = entry.file_name();
            if ALWAYS_SKIPPED_DIRS.contains(&name.to_string_lossy().as_ref()) {
                continue;
            }
            let kind = entry.file_type()?;
            if kind.is_dir() {
                stack.push(entry.path());
            } else if kind.is_file() {
                let path = entry.path();
                let relative = path
                    .strip_prefix(root)
                    .map_err(|_| ZaalisError::internal("chemin hors du snapshot"))?
                    .to_string_lossy()
                    .replace('\\', "/");
                if let Some(hash) = hash_file(&path)? {
                    out.insert(relative, hash);
                }
            }
        }
    }
    Ok(out)
}

/// The copy of the project a sub-agent works in, when it has its own.
pub(crate) fn isolated_root(workspace: &AgentWorkspace) -> Option<&Path> {
    match workspace {
        AgentWorkspace::Worktree { path, .. } | AgentWorkspace::Snapshot { path } => Some(Path::new(path)),
        AgentWorkspace::Direct => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use tempfile::TempDir;

    fn git(root: &Path, args: &[&str]) {
        let output = Command::new("git").current_dir(root).args(args).output().expect("git");
        assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
    }

    fn write(root: &Path, name: &str, content: &str) {
        std::fs::write(root.join(name), content).expect("write");
    }

    fn read(root: &Path, name: &str) -> String {
        std::fs::read_to_string(root.join(name)).expect("read")
    }

    /// A committed project with uncommitted work on top, and its seeded worktree.
    fn project(autocrlf: &str) -> (TempDir, Workspace, AgentWorkspace, PathBuf) {
        let outer = TempDir::new().expect("tempdir");
        let root = outer.path().join("project");
        std::fs::create_dir(&root).expect("project");
        git(&root, &["init", "-q"]);
        git(&root, &["config", "user.email", "test@zaalis.local"]);
        git(&root, &["config", "user.name", "Zaalis Test"]);
        git(&root, &["config", "core.autocrlf", autocrlf]);
        write(&root, "a.txt", "one\r\ntwo\r\nthree\r\n");
        write(&root, "old.txt", "to delete\n");
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-qm", "initial"]);
        write(&root, "a.txt", "one\r\nparent edit\r\nthree\r\n");
        write(&root, "draft.txt", "not committed yet\n");
        let workspace = Workspace::open(&root).expect("workspace");
        let repo = GitRepository::open(workspace.root()).expect("repo");
        let name = format!("agent-test-{}", zaalis_core::AgentId::new().as_str().replace('_', "-"));
        let branch = format!("zaalis/agent/{name}");
        let path = repo.add_worktree(&name, &branch, true).expect("worktree");
        repo.seed_worktree(&path).expect("seed");
        repo.mark_baseline(&path).expect("baseline");
        let isolated = AgentWorkspace::Worktree {
            path: path.to_string_lossy().into_owned(),
            branch,
        };
        (outer, workspace, isolated, path)
    }

    #[test]
    fn a_sub_agent_sees_uncommitted_work_and_everything_it_does_comes_back() {
        for autocrlf in ["false", "true"] {
            let (_outer, root, isolated, child) = project(autocrlf);
            assert!(read(&child, "a.txt").contains("parent edit"), "autocrlf={autocrlf}");
            assert!(child.join("draft.txt").is_file());
            assert!(pending_paths(&root, &isolated).expect("pending").is_empty());

            let edited = read(&child, "a.txt").replace("three", "child edit");
            write(&child, "a.txt", &edited);
            std::fs::remove_file(child.join("old.txt")).expect("delete");
            write(&child, "made-by-a-command.txt", "new\n");

            let applied = apply(&root, &isolated).expect("apply");
            assert_eq!(applied.files.len(), 3, "autocrlf={autocrlf}");
            let merged = read(root.root(), "a.txt");
            assert!(merged.contains("parent edit") && merged.contains("child edit"), "{merged:?}");
            assert!(!root.root().join("old.txt").exists());
            assert!(root.root().join("made-by-a-command.txt").is_file());

            // Integrating twice only brings what came after the first time.
            accept(&root, &isolated).expect("accept");
            assert!(pending_paths(&root, &isolated).expect("pending").is_empty());
            write(&child, "second.txt", "later\n");
            assert_eq!(apply(&root, &isolated).expect("again").files.len(), 1);
            discard(&root, Some(&isolated));
            assert!(!child.exists());
        }
    }

    #[test]
    fn a_change_made_by_the_parent_meanwhile_is_never_overwritten() {
        let (_outer, root, isolated, child) = project("false");
        write(&child, "a.txt", "one\r\nchild\r\nthree\r\n");
        write(&child, "other.txt", "x\n");
        write(root.root(), "a.txt", "one\r\nparent again\r\nthree\r\n");
        assert!(apply(&root, &isolated).is_err());
        assert!(read(root.root(), "a.txt").contains("parent again"));
        assert!(!root.root().join("other.txt").exists(), "all or nothing");
        discard(&root, Some(&isolated));
    }

    #[test]
    fn an_integration_can_be_undone() {
        let (_outer, root, isolated, child) = project("false");
        std::fs::remove_file(child.join("old.txt")).expect("delete");
        write(&child, "added.txt", "x\n");
        let applied = apply(&root, &isolated).expect("apply");
        applied.undo().expect("undo");
        assert_eq!(read(root.root(), "old.txt"), "to delete\n");
        assert!(!root.root().join("added.txt").exists());
        discard(&root, Some(&isolated));
    }

    #[test]
    fn a_snapshot_outside_git_detects_conflicts_and_carries_deletions() {
        let outer = TempDir::new().expect("tempdir");
        let root_path = outer.path().join("project");
        let copy = outer.path().join("copy");
        std::fs::create_dir(&root_path).expect("root");
        std::fs::create_dir(&copy).expect("copy");
        for dir in [&root_path, &copy] {
            write(dir, "a.txt", "base\n");
            write(dir, "old.txt", "old\n");
        }
        write_manifest(&copy).expect("manifest");
        let root = Workspace::open(&root_path).expect("workspace");
        let isolated = AgentWorkspace::Snapshot {
            path: copy.to_string_lossy().into_owned(),
        };

        write(&copy, "a.txt", "child\n");
        std::fs::remove_file(copy.join("old.txt")).expect("delete");
        write(root.root(), "a.txt", "parent\n");
        assert!(apply(&root, &isolated).is_err());
        assert!(root.root().join("old.txt").exists(), "all or nothing");

        write(root.root(), "a.txt", "base\n");
        assert_eq!(apply(&root, &isolated).expect("apply").files.len(), 2);
        assert_eq!(read(root.root(), "a.txt"), "child\n");
        assert!(!root.root().join("old.txt").exists());
        discard(&root, Some(&isolated));
        assert!(!copy.exists());
    }
}
