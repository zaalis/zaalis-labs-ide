use crate::interaction::PlanAnswer;
use crate::nudges::*;
use crate::prompt::system_prompt;
use crate::session::{SessionInner, SessionRunMode};
use crate::tool_images::{detach_tool_images, is_tool_images_message, tool_images_message};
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
/// The tools kept when the model's context window cannot hold the whole
/// catalogue: enough to explore, edit and verify a project.
/// Every other registered tool stays reachable through tool_search/tool_call.
const ESSENTIAL_TOOLS: [&str; 27] = [
    "read", "list", "tree", "glob", "grep", "code_search", "edit", "write", "apply_patch", "run",
    "todo", "workspace", "enter_plan_mode", "exit_plan_mode", "web_search", "web_fetch",
    "tool_search", "tool_describe", "tool_call", "request_user_input", "mcp",
    "spawn_agent", "spawn_agents", "agent_status", "agent_wait", "agent_cancel",
    "agent_message",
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
        // Seeing that a file exists says nothing about what it holds: list,
        // tree and glob are not verifications. `run` is judged on its result.
        "read" | "grep" | "code_search" | "lsp" | "git_diff" => ToolCategory::Verify,
        _ => ToolCategory::Other,
    }
}

/// A test, build or lint that ended well: the best verification there is.
fn is_passed_check(name: &str, command: Option<&str>, outcome: &ToolOutcome) -> bool {
    let ToolOutcome::Ok { result, .. } = outcome else {
        return false;
    };
    let passed = |value: &serde_json::Value| value.get("exit_code").and_then(serde_json::Value::as_i64) == Some(0);
    match name {
        "run" => command.is_some_and(is_check_command) && passed(result),
        // A long suite started in the background and followed to its end.
        "process" => {
            let ended = result.get("processes").and_then(serde_json::Value::as_array).cloned().unwrap_or_else(|| vec![result.clone()]);
            ended.iter().all(passed)
                && ended.iter().any(|process| process.get("command").and_then(serde_json::Value::as_str).is_some_and(is_check_command))
        }
        _ => false,
    }
}

fn is_check_command(command: &str) -> bool {
    const PLAIN: &[&str] = &["cd", "mkdir", "md", "echo", "git", "rm", "del", "rmdir", "rd", "copy", "cp", "move", "mv", "type", "cat", "dir", "ls", "set"];
    const CHECKS: &[&str] = &[
        "test", "tests", "check", "build", "lint", "typecheck", "verify", "compile", "tsc", "clippy", "eslint", "ruff",
        "mypy", "pytest", "unittest", "jest", "vitest", "mocha", "playwright", "make", "msbuild", "javac", "gcc", "g++", "clang",
    ];
    command.to_lowercase().split(['&', '|', ';', '\n']).any(|part| {
        let mut words = part.split(|c: char| !(c.is_alphanumeric() || c == '+')).filter(|word| !word.is_empty());
        let Some(first) = words.next() else {
            return false;
        };
        !PLAIN.contains(&first) && (CHECKS.contains(&first) || words.any(|word| CHECKS.contains(&word)))
    })
}

/// The command of a `run` call, also when it goes through `tool_call`.
fn run_command(call: &ProviderToolInvocation) -> Option<String> {
    let input = if call.name == "tool_call" { call.arguments.get("arguments")? } else { &call.arguments };
    input.get("command").and_then(serde_json::Value::as_str).map(str::to_owned)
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
            | "lsp"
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
    let inbox = session.inbox.open(&node.id);
    let mut usage = node.usage;
    let mut timeline = Timeline::default();
    let mut tools_used = Vec::new();
    let mut science_results = Vec::new();
    let mut qe_completed = false;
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
    let mut attempted_summary = false;
    let mut recovered_overflow = false;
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
        if let Some(message) = inbox.read() {
            history.push(Message::user(message));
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
        // A fixed two-cutoff study has only one relevant calculation method.
        // Tool dispatch still checks MCP permissions for every invocation.
        let qe_job = node.role.label.starts_with("HRE · H₂ · ") && !planning;
        if qe_job {
            tools.retain(|t| !qe_completed && t.name == "mcp");
            if let Some(tool) = tools.first_mut() {
                tool.description = "Quantum ESPRESSO H2 SCF. Set server=hre, tool=qe and provide all three integers in arguments.".into();
                tool.schema = serde_json::json!({
                    "type":"object", "additionalProperties":false,
                    "required":["server","tool","arguments"],
                    "properties":{
                        "server":{"type":"string","enum":["hre"]},
                        "tool":{"type":"string","enum":["qe"]},
                        "arguments":{"type":"object","additionalProperties":false,
                            "required":["distance_pm","cutoff_ry","cell_bohr"],
                            "properties":{
                                "distance_pm":{"type":"integer","enum":[74]},
                                "cutoff_ry":{"type":"integer","enum":[50,60]},
                                "cell_bohr":{"type":"integer","enum":[20]}
                            }}
                    }
                });
            }
            runtime_system.push_str(if qe_completed {
                "\nCalculation complete. Report the measured output, parameters and ID in plain text. No more tools."
            } else {
                "\nFor this hydrogen calculation use only mcp. Never wrap a tool call in Markdown. After a successful calculation, stop and give the energy, parameters and ID."
            });
        }
        let capabilities = session.providers.metadata(node.model.provider)
            .map(|(_, caps)| caps.for_binding(&node.model)).unwrap_or_default();
        if !qe_job && std::env::var("ZAALIS_TOOL_CATALOG").as_deref() != Ok("full") {
            crate::catalog::select(&mut tools, &history, &mut runtime_system);
        }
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
        let mut messages = crate::prompt_history::render(&history);
        let mut size = crate::context::estimate(&messages);
        // Once the context has emptied, a long turn may fill it again.
        if size < input_budget / 2 { attempted_summary = false; }
        if !attempted_summary && !qe_job && size >= input_budget * 3 / 4 {
            attempted_summary = true;
            let mut lighter = history.clone();
            if crate::context::trim_old_results(&mut lighter) {
                history = lighter;
                messages = crate::prompt_history::render(&history);
                size = crate::context::estimate(&messages);
                usage.context_compactions = usage.context_compactions.saturating_add(1);
            }
            if size < input_budget * 3 / 5 {
                // Enough room again without a summary.
            } else if let Some(mut shorter) = crate::summary::condense(&session, &node, &history, &mut usage, &cancel).await {
                crate::context::note_changed_files(&mut shorter, &files_changed);
                let view = crate::prompt_history::render(&shorter);
                if crate::context::estimate(&view) < crate::context::estimate(&messages) {
                    history = shorter;
                    messages = view;
                    usage.context_compactions = usage.context_compactions.saturating_add(1);
                }
            }
            session.update_usage(&node.id, usage).await;
            if cancel.is_cancelled() { break; }
        }
        if crate::context::estimate(&messages) > input_budget
            && crate::context::compact(&mut history, input_budget)?
        {
            crate::context::note_changed_files(&mut history, &files_changed);
            // Rebuild references only from results that survived compaction.
            messages = crate::prompt_history::render(&history);
            usage.context_compactions = usage.context_compactions.saturating_add(1);
            session.update_usage(&node.id, usage).await;
        }
        session.checkpoint_history(&node.id, &history).await;
        let estimated_input=(crate::context::estimate(&messages)+overhead) as u64;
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
            messages,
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
            Err(error) if !recovered_overflow && crate::context::recover_overflow(&error, &mut history) => {
                recovered_overflow = true;
                usage.context_compactions = usage.context_compactions.saturating_add(1);
                crate::context::note_changed_files(&mut history, &files_changed);
                reservation.settle(Some(Usage::default())).await;
                telemetry.complete();
                continue;
            }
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
        let mut retry_compacted = false;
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
                    if !recovered_overflow && text.is_empty() && reasoning.is_empty()
                        && calls.is_empty() && !usage_reported
                        && crate::context::recover_overflow(&error, &mut history)
                    {
                        retry_compacted = true;
                        break;
                    }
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
        if retry_compacted {
            recovered_overflow = true;
            usage.context_compactions = usage.context_compactions.saturating_add(1);
            crate::context::note_changed_files(&mut history, &files_changed);
            reservation.settle(Some(Usage::default())).await;
            telemetry.complete();
            continue;
        }
        reservation.settle(usage_reported.then_some(round_usage)).await;
        telemetry.complete();
        if let Some(error) = retry_after {
            close_stream_segments(&session, &mut timeline);
            // llama.cpp can reject its own generated function syntax. Replaying
            // it verbatim cannot repair that. Use the existing strict JSON tool
            // adapter for the remainder of this agent's turn only.
            if qe_job && capabilities.native_tools && error.message.contains("peg-native")
                && matches!(node.model.provider, zaalis_core::ProviderId::Compat | zaalis_core::ProviderId::Gguf)
            {
                node.model.capabilities.get_or_insert_with(Default::default).native_tools = Some(false);
                continue;
            }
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
                    if qe_job && matches!(&outcome, ToolOutcome::Ok { summary, .. } if summary == "MCP hre.qe") {
                        qe_completed = true;
                    }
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
                    collect_hre(&outcome, &mut science_results);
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
                            ToolCategory::Other => {
                                if is_passed_check(&effective_name, run_command(&call).as_deref(), &outcome) {
                                    verified_since_mutation = true;
                                }
                            }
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
                    if qe_job && matches!(&outcome, ToolOutcome::Ok { summary, .. } if summary == "MCP hre.qe") {
                        qe_completed = true;
                    }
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
                    collect_hre(&outcome, &mut science_results);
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
                            ToolCategory::Other => {
                                if is_passed_check(&effective_name, run_command(&call).as_deref(), &outcome) {
                                    verified_since_mutation = true;
                                }
                            }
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
                "Avant de conclure : lance le test, la compilation ou le contrôle du projet s'il en existe un, sinon relis les fichiers que tu as créés ou modifiés, et vérifie que le résultat correspond réellement à la demande. Corrige si nécessaire, puis fais un court bilan au passé de ce qui a été réellement fait.",
            ));
            continue;
        }
        if let Some(message) = inbox.read_or_close() {
            history.push(Message::user(message));
            continue;
        }
        break;
    }

    usage.wall_time_ms = started.elapsed().as_millis() as u64;
    let mut summary = last_assistant_text(&history);
    if node.role.label.starts_with("HRE ") && !science_results.is_empty() {
        summary.push_str("\nMCP hre · résultats numériques des appels réussis, à comparer directement :\n");
        summary.push_str(&science_results.join("\n"));
    }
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

/// Preserve numerical receipts when the model omits them from its report.
fn collect_hre(outcome: &ToolOutcome, records: &mut Vec<String>) {
    let ToolOutcome::Ok { summary, result, .. } = outcome else { return };
    if !matches!(summary.as_str(), "MCP hre.atom" | "MCP hre.radial") || records.len() >= 16 {
        return;
    }
    let Some(text) = result.pointer("/content/0/text").and_then(|v| v.as_str()) else { return };
    let Some((_, raw)) = text.split_once('\n') else { return };
    let Ok(data) = serde_json::from_str::<serde_json::Value>(raw) else { return };
    if let (Some(id), Some(energy), Some(ppm)) = (
        data["id"].as_str().filter(|s| s.len() == 36 && s.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')),
        data.pointer("/result/checks/ionization/value").and_then(|v| v.as_f64()),
        data.pointer("/result/checks/ionization/error_ppm").and_then(|v| v.as_f64()),
    ) {
        records.push(format!("{summary} · ionisation {energy:.9} eV · Δ NIST {ppm:.4} ppm · {id}"));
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

    #[test]
    fn only_a_check_that_passed_counts_as_a_verification() {
        for command in ["npm test", "npm run build", "cargo clippy --workspace", "cd app && npx tsc -p .", "py -m pytest -q", "make"] {
            assert!(is_check_command(command), "{command}");
        }
        for command in ["dir", "mkdir build", "git add tests", "type test.txt", "node serveur.js", "echo test", ""] {
            assert!(!is_check_command(command), "{command}");
        }
        let ok = |result: serde_json::Value| ToolOutcome::Ok { summary: String::new(), result, duration_ms: 0 };
        assert!(is_passed_check("run", Some("npm test"), &ok(serde_json::json!({"exit_code":0}))));
        assert!(!is_passed_check("run", Some("npm test"), &ok(serde_json::json!({"exit_code":1}))));
        assert!(!is_passed_check("run", Some("dir"), &ok(serde_json::json!({"exit_code":0}))));
        assert!(is_passed_check("process", None, &ok(serde_json::json!({"processes":[{"command":"cargo test","exit_code":0}]}))));
        assert!(!is_passed_check("process", None, &ok(serde_json::json!({"command":"cargo test","running":true,"exit_code":null}))));
        assert!(matches!(tool_category("list"), ToolCategory::Other));
    }
    use serde_json::json;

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
}
