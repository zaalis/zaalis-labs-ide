use crate::session::SessionInner;
use crate::swarm::actor::WakeupReason;
use crate::swarm::SwarmRuntime;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use zaalis_core::{now_ms, AgentState, PostKind, RosterName, SwarmRole, TaskStatus};
use zaalis_protocol::Event;

/// Background 0-token stall detector for a Swarm session.
///
/// Only checks timestamps while open work exists; wakes stuck assignees or
/// escalates to `@monitor` / `@coordinator` after `stall_timeout_ms`.
pub fn spawn_watchdog(swarm: Arc<SwarmRuntime>, session: Arc<SessionInner>) {
    tokio::spawn(async move {
        let poll = Duration::from_millis(swarm.config.watchdog_poll_ms.max(50));
        let max_nudges = swarm.config.watchdog_max_nudges;
        loop {
            tokio::select! {
                _ = session.shutdown_cancel.cancelled() => break,
                _ = tokio::time::sleep(poll) => {}
            }
            if !swarm.tasks.has_open_work().await {
                continue;
            }
            let active = swarm.active_actors.load(Ordering::SeqCst);
            let pending = swarm.pending_wakeups.load(Ordering::SeqCst);
            if active > 0 || pending > 0 {
                continue;
            }
            let last = swarm.last_progress_ms.load(Ordering::SeqCst);
            let idle_ms = now_ms().saturating_sub(last);
            if idle_ms < swarm.config.stall_timeout_ms {
                continue;
            }
            let nudges = swarm.watchdog_nudges.fetch_add(1, Ordering::SeqCst) + 1;
            if nudges > max_nudges {
                if nudges == max_nudges.saturating_add(1) {
                    let _ = swarm
                        .post_system(
                            &session,
                            RosterName::monitor(),
                            PostKind::System,
                            "Swarm bloqué après le maximum de relances watchdog. Intervention utilisateur requise."
                                .to_string(),
                            None,
                            None,
                        )
                        .await;
                }
                swarm.settled_notify.notify_waiters();
                continue;
            }

            // Pick the single best target able to unstick the swarm.
            let target = pick_unblock_target(&swarm, &session).await;
            let reason = format!(
                "Aucune progression depuis {} ms alors que des tâches restent ouvertes (relance {nudges}/{max_nudges}).",
                idle_ms
            );
            session.events.emit(Event::WatchdogTriggered {
                target: target.clone(),
                idle_ms,
                reason: reason.clone(),
            });
            let _ = swarm
                .post_system(
                    &session,
                    RosterName::monitor(),
                    PostKind::Watchdog,
                    format!("@{target} {reason}"),
                    None,
                    None,
                )
                .await;
            if let Some(agent_id) = swarm.roster.read().await.get(&target).cloned() {
                swarm
                    .deliver_wakeup(&agent_id, WakeupReason::WatchdogNudge { reason })
                    .await;
            }
            swarm.last_progress_ms.store(now_ms(), Ordering::SeqCst);
        }
    });
}

async fn pick_unblock_target(swarm: &Arc<SwarmRuntime>, session: &SessionInner) -> RosterName {
    let (_threads, tasks) = swarm.tasks.snapshot().await;
    let tree = session.tree.lock().await;
    let roster = swarm.roster.read().await;

    // 1. If a task is InReview, wake an active Verifier.
    if tasks.iter().any(|t| t.status == TaskStatus::InReview) {
        for (name, id) in roster.iter() {
            if let Some(node) = tree.get(id) {
                if node.swarm_role == SwarmRole::Verifier
                    && matches!(node.state, AgentState::Sleeping | AgentState::Stopped)
                {
                    return name.clone();
                }
            }
        }
    }

    // 2. If a ready task (Open/Claimed/InProgress/ChangesRequested) has a sleeping assignee, wake them.
    for task in &tasks {
        if matches!(
            task.status,
            TaskStatus::Open | TaskStatus::Claimed | TaskStatus::InProgress | TaskStatus::ChangesRequested
        ) {
            if let Some(ref assignee) = task.assignee {
                if let Some(id) = roster.get(assignee) {
                    if tree.get(id).is_some_and(|n| {
                        matches!(n.state, AgentState::Sleeping | AgentState::Stopped | AgentState::Pending)
                    }) {
                        return assignee.clone();
                    }
                }
            }
        }
    }

    // 3. Fallback: wake @monitor if registered, else @coordinator.
    for (name, id) in roster.iter() {
        if tree
            .get(id)
            .is_some_and(|n| n.swarm_role == SwarmRole::Monitor && !n.state.is_terminal())
        {
            return name.clone();
        }
    }
    RosterName::coordinator()
}
