pub mod actor;
pub mod board;
pub mod merge_queue;
pub mod tasks;
pub mod tools;
pub mod watchdog;
pub mod workspace;

use crate::session::SessionInner;
use actor::{spawn_member_actor, ActorHandle, WakeupReason};
use board::{resolve_recipients, SwarmBoard};
use merge_queue::SwarmMergeQueue;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use tasks::SwarmTaskManager;
use tokio::sync::{mpsc, Mutex, Notify, RwLock};
use tokio_util::sync::CancellationToken;
use zaalis_core::{
    now_ms, AgentId, AgentNode, AgentState, ArtifactRef, BoardPost, Budget, ContextOrigin,
    ModelBinding, PermissionMode, PermissionSet, PostKind, Result, RoleSpec, RosterName,
    SwarmGoal, SwarmRole, SwarmTask, TaskId, TaskStatus, WorkspaceMode, ZaalisError,
};
use zaalis_protocol::{Event, SwarmStateResult};
use zaalis_providers::Message;

pub use tools::register_swarm_tools;
pub use workspace::gc_orphan_worktrees;

/// Public facade exposed by `AgentSession` so external crates (`zaalis-agentd`, tests)
/// can drive the Swarm without exposing `SessionInner`.
#[derive(Debug, Clone)]
pub struct SwarmHandle {
    runtime: Arc<SwarmRuntime>,
    session: Arc<SessionInner>,
}

impl SwarmHandle {
    pub(crate) fn new(runtime: Arc<SwarmRuntime>, session: Arc<SessionInner>) -> Self {
        Self { runtime, session }
    }

    pub async fn set_goal(&self, title: String, objective: String) -> Result<SwarmGoal> {
        self.runtime.set_goal(&self.session, title, objective).await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn add_member(
        &self,
        name: RosterName,
        brief: String,
        role: RoleSpec,
        swarm_role: SwarmRole,
        model: Option<ModelBinding>,
        permissions: Option<PermissionSet>,
        budget: Option<Budget>,
        workspace_mode: WorkspaceMode,
        context_origin: ContextOrigin,
        parent_id: Option<AgentId>,
        author: RosterName,
    ) -> Result<AgentNode> {
        self.runtime
            .add_member(
                &self.session,
                name,
                brief,
                role,
                swarm_role,
                model,
                permissions,
                budget,
                workspace_mode,
                context_origin,
                parent_id,
                author,
            )
            .await
    }

    pub async fn post_message(
        &self,
        author: RosterName,
        kind: PostKind,
        body: String,
        thread_id: Option<zaalis_core::ThreadId>,
        task_id: Option<TaskId>,
        artifacts: Vec<ArtifactRef>,
    ) -> Result<BoardPost> {
        self.runtime
            .post_message(
                &self.session,
                author,
                kind,
                body,
                thread_id,
                task_id,
                artifacts,
            )
            .await
    }

    pub async fn switch_member_model(
        &self,
        agent_id: Option<AgentId>,
        name: Option<RosterName>,
        new_model: ModelBinding,
        reason: String,
    ) -> Result<AgentNode> {
        self.runtime
            .switch_member_model(&self.session, agent_id, name, new_model, reason)
            .await
    }

    pub async fn kill_member(
        &self,
        agent_id: Option<AgentId>,
        name: Option<RosterName>,
        discard_unmerged: bool,
    ) -> Result<AgentId> {
        self.runtime
            .kill_member(&self.session, agent_id, name, discard_unmerged)
            .await
    }

    pub async fn create_thread(
        &self,
        title: String,
        description: String,
    ) -> Result<zaalis_core::SwarmThread> {
        self.runtime
            .tasks
            .create_thread(&self.session, title, description)
            .await
    }

    pub async fn update_thread(
        &self,
        thread_id: &zaalis_core::ThreadId,
        title: Option<String>,
        description: Option<String>,
        status: Option<zaalis_core::ThreadStatus>,
    ) -> Result<zaalis_core::SwarmThread> {
        self.runtime
            .tasks
            .update_thread(&self.session, thread_id, title, description, status)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn create_task(
        &self,
        thread_id: zaalis_core::ThreadId,
        title: String,
        description: String,
        acceptance_criteria: String,
        assignee: Option<RosterName>,
        reviewer: Option<RosterName>,
        depends_on: Vec<TaskId>,
        files_owned: Vec<String>,
    ) -> Result<SwarmTask> {
        let created = self
            .runtime
            .tasks
            .create_task(
                &self.session,
                thread_id,
                title,
                description,
                acceptance_criteria,
                assignee.clone(),
                reviewer,
                depends_on,
                files_owned,
            )
            .await?;
        if let Some(ref who) = assignee {
            if created.status == TaskStatus::Open {
                self.runtime
                    .wake_roster_member(
                        who,
                        WakeupReason::TaskUnblocked {
                            task_title: created.title.clone(),
                        },
                    )
                    .await;
            }
        }
        Ok(created)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn update_task(
        &self,
        caller_role: Option<SwarmRole>,
        task_id: &TaskId,
        status: Option<TaskStatus>,
        assignee: Option<RosterName>,
        reviewer: Option<RosterName>,
        expected_version: Option<u64>,
        artifact_refs: Vec<String>,
    ) -> Result<SwarmTask> {
        let has_verifier = self.runtime.has_active_verifier(&self.session).await;
        let (task, unblocked) = self
            .runtime
            .tasks
            .update_task(
                &self.session,
                caller_role,
                has_verifier,
                task_id,
                status,
                assignee,
                reviewer,
                expected_version,
                artifact_refs,
            )
            .await?;
        self.runtime
            .notify_task_transitions(&self.session, &task, &unblocked)
            .await;
        Ok(task)
    }

    pub async fn state_snapshot(&self, from_seq: u64) -> SwarmStateResult {
        self.runtime.state_snapshot(&self.session, from_seq).await
    }

    pub async fn land(
        &self,
        agent_id: &AgentId,
        task_id: Option<&TaskId>,
        verify_command: Option<&str>,
    ) -> Result<zaalis_protocol::SwarmMergeEntry> {
        self.runtime
            .merge_queue
            .land(&self.runtime, &self.session, agent_id, task_id, verify_command)
            .await
    }

    pub async fn merge_entries(&self) -> Vec<zaalis_protocol::SwarmMergeEntry> {
        self.runtime.merge_queue.entries().await
    }

    pub async fn roster_id(&self, name: &RosterName) -> Option<AgentId> {
        self.runtime.roster.read().await.get(name).cloned()
    }
}

const DEFAULT_MAX_SWARM_MEMBERS: usize = 16;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct SwarmConfig {
    pub stall_timeout_ms: u64,
    pub watchdog_poll_ms: u64,
    pub watchdog_max_nudges: u32,
    pub max_members: usize,
}

impl Default for SwarmConfig {
    fn default() -> Self {
        Self {
            stall_timeout_ms: 90_000,
            watchdog_poll_ms: 10_000,
            watchdog_max_nudges: 3,
            max_members: DEFAULT_MAX_SWARM_MEMBERS,
        }
    }
}

#[derive(Debug)]
pub struct SwarmRuntime {
    pub config: SwarmConfig,
    pub title: RwLock<String>,
    pub goal: RwLock<Option<SwarmGoal>>,
    pub board: Arc<SwarmBoard>,
    pub tasks: Arc<SwarmTaskManager>,
    pub merge_queue: Arc<SwarmMergeQueue>,
    pub roster: RwLock<HashMap<RosterName, AgentId>>,
    actors: Mutex<HashMap<AgentId, ActorHandle>>,
    pub(crate) active_actors: AtomicUsize,
    pub(crate) pending_wakeups: AtomicUsize,
    pub(crate) settled_notify: Notify,
    pub(crate) last_progress_ms: AtomicU64,
    pub(crate) watchdog_nudges: AtomicU32,
    watchdog_started: AtomicBool,
}

impl Default for SwarmRuntime {
    fn default() -> Self {
        Self::new(SwarmConfig::default())
    }
}

impl SwarmRuntime {
    pub fn new(config: SwarmConfig) -> Self {
        Self {
            config,
            title: RwLock::new(String::new()),
            goal: RwLock::new(None),
            board: Arc::new(SwarmBoard::new()),
            tasks: Arc::new(SwarmTaskManager::new()),
            merge_queue: Arc::new(SwarmMergeQueue::new()),
            roster: RwLock::new(HashMap::new()),
            actors: Mutex::new(HashMap::new()),
            active_actors: AtomicUsize::new(0),
            pending_wakeups: AtomicUsize::new(0),
            settled_notify: Notify::new(),
            last_progress_ms: AtomicU64::new(now_ms()),
            watchdog_nudges: AtomicU32::new(0),
            watchdog_started: AtomicBool::new(false),
        }
    }

    pub fn touch_progress(&self) {
        self.last_progress_ms.store(now_ms(), Ordering::SeqCst);
        self.watchdog_nudges.store(0, Ordering::SeqCst);
    }

    pub async fn maybe_notify_settled(&self) {
        if self.active_actors.load(Ordering::SeqCst) == 0
            && self.pending_wakeups.load(Ordering::SeqCst) == 0
        {
            self.settled_notify.notify_waiters();
        }
    }

    pub fn ensure_watchdog(self: &Arc<Self>, session: &Arc<SessionInner>) {
        if !self.watchdog_started.swap(true, Ordering::SeqCst) {
            watchdog::spawn_watchdog(Arc::clone(self), Arc::clone(session));
        }
    }

    pub async fn set_goal(
        &self,
        session: &SessionInner,
        title: String,
        objective: String,
    ) -> Result<SwarmGoal> {
        let title = title.trim().to_owned();
        let objective = objective.trim().to_owned();
        if title.is_empty() {
            return Err(ZaalisError::invalid("titre Swarm vide"));
        }
        let goal = SwarmGoal {
            title: title.clone(),
            objective,
            updated_at_ms: now_ms(),
        };
        *self.title.write().await = title.clone();
        *self.goal.write().await = Some(goal.clone());
        if let Some(store) = &session.config.usage_store {
            let _ = store.save_swarm_meta(&session.config.session_id, &title, Some(&goal), "active");
        }
        session.events.emit(Event::SwarmGoalUpdated { goal: goal.clone() });
        self.touch_progress();
        Ok(goal)
    }

    pub async fn register_existing_member(
        self: &Arc<Self>,
        session: &Arc<SessionInner>,
        node: &AgentNode,
    ) {
        if let Some(ref name) = node.roster_name {
            self.roster.write().await.insert(name.clone(), node.id.clone());
        }
        if !node.state.is_terminal() {
            self.ensure_actor(session, &node.id).await;
        }
    }

    async fn ensure_actor(self: &Arc<Self>, session: &Arc<SessionInner>, agent_id: &AgentId) {
        let mut actors = self.actors.lock().await;
        if actors.contains_key(agent_id) {
            return;
        }
        let (tx, rx) = mpsc::unbounded_channel();
        let cancel = CancellationToken::new();
        actors.insert(
            agent_id.clone(),
            ActorHandle {
                agent_id: agent_id.clone(),
                inbox_tx: tx,
                actor_cancel: cancel.clone(),
            },
        );
        drop(actors);
        spawn_member_actor(
            Arc::clone(self),
            Arc::clone(session),
            agent_id.clone(),
            rx,
            cancel,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn add_member(
        self: &Arc<Self>,
        session: &Arc<SessionInner>,
        name: RosterName,
        brief: String,
        role: RoleSpec,
        swarm_role: SwarmRole,
        model: Option<ModelBinding>,
        permissions: Option<PermissionSet>,
        budget: Option<Budget>,
        workspace_mode: WorkspaceMode,
        context_origin: ContextOrigin,
        parent_id: Option<AgentId>,
        author: RosterName,
    ) -> Result<AgentNode> {
        if self.roster.read().await.contains_key(&name) {
            return Err(ZaalisError::invalid(format!("membre @{name} déjà présent")));
        }
        let current_count = self.roster.read().await.len();
        if current_count >= self.config.max_members {
            return Err(ZaalisError::new(
                zaalis_core::ErrorCode::BudgetExceeded,
                format!("limite de {} membres Swarm atteinte", self.config.max_members),
            ));
        }

        let coordinator_id = {
            let tree = session.tree.lock().await;
            parent_id.or_else(|| tree.roots().first().cloned())
        };
        let parent_node = if let Some(ref pid) = coordinator_id {
            session.tree.lock().await.get(pid).cloned()
        } else {
            None
        };

        let resolved_model = model.unwrap_or_else(|| {
            parent_node
                .as_ref()
                .map_or_else(|| ModelBinding::new(zaalis_core::ProviderId::Mistral, None), |p| p.model.inherited())
        });
        let resolved_perms = permissions.unwrap_or_else(|| {
            parent_node
                .as_ref()
                .map_or_else(|| PermissionSet::new(PermissionMode::Supervised), |p| p.permissions.clone())
        });
        let resolved_budget = budget.unwrap_or_else(|| {
            parent_node
                .as_ref()
                .map_or_else(Budget::default_root, |p| Budget::default_child(&p.budget))
        });

        let mut node = AgentNode::new(
            session.config.session_id.clone(),
            role,
            resolved_model,
            resolved_perms,
            now_ms(),
        )
        .with_budget(resolved_budget)
        .with_objective(brief.clone());
        node.roster_name = Some(name.clone());
        node.swarm_role = swarm_role;
        node.workspace_mode = workspace_mode;
        node.context_origin = context_origin.clone();
        node.state = AgentState::Sleeping;
        node.workspace = Some(workspace::provision_member_workspace(
            &session.config.workspace,
            &node,
        )?);

        // Seed history for Fresh vs Fork context before spawning actor.
        let initial_history: Vec<Message> = match &context_origin {
            ContextOrigin::Fresh => Vec::new(),
            ContextOrigin::Fork { from_agent_id, .. } => {
                let mut cloned = session
                    .histories
                    .lock()
                    .await
                    .get(from_agent_id)
                    .cloned()
                    .unwrap_or_default();
                crate::context::repair_interrupted_tools(&mut cloned);
                cloned
            }
        };

        let inserted_id = if let Some(ref pid) = coordinator_id {
            session
                .tree
                .lock()
                .await
                .insert_child(pid, node)
                .map_err(|e| ZaalisError::invalid(e.to_string()))?
        } else {
            session
                .tree
                .lock()
                .await
                .insert_root(node)
                .map_err(|e| ZaalisError::invalid(e.to_string()))?
        };
        let inserted = session
            .tree
            .lock()
            .await
            .get(&inserted_id)
            .cloned()
            .ok_or_else(|| ZaalisError::internal("membre inséré introuvable"))?;

        session
            .histories
            .lock()
            .await
            .insert(inserted.id.clone(), initial_history);
        self.roster
            .write()
            .await
            .insert(name.clone(), inserted.id.clone());
        session.events.emit(Event::AgentSpawned {
            agent: Box::new(inserted.clone()),
        });
        self.ensure_actor(session, &inserted.id).await;

        let formatted_brief = if brief.contains(&format!("@{name}")) {
            brief
        } else {
            format!("@{name} {brief}")
        };
        let _ = self
            .post_message(
                session,
                author,
                PostKind::Brief,
                formatted_brief,
                None,
                None,
                Vec::new(),
            )
            .await?;

        Ok(inserted)
    }

    pub async fn post_message(
        self: &Arc<Self>,
        session: &Arc<SessionInner>,
        author: RosterName,
        kind: PostKind,
        body: String,
        thread_id: Option<zaalis_core::ThreadId>,
        task_id: Option<TaskId>,
        artifacts: Vec<ArtifactRef>,
    ) -> Result<BoardPost> {
        let roster_snapshot = self.roster.read().await.clone();
        let post = self
            .board
            .post(
                session,
                author,
                kind,
                body,
                thread_id,
                task_id,
                artifacts,
                &roster_snapshot,
            )
            .await?;
        self.touch_progress();
        for (_name, recipient_id) in resolve_recipients(&post, &roster_snapshot) {
            self.revive_and_wake(
                session,
                &recipient_id,
                WakeupReason::BoardMention { post_seq: post.seq },
            )
            .await;
        }
        Ok(post)
    }

    pub async fn post_system(
        self: &Arc<Self>,
        session: &Arc<SessionInner>,
        author: RosterName,
        kind: PostKind,
        body: String,
        thread_id: Option<zaalis_core::ThreadId>,
        task_id: Option<TaskId>,
    ) -> Result<BoardPost> {
        let roster_snapshot = self.roster.read().await.clone();
        let post = self
            .board
            .post(
                session,
                author,
                kind,
                body,
                thread_id,
                task_id,
                Vec::new(),
                &roster_snapshot,
            )
            .await?;
        if kind != PostKind::Watchdog {
            for (_name, recipient_id) in resolve_recipients(&post, &roster_snapshot) {
                self.revive_and_wake(
                    session,
                    &recipient_id,
                    WakeupReason::BoardMention { post_seq: post.seq },
                )
                .await;
            }
        }
        Ok(post)
    }

    async fn revive_and_wake(
        self: &Arc<Self>,
        session: &Arc<SessionInner>,
        agent_id: &AgentId,
        reason: WakeupReason,
    ) {
        let state = session
            .tree
            .lock()
            .await
            .get(agent_id)
            .map(|n| n.state.clone());
        match state {
            Some(AgentState::Killed | AgentState::Cancelled) | None => return,
            Some(AgentState::Stopped) => {
                session.set_state(agent_id, AgentState::Pending).await;
                self.ensure_actor(session, agent_id).await;
            }
            _ => {
                self.ensure_actor(session, agent_id).await;
            }
        }
        self.deliver_wakeup(agent_id, reason).await;
    }

    pub async fn deliver_wakeup(&self, agent_id: &AgentId, reason: WakeupReason) {
        if let Some(handle) = self.actors.lock().await.get(agent_id).cloned() {
            self.pending_wakeups.fetch_add(1, Ordering::SeqCst);
            if handle.inbox_tx.send(reason).is_err() {
                self.pending_wakeups.fetch_sub(1, Ordering::SeqCst);
            }
        }
    }

    pub async fn wake_roster_member(self: &Arc<Self>, name: &RosterName, reason: WakeupReason) {
        if let Some(id) = self.roster.read().await.get(name).cloned() {
            self.deliver_wakeup(&id, reason).await;
        }
    }

    pub async fn has_active_verifier(&self, session: &SessionInner) -> bool {
        let tree = session.tree.lock().await;
        let active = tree
            .iter()
            .any(|n| n.swarm_role == SwarmRole::Verifier && !n.state.is_terminal());
        active
    }

    pub async fn notify_task_transitions(
        self: &Arc<Self>,
        session: &Arc<SessionInner>,
        updated: &SwarmTask,
        unblocked: &[SwarmTask],
    ) {
        if updated.status == TaskStatus::InReview {
            // Wake verifier(s) if present, else @coordinator.
            let verifiers: Vec<RosterName> = {
                let tree = session.tree.lock().await;
                tree.iter()
                    .filter(|n| n.swarm_role == SwarmRole::Verifier && !n.state.is_terminal())
                    .filter_map(|n| n.roster_name.clone())
                    .collect()
            };
            let target = updated
                .reviewer
                .clone()
                .or_else(|| verifiers.into_iter().next())
                .unwrap_or_else(RosterName::coordinator);
            let _ = self
                .post_system(
                    session,
                    updated
                        .assignee
                        .clone()
                        .unwrap_or_else(RosterName::coordinator),
                    PostKind::ReviewRequest,
                    format!(
                        "@{target} Tâche {} (`{}`) soumise en revue (`in_review`).",
                        updated.id, updated.title
                    ),
                    Some(updated.thread_id.clone()),
                    Some(updated.id.clone()),
                )
                .await;
        }
        for ready in unblocked {
            if let Some(ref who) = ready.assignee {
                self.wake_roster_member(
                    who,
                    WakeupReason::TaskUnblocked {
                        task_title: ready.title.clone(),
                    },
                )
                .await;
            }
        }
    }

    pub async fn switch_member_model(
        self: &Arc<Self>,
        session: &Arc<SessionInner>,
        agent_id: Option<AgentId>,
        name: Option<RosterName>,
        new_model: ModelBinding,
        reason: String,
    ) -> Result<AgentNode> {
        let target_id = match (agent_id, name) {
            (Some(id), _) => id,
            (None, Some(roster_name)) => self
                .roster
                .read()
                .await
                .get(&roster_name)
                .cloned()
                .ok_or_else(|| ZaalisError::not_found(format!("membre @{roster_name} introuvable")))?,
            (None, None) => return Err(ZaalisError::invalid("agent_id ou name requis")),
        };
        let (previous, updated) = {
            let mut tree = session.tree.lock().await;
            let node = tree
                .get_mut(&target_id)
                .ok_or_else(|| ZaalisError::not_found("membre introuvable"))?;
            if !matches!(
                node.state,
                AgentState::Pending | AgentState::Sleeping | AgentState::Stopped | AgentState::Done
            ) {
                return Err(ZaalisError::invalid(
                    "impossible de changer de modèle pendant un tour actif : attends l'état sleeping/stopped",
                ));
            }
            let previous = node.model.clone();
            node.model = new_model.clone();
            (previous, node.clone())
        };
        session.events.emit(Event::AgentModelSwitched {
            agent_id: target_id.clone(),
            previous,
            current: new_model,
            reason: reason.clone(),
        });
        if matches!(updated.state, AgentState::Sleeping | AgentState::Stopped) {
            self.revive_and_wake(session, &target_id, WakeupReason::ModelSwitched { reason })
                .await;
        }
        Ok(updated)
    }

    pub async fn kill_member(
        &self,
        session: &SessionInner,
        agent_id: Option<AgentId>,
        name: Option<RosterName>,
        discard_unmerged: bool,
    ) -> Result<AgentId> {
        let target_id = match (agent_id, name) {
            (Some(id), _) => id,
            (None, Some(roster_name)) => self
                .roster
                .read()
                .await
                .get(&roster_name)
                .cloned()
                .ok_or_else(|| ZaalisError::not_found(format!("membre @{roster_name} introuvable")))?,
            (None, None) => return Err(ZaalisError::invalid("agent_id ou name requis")),
        };
        let (workspace, roster_name, is_coord) = {
            let tree = session.tree.lock().await;
            let node = tree
                .get(&target_id)
                .ok_or_else(|| ZaalisError::not_found("membre introuvable"))?;
            (
                node.workspace.clone(),
                node.roster_name.clone(),
                node.swarm_role == SwarmRole::Coordinator,
            )
        };
        if is_coord {
            return Err(ZaalisError::denied("impossible de tuer le coordinateur"));
        }
        workspace::teardown_member_workspace(session, workspace.as_ref(), discard_unmerged).await?;
        if let Some(handle) = self.actors.lock().await.remove(&target_id) {
            handle.actor_cancel.cancel();
        }
        if let Some(cancel) = session.agent_cancels.lock().await.remove(&target_id) {
            cancel.cancel();
        }
        if let Some(name) = roster_name {
            self.roster.write().await.remove(&name);
        }
        session.set_state(&target_id, AgentState::Killed).await;
        if let Some(node) = session.tree.lock().await.get_mut(&target_id) {
            node.finished_at_ms = Some(now_ms());
        }
        self.maybe_notify_settled().await;
        Ok(target_id)
    }

    pub async fn start_or_prompt_turn(
        self: &Arc<Self>,
        session: &Arc<SessionInner>,
        prompt: String,
        images: Vec<zaalis_providers::ImagePart>,
        target: Option<AgentId>,
        turn_cancel: &CancellationToken,
    ) -> Result<()> {
        self.ensure_watchdog(session);
        // Ensure every non-terminal member already in tree is registered and has a live actor.
        let members: Vec<AgentNode> = session.tree.lock().await.iter().cloned().collect();
        for mut member in members {
            if member.roster_name.is_none() && member.parent_id.is_none() {
                member.roster_name = Some(RosterName::coordinator());
                member.swarm_role = SwarmRole::Coordinator;
                if let Some(n) = session.tree.lock().await.get_mut(&member.id) {
                    n.roster_name = member.roster_name.clone();
                    n.swarm_role = SwarmRole::Coordinator;
                }
            }
            self.register_existing_member(session, &member).await;
        }

        if self.goal.read().await.is_none() {
            let title: String = prompt.chars().take(64).collect();
            let _ = self.set_goal(session, title, prompt.clone()).await;
        }

        let target_id = if let Some(id) = target {
            id
        } else {
            self.roster
                .read()
                .await
                .get(&RosterName::coordinator())
                .cloned()
                .or_else(|| {
                    session
                        .tree
                        .try_lock()
                        .ok()
                        .and_then(|t| t.roots().first().cloned())
                })
                .ok_or_else(|| ZaalisError::invalid("swarm sans coordinateur"))?
        };

        self.revive_and_wake(
            session,
            &target_id,
            WakeupReason::UserPrompt {
                text: prompt,
                images,
            },
        )
        .await;

        loop {
            let notified = self.settled_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.active_actors.load(Ordering::SeqCst) == 0
                && self.pending_wakeups.load(Ordering::SeqCst) == 0
            {
                break;
            }
            tokio::select! {
                _ = &mut notified => {},
                _ = turn_cancel.cancelled() => return Err(ZaalisError::cancelled()),
                _ = session.shutdown_cancel.cancelled() => return Err(ZaalisError::cancelled()),
            }
        }
        Ok(())
    }

    pub async fn state_snapshot(
        &self,
        session: &SessionInner,
        from_seq: u64,
    ) -> SwarmStateResult {
        let agents = session.tree.lock().await.iter().cloned().collect();
        let (threads, tasks) = self.tasks.snapshot().await;
        let posts = self.board.posts_after(from_seq).await;
        SwarmStateResult {
            session_id: session.config.session_id.clone(),
            title: self.title.read().await.clone(),
            goal: self.goal.read().await.clone(),
            agents,
            threads,
            tasks,
            posts,
            last_board_seq: self.board.last_seq(),
            seq: session.events.current_sequence(),
        }
    }

    pub async fn restore_from_store(
        self: &Arc<Self>,
        session: &Arc<SessionInner>,
        store: &zaalis_store::Store,
    ) -> Result<()> {
        let snap = store.load_swarm_state(&session.config.session_id)?;
        *self.title.write().await = snap.title;
        *self.goal.write().await = snap.goal;
        self.tasks.restore(snap.threads, snap.tasks).await?;
        let cursors: HashMap<AgentId, u64> = snap.cursors.into_iter().collect();
        self.board.restore(snap.posts, cursors).await;

        let nodes: Vec<AgentNode> = session.tree.lock().await.iter().cloned().collect();
        for node in nodes {
            if let Some(ref name) = node.roster_name {
                self.roster.write().await.insert(name.clone(), node.id.clone());
            }
            if matches!(node.state, AgentState::Sleeping | AgentState::Stopped | AgentState::Pending) {
                if node.state == AgentState::Pending {
                    session.set_state(&node.id, AgentState::Stopped).await;
                }
                self.ensure_actor(session, &node.id).await;
            }
        }
        self.ensure_watchdog(session);
        Ok(())
    }
}
