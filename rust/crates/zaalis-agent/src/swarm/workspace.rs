use crate::session::SessionInner;
use serde::Deserialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use zaalis_core::{AgentNode, Result, Workspace as AgentWorkspace, WorkspaceMode, ZaalisError};
use zaalis_fs::{Workspace, ALWAYS_SKIPPED_DIRS};
use zaalis_git::GitRepository;

const MAX_SNAPSHOT_FILES: usize = 20_000;
const MAX_SNAPSHOT_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorktreeSetupConfig {
    #[serde(default)]
    copy_files: Vec<String>,
    #[serde(default)]
    commands: Vec<String>,
}

/// Provision a swarm member's filesystem workspace according to its `WorkspaceMode`.
pub fn provision_member_workspace(
    root_workspace: &Workspace,
    node: &AgentNode,
) -> Result<AgentWorkspace> {
    match node.workspace_mode {
        WorkspaceMode::Inherit => Ok(AgentWorkspace::Direct),
        WorkspaceMode::Share | WorkspaceMode::Branch => {
            let suffix = node
                .id
                .as_str()
                .strip_prefix("agt_")
                .unwrap_or(node.id.as_str());
            let short = &suffix[..suffix.len().min(10)];
            let roster = node
                .roster_name
                .as_ref()
                .map_or("worker", |r| r.as_str());
            if let Some(repo) = GitRepository::open(root_workspace.root())
                .ok()
                .filter(|repo| repo.head_sha().is_ok())
            {
                let wt_name = format!("swarm-{roster}-{short}");
                let branch = format!("zaalis/swarm/{roster}-{short}");
                let path = repo.add_worktree(&wt_name, &branch, true)?;
                if let Err(error) = repo
                    .seed_worktree(&path)
                    .and_then(|()| run_worktree_bootstrap(root_workspace.root(), &path))
                    .and_then(|()| repo.mark_baseline(&path))
                {
                    let _ = repo.discard_worktree(&path, &branch);
                    return Err(error);
                }
                return Ok(AgentWorkspace::Worktree {
                    path: path.to_string_lossy().into_owned(),
                    branch,
                });
            }
            let path = create_snapshot_dir(root_workspace, &format!("swarm-{roster}-{short}"))?;
            Ok(AgentWorkspace::Snapshot {
                path: path.to_string_lossy().into_owned(),
            })
        }
        WorkspaceMode::Snapshot => {
            let suffix = node
                .id
                .as_str()
                .strip_prefix("agt_")
                .unwrap_or(node.id.as_str());
            let short = &suffix[..suffix.len().min(10)];
            let roster = node
                .roster_name
                .as_ref()
                .map_or("worker", |r| r.as_str());
            let path = create_snapshot_dir(root_workspace, &format!("swarm-{roster}-{short}"))?;
            Ok(AgentWorkspace::Snapshot {
                path: path.to_string_lossy().into_owned(),
            })
        }
    }
}

/// Safely tear down a member's isolated workspace under Windows:
/// 1. Kill lingering `JobObject` background processes rooted inside that worktree.
/// 2. Refuse dirty removal unless `discard_unmerged == true`.
/// 3. Remove worktree + prune administrative `.git` state.
pub async fn teardown_member_workspace(
    session: &SessionInner,
    workspace: Option<&AgentWorkspace>,
    discard_unmerged: bool,
) -> Result<()> {
    let Some(isolated) = workspace else {
        return Ok(());
    };
    let path = match isolated {
        AgentWorkspace::Worktree { path, .. } | AgentWorkspace::Snapshot { path } => path,
        AgentWorkspace::Direct => return Ok(()),
    };
    session.tools.kill_workspace_processes(Path::new(path)).await;
    let root = &session.config.workspace;
    if !discard_unmerged {
        let pending = crate::integrate::pending_paths(root, isolated)?;
        if !pending.is_empty() {
            return Err(ZaalisError::invalid(format!(
                "modifications non intégrées ({}) : utilise swarm_land, ou discard_unmerged=true pour les abandonner",
                pending.join(", ")
            )));
        }
    }
    crate::integrate::discard(root, Some(isolated));
    Ok(())
}

/// Clean orphaned `swarm-*` worktrees belonging to terminated sessions if they are clean.
pub fn gc_orphan_worktrees(root: &Path, active_paths: &HashSet<PathBuf>) -> usize {
    let Ok(repo) = GitRepository::open(root) else {
        return 0;
    };
    let Ok(list) = repo.worktrees() else {
        return 0;
    };
    let mut removed = 0_usize;
    let managed = repo.managed_worktrees().to_path_buf();
    for wt in list {
        let p = PathBuf::from(&wt.path);
        if !p.starts_with(&managed) {
            continue;
        }
        let Some(name) = p.file_name().and_then(|v| v.to_str()).map(str::to_owned) else {
            continue;
        };
        if !name.starts_with("swarm-") {
            continue;
        }
        let canon = dunce::canonicalize(&p).unwrap_or(p);
        if active_paths.contains(&canon) {
            continue;
        }
        if repo.remove_worktree_opts(&name, false, false).is_ok() {
            removed += 1;
        }
    }
    let _ = repo.prune_worktrees();
    removed
}

fn run_worktree_bootstrap(root: &Path, worktree: &Path) -> Result<()> {
    let cfg_path = root.join(".zaalis").join("worktree-setup.json");
    if !cfg_path.is_file() {
        return Ok(());
    }
    let bytes = std::fs::read(&cfg_path)?;
    let cfg: WorktreeSetupConfig = serde_json::from_slice(&bytes)
        .map_err(|e| ZaalisError::invalid(format!("worktree-setup.json invalide : {e}")))?;
    let src_ws = Workspace::open(root)?;
    let dst_ws = Workspace::open(worktree)?;
    for rel in &cfg.copy_files {
        let trimmed = rel.trim();
        if trimmed.is_empty() || trimmed.contains("node_modules") {
            continue;
        }
        let src = src_ws.resolve(trimmed)?;
        if src.is_file() {
            let dst = dst_ws.resolve(trimmed)?;
            if let Some(parent) = dst.absolute().parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::copy(src.absolute(), dst.absolute())?;
        }
    }
    for cmd in &cfg.commands {
        let trimmed = cmd.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Never permit symlinked node_modules across parallel Windows worktrees.
        let lower = trimmed.to_lowercase();
        if lower.contains("mklink") || (lower.contains("ln ") && lower.contains("node_modules")) {
            return Err(ZaalisError::denied(
                "les liens symboliques de node_modules sont interdits entre worktrees parallèles",
            ));
        }
        #[cfg(target_os = "windows")]
        let output = std::process::Command::new("cmd")
            .args(["/d", "/c", trimmed])
            .current_dir(worktree)
            .output()?;
        #[cfg(not(target_os = "windows"))]
        let output = std::process::Command::new("sh")
            .args(["-c", trimmed])
            .current_dir(worktree)
            .output()?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(ZaalisError::tool(format!(
                "bootstrap worktree `{trimmed}` en échec : {}",
                stderr.trim()
            )));
        }
    }
    Ok(())
}

fn create_snapshot_dir(workspace: &Workspace, folder_name: &str) -> Result<PathBuf> {
    let repo_name = workspace
        .root()
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or("workspace");
    let parent = workspace.root().parent().unwrap_or(workspace.root());
    let destination = parent
        .join(".zaalis-snapshots")
        .join(repo_name)
        .join(folder_name);
    if destination.exists() {
        return Err(ZaalisError::invalid("snapshot d'agent déjà présent"));
    }
    std::fs::create_dir_all(&destination)?;
    let mut files = 0_usize;
    let mut bytes = 0_u64;
    let res = copy_dir_bounded(workspace.root(), &destination, &mut files, &mut bytes);
    if res.is_err() {
        let _ = std::fs::remove_dir_all(&destination);
    }
    res?;
    crate::integrate::write_manifest(&destination)?;
    Ok(destination)
}

fn copy_dir_bounded(
    source: &Path,
    destination: &Path,
    files: &mut usize,
    bytes: &mut u64,
) -> Result<()> {
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let name = entry.file_name();
        let name_text = name.to_string_lossy();
        if ALWAYS_SKIPPED_DIRS.contains(&name_text.as_ref()) {
            continue;
        }
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        let target = destination.join(&name);
        if file_type.is_dir() {
            std::fs::create_dir_all(&target)?;
            copy_dir_bounded(&entry.path(), &target, files, bytes)?;
        } else if file_type.is_file() {
            *files = files.saturating_add(1);
            *bytes = bytes.saturating_add(entry.metadata()?.len());
            if *files > MAX_SNAPSHOT_FILES || *bytes > MAX_SNAPSHOT_BYTES {
                return Err(ZaalisError::invalid(
                    "snapshot d'agent supérieur aux limites (20 000 fichiers / 512 Mio)",
                ));
            }
            std::fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}
