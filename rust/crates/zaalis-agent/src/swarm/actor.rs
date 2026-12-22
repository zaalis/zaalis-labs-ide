use crate::runner::{run_agent, run_lifecycle_hook};
use crate::session::SessionInner;
use crate::swarm::SwarmRuntime;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use zaalis_core::{now_ms, AgentId, AgentNode, AgentState, Result, SwarmRole, ZaalisError};
use zaalis_extensions::HookEvent;
use zaalis_protocol::Event;
use zaalis_providers::Message;

#[derive(Debug, Clone)]
pub enum WakeupReason {
    UserPrompt { text: String, images: Vec<zaalis_providers::ImagePart> },
    BoardMention { #[allow(dead_code)] post_seq: u64 },
    TaskUnblocked { task_title: String },
    ModelSwitched { reason: String },
    WatchdogNudge { reason: String },
    HookFeedback { message: String },
}

#[derive(Debug, Clone)]
pub struct ActorHandle {
    #[allow(dead_code)]
    pub agent_id: AgentId,
    pub inbox_tx: mpsc::UnboundedSender<WakeupReason>,
    pub actor_cancel: CancellationToken,
}

/// Spawn a reactive actor loop for a swarm member.
///
/// The actor sleeps on `inbox_rx.recv()` at zero token and zero semaphore cost
/// until woken by a mention, unblocked task, model switch, or user prompt.
pub fn spawn_member_actor(
    swarm: Arc<SwarmRuntime>,
    session: Arc<SessionInner>,
    agent_id: AgentId,
    mut inbox_rx: mpsc::UnboundedReceiver<WakeupReason>,
    actor_cancel: CancellationToken,
) {
    tokio::spawn(async move {
        let mut active_counted = false;
        loop {
            let first = tokio::select! {
                _ = actor_cancel.cancelled() => break,
                _ = session.shutdown_cancel.cancelled() => break,
                msg = inbox_rx.recv() => match msg {
                    Some(msg) => msg,
                    None => break,
                },
            };

            // Transition pending -> active BEFORE draining further queued wakeups.
            swarm.active_actors.fetch_add(1, Ordering::SeqCst);
            active_counted = true;
            swarm.pending_wakeups.fetch_sub(1, Ordering::SeqCst);

            let mut batch = vec![first];
            while let Ok(extra) = inbox_rx.try_recv() {
                swarm.pending_wakeups.fetch_sub(1, Ordering::SeqCst);
                batch.push(extra);
            }

            if actor_cancel.is_cancelled() || session.shutdown_cancel.is_cancelled() {
                break;
            }

            // Acquire concurrency permit ONLY for the active turn; release before Sleeping.
            let permit = tokio::select! {
                _ = actor_cancel.cancelled() => break,
                _ = session.shutdown_cancel.cancelled() => break,
                acquired = Arc::clone(&session.concurrency).acquire_owned() => match acquired {
                    Ok(permit) => permit,
                    Err(_) => break,
                }
            };

            let node_opt = {
                let mut tree = session.tree.lock().await;
                if let Some(node) = tree.get_mut(&agent_id) {
                    if matches!(node.state, AgentState::Killed | AgentState::Cancelled) {
                        None
                    } else {
                        node.state = AgentState::Running;
                        node.started_at_ms.get_or_insert_with(now_ms);
                        node.last_activity_ms = now_ms();
                        Some(node.clone())
                    }
                } else {
                    None
                }
            };
            let Some(node) = node_opt else {
                drop(permit);
                swarm.active_actors.fetch_sub(1, Ordering::SeqCst);
                active_counted = false;
                swarm.maybe_notify_settled().await;
                break;
            };

            session.events.emit(Event::AgentStateChanged {
                agent_id: agent_id.clone(),
                state: AgentState::Running,
            });
            let watchdog_only = !batch.is_empty()
                && batch
                    .iter()
                    .all(|reason| matches!(reason, WakeupReason::WatchdogNudge { .. }));
            if watchdog_only {
                swarm.last_progress_ms.store(now_ms(), Ordering::SeqCst);
            } else {
                swarm.touch_progress();
            }

            let mut history = session
                .histories
                .lock()
                .await
                .get(&agent_id)
                .cloned()
                .unwrap_or_default();

            let turn_prompt = build_wakeup_prompt(&swarm, &session, &node, &batch).await;
            let images: Vec<zaalis_providers::ImagePart> = batch
                .iter()
                .flat_map(|reason| match reason {
                    WakeupReason::UserPrompt { images, .. } => images.clone(),
                    _ => Vec::new(),
                })
                .collect();
            if !turn_prompt.trim().is_empty() || !images.is_empty() {
                history.push(Message::User {
                    text: turn_prompt,
                    images,
                });
            }

            let turn_cancel = session.current_cancel().child_token();
            let linked_cancel = CancellationToken::new();
            let link_a = turn_cancel.clone();
            let link_b = actor_cancel.clone();
            let link_out = linked_cancel.clone();
            let linker = tokio::spawn(async move {
                tokio::select! {
                    _ = link_a.cancelled() => link_out.cancel(),
                    _ = link_b.cancelled() => link_out.cancel(),
                    _ = link_out.cancelled() => {}
                }
            });

            {
                session
                    .agent_cancels
                    .lock()
                    .await
                    .insert(agent_id.clone(), linked_cancel.clone());
            }

            let before_turn = history.clone();
            let run_result =
                run_agent(Arc::clone(&session), node.clone(), history, linked_cancel.clone()).await;
            if run_result.is_err() {
                // Keep the brief and the board messages just consumed: a retry
                // or a model switch must not start from an empty memory.
                session
                    .histories
                    .lock()
                    .await
                    .insert(agent_id.clone(), before_turn);
            }
            linked_cancel.cancel();
            linker.abort();
            session.agent_cancels.lock().await.remove(&agent_id);
            drop(permit);

            if watchdog_only {
                swarm.last_progress_ms.store(now_ms(), Ordering::SeqCst);
            } else {
                swarm.touch_progress();
            }

            let should_sleep = handle_actor_turn_result(
                &swarm,
                &session,
                &agent_id,
                &node,
                run_result,
                &mut inbox_rx,
            )
            .await;

            swarm.active_actors.fetch_sub(1, Ordering::SeqCst);
            active_counted = false;
            swarm.maybe_notify_settled().await;

            if !should_sleep {
                break;
            }
        }
        if active_counted {
            swarm.active_actors.fetch_sub(1, Ordering::SeqCst);
        }
        while inbox_rx.try_recv().is_ok() {
            swarm.pending_wakeups.fetch_sub(1, Ordering::SeqCst);
        }
        swarm.maybe_notify_settled().await;
    });
}

async fn handle_actor_turn_result(
    swarm: &Arc<SwarmRuntime>,
    session: &Arc<SessionInner>,
    agent_id: &AgentId,
    node: &AgentNode,
    run_result: Result<crate::runner::AgentRun>,
    inbox_rx: &mut mpsc::UnboundedReceiver<WakeupReason>,
) -> bool {
    match run_result {
        Ok(run) => {
            {
                let mut tree = session.tree.lock().await;
                if let Some(shared) = tree.get_mut(agent_id) {
                    shared.usage = run.report.usage;
                    shared.last_activity_ms = now_ms();
                    shared.current_activity = None;
                }
            }
            session
                .histories
                .lock()
                .await
                .insert(agent_id.clone(), run.history);
            session
                .reports
                .lock()
                .await
                .insert(agent_id.clone(), run.report.clone());

            // Run deterministic MemberIdle hook if configured (exit != 0 feeds stderr back).
            if let Some(ext) = &session.config.extensions {
                if !ext.hooks.invocations(HookEvent::MemberIdle, serde_json::Value::Null).is_empty() {
                    if let Err(hook_err) = run_lifecycle_hook(
                        Arc::clone(session),
                        node.clone(),
                        HookEvent::MemberIdle,
                        serde_json::json!({
                            "agent_id": agent_id,
                            "roster_name": node.roster_name,
                            "summary": run.report.summary,
                        }),
                    )
                    .await
                    {
                        swarm
                            .deliver_wakeup(
                                agent_id,
                                WakeupReason::HookFeedback {
                                    message: format!(
                                        "Hook MemberIdle bloquant en échec : {}. Corrige avant de t'endormir.",
                                        hook_err.message
                                    ),
                                },
                            )
                            .await;
                        return true;
                    }
                }
            }

            let is_killed = {
                let tree = session.tree.lock().await;
                tree.get(agent_id)
                    .is_some_and(|n| matches!(n.state, AgentState::Killed | AgentState::Cancelled))
            };
            if is_killed {
                return false;
            }

            // If a review task is assigned to this worker in InReview, reflect InReview; else Sleeping.
            let next_state = {
                let (_threads, tasks) = swarm.tasks.snapshot().await;
                let in_review = node.roster_name.as_ref().is_some_and(|r| {
                    tasks.iter().any(|t| {
                        t.assignee.as_ref() == Some(r)
                            && t.status == zaalis_core::TaskStatus::InReview
                    })
                });
                if in_review {
                    AgentState::InReview { reviewer: None }
                } else {
                    AgentState::Sleeping
                }
            };
            session.set_state(agent_id, next_state).await;
            true
        }
        Err(error) if error.code == zaalis_core::ErrorCode::Cancelled => {
            // Drain any pending wakeups without leaving stale pending counts if cancelled.
            while inbox_rx.try_recv().is_ok() {
                swarm.pending_wakeups.fetch_sub(1, Ordering::SeqCst);
            }
            let current_state = session
                .tree
                .lock()
                .await
                .get(agent_id)
                .map(|n| n.state.clone());
            if matches!(current_state, Some(AgentState::Killed)) {
                return false;
            }
            // Cancelled turn puts member into Stopped (revivable on next prompt/@mention).
            session.set_state(agent_id, AgentState::Stopped).await;
            true
        }
        Err(error) => {
            // Keep member alive in Sleeping on transient/quota errors so live model switch can recover it!
            let is_quota_or_rate = matches!(
                error.code,
                zaalis_core::ErrorCode::Provider | zaalis_core::ErrorCode::RateLimited
            ) || error.message.to_lowercase().contains("quota")
                || error.message.to_lowercase().contains("rate")
                || error.message.contains("429");
            let label = node
                .roster_name
                .as_ref()
                .map_or_else(|| agent_id.to_string(), |r| format!("@{r}"));
            let _ = swarm
                .post_system(
                    session,
                    zaalis_core::RosterName::coordinator(),
                    zaalis_core::PostKind::System,
                    format!(
                        "@coordinator Membre {label} en pause suite à une erreur ({}) — {}utilise `swarm_switch_model` si besoin de changer de modèle.",
                        error.code.as_str(),
                        if is_quota_or_rate { "quota/rate-limit détecté ; " } else { "" }
                    ),
                    None,
                    None,
                )
                .await;
            if is_quota_or_rate {
                session.set_state(agent_id, AgentState::Sleeping).await;
                true
            } else {
                session
                    .finish_agent(agent_id, Err(ZaalisError::new(error.code, error.message)))
                    .await;
                false
            }
        }
    }
}

async fn build_wakeup_prompt(
    swarm: &Arc<SwarmRuntime>,
    session: &SessionInner,
    node: &AgentNode,
    reasons: &[WakeupReason],
) -> String {
    let unread = swarm.board.consume_unread_for(&node.id, session).await;
    let goal_text = {
        let g = swarm.goal.read().await;
        match g.as_ref() {
            Some(goal) => format!("GOAL : {} — {}", goal.title, goal.objective),
            None => "GOAL : non défini".to_owned(),
        }
    };
    let dag_summary = swarm.tasks.summary_for_prompt().await;
    let role_guide = swarm_role_instructions(node);

    let mut sections = vec![
        role_guide,
        format!("=== ÉTAT SWARM ===\n{goal_text}\n\nThreads & Tâches :\n{dag_summary}"),
    ];

    if !unread.is_empty() {
        let mut lines = Vec::new();
        for post in &unread {
            lines.push(format!(
                "[#{} · {:?} · @{}] {}",
                post.seq, post.kind, post.author, post.body
            ));
        }
        sections.push(format!("=== NOUVEAUX MESSAGES DU BOARD ===\n{}", lines.join("\n")));
    }

    let mut direct_notes = Vec::new();
    for reason in reasons {
        match reason {
            WakeupReason::UserPrompt { text, .. } => {
                direct_notes.push(format!("DEMANDE UTILISATEUR :\n{text}"));
            }
            WakeupReason::TaskUnblocked { task_title } => {
                direct_notes.push(format!("Tâche débloquée prête à exécuter : {task_title}"));
            }
            WakeupReason::ModelSwitched { reason } => {
                direct_notes.push(format!(
                    "Ton modèle vient d'être basculé en direct ({reason}). Reprends ton travail en cours."
                ));
            }
            WakeupReason::WatchdogNudge { reason } => {
                direct_notes.push(format!("[Watchdog] {reason}"));
            }
            WakeupReason::HookFeedback { message } => {
                direct_notes.push(message.clone());
            }
            WakeupReason::BoardMention { .. } => {}
        }
    }
    if !direct_notes.is_empty() {
        sections.push(direct_notes.join("\n\n"));
    }
    sections.join("\n\n")
}

fn swarm_role_instructions(node: &AgentNode) -> String {
    let roster = node
        .roster_name
        .as_ref()
        .map_or("membre", |r| r.as_str());
    match node.swarm_role {
        SwarmRole::Coordinator => format!(
            "Tu es @{roster} (Coordinator du Swarm). Tu organises les threads/tâches avec propriété de fichiers disjointe via `swarm_thread` / `swarm_task`, tu recrutes des workers (`workspace_mode=\"share\"`) et au moins un `@verifier` (`workspace_mode=\"inherit\"`, lecture+tests) via `swarm_add_member`, tu postes des briefs clairs avec `@mentions` via `swarm_post`, puis tu termines ton tour pour dormir à 0 token pendant que l'équipe travaille. Quand `@verifier` valide, tu intègres les worktrees via `swarm_land`, nettoies via `swarm_kill` et livres la synthèse finale."
        ),
        SwarmRole::Verifier => format!(
            "Tu es @{roster} (Adversarial Verifier du Swarm). Tu es indépendant et exigeant : lis les diffs réels dans le worktree du worker, exécute les builds/tests, vérifie qu'aucun test existant n'a été affaibli. Si tout est prouvé, passe la tâche à `done` avec `swarm_task` et mentionne `@coordinator` (ou lance `swarm_land`). Sinon passe la tâche à `changes_requested` et poste le détail exact avec `@<worker>`."
        ),
        SwarmRole::Monitor => format!(
            "Tu es @{roster} (Watchdog Monitor). Identifie la cause du blocage sur le board/DAG et mentionne l'unique membre capable de débloquer la situation."
        ),
        SwarmRole::Worker | SwarmRole::Standard => format!(
            "Tu es @{roster} (Worker du Swarm). Travaille uniquement dans ton périmètre/worktree, mets ta tâche à `in_progress` puis à `in_review` via `swarm_task` quand tu as fini, et poste un résumé de tes preuves/diffs en mentionnant `@verifier` (ou `@coordinator` si aucun verifier). N'invente rien."
        ),
    }
}
