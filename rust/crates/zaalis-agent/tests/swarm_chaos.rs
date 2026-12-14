use async_trait::async_trait;
use futures_util::stream::{self, StreamExt};
use serde_json::json;
use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;
use zaalis_agent::{AgentSession, SessionConfig, SessionRunMode, SwarmConfig};
use zaalis_checkpoint::CheckpointStore;
use zaalis_core::{
    now_ms, AccessKind, AgentNode, AgentState, ContextOrigin, ModelBinding, PermissionMode,
    PermissionSet, PostKind, ProviderId, RoleSpec, RosterName, SwarmRole, TaskStatus,
    Workspace as CoreWorkspace, WorkspaceMode,
};
use zaalis_exec::ExecRuntime;
use zaalis_fs::Workspace;
use zaalis_git::GitRepository;
use zaalis_guard::{AccessRequest, Guard};
use zaalis_protocol::Event;
use zaalis_providers::{
    Capabilities, Message, ModelProvider, PoolConfig, ProviderError, ProviderPool, ProviderStream,
    StopReason, ToolInvocation as ProviderToolCall, TurnEvent, TurnRequest,
};
use zaalis_store::Store;
use zaalis_tools::{
    register_exec_tools, register_filesystem_tools, Tool, ToolContext, ToolDefinition, ToolResult,
    ToolRuntime,
};

type TurnHandler = Arc<dyn Fn(&TurnRequest, usize) -> Vec<TurnEvent> + Send + Sync>;

struct DynamicProvider {
    id: ProviderId,
    handler: TurnHandler,
    requests: Mutex<Vec<TurnRequest>>,
}

impl std::fmt::Debug for DynamicProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DynamicProvider")
            .field("id", &self.id)
            .finish()
    }
}

impl DynamicProvider {
    fn new(id: ProviderId, handler: TurnHandler) -> Self {
        Self {
            id,
            handler,
            requests: Mutex::new(Vec::new()),
        }
    }

    fn call_count(&self) -> usize {
        self.requests.lock().expect("requests lock").len()
    }

    fn requests(&self) -> Vec<TurnRequest> {
        self.requests.lock().expect("requests lock").clone()
    }
}

#[async_trait]
impl ModelProvider for DynamicProvider {
    fn id(&self) -> ProviderId {
        self.id
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities::default()
    }

    async fn stream_turn(
        &self,
        request: TurnRequest,
        _cancel: CancellationToken,
    ) -> std::result::Result<ProviderStream, ProviderError> {
        let idx = {
            let mut reqs = self.requests.lock().expect("requests lock");
            let idx = reqs.len();
            reqs.push(request.clone());
            idx
        };
        let events = (self.handler)(&request, idx);
        Ok(stream::iter(events).boxed())
    }
}

#[derive(Debug)]
struct ScriptedQueueProvider {
    id: ProviderId,
    turns: Mutex<VecDeque<Vec<TurnEvent>>>,
    requests: Mutex<Vec<TurnRequest>>,
}

impl ScriptedQueueProvider {
    fn new(id: ProviderId, turns: Vec<Vec<TurnEvent>>) -> Self {
        Self {
            id,
            turns: Mutex::new(turns.into()),
            requests: Mutex::new(Vec::new()),
        }
    }

    fn requests(&self) -> Vec<TurnRequest> {
        self.requests.lock().expect("requests lock").clone()
    }
}

#[async_trait]
impl ModelProvider for ScriptedQueueProvider {
    fn id(&self) -> ProviderId {
        self.id
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities::default()
    }

    async fn stream_turn(
        &self,
        request: TurnRequest,
        _cancel: CancellationToken,
    ) -> std::result::Result<ProviderStream, ProviderError> {
        self.requests.lock().expect("requests lock").push(request);
        let events = self
            .turns
            .lock()
            .expect("turns lock")
            .pop_front()
            .ok_or_else(|| ProviderError::invalid("script épuisé"))?;
        Ok(stream::iter(events).boxed())
    }
}

fn text_turn(text: &str) -> Vec<TurnEvent> {
    vec![
        TurnEvent::TextDelta { text: text.into() },
        TurnEvent::Completed {
            reason: StopReason::EndTurn,
        },
    ]
}

fn tool_turn(calls: Vec<(&str, &str, serde_json::Value)>) -> Vec<TurnEvent> {
    let mut events: Vec<TurnEvent> = calls
        .into_iter()
        .map(|(id, name, arguments)| TurnEvent::ToolCallCompleted {
            call: ProviderToolCall {
                id: id.into(),
                name: name.into(),
                arguments,
            },
        })
        .collect();
    events.push(TurnEvent::Completed {
        reason: StopReason::ToolUse,
    });
    events
}

fn extract_prefixed_id(request: &TurnRequest, prefix: &str) -> Option<String> {
    for msg in request.messages.iter().rev() {
        let text = match msg {
            Message::User { text, .. } => text,
            Message::Tool { content, .. } => content,
            _ => continue,
        };
        if let Some(pos) = text.find(prefix) {
            let tail = &text[pos..];
            let end = tail
                .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                .unwrap_or(tail.len());
            if end > prefix.len() {
                return Some(tail[..end].to_owned());
            }
        }
    }
    None
}

fn run_git(root: &Path, args: &[&str]) {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .expect("spawn git");
    assert!(
        output.status.success(),
        "git {:?} failed: stdout={} stderr={}",
        args,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

fn init_temp_git_repo() -> (TempDir, PathBuf) {
    let dir = TempDir::new().expect("tempdir");
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).expect("create repo dir");
    run_git(&repo_dir, &["init"]);
    run_git(&repo_dir, &["config", "user.email", "swarm@zaalis.test"]);
    run_git(&repo_dir, &["config", "user.name", "Zaalis Swarm"]);
    fs::write(repo_dir.join("existing.txt"), "initial-content\n").expect("write existing");
    fs::write(repo_dir.join("to_delete.txt"), "delete-me\n").expect("write to_delete");
    run_git(&repo_dir, &["add", "-A"]);
    run_git(&repo_dir, &["commit", "-m", "initial commit"]);
    (dir, repo_dir)
}

fn coordinator_node(session: &AgentSession, provider: ProviderId) -> AgentNode {
    let mut node = AgentNode::new(
        session.id().clone(),
        RoleSpec::new("coordinator")
            .with_label("@coordinator")
            .mutating(),
        ModelBinding::new(provider, Some("coord-model".into())),
        PermissionSet::new(PermissionMode::Bypass),
        now_ms(),
    )
    .with_objective("Orchestrer le Swarm");
    node.roster_name = Some(RosterName::coordinator());
    node.swarm_role = SwarmRole::Coordinator;
    node
}

fn make_swarm_session(
    root: &Path,
    providers: Vec<Arc<dyn ModelProvider>>,
    configure: impl FnOnce(&mut SessionConfig, &mut ToolRuntime),
) -> AgentSession {
    let workspace = Workspace::open(root).expect("workspace");
    let pool = Arc::new(ProviderPool::new(PoolConfig {
        max_retries: 0,
        ..PoolConfig::default()
    }));
    for provider in providers {
        pool.register(provider);
    }
    let mut tools = ToolRuntime::new(Guard::new());
    register_filesystem_tools(&mut tools).expect("filesystem tools");
    let mut config = SessionConfig::new(workspace, SessionRunMode::Swarm);
    configure(&mut config, &mut tools);
    AgentSession::new(config, pool, Arc::new(tools))
}

async fn wait_for_event<F>(
    rx: &mut tokio::sync::broadcast::Receiver<zaalis_protocol::EventFrame>,
    timeout: Duration,
    predicate: F,
) -> zaalis_protocol::EventFrame
where
    F: Fn(&Event) -> bool,
{
    tokio::time::timeout(timeout, async {
        loop {
            match rx.recv().await {
                Ok(frame) if predicate(&frame.event) => return frame,
                Ok(_) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(e) => panic!("event stream closed: {e}"),
            }
        }
    })
    .await
    .expect("timed out waiting for event")
}

// ── Test 1: Review gate & reactive sleep/wakeup ─────────────────────────────

#[tokio::test]
async fn test_1_review_gate_and_reactive_sleep_wakeup() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("ws");
    fs::create_dir_all(&root).expect("ws dir");

    let coord_provider = Arc::new(DynamicProvider::new(
        ProviderId::Mistral,
        Arc::new(|req, idx| match idx {
            0 => tool_turn(vec![
                (
                    "c1",
                    "swarm_add_member",
                    json!({
                        "name": "verifier",
                        "brief": "Vérifie les tâches en revue.",
                        "swarm_role": "verifier",
                        "workspace_mode": "inherit",
                        "model": { "provider": "codex", "model": "verif-model" }
                    }),
                ),
                (
                    "c2",
                    "swarm_add_member",
                    json!({
                        "name": "impl",
                        "brief": "Implémente la tâche assignée.",
                        "swarm_role": "worker",
                        "workspace_mode": "inherit",
                        "model": { "provider": "claude", "model": "impl-model" }
                    }),
                ),
                (
                    "c3",
                    "swarm_thread",
                    json!({
                        "action": "create",
                        "title": "Chantier Core",
                        "description": "Tests review gate"
                    }),
                ),
            ]),
            1 => {
                let thread_id = extract_prefixed_id(req, "thr_")
                    .expect("thread id in coordinator tool response");
                tool_turn(vec![(
                    "c4",
                    "swarm_task",
                    json!({
                        "action": "create",
                        "thread_id": thread_id,
                        "title": "Implémenter gate",
                        "description": "Passe par InReview",
                        "acceptance_criteria": "Validé par @verifier",
                        "assignee": "impl"
                    }),
                )])
            }
            _ => text_turn("Équipe lancée, je passe en sommeil."),
        }),
    ));

    let worker_step = Arc::new(AtomicUsize::new(0));
    let worker_provider = Arc::new(DynamicProvider::new(
        ProviderId::Claude,
        Arc::new(move |req, _idx| {
            let Some(task_id) = extract_prefixed_id(req, "tsk_") else {
                return text_turn("Prêt, en attente d'une tâche assignée.");
            };
            match worker_step.fetch_add(1, Ordering::SeqCst) {
                0 => tool_turn(vec![(
                    "w1",
                    "swarm_task",
                    json!({
                        "action": "update",
                        "task_id": task_id,
                        "status": "done"
                    }),
                )]),
                1 => tool_turn(vec![(
                    "w2",
                    "swarm_task",
                    json!({
                        "action": "update",
                        "task_id": task_id,
                        "status": "in_review"
                    }),
                )]),
                _ => text_turn("Travail soumis en revue, je dors."),
            }
        }),
    ));

    let verif_done = Arc::new(AtomicUsize::new(0));
    let verifier_provider = Arc::new(DynamicProvider::new(
        ProviderId::Codex,
        Arc::new(move |req, _idx| {
            let Some(task_id) = extract_prefixed_id(req, "tsk_") else {
                return text_turn("Vérificateur prêt, en attente d'une tâche InReview.");
            };
            let has_in_review = req.messages.iter().any(|m| match m {
                Message::User { text, .. } => text.contains("InReview"),
                _ => false,
            });
            if !has_in_review {
                return text_turn("En attente de passage en InReview.");
            }
            if verif_done.fetch_add(1, Ordering::SeqCst) == 0 {
                tool_turn(vec![(
                    "v1",
                    "swarm_task",
                    json!({
                        "action": "update",
                        "task_id": task_id,
                        "status": "done"
                    }),
                )])
            } else {
                text_turn("Revue approuvée, tâche Done.")
            }
        }),
    ));

    let session = make_swarm_session(
        &root,
        vec![
            coord_provider.clone(),
            worker_provider.clone(),
            verifier_provider.clone(),
        ],
        |_, _| {},
    );
    let coord_id = session
        .add_root(coordinator_node(&session, ProviderId::Mistral))
        .await
        .expect("add root");

    session.run_turn("Lance l'équipe").await.expect("run_turn");

    // Verify zero busy-polling: exact expected provider invocation counts.
    assert_eq!(coord_provider.call_count(), 3);
    // Worker wakes on brief/task (possibly batched or 2 wakeups, at least 3 calls for done->error, in_review, endturn).
    let worker_reqs = worker_provider.requests();
    assert!(
        worker_reqs.len() >= 3 && worker_reqs.len() <= 5,
        "unexpected worker call count (possible busy polling): {}",
        worker_reqs.len()
    );
    // Confirm a worker request observed the review gate error tool response.
    let saw_gate_error = worker_reqs.iter().any(|r| {
        r.messages.iter().any(|m| {
            matches!(
                m,
                Message::Tool {
                    is_error: true,
                    content,
                    ..
                } if content.contains("in_review") && content.contains("@verifier")
            )
        })
    });
    assert!(
        saw_gate_error,
        "worker must receive review-gate error when attempting Done directly"
    );

    assert!(
        verifier_provider.call_count() >= 2 && verifier_provider.call_count() <= 5,
        "unexpected verifier call count: {}",
        verifier_provider.call_count()
    );

    let swarm = session.swarm().expect("swarm handle");
    let state = swarm.state_snapshot(0).await;
    assert_eq!(state.tasks.len(), 1);
    assert_eq!(state.tasks[0].status, TaskStatus::Done);

    let tree = session.tree().await;
    assert_eq!(tree.get(&coord_id).unwrap().state, AgentState::Sleeping);
    let impl_id = swarm
        .roster_id(&RosterName::parse("impl").unwrap())
        .await
        .expect("impl id");
    let verifier_id = swarm
        .roster_id(&RosterName::parse("verifier").unwrap())
        .await
        .expect("verifier id");
    assert!(matches!(
        tree.get(&impl_id).unwrap().state,
        AgentState::Sleeping | AgentState::InReview { .. }
    ));
    assert_eq!(tree.get(&verifier_id).unwrap().state, AgentState::Sleeping);

    session.close().await.expect("close");
}

// ── Test 2: Live model switch ───────────────────────────────────────────────

#[tokio::test]
async fn test_2_live_model_switch_preserves_history_on_new_provider() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("ws");
    fs::create_dir_all(&root).expect("ws dir");

    let provider_a = Arc::new(ScriptedQueueProvider::new(
        ProviderId::Mistral,
        vec![text_turn("Premier tour sur Mistral OK")],
    ));
    let provider_b = Arc::new(ScriptedQueueProvider::new(
        ProviderId::Claude,
        vec![text_turn("Reprise sur Claude OK")],
    ));

    let session = make_swarm_session(
        &root,
        vec![provider_a.clone(), provider_b.clone()],
        |_, _| {},
    );
    let coord_id = session
        .add_root(coordinator_node(&session, ProviderId::Mistral))
        .await
        .expect("add root");
    let swarm = session.swarm().expect("swarm");
    let mut events = session.subscribe();

    let impl_node = swarm
        .add_member(
            RosterName::parse("impl").unwrap(),
            "Exécute la tâche initiale".into(),
            RoleSpec::new("impl").with_label("@impl").mutating(),
            SwarmRole::Worker,
            Some(ModelBinding::new(ProviderId::Mistral, Some("m1".into()))),
            Some(PermissionSet::new(PermissionMode::Bypass)),
            None,
            WorkspaceMode::Inherit,
            ContextOrigin::Fresh,
            Some(coord_id),
            RosterName::coordinator(),
        )
        .await
        .expect("add impl");

    // Wait for @impl to finish turn 1 on provider_a and enter Sleeping.
    wait_for_event(&mut events, Duration::from_secs(5), |ev| {
        matches!(
            ev,
            Event::AgentStateChanged { agent_id, state: AgentState::Sleeping } if agent_id == &impl_node.id
        )
    })
    .await;

    assert_eq!(provider_a.requests().len(), 1);
    assert_eq!(provider_b.requests().len(), 0);

    let new_binding = ModelBinding::new(ProviderId::Claude, Some("claude-sonnet-4".into()));
    let switched = swarm
        .switch_member_model(
            Some(impl_node.id.clone()),
            None,
            new_binding.clone(),
            "quota épuisé".into(),
        )
        .await
        .expect("switch_member_model");
    assert_eq!(switched.model, new_binding);

    // Confirm Event::AgentModelSwitched emitted.
    let switched_ev = wait_for_event(&mut events, Duration::from_secs(5), |ev| {
        matches!(ev, Event::AgentModelSwitched { agent_id, .. } if agent_id == &impl_node.id)
    })
    .await;
    match switched_ev.event {
        Event::AgentModelSwitched {
            previous,
            current,
            reason,
            ..
        } => {
            assert_eq!(previous.provider, ProviderId::Mistral);
            assert_eq!(current, new_binding);
            assert_eq!(reason, "quota épuisé");
        }
        _ => unreachable!(),
    }

    // Wait for @impl to wake on ModelSwitched, run on provider_b, and return to Sleeping.
    wait_for_event(&mut events, Duration::from_secs(5), |ev| {
        matches!(
            ev,
            Event::AgentStateChanged { agent_id, state: AgentState::Sleeping } if agent_id == &impl_node.id
        )
    })
    .await;

    let b_reqs = provider_b.requests();
    assert_eq!(b_reqs.len(), 1);
    assert_eq!(b_reqs[0].binding.provider, ProviderId::Claude);
    assert_eq!(b_reqs[0].binding.model.as_deref(), Some("claude-sonnet-4"));
    assert!(
        b_reqs[0].messages.iter().any(|m| matches!(
            m,
            Message::Assistant { text, .. } if text.contains("Premier tour sur Mistral OK")
        )),
        "prior conversation history must be preserved across model switch: {:?}",
        b_reqs[0].messages
    );
    assert!(
        b_reqs[0].messages.iter().any(|m| matches!(
            m,
            Message::User { text, .. } if text.contains("quota épuisé")
        )),
        "switch reason wakeup must be delivered to new provider"
    );

    session.close().await.expect("close");
}

// ── Test 3: Watchdog @monitor stall detection & escalation cap ──────────────

#[tokio::test]
async fn test_3_watchdog_stall_detection_and_single_escalation_post() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("ws");
    fs::create_dir_all(&root).expect("ws dir");

    let provider = Arc::new(DynamicProvider::new(
        ProviderId::Mistral,
        Arc::new(|_req, _idx| text_turn("En veille sans action.")),
    ));

    let session = make_swarm_session(&root, vec![provider], |cfg, _| {
        cfg.swarm_config = SwarmConfig {
            stall_timeout_ms: 80,
            watchdog_poll_ms: 50,
            watchdog_max_nudges: 2,
            max_members: 16,
        };
    });
    let coord_id = session
        .add_root(coordinator_node(&session, ProviderId::Mistral))
        .await
        .expect("add root");
    let swarm = session.swarm().expect("swarm");
    let mut events = session.subscribe();

    // Add a sleeping @worker and an open task so open work exists while actors stay idle.
    let worker = swarm
        .add_member(
            RosterName::parse("worker").unwrap(),
            "En attente".into(),
            RoleSpec::new("worker").with_label("@worker"),
            SwarmRole::Worker,
            Some(ModelBinding::new(ProviderId::Mistral, Some("w".into()))),
            Some(PermissionSet::new(PermissionMode::Bypass)),
            None,
            WorkspaceMode::Inherit,
            ContextOrigin::Fresh,
            Some(coord_id),
            RosterName::coordinator(),
        )
        .await
        .expect("add worker");

    let thread = swarm
        .create_thread("Thread bloqué".into(), "Test watchdog".into())
        .await
        .expect("create_thread");
    let _task = swarm
        .create_task(
            thread.id,
            "Tâche bloquée".into(),
            "Ne bouge pas".into(),
            "Watchdog escalade".into(),
            Some(RosterName::parse("worker").unwrap()),
            None,
            Vec::new(),
            Vec::new(),
        )
        .await
        .expect("create_task");

    // Start the turn so ensure_watchdog runs, worker/coordinator settle back into Sleeping.
    session.run_turn("Démarre et dors").await.expect("run_turn");
    assert_eq!(
        session.tree().await.get(&worker.id).unwrap().state,
        AgentState::Sleeping
    );

    // Wait for the escalation post once nudges == 3 (max_nudges + 1).
    wait_for_event(&mut events, Duration::from_secs(5), |ev| {
        matches!(
            ev,
            Event::BoardPosted { post }
                if post.body.contains("Swarm bloqué après le maximum de relances watchdog. Intervention utilisateur requise.")
        )
    })
    .await;

    // Wait several more watchdog poll cycles to verify the escalation post is NOT duplicated.
    tokio::time::sleep(Duration::from_millis(250)).await;

    let mut watchdog_triggers = 0_usize;
    let mut escalation_posts = 0_usize;
    for post in swarm.state_snapshot(0).await.posts {
        if post.kind == PostKind::Watchdog {
            watchdog_triggers += 1;
        }
        if post.body
            == "Swarm bloqué après le maximum de relances watchdog. Intervention utilisateur requise."
        {
            escalation_posts += 1;
        }
    }

    assert_eq!(
        watchdog_triggers, 2,
        "expected exactly watchdog_max_nudges=2 watchdog nudges"
    );
    assert_eq!(
        escalation_posts, 1,
        "escalation message must be posted ONCE when nudges == max_nudges + 1"
    );

    session.close().await.expect("close");
}

// ── Test 4: Worktree Merge Queue & CheckpointStore rollback ─────────────────

#[tokio::test]
async fn test_4_merge_queue_checkpoint_rollback_and_clean_land() {
    let (dir, repo_dir) = init_temp_git_repo();
    let ckpt_dir = dir.path().join("checkpoints");
    let db_path = dir.path().join("zaalis.db");

    let workspace = Workspace::open(&repo_dir).expect("workspace");
    let checkpoints = CheckpointStore::open(&ckpt_dir, workspace).expect("checkpoints");
    let store = Arc::new(Store::open(&db_path).expect("store"));

    let provider = Arc::new(ScriptedQueueProvider::new(
        ProviderId::Mistral,
        vec![text_turn("worker ready")],
    ));
    let session = make_swarm_session(&repo_dir, vec![provider], |cfg, _| {
        cfg.usage_store = Some(Arc::clone(&store));
        cfg.checkpoints = Some(checkpoints);
    });
    let coord_id = session
        .add_root(coordinator_node(&session, ProviderId::Mistral))
        .await
        .expect("add root");
    let swarm = session.swarm().expect("swarm");
    let mut events = session.subscribe();

    let worker = swarm
        .add_member(
            RosterName::parse("builder").unwrap(),
            "Travaille dans un worktree".into(),
            RoleSpec::new("builder").with_label("@builder").mutating(),
            SwarmRole::Worker,
            Some(ModelBinding::new(ProviderId::Mistral, Some("b".into()))),
            Some(PermissionSet::new(PermissionMode::Bypass)),
            None,
            WorkspaceMode::Branch,
            ContextOrigin::Fresh,
            Some(coord_id),
            RosterName::coordinator(),
        )
        .await
        .expect("add worker");

    wait_for_event(&mut events, Duration::from_secs(5), |ev| {
        matches!(
            ev,
            Event::AgentStateChanged { agent_id, state: AgentState::Sleeping } if agent_id == &worker.id
        )
    })
    .await;

    let wt_path = match worker.workspace {
        Some(CoreWorkspace::Worktree { ref path, .. }) => PathBuf::from(path),
        other => panic!("expected worktree workspace, got {other:?}"),
    };

    // Mutate inside the worker's worktree: create text, modify existing, delete existing, write binary.
    fs::write(wt_path.join("created.txt"), "new-file\n").expect("create text");
    fs::write(wt_path.join("existing.txt"), "updated-content\n").expect("modify text");
    fs::remove_file(wt_path.join("to_delete.txt")).expect("delete existing");
    let binary_bytes = [0u8, 159, 146, 150];
    fs::write(wt_path.join("blob.bin"), binary_bytes).expect("write binary");

    let thread = swarm
        .create_thread("Landing".into(), "Merge queue test".into())
        .await
        .expect("thread");
    let task = swarm
        .create_task(
            thread.id,
            "Land changes".into(),
            "Apply patch safely".into(),
            "All files landed".into(),
            Some(RosterName::parse("builder").unwrap()),
            None,
            Vec::new(),
            Vec::new(),
        )
        .await
        .expect("task");

    // 1. Failing verify command -> land() must fail and CheckpointStore must roll back root workspace.
    let failing_cmd = if cfg!(windows) { "exit /b 1" } else { "false" };
    let fail_res = swarm
        .land(&worker.id, Some(&task.id), Some(failing_cmd))
        .await;
    assert!(fail_res.is_err(), "land with failing verify command must fail");

    assert!(
        !repo_dir.join("created.txt").exists(),
        "created.txt must be removed on checkpoint rollback"
    );
    assert!(
        !repo_dir.join("blob.bin").exists(),
        "blob.bin must be removed on checkpoint rollback"
    );
    assert_eq!(
        fs::read_to_string(repo_dir.join("existing.txt")).expect("read existing"),
        "initial-content\n"
    );
    assert_eq!(
        fs::read_to_string(repo_dir.join("to_delete.txt")).expect("read to_delete"),
        "delete-me\n"
    );

    let bounced_task = swarm
        .state_snapshot(0)
        .await
        .tasks
        .into_iter()
        .find(|t| t.id == task.id)
        .expect("task present");
    assert_eq!(bounced_task.status, TaskStatus::ChangesRequested);

    // 2. Succeeding verify command -> all additions, edits, binary bytes, and deletions land cleanly.
    let landed = swarm
        .land(&worker.id, Some(&task.id), Some("git status --short"))
        .await
        .expect("land should succeed");
    assert_eq!(landed.status, "landed");
    assert_eq!(landed.files, 4);

    assert_eq!(
        fs::read_to_string(repo_dir.join("created.txt")).expect("read created"),
        "new-file\n"
    );
    assert_eq!(
        fs::read_to_string(repo_dir.join("existing.txt")).expect("read existing"),
        "updated-content\n"
    );
    assert!(
        !repo_dir.join("to_delete.txt").exists(),
        "to_delete.txt must be deleted after successful land"
    );
    assert_eq!(
        fs::read(repo_dir.join("blob.bin")).expect("read binary"),
        binary_bytes
    );

    let entries = swarm.merge_entries().await;
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].status, "rejected");
    assert_eq!(entries[1].status, "landed");

    swarm
        .kill_member(Some(worker.id.clone()), None, true)
        .await
        .expect("cleanup worktree");
    session.close().await.expect("close");
}

// ── Test 5: Daemon restart & SQLite v3 recovery + @mention revival ──────────

#[tokio::test]
async fn test_5_sqlite_v3_recovery_and_mention_revival_of_stopped_member() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("ws");
    fs::create_dir_all(&root).expect("ws dir");
    let db_path = dir.path().join("zaalis.db");

    let saved_snapshot;
    let worker_id;
    let goal_title = "Objectif Persistant";
    let thread_title = "Thread SQLite";
    let task_title = "Tâche Récupérée";

    {
        let store = Arc::new(Store::open(&db_path).expect("open store"));
        assert_eq!(store.schema_version().expect("schema v3"), 3);

        let provider1 = Arc::new(ScriptedQueueProvider::new(
            ProviderId::Mistral,
            vec![text_turn("Tour initial avant redémarrage")],
        ));
        let session1 = make_swarm_session(&root, vec![provider1], |cfg, _| {
            cfg.usage_store = Some(Arc::clone(&store));
        });
        let coord_id = session1
            .add_root(coordinator_node(&session1, ProviderId::Mistral))
            .await
            .expect("add root");
        // Ensure sessions row exists in SQLite before Swarm FK writes.
        let init_snap = session1.snapshot().await;
        store
            .save_session(
                session1.id(),
                &serde_json::to_value(&init_snap).unwrap(),
                "active",
            )
            .expect("save initial session");

        let swarm1 = session1.swarm().expect("swarm1");
        let mut events1 = session1.subscribe();

        swarm1
            .set_goal(goal_title.into(), "Tester la reprise à froid".into())
            .await
            .expect("set_goal");
        let thread = swarm1
            .create_thread(thread_title.into(), "Persistance v3".into())
            .await
            .expect("create_thread");
        let _task = swarm1
            .create_task(
                thread.id.clone(),
                task_title.into(),
                "Doit survivre au redémarrage".into(),
                "État restauré".into(),
                None,
                None,
                Vec::new(),
                Vec::new(),
            )
            .await
            .expect("create_task");

        let worker = swarm1
            .add_member(
                RosterName::parse("impl").unwrap(),
                "Premier brief avant arrêt".into(),
                RoleSpec::new("impl").with_label("@impl").mutating(),
                SwarmRole::Worker,
                Some(ModelBinding::new(ProviderId::Mistral, Some("m".into()))),
                Some(PermissionSet::new(PermissionMode::Bypass)),
                None,
                WorkspaceMode::Inherit,
                ContextOrigin::Fresh,
                Some(coord_id),
                RosterName::coordinator(),
            )
            .await
            .expect("add worker");
        worker_id = worker.id.clone();

        wait_for_event(&mut events1, Duration::from_secs(5), |ev| {
            matches!(
                ev,
                Event::AgentStateChanged { agent_id, state: AgentState::Sleeping } if agent_id == &worker_id
            )
        })
        .await;

        swarm1
            .post_message(
                RosterName::coordinator(),
                PostKind::Progress,
                "Point d'étape sauvegardé".into(),
                Some(thread.id),
                None,
                Vec::new(),
            )
            .await
            .expect("post_message");

        saved_snapshot = session1.snapshot().await;
        store
            .save_session(
                session1.id(),
                &serde_json::to_value(&saved_snapshot).unwrap(),
                "active",
            )
            .expect("save final session");
        session1.close().await.expect("close session1");
    }

    // Reopen SQLite store and build a fresh AgentSession with matching SessionConfig.
    let store2 = Arc::new(Store::open(&db_path).expect("reopen store"));
    let provider2 = Arc::new(ScriptedQueueProvider::new(
        ProviderId::Mistral,
        vec![text_turn("Membre réveillé après reprise")],
    ));
    let session2 = make_swarm_session(&root, vec![provider2.clone()], |cfg, _| {
        cfg.session_id = saved_snapshot.session_id.clone();
        cfg.usage_store = Some(Arc::clone(&store2));
    });
    session2
        .restore(saved_snapshot)
        .await
        .expect("restore snapshot & swarm store");

    let swarm2 = session2.swarm().expect("swarm2");
    let recovered = swarm2.state_snapshot(0).await;
    assert_eq!(recovered.title, goal_title);
    assert_eq!(
        recovered.goal.as_ref().map(|g| g.title.as_str()),
        Some(goal_title)
    );
    assert_eq!(recovered.threads.len(), 1);
    assert_eq!(recovered.threads[0].title, thread_title);
    assert_eq!(recovered.tasks.len(), 1);
    assert_eq!(recovered.tasks[0].title, task_title);
    assert!(
        recovered
            .posts
            .iter()
            .any(|p| p.body == "Point d'étape sauvegardé"),
        "board posts must recover from SQLite"
    );

    // Worker must be in AgentState::Stopped right after restore.
    assert_eq!(
        session2.tree().await.get(&worker_id).unwrap().state,
        AgentState::Stopped
    );

    let mut events2 = session2.subscribe();
    swarm2
        .post_message(
            RosterName::coordinator(),
            PostKind::Progress,
            "@impl reprends après redémarrage".into(),
            None,
            None,
            Vec::new(),
        )
        .await
        .expect("mention @impl");

    wait_for_event(&mut events2, Duration::from_secs(5), |ev| {
        matches!(
            ev,
            Event::AgentStateChanged { agent_id, state: AgentState::Sleeping } if agent_id == &worker_id
        )
    })
    .await;

    let reqs = provider2.requests();
    assert_eq!(reqs.len(), 1);
    assert!(
        reqs[0].messages.iter().any(|m| matches!(
            m,
            Message::User { text, .. } if text.contains("@impl reprends après redémarrage")
        )),
        "revived Stopped member must receive the new @mention post"
    );

    session2.close().await.expect("close session2");
}

// ── Test 6: Dirty worktree kill protection & forced discard ─────────────────

#[tokio::test]
async fn test_6_dirty_worktree_kill_protection_and_forced_discard() {
    let (_dir, repo_dir) = init_temp_git_repo();
    let provider = Arc::new(ScriptedQueueProvider::new(
        ProviderId::Mistral,
        vec![text_turn("ready")],
    ));
    let session = make_swarm_session(&repo_dir, vec![provider], |_, _| {});
    let coord_id = session
        .add_root(coordinator_node(&session, ProviderId::Mistral))
        .await
        .expect("add root");
    let swarm = session.swarm().expect("swarm");
    let mut events = session.subscribe();

    let worker = swarm
        .add_member(
            RosterName::parse("dirty").unwrap(),
            "Modifie un fichier".into(),
            RoleSpec::new("dirty").with_label("@dirty").mutating(),
            SwarmRole::Worker,
            Some(ModelBinding::new(ProviderId::Mistral, Some("d".into()))),
            Some(PermissionSet::new(PermissionMode::Bypass)),
            None,
            WorkspaceMode::Branch,
            ContextOrigin::Fresh,
            Some(coord_id),
            RosterName::coordinator(),
        )
        .await
        .expect("add dirty worker");

    wait_for_event(&mut events, Duration::from_secs(5), |ev| {
        matches!(
            ev,
            Event::AgentStateChanged { agent_id, state: AgentState::Sleeping } if agent_id == &worker.id
        )
    })
    .await;

    let wt_path = match worker.workspace {
        Some(CoreWorkspace::Worktree { ref path, .. }) => PathBuf::from(path),
        other => panic!("expected worktree, got {other:?}"),
    };
    assert!(wt_path.is_dir());

    // Dirty the worktree with both a modified tracked file and an untracked file.
    fs::write(wt_path.join("existing.txt"), "dirty edit\n").expect("modify tracked");
    fs::write(wt_path.join("untracked.txt"), "uncommitted\n").expect("create untracked");

    // Kill without discard_unmerged must fail and keep worktree intact.
    let err = swarm
        .kill_member(Some(worker.id.clone()), None, false)
        .await
        .expect_err("dirty worktree kill without discard_unmerged must fail");
    assert!(
        err.message.contains("modifications") || err.message.contains("dirty"),
        "unexpected error: {}",
        err.message
    );
    assert!(wt_path.exists(), "worktree must remain intact after refusal");

    // Kill with discard_unmerged=true must succeed and remove worktree.
    let killed = swarm
        .kill_member(Some(worker.id.clone()), None, true)
        .await
        .expect("forced kill must succeed");
    assert_eq!(killed, worker.id);
    assert!(!wt_path.exists(), "worktree directory must be removed");
    assert_eq!(
        session.tree().await.get(&worker.id).unwrap().state,
        AgentState::Killed
    );
    let repo = GitRepository::open(&repo_dir).expect("open repo");
    assert!(
        !repo.worktrees().expect("worktrees").iter().any(|w| Path::new(&w.path) == wt_path),
        "git worktree list must no longer contain removed worktree"
    );

    session.close().await.expect("close");
}

// ── Test 7: Role-scoped MCP allowlist & ZAALIS_WORKTREE_SLOT / PORT_OFFSET ──

#[derive(Debug)]
struct FakeMcpServerTool {
    invocations: Arc<AtomicUsize>,
    seen_servers: Arc<Mutex<Vec<String>>>,
}

#[async_trait]
impl Tool for FakeMcpServerTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "mcp".into(),
            description: "Outil MCP simulé".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "server": { "type": "string" },
                    "tool": { "type": "string" }
                },
                "required": ["server"]
            }),
        }
    }

    fn access(&self, _input: &serde_json::Value, context: &ToolContext) -> zaalis_core::Result<AccessRequest> {
        Ok(AccessRequest::new(context.agent_id.clone(), "mcp", AccessKind::Mcp))
    }

    async fn execute(
        &self,
        input: serde_json::Value,
        _context: ToolContext,
        _cancel: CancellationToken,
    ) -> zaalis_core::Result<ToolResult> {
        self.invocations.fetch_add(1, Ordering::SeqCst);
        let srv = input
            .get("server")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_owned();
        self.seen_servers.lock().expect("seen lock").push(srv.clone());
        Ok(ToolResult {
            summary: format!("mcp {srv} ok"),
            value: json!({ "server": srv, "ok": true }),
        })
    }
}

#[tokio::test]
async fn test_7_role_scoped_mcp_allowlist_and_worktree_env_vars() {
    let (_dir, repo_dir) = init_temp_git_repo();
    let mcp_invocations = Arc::new(AtomicUsize::new(0));
    let seen_servers = Arc::new(Mutex::new(Vec::new()));
    let fake_mcp = FakeMcpServerTool {
        invocations: Arc::clone(&mcp_invocations),
        seen_servers: Arc::clone(&seen_servers),
    };

    let run_cmd = if cfg!(windows) {
        "cmd /c echo %ZAALIS_WORKTREE_SLOT%-%ZAALIS_PORT_OFFSET%"
    } else {
        "printf '%s-%s' \"$ZAALIS_WORKTREE_SLOT\" \"$ZAALIS_PORT_OFFSET\""
    };

    let provider = Arc::new(ScriptedQueueProvider::new(
        ProviderId::Mistral,
        vec![
            // Round 1: call disallowed MCP server -> must be denied before FakeMcpServerTool::execute runs.
            tool_turn(vec![(
                "m1",
                "mcp",
                json!({ "server": "other_srv", "tool": "ping" }),
            )]),
            // Round 2: call allowed MCP server + run shell command in worktree.
            tool_turn(vec![
                (
                    "m2",
                    "mcp",
                    json!({ "server": "allowed_srv", "tool": "ping" }),
                ),
                ("r1", "run", json!({ "command": run_cmd })),
            ]),
            text_turn("Vérification MCP et env terminée."),
        ],
    ));

    let exec_runtime = ExecRuntime::new(&repo_dir).expect("exec runtime");
    let session = make_swarm_session(&repo_dir, vec![provider.clone()], |_, tools| {
        tools.register(fake_mcp).expect("register fake mcp");
        register_exec_tools(tools, exec_runtime).expect("register exec tools");
    });
    let coord_id = session
        .add_root(coordinator_node(&session, ProviderId::Mistral))
        .await
        .expect("add root");
    let swarm = session.swarm().expect("swarm");
    let mut events = session.subscribe();

    let restricted_role = RoleSpec::new("restricted")
        .with_label("@restricted")
        .mutating()
        .with_allowed_mcp_servers(vec!["allowed_srv".into()]);

    let worker = swarm
        .add_member(
            RosterName::parse("restricted").unwrap(),
            "Teste MCP et variables de worktree".into(),
            restricted_role,
            SwarmRole::Worker,
            Some(ModelBinding::new(ProviderId::Mistral, Some("r".into()))),
            Some(PermissionSet::new(PermissionMode::Bypass)),
            None,
            WorkspaceMode::Branch,
            ContextOrigin::Fresh,
            Some(coord_id),
            RosterName::coordinator(),
        )
        .await
        .expect("add restricted worker");

    wait_for_event(&mut events, Duration::from_secs(5), |ev| {
        matches!(
            ev,
            Event::AgentStateChanged { agent_id, state: AgentState::Sleeping } if agent_id == &worker.id
        )
    })
    .await;

    // 1. Only the allowed MCP server actually reached execute(); disallowed one was blocked pre-dispatch.
    assert_eq!(mcp_invocations.load(Ordering::SeqCst), 1);
    assert_eq!(*seen_servers.lock().unwrap(), vec!["allowed_srv".to_owned()]);

    let reqs = provider.requests();
    assert_eq!(reqs.len(), 3);

    // Round 2 messages must include the Denied tool outcome for "other_srv".
    let denied_msg = reqs[1].messages.iter().any(|m| {
        matches!(
            m,
            Message::Tool { is_error: true, content, .. }
                if content.contains("other_srv") && content.contains("non autorisé")
        )
    });
    assert!(denied_msg, "disallowed MCP server must return denied outcome");

    // Round 3 messages must include the `run` stdout containing `<slot>-<offset>`.
    let mut found_slot_output = None;
    for msg in &reqs[2].messages {
        if let Message::Tool {
            is_error: false,
            content,
            ..
        } = msg
        {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(content) {
                if let Some(stdout) = val
                    .get("stdout")
                    .or_else(|| val.pointer("/result/stdout"))
                    .and_then(|s| s.as_str())
                {
                    found_slot_output = Some(stdout.trim().to_owned());
                }
            } else if content.contains('-') {
                found_slot_output = Some(content.clone());
            }
        }
    }
    let out = found_slot_output.expect("run tool stdout in round 3");
    let parts: Vec<&str> = out.split('-').collect();
    assert_eq!(parts.len(), 2, "expected `<slot>-<offset>`, got `{out}`");
    let slot: u16 = parts[0].trim().parse().expect("numeric ZAALIS_WORKTREE_SLOT");
    let offset: u16 = parts[1].trim().parse().expect("numeric ZAALIS_PORT_OFFSET");
    assert!((1..=64).contains(&slot), "slot out of range: {slot}");
    assert_eq!(offset, slot * 100, "offset must equal slot * 100");

    swarm
        .kill_member(Some(worker.id.clone()), None, true)
        .await
        .expect("cleanup worktree");
    session.close().await.expect("close");
}
