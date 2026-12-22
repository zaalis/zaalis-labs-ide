use crate::session::SessionInner;
use crate::swarm::SwarmRuntime;
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Weak;
use tokio_util::sync::CancellationToken;
use zaalis_core::{
    AccessKind, ContextOrigin, ModelBinding, PermissionSet, PostKind, Result, RoleSpec,
    RosterName, SwarmRole, TaskId, TaskStatus, ThreadId, ThreadStatus, WorkspaceMode, ZaalisError,
};
use zaalis_guard::AccessRequest;
use zaalis_tools::{Tool, ToolContext, ToolDefinition, ToolResult};

pub fn register_swarm_tools(tools: &zaalis_tools::ToolRuntime, session: Weak<SessionInner>) -> Result<()> {
    tools.register(SwarmTitleGoalTool(session.clone()))?;
    tools.register(SwarmAddMemberTool(session.clone()))?;
    tools.register(SwarmPostTool(session.clone()))?;
    tools.register(SwarmThreadTool(session.clone()))?;
    tools.register(SwarmTaskTool(session.clone()))?;
    tools.register(SwarmSwitchModelTool(session.clone()))?;
    tools.register(SwarmLandTool(session.clone()))?;
    tools.register(SwarmKillTool(session.clone()))?;
    tools.register(SwarmStatusTool(session))?;
    Ok(())
}

/// Team management belongs to the coordinator. A member keeps only the actions
/// listed for its role; a plain root agent (not a member) is not restricted.
async fn require_swarm_role(
    session: &SessionInner,
    context: &ToolContext,
    also_allowed: &[SwarmRole],
    tool: &str,
) -> Result<()> {
    let role = session
        .tree
        .lock()
        .await
        .get(&context.agent_id)
        .map(|node| node.swarm_role);
    match role {
        Some(role @ (SwarmRole::Worker | SwarmRole::Verifier | SwarmRole::Monitor))
            if !also_allowed.contains(&role) =>
        {
            Err(ZaalisError::denied(format!(
                "{tool} est réservé au coordinateur du Swarm : demande-le avec swarm_post"
            )))
        }
        _ => Ok(()),
    }
}

fn swarm_of(session: &SessionInner) -> Result<std::sync::Arc<SwarmRuntime>> {
    session
        .swarm
        .clone()
        .ok_or_else(|| ZaalisError::unsupported("les outils swarm exigent une session en mode swarm"))
}

// ── 1. swarm_title_goal ──────────────────────────────────────────────────

#[derive(Debug)]
struct SwarmTitleGoalTool(Weak<SessionInner>);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TitleGoalInput {
    title: String,
    objective: String,
}

#[async_trait]
impl Tool for SwarmTitleGoalTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "swarm_title_goal".into(),
            description: "Définir ou mettre à jour le titre et l'objectif global (GOAL) du Swarm.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "objective": { "type": "string" }
                },
                "required": ["title", "objective"],
                "additionalProperties": false
            }),
        }
    }

    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        let _: TitleGoalInput = serde_json::from_value(input.clone())?;
        Ok(AccessRequest::new(context.agent_id.clone(), "swarm_title_goal", AccessKind::Session))
    }

    async fn execute(&self, input: Value, context: ToolContext, _cancel: CancellationToken) -> Result<ToolResult> {
        let args: TitleGoalInput = serde_json::from_value(input)?;
        let session = self.0.upgrade().ok_or_else(ZaalisError::cancelled)?;
        let swarm = swarm_of(&session)?;
        let caller = session.tree.lock().await.get(&context.agent_id).cloned();
        if !caller.is_some_and(|n| n.swarm_role == SwarmRole::Coordinator) {
            return Err(ZaalisError::denied("seul @coordinator peut modifier le GOAL"));
        }
        let goal = swarm.set_goal(&session, args.title, args.objective).await?;
        Ok(ToolResult {
            summary: format!("GOAL défini : {}", goal.title),
            value: serde_json::to_value(goal)?,
        })
    }
}

// ── 2. swarm_add_member ──────────────────────────────────────────────────

#[derive(Debug)]
struct SwarmAddMemberTool(Weak<SessionInner>);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AddMemberInput {
    name: String,
    brief: String,
    #[serde(default = "default_role")]
    swarm_role: SwarmRole,
    #[serde(default)]
    mutating: Option<bool>,
    #[serde(default)]
    instructions: String,
    #[serde(default)]
    workspace_mode: WorkspaceMode,
    #[serde(default)]
    fork_from: Option<String>,
    #[serde(default)]
    model: Option<ModelBinding>,
    #[serde(default)]
    tasks: Vec<String>,
    #[serde(default)]
    allowed_mcp_servers: Option<Vec<String>>,
}

fn default_role() -> SwarmRole {
    SwarmRole::Worker
}

#[async_trait]
impl Tool for SwarmAddMemberTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "swarm_add_member".into(),
            description: "Ajouter un ou plusieurs membres nommés au Swarm (ex: @architect, @verifier, ou pool sharded via tasks=[...]). Poste le brief public sur le board et réveille chaque nouveau membre.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "Nom court minuscule (a-z, 0-9, -, _), max 24 caractères." },
                    "brief": { "type": "string" },
                    "swarm_role": { "type": "string", "enum": ["worker", "verifier", "monitor"] },
                    "mutating": { "type": "boolean" },
                    "instructions": { "type": "string" },
                    "workspace_mode": { "type": "string", "enum": ["inherit", "share", "branch", "snapshot"] },
                    "fork_from": { "type": "string", "description": "Nom roster optionnel pour forker le contexte au lieu d'un contexte vierge." },
                    "model": { "type": "object" },
                    "tasks": { "type": "array", "items": { "type": "string" }, "description": "Cibles sharded optionnelles générant <name>-1..k." },
                    "allowed_mcp_servers": { "type": "array", "items": { "type": "string" }, "description": "Liste blanche optionnelle de serveurs MCP autorisés pour ce membre." }
                },
                "required": ["name", "brief"],
                "additionalProperties": false
            }),
        }
    }

    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        let args: AddMemberInput = serde_json::from_value(input.clone())?;
        Ok(AccessRequest::new(context.agent_id.clone(), "swarm_add_member", AccessKind::Spawn).with_target(args.name))
    }

    async fn execute(&self, input: Value, context: ToolContext, _cancel: CancellationToken) -> Result<ToolResult> {
        let args: AddMemberInput = serde_json::from_value(input)?;
        let session = self.0.upgrade().ok_or_else(ZaalisError::cancelled)?;
        require_swarm_role(&session, &context, &[], "swarm_add_member").await?;
        let swarm = swarm_of(&session)?;
        if args.swarm_role == SwarmRole::Coordinator || args.swarm_role == SwarmRole::Standard {
            return Err(ZaalisError::invalid("swarm_role autorisé : worker, verifier ou monitor"));
        }
        let caller_name = session
            .tree
            .lock()
            .await
            .get(&context.agent_id)
            .and_then(|n| n.roster_name.clone())
            .unwrap_or_else(RosterName::coordinator);

        let context_origin = if let Some(ref source_raw) = args.fork_from {
            let source_name = RosterName::parse(source_raw)?;
            let source_id = swarm
                .roster
                .read()
                .await
                .get(&source_name)
                .cloned()
                .ok_or_else(|| ZaalisError::not_found(format!("membre source @{source_name} introuvable pour fork")))?;
            ContextOrigin::Fork {
                from_agent_id: source_id,
                up_to_seq: swarm.board.last_seq(),
            }
        } else {
            ContextOrigin::Fresh
        };

        let mutating = args.mutating.unwrap_or(args.swarm_role == SwarmRole::Worker);
        let slices: Vec<(String, String)> = if args.tasks.is_empty() {
            vec![(args.name.clone(), args.brief.clone())]
        } else {
            args.tasks
                .iter()
                .enumerate()
                .map(|(i, slice)| {
                    (
                        format!("{}-{}", args.name, i + 1),
                        format!("{}\n\nCible assignée : {slice}", args.brief),
                    )
                })
                .collect()
        };

        let mut spawned = Vec::new();
        for (raw_name, brief) in slices {
            let roster_name = RosterName::parse(&raw_name)?;
            if roster_name.is_reserved_worker_name() {
                return Err(ZaalisError::invalid(format!("nom réservé : {roster_name}")));
            }
            let role = RoleSpec {
                name: roster_name.to_string(),
                label: format!("@{roster_name}"),
                instructions: args.instructions.clone(),
                mutating,
                allowed_mcp_servers: args.allowed_mcp_servers.clone(),
            };
            let permissions = if !mutating || args.swarm_role == SwarmRole::Verifier {
                Some(PermissionSet::new(zaalis_core::PermissionMode::Semi))
            } else {
                None
            };
            let node = swarm
                .add_member(
                    &session,
                    roster_name.clone(),
                    brief,
                    role,
                    args.swarm_role,
                    args.model.clone(),
                    permissions,
                    None,
                    args.workspace_mode,
                    context_origin.clone(),
                    Some(context.agent_id.clone()),
                    caller_name.clone(),
                )
                .await?;
            spawned.push(json!({
                "agent_id": node.id,
                "roster_name": node.roster_name,
                "workspace": node.workspace,
            }));
        }
        Ok(ToolResult {
            summary: format!("{} membre(s) ajouté(s) au Swarm", spawned.len()),
            value: json!({ "members": spawned }),
        })
    }
}

// ── 3. swarm_post ────────────────────────────────────────────────────────

#[derive(Debug)]
struct SwarmPostTool(Weak<SessionInner>);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PostInput {
    #[serde(default = "default_kind")]
    kind: PostKind,
    body: String,
    #[serde(default)]
    thread_id: Option<ThreadId>,
    #[serde(default)]
    task_id: Option<TaskId>,
}

fn default_kind() -> PostKind {
    PostKind::Progress
}

#[async_trait]
impl Tool for SwarmPostTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "swarm_post".into(),
            description: "Publier un message sur le board partagé du Swarm. Utilise `@nom`, `@groupe` ou `@all` pour réveiller les destinataires.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "kind": { "type": "string", "enum": ["brief","progress","question","handoff","review_request","review_approved","review_rejected"] },
                    "body": { "type": "string" },
                    "thread_id": { "type": "string" },
                    "task_id": { "type": "string" }
                },
                "required": ["body"],
                "additionalProperties": false
            }),
        }
    }

    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        let _: PostInput = serde_json::from_value(input.clone())?;
        Ok(AccessRequest::new(context.agent_id.clone(), "swarm_post", AccessKind::Session))
    }

    async fn execute(&self, input: Value, context: ToolContext, _cancel: CancellationToken) -> Result<ToolResult> {
        let args: PostInput = serde_json::from_value(input)?;
        let session = self.0.upgrade().ok_or_else(ZaalisError::cancelled)?;
        let swarm = swarm_of(&session)?;
        let author = session
            .tree
            .lock()
            .await
            .get(&context.agent_id)
            .and_then(|n| n.roster_name.clone())
            .unwrap_or_else(RosterName::coordinator);
        let post = swarm
            .post_message(&session, author, args.kind, args.body, args.thread_id, args.task_id, Vec::new())
            .await?;
        Ok(ToolResult {
            summary: format!("Post #{} publié sur le board", post.seq),
            value: serde_json::to_value(post)?,
        })
    }
}

// ── 4. swarm_thread ──────────────────────────────────────────────────────

#[derive(Debug)]
struct SwarmThreadTool(Weak<SessionInner>);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ThreadInput {
    action: String,
    #[serde(default)]
    thread_id: Option<ThreadId>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    status: Option<ThreadStatus>,
}

#[async_trait]
impl Tool for SwarmThreadTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "swarm_thread".into(),
            description: "Créer ou mettre à jour un Thread (chantier logique) du Swarm.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["create", "update"] },
                    "thread_id": { "type": "string" },
                    "title": { "type": "string" },
                    "description": { "type": "string" },
                    "status": { "type": "string", "enum": ["open", "moving", "blocked", "done"] }
                },
                "required": ["action"],
                "additionalProperties": false
            }),
        }
    }

    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        let _: ThreadInput = serde_json::from_value(input.clone())?;
        Ok(AccessRequest::new(context.agent_id.clone(), "swarm_thread", AccessKind::Session))
    }

    async fn execute(&self, input: Value, _context: ToolContext, _cancel: CancellationToken) -> Result<ToolResult> {
        let args: ThreadInput = serde_json::from_value(input)?;
        let session = self.0.upgrade().ok_or_else(ZaalisError::cancelled)?;
        let swarm = swarm_of(&session)?;
        let thread = match args.action.as_str() {
            "create" => {
                swarm
                    .tasks
                    .create_thread(
                        &session,
                        args.title.unwrap_or_default(),
                        args.description.unwrap_or_default(),
                    )
                    .await?
            }
            "update" => {
                let id = args
                    .thread_id
                    .ok_or_else(|| ZaalisError::invalid("thread_id requis pour update"))?;
                swarm
                    .tasks
                    .update_thread(&session, &id, args.title, args.description, args.status)
                    .await?
            }
            other => return Err(ZaalisError::invalid(format!("action thread inconnue : {other}"))),
        };
        swarm.touch_progress();
        Ok(ToolResult {
            summary: format!("Thread {} ({})", thread.id, thread.title),
            value: serde_json::to_value(thread)?,
        })
    }
}

// ── 5. swarm_task ────────────────────────────────────────────────────────

#[derive(Debug)]
struct SwarmTaskTool(Weak<SessionInner>);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TaskInput {
    action: String,
    #[serde(default)]
    thread_id: Option<ThreadId>,
    #[serde(default)]
    task_id: Option<TaskId>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    acceptance_criteria: Option<String>,
    #[serde(default)]
    assignee: Option<String>,
    #[serde(default)]
    reviewer: Option<String>,
    #[serde(default)]
    status: Option<TaskStatus>,
    #[serde(default)]
    depends_on: Vec<TaskId>,
    #[serde(default)]
    files_owned: Vec<String>,
    #[serde(default)]
    expected_version: Option<u64>,
    #[serde(default)]
    artifact_refs: Vec<String>,
}

#[async_trait]
impl Tool for SwarmTaskTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "swarm_task".into(),
            description: "Créer ou mettre à jour une tâche du Swarm (avec dépendances DAG, assignation, porte InReview vers @verifier).".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["create", "update"] },
                    "thread_id": { "type": "string" },
                    "task_id": { "type": "string" },
                    "title": { "type": "string" },
                    "description": { "type": "string" },
                    "acceptance_criteria": { "type": "string" },
                    "assignee": { "type": "string" },
                    "reviewer": { "type": "string" },
                    "status": { "type": "string", "enum": ["open","claimed","in_progress","in_review","changes_requested","done","failed","blocked"] },
                    "depends_on": { "type": "array", "items": { "type": "string" } },
                    "files_owned": { "type": "array", "items": { "type": "string" } },
                    "expected_version": { "type": "integer" },
                    "artifact_refs": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["action"],
                "additionalProperties": false
            }),
        }
    }

    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        let _: TaskInput = serde_json::from_value(input.clone())?;
        Ok(AccessRequest::new(context.agent_id.clone(), "swarm_task", AccessKind::Session))
    }

    async fn execute(&self, input: Value, context: ToolContext, _cancel: CancellationToken) -> Result<ToolResult> {
        let args: TaskInput = serde_json::from_value(input)?;
        let session = self.0.upgrade().ok_or_else(ZaalisError::cancelled)?;
        let swarm = swarm_of(&session)?;
        let assignee = args.assignee.as_deref().map(RosterName::parse).transpose()?;
        let reviewer = args.reviewer.as_deref().map(RosterName::parse).transpose()?;

        let task = match args.action.as_str() {
            "create" => {
                let tid = args
                    .thread_id
                    .ok_or_else(|| ZaalisError::invalid("thread_id requis pour create"))?;
                let created = swarm
                    .tasks
                    .create_task(
                        &session,
                        tid,
                        args.title.unwrap_or_default(),
                        args.description.unwrap_or_default(),
                        args.acceptance_criteria.unwrap_or_default(),
                        assignee.clone(),
                        reviewer,
                        args.depends_on,
                        args.files_owned,
                    )
                    .await?;
                if let Some(ref who) = assignee {
                    if created.status == TaskStatus::Open {
                        swarm
                            .wake_roster_member(
                                who,
                                crate::swarm::actor::WakeupReason::TaskUnblocked {
                                    task_title: created.title.clone(),
                                },
                            )
                            .await;
                    }
                }
                created
            }
            "update" => {
                let tid = args
                    .task_id
                    .ok_or_else(|| ZaalisError::invalid("task_id requis pour update"))?;
                let caller_role = session
                    .tree
                    .lock()
                    .await
                    .get(&context.agent_id)
                    .map(|n| n.swarm_role);
                let has_verifier = swarm.has_active_verifier(&session).await;
                let (updated, unblocked) = swarm
                    .tasks
                    .update_task(
                        &session,
                        caller_role,
                        has_verifier,
                        &tid,
                        args.status,
                        assignee,
                        reviewer,
                        args.expected_version,
                        args.artifact_refs,
                    )
                    .await?;
                swarm.notify_task_transitions(&session, &updated, &unblocked).await;
                updated
            }
            other => return Err(ZaalisError::invalid(format!("action tâche inconnue : {other}"))),
        };
        swarm.touch_progress();
        Ok(ToolResult {
            summary: format!("Tâche {} ({:?}, v{})", task.id, task.status, task.version),
            value: serde_json::to_value(task)?,
        })
    }
}

// ── 6. swarm_switch_model ────────────────────────────────────────────────

#[derive(Debug)]
struct SwarmSwitchModelTool(Weak<SessionInner>);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SwitchModelInput {
    name: String,
    model: ModelBinding,
    #[serde(default)]
    reason: String,
}

#[async_trait]
impl Tool for SwarmSwitchModelTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "swarm_switch_model".into(),
            description: "Basculer un membre en sommeil (ou soi-même) vers un autre modèle en conservant son historique.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string" },
                    "model": { "type": "object" },
                    "reason": { "type": "string" }
                },
                "required": ["name", "model"],
                "additionalProperties": false
            }),
        }
    }

    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        let args: SwitchModelInput = serde_json::from_value(input.clone())?;
        Ok(AccessRequest::new(context.agent_id.clone(), "swarm_switch_model", AccessKind::Session).with_target(args.name))
    }

    async fn execute(&self, input: Value, context: ToolContext, _cancel: CancellationToken) -> Result<ToolResult> {
        let args: SwitchModelInput = serde_json::from_value(input)?;
        let session = self.0.upgrade().ok_or_else(ZaalisError::cancelled)?;
        let own_name = session
            .tree
            .lock()
            .await
            .get(&context.agent_id)
            .and_then(|node| node.roster_name.clone());
        if own_name != Some(RosterName::parse(&args.name)?) {
            require_swarm_role(&session, &context, &[], "swarm_switch_model").await?;
        }
        let swarm = swarm_of(&session)?;
        let target = RosterName::parse(&args.name)?;
        let node = swarm
            .switch_member_model(&session, None, Some(target), args.model, args.reason)
            .await?;
        Ok(ToolResult {
            summary: format!("Modèle de @{} basculé", node.roster_name.as_ref().map_or("membre", |r| r.as_str())),
            value: serde_json::to_value(node)?,
        })
    }
}

// ── 7. swarm_land ────────────────────────────────────────────────────────

#[derive(Debug)]
struct SwarmLandTool(Weak<SessionInner>);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LandInput {
    name: String,
    #[serde(default)]
    task_id: Option<TaskId>,
    #[serde(default)]
    verify_command: Option<String>,
}

#[async_trait]
impl Tool for SwarmLandTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "swarm_land".into(),
            description: "Intégrer le worktree validé d'un membre via la Merge Queue (checkpoint + patch complet + rollback auto en cas d'échec).".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string" },
                    "task_id": { "type": "string" },
                    "verify_command": { "type": "string" }
                },
                "required": ["name"],
                "additionalProperties": false
            }),
        }
    }

    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        let args: LandInput = serde_json::from_value(input.clone())?;
        // A verification command runs on the host: the permission engine has to
        // see it as a command, not as a mere merge.
        let (kind, target) = match args.verify_command.as_deref().map(str::trim) {
            Some(command) if !command.is_empty() => (AccessKind::Execute, command.to_owned()),
            _ => (AccessKind::Edit, format!("merge @{}", args.name)),
        };
        Ok(AccessRequest::new(context.agent_id.clone(), "swarm_land", kind)
            .with_target(target)
            .sensitive(true))
    }

    async fn execute(&self, input: Value, context: ToolContext, _cancel: CancellationToken) -> Result<ToolResult> {
        let args: LandInput = serde_json::from_value(input)?;
        let session = self.0.upgrade().ok_or_else(ZaalisError::cancelled)?;
        require_swarm_role(&session, &context, &[SwarmRole::Verifier], "swarm_land").await?;
        let swarm = swarm_of(&session)?;
        let target = RosterName::parse(&args.name)?;
        let agent_id = swarm
            .roster
            .read()
            .await
            .get(&target)
            .cloned()
            .ok_or_else(|| ZaalisError::not_found(format!("membre @{target} introuvable")))?;
        let entry = swarm
            .merge_queue
            .land(&swarm, &session, &agent_id, args.task_id.as_ref(), args.verify_command.as_deref())
            .await?;
        swarm.touch_progress();
        Ok(ToolResult {
            summary: format!("Worktree de @{target} intégré ({} fichier(s))", entry.files),
            value: serde_json::to_value(entry)?,
        })
    }
}

// ── 8. swarm_kill ────────────────────────────────────────────────────────

#[derive(Debug)]
struct SwarmKillTool(Weak<SessionInner>);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct KillInput {
    name: String,
    #[serde(default)]
    discard_unmerged: bool,
}

#[async_trait]
impl Tool for SwarmKillTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "swarm_kill".into(),
            description: "Terminer définitivement un membre du Swarm et supprimer son worktree isolé (refuse si des changements non intégrés existent sauf discard_unmerged=true).".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string" },
                    "discard_unmerged": { "type": "boolean" }
                },
                "required": ["name"],
                "additionalProperties": false
            }),
        }
    }

    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        let args: KillInput = serde_json::from_value(input.clone())?;
        Ok(AccessRequest::new(context.agent_id.clone(), "swarm_kill", AccessKind::Session).with_target(args.name))
    }

    async fn execute(&self, input: Value, context: ToolContext, _cancel: CancellationToken) -> Result<ToolResult> {
        let args: KillInput = serde_json::from_value(input)?;
        let session = self.0.upgrade().ok_or_else(ZaalisError::cancelled)?;
        require_swarm_role(&session, &context, &[], "swarm_kill").await?;
        let swarm = swarm_of(&session)?;
        let target = RosterName::parse(&args.name)?;
        let id = swarm
            .kill_member(&session, None, Some(target.clone()), args.discard_unmerged)
            .await?;
        Ok(ToolResult {
            summary: format!("Membre @{target} ({id}) terminé"),
            value: json!({ "agent_id": id, "killed": true }),
        })
    }
}

// ── 9. swarm_status ──────────────────────────────────────────────────────

#[derive(Debug)]
struct SwarmStatusTool(Weak<SessionInner>);

#[async_trait]
impl Tool for SwarmStatusTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "swarm_status".into(),
            description: "Lire l'état compact du Swarm : GOAL, membres, threads/tâches et file de fusion.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
        }
    }

    fn access(&self, _input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        Ok(AccessRequest::new(context.agent_id.clone(), "swarm_status", AccessKind::Read))
    }

    async fn execute(&self, _input: Value, _context: ToolContext, _cancel: CancellationToken) -> Result<ToolResult> {
        let session = self.0.upgrade().ok_or_else(ZaalisError::cancelled)?;
        let swarm = swarm_of(&session)?;
        let state = swarm.state_snapshot(&session, 0).await;
        Ok(ToolResult {
            summary: format!(
                "Swarm `{}` : {} membre(s), {} thread(s), {} tâche(s), {} post(s)",
                state.title,
                state.agents.len(),
                state.threads.len(),
                state.tasks.len(),
                state.posts.len()
            ),
            value: serde_json::to_value(state)?,
        })
    }
}
