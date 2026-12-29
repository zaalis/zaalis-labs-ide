//! Controls for the direct parent's background agents. Tree ownership is checked
//! on every request, including cancellation; no cross-agent control is implied.
use crate::session::SessionInner;
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{sync::Weak, time::Duration};
use tokio_util::sync::CancellationToken;
use zaalis_core::{AccessKind, AgentId, AgentNode, Result, ZaalisError};
use zaalis_guard::AccessRequest;
use zaalis_tools::{Tool, ToolContext, ToolDefinition, ToolResult};

/// Each wait that comes back empty costs the parent a whole round.
const DEFAULT_WAIT_MS: u64 = 120_000;
const MAX_WAIT_MS: u64 = 600_000;
const MAX_AWAITED: usize = 16;

pub(crate) const ACTIONS: [&str; 4] = ["agent_status", "agent_wait", "agent_cancel", "agent_message"];

#[derive(Debug)]
pub(crate) struct AgentControlTool {
    session: Weak<SessionInner>,
    action: &'static str,
}
impl AgentControlTool {
    pub fn new(session: Weak<SessionInner>, action: &'static str) -> Self {
        Self { session, action }
    }

    fn parse(&self, input: &Value) -> Result<Input> {
        let mut args: Input = serde_json::from_value(input.clone())?;
        if let Some(id) = args.agent_id.take() {
            args.agent_ids.push(id);
        }
        args.agent_ids.sort();
        args.agent_ids.dedup();
        let several = self.action == "agent_wait";
        if args.agent_ids.is_empty() || args.agent_ids.len() > if several { MAX_AWAITED } else { 1 } {
            return Err(ZaalisError::invalid(if several {
                format!("agent_ids attend 1 à {MAX_AWAITED} sous-agents")
            } else {
                "agent_id attendu".into()
            }));
        }
        if args.message.is_some() != (self.action == "agent_message") {
            return Err(ZaalisError::invalid("message : seulement, et toujours, avec agent_message"));
        }
        Ok(args)
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    #[serde(default)]
    agent_id: Option<AgentId>,
    #[serde(default)]
    agent_ids: Vec<AgentId>,
    #[serde(default)]
    all: bool,
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

/// The direct children asked for, or nothing at all.
async fn children(session: &SessionInner, parent: &AgentId, ids: &[AgentId]) -> Result<Vec<AgentNode>> {
    let tree = session.tree.lock().await;
    ids.iter()
        .map(|id| {
            let node = tree.get(id).ok_or_else(|| ZaalisError::not_found("sous-agent introuvable"))?;
            if node.parent_id.as_ref() != Some(parent) {
                return Err(ZaalisError::denied("seul le parent direct contrôle ce sous-agent"));
            }
            Ok(node.clone())
        })
        .collect()
}

#[async_trait]
impl Tool for AgentControlTool {
    fn definition(&self) -> ToolDefinition {
        let id = json!({"type":"string"});
        let (description, properties, required) = match self.action {
            "agent_wait" => (
                "Attendre la fin d'un sous-agent direct, ou du premier de plusieurs (all=true : de tous), puis renvoyer état et rapport. Rend la main dès que c'est fini : un seul long appel plutôt que plusieurs courts.",
                json!({"agent_id":id,"agent_ids":{"type":"array","items":id,"maxItems":MAX_AWAITED},"all":{"type":"boolean"},"timeout_ms":{"type":"integer","minimum":0,"maximum":MAX_WAIT_MS,"description":"120000 par défaut"}}),
                json!([]),
            ),
            "agent_message" => (
                "Donner une information ou une correction à un sous-agent direct qui travaille encore ; il la lit à sa prochaine étape. Pas pour le presser : il finit seul.",
                json!({"agent_id":id,"message":{"type":"string","maxLength":crate::inbox::MAX_CHARS}}),
                json!(["agent_id", "message"]),
            ),
            "agent_cancel" => (
                "Annuler un sous-agent direct et ses descendants.",
                json!({"agent_id":id}),
                json!(["agent_id"]),
            ),
            _ => (
                "Lire l'état et le rapport disponible d'un sous-agent direct.",
                json!({"agent_id":id}),
                json!(["agent_id"]),
            ),
        };
        ToolDefinition {
            name: self.action.into(),
            description: description.into(),
            input_schema: json!({"type":"object","properties":properties,"required":required,"additionalProperties":false}),
        }
    }
    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        self.parse(input)?;
        Ok(AccessRequest::new(
            context.agent_id.clone(),
            self.action,
            AccessKind::Session,
        ))
    }
    async fn execute(
        &self,
        input: Value,
        context: ToolContext,
        cancel: CancellationToken,
    ) -> Result<ToolResult> {
        let args = self.parse(&input)?;
        let session = self.session.upgrade().ok_or_else(ZaalisError::cancelled)?;
        match self.action {
            "agent_cancel" => cancel_child(&session, &context, &args.agent_ids).await,
            "agent_message" => {
                let node = children(&session, &context.agent_id, &args.agent_ids).await?.remove(0);
                if node.state.is_terminal() {
                    return Err(ZaalisError::invalid(
                        "ce sous-agent a terminé : lis son rapport, ou lances-en un autre",
                    ));
                }
                let waiting = session.inbox.send(&node.id, args.message.as_deref().unwrap_or_default())?;
                Ok(ToolResult {
                    summary: format!("Message transmis au sous-agent {}", node.id),
                    value: json!({"agent_id":node.id,"waiting":waiting}),
                })
            }
            "agent_wait" => wait(&session, &context, &args, &cancel).await,
            _ => {
                let nodes = children(&session, &context.agent_id, &args.agent_ids).await?;
                Ok(status(&session, &nodes).await)
            }
        }
    }
}

async fn cancel_child(session: &SessionInner, context: &ToolContext, ids: &[AgentId]) -> Result<ToolResult> {
    let node = children(session, &context.agent_id, ids).await?.remove(0);
    let cancelled_ids = {
        let mut tree = session.tree.lock().await;
        let ids = tree.subtree(&node.id);
        let tokens = session.agent_cancels.lock().await;
        for id in &ids {
            if let Some(token) = tokens.get(id) {
                token.cancel();
            }
        }
        drop(tokens);
        tree.cancel_subtree(&node.id)
    };
    for agent_id in cancelled_ids {
        session
            .events
            .emit(zaalis_protocol::Event::AgentCancelled { agent_id });
    }
    session.state_notify.notify_waiters();
    let updated = session.tree.lock().await.get(&node.id).map(|n| n.state.clone()).unwrap_or(node.state);
    let report = session.reports.lock().await.get(&node.id).cloned();
    Ok(ToolResult {
        summary: format!("Sous-agent {} annulé", node.id),
        value: json!({"agent_id":node.id,"state":updated,"report":report,"cancel_requested":true}),
    })
}

async fn wait(
    session: &SessionInner,
    context: &ToolContext,
    args: &Input,
    cancel: &CancellationToken,
) -> Result<ToolResult> {
    let deadline = tokio::time::Instant::now()
        + Duration::from_millis(args.timeout_ms.unwrap_or(DEFAULT_WAIT_MS).min(MAX_WAIT_MS));
    loop {
        // Listening before looking: a sub-agent that ends in between is heard.
        let changed = session.state_notify.notified();
        tokio::pin!(changed);
        changed.as_mut().enable();
        let nodes = children(session, &context.agent_id, &args.agent_ids).await?;
        let over = nodes.iter().filter(|node| node.state.is_terminal()).count();
        if over == nodes.len()
            || (over > 0 && !args.all)
            || tokio::time::Instant::now() >= deadline
        {
            return Ok(status(session, &nodes).await);
        }
        tokio::select! {
            () = cancel.cancelled() => return Err(ZaalisError::cancelled()),
            () = &mut changed => {}
            () = tokio::time::sleep_until(deadline) => {}
        }
    }
}

async fn status(session: &SessionInner, nodes: &[AgentNode]) -> ToolResult {
    let reports = session.reports.lock().await;
    let mut agents: Vec<Value> = nodes
        .iter()
        .map(|node| json!({"agent_id":node.id,"state":node.state,"report":reports.get(&node.id),"cancel_requested":false}))
        .collect();
    if let [node] = nodes {
        return ToolResult { summary: format!("État du sous-agent {}", node.id), value: agents.remove(0) };
    }
    let over = nodes.iter().filter(|node| node.state.is_terminal()).count();
    ToolResult {
        summary: format!("{over} sous-agent(s) terminé(s) sur {}", nodes.len()),
        value: json!({"agents":agents}),
    }
}
