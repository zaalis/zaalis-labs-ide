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
