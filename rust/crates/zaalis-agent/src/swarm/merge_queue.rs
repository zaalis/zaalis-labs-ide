use crate::session::SessionInner;
use crate::swarm::SwarmRuntime;
use std::path::Path;
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock};
use zaalis_core::{
    AgentId, PostKind, Result, RosterName, SwarmRole, TaskId, TaskStatus, Workspace as AgentWorkspace,
    ZaalisError,
};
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
        let isolated = node
            .workspace
            .clone()
            .filter(|workspace| !matches!(workspace, AgentWorkspace::Direct))
            .ok_or_else(|| {
                ZaalisError::invalid("ce membre ne dispose pas d'un espace isolé à intégrer")
            })?;
        let branch = match &isolated {
            AgentWorkspace::Worktree { branch, .. } => branch.clone(),
            _ => "snapshot".to_owned(),
        };

        let position = (self.entries.read().await.len() + 1) as u32;
        session.events.emit(Event::MergeQueued {
            agent_id: agent_id.clone(),
            branch: branch.clone(),
            position,
        });

        let root = &session.config.workspace;
        let paths = crate::integrate::pending_paths(root, &isolated)?;
        if paths.is_empty() {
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

        if let Some(store) = &session.config.checkpoints {
            store.create(&paths, Some(format!("pre-land:{agent_id}")))?;
        }

        let applied = match crate::integrate::apply(root, &isolated) {
            Ok(applied) => applied,
            Err(error) => {
                let msg = format!("Conflit d'intégration sur {branch} : {}", error.message);
                self.handle_land_failure(swarm, session, agent_id, &node.roster_name, &branch, task_id, msg.clone())
                    .await;
                return Err(ZaalisError::invalid(msg));
            }
        };

        if let Some(cmd) = verify_command.map(str::trim).filter(|c| !c.is_empty()) {
            let directory = root.root().to_path_buf();
            let command = cmd.to_owned();
            let checked = tokio::task::spawn_blocking(move || {
                run_verify_command(&directory, &command, VERIFY_TIMEOUT)
            })
            .await
            .map_err(|error| ZaalisError::internal(error.to_string()))
            .and_then(|result| result);
            if let Err(verify_err) = checked {
                let rollback = match applied.undo() {
                    Ok(()) => "intégration annulée".to_owned(),
                    Err(error) => format!("ANNULATION INCOMPLÈTE : {}", error.message),
                };
                let msg = format!(
                    "Vérification post-intégration `{cmd}` en échec ({rollback}) : {}",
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
        crate::integrate::accept(root, &isolated)?;

        for edit in &applied.files {
            session.events.emit(Event::DiffAvailable {
                agent_id: agent_id.clone(),
                path: edit.path.clone(),
                diff: edit.diff.clone(),
                added: edit.added,
                removed: edit.removed,
            });
        }
        let files_count = applied.files.len() as u32;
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

const VERIFY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(600);

fn run_verify_command(root: &Path, command: &str, timeout: std::time::Duration) -> Result<()> {
    // Output goes to files: a full pipe would block the command forever.
    let stamp = format!("zaalis-verify-{}-{}", std::process::id(), zaalis_core::now_ms());
    let out_path = std::env::temp_dir().join(format!("{stamp}.out"));
    let err_path = std::env::temp_dir().join(format!("{stamp}.err"));
    #[cfg(target_os = "windows")]
    let mut process = {
        let mut process = std::process::Command::new("cmd");
        process.args(["/d", "/c", command]);
        process
    };
    #[cfg(not(target_os = "windows"))]
    let mut process = {
        let mut process = std::process::Command::new("sh");
        process.args(["-c", command]);
        process
    };
    let mut child = process
        .current_dir(root)
        .stdin(std::process::Stdio::null())
        .stdout(std::fs::File::create(&out_path)?)
        .stderr(std::fs::File::create(&err_path)?)
        .spawn()?;
    let deadline = std::time::Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break Some(status);
        }
        if std::time::Instant::now() >= deadline {
            // Take the whole process tree down, not only the shell.
            #[cfg(target_os = "windows")]
            let _ = std::process::Command::new("taskkill")
                .args(["/T", "/F", "/PID", &child.id().to_string()])
                .output();
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    };
    let read = |path: &Path| {
        String::from_utf8_lossy(&std::fs::read(path).unwrap_or_default())
            .trim()
            .to_owned()
    };
    let (stdout, stderr) = (read(&out_path), read(&err_path));
    let _ = std::fs::remove_file(&out_path);
    let _ = std::fs::remove_file(&err_path);
    let Some(status) = status else {
        return Err(ZaalisError::tool(format!(
            "commande interrompue après {} s",
            timeout.as_secs()
        )));
    };
    if status.success() {
        return Ok(());
    }
    let detail = if stderr.is_empty() { stdout } else { stderr };
    let tail: String = {
        let chars: Vec<char> = detail.chars().collect();
        chars[chars.len().saturating_sub(4_000)..].iter().collect()
    };
    Err(ZaalisError::tool(format!("code {:?} — {tail}", status.code())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_verify_command_reports_failure_and_is_bounded_in_time() {
        let dir = std::env::temp_dir();
        assert!(run_verify_command(&dir, "exit 0", VERIFY_TIMEOUT).is_ok());
        assert!(run_verify_command(&dir, "exit 3", VERIFY_TIMEOUT).is_err());
        let slow = if cfg!(windows) { "ping -n 30 127.0.0.1" } else { "sleep 30" };
        let started = std::time::Instant::now();
        let error = run_verify_command(&dir, slow, std::time::Duration::from_secs(1))
            .expect_err("timeout");
        assert!(error.message.contains("interrompue"));
        assert!(started.elapsed() < std::time::Duration::from_secs(10));
    }
}
