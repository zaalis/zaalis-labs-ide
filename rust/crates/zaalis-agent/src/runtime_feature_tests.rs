// Included by the scripted runtime fixture to keep feature scenarios separate.
#[tokio::test]
async fn tool_budget_extension_keeps_the_token_ceiling_and_resumes_the_batch() {
    let calls = (0..2).map(|index| TurnEvent::ToolCallCompleted { call: ProviderToolCall {
        id: format!("extension-{index}"), name: "read".into(), arguments: serde_json::json!({"path":"input.txt"}),
    }}).chain(std::iter::once(TurnEvent::Completed { reason: StopReason::ToolUse })).collect();
    let provider = Arc::new(ScriptedProvider::new(ProviderId::Mistral, vec![calls, vec![
        TurnEvent::TextDelta { text: "Lectures terminées".into() }, TurnEvent::Completed { reason: StopReason::EndTurn },
    ]]));
    let f = fixture(SessionRunMode::Chat, vec![provider]);
    let mut root = node(&f.session, ProviderId::Mistral, PermissionMode::ReadOnly);
    root.budget.max_tool_calls = Some(1); root.budget.max_tokens = Some(100_000);
    let id = f.session.add_root(root).await.unwrap();
    let mut events = f.session.subscribe();
    let running = { let session = f.session.clone(); tokio::spawn(async move { session.run_turn("Lis deux fichiers").await }) };
    let frame = next_matching(&mut events, |event| matches!(event, Event::BudgetExhausted { .. })).await;
    let Event::BudgetExhausted { request_id, limit, .. } = frame.event else { unreachable!() };
    assert_eq!(limit, "tool_calls");
    f.session.decide_budget(&request_id, BudgetAnswer { additional_tokens: None, stop: false }).unwrap();
    running.await.unwrap().unwrap();
    let snapshot = f.session.snapshot().await;
    assert_eq!(snapshot.histories.get(&id).unwrap().iter().filter(|m| matches!(m, Message::Tool { is_error: false, .. })).count(), 2);
    let tree = f.session.tree().await;
    assert_eq!(tree.get(&id).unwrap().budget.max_tokens, Some(100_000));
    // "Continue" lifts the limit that was reached, not a small tranche.
    assert_eq!(tree.get(&id).unwrap().budget.max_tool_calls, None);
}

#[tokio::test]
async fn tool_budget_stops_inside_one_batch_without_orphaned_calls() {
    let calls = (0..3).map(|index| TurnEvent::ToolCallCompleted { call: ProviderToolCall {
        id: format!("budget-{index}"), name: "read".into(), arguments: serde_json::json!({"path":"input.txt"}),
    }}).chain(std::iter::once(TurnEvent::Completed { reason: StopReason::ToolUse })).collect();
    let provider = Arc::new(ScriptedProvider::new(ProviderId::Mistral, vec![calls]));
    let f = fixture(SessionRunMode::Chat, vec![provider.clone()]);
    let mut root = node(&f.session, ProviderId::Mistral, PermissionMode::ReadOnly);
    root.budget.max_tool_calls = Some(1);
    let id = f.session.add_root(root).await.unwrap();
    let mut events = f.session.subscribe();
    let running = { let session = f.session.clone(); tokio::spawn(async move { session.run_turn("Lis les trois fichiers").await }) };
    let frame = next_matching(&mut events, |event| matches!(event, Event::BudgetExhausted { .. })).await;
    let Event::BudgetExhausted { request_id, limit, .. } = frame.event else { unreachable!() };
    assert_eq!(limit, "tool_calls");
    f.session.decide_budget(&request_id, BudgetAnswer { additional_tokens: None, stop: true }).unwrap();
    running.await.unwrap().unwrap();
    let snapshot = f.session.snapshot().await;
    let history = snapshot.histories.get(&id).unwrap();
    assert_eq!(history.iter().filter(|m| matches!(m, Message::Tool { is_error: false, .. })).count(), 1);
    assert_eq!(history.iter().filter(|m| matches!(m, Message::Tool { is_error: true, .. })).count(), 2);
    let mut repaired = history.clone(); crate::context::repair_interrupted_tools(&mut repaired);
    assert_eq!(&repaired, history);
    assert_eq!(provider.requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn progress_is_bounded_but_detailed_final_and_model_history_are_complete() {
    let progress = "Lecture é🚀 ".repeat(100);
    let final_answer = "Explication détaillée 🧪 ".repeat(100);
    let provider = Arc::new(ScriptedProvider::new(ProviderId::Mistral, vec![
        vec![TurnEvent::TextDelta { text: progress.clone() }, TurnEvent::ToolCallCompleted {
            call: ProviderToolCall { id: "read-progress".into(), name: "read".into(), arguments: serde_json::json!({"path":"input.txt"}) }
        }, TurnEvent::Completed { reason: StopReason::ToolUse }],
        vec![TurnEvent::TextDelta { text: final_answer.clone() }, TurnEvent::Completed { reason: StopReason::EndTurn }],
    ]));
    let f = fixture(SessionRunMode::Chat, vec![provider.clone()]);
    f.session.add_root(node(&f.session, ProviderId::Mistral, PermissionMode::ReadOnly)).await.unwrap();
    let mut events = f.session.subscribe();
    f.session.run_turn("Lis puis explique longuement").await.unwrap();
    let mut before_tool = String::new(); let mut after_tool = String::new(); let mut tool_seen = false;
    while let Ok(frame) = events.try_recv() {
        match frame.event {
            Event::ToolStarted { .. } => tool_seen = true,
            Event::TextDelta { text, .. } if tool_seen => after_tool.push_str(&text),
            Event::TextDelta { text, .. } => before_tool.push_str(&text),
            _ => {}
        }
    }
    assert_eq!(before_tool.chars().count(), 280);
    assert!(before_tool.ends_with('…'));
    assert_eq!(after_tool, final_answer);
    assert!(provider.requests.lock().unwrap()[1].messages.iter().any(|m| matches!(m, Message::Assistant {text,..} if text == &progress)));
}

#[tokio::test]
async fn clarification_rejects_invalid_answers_then_resumes_same_tool() {
    let provider = Arc::new(ScriptedProvider::new(
        ProviderId::Mistral,
        vec![
            vec![
                TurnEvent::ToolCallCompleted {
                    call: ProviderToolCall {
                        id: "question".into(),
                        name: "request_user_input".into(),
                        arguments: serde_json::json!({"questions":[{"id":"choice","prompt":"Quelle couleur ?","allow_free_text":false,"options":[{"label":"Bleu"},{"label":"Vert"}]}]}),
                    },
                },
                TurnEvent::Completed {
                    reason: StopReason::ToolUse,
                },
            ],
            vec![
                TurnEvent::TextDelta {
                    text: "Choix reçu".into(),
                },
                TurnEvent::Completed {
                    reason: StopReason::EndTurn,
                },
            ],
        ],
    ));
    let f = fixture(SessionRunMode::Chat, vec![provider.clone()]);
    f.session
        .add_root(node(
            &f.session,
            ProviderId::Mistral,
            PermissionMode::ReadOnly,
        ))
        .await
        .unwrap();
    let mut events = f.session.subscribe();
    let running = {
        let session = f.session.clone();
        tokio::spawn(async move { session.run_turn("Demande une couleur").await })
    };
    let event = next_matching(&mut events, |event| {
        matches!(event, Event::ClarificationRequested { .. })
    })
    .await;
    let Event::ClarificationRequested { request_id, .. } = event.event else {
        unreachable!()
    };
    assert!(f
        .session
        .decide_clarification(
            &request_id,
            [("choice".into(), "Rouge".into())].into_iter().collect()
        )
        .is_err());
    f.session
        .decide_clarification(
            &request_id,
            [("choice".into(), "Bleu".into())].into_iter().collect(),
        )
        .unwrap();
    running.await.unwrap().unwrap();
    assert!(provider.requests.lock().unwrap()[1]
        .messages
        .iter()
        .any(|message| matches!(message,Message::Tool {content,..} if content.contains("Bleu"))));
}

#[tokio::test]
async fn background_subagent_settles_before_session_turn_completes() {
    let done = || {
        vec![
            TurnEvent::TextDelta {
                text: "Terminé".into(),
            },
            TurnEvent::Completed {
                reason: StopReason::EndTurn,
            },
        ]
    };
    let provider = Arc::new(ScriptedProvider::new(
        ProviderId::Mistral,
        vec![
            vec![
                TurnEvent::ToolCallCompleted {
                    call: ProviderToolCall {
                        id: "background".into(),
                        name: "spawn_agent".into(),
                        arguments: serde_json::json!({"objective":"Inspection","background":true}),
                    },
                },
                TurnEvent::Completed {
                    reason: StopReason::ToolUse,
                },
            ],
            done(),
            done(),
        ],
    ));
    let f = fixture(SessionRunMode::Chat, vec![provider]);
    let parent = f
        .session
        .add_root(node(
            &f.session,
            ProviderId::Mistral,
            PermissionMode::Bypass,
        ))
        .await
        .unwrap();
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        f.session.run_turn("Délègue en parallèle"),
    )
    .await
    .unwrap()
    .unwrap();
    let tree = f.session.tree().await;
    assert_eq!(tree.len(), 2);
    assert!(tree.iter().all(|node| node.state.is_terminal()));
    let child = tree
        .iter()
        .find(|node| node.parent_id.as_ref() == Some(&parent))
        .unwrap();
    let result = f
        .session
        .inner
        .tools
        .invoke(
            ToolInvocation {
                call_id: ToolCallId::new(),
                name: "agent_status".into(),
                input: serde_json::json!({"agent_id":child.id}),
            },
            ToolContext {
                agent_id: parent,
                permissions: PermissionSet::new(PermissionMode::ReadOnly),
                workspace: Workspace::open(&f.root).unwrap(),
            },
            CancellationToken::new(),
        )
        .await;
    assert!(
        matches!(result,ToolDispatch::Complete {outcome:ToolOutcome::Ok {result,..},..} if result["report"]["summary"]=="Terminé")
    );
}

/// Answers according to who asks: a parent and its sub-agents run together,
/// so their rounds come in no fixed order.
struct TeamProvider {
    gate: Arc<tokio::sync::Notify>,
    seen: Mutex<Vec<(String, String)>>,
}

impl std::fmt::Debug for TeamProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str("TeamProvider") }
}

#[async_trait]
impl ModelProvider for TeamProvider {
    fn id(&self) -> ProviderId { ProviderId::Mistral }
    fn capabilities(&self) -> Capabilities { Capabilities::default() }
    async fn stream_turn(&self, request: TurnRequest, _cancel: CancellationToken) -> std::result::Result<ProviderStream, ProviderError> {
        let call = |id: &str, name: &str, arguments: serde_json::Value| TurnEvent::ToolCallCompleted { call: ProviderToolCall { id: id.into(), name: name.into(), arguments } };
        let say = |text: &str| vec![TurnEvent::TextDelta { text: text.into() }, TurnEvent::Completed { reason: StopReason::EndTurn }];
        let user = request.messages.iter().filter_map(|message| match message { Message::User { text, .. } => Some(text.as_str()), _ => None }).collect::<Vec<_>>().join("\n");
        let results: Vec<_> = request.messages.iter().filter_map(|message| match message { Message::Tool { content, .. } => Some(content.clone()), _ => None }).collect();
        let who = if user.contains("Mission lente") { "lente" } else if user.contains("Mission rapide") { "rapide" } else { "parent" };
        self.seen.lock().unwrap().push((who.into(), format!("{user}\n{}", results.join("\n"))));
        let mut events = match (who, results.len()) {
            ("parent", 0) => vec![
                call("s1", "spawn_agent", serde_json::json!({"objective":"Mission lente","background":true})),
                call("s2", "spawn_agent", serde_json::json!({"objective":"Mission rapide","background":true})),
            ],
            ("parent", 2) => {
                let ids: Vec<String> = results.iter().map(|text| text[text.find("agt_").unwrap()..].chars().take_while(|c| c.is_alphanumeric() || "_-".contains(*c)).collect()).collect();
                vec![
                    call("m", "agent_message", serde_json::json!({"agent_id":ids[0],"message":"Le port est 8443"})),
                    call("w", "agent_wait", serde_json::json!({"agent_ids":ids,"all":true})),
                ]
            }
            ("lente", 0) => vec![call("g", "computer", serde_json::json!({}))],
            ("lente", _) => return Ok(stream::iter(say(if user.contains("8443") { "Port 8443 utilisé" } else { "Aucun port" })).boxed()),
            _ => return Ok(stream::iter(say("Fini")).boxed()),
        };
        events.push(TurnEvent::Completed { reason: StopReason::ToolUse });
        Ok(stream::iter(events).boxed())
    }
}

/// Busy until the parent has written to it.
#[derive(Debug)]
struct GateTool(Arc<tokio::sync::Notify>);

#[async_trait]
impl Tool for GateTool {
    fn definition(&self) -> ToolDefinition { FakeComputerTool.definition() }
    fn access(&self, input: &serde_json::Value, context: &ToolContext) -> zaalis_core::Result<AccessRequest> { FakeComputerTool.access(input, context) }
    async fn execute(&self, _: serde_json::Value, _: ToolContext, _: CancellationToken) -> zaalis_core::Result<ToolResult> {
        self.0.notified().await;
        Ok(ToolResult { summary: "libre".into(), value: serde_json::json!({}) })
    }
}

#[tokio::test]
async fn a_parent_informs_a_working_sub_agent_then_waits_for_all() {
    let gate = Arc::new(tokio::sync::Notify::new());
    let provider = Arc::new(TeamProvider { gate: gate.clone(), seen: Mutex::default() });
    let f = fixture(SessionRunMode::Chat, vec![provider.clone()]);
    f.session.inner.tools.register(GateTool(gate)).unwrap();
    let parent = f.session.add_root(node(&f.session, ProviderId::Mistral, PermissionMode::Bypass)).await.unwrap();
    // The slow one is let go only once the message is in its box.
    let release = {
        let (session, gate) = (f.session.clone(), provider.gate.clone());
        tokio::spawn(async move {
            let mut events = session.subscribe();
            next_matching(&mut events, |event| matches!(event, Event::ToolStarted { tool, .. } if tool == "agent_wait")).await;
            gate.notify_one();
        })
    };
    tokio::time::timeout(std::time::Duration::from_secs(20), f.session.run_turn("Fais travailler deux sous-agents")).await.unwrap().unwrap();
    release.await.unwrap();
    let seen = provider.seen.lock().unwrap().clone();
    let last = &seen.iter().rfind(|(who, _)| who == "parent").unwrap().1;
    assert!(last.contains("Port 8443 utilisé") && last.contains("Fini"), "{last}");
    let slow = f.session.tree().await.iter().find(|node| node.objective.contains("lente")).unwrap().id.clone();
    let invoke = |name: &'static str, agent: zaalis_core::AgentId, input: serde_json::Value| {
        f.session.inner.tools.invoke(
            ToolInvocation { call_id: ToolCallId::new(), name: name.into(), input },
            ToolContext { agent_id: agent, permissions: PermissionSet::new(PermissionMode::Bypass), workspace: Workspace::open(&f.root).unwrap() },
            CancellationToken::new(),
        )
    };
    let refused = |dispatch: ToolDispatch| !matches!(dispatch, ToolDispatch::Complete { outcome: ToolOutcome::Ok { .. }, .. });
    // Too late, then not one's own sub-agent, then nobody.
    assert!(refused(invoke("agent_message", parent.clone(), serde_json::json!({"agent_id":slow,"message":"trop tard"})).await));
    assert!(refused(invoke("agent_message", slow.clone(), serde_json::json!({"agent_id":parent,"message":"ordre"})).await));
    assert!(refused(invoke("agent_wait", parent.clone(), serde_json::json!({})).await));
}
