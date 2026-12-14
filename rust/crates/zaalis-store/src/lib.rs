//! Durable zaalis state.
//!
//! SQLite stores structure and opaque credential references; provider keys and
//! MCP tokens live in the operating system credential vault. The importer can
//! read the legacy JSON/AES-GCM layout repeatedly without duplicating rows.

mod import;
mod secret;
mod usage;

pub use import::{ImportReport, ImportWarning, LegacyImporter};
pub use secret::{MemorySecretStore, OsSecretStore, SecretRef, SecretStore, SecretValue};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use zaalis_core::{
    now_ms, AgentId, ArtifactRef, BoardPost, BoardPostId, MentionTarget, PostKind, Result,
    RosterName, SessionId, SwarmGoal, SwarmSnapshot, SwarmTask, SwarmThread, TaskId, TaskStatus,
    ThreadId, ThreadStatus, ZaalisError,
};
use zaalis_protocol::{Event, EventFrame};

const SCHEMA_VERSION: i64 = 3;
const EVENT_BATCH_SIZE: usize = 64;
const EVENT_BATCH_WINDOW: Duration = Duration::from_millis(25);

#[derive(Debug)]
enum WriterMsg {
    Event(EventFrame),
    Flush(mpsc::Sender<Result<()>>),
    Shutdown,
}

#[derive(Debug)]
pub struct StoreWriter {
    sender: Mutex<Option<mpsc::Sender<WriterMsg>>>,
    handle: Option<JoinHandle<()>>,
}

impl StoreWriter {
    fn new(connection: Arc<Mutex<Connection>>) -> Result<Self> {
        let (tx, rx) = mpsc::channel();
        let handle = thread::Builder::new()
            .name("zaalis-store-writer".into())
            .spawn(move || run_writer(rx, connection))
            .map_err(ZaalisError::from)?;
        Ok(Self {
            sender: Mutex::new(Some(tx)),
            handle: Some(handle),
        })
    }

    pub fn append_event_async(&self, frame: EventFrame) {
        let sender = self.sender.lock().expect("store writer lock poisoned");
        if let Some(tx) = sender.as_ref() {
            let _ = tx.send(WriterMsg::Event(frame));
        }
    }

    pub fn flush_events(&self) -> Result<()> {
        let (reply_tx, reply_rx) = mpsc::channel();
        {
            let sender = self.sender.lock().expect("store writer lock poisoned");
            let Some(tx) = sender.as_ref() else {
                return Ok(());
            };
            tx.send(WriterMsg::Flush(reply_tx))
                .map_err(|_| ZaalisError::io("store writer stopped"))?;
        }
        reply_rx
            .recv()
            .map_err(|_| ZaalisError::io("store writer dropped flush reply"))?
    }
}

impl Drop for StoreWriter {
    fn drop(&mut self) {
        if let Some(tx) = self
            .sender
            .lock()
            .expect("store writer lock poisoned")
            .take()
        {
            let _ = tx.send(WriterMsg::Shutdown);
        }
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

#[derive(Debug)]
pub struct Store {
    writer: StoreWriter,
    connection: Arc<Mutex<Connection>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct StoredSession {
    pub payload: Value,
    pub status: String,
}

impl Store {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let connection = Connection::open(path).map_err(sql_error)?;
        connection
            .busy_timeout(Duration::from_secs(5))
            .map_err(sql_error)?;
        connection
            .execute_batch(
                "PRAGMA foreign_keys=ON;
                 PRAGMA journal_mode=WAL;
                 PRAGMA synchronous=NORMAL;
                 PRAGMA temp_store=MEMORY;",
            )
            .map_err(sql_error)?;
        migrate(&connection)?;
        let connection = Arc::new(Mutex::new(connection));
        let writer = StoreWriter::new(Arc::clone(&connection))?;
        Ok(Self { writer, connection })
    }

    pub fn writer(&self) -> &StoreWriter {
        &self.writer
    }

    pub fn journal_mode(&self) -> Result<String> {
        self.connection
            .lock()
            .expect("store lock poisoned")
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .map_err(sql_error)
    }

    pub fn synchronous_mode(&self) -> Result<i64> {
        self.connection
            .lock()
            .expect("store lock poisoned")
            .query_row("PRAGMA synchronous", [], |row| row.get(0))
            .map_err(sql_error)
    }

    pub fn schema_version(&self) -> Result<i64> {
        self.connection
            .lock()
            .expect("store lock poisoned")
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(sql_error)
    }

    pub fn upsert_user(&self, id: &str, profile: &Value) -> Result<()> {
        if id.trim().is_empty() {
            return Err(ZaalisError::invalid("identifiant utilisateur vide"));
        }
        let now = now_ms() as i64;
        self.connection
            .lock()
            .expect("store lock poisoned")
            .execute(
                "INSERT INTO users(id, profile_json, created_at_ms, updated_at_ms)
                 VALUES(?1, ?2, ?3, ?3)
                 ON CONFLICT(id) DO UPDATE SET profile_json=excluded.profile_json,
                    updated_at_ms=excluded.updated_at_ms",
                params![id, serde_json::to_string(profile)?, now],
            )
            .map_err(sql_error)?;
        Ok(())
    }

    pub fn user(&self, id: &str) -> Result<Option<Value>> {
        let json: Option<String> = self
            .connection
            .lock()
            .expect("store lock poisoned")
            .query_row("SELECT profile_json FROM users WHERE id=?1", [id], |row| {
                row.get(0)
            })
            .optional()
            .map_err(sql_error)?;
        json.map(|json| serde_json::from_str(&json).map_err(Into::into))
            .transpose()
    }

    pub fn upsert_conversation(
        &self,
        id: &str,
        user_id: &str,
        kind: &str,
        payload: &Value,
    ) -> Result<()> {
        if !matches!(kind, "chat" | "agents") {
            return Err(ZaalisError::invalid("type de conversation invalide"));
        }
        let project = payload
            .get("project")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let title = payload
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default();
        self.connection
            .lock()
            .expect("store lock poisoned")
            .execute(
                "INSERT INTO conversations(id,user_id,kind,project,title,payload_json,updated_at_ms)
                 VALUES(?1,?2,?3,?4,?5,?6,?7)
                 ON CONFLICT(id,user_id,kind) DO UPDATE SET project=excluded.project,
                    title=excluded.title,payload_json=excluded.payload_json,
                    updated_at_ms=excluded.updated_at_ms",
                params![
                    id,
                    user_id,
                    kind,
                    project,
                    title,
                    serde_json::to_string(payload)?,
                    now_ms() as i64
                ],
            )
            .map_err(sql_error)?;
        Ok(())
    }

    pub fn conversations(&self, user_id: &str, kind: &str) -> Result<Vec<Value>> {
        let connection = self.connection.lock().expect("store lock poisoned");
        let mut statement = connection
            .prepare(
                "SELECT payload_json FROM conversations WHERE user_id=?1 AND kind=?2
                 ORDER BY updated_at_ms,id",
            )
            .map_err(sql_error)?;
        let rows = statement
            .query_map(params![user_id, kind], |row| row.get::<_, String>(0))
            .map_err(sql_error)?;
        let mut values = Vec::new();
        for row in rows {
            values.push(serde_json::from_str(&row.map_err(sql_error)?)?);
        }
        Ok(values)
    }

    pub fn save_session(&self, id: &SessionId, tree: &Value, status: &str) -> Result<()> {
        let now = now_ms() as i64;
        self.connection
            .lock()
            .expect("store lock poisoned")
            .execute(
                "INSERT INTO sessions(id,tree_json,status,created_at_ms,updated_at_ms)
                 VALUES(?1,?2,?3,?4,?4)
                 ON CONFLICT(id) DO UPDATE SET tree_json=excluded.tree_json,
                    status=excluded.status,updated_at_ms=excluded.updated_at_ms",
                params![id.as_str(), serde_json::to_string(tree)?, status, now],
            )
            .map_err(sql_error)?;
        Ok(())
    }

    pub fn session(&self, id: &SessionId) -> Result<Option<StoredSession>> {
        let record: Option<(String, String)> = self
            .connection
            .lock()
            .expect("store lock poisoned")
            .query_row(
                "SELECT tree_json,status FROM sessions WHERE id=?1",
                [id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(sql_error)?;
        record
            .map(|(payload, status)| {
                Ok(StoredSession {
                    payload: serde_json::from_str(&payload)?,
                    status,
                })
            })
            .transpose()
    }

    pub fn append_event(&self, frame: &EventFrame) -> Result<()> {
        self.flush_events()?;
        self.connection
            .lock()
            .expect("store lock poisoned")
            .execute(
                "INSERT INTO events(session_id,seq,frame_json) VALUES(?1,?2,?3)
                 ON CONFLICT(session_id,seq) DO UPDATE SET frame_json=excluded.frame_json",
                params![
                    frame.session_id.as_str(),
                    frame.seq as i64,
                    serde_json::to_string(frame)?
                ],
            )
            .map_err(sql_error)?;
        Ok(())
    }

    pub fn append_event_async(&self, frame: EventFrame) {
        self.writer.append_event_async(frame);
    }

    pub fn flush_events(&self) -> Result<()> {
        self.writer.flush_events()
    }

    pub fn events_after(&self, session: &SessionId, after_seq: u64) -> Result<Vec<EventFrame>> {
        self.flush_events()?;
        let connection = self.connection.lock().expect("store lock poisoned");
        let mut statement = connection
            .prepare("SELECT frame_json FROM events WHERE session_id=?1 AND seq>?2 ORDER BY seq")
            .map_err(sql_error)?;
        let rows = statement
            .query_map(params![session.as_str(), after_seq as i64], |row| {
                row.get::<_, String>(0)
            })
            .map_err(sql_error)?;
        let mut events = Vec::new();
        for row in rows {
            events.push(serde_json::from_str(&row.map_err(sql_error)?)?);
        }
        Ok(events)
    }

    pub fn last_event_sequence(&self, session: &SessionId) -> Result<u64> {
        self.flush_events()?;
        self.connection.lock().expect("store lock poisoned")
            .query_row("SELECT COALESCE(MAX(seq),0) FROM events WHERE session_id=?1", params![session.as_str()], |row| row.get::<_, i64>(0))
            .map(|sequence| sequence.max(0) as u64)
            .map_err(sql_error)
    }

    pub fn set_credential_ref(
        &self,
        user_id: &str,
        provider: &str,
        reference: &SecretRef,
        last4: &str,
    ) -> Result<()> {
        self.connection
            .lock()
            .expect("store lock poisoned")
            .execute(
                "INSERT INTO credential_refs(user_id,provider,secret_ref,last4,updated_at_ms)
                 VALUES(?1,?2,?3,?4,?5)
                 ON CONFLICT(user_id,provider) DO UPDATE SET secret_ref=excluded.secret_ref,
                    last4=excluded.last4,updated_at_ms=excluded.updated_at_ms",
                params![user_id, provider, reference.account, last4, now_ms() as i64],
            )
            .map_err(sql_error)?;
        Ok(())
    }

    /// Remember one rule the user approved permanently, scoped to a workspace.
    ///
    /// Scoping by workspace is the point: "always allow `npm run build *`" is a
    /// statement about *this* project's tooling, and silently applying it to
    /// every other project the user opens would grant more than they said.
    pub fn save_permission_grant(&self, workspace: &str, kind: &str, pattern: &str) -> Result<()> {
        if workspace.trim().is_empty() || pattern.trim().is_empty() {
            return Err(ZaalisError::invalid("règle de permission incomplète"));
        }
        self.connection
            .lock()
            .expect("store lock poisoned")
            .execute(
                "INSERT INTO permission_grants(workspace,kind,pattern,created_at_ms)
                 VALUES(?1,?2,?3,?4)
                 ON CONFLICT(workspace,kind,pattern) DO NOTHING",
                params![workspace, kind, pattern, now_ms() as i64],
            )
            .map_err(sql_error)?;
        Ok(())
    }

    /// Every rule approved permanently for a workspace, oldest first.
    pub fn permission_grants(&self, workspace: &str) -> Result<Vec<(String, String)>> {
        let connection = self.connection.lock().expect("store lock poisoned");
        let mut statement = connection
            .prepare(
                "SELECT kind,pattern FROM permission_grants WHERE workspace=?1
                 ORDER BY created_at_ms,kind,pattern",
            )
            .map_err(sql_error)?;
        let rows = statement
            .query_map([workspace], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(sql_error)?;
        let mut grants = Vec::new();
        for row in rows {
            grants.push(row.map_err(sql_error)?);
        }
        Ok(grants)
    }

    /// Withdraw one rule. A permission the user cannot take back is a trap.
    pub fn forget_permission_grant(
        &self,
        workspace: &str,
        kind: &str,
        pattern: &str,
    ) -> Result<bool> {
        let removed = self
            .connection
            .lock()
            .expect("store lock poisoned")
            .execute(
                "DELETE FROM permission_grants WHERE workspace=?1 AND kind=?2 AND pattern=?3",
                params![workspace, kind, pattern],
            )
            .map_err(sql_error)?;
        Ok(removed > 0)
    }

    pub(crate) fn file_imported(&self, path: &str, sha256: &str) -> Result<bool> {
        let found: Option<i64> = self
            .connection
            .lock()
            .expect("store lock poisoned")
            .query_row(
                "SELECT 1 FROM migration_files WHERE path=?1 AND sha256=?2",
                params![path, sha256],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_error)?;
        Ok(found.is_some())
    }

    pub(crate) fn mark_file_imported(&self, path: &str, sha256: &str) -> Result<()> {
        self.connection
            .lock()
            .expect("store lock poisoned")
            .execute(
                "INSERT INTO migration_files(path,sha256,imported_at_ms) VALUES(?1,?2,?3)
                 ON CONFLICT(path) DO UPDATE SET sha256=excluded.sha256,
                    imported_at_ms=excluded.imported_at_ms",
                params![path, sha256, now_ms() as i64],
            )
            .map_err(sql_error)?;
        Ok(())
    }

    pub fn immediate_transaction<T>(
        &self,
        operation: impl FnOnce(&Connection) -> Result<T>,
    ) -> Result<T> {
        let mut connection = self.connection.lock().expect("store lock poisoned");
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql_error)?;
        let result = operation(&transaction)?;
        transaction.commit().map_err(sql_error)?;
        Ok(result)
    }

    pub fn save_swarm_meta(
        &self,
        session_id: &SessionId,
        title: &str,
        goal: Option<&SwarmGoal>,
        status: &str,
    ) -> Result<()> {
        let goal_json = goal.map(serde_json::to_string).transpose()?;
        self.connection
            .lock()
            .expect("store lock poisoned")
            .execute(
                "INSERT INTO swarm_meta(session_id, title, goal_json, status, updated_at_ms)
                 VALUES(?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(session_id) DO UPDATE SET
                   title=excluded.title,
                   goal_json=excluded.goal_json,
                   status=excluded.status,
                   updated_at_ms=excluded.updated_at_ms",
                params![session_id.as_str(), title, goal_json, status, now_ms() as i64],
            )
            .map_err(sql_error)?;
        Ok(())
    }

    pub fn upsert_swarm_thread(&self, session_id: &SessionId, thread: &SwarmThread) -> Result<()> {
        let status = enum_to_string(&thread.status)?;
        let task_ids_json = serde_json::to_string(&thread.task_ids)?;
        self.connection
            .lock()
            .expect("store lock poisoned")
            .execute(
                "INSERT INTO swarm_threads(
                   id, session_id, title, description, status, task_ids_json, created_at_ms, updated_at_ms
                 ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET
                   session_id=excluded.session_id,
                   title=excluded.title,
                   description=excluded.description,
                   status=excluded.status,
                   task_ids_json=excluded.task_ids_json,
                   updated_at_ms=excluded.updated_at_ms",
                params![
                    thread.id.as_str(),
                    session_id.as_str(),
                    thread.title,
                    thread.description,
                    status,
                    task_ids_json,
                    thread.created_at_ms as i64,
                    thread.updated_at_ms as i64,
                ],
            )
            .map_err(sql_error)?;
        Ok(())
    }

    pub fn upsert_swarm_task(&self, session_id: &SessionId, task: &SwarmTask) -> Result<()> {
        let status = enum_to_string(&task.status)?;
        let depends_on_json = serde_json::to_string(&task.depends_on)?;
        let files_owned_json = serde_json::to_string(&task.files_owned)?;
        let artifact_refs_json = serde_json::to_string(&task.artifact_refs)?;
        self.connection
            .lock()
            .expect("store lock poisoned")
            .execute(
                "INSERT INTO swarm_tasks(
                   id, session_id, thread_id, title, description, acceptance_criteria,
                   assignee, reviewer, status, depends_on_json, files_owned_json,
                   artifact_refs_json, version, created_at_ms, updated_at_ms
                 ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
                 ON CONFLICT(id) DO UPDATE SET
                   session_id=excluded.session_id,
                   thread_id=excluded.thread_id,
                   title=excluded.title,
                   description=excluded.description,
                   acceptance_criteria=excluded.acceptance_criteria,
                   assignee=excluded.assignee,
                   reviewer=excluded.reviewer,
                   status=excluded.status,
                   depends_on_json=excluded.depends_on_json,
                   files_owned_json=excluded.files_owned_json,
                   artifact_refs_json=excluded.artifact_refs_json,
                   version=excluded.version,
                   updated_at_ms=excluded.updated_at_ms",
                params![
                    task.id.as_str(),
                    session_id.as_str(),
                    task.thread_id.as_str(),
                    task.title,
                    task.description,
                    task.acceptance_criteria,
                    task.assignee.as_ref().map(RosterName::as_str),
                    task.reviewer.as_ref().map(RosterName::as_str),
                    status,
                    depends_on_json,
                    files_owned_json,
                    artifact_refs_json,
                    task.version as i64,
                    task.created_at_ms as i64,
                    task.updated_at_ms as i64,
                ],
            )
            .map_err(sql_error)?;
        Ok(())
    }

    pub fn claim_task_cas(
        &self,
        session_id: &SessionId,
        task_id: &TaskId,
        expected_version: u64,
        assignee: &RosterName,
        next_status: TaskStatus,
    ) -> Result<SwarmTask> {
        let next_status_str = enum_to_string(&next_status)?;
        let updated_at = now_ms() as i64;
        self.immediate_transaction(|tx| {
            let updated = tx
                .execute(
                    "UPDATE swarm_tasks
                     SET assignee=?1, status=?2, version=version+1, updated_at_ms=?3
                     WHERE session_id=?4 AND id=?5 AND version=?6",
                    params![
                        assignee.as_str(),
                        next_status_str,
                        updated_at,
                        session_id.as_str(),
                        task_id.as_str(),
                        expected_version as i64,
                    ],
                )
                .map_err(sql_error)?;
            if updated == 0 {
                let actual_version: Option<i64> = tx
                    .query_row(
                        "SELECT version FROM swarm_tasks WHERE session_id=?1 AND id=?2",
                        params![session_id.as_str(), task_id.as_str()],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(sql_error)?;
                return match actual_version {
                    Some(actual) => Err(ZaalisError::invalid(format!(
                        "task {task_id} version conflict: expected {expected_version}, actual {actual}"
                    ))),
                    None => Err(ZaalisError::not_found(format!(
                        "task {task_id} not found in session {session_id}"
                    ))),
                };
            }
            read_swarm_task(tx, session_id, task_id)
        })
    }

    pub fn append_board_post(&self, session_id: &SessionId, post: &BoardPost) -> Result<BoardPost> {
        let kind = enum_to_string(&post.kind)?;
        let mentions_json = serde_json::to_string(&post.mentions)?;
        let artifacts_json = serde_json::to_string(&post.artifacts)?;
        self.immediate_transaction(|tx| {
            let assigned_seq = if post.seq == 0 {
                let max_seq: i64 = tx
                    .query_row(
                        "SELECT COALESCE(MAX(seq), 0) FROM board_posts WHERE session_id=?1",
                        params![session_id.as_str()],
                        |row| row.get(0),
                    )
                    .map_err(sql_error)?;
                (max_seq.max(0) as u64) + 1
            } else {
                post.seq
            };
            tx.execute(
                "INSERT INTO board_posts(
                   id, session_id, seq, author, kind, mentions_json, thread_id,
                   task_id, body, artifacts_json, ts_ms
                 ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    post.id.as_str(),
                    session_id.as_str(),
                    assigned_seq as i64,
                    post.author.as_str(),
                    kind,
                    mentions_json,
                    post.thread_id.as_ref().map(ThreadId::as_str),
                    post.task_id.as_ref().map(TaskId::as_str),
                    post.body,
                    artifacts_json,
                    post.ts_ms as i64,
                ],
            )
            .map_err(sql_error)?;
            let mut stored = post.clone();
            stored.seq = assigned_seq;
            Ok(stored)
        })
    }

    pub fn board_posts_after(
        &self,
        session_id: &SessionId,
        after_seq: u64,
    ) -> Result<Vec<BoardPost>> {
        let connection = self.connection.lock().expect("store lock poisoned");
        read_board_posts(&connection, session_id, after_seq)
    }

    pub fn set_agent_cursor(
        &self,
        session_id: &SessionId,
        agent_id: &AgentId,
        last_read_board_seq: u64,
    ) -> Result<()> {
        self.connection
            .lock()
            .expect("store lock poisoned")
            .execute(
                "INSERT INTO agent_cursors(session_id, agent_id, last_read_board_seq, updated_at_ms)
                 VALUES(?1, ?2, ?3, ?4)
                 ON CONFLICT(session_id, agent_id) DO UPDATE SET
                   last_read_board_seq=excluded.last_read_board_seq,
                   updated_at_ms=excluded.updated_at_ms",
                params![
                    session_id.as_str(),
                    agent_id.as_str(),
                    last_read_board_seq as i64,
                    now_ms() as i64,
                ],
            )
            .map_err(sql_error)?;
        Ok(())
    }

    pub fn load_swarm_state(&self, session_id: &SessionId) -> Result<SwarmSnapshot> {
        let connection = self.connection.lock().expect("store lock poisoned");
        let meta: Option<(String, Option<String>)> = connection
            .query_row(
                "SELECT title, goal_json FROM swarm_meta WHERE session_id=?1",
                [session_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(sql_error)?;
        let (title, goal) = match meta {
            Some((title, goal_json)) => {
                let goal = goal_json
                    .map(|raw| serde_json::from_str::<SwarmGoal>(&raw))
                    .transpose()?;
                (title, goal)
            }
            None => (String::new(), None),
        };

        let threads = read_swarm_threads(&connection, session_id)?;
        let tasks = read_swarm_tasks(&connection, session_id)?;
        let posts = read_board_posts(&connection, session_id, 0)?;
        let cursors = read_agent_cursors(&connection, session_id)?;

        Ok(SwarmSnapshot {
            title,
            goal,
            threads,
            tasks,
            posts,
            cursors,
        })
    }
}

fn enum_to_string<T: serde::Serialize>(value: &T) -> Result<String> {
    match serde_json::to_value(value)? {
        Value::String(s) => Ok(s),
        other => Ok(other.to_string()),
    }
}

fn enum_from_str<T: serde::de::DeserializeOwned>(raw: &str) -> Result<T> {
    serde_json::from_value(Value::String(raw.to_owned())).map_err(Into::into)
}

fn read_swarm_threads(connection: &Connection, session_id: &SessionId) -> Result<Vec<SwarmThread>> {
    let mut stmt = connection
        .prepare(
            "SELECT id, title, description, status, task_ids_json, created_at_ms, updated_at_ms
             FROM swarm_threads WHERE session_id=?1 ORDER BY created_at_ms ASC, id ASC",
        )
        .map_err(sql_error)?;
    let rows = stmt
        .query_map([session_id.as_str()], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, i64>(5)?,
                row.get::<_, i64>(6)?,
            ))
        })
        .map_err(sql_error)?;
    let mut threads = Vec::new();
    for row in rows {
        let (id, title, description, status, task_ids_json, created_at_ms, updated_at_ms) =
            row.map_err(sql_error)?;
        threads.push(SwarmThread {
            id: ThreadId::from_raw(id),
            title,
            description,
            status: enum_from_str::<ThreadStatus>(&status)?,
            task_ids: serde_json::from_str(&task_ids_json)?,
            created_at_ms: created_at_ms.max(0) as u64,
            updated_at_ms: updated_at_ms.max(0) as u64,
        });
    }
    Ok(threads)
}

type RawTaskRow = (
    String,
    String,
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    String,
    String,
    String,
    String,
    i64,
    i64,
    i64,
);

fn parse_swarm_task_row(row: RawTaskRow) -> Result<SwarmTask> {
    let (
        id,
        thread_id,
        title,
        description,
        acceptance_criteria,
        assignee,
        reviewer,
        status,
        depends_on_json,
        files_owned_json,
        artifact_refs_json,
        version,
        created_at_ms,
        updated_at_ms,
    ) = row;
    Ok(SwarmTask {
        id: TaskId::from_raw(id),
        thread_id: ThreadId::from_raw(thread_id),
        title,
        description,
        acceptance_criteria,
        assignee: assignee.map(RosterName::from),
        reviewer: reviewer.map(RosterName::from),
        status: enum_from_str::<TaskStatus>(&status)?,
        depends_on: serde_json::from_str(&depends_on_json)?,
        files_owned: serde_json::from_str(&files_owned_json)?,
        artifact_refs: serde_json::from_str(&artifact_refs_json)?,
        version: version.max(0) as u64,
        created_at_ms: created_at_ms.max(0) as u64,
        updated_at_ms: updated_at_ms.max(0) as u64,
    })
}

fn read_raw_task_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawTaskRow> {
    Ok((
        row.get(0)?,
        row.get(1)?,
        row.get(2)?,
        row.get(3)?,
        row.get(4)?,
        row.get(5)?,
        row.get(6)?,
        row.get(7)?,
        row.get(8)?,
        row.get(9)?,
        row.get(10)?,
        row.get(11)?,
        row.get(12)?,
        row.get(13)?,
    ))
}

fn read_swarm_task(
    connection: &Connection,
    session_id: &SessionId,
    task_id: &TaskId,
) -> Result<SwarmTask> {
    let raw = connection
        .query_row(
            "SELECT id, thread_id, title, description, acceptance_criteria, assignee, reviewer,
                    status, depends_on_json, files_owned_json, artifact_refs_json, version,
                    created_at_ms, updated_at_ms
             FROM swarm_tasks WHERE session_id=?1 AND id=?2",
            params![session_id.as_str(), task_id.as_str()],
            read_raw_task_row,
        )
        .map_err(sql_error)?;
    parse_swarm_task_row(raw)
}

fn read_swarm_tasks(connection: &Connection, session_id: &SessionId) -> Result<Vec<SwarmTask>> {
    let mut stmt = connection
        .prepare(
            "SELECT id, thread_id, title, description, acceptance_criteria, assignee, reviewer,
                    status, depends_on_json, files_owned_json, artifact_refs_json, version,
                    created_at_ms, updated_at_ms
             FROM swarm_tasks WHERE session_id=?1 ORDER BY created_at_ms ASC, id ASC",
        )
        .map_err(sql_error)?;
    let rows = stmt
        .query_map([session_id.as_str()], read_raw_task_row)
        .map_err(sql_error)?;
    let mut tasks = Vec::new();
    for row in rows {
        tasks.push(parse_swarm_task_row(row.map_err(sql_error)?)?);
    }
    Ok(tasks)
}

fn read_board_posts(
    connection: &Connection,
    session_id: &SessionId,
    after_seq: u64,
) -> Result<Vec<BoardPost>> {
    let mut stmt = connection
        .prepare(
            "SELECT id, seq, author, kind, mentions_json, thread_id, task_id, body, artifacts_json, ts_ms
             FROM board_posts WHERE session_id=?1 AND seq>?2 ORDER BY seq ASC",
        )
        .map_err(sql_error)?;
    let rows = stmt
        .query_map(params![session_id.as_str(), after_seq as i64], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, String>(8)?,
                row.get::<_, i64>(9)?,
            ))
        })
        .map_err(sql_error)?;
    let mut posts = Vec::new();
    for row in rows {
        let (id, seq, author, kind, mentions_json, thread_id, task_id, body, artifacts_json, ts_ms) =
            row.map_err(sql_error)?;
        posts.push(BoardPost {
            id: BoardPostId::from_raw(id),
            seq: seq.max(0) as u64,
            author: RosterName::from(author),
            kind: enum_from_str::<PostKind>(&kind)?,
            mentions: serde_json::from_str::<Vec<MentionTarget>>(&mentions_json)?,
            thread_id: thread_id.map(ThreadId::from_raw),
            task_id: task_id.map(TaskId::from_raw),
            body,
            artifacts: serde_json::from_str::<Vec<ArtifactRef>>(&artifacts_json)?,
            ts_ms: ts_ms.max(0) as u64,
        });
    }
    Ok(posts)
}

fn read_agent_cursors(
    connection: &Connection,
    session_id: &SessionId,
) -> Result<BTreeMap<AgentId, u64>> {
    let mut stmt = connection
        .prepare(
            "SELECT agent_id, last_read_board_seq FROM agent_cursors WHERE session_id=?1",
        )
        .map_err(sql_error)?;
    let rows = stmt
        .query_map([session_id.as_str()], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })
        .map_err(sql_error)?;
    let mut cursors = BTreeMap::new();
    for row in rows {
        let (agent_id, seq) = row.map_err(sql_error)?;
        cursors.insert(AgentId::from_raw(agent_id), seq.max(0) as u64);
    }
    Ok(cursors)
}

fn migrate(connection: &Connection) -> Result<()> {
    let version: i64 = connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(sql_error)?;
    if version > SCHEMA_VERSION {
        return Err(ZaalisError::config(format!(
            "base créée par une version plus récente ({version})"
        )));
    }
    if version == 0 {
        connection
            .execute_batch(
                "BEGIN IMMEDIATE;
                 CREATE TABLE users(
                   id TEXT PRIMARY KEY, profile_json TEXT NOT NULL,
                   created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE conversations(
                   id TEXT NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL,
                   project TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '',
                   payload_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL,
                   PRIMARY KEY(id,user_id,kind));
                 CREATE INDEX conversations_user_kind ON conversations(user_id,kind,updated_at_ms);
                 CREATE TABLE sessions(
                   id TEXT PRIMARY KEY, tree_json TEXT NOT NULL, status TEXT NOT NULL,
                   created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE events(
                   session_id TEXT NOT NULL, seq INTEGER NOT NULL, frame_json TEXT NOT NULL,
                   PRIMARY KEY(session_id,seq),
                   FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE);
                 CREATE TABLE credential_refs(
                   user_id TEXT NOT NULL, provider TEXT NOT NULL, secret_ref TEXT NOT NULL,
                   last4 TEXT NOT NULL DEFAULT '', updated_at_ms INTEGER NOT NULL,
                   PRIMARY KEY(user_id,provider));
                 CREATE TABLE permission_grants(
                   workspace TEXT NOT NULL, kind TEXT NOT NULL, pattern TEXT NOT NULL,
                   created_at_ms INTEGER NOT NULL, PRIMARY KEY(workspace,kind,pattern));
                 CREATE TABLE migration_files(
                   path TEXT PRIMARY KEY, sha256 TEXT NOT NULL, imported_at_ms INTEGER NOT NULL);
                 PRAGMA user_version=1;
                 COMMIT;",
            )
            .map_err(sql_error)?;
    }
    if version < 2 {
        connection.execute_batch("BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS usage_calls(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,provider TEXT NOT NULL,model TEXT NOT NULL,started_ms INTEGER NOT NULL,status TEXT NOT NULL,measured INTEGER NOT NULL,input INTEGER NOT NULL,output INTEGER NOT NULL,cached INTEGER NOT NULL,reasoning INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS usage_period ON usage_calls(started_ms); PRAGMA user_version=2; COMMIT;").map_err(sql_error)?;
    }
    if version < 3 {
        connection
            .execute_batch(
                "BEGIN IMMEDIATE;
                 CREATE TABLE IF NOT EXISTS swarm_meta(
                   session_id TEXT PRIMARY KEY,
                   title TEXT NOT NULL DEFAULT '',
                   goal_json TEXT,
                   status TEXT NOT NULL DEFAULT 'active',
                   updated_at_ms INTEGER NOT NULL,
                   FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE);
                 CREATE TABLE IF NOT EXISTS swarm_threads(
                   id TEXT PRIMARY KEY,
                   session_id TEXT NOT NULL,
                   title TEXT NOT NULL,
                   description TEXT NOT NULL DEFAULT '',
                   status TEXT NOT NULL,
                   task_ids_json TEXT NOT NULL DEFAULT '[]',
                   created_at_ms INTEGER NOT NULL,
                   updated_at_ms INTEGER NOT NULL,
                   FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE);
                 CREATE INDEX IF NOT EXISTS swarm_threads_session ON swarm_threads(session_id, created_at_ms, id);
                 CREATE TABLE IF NOT EXISTS swarm_tasks(
                   id TEXT PRIMARY KEY,
                   session_id TEXT NOT NULL,
                   thread_id TEXT NOT NULL,
                   title TEXT NOT NULL,
                   description TEXT NOT NULL DEFAULT '',
                   acceptance_criteria TEXT NOT NULL DEFAULT '',
                   assignee TEXT,
                   reviewer TEXT,
                   status TEXT NOT NULL,
                   depends_on_json TEXT NOT NULL DEFAULT '[]',
                   files_owned_json TEXT NOT NULL DEFAULT '[]',
                   artifact_refs_json TEXT NOT NULL DEFAULT '[]',
                   version INTEGER NOT NULL DEFAULT 1,
                   created_at_ms INTEGER NOT NULL,
                   updated_at_ms INTEGER NOT NULL,
                   FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE);
                 CREATE INDEX IF NOT EXISTS swarm_tasks_session ON swarm_tasks(session_id, created_at_ms, id);
                 CREATE TABLE IF NOT EXISTS board_posts(
                   id TEXT PRIMARY KEY,
                   session_id TEXT NOT NULL,
                   seq INTEGER NOT NULL,
                   author TEXT NOT NULL,
                   kind TEXT NOT NULL,
                   mentions_json TEXT NOT NULL DEFAULT '[]',
                   thread_id TEXT,
                   task_id TEXT,
                   body TEXT NOT NULL,
                   artifacts_json TEXT NOT NULL DEFAULT '[]',
                   ts_ms INTEGER NOT NULL,
                   FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
                   UNIQUE(session_id, seq));
                 CREATE INDEX IF NOT EXISTS board_posts_session_seq ON board_posts(session_id, seq);
                 CREATE TABLE IF NOT EXISTS agent_cursors(
                   session_id TEXT NOT NULL,
                   agent_id TEXT NOT NULL,
                   last_read_board_seq INTEGER NOT NULL DEFAULT 0,
                   updated_at_ms INTEGER NOT NULL,
                   PRIMARY KEY(session_id, agent_id),
                   FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE);
                 PRAGMA user_version=3;
                 COMMIT;",
            )
            .map_err(sql_error)?;
    }
    Ok(())
}

fn is_delta_event(frame: &EventFrame) -> bool {
    matches!(
        frame.event,
        Event::TextDelta { .. } | Event::ReasoningDelta { .. }
    )
}

fn flush_frames(connection: &Mutex<Connection>, frames: &[EventFrame]) -> Result<()> {
    if frames.is_empty() {
        return Ok(());
    }
    let mut conn = connection.lock().expect("store lock poisoned");
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql_error)?;
    {
        let mut stmt = tx
            .prepare_cached(
                "INSERT INTO events(session_id,seq,frame_json) VALUES(?1,?2,?3)
                 ON CONFLICT(session_id,seq) DO UPDATE SET frame_json=excluded.frame_json",
            )
            .map_err(sql_error)?;
        for frame in frames {
            stmt.execute(params![
                frame.session_id.as_str(),
                frame.seq as i64,
                serde_json::to_string(frame)?
            ])
            .map_err(sql_error)?;
        }
    }
    tx.commit().map_err(sql_error)?;
    Ok(())
}

fn flush_batch(
    connection: &Mutex<Connection>,
    batch: &mut Vec<EventFrame>,
    batch_started: &mut Option<Instant>,
    pending_error: &mut Option<ZaalisError>,
) -> Result<()> {
    *batch_started = None;
    let res = if batch.is_empty() {
        Ok(())
    } else {
        let write_res = flush_frames(connection, batch);
        batch.clear();
        write_res
    };
    match (pending_error.take(), res) {
        (Some(prev), Ok(())) => Err(prev),
        (_, Err(err)) => Err(err),
        (None, Ok(())) => Ok(()),
    }
}

fn run_writer(rx: mpsc::Receiver<WriterMsg>, connection: Arc<Mutex<Connection>>) {
    let mut batch: Vec<EventFrame> = Vec::with_capacity(EVENT_BATCH_SIZE);
    let mut batch_started: Option<Instant> = None;
    let mut pending_error: Option<ZaalisError> = None;

    loop {
        if batch.is_empty() {
            let Ok(msg) = rx.recv() else {
                break;
            };
            match msg {
                WriterMsg::Event(frame) => {
                    let is_delta = is_delta_event(&frame);
                    batch.push(frame);
                    if is_delta {
                        batch_started = Some(Instant::now());
                    } else if let Err(err) = flush_batch(
                        &connection,
                        &mut batch,
                        &mut batch_started,
                        &mut pending_error,
                    ) {
                        pending_error = Some(err);
                    }
                }
                WriterMsg::Flush(reply) => {
                    let res = flush_batch(
                        &connection,
                        &mut batch,
                        &mut batch_started,
                        &mut pending_error,
                    );
                    let _ = reply.send(res);
                }
                WriterMsg::Shutdown => break,
            }
        } else {
            let elapsed = batch_started.map_or(Duration::ZERO, |start| start.elapsed());
            let remaining = EVENT_BATCH_WINDOW.saturating_sub(elapsed);
            if remaining.is_zero() {
                if let Err(err) = flush_batch(
                    &connection,
                    &mut batch,
                    &mut batch_started,
                    &mut pending_error,
                ) {
                    pending_error = Some(err);
                }
                continue;
            }
            match rx.recv_timeout(remaining) {
                Ok(WriterMsg::Event(frame)) => {
                    let is_delta = is_delta_event(&frame);
                    batch.push(frame);
                    if !is_delta
                        || batch.len() >= EVENT_BATCH_SIZE
                        || batch_started.is_some_and(|start| start.elapsed() >= EVENT_BATCH_WINDOW)
                    {
                        if let Err(err) = flush_batch(
                            &connection,
                            &mut batch,
                            &mut batch_started,
                            &mut pending_error,
                        ) {
                            pending_error = Some(err);
                        }
                    }
                }
                Ok(WriterMsg::Flush(reply)) => {
                    let res = flush_batch(
                        &connection,
                        &mut batch,
                        &mut batch_started,
                        &mut pending_error,
                    );
                    let _ = reply.send(res);
                }
                Ok(WriterMsg::Shutdown) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    let _ = flush_batch(
                        &connection,
                        &mut batch,
                        &mut batch_started,
                        &mut pending_error,
                    );
                    break;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if let Err(err) = flush_batch(
                        &connection,
                        &mut batch,
                        &mut batch_started,
                        &mut pending_error,
                    ) {
                        pending_error = Some(err);
                    }
                }
            }
        }
    }
}

pub(crate) fn sql_error(error: rusqlite::Error) -> ZaalisError {
    ZaalisError::io(format!("SQLite : {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;
    use zaalis_core::{SegmentId, SessionId};

    #[test]
    fn database_uses_wal_and_migrations_are_repeatable() {
        let dir = TempDir::new().expect("tempdir");
        let path = dir.path().join("zaalis.db");
        let store = Store::open(&path).expect("open");
        assert_eq!(store.journal_mode().expect("mode").to_lowercase(), "wal");
        assert_eq!(store.synchronous_mode().expect("synchronous"), 1);
        assert_eq!(store.schema_version().expect("version"), SCHEMA_VERSION);
        drop(store);
        assert_eq!(
            Store::open(path).expect("reopen").schema_version().unwrap(),
            SCHEMA_VERSION
        );
    }

    #[test]
    fn users_and_conversations_upsert_without_duplicates() {
        let dir = TempDir::new().expect("tempdir");
        let store = Store::open(dir.path().join("db.sqlite")).expect("store");
        store
            .upsert_user("u1", &serde_json::json!({"name":"A"}))
            .unwrap();
        store
            .upsert_user("u1", &serde_json::json!({"name":"B"}))
            .unwrap();
        assert_eq!(store.user("u1").unwrap().unwrap()["name"], "B");
        store
            .upsert_conversation(
                "c1",
                "u1",
                "chat",
                &serde_json::json!({"id":"c1","title":"old"}),
            )
            .unwrap();
        store
            .upsert_conversation(
                "c1",
                "u1",
                "chat",
                &serde_json::json!({"id":"c1","title":"new"}),
            )
            .unwrap();
        let conversations = store.conversations("u1", "chat").unwrap();
        assert_eq!(conversations.len(), 1);
        assert_eq!(conversations[0]["title"], "new");
    }

    #[test]
    fn permission_grants_survive_a_restart_and_stay_scoped_to_their_workspace() {
        let dir = TempDir::new().expect("tempdir");
        let path = dir.path().join("db.sqlite");
        let store = Store::open(&path).expect("store");
        store
            .save_permission_grant("C:/projets/a", "Exec", "npm run build *")
            .unwrap();
        // Repeating an approval must not pile up duplicate rows.
        store
            .save_permission_grant("C:/projets/a", "Exec", "npm run build *")
            .unwrap();
        store
            .save_permission_grant("C:/projets/b", "Exec", "cargo test *")
            .unwrap();
        drop(store);

        let store = Store::open(&path).expect("reopen");
        assert_eq!(
            store.permission_grants("C:/projets/a").unwrap(),
            vec![("Exec".to_owned(), "npm run build *".to_owned())]
        );
        // The other project's approval stays over there.
        assert_eq!(store.permission_grants("C:/projets/b").unwrap().len(), 1);
        assert!(store.permission_grants("C:/projets/c").unwrap().is_empty());

        assert!(store
            .forget_permission_grant("C:/projets/a", "Exec", "npm run build *")
            .unwrap());
        assert!(store.permission_grants("C:/projets/a").unwrap().is_empty());
    }

    #[test]
    fn event_log_resumes_after_a_sequence_number() {
        let dir = TempDir::new().expect("tempdir");
        let store = Store::open(dir.path().join("db.sqlite")).expect("store");
        let session = SessionId::from_raw("ses_test");
        store
            .save_session(&session, &serde_json::json!({}), "running")
            .unwrap();
        for seq in 1..=3 {
            store
                .append_event(&EventFrame::new(
                    session.clone(),
                    seq,
                    seq,
                    Event::TextDelta {
                        segment_id: SegmentId::from_raw("seg_1"),
                        text: seq.to_string(),
                    },
                ))
                .unwrap();
        }
        let events = store.events_after(&session, 1).unwrap();
        assert_eq!(
            events.iter().map(|event| event.seq).collect::<Vec<_>>(),
            [2, 3]
        );
    }

    #[test]
    fn database_uses_normal_synchronous_mode() {
        let dir = TempDir::new().expect("tempdir");
        let store = Store::open(dir.path().join("db.sqlite")).expect("store");
        assert_eq!(store.synchronous_mode().expect("synchronous"), 1);
    }

    #[test]
    fn append_event_async_batches_and_preserves_order_under_concurrent_bursts() {
        let dir = TempDir::new().expect("tempdir");
        let path = dir.path().join("db.sqlite");
        let store = Arc::new(Store::open(&path).expect("store"));
        let session = SessionId::from_raw("ses_burst");
        store
            .save_session(&session, &serde_json::json!({}), "running")
            .unwrap();

        // Single-producer burst mixing TextDelta, ReasoningDelta, and structural events
        // across multiple 64-frame batches, read directly via events_after / last_event_sequence.
        for seq in 1..=150u64 {
            let event = if seq % 30 == 0 {
                Event::SegmentCompleted {
                    segment_id: SegmentId::from_raw("seg_1"),
                    duration_ms: Some(seq),
                }
            } else if seq % 2 == 0 {
                Event::ReasoningDelta {
                    segment_id: SegmentId::from_raw("seg_1"),
                    text: format!("r{seq}"),
                }
            } else {
                Event::TextDelta {
                    segment_id: SegmentId::from_raw("seg_1"),
                    text: format!("t{seq}"),
                }
            };
            store.append_event_async(EventFrame::new(session.clone(), seq, seq, event));
        }

        assert_eq!(store.last_event_sequence(&session).unwrap(), 150);
        let events = store.events_after(&session, 0).unwrap();
        assert_eq!(events.len(), 150);
        assert_eq!(
            events.iter().map(|e| e.seq).collect::<Vec<_>>(),
            (1..=150).collect::<Vec<_>>()
        );

        // Concurrent multi-thread burst with explicit flush_events().
        let threads: Vec<_> = (0..4u64)
            .map(|worker| {
                let store = Arc::clone(&store);
                let session = session.clone();
                std::thread::spawn(move || {
                    for offset in 1..=50u64 {
                        let seq = 150 + worker * 50 + offset;
                        let event = if offset % 17 == 0 {
                            Event::SegmentCompleted {
                                segment_id: SegmentId::from_raw(format!("seg_{worker}")),
                                duration_ms: Some(seq),
                            }
                        } else if offset % 3 == 0 {
                            Event::ReasoningDelta {
                                segment_id: SegmentId::from_raw(format!("seg_{worker}")),
                                text: format!("r{seq}"),
                            }
                        } else {
                            Event::TextDelta {
                                segment_id: SegmentId::from_raw(format!("seg_{worker}")),
                                text: format!("t{seq}"),
                            }
                        };
                        store.append_event_async(EventFrame::new(session.clone(), seq, seq, event));
                    }
                })
            })
            .collect();

        for handle in threads {
            handle.join().expect("worker join");
        }

        store.flush_events().expect("flush_events");
        assert_eq!(store.last_event_sequence(&session).unwrap(), 350);
        let all_events = store.events_after(&session, 0).unwrap();
        assert_eq!(
            all_events.iter().map(|e| e.seq).collect::<Vec<_>>(),
            (1..=350).collect::<Vec<_>>()
        );

        // Verify drop flushes remaining buffered deltas cleanly before reopen.
        store.append_event_async(EventFrame::new(
            session.clone(),
            351,
            351,
            Event::TextDelta {
                segment_id: SegmentId::from_raw("seg_drop"),
                text: "tail".into(),
            },
        ));
        drop(store);

        let reopened = Store::open(&path).expect("reopen");
        assert_eq!(reopened.last_event_sequence(&session).unwrap(), 351);
        let tail = reopened.events_after(&session, 350).unwrap();
        assert_eq!(tail.len(), 1);
        assert_eq!(tail[0].seq, 351);
    }

    #[test]
    fn v2_database_migrates_cleanly_to_v3() {
        let dir = TempDir::new().expect("tempdir");
        let path = dir.path().join("legacy_v2.db");
        {
            let conn = Connection::open(&path).expect("open raw sqlite");
            conn.execute_batch(
                "CREATE TABLE sessions(
                   id TEXT PRIMARY KEY, tree_json TEXT NOT NULL, status TEXT NOT NULL,
                   created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE events(
                   session_id TEXT NOT NULL, seq INTEGER NOT NULL, frame_json TEXT NOT NULL,
                   PRIMARY KEY(session_id,seq),
                   FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE);
                 CREATE TABLE usage_calls(
                   id TEXT PRIMARY KEY, session_id TEXT NOT NULL, provider TEXT NOT NULL,
                   model TEXT NOT NULL, started_ms INTEGER NOT NULL, status TEXT NOT NULL,
                   measured INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
                   cached INTEGER NOT NULL, reasoning INTEGER NOT NULL);
                 PRAGMA user_version=2;",
            )
            .expect("seed v2 schema");
        }

        let store = Store::open(&path).expect("migrate v2 -> v3");
        assert_eq!(store.schema_version().expect("version"), 3);

        let conn = store.connection.lock().expect("lock");
        for table in [
            "swarm_meta",
            "swarm_threads",
            "swarm_tasks",
            "board_posts",
            "agent_cursors",
        ] {
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                    [table],
                    |row| row.get(0),
                )
                .expect("query sqlite_master");
            assert_eq!(count, 1, "missing table {table}");
        }
    }

    #[test]
    fn claim_task_cas_succeeds_once_and_rejects_stale_versions() {
        let dir = TempDir::new().expect("tempdir");
        let store = Store::open(dir.path().join("swarm_cas.db")).expect("open");
        let session = SessionId::from_raw("ses_cas");
        store
            .save_session(&session, &serde_json::json!({}), "running")
            .unwrap();

        let thread_id = ThreadId::from_raw("thr_1");
        let task_id = TaskId::from_raw("tsk_1");
        let task = SwarmTask {
            id: task_id.clone(),
            thread_id: thread_id.clone(),
            title: "Implement schema".into(),
            description: "v3 migration".into(),
            acceptance_criteria: "tests pass".into(),
            assignee: None,
            reviewer: Some(RosterName::coordinator()),
            status: TaskStatus::Open,
            depends_on: Vec::new(),
            files_owned: vec!["rust/crates/zaalis-store/src/lib.rs".into()],
            artifact_refs: Vec::new(),
            version: 1,
            created_at_ms: 100,
            updated_at_ms: 100,
        };
        store.upsert_swarm_task(&session, &task).unwrap();

        let worker_a = RosterName::parse("worker-a").unwrap();
        let worker_b = RosterName::parse("worker-b").unwrap();

        let claimed = store
            .claim_task_cas(&session, &task_id, 1, &worker_a, TaskStatus::Claimed)
            .expect("first claim succeeds");
        assert_eq!(claimed.version, 2);
        assert_eq!(claimed.assignee.as_ref(), Some(&worker_a));
        assert_eq!(claimed.status, TaskStatus::Claimed);

        let conflict = store
            .claim_task_cas(&session, &task_id, 1, &worker_b, TaskStatus::Claimed)
            .expect_err("stale version rejected");
        assert_eq!(conflict.code, zaalis_core::ErrorCode::InvalidRequest);

        let missing = store
            .claim_task_cas(
                &session,
                &TaskId::from_raw("tsk_missing"),
                1,
                &worker_b,
                TaskStatus::Claimed,
            )
            .expect_err("missing task rejected");
        assert_eq!(missing.code, zaalis_core::ErrorCode::NotFound);
    }

    #[test]
    fn board_posts_assign_monotonic_seq_and_restore_swarm_state() {
        let dir = TempDir::new().expect("tempdir");
        let store = Store::open(dir.path().join("swarm_board.db")).expect("open");
        let session = SessionId::from_raw("ses_swarm");
        store
            .save_session(&session, &serde_json::json!({}), "running")
            .unwrap();

        let goal = SwarmGoal {
            title: "Ship Phase 1".into(),
            objective: "Domain + SQLite v3".into(),
            updated_at_ms: 500,
        };
        store
            .save_swarm_meta(&session, "Swarm One", Some(&goal), "active")
            .unwrap();

        let thr_id = ThreadId::from_raw("thr_core");
        let tsk_id = TaskId::from_raw("tsk_core");
        let thread = SwarmThread {
            id: thr_id.clone(),
            title: "Core work".into(),
            description: "Build core".into(),
            status: ThreadStatus::Moving,
            task_ids: vec![tsk_id.clone()],
            created_at_ms: 10,
            updated_at_ms: 20,
        };
        store.upsert_swarm_thread(&session, &thread).unwrap();

        let task = SwarmTask {
            id: tsk_id.clone(),
            thread_id: thr_id.clone(),
            title: "Write types".into(),
            description: "Swarm types".into(),
            acceptance_criteria: "cargo test passes".into(),
            assignee: Some(RosterName::parse("worker-1").unwrap()),
            reviewer: Some(RosterName::coordinator()),
            status: TaskStatus::InProgress,
            depends_on: Vec::new(),
            files_owned: vec!["swarm.rs".into()],
            artifact_refs: vec!["art_1".into()],
            version: 1,
            created_at_ms: 15,
            updated_at_ms: 25,
        };
        store.upsert_swarm_task(&session, &task).unwrap();

        let p1 = store
            .append_board_post(
                &session,
                &BoardPost {
                    id: BoardPostId::from_raw("post_1"),
                    seq: 0,
                    author: RosterName::coordinator(),
                    kind: PostKind::Brief,
                    mentions: vec![MentionTarget::All],
                    thread_id: Some(thr_id.clone()),
                    task_id: Some(tsk_id.clone()),
                    body: "Kickoff".into(),
                    artifacts: vec![ArtifactRef {
                        label: "plan".into(),
                        path: Some("PLAN.md".into()),
                        summary: None,
                    }],
                    ts_ms: 100,
                },
            )
            .unwrap();
        let p2 = store
            .append_board_post(
                &session,
                &BoardPost {
                    id: BoardPostId::from_raw("post_2"),
                    seq: 0,
                    author: RosterName::parse("worker-1").unwrap(),
                    kind: PostKind::Progress,
                    mentions: vec![MentionTarget::Member(RosterName::coordinator())],
                    thread_id: Some(thr_id.clone()),
                    task_id: Some(tsk_id.clone()),
                    body: "Working on it".into(),
                    artifacts: Vec::new(),
                    ts_ms: 200,
                },
            )
            .unwrap();
        assert_eq!(p1.seq, 1);
        assert_eq!(p2.seq, 2);

        let after_one = store.board_posts_after(&session, 1).unwrap();
        assert_eq!(after_one, vec![p2.clone()]);

        let agent_id = AgentId::from_raw("agt_worker_1");
        store.set_agent_cursor(&session, &agent_id, 2).unwrap();

        let snapshot = store.load_swarm_state(&session).unwrap();
        assert_eq!(snapshot.title, "Swarm One");
        assert_eq!(snapshot.goal, Some(goal));
        assert_eq!(snapshot.threads, vec![thread]);
        assert_eq!(snapshot.tasks, vec![task]);
        assert_eq!(snapshot.posts, vec![p1, p2]);
        assert_eq!(snapshot.cursors.get(&agent_id), Some(&2));
    }
}
