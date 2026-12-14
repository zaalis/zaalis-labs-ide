//! Shared swarm domain model: goals, threads, task DAG, and board posts.

use crate::error::{Result, ZaalisError};
use crate::ids::{AgentId, BoardPostId, RosterName, TaskId, ThreadId};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

/// High-level goal for a swarm session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwarmGoal {
    pub title: String,
    pub objective: String,
    pub updated_at_ms: u64,
}

/// Lifecycle state of a work thread on the swarm board.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadStatus {
    Open,
    Moving,
    Blocked,
    Done,
}

/// A named workstream grouping related tasks on the swarm board.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwarmThread {
    pub id: ThreadId,
    pub title: String,
    pub description: String,
    pub status: ThreadStatus,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub task_ids: Vec<TaskId>,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

/// Lifecycle state of a task within a swarm thread.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Open,
    Claimed,
    InProgress,
    InReview,
    ChangesRequested,
    Done,
    Failed,
    Blocked,
}

impl TaskStatus {
    pub fn is_terminal(&self) -> bool {
        matches!(self, TaskStatus::Done | TaskStatus::Failed)
    }
}

/// Unit of work tracked inside a swarm session with optimistic CAS versioning.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwarmTask {
    pub id: TaskId,
    pub thread_id: ThreadId,
    pub title: String,
    pub description: String,
    pub acceptance_criteria: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignee: Option<RosterName>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewer: Option<RosterName>,
    pub status: TaskStatus,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub depends_on: Vec<TaskId>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files_owned: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artifact_refs: Vec<String>,
    pub version: u64,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

/// In-memory task DAG enforcing acyclicity and computing readiness/blocking.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwarmTaskGraph {
    tasks: BTreeMap<TaskId, SwarmTask>,
}

impl SwarmTaskGraph {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.tasks.len()
    }

    pub fn is_empty(&self) -> bool {
        self.tasks.is_empty()
    }

    pub fn get(&self, task_id: &TaskId) -> Option<&SwarmTask> {
        self.tasks.get(task_id)
    }

    pub fn get_mut(&mut self, task_id: &TaskId) -> Option<&mut SwarmTask> {
        self.tasks.get_mut(task_id)
    }

    pub fn tasks(&self) -> impl Iterator<Item = &SwarmTask> {
        self.tasks.values()
    }

    /// Insert a task after verifying uniqueness and that all declared dependencies exist.
    pub fn add_task(&mut self, task: SwarmTask) -> Result<()> {
        if self.tasks.contains_key(&task.id) {
            return Err(ZaalisError::invalid(format!(
                "task {} is already in the graph",
                task.id
            )));
        }
        for dep in &task.depends_on {
            if dep == &task.id {
                return Err(ZaalisError::invalid(format!(
                    "task {} cannot depend on itself",
                    task.id
                )));
            }
            if !self.tasks.contains_key(dep) {
                return Err(ZaalisError::not_found(format!(
                    "task {} depends on unknown task {}",
                    task.id, dep
                )));
            }
        }
        self.tasks.insert(task.id.clone(), task);
        Ok(())
    }

    /// Add a dependency `task_id -> depends_on`, rejecting cycles.
    pub fn add_dependency(&mut self, task_id: &TaskId, depends_on: &TaskId) -> Result<()> {
        if !self.tasks.contains_key(task_id) {
            return Err(ZaalisError::not_found(format!(
                "unknown task {}",
                task_id
            )));
        }
        if !self.tasks.contains_key(depends_on) {
            return Err(ZaalisError::not_found(format!(
                "unknown dependency task {}",
                depends_on
            )));
        }
        if task_id == depends_on || self.reaches(depends_on, task_id) {
            return Err(ZaalisError::invalid(format!(
                "adding dependency {} -> {} would create a cycle",
                task_id, depends_on
            )));
        }
        if let Some(task) = self.tasks.get_mut(task_id) {
            if !task.depends_on.contains(depends_on) {
                task.depends_on.push(depends_on.clone());
            }
        }
        Ok(())
    }

    fn reaches(&self, from: &TaskId, to: &TaskId) -> bool {
        let mut seen = BTreeSet::new();
        let mut queue = VecDeque::new();
        queue.push_back(from.clone());
        while let Some(current) = queue.pop_front() {
            if &current == to {
                return true;
            }
            if !seen.insert(current.clone()) {
                continue;
            }
            if let Some(task) = self.tasks.get(&current) {
                for dep in &task.depends_on {
                    queue.push_back(dep.clone());
                }
            }
        }
        false
    }

    fn deps_satisfied(&self, task: &SwarmTask) -> bool {
        task.depends_on.iter().all(|dep| {
            self.tasks
                .get(dep)
                .is_some_and(|d| d.status == TaskStatus::Done)
        })
    }

    /// Open tasks whose dependencies are all `Done`.
    pub fn ready_tasks(&self) -> Vec<&SwarmTask> {
        self.tasks
            .values()
            .filter(|task| task.status == TaskStatus::Open && self.deps_satisfied(task))
            .collect()
    }

    /// Synchronize `Open` / `Blocked` task statuses against their dependencies.
    pub fn refresh_blocked(&mut self) {
        let done_ids: BTreeSet<TaskId> = self
            .tasks
            .iter()
            .filter(|(_, task)| task.status == TaskStatus::Done)
            .map(|(id, _)| id.clone())
            .collect();

        for task in self.tasks.values_mut() {
            let satisfied = task.depends_on.iter().all(|dep| done_ids.contains(dep));
            if task.status == TaskStatus::Open && !satisfied {
                task.status = TaskStatus::Blocked;
            } else if task.status == TaskStatus::Blocked && satisfied && !task.depends_on.is_empty()
            {
                task.status = TaskStatus::Open;
            }
        }
    }

    /// Whether every task in the graph has reached a terminal status.
    pub fn all_terminal(&self) -> bool {
        self.tasks.values().all(|task| task.status.is_terminal())
    }
}

/// Kind of message posted on the shared swarm board.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PostKind {
    Brief,
    Progress,
    Question,
    Handoff,
    ReviewRequest,
    ReviewApproved,
    ReviewRejected,
    System,
    Watchdog,
}

/// Recipient addressed by a board post.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "target", rename_all = "snake_case")]
pub enum MentionTarget {
    Member(RosterName),
    Group(String),
    All,
}

/// Reference to a file or summary attached to a board post.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArtifactRef {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

/// One immutable message on the shared swarm board.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardPost {
    pub id: BoardPostId,
    pub seq: u64,
    pub author: RosterName,
    pub kind: PostKind,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<MentionTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<TaskId>,
    pub body: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artifacts: Vec<ArtifactRef>,
    pub ts_ms: u64,
}

/// Complete durable snapshot of a swarm session's board and tasks.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwarmSnapshot {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<SwarmGoal>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub threads: Vec<SwarmThread>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tasks: Vec<SwarmTask>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub posts: Vec<BoardPost>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub cursors: BTreeMap<AgentId, u64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_task(id: &str, thread_id: &ThreadId, deps: Vec<TaskId>) -> SwarmTask {
        SwarmTask {
            id: TaskId::from_raw(id),
            thread_id: thread_id.clone(),
            title: format!("Task {id}"),
            description: "desc".into(),
            acceptance_criteria: "tests pass".into(),
            assignee: None,
            reviewer: Some(RosterName::coordinator()),
            status: TaskStatus::Open,
            depends_on: deps,
            files_owned: vec!["src/lib.rs".into()],
            artifact_refs: Vec::new(),
            version: 1,
            created_at_ms: 100,
            updated_at_ms: 100,
        }
    }

    #[test]
    fn roster_name_validation_rules() {
        assert_eq!(
            RosterName::parse("  @backend-1 ").unwrap().as_str(),
            "backend-1"
        );
        assert_eq!(
            RosterName::parse("0a_b-c").unwrap().as_str(),
            "0a_b-c"
        );
        assert_eq!(
            RosterName::parse("a12345678901234567890123")
                .unwrap()
                .as_str()
                .len(),
            24
        );

        assert!(RosterName::parse("").is_err());
        assert!(RosterName::parse("@").is_err());
        assert!(RosterName::parse("all").is_err());
        assert!(RosterName::parse("@all").is_err());
        assert!(RosterName::parse("Backend").is_err());
        assert!(RosterName::parse("-worker").is_err());
        assert!(RosterName::parse("_worker").is_err());
        assert!(RosterName::parse("worker.1").is_err());
        assert!(RosterName::parse("a123456789012345678901234").is_err()); // 25 chars

        assert!(RosterName::coordinator().is_reserved_worker_name());
        assert!(RosterName::from("coordinator-2").is_reserved_worker_name());
        assert!(RosterName::from("all").is_reserved_worker_name());
        assert!(!RosterName::monitor().is_reserved_worker_name());
        assert!(!RosterName::parse("worker-1").unwrap().is_reserved_worker_name());
    }

    #[test]
    fn task_graph_rejects_cycles_and_tracks_readiness() {
        let thr = ThreadId::from_raw("thr_1");
        let t1 = TaskId::from_raw("tsk_1");
        let t2 = TaskId::from_raw("tsk_2");
        let t3 = TaskId::from_raw("tsk_3");

        let mut graph = SwarmTaskGraph::new();
        graph.add_task(sample_task("tsk_1", &thr, vec![])).unwrap();
        graph
            .add_task(sample_task("tsk_2", &thr, vec![t1.clone()]))
            .unwrap();
        graph
            .add_task(sample_task("tsk_3", &thr, vec![t2.clone()]))
            .unwrap();

        // Direct, self, and transitive cycles are rejected.
        assert!(graph.add_dependency(&t1, &t1).is_err());
        assert!(graph.add_dependency(&t1, &t2).is_err());
        assert!(graph.add_dependency(&t1, &t3).is_err());

        graph.refresh_blocked();
        assert_eq!(graph.get(&t1).unwrap().status, TaskStatus::Open);
        assert_eq!(graph.get(&t2).unwrap().status, TaskStatus::Blocked);
        assert_eq!(graph.get(&t3).unwrap().status, TaskStatus::Blocked);
        assert_eq!(
            graph.ready_tasks().iter().map(|t| &t.id).collect::<Vec<_>>(),
            vec![&t1]
        );
        assert!(!graph.all_terminal());

        graph.get_mut(&t1).unwrap().status = TaskStatus::Done;
        graph.refresh_blocked();
        assert_eq!(graph.get(&t2).unwrap().status, TaskStatus::Open);
        assert_eq!(graph.get(&t3).unwrap().status, TaskStatus::Blocked);
        assert_eq!(
            graph.ready_tasks().iter().map(|t| &t.id).collect::<Vec<_>>(),
            vec![&t2]
        );

        graph.get_mut(&t2).unwrap().status = TaskStatus::Done;
        graph.refresh_blocked();
        graph.get_mut(&t3).unwrap().status = TaskStatus::Failed;
        assert!(graph.all_terminal());
    }

    #[test]
    fn swarm_types_round_trip_serde() {
        let thr_id = ThreadId::from_raw("thr_1");
        let tsk_id = TaskId::from_raw("tsk_1");
        let agt_id = AgentId::from_raw("agt_1");

        let mut cursors = BTreeMap::new();
        cursors.insert(agt_id, 7);

        let snapshot = SwarmSnapshot {
            title: "Phase 1".into(),
            goal: Some(SwarmGoal {
                title: "Build core".into(),
                objective: "Implement domain types".into(),
                updated_at_ms: 42,
            }),
            threads: vec![SwarmThread {
                id: thr_id.clone(),
                title: "Core".into(),
                description: "Domain and store".into(),
                status: ThreadStatus::Moving,
                task_ids: vec![tsk_id.clone()],
                created_at_ms: 10,
                updated_at_ms: 20,
            }],
            tasks: vec![sample_task("tsk_1", &thr_id, vec![])],
            posts: vec![BoardPost {
                id: BoardPostId::from_raw("post_1"),
                seq: 1,
                author: RosterName::coordinator(),
                kind: PostKind::Brief,
                mentions: vec![
                    MentionTarget::Member(RosterName::parse("worker-1").unwrap()),
                    MentionTarget::Group("rust".into()),
                    MentionTarget::All,
                ],
                thread_id: Some(thr_id),
                task_id: Some(tsk_id),
                body: "Start work".into(),
                artifacts: vec![ArtifactRef {
                    label: "spec".into(),
                    path: Some("docs/spec.md".into()),
                    summary: Some("Phase 1 spec".into()),
                }],
                ts_ms: 30,
            }],
            cursors,
        };

        let json = serde_json::to_string(&snapshot).expect("serialize snapshot");
        let back: SwarmSnapshot = serde_json::from_str(&json).expect("deserialize snapshot");
        assert_eq!(back, snapshot);
    }
}
