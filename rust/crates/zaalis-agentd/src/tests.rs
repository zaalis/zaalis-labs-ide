use super::*;
use tempfile::TempDir;
use zaalis_protocol::method;

fn request(id: i64, method: &str, params: Value) -> RpcRequest {
    RpcRequest::new(id, method, params)
}

#[tokio::test]
async fn health_create_resume_and_close_are_protocol_complete() {
    let dir = TempDir::new().unwrap();
    let workspace = dir.path().join("workspace");
    let checkpoints = dir.path().join("checkpoints");
    std::fs::create_dir_all(&workspace).unwrap();
    let daemon = Daemon::new(
        empty_provider_pool(),
        Arc::new(Store::open(dir.path().join("state.db")).unwrap()),
        &checkpoints,
    )
    .unwrap();
    let health = daemon.dispatch(request(1, method::HEALTH, json!({}))).await;
    assert!(health.response.is_ok());
    let created = daemon
        .dispatch(request(
            2,
            method::SESSION_CREATE,
            json!({
            "root": workspace, "model":{"provider":"mistral"}, "permission_mode":"read-only"
                }),
        ))
        .await;
    assert!(created.response.is_ok(), "{:?}", created.response.error);
    let id: SessionId =
        serde_json::from_value(created.response.result.unwrap()["session_id"].clone()).unwrap();
    let resumed = daemon
        .dispatch(request(
            3,
            method::SESSION_RESUME,
            json!({"session_id":id,"from_seq":0}),
        ))
        .await;
    assert!(resumed.response.is_ok());
    let closed = daemon
        .dispatch(request(4, method::SESSION_CLOSE, json!({"session_id":id})))
        .await;
    assert!(closed.response.is_ok());
}

#[tokio::test]
async fn unknown_methods_and_invalid_roots_are_structured_errors() {
    let dir = TempDir::new().unwrap();
    let daemon = Daemon::new(
        empty_provider_pool(),
        Arc::new(Store::open(dir.path().join("state.db")).unwrap()),
        dir.path().join("cp"),
    )
    .unwrap();
    let unknown = daemon.dispatch(request(1, "explode", json!({}))).await;
    assert_eq!(
        unknown.response.error.unwrap().code,
        RpcError::METHOD_NOT_FOUND
    );
    let invalid = daemon
        .dispatch(request(
            2,
            method::SESSION_CREATE,
            json!({"root":dir.path().join("missing"),"model":{"provider":"mistral"}}),
        ))
        .await;
    assert!(!invalid.response.is_ok());
}

#[tokio::test]
async fn resume_rehydrates_a_session_after_daemon_restart() {
    let dir = TempDir::new().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let store = Arc::new(Store::open(dir.path().join("state.db")).unwrap());
    let session_id = {
        let daemon = Daemon::new(
            empty_provider_pool(),
            Arc::clone(&store),
            dir.path().join("checkpoints"),
        )
        .unwrap();
        let created = daemon
            .dispatch(request(
                1,
                method::SESSION_CREATE,
                json!({"root":workspace,"model":{"provider":"mistral"}}),
            ))
            .await;
        serde_json::from_value::<SessionId>(
            created.response.result.unwrap()["session_id"].clone(),
        )
        .unwrap()
    };
    let restarted =
        Daemon::new(empty_provider_pool(), store, dir.path().join("checkpoints")).unwrap();
    let resumed = restarted
        .dispatch(request(
            2,
            method::SESSION_RESUME,
            json!({"session_id":session_id,"from_seq":0}),
        ))
        .await;
    assert!(resumed.response.is_ok(), "{:?}", resumed.response.error);
    let inspected = restarted
        .dispatch(request(
            3,
            method::SESSION_INSPECT,
            json!({"session_id":session_id}),
        ))
        .await;
    assert!(inspected.response.is_ok());
}

#[tokio::test]
async fn team_may_spawn_false_clamps_depth_and_seeds_history_on_lead() {
    let dir = TempDir::new().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let store = Arc::new(Store::open(dir.path().join("state.db")).unwrap());
    let daemon = Daemon::new(
        empty_provider_pool(),
        Arc::clone(&store),
        dir.path().join("checkpoints"),
    )
    .unwrap();
    let created = daemon
        .dispatch(request(
            1,
            method::SESSION_CREATE,
            json!({
                "root": workspace,
                "mode": "team",
                "history": [{"role": "user", "content": "historique lead"}],
                "agents": [
                    {
                        "role": {"name": "worker_0", "label": "Worker", "mutating": false},
                        "model": {"provider": "mistral"},
                        "permissions": {"mode": "read-only"},
                        "may_spawn": false
                    },
                    {
                        "role": {"name": "lead", "label": "Lead", "mutating": true},
                        "model": {"provider": "mistral"},
                        "depends_on": ["worker_0"],
                        "may_spawn": true
                    }
                ]
            }),
        ))
        .await;
    assert!(created.response.is_ok(), "{:?}", created.response.error);
    let result = created.response.result.unwrap();
    let session_id: SessionId = serde_json::from_value(result["session_id"].clone()).unwrap();
    let agents: Vec<AgentNode> = serde_json::from_value(result["agents"].clone()).unwrap();
    let worker = agents.iter().find(|a| a.role.name == "worker_0").unwrap();
    let lead = agents.iter().find(|a| a.role.name == "lead").unwrap();
    assert_eq!(worker.budget.max_depth, Some(0));
    assert!(!worker.can_spawn());
    assert!(lead.can_spawn());

    let snapshot = daemon.managed(&session_id).await.unwrap().runtime.snapshot().await;
    assert!(snapshot.histories.get(&worker.id).is_none_or(|h| h.is_empty()));
    assert_eq!(snapshot.histories.get(&lead.id).map(|h| h.len()), Some(1));

    let tools_res = daemon
        .dispatch(request(
            2,
            method::TOOLS_LIST,
            json!({"session_id": session_id, "agent_id": worker.id}),
        ))
        .await;
    assert!(tools_res.response.is_ok(), "{:?}", tools_res.response.error);
    let tools_list: ToolsListResult =
        serde_json::from_value(tools_res.response.result.unwrap()).unwrap();
    assert!(tools_list.tools.iter().all(|tool| !tool.mutating));
    assert!(tools_list.tools.iter().any(|tool| tool.name == "tool_search" && !tool.mutating));
}
