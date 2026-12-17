//! Stateful JSON-RPC facade shared by the IDE and CLI transports.

pub mod providers;
pub mod transport;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::{broadcast, RwLock};
use zaalis_agent::{
    AgentSession, AgentSessionSnapshot, BudgetAnswer, PlanAnswer, SessionConfig, SessionRunMode,
};
use zaalis_checkpoint::CheckpointStore;
use zaalis_core::{
    now_ms, AgentId, AgentNode, PermissionSet, Result, RoleSpec, RosterName, SessionId, SwarmRole,
    WorkspaceMode, ContextOrigin, ZaalisError,
};
use zaalis_exec::ExecRuntime;
use zaalis_fs::Workspace;
use zaalis_protocol::{
    event_notification, AgentAddParams, AgentRemoveParams, AgentResult, AgentUpdateParams,
    BudgetExtendParams, CheckpointRestoreParams, ClientMethod, HealthResult, ModelsListResult,
    PermissionDecideParams, PlanDecisionParams, ProviderCapabilitiesInfo, ProviderInfo, RpcError,
    RpcMessage, RpcRequest, RpcResponse, SandboxCapabilitiesInfo, SessionCancelParams,
    SessionCreateParams, SessionCreateResult, SessionInspectResult, SessionMode,
    SessionPromptParams, SessionResumeParams, SessionUsageResult, SwarmMemberAddParams,
    SwarmMemberKillParams, SwarmMemberModelParams, SwarmMergeLandParams, SwarmMergeStatusParams,
    SwarmMergeStatusResult, SwarmPostParams, SwarmStateParams, SwarmTaskCreateParams,
    SwarmTaskUpdateParams, SwarmThreadCreateParams, SwarmThreadUpdateParams, ToolInfo,
    ToolsListParams, ToolsListResult, PROTOCOL_VERSION,
};
use zaalis_providers::{PoolConfig, ProviderPool};
use zaalis_store::Store;
use zaalis_tools::{
    register_checkpoint_tools, register_exec_tools, register_filesystem_tools, register_git_tools,
    register_todo_tool, ToolRuntime,
};

#[derive(Debug)]
struct ManagedSession {
    runtime: AgentSession,
    checkpoints: CheckpointStore,
}

/// Writes permanent approvals to the database, scoped to one workspace.
///
/// A failed write is logged and swallowed: the tool call the user just approved
/// must still run. The cost is that the approval reverts to session-only, which
/// is the safe direction to fail in.
#[derive(Debug)]
struct StoredRules {
    store: Arc<Store>,
    workspace: String,
}

impl zaalis_tools::RuleSink for StoredRules {
    fn persist(&self, rule: &zaalis_core::PermissionRule) {
        let Some(pattern) = rule.pattern.as_deref() else {
            return;
        };
        if let Err(error) =
            self.store
                .save_permission_grant(&self.workspace, rule.kind.rule_prefix(), pattern)
        {
            eprintln!("agentd: règle « {rule} » non enregistrée — {}", error.message);
        }
    }
}

#[derive(Debug)]
pub struct DispatchOutput {
    pub response: RpcResponse,
    pub replay: Vec<RpcMessage>,
}

#[derive(Debug)]
pub struct Daemon {
    started: Instant,
    providers: Arc<ProviderPool>,
    store: Arc<Store>,
    checkpoint_root: PathBuf,
    sessions: Arc<RwLock<HashMap<SessionId, Arc<ManagedSession>>>>,
    events: broadcast::Sender<zaalis_protocol::EventFrame>,
}

impl Daemon {
    pub fn new(
        providers: Arc<ProviderPool>,
        store: Arc<Store>,
        checkpoint_root: impl AsRef<Path>,
    ) -> Result<Self> {
        std::fs::create_dir_all(checkpoint_root.as_ref())?;
        let checkpoint_root = dunce::canonicalize(checkpoint_root)?;
        let (events, _) = broadcast::channel(16_384);
        Ok(Self {
            started: Instant::now(),
            providers,
            store,
            checkpoint_root,
            sessions: Arc::new(RwLock::new(HashMap::new())),
            events,
        })
    }

    pub fn subscribe(&self) -> broadcast::Receiver<zaalis_protocol::EventFrame> {
        self.events.subscribe()
    }

    pub async fn dispatch(&self, request: RpcRequest) -> DispatchOutput {
        let id = request.id.clone();
        let result = self.dispatch_inner(&request).await;
        match result {
            Ok((value, replay)) => DispatchOutput {
                response: RpcResponse::ok(id, value),
                replay,
            },
            Err(error) => DispatchOutput {
                response: RpcResponse::err(id, error),
                replay: Vec::new(),
            },
        }
    }

    async fn dispatch_inner(
        &self,
        request: &RpcRequest,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let method = ClientMethod::parse(&request.method)
            .ok_or_else(|| RpcError::method_not_found(&request.method))?;
        match method {
            ClientMethod::Health => Ok((
                serde_json::to_value(HealthResult {
                    version: format!("{};protocol={PROTOCOL_VERSION}", env!("CARGO_PKG_VERSION")),
                    sessions: self.sessions.read().await.len() as u32,
                    uptime_ms: self.started.elapsed().as_millis() as u64,
                    sandbox: sandbox_info(),
                })
                .map_err(internal)?,
                Vec::new(),
            )),
            ClientMethod::SessionCreate => self.create(params(request)?).await,
            ClientMethod::SessionResume => self.resume(params(request)?).await,
            ClientMethod::SessionPrompt => self.prompt(params(request)?).await,
            ClientMethod::SessionCancel => self.cancel(params(request)?).await,
            ClientMethod::SessionClose => self.close(params(request)?).await,
            ClientMethod::SessionUsage => self.usage(params(request)?).await,
            ClientMethod::SessionInspect => self.inspect(params(request)?).await,
            ClientMethod::SessionPermissionMode => {
                let input: zaalis_protocol::method::SessionPermissionModeParams = params(request)?;
                let changed = self
                    .managed(&input.session_id)
                    .await?
                    .runtime
                    .set_permission_mode(input.mode)
                    .await;
                Ok((json!({"mode": input.mode.as_str(), "agents": changed}), Vec::new()))
            }
            ClientMethod::AgentAdd => self.agent_add(params(request)?).await,
            ClientMethod::AgentUpdate => self.agent_update(params(request)?).await,
            ClientMethod::AgentRemove => self.agent_remove(params(request)?).await,
            ClientMethod::PermissionDecide => self.permission(params(request)?).await,
            ClientMethod::ClarificationDecide => {
                let input: zaalis_protocol::ClarificationDecideParams = params(request)?;
                self.managed(&input.session_id).await?.runtime.decide_clarification(&input.request_id,input.answers).map_err(RpcError::from)?;
                Ok((json!({"resolved":true}),Vec::new()))
            },
            ClientMethod::PlanApprove => self.plan(params(request)?, true).await,
            ClientMethod::PlanReject => self.plan(params(request)?, false).await,
            ClientMethod::BudgetExtend => self.budget(params(request)?).await,
            ClientMethod::CheckpointRestore => self.restore(params(request)?).await,
            ClientMethod::ToolsList => self.tools(params(request)?).await,
            ClientMethod::ModelsList => self.models().await,
            ClientMethod::ProcessList => {
                let session_id: SessionId = request.params.as_ref().and_then(|p| p.get("session_id")).cloned()
                    .and_then(|v| serde_json::from_value(v).ok()).ok_or_else(|| RpcError::invalid_params("session_id requis"))?;
                let processes = self.managed(&session_id).await?.runtime.background_processes().await;
                Ok((json!({"processes":processes}), Vec::new()))
            },
            ClientMethod::ProcessKill => {
                let params = request.params.as_ref();
                let session_id: SessionId = params.and_then(|p| p.get("session_id")).cloned()
                    .and_then(|v| serde_json::from_value(v).ok()).ok_or_else(|| RpcError::invalid_params("session_id requis"))?;
                let process_id = params.and_then(|p| p.get("process_id")).and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("process_id requis"))?.to_owned();
                let process = self.managed(&session_id).await?.runtime.kill_background_process(&process_id).await.map_err(RpcError::from)?;
                Ok((json!({"process":process}), Vec::new()))
            },
            ClientMethod::SwarmPost => self.swarm_post(params(request)?).await,
            ClientMethod::SwarmMemberAdd => self.swarm_member_add(params(request)?).await,
            ClientMethod::SwarmMemberModel => self.swarm_member_model(params(request)?).await,
            ClientMethod::SwarmMemberKill => self.swarm_member_kill(params(request)?).await,
            ClientMethod::SwarmThreadCreate => self.swarm_thread_create(params(request)?).await,
            ClientMethod::SwarmThreadUpdate => self.swarm_thread_update(params(request)?).await,
            ClientMethod::SwarmTaskCreate => self.swarm_task_create(params(request)?).await,
            ClientMethod::SwarmTaskUpdate => self.swarm_task_update(params(request)?).await,
            ClientMethod::SwarmState => self.swarm_state(params(request)?).await,
            ClientMethod::SwarmMergeLand => self.swarm_merge_land(params(request)?).await,
            ClientMethod::SwarmMergeStatus => self.swarm_merge_status(params(request)?).await,
            ClientMethod::UsageQuery => {
                let from=request.params.as_ref().and_then(|p|p.get("from_ms")).and_then(Value::as_u64).ok_or_else(|| RpcError::invalid_params("from_ms requis"))?;
                let to=request.params.as_ref().and_then(|p|p.get("to_ms")).and_then(Value::as_u64).ok_or_else(|| RpcError::invalid_params("to_ms requis"))?;
                let zone=request.params.as_ref().and_then(|p|p.get("zone")).and_then(Value::as_array).map(|items| items.iter().filter_map(|item| {
                    let pair=item.as_array()?; Some((pair.first()?.as_i64()?, pair.get(1)?.as_i64()?))
                }).collect::<Vec<_>>()).unwrap_or_default();
                Ok((self.store.usage_summary_in_zone(from,to,&zone).map_err(RpcError::from)?,Vec::new()))
            },
        }
    }

    async fn create(
        &self,
        input: SessionCreateParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        // The agent may follow the user's pointers outside the project folder
        // (a repository in Downloads, a reference in another directory).
        let workspace = Workspace::open(&input.root).map_err(RpcError::from)?.with_open_access(true);
        let id = input.session_id.unwrap_or_default();
        if self.sessions.read().await.contains_key(&id) {
            return Err(RpcError::invalid_params("session déjà active"));
        }
        let mode = if input.mode == SessionMode::Swarm {
            SessionRunMode::Swarm
        } else if input.permission_mode == zaalis_core::PermissionMode::Plan {
            SessionRunMode::Plan
        } else if input.mode == SessionMode::Team {
            SessionRunMode::Team
        } else {
            SessionRunMode::Chat
        };
        let (runtime, checkpoints) =
            self.build_runtime(workspace, mode, id.clone(), input.system_prompt.clone())?;
        // Ensure `sessions` row exists before `add_root`/Swarm emits structural events into `StoreWriter`.
        let initial_stub = runtime.snapshot().await;
        self.store
            .save_session(
                &id,
                &serde_json::to_value(&initial_stub).map_err(internal)?,
                "creating",
            )
            .map_err(RpcError::from)?;
        let mut created = Vec::new();
        match input.mode {
            SessionMode::Chat => {
                let model = input
                    .model
                    .ok_or_else(|| RpcError::invalid_params("model requis en mode chat"))?;
                let mut node = AgentNode::new(
                    id.clone(),
                    RoleSpec::new("assistant").with_label("Assistant"),
                    model,
                    PermissionSet::new(input.permission_mode),
                    now_ms(),
                );
                if let Some(budget) = input.budget {
                    node.budget = budget;
                }
                runtime
                    .add_root(node.clone())
                    .await
                    .map_err(RpcError::from)?;
                created.push(node);
            }
            SessionMode::Team => {
                if input.agents.is_empty() {
                    return Err(RpcError::invalid_params("équipe vide"));
                }
                let mut role_ids = HashMap::<String, AgentId>::new();
                for spec in &input.agents {
                    if role_ids.contains_key(&spec.role.name) {
                        return Err(RpcError::invalid_params("noms de rôles dupliqués"));
                    }
                    let permissions = spec
                        .permissions
                        .clone()
                        .unwrap_or_else(|| PermissionSet::new(input.permission_mode));
                    let mut node = AgentNode::new(
                        id.clone(),
                        spec.role.clone(),
                        spec.model.clone(),
                        permissions,
                        now_ms(),
                    );
                    if let Some(budget) = spec.budget {
                        node.budget = budget;
                    }
                    if !spec.may_spawn {
                        node.budget.max_depth = Some(0);
                    }
                    runtime
                        .add_root(node.clone())
                        .await
                        .map_err(RpcError::from)?;
                    role_ids.insert(spec.role.name.clone(), node.id.clone());
                    created.push(node);
                }
                for (index, spec) in input.agents.iter().enumerate() {
                    for dependency in &spec.depends_on {
                        let dep = role_ids.get(dependency).ok_or_else(|| {
                            RpcError::invalid_params(format!(
                                "rôle dépendance inconnu : {dependency}"
                            ))
                        })?;
                        runtime
                            .add_dependency(&created[index].id, dep)
                            .await
                            .map_err(RpcError::from)?;
                    }
                }
            }
            SessionMode::Swarm => {
                let model = input
                    .model
                    .clone()
                    .or_else(|| input.agents.first().map(|a| a.model.clone()))
                    .ok_or_else(|| RpcError::invalid_params("model requis en mode swarm"))?;
                let mut coordinator = AgentNode::new(
                    id.clone(),
                    RoleSpec::new("coordinator")
                        .with_label("Coordinator")
                        .with_instructions("Orchestrateur central du Swarm."),
                    model,
                    PermissionSet::new(input.permission_mode),
                    now_ms(),
                );
                coordinator.roster_name = Some(RosterName::coordinator());
                coordinator.swarm_role = SwarmRole::Coordinator;
                coordinator.workspace_mode = WorkspaceMode::Inherit;
                if let Some(budget) = input.budget {
                    coordinator.budget = budget;
                }
                runtime
                    .add_root(coordinator.clone())
                    .await
                    .map_err(RpcError::from)?;
                created.push(coordinator);
            }
        }
        let history_target = if input.mode == SessionMode::Team {
            created
                .iter()
                .find(|node| matches!(node.role.name.as_str(), "lead" | "coordinator"))
                .or_else(|| created.last())
        } else {
            created.first()
        };
        if let Some(root) = history_target {
            let history = input
                .history
                .into_iter()
                .map(|message| match message {
                    zaalis_protocol::HistoryMessage::User { content } => {
                        zaalis_providers::Message::user(content)
                    }
                    zaalis_protocol::HistoryMessage::Assistant { content } => {
                        zaalis_providers::Message::assistant(content)
                    }
                })
                .collect();
            runtime
                .seed_history(&root.id, history)
                .await
                .map_err(RpcError::from)?;
        }
        let snapshot = runtime.snapshot().await;
        self.store
            .save_session(
                &id,
                &serde_json::to_value(&snapshot).map_err(internal)?,
                "idle",
            )
            .map_err(RpcError::from)?;
        if input.mode == SessionMode::Swarm {
            if let Some(swarm) = runtime.swarm() {
                if input.title.is_some() || input.goal.is_some() {
                    let title = input
                        .title
                        .clone()
                        .unwrap_or_else(|| "Swarm".to_owned());
                    let goal = input.goal.clone().unwrap_or_default();
                    swarm
                        .set_goal(title, goal)
                        .await
                        .map_err(RpcError::from)?;
                }
                for spec in input.agents {
                    let rname = RosterName::parse(&spec.role.name).map_err(RpcError::from)?;
                    if rname == RosterName::coordinator() {
                        continue;
                    }
                    let swarm_role = match rname.as_str() {
                        "verifier" | "reviewer" => SwarmRole::Verifier,
                        "monitor" => SwarmRole::Monitor,
                        _ => SwarmRole::Worker,
                    };
                    let ws_mode = if spec.role.mutating {
                        WorkspaceMode::Share
                    } else {
                        WorkspaceMode::Inherit
                    };
                    let node = swarm
                        .add_member(
                            rname,
                            spec.role.instructions.clone(),
                            spec.role,
                            swarm_role,
                            Some(spec.model),
                            spec.permissions,
                            spec.budget,
                            ws_mode,
                            ContextOrigin::Fresh,
                            created.first().map(|c| c.id.clone()),
                            RosterName::coordinator(),
                        )
                        .await
                        .map_err(RpcError::from)?;
                    created.push(node);
                }
                let updated_snapshot = runtime.snapshot().await;
                self.store
                    .save_session(
                        &id,
                        &serde_json::to_value(&updated_snapshot).map_err(internal)?,
                        "idle",
                    )
                    .map_err(RpcError::from)?;
            }
        }
        // Clean clean orphan `swarm-*` worktrees from previous runs that are not active.
        let mut active_worktrees = std::collections::HashSet::new();
        for existing in self.sessions.read().await.values() {
            let tree = existing.runtime.tree().await;
            for node in tree.iter() {
                if let Some(zaalis_core::Workspace::Worktree { path, .. }) = &node.workspace {
                    active_worktrees.insert(dunce::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path)));
                }
            }
        }
        for node in &created {
            if let Some(zaalis_core::Workspace::Worktree { path, .. }) = &node.workspace {
                active_worktrees.insert(dunce::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path)));
            }
        }
        let _ = zaalis_agent::gc_orphan_worktrees(
            &std::path::PathBuf::from(&input.root),
            &active_worktrees,
        );
        let managed = Arc::new(ManagedSession {
            runtime: runtime.clone(),
            checkpoints,
        });
        self.sessions.write().await.insert(id.clone(), managed);
        Ok((
            serde_json::to_value(SessionCreateResult {
                session_id: id,
                agents: created,
                seq: 0,
            })
            .map_err(internal)?,
            Vec::new(),
        ))
    }

    fn build_runtime(
        &self,
        workspace: Workspace,
        mode: SessionRunMode,
        id: SessionId,
        system_prompt: Option<String>,
    ) -> std::result::Result<(AgentSession, CheckpointStore), RpcError> {
        let mut config = SessionConfig::new(workspace.clone(), mode);
        config.usage_store = Some(Arc::clone(&self.store));
        config.session_id = id;
        if let Some(system_prompt) = system_prompt {
            if system_prompt.len() > 200_000 {
                return Err(RpcError::invalid_params("system prompt trop volumineux"));
            }
            config.system_prompt = system_prompt;
        }
        let user_extensions = std::env::var_os("ZAALIS_USER_CONFIG_DIR").map(PathBuf::from);
        let extensions = Arc::new(
            zaalis_extensions::ExtensionRuntime::load(&workspace, user_extensions.as_deref())
                .map_err(RpcError::from)?,
        );
        config.extensions = Some(Arc::clone(&extensions));
        // Approvals the user marked "toujours" in an earlier session are loaded
        // back before the first tool call, and new ones are written out as they
        // are granted. Without both halves, "toujours" quietly meant "jusqu'à
        // ce que le démon redémarre".
        let workspace_key = workspace.root().to_string_lossy().into_owned();
        let guard = zaalis_guard::Guard::new().with_persisted(self.stored_rules(&workspace_key));
        let mut tools = ToolRuntime::new(guard).with_rule_sink(Arc::new(StoredRules {
            store: Arc::clone(&self.store),
            workspace: workspace_key,
        }));
        if let Some(reviewer) = self.reviewer() {
            tools = tools.with_reviewer(reviewer);
        }
        register_filesystem_tools(&mut tools).map_err(RpcError::from)?;
        register_todo_tool(&mut tools).map_err(RpcError::from)?;
        register_git_tools(&mut tools).map_err(RpcError::from)?;
        register_exec_tools(
            &mut tools,
            ExecRuntime::new(workspace.root()).map_err(RpcError::from)?,
        )
        .map_err(RpcError::from)?;
        let checkpoints =
            CheckpointStore::open(&self.checkpoint_root, workspace).map_err(RpcError::from)?;
        register_checkpoint_tools(&mut tools, checkpoints.clone()).map_err(RpcError::from)?;
        extensions.register_tools(&tools).map_err(RpcError::from)?;
        config.checkpoints = Some(checkpoints.clone());
        let runtime = AgentSession::new(config, Arc::clone(&self.providers), Arc::new(tools));
        self.forward_events(runtime.subscribe());
        Ok((runtime, checkpoints))
    }

    /// The second opinion consulted for grey-zone decisions, when configured.
    ///
    /// Opt-in, and silently absent when the named provider is not configured:
    /// a reviewer that cannot run must leave the prompt flow exactly as it was,
    /// not break it.
    fn reviewer(&self) -> Option<Arc<dyn zaalis_guard::Reviewer>> {
        let spec = std::env::var("ZAALIS_REVIEWER").ok()?;
        let spec = spec.trim();
        if spec.is_empty() || spec.eq_ignore_ascii_case("off") {
            return None;
        }
        let (provider, model) = spec.split_once(':').unwrap_or((spec, ""));
        let provider = zaalis_core::ProviderId::parse(provider.trim())?;
        if !self.providers.contains(provider) {
            eprintln!("agentd: relecteur ignoré — {provider} non configuré");
            return None;
        }
        let model = model.trim();
        let binding = zaalis_core::ModelBinding::new(
            provider,
            (!model.is_empty()).then(|| model.to_owned()),
        );
        Some(Arc::new(zaalis_agent::ModelReviewer::new(
            Arc::clone(&self.providers),
            binding,
        )))
    }

    /// Permanent approvals recorded for this workspace.
    ///
    /// A rule that no longer parses is dropped rather than failing the session:
    /// a stale row from an older format must not make the workspace
    /// unopenable.
    fn stored_rules(&self, workspace: &str) -> Vec<zaalis_core::PermissionRule> {
        self.store
            .permission_grants(workspace)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(kind, pattern)| {
                zaalis_core::PermissionRule::parse(&format!("{kind}({pattern})"))
            })
            .collect()
    }

    fn forward_events(&self, mut receiver: broadcast::Receiver<zaalis_protocol::EventFrame>) {
        let store = Arc::clone(&self.store);
        let sender = self.events.clone();
        tokio::spawn(async move {
            let mut last_seq = 0_u64;
            let mut session_id: Option<SessionId> = None;
            loop {
                match receiver.recv().await {
                    Ok(frame) => {
                        last_seq = frame.seq;
                        session_id.get_or_insert_with(|| frame.session_id.clone());
                        store.append_event_async(frame.clone());
                        let _ = sender.send(frame);
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        if let Some(ref sid) = session_id {
                            let _ = sender.send(zaalis_protocol::EventFrame::new(
                                sid.clone(),
                                last_seq,
                                now_ms(),
                                zaalis_protocol::Event::StreamLagged {
                                    skipped,
                                    resume_from_seq: last_seq,
                                },
                            ));
                        }
                        continue;
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        });
    }

    async fn managed(&self, id: &SessionId) -> std::result::Result<Arc<ManagedSession>, RpcError> {
        self.sessions
            .read()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| RpcError::from(ZaalisError::not_found("session introuvable")))
    }

    async fn managed_or_restore(
        &self,
        id: &SessionId,
    ) -> std::result::Result<Arc<ManagedSession>, RpcError> {
        if let Some(managed) = self.sessions.read().await.get(id).cloned() {
            return Ok(managed);
        }
        let stored = self
            .store
            .session(id)
            .map_err(RpcError::from)?
            .ok_or_else(|| RpcError::from(ZaalisError::not_found("session introuvable")))?;
        if stored.status == "closed" {
            return Err(RpcError::from(ZaalisError::invalid("session fermée")));
        }
        let snapshot: AgentSessionSnapshot =
            serde_json::from_value(stored.payload).map_err(internal)?;
        if &snapshot.session_id != id {
            return Err(RpcError::from(ZaalisError::invalid(
                "identifiant de snapshot incohérent",
            )));
        }
        let workspace = Workspace::open(&snapshot.workspace).map_err(RpcError::from)?.with_open_access(true);
        let (runtime, checkpoints) = self.build_runtime(
            workspace,
            snapshot.mode,
            snapshot.session_id.clone(),
            Some(snapshot.system_prompt.clone()),
        )?;
        runtime.restore(snapshot).await.map_err(RpcError::from)?;
        runtime.resume_event_sequence(self.store.last_event_sequence(id).map_err(RpcError::from)?);
        let managed = Arc::new(ManagedSession {
            runtime,
            checkpoints,
        });
        let mut sessions = self.sessions.write().await;
        Ok(sessions
            .entry(id.clone())
            .or_insert_with(|| Arc::clone(&managed))
            .clone())
    }

    async fn persist(
        &self,
        managed: &ManagedSession,
        status: &str,
    ) -> std::result::Result<(), RpcError> {
        let snapshot = managed.runtime.snapshot().await;
        self.store
            .save_session(
                managed.runtime.id(),
                &serde_json::to_value(snapshot).map_err(internal)?,
                status,
            )
            .map_err(RpcError::from)
    }

    async fn resume(
        &self,
        input: SessionResumeParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed_or_restore(&input.session_id).await?;
        let replay = self
            .store
            .events_after(&input.session_id, input.from_seq)
            .map_err(RpcError::from)?
            .into_iter()
            .map(|frame| RpcMessage::Notification(event_notification(frame)))
            .collect();
        let tree = managed.runtime.tree().await;
        let agents: Vec<_> = tree.iter().cloned().collect();
        Ok((json!({"resumed":true,"session_id":input.session_id,"agents":agents,"workspace":managed.runtime.snapshot().await.workspace,
            "seq":self.store.last_event_sequence(&input.session_id).map_err(RpcError::from)?}), replay))
    }

    async fn prompt(
        &self,
        input: SessionPromptParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed(&input.session_id).await?;
        if let Some(agent) = &input.agent_id {
            if managed.runtime.tree().await.get(agent).is_none() {
                return Err(RpcError::from(ZaalisError::not_found("agent introuvable")));
            }
        }
        let runtime = managed.runtime.clone();
        let images = input
            .images
            .into_iter()
            .map(|image| zaalis_providers::ImagePart {
                mime: image.mime,
                data: image.data,
            })
            .collect();
        let store = Arc::clone(&self.store);
        tokio::spawn(async move {
            let run = runtime.run_turn_with(input.text, images, input.agent_id);
            tokio::pin!(run);
            let mut checkpoint = tokio::time::interval(std::time::Duration::from_millis(500));
            checkpoint.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let result = loop {
                tokio::select! {
                    result = &mut run => break result,
                    _ = checkpoint.tick() => {
                        if let Ok(value) = serde_json::to_value(runtime.snapshot().await) {
                            let _ = store.save_session(runtime.id(), &value, "running");
                        }
                    }
                }
            };
            let snapshot = runtime.snapshot().await;
            let status = if result.is_ok() { "idle" } else { "failed" };
            if let Ok(value) = serde_json::to_value(snapshot) {
                if store.session(runtime.id()).ok().flatten().is_some_and(|saved| saved.status == "closed") { return; }
                let _ = store.save_session(runtime.id(), &value, status);
            }
        });
        Ok((json!({"accepted":true}), Vec::new()))
    }

    async fn cancel(
        &self,
        input: SessionCancelParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed(&input.session_id).await?;
        if let Some(agent) = input.agent_id {
            let cancelled = managed
                .runtime
                .cancel_agent(&agent)
                .await
                .map_err(RpcError::from)?;
            return Ok((json!({"cancelled":cancelled}), Vec::new()));
        }
        managed.runtime.cancel().await;
        self.persist(&managed, "cancelled").await?;
        Ok((json!({"cancelled":true}), Vec::new()))
    }

    async fn close(
        &self,
        input: SessionCancelParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self
            .sessions
            .write()
            .await
            .remove(&input.session_id)
            .ok_or_else(|| RpcError::from(ZaalisError::not_found("session introuvable")))?;
        managed.runtime.close().await.map_err(RpcError::from)?;
        self.persist(&managed, "closed").await?;
        Ok((json!({"closed":true}), Vec::new()))
    }

    async fn usage(
        &self,
        input: SessionResumeParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let tree = self.managed(&input.session_id).await?.runtime.tree().await;
        Ok((
            serde_json::to_value(SessionUsageResult {
                usage: tree.total_usage(),
            })
            .map_err(internal)?,
            Vec::new(),
        ))
    }

    async fn inspect(
        &self,
        input: SessionResumeParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let tree = self.managed(&input.session_id).await?.runtime.tree().await;
        Ok((
            serde_json::to_value(SessionInspectResult { tree }).map_err(internal)?,
            Vec::new(),
        ))
    }

    async fn agent_add(
        &self,
        input: AgentAddParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed(&input.session_id).await?;
        let permissions = input.spec.permissions.unwrap_or_default();
        let mut node = AgentNode::new(
            input.session_id,
            input.spec.role,
            input.spec.model,
            permissions,
            now_ms(),
        );
        if let Some(budget) = input.spec.budget {
            node.budget = budget;
        }
        if !input.spec.may_spawn {
            node.budget.max_depth = Some(0);
        }
        if !input.spec.depends_on.is_empty() {
            return Err(RpcError::invalid_params(
                "agent.add attend des identifiants via agent.update",
            ));
        }
        if let Some(parent) = input.parent_id {
            managed
                .runtime
                .add_child(&parent, node.clone())
                .await
                .map_err(RpcError::from)?;
        } else {
            managed
                .runtime
                .add_root(node.clone())
                .await
                .map_err(RpcError::from)?;
        }
        self.persist(&managed, "idle").await?;
        Ok((
            serde_json::to_value(AgentResult { agent: node }).map_err(internal)?,
            Vec::new(),
        ))
    }

    async fn agent_update(
        &self,
        input: AgentUpdateParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed(&input.session_id).await?;
        let agent = managed
            .runtime
            .update_agent(
                &input.agent_id,
                input.role,
                input.model,
                input.permissions,
                input.budget,
            )
            .await
            .map_err(RpcError::from)?;
        self.persist(&managed, "idle").await?;
        Ok((
            serde_json::to_value(AgentResult { agent }).map_err(internal)?,
            Vec::new(),
        ))
    }

    async fn agent_remove(
        &self,
        input: AgentRemoveParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed(&input.session_id).await?;
        let removed = managed
            .runtime
            .remove_agent(&input.agent_id)
            .await
            .map_err(RpcError::from)?;
        self.persist(&managed, "idle").await?;
        Ok((json!({"removed":removed}), Vec::new()))
    }

    async fn permission(
        &self,
        input: PermissionDecideParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        self.managed(&input.session_id)
            .await?
            .runtime
            .decide_permission(&input.request_id, input.answer)
            .map_err(RpcError::from)?;
        Ok((json!({"resolved":true}), Vec::new()))
    }

    async fn plan(
        &self,
        input: PlanDecisionParams,
        approve: bool,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let answer = if approve {
            PlanAnswer::Approve
        } else {
            PlanAnswer::Reject {
                feedback: input.feedback,
            }
        };
        self.managed(&input.session_id)
            .await?
            .runtime
            .decide_plan(&input.request_id, answer)
            .map_err(RpcError::from)?;
        Ok((json!({"resolved":true}), Vec::new()))
    }

    async fn budget(
        &self,
        input: BudgetExtendParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        self.managed(&input.session_id)
            .await?
            .runtime
            .decide_budget(
                &input.request_id,
                BudgetAnswer {
                    additional_tokens: input.additional_tokens,
                    stop: input.stop,
                },
            )
            .map_err(RpcError::from)?;
        Ok((json!({"resolved":true}), Vec::new()))
    }

    async fn restore(
        &self,
        input: CheckpointRestoreParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let report = self
            .managed(&input.session_id)
            .await?
            .checkpoints
            .restore(&input.checkpoint_id)
            .map_err(RpcError::from)?;
        Ok((serde_json::to_value(report).map_err(internal)?, Vec::new()))
    }

    async fn tools(
        &self,
        input: ToolsListParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let session_id = input
            .session_id
            .ok_or_else(|| RpcError::invalid_params("session_id requis"))?;
        let managed = self.managed(&session_id).await?;
        let agent_node = if let Some(ref agent_id) = input.agent_id {
            let tree = managed.runtime.tree().await;
            let node = tree
                .get(agent_id)
                .cloned()
                .ok_or_else(|| RpcError::from(ZaalisError::not_found("agent introuvable")))?;
            Some(node)
        } else {
            None
        };
        let is_read_only_agent = agent_node.as_ref().is_some_and(|node| {
            !node.role.mutating
                || matches!(
                    node.permissions.mode,
                    zaalis_core::PermissionMode::ReadOnly | zaalis_core::PermissionMode::Plan
                )
        });
        let tools = managed
            .runtime
            .tool_definitions()
            .into_iter()
            .filter_map(|tool| {
                let mutating = !matches!(
                    tool.name.as_str(),
                    "read"
                        | "list"
                        | "tree"
                        | "glob"
                        | "grep"
                        | "code_search"
                        | "git_status"
                        | "git_diff"
                        | "checkpoint_list"
                        | "web_search"
                        | "web_fetch"
                        | "deep_search"
                        | "image_search"
                        | "fetch_asset"
                        | "video_info"
                        | "skill"
                        | "mcp_resources"
                        | "tool_search"
                        | "tool_describe"
                        | "agent_status"
                        | "agent_wait"
                        | "request_user_input"
                        | "todo"
                        | "swarm_status"
                );
                if is_read_only_agent && mutating {
                    return None;
                }
                Some(ToolInfo {
                    name: tool.name,
                    description: tool.description,
                    schema: tool.input_schema,
                    access: "guarded".into(),
                    mutating,
                })
            })
            .collect();
        Ok((
            serde_json::to_value(ToolsListResult { tools }).map_err(internal)?,
            Vec::new(),
        ))
    }

    async fn models(&self) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let providers = zaalis_core::ProviderId::ALL
            .into_iter()
            .map(|id| {
                let metadata = self.providers.metadata(id);
                let (models, capabilities) = metadata.map_or_else(
                    || (Vec::new(), ProviderCapabilitiesInfo::default()),
                    |(model, caps)| {
                        (
                            (!model.is_empty()).then_some(model).into_iter().collect(),
                            ProviderCapabilitiesInfo {
                                streaming: caps.streaming,
                                native_tools: caps.native_tools,
                                parallel_tool_calls: caps.parallel_tool_calls,
                                reasoning: caps.reasoning,
                                streamed_reasoning: caps.streamed_reasoning,
                                vision: caps.vision,
                                max_context: caps.max_context,
                                max_concurrency: caps.max_concurrency,
                            },
                        )
                    },
                );
                ProviderInfo {
                    id,
                    vendor: id.vendor().into(),
                    available: self.providers.contains(id),
                    models,
                    capabilities,
                }
            })
            .collect();
        Ok((
            serde_json::to_value(ModelsListResult { providers }).map_err(internal)?,
            Vec::new(),
        ))
    }

    async fn swarm_post(
        &self,
        input: SwarmPostParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed(&input.session_id).await?;
        let swarm = managed
            .runtime
            .swarm()
            .ok_or_else(|| RpcError::invalid_params("session non swarm"))?;
        let author = input.author.unwrap_or_else(RosterName::coordinator);
        let post = swarm
            .post_message(
                author,
                input.kind,
                input.body,
                input.thread_id,
                input.task_id,
                input.artifacts,
            )
            .await
            .map_err(RpcError::from)?;
        Ok((serde_json::to_value(post).map_err(internal)?, Vec::new()))
    }

    async fn swarm_member_add(
        &self,
        input: SwarmMemberAddParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed(&input.session_id).await?;
        let swarm = managed
            .runtime
            .swarm()
            .ok_or_else(|| RpcError::invalid_params("session non swarm"))?;
        let node = swarm
            .add_member(
                input.name,
                input.brief,
                input.role,
                input.swarm_role,
                input.model,
                input.permissions,
                input.budget,
                input.workspace_mode,
                input.context_origin,
                input.parent_id,
                RosterName::coordinator(),
            )
            .await
            .map_err(RpcError::from)?;
        self.persist(&managed, "idle").await?;
        Ok((
            serde_json::to_value(AgentResult { agent: node }).map_err(internal)?,
            Vec::new(),
        ))
    }

    async fn swarm_member_model(
        &self,
        input: SwarmMemberModelParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed(&input.session_id).await?;
        let swarm = managed
            .runtime
            .swarm()
            .ok_or_else(|| RpcError::invalid_params("session non swarm"))?;
        let node = swarm
            .switch_member_model(input.agent_id, input.name, input.model, input.reason)
            .await
            .map_err(RpcError::from)?;
        self.persist(&managed, "idle").await?;
        Ok((
            serde_json::to_value(AgentResult { agent: node }).map_err(internal)?,
            Vec::new(),
        ))
    }

    async fn swarm_member_kill(
        &self,
        input: SwarmMemberKillParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed(&input.session_id).await?;
        let swarm = managed
            .runtime
            .swarm()
            .ok_or_else(|| RpcError::invalid_params("session non swarm"))?;
        let id = swarm
            .kill_member(input.agent_id, input.name, input.discard_unmerged)
            .await
            .map_err(RpcError::from)?;
        self.persist(&managed, "idle").await?;
        Ok((json!({"killed": true, "agent_id": id}), Vec::new()))
    }

    async fn swarm_thread_create(
        &self,
        input: SwarmThreadCreateParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed(&input.session_id).await?;
        let swarm = managed
            .runtime
            .swarm()
            .ok_or_else(|| RpcError::invalid_params("session non swarm"))?;
        let thread = swarm
            .create_thread(input.title, input.description)
            .await
            .map_err(RpcError::from)?;
        Ok((serde_json::to_value(thread).map_err(internal)?, Vec::new()))
    }

    async fn swarm_thread_update(
        &self,
        input: SwarmThreadUpdateParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed(&input.session_id).await?;
        let swarm = managed
            .runtime
            .swarm()
            .ok_or_else(|| RpcError::invalid_params("session non swarm"))?;
        let thread = swarm
            .update_thread(&input.thread_id, input.title, input.description, input.status)
            .await
            .map_err(RpcError::from)?;
        Ok((serde_json::to_value(thread).map_err(internal)?, Vec::new()))
    }

    async fn swarm_task_create(
        &self,
        input: SwarmTaskCreateParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed(&input.session_id).await?;
        let swarm = managed
            .runtime
            .swarm()
            .ok_or_else(|| RpcError::invalid_params("session non swarm"))?;
        let task = swarm
            .create_task(
                input.thread_id,
                input.title,
                input.description,
                input.acceptance_criteria,
                input.assignee,
                input.reviewer,
                input.depends_on,
                input.files_owned,
            )
            .await
            .map_err(RpcError::from)?;
        Ok((serde_json::to_value(task).map_err(internal)?, Vec::new()))
    }

    async fn swarm_task_update(
        &self,
        input: SwarmTaskUpdateParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed(&input.session_id).await?;
        let swarm = managed
            .runtime
            .swarm()
            .ok_or_else(|| RpcError::invalid_params("session non swarm"))?;
        let task = swarm
            .update_task(
                Some(SwarmRole::Coordinator),
                &input.task_id,
                input.status,
                input.assignee,
                input.reviewer,
                input.expected_version,
                input.artifact_refs,
            )
            .await
            .map_err(RpcError::from)?;
        Ok((serde_json::to_value(task).map_err(internal)?, Vec::new()))
    }

    async fn swarm_state(
        &self,
        input: SwarmStateParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed_or_restore(&input.session_id).await?;
        let swarm = managed
            .runtime
            .swarm()
            .ok_or_else(|| RpcError::invalid_params("session non swarm"))?;
        let state = swarm.state_snapshot(input.from_seq).await;
        Ok((serde_json::to_value(state).map_err(internal)?, Vec::new()))
    }

    async fn swarm_merge_land(
        &self,
        input: SwarmMergeLandParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed(&input.session_id).await?;
        let swarm = managed
            .runtime
            .swarm()
            .ok_or_else(|| RpcError::invalid_params("session non swarm"))?;
        let entry = swarm
            .land(&input.agent_id, input.task_id.as_ref(), input.verify_command.as_deref())
            .await
            .map_err(RpcError::from)?;
        Ok((serde_json::to_value(entry).map_err(internal)?, Vec::new()))
    }

    async fn swarm_merge_status(
        &self,
        input: SwarmMergeStatusParams,
    ) -> std::result::Result<(Value, Vec<RpcMessage>), RpcError> {
        let managed = self.managed(&input.session_id).await?;
        let swarm = managed
            .runtime
            .swarm()
            .ok_or_else(|| RpcError::invalid_params("session non swarm"))?;
        let entries = swarm.merge_entries().await;
        Ok((
            serde_json::to_value(SwarmMergeStatusResult { entries }).map_err(internal)?,
            Vec::new(),
        ))
    }
}

fn sandbox_info() -> SandboxCapabilitiesInfo {
    let caps = zaalis_exec::SandboxCapabilities::detect();
    SandboxCapabilitiesInfo {
        platform: caps.platform,
        process_tree: caps.process_tree,
        pty_process_tree: caps.pty_process_tree,
        minimal_environment: caps.minimal_environment,
        filesystem_isolation: caps.filesystem_isolation,
        network_isolation: caps.network_isolation,
        kernel_policy: caps.kernel_policy,
        strict_available: caps.strict_available,
    }
}

pub fn empty_provider_pool() -> Arc<ProviderPool> {
    Arc::new(ProviderPool::new(PoolConfig::default()))
}

fn params<T: DeserializeOwned>(request: &RpcRequest) -> std::result::Result<T, RpcError> {
    serde_json::from_value(request.params.clone().unwrap_or(Value::Null))
        .map_err(|error| RpcError::invalid_params(error.to_string()))
}

fn internal(error: serde_json::Error) -> RpcError {
    RpcError::new(RpcError::INTERNAL_ERROR, error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;
    use zaalis_protocol::method;

    fn request(id: i64, method: &str, params: Value) -> RpcRequest {
        RpcRequest::new(id, method, params)
    }

    #[tokio::test]
    async fn health_create_resume_and_close_are_protocol_complete() {
        let dir = TempDir::new().unwrap();
        let workspace = dir.path().join("workspace");
        let checkpoints = dir.path().join("checkpoints");
        std::fs::create_dir_all(&workspace).unwrap();
        let daemon = Daemon::new(
            empty_provider_pool(),
            Arc::new(Store::open(dir.path().join("state.db")).unwrap()),
            &checkpoints,
        )
        .unwrap();
        let health = daemon.dispatch(request(1, method::HEALTH, json!({}))).await;
        assert!(health.response.is_ok());
        let created = daemon
            .dispatch(request(
                2,
                method::SESSION_CREATE,
                json!({
                "root": workspace, "model":{"provider":"mistral"}, "permission_mode":"read-only"
                    }),
            ))
            .await;
        assert!(created.response.is_ok(), "{:?}", created.response.error);
        let id: SessionId =
            serde_json::from_value(created.response.result.unwrap()["session_id"].clone()).unwrap();
        let resumed = daemon
            .dispatch(request(
                3,
                method::SESSION_RESUME,
                json!({"session_id":id,"from_seq":0}),
            ))
            .await;
        assert!(resumed.response.is_ok());
        let closed = daemon
            .dispatch(request(4, method::SESSION_CLOSE, json!({"session_id":id})))
            .await;
        assert!(closed.response.is_ok());
    }

    #[tokio::test]
    async fn unknown_methods_and_invalid_roots_are_structured_errors() {
        let dir = TempDir::new().unwrap();
        let daemon = Daemon::new(
            empty_provider_pool(),
            Arc::new(Store::open(dir.path().join("state.db")).unwrap()),
            dir.path().join("cp"),
        )
        .unwrap();
        let unknown = daemon.dispatch(request(1, "explode", json!({}))).await;
        assert_eq!(
            unknown.response.error.unwrap().code,
            RpcError::METHOD_NOT_FOUND
        );
        let invalid = daemon
            .dispatch(request(
                2,
                method::SESSION_CREATE,
                json!({"root":dir.path().join("missing"),"model":{"provider":"mistral"}}),
            ))
            .await;
        assert!(!invalid.response.is_ok());
    }

    #[tokio::test]
    async fn resume_rehydrates_a_session_after_daemon_restart() {
        let dir = TempDir::new().unwrap();
        let workspace = dir.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let store = Arc::new(Store::open(dir.path().join("state.db")).unwrap());
        let session_id = {
            let daemon = Daemon::new(
                empty_provider_pool(),
                Arc::clone(&store),
                dir.path().join("checkpoints"),
            )
            .unwrap();
            let created = daemon
                .dispatch(request(
                    1,
                    method::SESSION_CREATE,
                    json!({"root":workspace,"model":{"provider":"mistral"}}),
                ))
                .await;
            serde_json::from_value::<SessionId>(
                created.response.result.unwrap()["session_id"].clone(),
            )
            .unwrap()
        };
        let restarted =
            Daemon::new(empty_provider_pool(), store, dir.path().join("checkpoints")).unwrap();
        let resumed = restarted
            .dispatch(request(
                2,
                method::SESSION_RESUME,
                json!({"session_id":session_id,"from_seq":0}),
            ))
            .await;
        assert!(resumed.response.is_ok(), "{:?}", resumed.response.error);
        let inspected = restarted
            .dispatch(request(
                3,
                method::SESSION_INSPECT,
                json!({"session_id":session_id}),
            ))
            .await;
        assert!(inspected.response.is_ok());
    }

    #[tokio::test]
    async fn team_may_spawn_false_clamps_depth_and_seeds_history_on_lead() {
        let dir = TempDir::new().unwrap();
        let workspace = dir.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let store = Arc::new(Store::open(dir.path().join("state.db")).unwrap());
        let daemon = Daemon::new(
            empty_provider_pool(),
            Arc::clone(&store),
            dir.path().join("checkpoints"),
        )
        .unwrap();
        let created = daemon
            .dispatch(request(
                1,
                method::SESSION_CREATE,
                json!({
                    "root": workspace,
                    "mode": "team",
                    "history": [{"role": "user", "content": "historique lead"}],
                    "agents": [
                        {
                            "role": {"name": "worker_0", "label": "Worker", "mutating": false},
                            "model": {"provider": "mistral"},
                            "permissions": {"mode": "read-only"},
                            "may_spawn": false
                        },
                        {
                            "role": {"name": "lead", "label": "Lead", "mutating": true},
                            "model": {"provider": "mistral"},
                            "depends_on": ["worker_0"],
                            "may_spawn": true
                        }
                    ]
                }),
            ))
            .await;
        assert!(created.response.is_ok(), "{:?}", created.response.error);
        let result = created.response.result.unwrap();
        let session_id: SessionId = serde_json::from_value(result["session_id"].clone()).unwrap();
        let agents: Vec<AgentNode> = serde_json::from_value(result["agents"].clone()).unwrap();
        let worker = agents.iter().find(|a| a.role.name == "worker_0").unwrap();
        let lead = agents.iter().find(|a| a.role.name == "lead").unwrap();
        assert_eq!(worker.budget.max_depth, Some(0));
        assert!(!worker.can_spawn());
        assert!(lead.can_spawn());

        let snapshot = daemon.managed(&session_id).await.unwrap().runtime.snapshot().await;
        assert!(snapshot.histories.get(&worker.id).is_none_or(|h| h.is_empty()));
        assert_eq!(snapshot.histories.get(&lead.id).map(|h| h.len()), Some(1));

        let tools_res = daemon
            .dispatch(request(
                2,
                method::TOOLS_LIST,
                json!({"session_id": session_id, "agent_id": worker.id}),
            ))
            .await;
        assert!(tools_res.response.is_ok(), "{:?}", tools_res.response.error);
        let tools_list: ToolsListResult =
            serde_json::from_value(tools_res.response.result.unwrap()).unwrap();
        assert!(tools_list.tools.iter().all(|tool| !tool.mutating));
        assert!(tools_list.tools.iter().any(|tool| tool.name == "tool_search" && !tool.mutating));
    }
}
