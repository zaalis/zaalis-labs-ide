use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Instant;
use tokio_util::sync::CancellationToken;
use zaalis_core::{
    now_ms, AgentId, Decision, ErrorCode, GrantScope, PermissionAnswer, PermissionSet, RequestId,
    Result, ToolCallId, ZaalisError,
};
use zaalis_fs::Workspace;
use zaalis_guard::{AccessRequest, Guard, ReviewRequest, ReviewVerdict};
use zaalis_protocol::ToolOutcome;

/// How long a reviewer may take before the question goes to the user.
///
/// Short on purpose: the alternative to a fast answer is the prompt that would
/// have been shown anyway, so waiting longer buys nothing.
const REVIEW_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolDefinition {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

#[derive(Debug, Clone)]
pub struct ToolContext {
    pub agent_id: AgentId,
    pub permissions: PermissionSet,
    pub workspace: Workspace,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolInvocation {
    pub call_id: ToolCallId,
    pub name: String,
    #[serde(default)]
    pub input: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolResult {
    pub summary: String,
    pub value: Value,
}

#[async_trait]
pub trait Tool: Send + Sync + std::fmt::Debug {
    fn definition(&self) -> ToolDefinition;
    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest>;
    async fn execute(
        &self,
        input: Value,
        context: ToolContext,
        cancel: CancellationToken,
    ) -> Result<ToolResult>;
    /// This folder is about to be removed: let go of what is held in it.
    async fn release(&self, _workspace: &std::path::Path) {}
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PermissionPrompt {
    pub request_id: RequestId,
    pub call_id: ToolCallId,
    pub agent_id: AgentId,
    pub tool: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub risks: Vec<String>,
    /// A yes "for this session" would be remembered: the client may offer it.
    #[serde(default)]
    pub session_grant: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ToolDispatch {
    Complete {
        call_id: ToolCallId,
        outcome: ToolOutcome,
    },
    PermissionRequired(PermissionPrompt),
}

#[derive(Debug)]
struct PendingCall {
    call_id: ToolCallId,
    tool: Arc<dyn Tool>,
    input: Value,
    context: ToolContext,
    access: AccessRequest,
    cancel: CancellationToken,
}

/// Where a permanent approval goes once the user grants it.
///
/// The tool runtime runs in tests, in the CLI and in the daemon, and only the
/// daemon has a database — so storage is injected rather than assumed. Without
/// a sink, "toujours" still holds for the life of the process; with one, it
/// holds for good.
pub trait RuleSink: Send + Sync + std::fmt::Debug {
    fn persist(&self, rule: &zaalis_core::PermissionRule);
}

#[derive(Debug, Default)]
pub struct ToolRuntime {
    tools: RwLock<HashMap<String, Arc<dyn Tool>>>,
    guard: Mutex<Guard>,
    pending: Mutex<HashMap<RequestId, PendingCall>>,
    rule_sink: Option<Arc<dyn RuleSink>>,
    reviewer: Option<Arc<dyn zaalis_guard::Reviewer>>,
    /// Background processes, reachable by the client to list and stop them.
    pub(crate) exec_runtimes: Mutex<Option<Arc<crate::exec::ExecRuntimes>>>,
}

impl ToolRuntime {
    pub fn new(guard: Guard) -> Self {
        Self {
            guard: Mutex::new(guard),
            ..Self::default()
        }
    }

    pub fn with_rule_sink(mut self, sink: Arc<dyn RuleSink>) -> Self {
        self.rule_sink = Some(sink);
        self
    }

    /// Install the second opinion consulted for grey-zone decisions.
    ///
    /// Without one, every `Ask` reaches the user exactly as before.
    pub fn with_reviewer(mut self, reviewer: Arc<dyn zaalis_guard::Reviewer>) -> Self {
        self.reviewer = Some(reviewer);
        self
    }

    pub fn register<T: Tool + 'static>(&self, tool: T) -> Result<()> {
        let definition = tool.definition();
        if definition.name.trim().is_empty() {
            return Err(ZaalisError::invalid("nom d'outil vide"));
        }
        if crate::discovery::NAMES.contains(&definition.name.as_str()) {
            return Err(ZaalisError::invalid("nom réservé au catalogue des outils"));
        }
        let mut tools = self.tools.write().expect("tools lock poisoned");
        if tools.contains_key(&definition.name) {
            return Err(ZaalisError::invalid(format!(
                "outil déjà enregistré : {}",
                definition.name
            )));
        }
        tools.insert(definition.name, Arc::new(tool));
        Ok(())
    }

    /// Tell every tool that a folder (the copy of a sub-agent) goes away.
    pub async fn release_workspace(&self, workspace: &std::path::Path) {
        let root = dunce::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
        let tools: Vec<_> = self.tools.read().expect("tools lock poisoned").values().cloned().collect();
        for tool in tools {
            tool.release(&root).await;
        }
    }

    pub fn definitions(&self) -> Vec<ToolDefinition> {
        let mut definitions: Vec<_> = self
            .tools
            .read()
            .expect("tools lock poisoned")
            .values()
            .map(|tool| tool.definition())
            // Same tool as `grep`: still accepted when called, never offered.
            .filter(|definition| definition.name != "code_search")
            .collect();
        definitions.extend(crate::discovery::definitions());
        definitions.sort_by(|left, right| left.name.cmp(&right.name));
        definitions
    }

    pub fn pending_count(&self) -> usize {
        self.pending.lock().expect("pending lock poisoned").len()
    }

    /// Take the permanent rules approved since the last call.
    ///
    /// Exposed rather than persisted here because this runtime has no storage:
    /// the daemon owns the database and writes them out after resolving an
    /// answer.
    pub fn drain_new_rules(&self) -> Vec<zaalis_core::PermissionRule> {
        self.guard
            .lock()
            .expect("guard lock poisoned")
            .drain_new_rules()
    }

    pub async fn invoke(
        &self,
        invocation: ToolInvocation,
        context: ToolContext,
        cancel: CancellationToken,
    ) -> ToolDispatch {
        self.invoke_scoped(invocation, context, cancel, None).await
    }

    /// A surface may narrow the registry without allowing discovery/aliases to
    /// expose or execute tools outside that effective catalogue.
    pub async fn invoke_scoped(&self, invocation: ToolInvocation, context: ToolContext,
        cancel: CancellationToken, allowed: Option<&[&str]>) -> ToolDispatch {
        let call_id = invocation.call_id.clone();
        if matches!(invocation.name.as_str(), "tool_search" | "tool_describe") {
            let mut definitions = self.definitions();
            if let Some(names) = allowed { definitions.retain(|tool| names.contains(&tool.name.as_str())); }
            return match crate::discovery::query(&invocation.name, invocation.input, definitions) {
                Ok(result) => ToolDispatch::Complete { call_id, outcome: ToolOutcome::Ok { summary: result.summary, result: result.value, duration_ms: 0 } },
                Err(error) => complete_error(call_id, error, 0),
            };
        }
        let invocation = match crate::discovery::expand(invocation) {
            Ok(invocation) => invocation,
            Err(error) => return complete_error(call_id, error, 0),
        };
        if allowed.is_some_and(|names| !names.contains(&invocation.name.as_str())) {
            return complete_error(call_id, ZaalisError::denied("outil indisponible dans ce mode de session"), 0);
        }
        let tool = self
            .tools
            .read()
            .expect("tools lock poisoned")
            .get(&invocation.name)
            .cloned();
        let Some(tool) = tool else {
            return complete_error(
                invocation.call_id,
                ZaalisError::not_found(format!("outil inconnu : {}", invocation.name)),
                0,
            );
        };

        let access = match tool.access(&invocation.input, &context) {
            Ok(access) => access,
            Err(error) => {
                let error = explain_argument_error(&invocation.name, error, || tool.definition().input_schema);
                return complete_error(invocation.call_id, error, 0);
            }
        };
        let evaluation = self.guard.lock().expect("guard lock poisoned").evaluate(
            &access,
            &context.permissions,
            now_ms(),
        );
        let risks = evaluation.risk_descriptions();

        match evaluation.decision {
            Decision::Allow { .. } => {
                run_tool(tool, invocation.call_id, invocation.input, context, cancel).await
            }
            Decision::Deny { message, .. } => ToolDispatch::Complete {
                call_id: invocation.call_id,
                outcome: ToolOutcome::Denied {
                    summary: format!("{} refusé", invocation.name),
                    reason: message,
                },
            },
            Decision::Ask { summary, .. } => {
                // Before stopping the user, let the reviewer look — but only
                // where the mode invited less supervision, and never for a
                // finding no mode may approve.
                if let Some(verdict) = self
                    .consult_reviewer(&access, &context, &summary, &risks, &evaluation.findings)
                    .await
                {
                    match verdict {
                        ReviewVerdict::Approve { reason } => {
                            // Recorded as a one-shot grant so the audit trail
                            // shows the decision and who made it, and so a
                            // second identical call is reviewed afresh.
                            self.guard
                                .lock()
                                .expect("guard lock poisoned")
                                .record_reviewed(&access, &reason);
                            return run_tool(
                                tool,
                                invocation.call_id,
                                invocation.input,
                                context,
                                cancel,
                            )
                            .await;
                        }
                        ReviewVerdict::Refuse { reason } => {
                            return ToolDispatch::Complete {
                                call_id: invocation.call_id,
                                outcome: ToolOutcome::Denied {
                                    summary: format!("{} refusé", invocation.name),
                                    reason: format!("relecture automatique : {reason}"),
                                },
                            }
                        }
                        // Falls through to the prompt, which is what would have
                        // happened without a reviewer at all.
                        ReviewVerdict::Escalate { .. } => {}
                    }
                }
                let request_id = RequestId::new();
                let session_grant = self
                    .guard
                    .lock()
                    .expect("guard lock poisoned")
                    .session_answer_holds(&access, &context.permissions);
                let prompt = PermissionPrompt {
                    request_id: request_id.clone(),
                    call_id: invocation.call_id.clone(),
                    agent_id: context.agent_id.clone(),
                    tool: invocation.name,
                    summary,
                    target: access.target.clone(),
                    risks,
                    session_grant,
                };
                self.pending.lock().expect("pending lock poisoned").insert(
                    request_id,
                    PendingCall {
                        call_id: invocation.call_id,
                        tool,
                        input: invocation.input,
                        context,
                        access,
                        cancel,
                    },
                );
                ToolDispatch::PermissionRequired(prompt)
            }
        }
    }

    /// Ask the reviewer, when one is installed and the decision may be
    /// delegated.
    ///
    /// A reviewer that hangs must not hang the agent, so the call is bounded;
    /// a timeout is an escalation, which is the same thing that happens when no
    /// reviewer exists.
    async fn consult_reviewer(
        &self,
        access: &AccessRequest,
        context: &ToolContext,
        summary: &str,
        risks: &[String],
        findings: &[zaalis_guard::Finding],
    ) -> Option<ReviewVerdict> {
        let reviewer = self.reviewer.as_ref()?;
        // Credential files and connected VMs are the user's call: a model
        // reviewer must not turn either into a silent approval.
        if access.sensitive || !zaalis_guard::may_delegate(context.permissions.mode, findings) {
            return None;
        }
        let request = ReviewRequest {
            tool: access.tool.clone(),
            kind: access.kind,
            target: access.target.clone().unwrap_or_default(),
            risks: risks.to_vec(),
            summary: summary.to_owned(),
            mode: context.permissions.mode,
        };
        match tokio::time::timeout(REVIEW_TIMEOUT, reviewer.review(&request)).await {
            Ok(verdict) => Some(verdict),
            Err(_) => Some(ReviewVerdict::Escalate {
                reason: "relecteur sans réponse".into(),
            }),
        }
    }

    pub async fn resolve(
        &self,
        request_id: &RequestId,
        answer: PermissionAnswer,
    ) -> Result<ToolDispatch> {
        let pending = self
            .pending
            .lock()
            .expect("pending lock poisoned")
            .remove(request_id)
            .ok_or_else(|| ZaalisError::not_found(format!("demande inconnue : {request_id}")))?;

        match answer {
            PermissionAnswer::Deny => {
                self.guard
                    .lock()
                    .expect("guard lock poisoned")
                    .record_answer(&pending.access, false, GrantScope::Once);
                Ok(ToolDispatch::Complete {
                    call_id: pending.call_id,
                    outcome: ToolOutcome::Denied {
                        summary: format!("{} refusé", pending.access.tool),
                        reason: "Refusé par l'utilisateur.".into(),
                    },
                })
            }
            PermissionAnswer::Allow { scope } => {
                self.guard
                    .lock()
                    .expect("guard lock poisoned")
                    .record_answer(&pending.access, true, scope);
                if let Some(sink) = &self.rule_sink {
                    for rule in self.drain_new_rules() {
                        sink.persist(&rule);
                    }
                }
                Ok(run_tool(
                    pending.tool,
                    pending.call_id,
                    pending.input,
                    pending.context,
                    pending.cancel,
                )
                .await)
            }
        }
    }

    /// Remove a suspended call when its agent/session is cancelled. Unlike a
    /// denial this does not create a session-wide deny grant.
    pub fn cancel_pending(&self, request_id: &RequestId) -> Result<ToolDispatch> {
        let pending = self
            .pending
            .lock()
            .expect("pending lock poisoned")
            .remove(request_id)
            .ok_or_else(|| ZaalisError::not_found(format!("demande inconnue : {request_id}")))?;
        pending.cancel.cancel();
        Ok(ToolDispatch::Complete {
            call_id: pending.call_id,
            outcome: ToolOutcome::Cancelled {
                summary: "Outil interrompu".into(),
            },
        })
    }
}

async fn run_tool(
    tool: Arc<dyn Tool>,
    call_id: ToolCallId,
    input: Value,
    context: ToolContext,
    cancel: CancellationToken,
) -> ToolDispatch {
    if cancel.is_cancelled() {
        return ToolDispatch::Complete {
            call_id,
            outcome: ToolOutcome::Cancelled {
                summary: "Outil interrompu".into(),
            },
        };
    }
    let started = Instant::now();
    let result = tool.execute(input, context, cancel.clone()).await;
    let duration_ms = started.elapsed().as_millis() as u64;
    if cancel.is_cancelled() {
        return ToolDispatch::Complete {
            call_id,
            outcome: ToolOutcome::Cancelled {
                summary: "Outil interrompu".into(),
            },
        };
    }
    match result {
        Ok(result) => ToolDispatch::Complete {
            call_id,
            outcome: ToolOutcome::Ok {
                summary: result.summary,
                result: result.value,
                duration_ms,
            },
        },
        Err(error) if error.code == ErrorCode::Cancelled => ToolDispatch::Complete {
            call_id,
            outcome: ToolOutcome::Cancelled {
                summary: error.message,
            },
        },
        Err(error) => complete_error(call_id, error, duration_ms),
    }
}

/// Characters of a tool schema quoted back to the model with an argument error.
const MAX_SCHEMA_HINT_CHARS: usize = 1500;

/// Turn a bare decoding error (`missing field \`name\``) into one a model can
/// act on: which tool rejected the call, what is wrong and the expected
/// schema. Without that, a model often resends the very same call.
pub(crate) fn explain_argument_error(
    tool: &str,
    error: ZaalisError,
    schema: impl FnOnce() -> serde_json::Value,
) -> ZaalisError {
    const DECODING: [&str; 6] = [
        "missing field", "unknown field", "invalid type", "invalid value", "unknown variant",
        "invalid length",
    ];
    if error.code != zaalis_core::ErrorCode::InvalidRequest
        || !DECODING.iter().any(|prefix| error.message.starts_with(prefix))
    {
        return error;
    }
    let mut schema = schema().to_string();
    if schema.chars().count() > MAX_SCHEMA_HINT_CHARS {
        schema = schema.chars().take(MAX_SCHEMA_HINT_CHARS).collect::<String>() + "…";
    }
    ZaalisError::invalid(format!(
        "arguments invalides pour l'outil « {tool} » : {}. Ne renvoie pas le même appel : corrige les arguments selon ce schéma (les champs imbriqués comptent aussi) : {schema}",
        error.message
    ))
}

fn complete_error(call_id: ToolCallId, error: ZaalisError, duration_ms: u64) -> ToolDispatch {
    ToolDispatch::Complete {
        call_id,
        outcome: ToolOutcome::Error {
            summary: "Échec de l'outil".into(),
            code: error.code.as_str().into(),
            message: error.message,
            duration_ms,
        },
    }
}
