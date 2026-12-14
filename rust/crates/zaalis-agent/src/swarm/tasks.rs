use crate::session::SessionInner;
use std::collections::BTreeMap;
use tokio::sync::RwLock;
use zaalis_core::{
    now_ms, Result, RosterName, SwarmRole, SwarmTask, SwarmTaskGraph, SwarmThread, TaskId,
    TaskStatus, ThreadId, ThreadStatus, ZaalisError,
};
use zaalis_protocol::Event;

#[derive(Debug, Default)]
pub struct SwarmTaskManager {
    threads: RwLock<BTreeMap<ThreadId, SwarmThread>>,
    graph: RwLock<SwarmTaskGraph>,
}

impl SwarmTaskManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn restore(&self, threads: Vec<SwarmThread>, tasks: Vec<SwarmTask>) -> Result<()> {
        let mut thread_map = BTreeMap::new();
        for thread in threads {
            thread_map.insert(thread.id.clone(), thread);
        }
        let mut graph = SwarmTaskGraph::new();
        // Insert tasks without failing on dependency order if restored out of order.
        let mut remaining = tasks;
        let mut guard = 0_usize;
        while !remaining.is_empty() && guard < 1_000 {
            guard += 1;
            let mut deferred = Vec::new();
            let before = remaining.len();
            for task in remaining {
                if graph.add_task(task.clone()).is_err() {
                    deferred.push(task);
                }
            }
            if deferred.len() == before {
                return Err(ZaalisError::invalid(
                    "graphe de tâches Swarm incohérent lors de la restauration",
                ));
            }
            remaining = deferred;
        }
        *self.threads.write().await = thread_map;
        *self.graph.write().await = graph;
        Ok(())
    }

    pub async fn create_thread(
        &self,
        session: &SessionInner,
        title: String,
        description: String,
    ) -> Result<SwarmThread> {
        let title = title.trim().to_owned();
        if title.is_empty() {
            return Err(ZaalisError::invalid("titre de thread vide"));
        }
        let now = now_ms();
        let thread = SwarmThread {
            id: ThreadId::new(),
            title,
            description: description.trim().to_owned(),
            status: ThreadStatus::Open,
            task_ids: Vec::new(),
            created_at_ms: now,
            updated_at_ms: now,
        };
        self.threads
            .write()
            .await
            .insert(thread.id.clone(), thread.clone());
        if let Some(store) = &session.config.usage_store {
            let _ = store.upsert_swarm_thread(&session.config.session_id, &thread);
        }
        session.events.emit(Event::ThreadUpdated {
            thread: thread.clone(),
        });
        Ok(thread)
    }

    pub async fn update_thread(
        &self,
        session: &SessionInner,
        thread_id: &ThreadId,
        title: Option<String>,
        description: Option<String>,
        status: Option<ThreadStatus>,
    ) -> Result<SwarmThread> {
        let updated = {
            let mut threads = self.threads.write().await;
            let thread = threads
                .get_mut(thread_id)
                .ok_or_else(|| ZaalisError::not_found("thread introuvable"))?;
            if let Some(title) = title.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty()) {
                thread.title = title;
            }
            if let Some(description) = description {
                thread.description = description.trim().to_owned();
            }
            if let Some(status) = status {
                thread.status = status;
            }
            thread.updated_at_ms = now_ms();
            thread.clone()
        };
        if let Some(store) = &session.config.usage_store {
            let _ = store.upsert_swarm_thread(&session.config.session_id, &updated);
        }
        session.events.emit(Event::ThreadUpdated {
            thread: updated.clone(),
        });
        Ok(updated)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn create_task(
        &self,
        session: &SessionInner,
        thread_id: ThreadId,
        title: String,
        description: String,
        acceptance_criteria: String,
        assignee: Option<RosterName>,
        reviewer: Option<RosterName>,
        depends_on: Vec<TaskId>,
        files_owned: Vec<String>,
    ) -> Result<SwarmTask> {
        let title = title.trim().to_owned();
        if title.is_empty() {
            return Err(ZaalisError::invalid("titre de tâche vide"));
        }
        if !self.threads.read().await.contains_key(&thread_id) {
            return Err(ZaalisError::not_found("thread parent introuvable"));
        }
        let now = now_ms();
        let task = SwarmTask {
            id: TaskId::new(),
            thread_id: thread_id.clone(),
            title,
            description: description.trim().to_owned(),
            acceptance_criteria: acceptance_criteria.trim().to_owned(),
            assignee,
            reviewer,
            status: TaskStatus::Open,
            depends_on,
            files_owned,
            artifact_refs: Vec::new(),
            version: 1,
            created_at_ms: now,
            updated_at_ms: now,
        };
        let stored_task = {
            let mut graph = self.graph.write().await;
            graph.add_task(task.clone())?;
            graph.refresh_blocked();
            graph
                .get(&task.id)
                .cloned()
                .ok_or_else(|| ZaalisError::internal("tâche insérée introuvable"))?
        };
        let updated_thread = {
            let mut threads = self.threads.write().await;
            let thread = threads
                .get_mut(&thread_id)
                .ok_or_else(|| ZaalisError::not_found("thread parent introuvable"))?;
            thread.task_ids.push(stored_task.id.clone());
            thread.updated_at_ms = now;
            let graph = self.graph.read().await;
            thread.status = compute_thread_status(thread, &graph);
            thread.clone()
        };
        if let Some(store) = &session.config.usage_store {
            let _ = store.upsert_swarm_task(&session.config.session_id, &stored_task);
            let _ = store.upsert_swarm_thread(&session.config.session_id, &updated_thread);
        }
        session.events.emit(Event::TaskUpdated {
            task: stored_task.clone(),
        });
        session.events.emit(Event::ThreadUpdated {
            thread: updated_thread,
        });
        Ok(stored_task)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn update_task(
        &self,
        session: &SessionInner,
        caller_role: Option<SwarmRole>,
        has_active_verifier: bool,
        task_id: &TaskId,
        status: Option<TaskStatus>,
        assignee: Option<RosterName>,
        reviewer: Option<RosterName>,
        expected_version: Option<u64>,
        artifact_refs: Vec<String>,
    ) -> Result<(SwarmTask, Vec<SwarmTask>)> {
        let now = now_ms();
        let (updated_task, unblocked) = {
            let mut graph = self.graph.write().await;
            let existing = graph
                .get(task_id)
                .cloned()
                .ok_or_else(|| ZaalisError::not_found("tâche introuvable"))?;
            if let Some(expected) = expected_version {
                if existing.version != expected {
                    return Err(ZaalisError::invalid(format!(
                        "conflit de version sur la tâche {} (attendu {expected}, actuel {})",
                        task_id, existing.version
                    )));
                }
            }
            if let Some(next) = status {
                if next == TaskStatus::Done
                    && caller_role == Some(SwarmRole::Worker)
                    && has_active_verifier
                {
                    return Err(ZaalisError::denied(
                        "un worker ne peut pas passer directement une tâche à `done` lorsqu'un @verifier est actif : passe à `in_review` et mentionne @verifier",
                    ));
                }
                if matches!(next, TaskStatus::Claimed | TaskStatus::InProgress)
                    && !existing.depends_on.is_empty()
                {
                    let deps_done = existing.depends_on.iter().all(|dep| {
                        graph
                            .get(dep)
                            .is_some_and(|d| d.status == TaskStatus::Done)
                    });
                    if !deps_done {
                        return Err(ZaalisError::invalid(
                            "dépendances non terminées pour cette tâche",
                        ));
                    }
                }
            }
            let before_blocked: Vec<TaskId> = graph
                .tasks()
                .filter(|t| t.status == TaskStatus::Blocked)
                .map(|t| t.id.clone())
                .collect();
            let task = graph
                .get_mut(task_id)
                .ok_or_else(|| ZaalisError::not_found("tâche introuvable"))?;
            if let Some(status) = status {
                task.status = status;
            }
            if let Some(assignee) = assignee {
                task.assignee = Some(assignee);
            }
            if let Some(reviewer) = reviewer {
                task.reviewer = Some(reviewer);
            }
            for item in artifact_refs {
                if !item.trim().is_empty() && !task.artifact_refs.contains(&item) {
                    task.artifact_refs.push(item);
                }
            }
            task.version = task.version.saturating_add(1);
            task.updated_at_ms = now;
            let updated_task = task.clone();
            graph.refresh_blocked();
            let mut unblocked = Vec::new();
            for id in before_blocked {
                if let Some(t) = graph.get(&id) {
                    if t.status == TaskStatus::Open {
                        unblocked.push(t.clone());
                    }
                }
            }
            (updated_task, unblocked)
        };

        let updated_thread = {
            let mut threads = self.threads.write().await;
            if let Some(thread) = threads.get_mut(&updated_task.thread_id) {
                let graph = self.graph.read().await;
                thread.status = compute_thread_status(thread, &graph);
                thread.updated_at_ms = now;
                Some(thread.clone())
            } else {
                None
            }
        };

        if let Some(store) = &session.config.usage_store {
            let _ = store.upsert_swarm_task(&session.config.session_id, &updated_task);
            for task in &unblocked {
                let _ = store.upsert_swarm_task(&session.config.session_id, task);
            }
            if let Some(ref thread) = updated_thread {
                let _ = store.upsert_swarm_thread(&session.config.session_id, thread);
            }
        }
        session.events.emit(Event::TaskUpdated {
            task: updated_task.clone(),
        });
        for task in &unblocked {
            session.events.emit(Event::TaskUpdated { task: task.clone() });
        }
        if let Some(thread) = updated_thread {
            session.events.emit(Event::ThreadUpdated { thread });
        }
        Ok((updated_task, unblocked))
    }

    pub async fn snapshot(&self) -> (Vec<SwarmThread>, Vec<SwarmTask>) {
        let threads = self.threads.read().await.values().cloned().collect();
        let tasks = self.graph.read().await.tasks().cloned().collect();
        (threads, tasks)
    }

    #[allow(dead_code)]
    pub async fn task(&self, task_id: &TaskId) -> Option<SwarmTask> {
        self.graph.read().await.get(task_id).cloned()
    }

    pub async fn has_open_work(&self) -> bool {
        let graph = self.graph.read().await;
        !graph.is_empty() && !graph.all_terminal()
    }

    pub async fn summary_for_prompt(&self) -> String {
        let threads = self.threads.read().await;
        let graph = self.graph.read().await;
        if threads.is_empty() && graph.is_empty() {
            return "Aucun thread ni tâche créé pour le moment.".to_owned();
        }
        let mut lines = Vec::new();
        for thread in threads.values() {
            let done_count = thread
                .task_ids
                .iter()
                .filter(|id| graph.get(id).is_some_and(|t| t.status == TaskStatus::Done))
                .count();
            lines.push(format!(
                "- Thread {} `{}` [{:?}] ({done_count}/{})",
                thread.id,
                thread.title,
                thread.status,
                thread.task_ids.len()
            ));
            for tid in &thread.task_ids {
                if let Some(task) = graph.get(tid) {
                    let who = task
                        .assignee
                        .as_ref()
                        .map_or("non-assigné".to_owned(), |r| format!("@{r}"));
                    lines.push(format!(
                        "  * {} [v{}] `{}` {:?} ({who})",
                        task.id, task.version, task.title, task.status
                    ));
                }
            }
        }
        lines.join("\n")
    }
}

fn compute_thread_status(thread: &SwarmThread, graph: &SwarmTaskGraph) -> ThreadStatus {
    if thread.task_ids.is_empty() {
        return ThreadStatus::Open;
    }
    let statuses: Vec<TaskStatus> = thread
        .task_ids
        .iter()
        .filter_map(|id| graph.get(id).map(|t| t.status))
        .collect();
    if statuses.is_empty() {
        return ThreadStatus::Open;
    }
    if statuses.iter().all(|s| *s == TaskStatus::Done) {
        ThreadStatus::Done
    } else if statuses
        .iter()
        .any(|s| matches!(s, TaskStatus::InProgress | TaskStatus::Claimed | TaskStatus::InReview | TaskStatus::ChangesRequested))
    {
        ThreadStatus::Moving
    } else if statuses.iter().all(|s| matches!(s, TaskStatus::Blocked | TaskStatus::Failed)) {
        ThreadStatus::Blocked
    } else {
        ThreadStatus::Open
    }
}
