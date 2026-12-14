use crate::session::SessionInner;
use crate::swarm::SwarmRuntime;
use std::path::Path;
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock};
use zaalis_core::{
    AgentId, PostKind, Result, RosterName, SwarmRole, TaskId, TaskStatus, Workspace as AgentWorkspace,
    ZaalisError,
};
use zaalis_git::GitRepository;
use zaalis_protocol::{Event, SwarmMergeEntry};

#[derive(Debug, Default)]
pub struct SwarmMergeQueue {
    serialize: Mutex<()>,
    entries: RwLock<Vec<SwarmMergeEntry>>,
}

impl SwarmMergeQueue {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn entries(&self) -> Vec<SwarmMergeEntry> {
        self.entries.read().await.clone()
    }

    /// Integrate a worker's isolated worktree into the main workspace:
    /// 1. Serialize landing via `self.serialize`.
    /// 2. Compute complete Git diff (additions, modifications, deletions, binaries, shell outputs).
    /// 3. Create an external `CheckpointStore` snapshot before applying.
    /// 4. Check patch applicability; on conflict or verify failure, restore checkpoint and bounce task to `ChangesRequested`.
    pub async fn land(
        &self,
        swarm: &Arc<SwarmRuntime>,
        session: &Arc<SessionInner>,
        agent_id: &AgentId,
        task_id: Option<&TaskId>,
        verify_command: Option<&str>,
    ) -> Result<SwarmMergeEntry> {
        let _guard = self.serialize.lock().await;
        let node = session
            .tree
            .lock()
            .await
            .get(agent_id)
            .cloned()
            .ok_or_else(|| ZaalisError::not_found("membre introuvable pour intégration"))?;
        let (wt_path, branch) = match &node.workspace {
            Some(AgentWorkspace::Worktree { path, branch }) => (path.clone(), branch.clone()),
            _ => {
                return Err(ZaalisError::invalid(
                    "ce membre ne dispose pas d'un worktree Git isolé à intégrer",
                ))
            }
        };

        let position = (self.entries.read().await.len() + 1) as u32;
        session.events.emit(Event::MergeQueued {
            agent_id: agent_id.clone(),
            branch: branch.clone(),
            position,
        });

        let repo = GitRepository::open(session.config.workspace.root())?;
        let diff = repo.diff_worktree_against_base(Path::new(&wt_path), None)?;
        if !diff.has_changes {
            let entry = SwarmMergeEntry {
                agent_id: agent_id.clone(),
                branch,
                status: "no_changes".into(),
                error: None,
                files: 0,
            };
            self.record(entry.clone()).await;
            session.events.emit(Event::MergeCompleted {
                agent_id: agent_id.clone(),
                files: 0,
                commit: None,
                ok: true,
                error: None,
            });
            return Ok(entry);
        }

        let mut all_paths = diff.files_changed.clone();
        for deleted in &diff.files_deleted {
            if !all_paths.contains(deleted) {
                all_paths.push(deleted.clone());
            }
        }
        let checkpoint = if let Some(cp_store) = &session.config.checkpoints {
            if !all_paths.is_empty() {
                Some(cp_store.create(&all_paths, Some(format!("pre-land:{agent_id}")))?)
            } else {
                None
            }
        } else {
            None
        };

        if let Err(conflict_err) = repo.apply_patch_check(&diff.patch) {
            let msg = format!("Conflit d'intégration sur {branch} : {}", conflict_err.message);
            self.handle_land_failure(swarm, session, agent_id, &node.roster_name, &branch, task_id, msg.clone())
                .await;
            return Err(ZaalisError::invalid(msg));
        }

        if let Err(apply_err) = repo.apply_patch(&diff.patch) {
            if let (Some(cp_store), Some(ckpt)) = (&session.config.checkpoints, &checkpoint) {
                let _ = cp_store.restore(&ckpt.id);
            }
            let msg = format!("Échec d'application du patch {branch} : {}", apply_err.message);
            self.handle_land_failure(swarm, session, agent_id, &node.roster_name, &branch, task_id, msg.clone())
                .await;
            return Err(ZaalisError::tool(msg));
        }

        if let Some(cmd) = verify_command.map(str::trim).filter(|c| !c.is_empty()) {
            let check_res = run_verify_command(session.config.workspace.root(), cmd);
            if let Err(verify_err) = check_res {
                if let (Some(cp_store), Some(ckpt)) = (&session.config.checkpoints, &checkpoint) {
                    let _ = cp_store.restore(&ckpt.id);
                }
                let msg = format!(
                    "Vérification post-intégration `{cmd}` en échec (rollback checkpoint appliqué) : {}",
                    verify_err.message
                );
                self.handle_land_failure(
                    swarm,
                    session,
                    agent_id,
                    &node.roster_name,
                    &branch,
                    task_id,
                    msg.clone(),
                )
                .await;
                return Err(ZaalisError::tool(msg));
            }
        }

        for path in &diff.files_changed {
            session.events.emit(Event::DiffAvailable {
                agent_id: agent_id.clone(),
                path: path.clone(),
                diff: format!("Intégré depuis {branch}"),
                added: 1,
                removed: 0,
            });
        }
        let files_count = (diff.files_changed.len() + diff.files_deleted.len()) as u32;
        let entry = SwarmMergeEntry {
            agent_id: agent_id.clone(),
            branch,
            status: "landed".into(),
            error: None,
            files: files_count,
        };
        self.record(entry.clone()).await;
        session.events.emit(Event::MergeCompleted {
            agent_id: agent_id.clone(),
            files: files_count,
            commit: None,
            ok: true,
            error: None,
        });
        Ok(entry)
    }

    async fn record(&self, entry: SwarmMergeEntry) {
        self.entries.write().await.push(entry);
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_land_failure(
        &self,
        swarm: &Arc<SwarmRuntime>,
        session: &Arc<SessionInner>,
        agent_id: &AgentId,
        roster_name: &Option<RosterName>,
        branch: &str,
        task_id: Option<&TaskId>,
        message: String,
    ) {
        let entry = SwarmMergeEntry {
            agent_id: agent_id.clone(),
            branch: branch.to_owned(),
            status: "rejected".into(),
            error: Some(message.clone()),
            files: 0,
        };
        self.record(entry).await;
        session.events.emit(Event::MergeCompleted {
            agent_id: agent_id.clone(),
            files: 0,
            commit: None,
            ok: false,
            error: Some(message.clone()),
        });
        if let Some(tid) = task_id {
            let _ = swarm
                .tasks
                .update_task(
                    session,
                    Some(SwarmRole::Verifier),
                    false,
                    tid,
                    Some(TaskStatus::ChangesRequested),
                    None,
                    None,
                    None,
                    Vec::new(),
                )
                .await;
        }
        let target = roster_name
            .as_ref()
            .map_or_else(|| "@coordinator".to_owned(), |r| format!("@{r}"));
        let _ = swarm
            .post_system(
                session,
                RosterName::coordinator(),
                PostKind::ReviewRejected,
                format!("{target} {message}"),
                None,
                task_id.cloned(),
            )
            .await;
    }
}

fn run_verify_command(root: &Path, command: &str) -> Result<()> {
    #[cfg(target_os = "windows")]
    let output = std::process::Command::new("cmd")
        .args(["/d", "/c", command])
        .current_dir(root)
        .output()?;
    #[cfg(not(target_os = "windows"))]
    let output = std::process::Command::new("sh")
        .args(["-c", command])
        .current_dir(root)
        .output()?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout = String::from_utf8_lossy(&output.stdout);
    Err(ZaalisError::tool(format!(
        "code {:?} — {}{}",
        output.status.code(),
        stderr.trim(),
        if stderr.trim().is_empty() { stdout.trim() } else { "" }
    )))
}
