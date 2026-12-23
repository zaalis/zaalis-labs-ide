use crate::interaction::PlanAnswer;
use crate::prompt::system_prompt;
use crate::session::{SessionInner, SessionRunMode};
use futures_util::StreamExt;
use std::sync::Arc;
use std::time::Instant;
use tokio_util::sync::CancellationToken;
use zaalis_core::{
    now_ms, AgentNode, AgentState, PermissionAnswer, PermissionMode, RequestId, Result, Segment,
    SegmentId, SegmentKind, ToolCallId, Usage, ZaalisError,
};
use zaalis_extensions::HookEvent;
use zaalis_protocol::{AgentReport, Event, ToolOutcome};
use zaalis_providers::{
    Message, ProviderState, StopReason, ToolInvocation as ProviderToolInvocation, ToolSpec,
    TurnEvent, TurnRequest,
};
use zaalis_tools::{ToolContext, ToolDispatch, ToolInvocation};

/// A safety net against a runaway loop, not a work limit: a real task can run
/// for hours (hundreds of rounds), like a Codex session.
const MAX_RUNTIME_ROUNDS: u32 = 5_000;
/// Consecutive provider failures (cut stream, 5xx, rate limit) retried before
/// the turn gives up. A long autonomous task must survive a network blip.
const MAX_ROUND_RETRIES: u32 = 10;
const COMPUTER_CAPTURE_PROMPT: &str =
    "[Capture actuelle du bureau — utilise cette image pour poursuivre le contrôle.]";
/// Label of the vision message carrying images that tools other than the
/// desktop capture returned (a Blender render, an image file that was read…).
const TOOL_IMAGES_PROMPT_PREFIX: &str = "[Images renvoyées par les outils";
/// Images one tool call may hand to the model, and one round in total: enough
/// for "before / after" or a few views, bounded so a request stays affordable.
const MAX_IMAGES_PER_CALL: usize = 4;
const MAX_IMAGES_PER_ROUND: usize = 8;
/// The tools kept when the model's context window cannot hold the whole
/// catalogue: enough to explore, edit and verify a project.
/// Every other registered tool stays reachable through tool_search/tool_call.
const ESSENTIAL_TOOLS: [&str; 25] = [
    "read", "list", "tree", "glob", "grep", "code_search", "edit", "write", "apply_patch", "run",
    "todo", "workspace", "enter_plan_mode", "exit_plan_mode", "web_search", "web_fetch",
    "tool_search", "tool_describe", "tool_call", "request_user_input",
    "spawn_agent", "spawn_agents", "agent_status", "agent_wait", "agent_cancel",
];
const REDUCED_TOOLS_NOTE: &str = "\n\nCONTEXTE RÉDUIT : la fenêtre de contexte du modèle est petite, seuls les outils essentiels sont proposés pour ce tour.";
/// Corrections a model without native tools may get, in a row, for an
/// unreadable tool call before the turn reports it to the user.
const MAX_TOOL_REPAIRS: u32 = 2;
/// Output allowed for one model call, and what it may grow to after an answer
/// was cut: writing a large file must not fail at the same limit again.
const BASE_OUTPUT_TOKENS: usize = 8_192;
const LARGE_OUTPUT_TOKENS: usize = 32_768;
const TRUNCATED_CALL_NOTE: &str = " Ta réponse précédente a été coupée par la limite de longueur : écris les gros contenus en plusieurs appels plus petits.";
/// The same tool failing with the same error this many times in a row ends
/// the turn: past that point the model is looping, not making progress.
const MAX_REPEATED_TOOL_FAILURES: u32 = 3;
const REPEATED_FAILURE_HINT: &str = "Cet appel a déjà échoué avec la même erreur. Ne le renvoie pas tel quel : corrige les arguments selon le schéma, utilise un autre outil, ou explique le blocage à l'utilisateur.";

/// Consecutive identical failures of one tool, whatever the arguments: a
/// model that varies only an objective text is still repeating one mistake.
#[derive(Debug, Default)]
struct FailureStreak {
    key: Option<(String, String)>,
    count: u32,
}

impl FailureStreak {
    /// Record one outcome and return how many times in a row it has failed
    /// the same way (0 after a success or a different error).
    fn observe(&mut self, tool: &str, outcome: &ToolOutcome) -> u32 {
        let error = match outcome {
            ToolOutcome::Error { message, .. } => message.clone(),
            ToolOutcome::Denied { reason, .. } => reason.clone(),
            _ => {
                *self = Self::default();
                return 0;
            }
        };
        let key = (tool.to_owned(), error);
        if self.key.as_ref() == Some(&key) {
            self.count = self.count.saturating_add(1);
        } else {
            self.key = Some(key);
            self.count = 1;
        }
        self.count
    }
}
/// Relaunches, in a row and without any tool call in between, of a model that
/// stopped while its todo list still had open items. Past that, the model is
/// telling us it is done or blocked: the turn ends normally.
const MAX_TODO_NUDGES_IN_A_ROW: u32 = 2;
/// Total relaunches for open todos in one turn: a long task gets many, a model
/// that keeps a stale list forever cannot loop until the safety ceiling.
const MAX_TODO_NUDGES: u32 = 40;

/// The reminder sent when the model stops with work left on its own list.
fn todo_continue_prompt(open: &[String]) -> String {
    let shown: Vec<String> = open.iter().take(8).map(|item| format!("- {item}")).collect();
    let more = open.len().saturating_sub(shown.len());
    format!(
        "Ta liste de travail contient encore {} étape(s) non terminée(s) :\n{}{}\nContinue le travail maintenant avec les outils, sans redemander de confirmation. Si une étape est réellement terminée, marque-la completed avec todo ; si elle est impossible ou bloquée, retire-la de la liste et explique pourquoi dans ta réponse finale.",
        open.len(),
        shown.join("\n"),
        if more > 0 { format!("\n… et {more} autre(s)") } else { String::new() }
    )
}

/// The open items of a todo tool result (anything not completed).
fn open_todo_items(outcome: &ToolOutcome) -> Option<Vec<String>> {
    let ToolOutcome::Ok { result, .. } = outcome else { return None };
    let items = result.as_array()?;
    Some(
        items
            .iter()
            .filter(|item| item.get("status").and_then(serde_json::Value::as_str) != Some("completed"))
            .filter_map(|item| item.get("text").and_then(serde_json::Value::as_str))
            .map(str::to_owned)
            .collect(),
    )
}

/// Same reminder as ACTION_NUDGE, for a model that calls tools natively.
const NATIVE_ACTION_NUDGE: &str = "Tu as annoncé une action sans l'exécuter. Si un outil est nécessaire, appelle-le maintenant ; sinon donne directement ta réponse finale.";
const ACTION_NUDGE: &str = "Tu as annoncé une action sans l'exécuter. Si un outil est nécessaire, réponds maintenant par son appel JSON {\"tool_call\":{\"name\":\"…\",\"arguments\":{…}}} et rien après ; sinon donne directement ta réponse finale.";

/// The instruction sent back when a call under the fallback protocol could
/// not be read. It names the defect, since a small model fixes what it is told.
fn tool_repair_prompt(reason: &str) -> String {
    format!(
        "Ton appel d'outil n'a pas été exécuté : {reason}. Réessaie en terminant ta réponse par UN SEUL objet JSON valide, sans rien écrire après :\n{{\"tool_call\":{{\"name\":\"<nom>\",\"arguments\":{{ ... }}}}}}\nSi aucun outil n'est nécessaire, réponds directement en texte."
    )
}

/// Whether a short answer ends by announcing an action it never performed
/// ("Commençons par lister le dossier."). Small local models without native
/// tools often stop there; only then is the model reminded to act.
pub(crate) fn announces_pending_action(text: &str) -> bool {
    let text = text.trim();
    if text.is_empty() || text.chars().count() > 600 {
        return false;
    }
    let last = text
        .rsplit("\n\n")
        .next()
        .unwrap_or(text)
        .to_lowercase();
    const ANNOUNCES: [&str; 12] = [
        "je vais", "je commence", "commençons", "commencons", "laisse-moi", "laissez-moi",
        "je m'apprête", "d'abord", "let me", "i'll", "i will", "first,",
    ];
    const ACTIONS: [&str; 30] = [
        "lister", "lire", "analyser", "explorer", "examiner", "afficher", "vérifier", "verifier",
        "rechercher", "chercher", "ouvrir", "exécuter", "executer", "lancer", "regarder",
        "consulter", "parcourir", "inspecter", "créer", "modifier", "list", "read", "check",
        "look", "open", "run", "search", "explore", "inspect", "create",
    ];
    ANNOUNCES.iter().any(|phrase| last.contains(phrase))
        && ACTIONS.iter().any(|verb| last.contains(verb))
}

/// The desktop-mode instructions, naming the tools the turn actually has.
fn desktop_mode_prompt(tools: &[zaalis_tools::ToolDefinition]) -> String {
    let has = |name: &str| tools.iter().any(|tool| tool.name == name);
    let mut prompt = String::from("\n\nMODE CONTRÔLE DU BUREAU : tu pilotes le PC avec computer ET tu gardes tous tes autres outils");
    let others: Vec<&str> = [
        ("run", "run (commandes)"),
        ("process", "process (tâches de fond)"),
        ("read", "fichiers (read/write/edit)"),
        ("browser", "browser"),
        ("web_search", "web_search/web_fetch"),
        ("workspace", "workspace (projet, GitHub)"),
        ("mcp", "mcp, mcp_resources"),
        ("skill", "skill"),
        ("spawn_agent", "sous-agents"),
    ]
    .iter()
    .filter(|(name, _)| has(name))
    .map(|(_, label)| *label)
    .collect();
    if !others.is_empty() {
        prompt.push_str(" : ");
        prompt.push_str(&others.join(", "));
    }
    prompt.push_str(". Choisis le chemin le plus sûr : une commande, un fichier, une API ou un serveur MCP (Blender par exemple) bat une suite de clics ; garde computer pour ce qui n’existe qu’à l’écran. ");
    prompt.push_str("Gestes de computer : click/double_click/triple_click (sélectionner une ligne), mouse_down/mouse_up (glisser précis, sélection longue), hold_key (maintenir une touche N secondes), cursor_position, clipboard_read/clipboard_write (coller un long texte, récupérer un texte copié), zoom (agrandir une zone pour lire un petit texte), batch (plusieurs gestes en un appel quand l’état est connu). ");
    prompt.push_str("Après une action importante, inspect dit si l’écran a VRAIMENT changé : fie-toi à ce verdict. Termine dès que le résultat demandé est confirmé.");
    prompt
}

#[derive(Debug)]
struct ToolExecution {
    outcome: ToolOutcome,
    images: Vec<zaalis_providers::ImagePart>,
}

/// How a tool bears on the completion gate.
enum ToolCategory {
    /// Creates, replaces or edits a file (`write`, `apply_patch`, `edit`).
    Mutate,
    /// Reads state back, which counts as verifying a prior mutation.
    Verify,
    /// Everything else — no bearing on the gate.
    Other,
}

fn tool_category(name: &str) -> ToolCategory {
    match name {
        "write" | "apply_patch" | "edit" => ToolCategory::Mutate,
        "read" | "grep" | "code_search" | "list" | "tree" | "glob" => ToolCategory::Verify,
        _ => ToolCategory::Other,
    }
}

fn is_parallel_safe_tool(name: &str) -> bool {
    matches!(
        name,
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
            | "agent_status"
            | "tool_search"
            | "tool_describe"
    )
}

fn effective_tool_name(call: &ProviderToolInvocation) -> String {
    if call.name == "tool_call" {
        call.arguments
            .get("name")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("tool_call")
            .to_owned()
    } else {
        call.name.clone()
    }
}

#[derive(Debug)]
pub(crate) struct AgentRun {
    pub report: AgentReport,
    pub history: Vec<Message>,
}

#[derive(Debug, Default)]
struct Timeline {
    next_index: u32,
    text: Option<Segment>,
    reasoning: Option<Segment>,
}

pub(crate) async fn run_agent(
    session: Arc<SessionInner>,
    mut node: AgentNode,
    mut history: Vec<Message>,
    cancel: CancellationToken,
) -> Result<AgentRun> {
    let started = Instant::now();
    let mut usage = node.usage;
    let mut timeline = Timeline::default();
    let mut tools_used = Vec::new();
    let mut files_changed = Vec::new();
    // Completion-gate bookkeeping. `verified_since_mutation` starts true so a
    // turn that never mutates anything (a chat answer, a read-only agent) can
    // never trip the gate.
    let mut file_mutations = 0_u32;
    let mut verified_since_mutation = true;
    let mut completion_nudged = false;
    let mut planning = node.plan_mode
        || node.permissions.mode == PermissionMode::Plan
        || session.config.mode == SessionRunMode::Plan;
    if planning && !node.plan_mode {
        node.plan_mode = true;
        if node.permissions.mode != PermissionMode::Plan && node.saved_permission_mode.is_none() {
            node.saved_permission_mode = Some(node.permissions.mode);
        }
        node.permissions.mode = PermissionMode::Plan;
        session.update_runtime_limits(&node).await;
    }
    let mut plan_revision = 0_u32;
    let mut partial_reason = None;
    let mut tool_repairs = 0_u32;
    let mut failure_streak = FailureStreak::default();
    let mut stop_notice: Option<String> = None;
    let mut action_nudged = false;
    let mut round_retries = 0_u32;
    let mut output_cap = BASE_OUTPUT_TOKENS;
    let mut envelope_extended = false;
    let mut open_todos: Vec<String> = Vec::new();
    let mut todo_nudges = 0_u32;
    let mut todo_nudges_in_a_row = 0_u32;

    if session.hook_agents.lock().await.insert(node.id.clone()) {
        execute_hooks(
            &session,
            &node,
            &mut timeline,
            HookEvent::AgentSpawn,
            serde_json::json!({"agent_id":node.id,"objective":node.objective}),
            cancel.clone(),
        )
        .await?;
    }
    execute_hooks(
        &session,
        &node,
        &mut timeline,
        HookEvent::UserPromptSubmit,
        serde_json::json!({"agent_id":node.id}),
        cancel.clone(),
    )
    .await?;

    loop {
        // The user may change the permission mode while the task runs: adopt
        // it here, before the next model round and its tool calls.
        if let Some(shared) = session.tree.lock().await.get(&node.id) {
            if shared.plan_mode == planning {
                if planning {
                    node.saved_permission_mode = shared.saved_permission_mode;
                } else {
                    node.permissions = shared.permissions.clone();
                }
            }
        }
        let requested_plan = session
            .tree
            .lock()
            .await
            .get(&node.id)
            .is_some_and(|shared| shared.plan_mode);
        if requested_plan != planning {
            planning = requested_plan;
            if planning {
                if node.permissions.mode != PermissionMode::Plan
                    && node.saved_permission_mode.is_none()
                {
                    node.saved_permission_mode = Some(node.permissions.mode);
                }
                node.plan_mode = true;
                node.permissions.mode = PermissionMode::Plan;
            } else {
                node.plan_mode = false;
                node.permissions.mode = node
                    .saved_permission_mode
                    .take()
                    .unwrap_or(PermissionMode::Supervised);
            }
            session.update_runtime_limits(&node).await;
        }
        if cancel.is_cancelled() {
            return Err(ZaalisError::cancelled());
        }
        usage.wall_time_ms = started.elapsed().as_millis() as u64;
        if let Some(limit) = usage.exceeded(&node.budget) {
            if !request_budget(&session, &mut node, &mut usage, limit, &cancel).await? {
                partial_reason = Some(format!("budget {} non prolongé", limit.as_str()));
                break;
            }
        }
        if usage.rounds >= MAX_RUNTIME_ROUNDS {
            return Err(ZaalisError::new(
                zaalis_core::ErrorCode::BudgetExceeded,
                format!("limite de sécurité de {MAX_RUNTIME_ROUNDS} rounds atteinte"),
            ));
        }

        // A desktop-control turn keeps the whole catalogue: a task that drives
        // the screen often needs a command, a file, the web or GitHub along
        // the way, and a shell or MCP call beats a dozen clicks.
        let available_tools = session.tools.definitions();
        let desktop_control = available_tools.iter().any(|tool| tool.name == "computer");
        let mut runtime_system =
            system_prompt(&session, &node, planning);
        if desktop_control {
            runtime_system.push_str(&desktop_mode_prompt(&available_tools));
        }
        let mut tools: Vec<ToolSpec> = available_tools.into_iter().map(|tool| ToolSpec {
            name: tool.name, description: tool.description, schema: tool.input_schema,
        }).collect();
        let capabilities = session.providers.metadata(node.model.provider)
            .map(|(_, caps)| caps.for_binding(&node.model)).unwrap_or_default();
        let context = capabilities.max_context as usize;
        let output_reserve = (context / 5).clamp(256, output_cap);
        let overhead_of = |system: &str, tools: &[ToolSpec]| -> Result<usize> {
            Ok(system.len().div_ceil(3) + serde_json::to_string(tools)?.len().div_ceil(3) + 256)
        };
        let mut overhead = overhead_of(&runtime_system, &tools)?;
        let mut input_budget = context.saturating_sub(output_reserve + overhead);
        // A small window (a local model at 8K) cannot carry the whole IDE
        // catalogue and still leave room for the conversation. Keep the
        // essential tools rather than refusing the turn.
        if input_budget < context / 4 {
            let before = tools.len();
            tools.retain(|tool| {
                ESSENTIAL_TOOLS.contains(&tool.name.as_str())
                    || (desktop_control && matches!(tool.name.as_str(), "computer" | "mcp"))
            });
            if tools.len() < before {
                runtime_system.push_str(REDUCED_TOOLS_NOTE);
                overhead = overhead_of(&runtime_system, &tools)?;
                input_budget = context.saturating_sub(output_reserve + overhead);
            }
        }
        if input_budget < 256 {
            return Err(ZaalisError::invalid(format!(
                "Le contexte du modèle ({context} tokens) est trop petit pour les instructions et outils actifs (environ {overhead} tokens). Augmenter la taille de contexte (16384 ou plus pour un modèle local) ou réduire les outils."
            )));
        }
        if crate::context::compact(&mut history, input_budget)? {
            crate::context::note_changed_files(&mut history, &files_changed);
            usage.context_compactions = usage.context_compactions.saturating_add(1);
            session.update_usage(&node.id, usage).await;
        }
        session.checkpoint_history(&node.id, &history).await;
        let estimated_input=(crate::context::estimate(&history)+overhead) as u64;
        let output=remaining_tokens(&node,&usage).unwrap_or(output_reserve as u32).min(output_reserve as u32);
        let (mut reservation,allowed_output)=match crate::envelope::Reservation::acquire(Arc::clone(&session),estimated_input,output).await {
            Ok(acquired) => { envelope_extended = false; acquired }
            // The shared token envelope is a budget like any other: ask (or,
            // in autonomous mode, extend silently) instead of killing the task.
            Err(error) if error.code == zaalis_core::ErrorCode::BudgetExceeded && !envelope_extended => {
                envelope_extended = true;
                if !request_budget(&session, &mut node, &mut usage, zaalis_core::BudgetLimit::Tokens, &cancel).await? {
                    partial_reason = Some("budget tokens non prolongé".to_owned());
                    break;
                }
                continue;
            }
            Err(error) => return Err(error),
        };
        // Tools travel as a text protocol rather than natively (GGUF, Ollama
        // models without tool support): the answer may need a correction.
        let has_tools = !tools.is_empty();
        let fallback_protocol = !capabilities.native_tools && has_tools;
        let request = TurnRequest {
            binding: node.model.clone(),
            system: runtime_system,
            messages: history.clone(),
            tools,
            reasoning: node.model.reasoning,
            max_output_tokens: Some(allowed_output),
            temperature: None,
        };
        usage.rounds = usage.rounds.saturating_add(1);
        session.update_usage(&node.id, usage).await;
        let mut telemetry = crate::telemetry::ProviderCall::new(session.config.usage_store.clone(), session.config.session_id.to_string(), node.model.provider.to_string(), node.model.model.clone().unwrap_or_default());
        let mut stream = match session.providers.stream_turn(request, cancel.clone()).await {
            Ok(stream) => stream,
            Err(error) if error.is_retryable() && round_retries < MAX_ROUND_RETRIES => {
                reservation.settle(None).await;
                telemetry.complete();
                round_retries += 1;
                wait_before_retry(&session, &node, &error, round_retries, &cancel).await?;
                continue;
            }
            // The model refuses the larger output: go back to the usual one.
            Err(_) if output_cap > BASE_OUTPUT_TOKENS => {
                reservation.settle(None).await;
                telemetry.complete();
                output_cap = BASE_OUTPUT_TOKENS;
                continue;
            }
            Err(error) => return Err(ZaalisError::from(error)),
        };

        let mut text = String::new();
        let mut preview = crate::progress::ProgressPreview::default();
        let mut reasoning = String::new();
        let mut calls = Vec::new();
        let mut state: Option<ProviderState> = None;
        let mut round_usage = Usage::default();
        let mut usage_reported = false;
        let mut stop_reason = StopReason::EndTurn;
        let mut invalid_call: Option<String> = None;
        let mut retry_after: Option<zaalis_providers::ProviderError> = None;
        while let Some(event) = stream.next().await {
            match event {
                TurnEvent::TextDelta { text: delta } => {
                    let segment_id =
                        ensure_segment(&session, &node, &mut timeline, SegmentKind::Text);
                    text.push_str(&delta);
                    let shown = preview.push(&delta);
                    if !shown.is_empty() {
                        session.events.emit(Event::TextDelta { segment_id, text: shown });
                    }
                }
                TurnEvent::ReasoningDelta { text: delta } => {
                    let segment_id =
                        ensure_segment(&session, &node, &mut timeline, SegmentKind::Reasoning);
                    reasoning.push_str(&delta);
                    session.events.emit(Event::ReasoningDelta {
                        segment_id,
                        text: delta,
                    });
                }
                TurnEvent::ToolCallCompleted { call } => calls.push(call),
                TurnEvent::InvalidToolCall { reason } => invalid_call = Some(reason),
                TurnEvent::Usage {
                    usage: provider_usage,
                } => { round_usage = provider_usage; usage_reported=true; telemetry.observe(provider_usage); },
                TurnEvent::AssistantState {
                    state: provider_state,
                } => state = Some(provider_state),
                TurnEvent::Completed { reason } => stop_reason = reason,
                TurnEvent::Failed { error } => {
                    // A stream cut halfway (network, 5xx, overload) is retried:
                    // tools only run once a round completes, so replaying the
                    // round cannot run anything twice.
                    if error.is_retryable() && round_retries < MAX_ROUND_RETRIES && !cancel.is_cancelled() {
                        retry_after = Some(error);
                        break;
                    }
                    session.events.emit(Event::ProviderError {
                        provider: node.model.provider,
                        agent_id: Some(node.id.clone()),
                        code: error.code().into(),
                        message: error.message.clone(),
                        retry_in_ms: error.retry_after_ms,
                    });
                    return Err(error.into());
                }
                TurnEvent::ToolCallStarted { .. } | TurnEvent::ToolCallDelta { .. } => {}
            }
        }
        reservation.settle(usage_reported.then_some(round_usage)).await;
        telemetry.complete();
        if let Some(error) = retry_after {
            close_stream_segments(&session, &mut timeline);
            round_retries += 1;
            wait_before_retry(&session, &node, &error, round_retries, &cancel).await?;
            continue;
        }
        round_retries = 0;
        let truncated = stop_reason == StopReason::MaxTokens;
        if truncated {
            output_cap = (output_cap * 2).min(LARGE_OUTPUT_TOKENS);
        }
        let pending_action = calls.is_empty() && !planning && has_tools
            && !action_nudged && stop_reason != StopReason::MaxTokens
            && announces_pending_action(&text);
        let tail = preview.finish(&text, calls.is_empty() && invalid_call.is_none() && !pending_action);
        if !tail.is_empty() {
            let segment_id = ensure_segment(&session, &node, &mut timeline, SegmentKind::Text);
            session.events.emit(Event::TextDelta { segment_id, text: tail });
        }
        close_stream_segments(&session, &mut timeline);
        round_usage.rounds = 0;
        round_usage.context_tokens = if usage_reported {
            round_usage.input_tokens + round_usage.output_tokens
        } else {
            0
        };
        usage.merge(&round_usage);
        usage.wall_time_ms = started.elapsed().as_millis() as u64;
        session.update_usage(&node.id, usage).await;

        // An unreadable call is sent back for correction a bounded number of
        // times; past that, the user is told plainly that nothing ran.
        let mut correction = None;
        if let Some(reason) = invalid_call.filter(|_| calls.is_empty()) {
            if tool_repairs < MAX_TOOL_REPAIRS {
                tool_repairs += 1;
                let mut prompt = tool_repair_prompt(&reason);
                if truncated {
                    prompt.push_str(TRUNCATED_CALL_NOTE);
                }
                correction = Some(prompt);
            } else {
                let notice = format!(
                    "{}Le modèle local a produit un appel d'outil invalide ({reason}). Aucune commande n'a été exécutée ; reformulez la demande ou réessayez.",
                    if text.trim().is_empty() { "" } else { "\n\n" }
                );
                let segment_id = ensure_segment(&session, &node, &mut timeline, SegmentKind::Text);
                text.push_str(&notice);
                session.events.emit(Event::TextDelta { segment_id, text: notice });
                close_stream_segments(&session, &mut timeline);
            }
        } else if pending_action {
            action_nudged = true;
            correction = Some(if fallback_protocol { ACTION_NUDGE } else { NATIVE_ACTION_NUDGE }.to_owned());
        }
        if !calls.is_empty() {
            tool_repairs = 0;
            // The model acted again: a later announcement may be nudged too,
            // and stopping with open todos starts a fresh streak.
            action_nudged = false;
            todo_nudges_in_a_row = 0;
        }

        history.push(Message::Assistant {
            text: text.clone(),
            reasoning: (!reasoning.is_empty()).then_some(reasoning),
            tool_calls: calls.clone(),
            provider_state: state,
        });
        session.checkpoint_history(&node.id, &history).await;

        if let Some(correction) = correction {
            history.push(Message::user(correction));
            continue;
        }

        if !calls.is_empty() {
            // Images returned during this round, by the tool that returned them.
            let mut round_images: Vec<(String, Vec<zaalis_providers::ImagePart>)> = Vec::new();
            let no_hooks = session
                .config
                .extensions
                .as_ref()
                .is_none_or(|ext| ext.hooks.is_empty());
            let all_parallel_safe = calls.len() > 1
                && no_hooks
                && calls
                    .iter()
                    .all(|call| is_parallel_safe_tool(&effective_tool_name(call)));
            let within_budget = node
                .budget
                .max_tool_calls
                .is_none_or(|limit| usage.tool_calls.saturating_add(calls.len() as u32) <= limit);

            if all_parallel_safe && within_budget && partial_reason.is_none() {
                let mut prepared = Vec::with_capacity(calls.len());
                for call in calls {
                    usage.tool_calls = usage.tool_calls.saturating_add(1);
                    let effective_name = effective_tool_name(&call);
                    tools_used.push(effective_name.clone());
                    let segment = begin_tool_segment(&session, &node, &mut timeline, &call);
                    prepared.push((call, effective_name, segment));
                }
                let node_ref = &node;
                let executions = futures_util::future::try_join_all(prepared.iter().map(
                    |(call, _, _)| {
                        invoke_tool_dispatch(&session, node_ref, call.clone(), cancel.clone())
                    },
                ))
                .await?;
                for ((call, effective_name, segment), execution) in
                    prepared.into_iter().zip(executions)
                {
                    let mut outcome = execution.outcome;
                    let mut images = execution.images;
                    finish_tool_segment(
                        &session,
                        segment,
                        ToolCallId::from_raw(call.id.clone()),
                        &outcome,
                    );
                    if !images.is_empty() && !capabilities.vision {
                        set_result_field(
                            &mut outcome,
                            "images_not_sent",
                            serde_json::Value::String(format!(
                                "{} image(s) non transmise(s) : le modèle choisi ne lit pas les images. Utilise les données textuelles de ce résultat, ou signale à l’utilisateur qu’un modèle avec vision est nécessaire.",
                                images.len()
                            )),
                        );
                        images.clear();
                    }
                    collect_web_usage(&effective_name, &outcome, &mut usage);
                    // Only a write, edit or patch changes files; a read result
                    // also lists paths and must not be reported as a change.
                    if matches!(tool_category(&effective_name), ToolCategory::Mutate) {
                        collect_changed_files(&outcome, &mut files_changed);
                    }
                    if effective_name == "todo" {
                        if let Some(open) = open_todo_items(&outcome) {
                            open_todos = open;
                        }
                    }
                    let is_error = !outcome.is_ok();
                    let streak = failure_streak.observe(&effective_name, &outcome);
                    if streak >= 2 {
                        if let ToolOutcome::Error { message, .. } = &mut outcome {
                            message.push_str("\n\n");
                            message.push_str(REPEATED_FAILURE_HINT);
                        }
                    }
                    if streak >= MAX_REPEATED_TOOL_FAILURES && partial_reason.is_none() {
                        let reason = format!(
                            "l'outil {effective_name} a échoué {streak} fois de suite avec la même erreur"
                        );
                        let notice = format!(
                            "\n\nArrêt automatique : {reason} ({}). Le tour est interrompu pour éviter une boucle ; reformulez la demande ou choisissez un autre modèle.",
                            outcome_error_text(&outcome)
                        );
                        let segment_id = ensure_segment(&session, &node, &mut timeline, SegmentKind::Text);
                        session.events.emit(Event::TextDelta { segment_id, text: notice.clone() });
                        close_stream_segments(&session, &mut timeline);
                        stop_notice = Some(notice);
                        partial_reason = Some(reason);
                    }
                    if !is_error {
                        match tool_category(&effective_name) {
                            ToolCategory::Mutate => {
                                file_mutations = file_mutations.saturating_add(1);
                                verified_since_mutation = false;
                            }
                            ToolCategory::Verify => verified_since_mutation = true,
                            ToolCategory::Other => {}
                        }
                    }
                    history.push(Message::Tool {
                        call_id: call.id,
                        name: call.name,
                        content: serde_json::to_string(&outcome)?,
                        is_error,
                    });
                    if !images.is_empty() {
                        round_images.push((effective_name, images));
                    }
                }
                session.checkpoint_history(&node.id, &history).await;
                session.update_usage(&node.id, usage).await;
            } else {
                for call in calls {
                    // A provider can return many calls in one round. Checking only
                    // at the next inference lets that batch overrun the tool limit.
                    if partial_reason.is_none()
                        && node
                            .budget
                            .max_tool_calls
                            .is_some_and(|limit| usage.tool_calls >= limit)
                        && !request_budget(
                            &session,
                            &mut node,
                            &mut usage,
                            zaalis_core::BudgetLimit::ToolCalls,
                            &cancel,
                        )
                        .await?
                    {
                        partial_reason = Some("budget tool_calls non prolongé".into());
                    }
                    if let Some(reason) = &partial_reason {
                        let outcome = ToolOutcome::Denied {
                            summary: "Outil non exécuté".into(),
                            reason: reason.clone(),
                        };
                        history.push(Message::Tool {
                            call_id: call.id,
                            name: call.name,
                            content: serde_json::to_string(&outcome)?,
                            is_error: true,
                        });
                        session.checkpoint_history(&node.id, &history).await;
                        continue;
                    }
                    usage.tool_calls = usage.tool_calls.saturating_add(1);
                    let effective_name = effective_tool_name(&call);
                    tools_used.push(effective_name.clone());
                    let execution =
                        execute_tool(&session, &node, &mut timeline, call.clone(), cancel.clone())
                            .await?;
                    let mut outcome = execution.outcome;
                    let mut images = execution.images;
                    if !images.is_empty() && !capabilities.vision {
                        // Say so instead of dropping the picture silently: the
                        // model then relies on the textual part of the result.
                        set_result_field(
                            &mut outcome,
                            "images_not_sent",
                            serde_json::Value::String(format!(
                                "{} image(s) non transmise(s) : le modèle choisi ne lit pas les images. Utilise les données textuelles de ce résultat, ou signale à l’utilisateur qu’un modèle avec vision est nécessaire.",
                                images.len()
                            )),
                        );
                        images.clear();
                    }
                    collect_web_usage(&effective_name, &outcome, &mut usage);
                    // Only a write, edit or patch changes files; a read result
                    // also lists paths and must not be reported as a change.
                    if matches!(tool_category(&effective_name), ToolCategory::Mutate) {
                        collect_changed_files(&outcome, &mut files_changed);
                    }
                    // The same follow-up as for calls run in parallel: the
                    // todo list that keeps a long task going, and the stop
                    // after the same failure in a row.
                    if effective_name == "todo" {
                        if let Some(open) = open_todo_items(&outcome) {
                            open_todos = open;
                        }
                    }
                    let is_error = !outcome.is_ok();
                    let streak = failure_streak.observe(&effective_name, &outcome);
                    if streak >= 2 {
                        if let ToolOutcome::Error { message, .. } = &mut outcome {
                            message.push_str("\n\n");
                            message.push_str(REPEATED_FAILURE_HINT);
                        }
                    }
                    if streak >= MAX_REPEATED_TOOL_FAILURES && partial_reason.is_none() {
                        let reason = format!(
                            "l'outil {effective_name} a échoué {streak} fois de suite avec la même erreur"
                        );
                        let notice = format!(
                            "\n\nArrêt automatique : {reason} ({}). Le tour est interrompu pour éviter une boucle ; reformulez la demande ou choisissez un autre modèle.",
                            outcome_error_text(&outcome)
                        );
                        let segment_id = ensure_segment(&session, &node, &mut timeline, SegmentKind::Text);
                        session.events.emit(Event::TextDelta { segment_id, text: notice.clone() });
                        close_stream_segments(&session, &mut timeline);
                        stop_notice = Some(notice);
                        partial_reason = Some(reason);
                    }
                    if !is_error {
                        match tool_category(&effective_name) {
                            ToolCategory::Mutate => {
                                file_mutations = file_mutations.saturating_add(1);
                                verified_since_mutation = false;
                            }
                            ToolCategory::Verify => verified_since_mutation = true,
                            ToolCategory::Other => {}
                        }
                    }
                    let call_name = effective_name;
                    history.push(Message::Tool {
                        call_id: call.id,
                        name: call.name,
                        content: serde_json::to_string(&outcome)?,
                        is_error,
                    });
                    session.checkpoint_history(&node.id, &history).await;
                    if !images.is_empty() {
                        // A newer desktop capture makes the previous one stale.
                        if call_name == "computer" {
                            round_images.retain(|(tool, _)| tool != "computer");
                        }
                        round_images.push((call_name, images));
                    }
                    session.update_usage(&node.id, usage).await;
                }
            }
            if let Some(message) = tool_images_message(round_images) {
                // Images are vision attachments, never text in a tool result.
                // They are appended only once every tool result of this round
                // is in history: OpenAI-compatible and Anthropic APIs reject a
                // user message between an assistant's tool calls and their
                // results. Only the latest round's images are kept, which
                // bounds a long turn to a few images per provider request
                // instead of its whole visual history.
                history.retain(|message| !is_tool_images_message(message));
                history.push(message);
            }
            if partial_reason.is_some() { break; }
            continue;
        }

        if planning {
            plan_revision = plan_revision.saturating_add(1);
            session.events.emit(Event::PlanUpdated {
                revision: plan_revision,
                content: text.clone(),
            });
            match request_plan(&session, &node, plan_revision, text, &cancel).await? {
                PlanAnswer::Approve => {
                    planning = false;
                    node.plan_mode = false;
                    node.permissions.mode = node
                        .saved_permission_mode
                        .take()
                        .unwrap_or(PermissionMode::Supervised);
                    session.update_runtime_limits(&node).await;
                    history.push(Message::user(
                        "Plan approuvé. Passe maintenant à l'implémentation et vérifie le résultat.",
                    ));
                    continue;
                }
                PlanAnswer::Reject { feedback } => {
                    history.push(Message::user(format!(
                        "Plan refusé. Révise-le avant toute implémentation. Retour : {}",
                        feedback.unwrap_or_else(|| "aucun détail supplémentaire".into())
                    )));
                    continue;
                }
            }
        }

        if stop_reason == StopReason::MaxTokens {
            history.push(Message::user("Continue exactement où tu t'es arrêté."));
            continue;
        }
        // Todo gate: a model that stops while its own work list still has
        // open items is relaunched, like a Codex session that keeps going
        // until the job is done. Bounded in a row (no tool call in between)
        // and in total, so a stale list cannot keep the turn alive.
        if !open_todos.is_empty()
            && todo_nudges_in_a_row < MAX_TODO_NUDGES_IN_A_ROW
            && todo_nudges < MAX_TODO_NUDGES
        {
            todo_nudges += 1;
            todo_nudges_in_a_row += 1;
            history.push(Message::user(todo_continue_prompt(&open_todos)));
            continue;
        }
        // Completion gate: a significant, unverified change should be checked
        // before the agent concludes. Scaled to the task — a single file change
        // is trivial and never trips it; two or more do (a multi-file build
        // like the SpaceX site), and only once (`completion_nudged`), so simple
        // tasks stay light and no loop can form. Scoped to deliverable owners
        // (root and team-lead agents, which are all roots); a spawned child
        // reports back to its parent, whose own verification and merge cover it,
        // so gating children too would only multiply rounds down the tree.
        let significant_change = file_mutations >= 2;
        if node.parent_id.is_none()
            && significant_change
            && !verified_since_mutation
            && !completion_nudged
        {
            completion_nudged = true;
            history.push(Message::user(
                "Avant de conclure : relis les fichiers que tu as créés ou modifiés et vérifie que le résultat correspond réellement à la demande. Corrige si nécessaire, puis fais un court bilan au passé de ce qui a été réellement fait.",
            ));
            continue;
        }
        break;
    }

    usage.wall_time_ms = started.elapsed().as_millis() as u64;
    let mut summary = last_assistant_text(&history);
    if let Some(notice) = &stop_notice {
        summary.push_str(notice);
    }
    execute_hooks(
        &session,
        &node,
        &mut timeline,
        HookEvent::AgentComplete,
        serde_json::json!({"agent_id":node.id,"summary":summary.clone()}),
        cancel.clone(),
    )
    .await?;
    Ok(AgentRun {
        report: AgentReport {
            summary,
            files_changed,
            tools_used,
            usage,
            partial_reason,
        },
        history,
    })
}

async fn execute_tool(
    session: &Arc<SessionInner>,
    node: &AgentNode,
    timeline: &mut Timeline,
    call: ProviderToolInvocation,
    cancel: CancellationToken,
) -> Result<ToolExecution> {
    let hook_tool = if call.name == "tool_call" {
        call.arguments.get("name").and_then(serde_json::Value::as_str).unwrap_or(&call.name)
    } else { &call.name };
    let hook_input = if call.name == "tool_call" { call.arguments.get("arguments").unwrap_or(&call.arguments) } else { &call.arguments };
    execute_hooks(
        session,
        node,
        timeline,
        HookEvent::PreToolUse,
        serde_json::json!({"tool":hook_tool,"input":hook_input}),
        cancel.clone(),
    )
    .await?;
    let outcome = execute_tool_raw(session, node, timeline, call.clone(), cancel.clone()).await?;
    execute_hooks(
        session,
        node,
        timeline,
        HookEvent::PostToolUse,
        serde_json::json!({"tool":hook_tool,"input":hook_input,"outcome":outcome.outcome.clone()}),
        cancel,
    )
    .await?;
    Ok(outcome)
}

fn begin_tool_segment(
    session: &Arc<SessionInner>,
    node: &AgentNode,
    timeline: &mut Timeline,
    call: &ProviderToolInvocation,
) -> Segment {
    let call_id = ToolCallId::from_raw(call.id.clone());
    let segment = Segment::new(
        node.id.clone(),
        SegmentKind::ToolCall {
            call_id: call_id.clone(),
            tool: call.name.clone(),
        },
        timeline.next_index,
        now_ms(),
    );
    timeline.next_index = timeline.next_index.saturating_add(1);
    session.events.emit(Event::SegmentStarted {
        segment: segment.clone(),
    });
    session.events.emit(Event::ToolStarted {
        segment_id: segment.id.clone(),
        call_id: call_id.clone(),
        tool: call.name.clone(),
        input: call.arguments.clone(),
        title: call.name.to_string(),
    });
    if session.swarm.is_some() {
        let activity = format_tool_activity(&call.name, &call.arguments);
        if let Some(shared) = session.tree.try_lock().ok().and_then(|mut t| {
            t.get_mut(&node.id).map(|n| {
                n.last_activity_ms = now_ms();
                n.current_activity = Some(activity.clone());
            })
        }) {
            let _ = shared;
        }
        session.events.emit(Event::AgentActivityUpdated {
            agent_id: node.id.clone(),
            activity,
        });
    }
    segment
}

fn format_tool_activity(tool: &str, args: &serde_json::Value) -> String {
    if let Some(path) = args.get("path").and_then(serde_json::Value::as_str) {
        return format!("{tool} {path}");
    }
    if let Some(cmd) = args.get("command").and_then(serde_json::Value::as_str) {
        let short: String = cmd.chars().take(48).collect();
        return format!("{tool} `{short}`");
    }
    tool.to_owned()
}

fn finish_tool_segment(
    session: &Arc<SessionInner>,
    mut segment: Segment,
    call_id: ToolCallId,
    outcome: &ToolOutcome,
) {
    session.events.emit(Event::ToolCompleted {
        call_id,
        outcome: outcome.clone(),
    });
    segment.complete(now_ms());
    let duration_ms = segment.duration_ms();
    session.events.emit(Event::SegmentCompleted {
        segment_id: segment.id,
        duration_ms,
    });
}

async fn invoke_tool_dispatch(
    session: &Arc<SessionInner>,
    node: &AgentNode,
    call: ProviderToolInvocation,
    cancel: CancellationToken,
) -> Result<ToolExecution> {
    if let Some(allowed_servers) = &node.role.allowed_mcp_servers {
        let via_tool_call = call.name == "tool_call"
            && matches!(call.arguments.get("name").and_then(serde_json::Value::as_str), Some("mcp" | "mcp_resources"));
        let target_server = if matches!(call.name.as_str(), "mcp" | "mcp_resources") {
            call.arguments.get("server").and_then(serde_json::Value::as_str)
        } else if via_tool_call {
            call.arguments
                .get("arguments")
                .and_then(|v| v.get("server"))
                .and_then(serde_json::Value::as_str)
        } else {
            None
        };
        let is_mcp_call = matches!(call.name.as_str(), "mcp" | "mcp_resources") || via_tool_call;
        if is_mcp_call
            && !target_server.is_some_and(|srv| allowed_servers.iter().any(|a| a == srv))
        {
            let srv = target_server.unwrap_or("<aucun>");
            return Ok(ToolExecution {
                outcome: ToolOutcome::Denied {
                    summary: format!("Serveur MCP `{srv}` non autorisé pour ce rôle"),
                    reason: format!(
                        "Le rôle `{}` est restreint aux serveurs MCP : {:?}",
                        node.role.name, allowed_servers
                    ),
                },
                images: Vec::new(),
            });
        }
    }
    let call_id = ToolCallId::from_raw(call.id.clone());
    let context = ToolContext {
        agent_id: node.id.clone(),
        permissions: live_permissions(session, node).await,
        workspace: workspace_for_node(session, node)?,
    };
    let dispatch = session
        .tools
        .invoke(
            ToolInvocation {
                call_id,
                name: call.name,
                input: call.arguments,
            },
            context,
            cancel.clone(),
        )
        .await;
    let dispatch = match dispatch {
        ToolDispatch::Complete { .. } => dispatch,
        ToolDispatch::PermissionRequired(prompt) => {
            let receiver = session
                .interactions
                .wait_permission(prompt.request_id.clone())?;
            session
                .set_state(&node.id, AgentState::WaitingPermission)
                .await;
            session.events.emit(Event::PermissionRequested {
                request_id: prompt.request_id.clone(),
                agent_id: node.id.clone(),
                tool: prompt.tool,
                summary: prompt.summary,
                target: prompt.target,
                reason: "confirmation requise par la politique".into(),
                risks: prompt.risks,
                session_grant: prompt.session_grant,
            });
            let answer = tokio::select! {
                answer = receiver => answer.map_err(|_| ZaalisError::cancelled())?,
                () = cancel.cancelled() => {
                    let dispatch = session.tools.cancel_pending(&prompt.request_id)?;
                    return Ok(ToolExecution { outcome: outcome_from_dispatch(dispatch)?, images: Vec::new() });
                }
            };
            let allowed = matches!(answer, PermissionAnswer::Allow { .. });
            session.events.emit(Event::PermissionResolved {
                request_id: prompt.request_id.clone(),
                allowed,
                reason: if allowed {
                    "autorisé par l'utilisateur"
                } else {
                    "refusé par l'utilisateur"
                }
                .into(),
            });
            session.set_state(&node.id, AgentState::Running).await;
            session.tools.resolve(&prompt.request_id, answer).await?
        }
    };
    let mut outcome = outcome_from_dispatch(dispatch)?;
    let images = detach_tool_images(&mut outcome);
    Ok(ToolExecution { outcome, images })
}

async fn execute_tool_raw(
    session: &Arc<SessionInner>,
    node: &AgentNode,
    timeline: &mut Timeline,
    call: ProviderToolInvocation,
    cancel: CancellationToken,
) -> Result<ToolExecution> {
    let call_id = ToolCallId::from_raw(call.id.clone());
    let segment = begin_tool_segment(session, node, timeline, &call);
    let execution = invoke_tool_dispatch(session, node, call, cancel).await?;
    finish_tool_segment(session, segment, call_id, &execution.outcome);
    Ok(execution)
}

/// Takes the images out of a tool result so they reach the model as vision
/// attachments rather than as base64 text. Two shapes are understood:
///   - `images: [{mime, data}]`, the IDE's own tools (desktop capture, read);
///   - MCP content items `{type:"image", data, mimeType}`, which any MCP
///     server may return; each is replaced by a short text placeholder.
fn detach_tool_images(outcome: &mut ToolOutcome) -> Vec<zaalis_providers::ImagePart> {
    let ToolOutcome::Ok { result, .. } = outcome else {
        return Vec::new();
    };
    let Some(object) = result.as_object_mut() else {
        return Vec::new();
    };
    let mut detached = Vec::new();
    if let Some(images) = object
        .remove("images")
        .and_then(|value| value.as_array().cloned())
    {
        detached.extend(images.iter().filter_map(|image| {
            image_part(image.get("mime")?.as_str()?, image.get("data")?.as_str()?)
        }));
        detached.truncate(MAX_IMAGES_PER_CALL);
    }
    if let Some(content) = object
        .get_mut("content")
        .and_then(serde_json::Value::as_array_mut)
    {
        for item in content.iter_mut() {
            if item.get("type").and_then(serde_json::Value::as_str) != Some("image") {
                continue;
            }
            let part = item
                .get("mimeType")
                .or_else(|| item.get("mime"))
                .and_then(serde_json::Value::as_str)
                .zip(item.get("data").and_then(serde_json::Value::as_str))
                .and_then(|(mime, data)| image_part(mime, data));
            let placeholder = match part {
                Some(part) if detached.len() < MAX_IMAGES_PER_CALL => {
                    detached.push(part);
                    format!("[image {} jointe au message suivant]", detached.len())
                }
                Some(_) => "[image non transmise : trop d’images pour un seul appel]".to_owned(),
                None => "[image illisible ignorée]".to_owned(),
            };
            *item = serde_json::json!({ "type": "text", "text": placeholder });
        }
    }
    if !detached.is_empty() {
        object.insert("capture_attached".into(), serde_json::Value::Bool(true));
        object.insert(
            "images_attached".into(),
            serde_json::Value::from(detached.len()),
        );
    }
    detached
}

/// A malformed or unexpectedly enormous reply must never be replayed into a
/// provider request.
fn image_part(mime: &str, data: &str) -> Option<zaalis_providers::ImagePart> {
    if !mime.starts_with("image/") || mime.len() > 64 || data.is_empty() || data.len() > 12_000_000
    {
        return None;
    }
    Some(zaalis_providers::ImagePart {
        mime: mime.into(),
        data: data.into(),
    })
}

/// The first line of a failed outcome's message, for a user-facing notice.
fn outcome_error_text(outcome: &ToolOutcome) -> String {
    let text = match outcome {
        ToolOutcome::Error { message, .. } => message.as_str(),
        ToolOutcome::Denied { reason, .. } => reason.as_str(),
        other => other.summary(),
    };
    let first = text.lines().next().unwrap_or_default();
    if first.chars().count() > 240 {
        first.chars().take(240).collect::<String>() + "…"
    } else {
        first.to_owned()
    }
}

fn set_result_field(outcome: &mut ToolOutcome, key: &str, value: serde_json::Value) {
    if let ToolOutcome::Ok { result, .. } = outcome {
        if let Some(object) = result.as_object_mut() {
            object.insert(key.into(), value);
        }
    }
}

/// The vision message for this round's images, labelled with where they come
/// from. A desktop capture alone keeps the wording the desktop mode expects.
fn tool_images_message(
    round_images: Vec<(String, Vec<zaalis_providers::ImagePart>)>,
) -> Option<Message> {
    let mut sources = Vec::new();
    let mut images = Vec::new();
    for (tool, list) in round_images {
        let room = MAX_IMAGES_PER_ROUND.saturating_sub(images.len());
        if room == 0 {
            break;
        }
        let taken = list.len().min(room);
        sources.push((tool, taken));
        images.extend(list.into_iter().take(taken));
    }
    if images.is_empty() {
        return None;
    }
    let text = if sources.len() == 1 && sources[0].0 == "computer" && images.len() == 1 {
        COMPUTER_CAPTURE_PROMPT.to_owned()
    } else {
        let listed = sources
            .iter()
            .map(|(tool, count)| format!("{tool} ({count})"))
            .collect::<Vec<_>>()
            .join(", ");
        format!("{TOOL_IMAGES_PROMPT_PREFIX} de ce tour : {listed} — examine-les pour poursuivre la tâche.]")
    };
    Some(Message::User { text, images })
}

fn is_tool_images_message(message: &Message) -> bool {
    matches!(message, Message::User { text, images }
        if !images.is_empty()
            && (text == COMPUTER_CAPTURE_PROMPT || text.starts_with(TOOL_IMAGES_PROMPT_PREFIX)))
}

async fn execute_hooks(
    session: &Arc<SessionInner>,
    node: &AgentNode,
    timeline: &mut Timeline,
    event: HookEvent,
    context: serde_json::Value,
    cancel: CancellationToken,
) -> Result<()> {
    let Some(extensions) = &session.config.extensions else {
        return Ok(());
    };
    for hook in extensions.hooks.invocations(event, context.clone()) {
        let call = ProviderToolInvocation {
            id: format!("hook_{}_{}", now_ms(), timeline.next_index),
            name: "run".into(),
            arguments: serde_json::json!({"command":hook.command,"timeout_ms":hook.timeout_ms}),
        };
        let execution = execute_tool_raw(session, node, timeline, call, cancel.clone()).await?;
        if hook.blocking && !execution.outcome.is_ok() {
            return Err(ZaalisError::new(
                zaalis_core::ErrorCode::ToolFailure,
                format!(
                    "Hook {:?} bloquant en échec : {}",
                    event,
                    execution.outcome.summary()
                ),
            ));
        }
    }
    Ok(())
}

pub(crate) async fn run_lifecycle_hook(
    session: Arc<SessionInner>,
    node: AgentNode,
    event: HookEvent,
    context: serde_json::Value,
) -> Result<()> {
    let previous = node.state.clone();
    let mut timeline = Timeline::default();
    let result = execute_hooks(
        &session,
        &node,
        &mut timeline,
        event,
        context,
        CancellationToken::new(),
    )
    .await;
    if let Some(shared) = session.tree.lock().await.get_mut(&node.id) {
        shared.state = previous;
    }
    result
}

fn outcome_from_dispatch(dispatch: ToolDispatch) -> Result<ToolOutcome> {
    match dispatch {
        ToolDispatch::Complete { outcome, .. } => Ok(outcome),
        ToolDispatch::PermissionRequired(_) => Err(ZaalisError::internal(
            "outil encore suspendu après résolution",
        )),
    }
}

async fn request_plan(
    session: &Arc<SessionInner>,
    node: &AgentNode,
    revision: u32,
    content: String,
    cancel: &CancellationToken,
) -> Result<PlanAnswer> {
    let request_id = RequestId::new();
    let receiver = session.interactions.wait_plan(request_id.clone())?;
    session.events.emit(Event::PlanReady {
        request_id,
        revision,
        content,
    });
    session
        .set_state(&node.id, AgentState::WaitingPermission)
        .await;
    let answer = tokio::select! {
        answer = receiver => answer.map_err(|_| ZaalisError::cancelled())?,
        () = cancel.cancelled() => return Err(ZaalisError::cancelled()),
    };
    session.set_state(&node.id, AgentState::Running).await;
    Ok(answer)
}

/// Tell the user a provider hiccup is being retried, then wait it out.
async fn wait_before_retry(
    session: &Arc<SessionInner>,
    node: &AgentNode,
    error: &zaalis_providers::ProviderError,
    attempt: u32,
    cancel: &CancellationToken,
) -> Result<()> {
    let backoff = 2_000_u64.saturating_mul(1_u64 << attempt.min(5));
    let delay = error.retry_after_ms.unwrap_or(backoff).clamp(1_000, 90_000);
    session.events.emit(Event::ProviderError {
        provider: node.model.provider,
        agent_id: Some(node.id.clone()),
        code: error.code().into(),
        message: format!("{} — nouvelle tentative {attempt}/{MAX_ROUND_RETRIES}, la tâche continue", error.message),
        retry_in_ms: Some(delay),
    });
    tokio::select! {
        () = cancel.cancelled() => Err(ZaalisError::cancelled()),
        () = tokio::time::sleep(std::time::Duration::from_millis(delay)) => Ok(()),
    }
}

async fn request_budget(
    session: &Arc<SessionInner>,
    node: &mut AgentNode,
    usage: &mut Usage,
    limit: zaalis_core::BudgetLimit,
    cancel: &CancellationToken,
) -> Result<bool> {
    // Autonomous modes never pause a task for a budget: a long job (hours,
    // like a Codex session) keeps going until it is done or stopped.
    if matches!(node.permissions.mode, PermissionMode::Auto | PermissionMode::Bypass) {
        match limit {
            zaalis_core::BudgetLimit::Tokens => node.budget.max_tokens = None,
            zaalis_core::BudgetLimit::ToolCalls => node.budget.max_tool_calls = None,
            zaalis_core::BudgetLimit::Rounds => node.budget.max_rounds = None,
            zaalis_core::BudgetLimit::WallTime => node.budget.max_wall_time_ms = None,
        }
        session.update_runtime_limits(node).await;
        return Ok(true);
    }
    let request_id = RequestId::new();
    let receiver = session.interactions.wait_budget(request_id.clone())?;
    session.events.emit(Event::BudgetExhausted {
        request_id,
        agent_id: Some(node.id.clone()),
        limit: limit.as_str().into(),
        usage: *usage,
    });
    session.set_state(&node.id, AgentState::WaitingBudget).await;
    let answer = tokio::select! {
        answer = receiver => answer.map_err(|_| ZaalisError::cancelled())?,
        () = cancel.cancelled() => return Err(ZaalisError::cancelled()),
    };
    if answer.stop {
        return Ok(false);
    }
    // "Continue" lifts the limit that was reached, so the task runs on to the
    // end instead of asking again a few rounds later. Only an explicit token
    // amount for a token limit grants a bounded extension.
    match (limit, answer.additional_tokens) {
        (zaalis_core::BudgetLimit::Tokens, Some(additional)) => {
            node.budget.max_tokens = Some(
                node.budget
                    .max_tokens
                    .unwrap_or_else(|| usage.total_tokens())
                    .saturating_add(additional),
            );
        }
        (zaalis_core::BudgetLimit::Tokens, None) => node.budget.max_tokens = None,
        (zaalis_core::BudgetLimit::Rounds, _) => node.budget.max_rounds = None,
        (zaalis_core::BudgetLimit::ToolCalls, _) => node.budget.max_tool_calls = None,
        (zaalis_core::BudgetLimit::WallTime, _) => node.budget.max_wall_time_ms = None,
    }
    session.update_runtime_limits(node).await;
    session.set_state(&node.id, AgentState::Running).await;
    Ok(true)
}

fn ensure_segment(
    session: &Arc<SessionInner>,
    node: &AgentNode,
    timeline: &mut Timeline,
    kind: SegmentKind,
) -> SegmentId {
    let slot = match kind {
        SegmentKind::Text => &mut timeline.text,
        SegmentKind::Reasoning => &mut timeline.reasoning,
        _ => unreachable!("stream segment kind"),
    };
    if slot.is_none() {
        let segment = Segment::new(node.id.clone(), kind, timeline.next_index, now_ms());
        timeline.next_index = timeline.next_index.saturating_add(1);
        session.events.emit(Event::SegmentStarted {
            segment: segment.clone(),
        });
        *slot = Some(segment);
    }
    slot.as_ref().expect("segment initialized").id.clone()
}

fn close_stream_segments(session: &Arc<SessionInner>, timeline: &mut Timeline) {
    for slot in [&mut timeline.reasoning, &mut timeline.text] {
        if let Some(mut segment) = slot.take() {
            segment.complete(now_ms());
            let duration_ms = segment.duration_ms();
            session.events.emit(Event::SegmentCompleted {
                segment_id: segment.id,
                duration_ms,
            });
        }
    }
}

fn remaining_tokens(node: &AgentNode, usage: &Usage) -> Option<u32> {
    node.budget.max_tokens.map(|limit| {
        limit
            .saturating_sub(usage.total_tokens())
            .clamp(1, u64::from(u32::MAX)) as u32
    })
}

fn collect_changed_files(outcome: &ToolOutcome, files: &mut Vec<String>) {
    let ToolOutcome::Ok { result, .. } = outcome else {
        return;
    };
    let candidates = result
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item.get("path").and_then(serde_json::Value::as_str));
    for path in candidates {
        if !files.iter().any(|known| known == path) {
            files.push(path.into());
        }
    }
}

/// Record evidence-based web usage in the same `Usage` object consumed by the
/// GUI, the CLI and the agent report.  The counters are deliberately derived
/// from successful typed tool payloads instead of model prose: a citation the
/// model merely mentions is not treated as a source it actually consulted.
fn collect_web_usage(name: &str, outcome: &ToolOutcome, usage: &mut Usage) {
    let ToolOutcome::Ok { result, .. } = outcome else {
        return;
    };
    let count = |key: &str| {
        result
            .get(key)
            .and_then(serde_json::Value::as_array)
            .map_or(0, |items| items.len().min(u32::MAX as usize) as u32)
    };
    match name {
        "web_search" | "image_search" => {
            usage.web_queries = usage.web_queries.saturating_add(1);
            usage.web_results = usage.web_results.saturating_add(count("results"));
        }
        "deep_search" => {
            // `deep_search` performs one search and then reads each returned
            // source itself. Its payload contains `sources`, including failed
            // fetches, so only entries with a page count as pages read.
            usage.web_queries = usage.web_queries.saturating_add(1);
            let sources = result
                .get("sources")
                .and_then(serde_json::Value::as_array)
                .cloned()
                .unwrap_or_default();
            usage.web_results = usage
                .web_results
                .saturating_add(sources.len().min(u32::MAX as usize) as u32);
            let pages = sources
                .iter()
                .filter(|source| source.get("page").is_some())
                .count()
                .min(u32::MAX as usize) as u32;
            usage.web_pages_read = usage.web_pages_read.saturating_add(pages);
        }
        "web_fetch" | "fetch_asset" | "video_info" => {
            usage.web_pages_read = usage.web_pages_read.saturating_add(1);
        }
        _ => {}
    }
}

fn last_assistant_text(history: &[Message]) -> String {
    history
        .iter()
        .rev()
        .find_map(|message| match message {
            Message::Assistant { text, .. } if !text.is_empty() => Some(text.clone()),
            _ => None,
        })
        .unwrap_or_default()
}

/// The permissions in force for this very call: a mode changed by the user
/// while a long command or model round was in flight applies to the next call.
async fn live_permissions(session: &SessionInner, node: &AgentNode) -> zaalis_core::PermissionSet {
    match session.tree.lock().await.get(&node.id) {
        Some(shared) if shared.plan_mode == node.plan_mode => shared.permissions.clone(),
        _ => node.permissions.clone(),
    }
}

fn workspace_for_node(session: &SessionInner, node: &AgentNode) -> Result<zaalis_fs::Workspace> {
    let open = session.config.workspace.open_access();
    match &node.workspace {
        None | Some(zaalis_core::Workspace::Direct) => Ok(session.config.workspace.clone()),
        Some(zaalis_core::Workspace::Worktree { path, .. })
        | Some(zaalis_core::Workspace::Snapshot { path }) => {
            zaalis_fs::Workspace::open(path).map(|workspace| workspace.with_open_access(open))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn computer_capture_is_an_attachment_not_tool_result_text() {
        let screenshot = "a".repeat(2_700_000);
        let mut outcome = ToolOutcome::Ok {
            summary: "computer observe".into(),
            result: json!({
                "name": "computer",
                "text": "Capture d’écran actuelle fournie au modèle.",
                "images": [{ "mime": "image/png", "data": screenshot }]
            }),
            duration_ms: 1,
        };

        let images = detach_tool_images(&mut outcome);

        assert_eq!(images.len(), 1);
        assert_eq!(images[0].data.len(), 2_700_000);
        let encoded = serde_json::to_string(&outcome).expect("outcome serializes");
        assert!(!encoded.contains("aaaa"));
        assert_eq!(outcome_result(&outcome)["capture_attached"], true);
        assert_eq!(outcome_result(&outcome)["images_attached"], 1);
    }

    #[test]
    fn mcp_image_content_becomes_attachments_with_text_placeholders() {
        let item = |data: &str| json!({ "type": "image", "mimeType": "image/png", "data": data });
        let mut outcome = ToolOutcome::Ok {
            summary: "MCP blender.viewport_screenshot".into(),
            result: json!({
                "content": [
                    { "type": "text", "text": "Vue 3D" },
                    item("one"), item("two"), item("three"), item("four"), item("five"),
                    { "type": "image", "mimeType": "text/html", "data": "<script>" },
                ],
                "isError": false
            }),
            duration_ms: 1,
        };

        let images = detach_tool_images(&mut outcome);

        assert_eq!(
            images
                .iter()
                .map(|image| image.data.as_str())
                .collect::<Vec<_>>(),
            ["one", "two", "three", "four"]
        );
        let result = outcome_result(&outcome);
        let content = result["content"].as_array().unwrap();
        assert_eq!(content[0]["text"], "Vue 3D");
        assert_eq!(
            content[1],
            json!({ "type": "text", "text": "[image 1 jointe au message suivant]" })
        );
        assert_eq!(
            content[5]["text"],
            "[image non transmise : trop d’images pour un seul appel]"
        );
        assert_eq!(content[6]["text"], "[image illisible ignorée]");
        assert!(content.iter().all(|item| item["type"] == "text"));
        assert_eq!(result["images_attached"], 4);
    }

    #[test]
    fn a_round_of_images_is_one_labelled_vision_message() {
        let part = |data: &str| zaalis_providers::ImagePart {
            mime: "image/png".into(),
            data: data.into(),
        };
        assert!(tool_images_message(Vec::new()).is_none());
        let desktop = tool_images_message(vec![("computer".into(), vec![part("d")])]).unwrap();
        assert!(
            matches!(&desktop, Message::User { text, images } if text == COMPUTER_CAPTURE_PROMPT && images.len() == 1)
        );
        let mixed = tool_images_message(vec![
            ("computer".into(), vec![part("d")]),
            (
                "mcp".into(),
                (0..10).map(|i| part(&i.to_string())).collect(),
            ),
        ])
        .unwrap();
        let Message::User { text, images } = &mixed else {
            panic!("user message")
        };
        assert!(text.starts_with(TOOL_IMAGES_PROMPT_PREFIX));
        assert!(text.contains("computer (1), mcp (7)"));
        assert_eq!(images.len(), MAX_IMAGES_PER_ROUND);
        assert!(is_tool_images_message(&mixed) && is_tool_images_message(&desktop));
        assert!(!is_tool_images_message(&Message::user(
            "[Images renvoyées par les outils, sans image]"
        )));
    }

    #[test]
    fn web_usage_counts_only_successful_typed_evidence() {
        let mut usage = Usage::default();
        let ok = |result| ToolOutcome::Ok {
            summary: "ok".into(),
            result,
            duration_ms: 1,
        };
        collect_web_usage(
            "web_search",
            &ok(json!({"results":[{"url":"https://a.example"},{"url":"https://b.example"}]})),
            &mut usage,
        );
        collect_web_usage(
            "deep_search",
            &ok(json!({"sources":[{"page":{"url":"https://a.example"}},{"error":"timeout"}]})),
            &mut usage,
        );
        collect_web_usage(
            "web_fetch",
            &ok(json!({"url":"https://b.example","text":"read"})),
            &mut usage,
        );
        collect_web_usage(
            "web_search",
            &ToolOutcome::Error {
                summary: "failed".into(),
                code: "network".into(),
                message: "offline".into(),
                duration_ms: 1,
            },
            &mut usage,
        );

        assert_eq!(usage.web_queries, 2);
        assert_eq!(usage.web_results, 4);
        assert_eq!(usage.web_pages_read, 2);
    }

    fn outcome_result(outcome: &ToolOutcome) -> &serde_json::Value {
        match outcome {
            ToolOutcome::Ok { result, .. } => result,
            _ => panic!("expected successful tool outcome"),
        }
    }
}
