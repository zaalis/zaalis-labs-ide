//! The provider-neutral zaalis agent runtime.
//!
//! A classic chat and a team both execute an [`AgentTree`]. Every model turn,
//! tool invocation, permission prompt and budget pause is emitted as a typed
//! protocol event, and the same loop serves all eight providers.

mod context;
mod clarify;
mod agent_control;
mod control;
mod event_bus;
pub mod guardian;
mod interaction;
mod prompt;
mod progress;
mod runner;
mod session;
mod spawn;
mod swarm;
mod telemetry;
mod envelope;

pub use event_bus::EventBus;
pub use guardian::ModelReviewer;
pub use interaction::{BudgetAnswer, InteractionHub, PlanAnswer};
pub use session::{AgentSession, AgentSessionSnapshot, SessionConfig, SessionRunMode};
pub use swarm::{gc_orphan_worktrees, SwarmConfig, SwarmHandle};

#[cfg(test)]
mod tests {
    include!("runtime_feature_tests.rs");
    use super::*;
    use async_trait::async_trait;
    use futures_util::stream::{self, StreamExt};
    use std::collections::VecDeque;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use tempfile::TempDir;
    use tokio_util::sync::CancellationToken;
    use zaalis_core::{
        now_ms, AccessKind, AgentNode, Budget, ModelBinding, PermissionMode, PermissionSet,
        ProviderId, RoleSpec, ToolCallId, Usage,
    };
    use zaalis_fs::Workspace;
    use zaalis_guard::AccessRequest;
    use zaalis_guard::Guard;
    use zaalis_protocol::{Event, ToolOutcome};
    use zaalis_providers::{
        Capabilities, Message, ModelProvider, PoolConfig, ProviderError, ProviderPool,
        ProviderStream, StopReason, ToolInvocation as ProviderToolCall, TurnEvent, TurnRequest,
    };
    use zaalis_tools::{
        register_filesystem_tools, Tool, ToolContext, ToolDefinition, ToolDispatch, ToolInvocation,
        ToolResult, ToolRuntime,
    };

    #[derive(Debug)]
    struct ScriptedProvider {
        id: ProviderId,
        turns: Mutex<VecDeque<Vec<TurnEvent>>>,
        requests: Mutex<Vec<TurnRequest>>,
    }

    impl ScriptedProvider {
        fn new(id: ProviderId, turns: Vec<Vec<TurnEvent>>) -> Self {
            Self {
                id,
                turns: Mutex::new(turns.into()),
                requests: Mutex::new(Vec::new()),
            }
        }
    }

    #[derive(Debug)]
    struct FakeComputerTool;

    /// An MCP-shaped tool returning an image the way MCP servers do.
    #[derive(Debug)]
    struct FakeRenderTool;

    #[async_trait]
    impl Tool for FakeRenderTool {
        fn definition(&self) -> ToolDefinition {
            ToolDefinition {
                name: "mcp".into(),
                description: "Rendu simulé".into(),
                input_schema: serde_json::json!({"type":"object"}),
            }
        }

        fn access(
            &self,
            _input: &serde_json::Value,
            context: &ToolContext,
        ) -> zaalis_core::Result<AccessRequest> {
            Ok(AccessRequest::new(
                context.agent_id.clone(),
                "mcp",
                AccessKind::Mcp,
            ))
        }

        async fn execute(
            &self,
            _input: serde_json::Value,
            _context: ToolContext,
            _cancel: CancellationToken,
        ) -> zaalis_core::Result<ToolResult> {
            Ok(ToolResult {
                summary: "rendu".into(),
                value: serde_json::json!({"content":[{"type":"text","text":"rendu prêt"},{"type":"image","mimeType":"image/png","data":"render-png"}]}),
            })
        }
    }

    #[async_trait]
    impl Tool for FakeComputerTool {
        fn definition(&self) -> ToolDefinition {
            ToolDefinition {
                name: "computer".into(),
                description: "Capture simulée".into(),
                input_schema: serde_json::json!({"type":"object"}),
            }
        }

        fn access(
            &self,
            _input: &serde_json::Value,
            context: &ToolContext,
        ) -> zaalis_core::Result<AccessRequest> {
            Ok(AccessRequest::new(
                context.agent_id.clone(),
                "computer",
                AccessKind::Computer,
            ))
        }

        async fn execute(
            &self,
            input: serde_json::Value,
            _context: ToolContext,
            _cancel: CancellationToken,
        ) -> zaalis_core::Result<ToolResult> {
            let image = input["image"].as_str().unwrap_or("capture");
            Ok(ToolResult {
                summary: "capture".into(),
                value: serde_json::json!({"images":[{"mime":"image/png","data":image}]}),
            })
        }
    }

    #[async_trait]
    impl ModelProvider for ScriptedProvider {
        fn id(&self) -> ProviderId {
            self.id
        }

        fn capabilities(&self) -> Capabilities {
            Capabilities::default()
        }

        async fn stream_turn(
            &self,
            request: TurnRequest,
            _cancel: CancellationToken,
        ) -> std::result::Result<ProviderStream, ProviderError> {
            self.requests.lock().expect("requests lock").push(request);
            let events = self
                .turns
                .lock()
                .expect("turns lock")
                .pop_front()
                .ok_or_else(|| ProviderError::invalid("script épuisé"))?;
            Ok(stream::iter(events).boxed())
        }
    }

    struct Fixture {
        _dir: TempDir,
        root: PathBuf,
        session: AgentSession,
    }

    fn fixture(mode: SessionRunMode, providers: Vec<Arc<dyn ModelProvider>>) -> Fixture {
        let dir = TempDir::new().expect("tempdir");
        let root = dir.path().join("workspace");
        fs::create_dir(&root).expect("workspace dir");
        fs::write(root.join("input.txt"), "fixture\n").expect("fixture");
        let workspace = Workspace::open(&root).expect("workspace");
        let pool = Arc::new(ProviderPool::new(PoolConfig {
            max_retries: 0,
            ..PoolConfig::default()
        }));
        for provider in providers {
            pool.register(provider);
        }
        let mut tools = ToolRuntime::new(Guard::new());
        register_filesystem_tools(&mut tools).expect("tools");
        zaalis_tools::register_todo_tool(&mut tools).expect("todo tool");
        let config = SessionConfig::new(workspace, mode);
        Fixture {
            _dir: dir,
            root,
            session: AgentSession::new(config, pool, Arc::new(tools)),
        }
    }

    fn node(session: &AgentSession, provider: ProviderId, mode: PermissionMode) -> AgentNode {
        AgentNode::new(
            session.id().clone(),
            RoleSpec::general_purpose(),
            ModelBinding::new(provider, Some("test-model".into())),
            PermissionSet::new(mode),
            now_ms(),
        )
        .with_objective("Tester la boucle")
    }

    /// A node whose model is declared able to read images.
    fn seeing_node(
        session: &AgentSession,
        provider: ProviderId,
        mode: PermissionMode,
    ) -> AgentNode {
        let mut node = node(session, provider, mode);
        node.model.capabilities = Some(zaalis_core::ModelCapabilities {
            vision: Some(true),
            ..Default::default()
        });
        node
    }

    async fn next_matching(
        receiver: &mut tokio::sync::broadcast::Receiver<zaalis_protocol::EventFrame>,
        predicate: impl Fn(&Event) -> bool,
    ) -> zaalis_protocol::EventFrame {
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                let frame = receiver.recv().await.expect("event");
                if predicate(&frame.event) {
                    return frame;
                }
            }
        })
        .await
        .expect("event timeout")
    }

    #[tokio::test]
    async fn common_budget_reserves_concurrent_calls_and_retains_uncertain_cost() {
        let f=fixture(SessionRunMode::Chat,vec![]);
        let mut n=node(&f.session,ProviderId::Mistral,PermissionMode::ReadOnly);
        n.budget.max_tokens=Some(1000);f.session.add_root(n).await.unwrap();
        let (mut a,output)=crate::envelope::Reservation::acquire(Arc::clone(&f.session.inner),300,400).await.unwrap();
        assert_eq!(output,400);
        assert!(crate::envelope::Reservation::acquire(Arc::clone(&f.session.inner),400,100).await.is_err());
        a.settle(Some(Usage{input_tokens:200,output_tokens:100,..Usage::default()})).await;
        let (mut b,output)=crate::envelope::Reservation::acquire(Arc::clone(&f.session.inner),300,800).await.unwrap();
        assert_eq!(output,400);b.settle(None).await;
        assert_eq!(f.session.inner.envelope.lock().await.spent,1000);
        assert!(crate::envelope::Reservation::acquire(Arc::clone(&f.session.inner),1,1).await.is_err());
    }

    #[tokio::test]
    async fn a_long_conversation_does_not_exhaust_the_common_budget_of_new_turns() {
        let reply = || vec![
            TurnEvent::TextDelta { text: "ok".into() },
            TurnEvent::Usage { usage: Usage { input_tokens: 600, output_tokens: 10, ..Usage::default() } },
            TurnEvent::Completed { reason: StopReason::EndTurn },
        ];
        let provider = Arc::new(ScriptedProvider::new(ProviderId::Mistral, vec![reply(), reply(), reply()]));
        let f = fixture(SessionRunMode::Chat, vec![provider]);
        let mut n = node(&f.session, ProviderId::Mistral, PermissionMode::ReadOnly);
        n.budget.max_tokens = Some(100_000);
        let agent = f.session.add_root(n).await.unwrap();
        f.session.run_turn("premier").await.unwrap();
        // Earlier turns consumed far more than the root budget in total.
        f.session.inner.envelope.lock().await.spent = 10_000_000;
        let usage = f.session.run_turn("deuxième").await.unwrap();
        // The usage returned is the agent's running total: one more reply was billed.
        assert_eq!(usage.input_tokens, 1200, "a new turn starts with a fresh envelope");
        assert!(matches!(f.session.tree().await.get(&agent).unwrap().state, zaalis_core::AgentState::Done));
        let usage = f.session.run_turn("troisième").await.unwrap();
        assert_eq!(usage.input_tokens, 1800, "and so does the next one");
    }

    #[tokio::test]
    async fn a_permission_mode_change_reaches_every_agent_but_keeps_read_only_roles() {
        let provider = Arc::new(ScriptedProvider::new(ProviderId::Mistral, vec![]));
        let f = fixture(SessionRunMode::Chat, vec![provider]);
        let writer = f
            .session
            .add_root(node(&f.session, ProviderId::Mistral, PermissionMode::Supervised))
            .await
            .unwrap();
        let reviewer = f
            .session
            .add_root(node(&f.session, ProviderId::Mistral, PermissionMode::ReadOnly))
            .await
            .unwrap();
        assert_eq!(f.session.set_permission_mode(PermissionMode::Bypass).await, 1);
        let tree = f.session.tree().await;
        assert_eq!(tree.get(&writer).unwrap().permissions.mode, PermissionMode::Bypass);
        assert_eq!(tree.get(&reviewer).unwrap().permissions.mode, PermissionMode::ReadOnly);
    }

    #[tokio::test]
    async fn one_agent_streams_typed_segments_and_completes() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![vec![
                TurnEvent::ReasoningDelta {
                    text: "analyse".into(),
                },
                TurnEvent::TextDelta {
                    text: "bonjour".into(),
                },
                TurnEvent::Usage {
                    usage: Usage {
                        input_tokens: 10,
                        output_tokens: 2,
                        ..Usage::default()
                    },
                },
                TurnEvent::Completed {
                    reason: StopReason::EndTurn,
                },
            ]],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider]);
        let agent = fixture
            .session
            .add_root(node(
                &fixture.session,
                ProviderId::Mistral,
                PermissionMode::ReadOnly,
            ))
            .await
            .unwrap();
        let mut events = fixture.session.subscribe();
        let usage = fixture.session.run_turn("Salut").await.unwrap();
        assert_eq!((usage.input_tokens, usage.output_tokens), (10, 2));
        let tree = fixture.session.tree().await;
        assert!(matches!(
            tree.get(&agent).unwrap().state,
            zaalis_core::AgentState::Done
        ));
        let mut kinds = Vec::new();
        while let Ok(frame) = events.try_recv() {
            if matches!(
                frame.event,
                Event::TextDelta { .. } | Event::ReasoningDelta { .. }
            ) {
                assert_eq!(frame.agent_id.as_ref(), Some(&agent));
            }
            kinds.push(frame.event.kind());
        }
        assert!(kinds.contains(&"reasoning_delta"));
        assert!(kinds.contains(&"text_delta"));
        assert!(kinds.contains(&"agent_completed"));
        assert_eq!(kinds.last(), Some(&"turn_completed"));
    }

    #[tokio::test]
    async fn a_second_turn_reuses_the_agent_and_its_prior_answer() {
        let answer = |text: &str| {
            vec![
                TurnEvent::TextDelta { text: text.into() },
                TurnEvent::Completed {
                    reason: StopReason::EndTurn,
                },
            ]
        };
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![answer("première réponse"), answer("seconde réponse")],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        let agent = fixture
            .session
            .add_root(node(
                &fixture.session,
                ProviderId::Mistral,
                PermissionMode::ReadOnly,
            ))
            .await
            .unwrap();
        fixture.session.run_turn("Première demande").await.unwrap();
        fixture.session.run_turn("Deuxième demande").await.unwrap();
        let requests = provider.requests.lock().expect("requests lock");
        assert_eq!(requests.len(), 2);
        assert!(requests[1].messages.iter().any(|message| matches!(message,
            Message::Assistant { text, .. } if text == "première réponse")));
        assert!(requests[1].messages.iter().any(|message| matches!(message,
            Message::User { text, .. } if text == "Deuxième demande")));
        assert!(matches!(
            fixture.session.tree().await.get(&agent).unwrap().state,
            zaalis_core::AgentState::Done
        ));
    }

    #[tokio::test]
    async fn supervised_tool_call_pauses_then_resumes_after_permission() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![
                vec![
                    TurnEvent::ToolCallCompleted {
                        call: ProviderToolCall {
                            id: "call_write".into(),
                            name: "write".into(),
                            arguments: serde_json::json!({"path":"created.txt","content":"ok\n"}),
                        },
                    },
                    TurnEvent::Completed {
                        reason: StopReason::ToolUse,
                    },
                ],
                vec![
                    TurnEvent::TextDelta {
                        text: "Terminé".into(),
                    },
                    TurnEvent::Completed {
                        reason: StopReason::EndTurn,
                    },
                ],
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider]);
        fixture
            .session
            .add_root(node(
                &fixture.session,
                ProviderId::Mistral,
                PermissionMode::Supervised,
            ))
            .await
            .unwrap();
        let mut events = fixture.session.subscribe();
        let running = {
            let session = fixture.session.clone();
            tokio::spawn(async move { session.run_turn("Crée le fichier").await })
        };
        let frame = next_matching(&mut events, |event| {
            matches!(event, Event::PermissionRequested { .. })
        })
        .await;
        let Event::PermissionRequested { request_id, .. } = frame.event else {
            unreachable!()
        };
        fixture
            .session
            .decide_permission(
                &request_id,
                zaalis_core::PermissionAnswer::Allow {
                    scope: zaalis_core::GrantScope::Once,
                },
            )
            .unwrap();
        running.await.unwrap().unwrap();
        assert_eq!(
            fs::read_to_string(fixture.root.join("created.txt")).unwrap(),
            "ok\n"
        );
        let completed = next_matching(&mut events, |event| {
            matches!(
                event,
                Event::ToolCompleted {
                    outcome: ToolOutcome::Ok { .. },
                    ..
                }
            )
        })
        .await;
        assert!(matches!(completed.event, Event::ToolCompleted { .. }));
    }

    #[tokio::test]
    async fn completion_gate_asks_a_root_to_verify_a_multi_file_change_once() {
        // A root agent creates two files in one turn, then tries to conclude
        // without reading anything back. The gate injects exactly one
        // verification nudge; after the agent verifies, it finishes — and the
        // nudge never fires a second time, so no loop can form.
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![
                vec![
                    TurnEvent::ToolCallCompleted {
                        call: ProviderToolCall {
                            id: "w1".into(),
                            name: "write".into(),
                            arguments: serde_json::json!({"path":"a.txt","content":"a\n"}),
                        },
                    },
                    TurnEvent::ToolCallCompleted {
                        call: ProviderToolCall {
                            id: "w2".into(),
                            name: "write".into(),
                            arguments: serde_json::json!({"path":"b.txt","content":"b\n"}),
                        },
                    },
                    TurnEvent::Completed {
                        reason: StopReason::ToolUse,
                    },
                ],
                // The model narrates as if the work were still ahead of it.
                vec![
                    TurnEvent::TextDelta {
                        text: "Je vais créer les fichiers.".into(),
                    },
                    TurnEvent::Completed {
                        reason: StopReason::EndTurn,
                    },
                ],
                // After the nudge it reads one file back (verification)…
                vec![
                    TurnEvent::ToolCallCompleted {
                        call: ProviderToolCall {
                            id: "r1".into(),
                            name: "read".into(),
                            arguments: serde_json::json!({"path":"a.txt"}),
                        },
                    },
                    TurnEvent::Completed {
                        reason: StopReason::ToolUse,
                    },
                ],
                // …then concludes for real.
                vec![
                    TurnEvent::TextDelta {
                        text: "Fait : a.txt et b.txt créés et vérifiés.".into(),
                    },
                    TurnEvent::Completed {
                        reason: StopReason::EndTurn,
                    },
                ],
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        let agent = fixture
            .session
            .add_root(node(
                &fixture.session,
                ProviderId::Mistral,
                PermissionMode::Bypass,
            ))
            .await
            .unwrap();
        fixture.session.run_turn("Crée a et b").await.unwrap();
        // Four provider turns: write ×2 → (nudge) narration → read → final.
        assert_eq!(provider.requests.lock().unwrap().len(), 4);
        let tree = fixture.session.tree().await;
        assert!(matches!(
            tree.get(&agent).unwrap().state,
            zaalis_core::AgentState::Done
        ));
        assert!(fixture.root.join("a.txt").exists());
        assert!(fixture.root.join("b.txt").exists());
    }

    #[tokio::test]
    async fn task_state_and_grounding_rule_reach_the_model_each_round() {
        // The mechanism behind the Mistral fix: after a write, the next request's
        // system prompt states the file is already created and forbids narrating
        // it as future work — and the rule is present from the very first round.
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![
                vec![
                    TurnEvent::ToolCallCompleted {
                        call: ProviderToolCall {
                            id: "w".into(),
                            name: "write".into(),
                            arguments: serde_json::json!({"path":"index.html","content":"<h1>ok</h1>\n"}),
                        },
                    },
                    TurnEvent::Completed {
                        reason: StopReason::ToolUse,
                    },
                ],
                vec![
                    TurnEvent::TextDelta {
                        text: "Fait : index.html créé.".into(),
                    },
                    TurnEvent::Completed {
                        reason: StopReason::EndTurn,
                    },
                ],
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        fixture
            .session
            .add_root(node(
                &fixture.session,
                ProviderId::Mistral,
                PermissionMode::Bypass,
            ))
            .await
            .unwrap();
        fixture.session.run_turn("Crée index.html").await.unwrap();

        let requests = provider.requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        // The grounding rule is in every round, including the first.
        assert!(requests[0].system.contains("Ne présente jamais"));
        // No task state before anything is written…
        assert!(!requests[0].system.contains("index.html"));
        // …and after the write, the second round's system prompt carries the
        // real state, exactly once (it replaces rather than accumulates).
        let after = &requests[1].system;
        assert!(after.contains("Fichiers déjà créés/modifiés"));
        assert!(after.contains("index.html"));
        assert_eq!(after.matches("Fichiers déjà créés/modifiés").count(), 1);
    }

    #[tokio::test]
    async fn a_single_file_change_never_trips_the_completion_gate() {
        // The trivial case must stay light: one edit, then a conclusion, and the
        // agent stops without an extra verification round.
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![
                vec![
                    TurnEvent::ToolCallCompleted {
                        call: ProviderToolCall {
                            id: "e".into(),
                            name: "edit".into(),
                            arguments: serde_json::json!({
                                "path":"input.txt",
                                "hunks":[{"search":"fixture","replace":"modifie"}]
                            }),
                        },
                    },
                    TurnEvent::Completed {
                        reason: StopReason::ToolUse,
                    },
                ],
                vec![
                    TurnEvent::TextDelta {
                        text: "Ligne modifiée.".into(),
                    },
                    TurnEvent::Completed {
                        reason: StopReason::EndTurn,
                    },
                ],
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        fixture
            .session
            .add_root(node(
                &fixture.session,
                ProviderId::Mistral,
                PermissionMode::Bypass,
            ))
            .await
            .unwrap();
        fixture.session.run_turn("Modifie une ligne").await.unwrap();
        // Two rounds only: no gate nudge for a single change.
        assert_eq!(provider.requests.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn the_gate_does_not_loop_once_the_work_is_verified() {
        // Two writes then a read (verification) then a conclusion: the gate is
        // satisfied and adds no further round.
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![
                vec![
                    TurnEvent::ToolCallCompleted {
                        call: ProviderToolCall {
                            id: "w1".into(),
                            name: "write".into(),
                            arguments: serde_json::json!({"path":"a.txt","content":"a\n"}),
                        },
                    },
                    TurnEvent::ToolCallCompleted {
                        call: ProviderToolCall {
                            id: "w2".into(),
                            name: "write".into(),
                            arguments: serde_json::json!({"path":"b.txt","content":"b\n"}),
                        },
                    },
                    TurnEvent::Completed {
                        reason: StopReason::ToolUse,
                    },
                ],
                vec![
                    TurnEvent::ToolCallCompleted {
                        call: ProviderToolCall {
                            id: "r".into(),
                            name: "read".into(),
                            arguments: serde_json::json!({"path":"a.txt"}),
                        },
                    },
                    TurnEvent::Completed {
                        reason: StopReason::ToolUse,
                    },
                ],
                vec![
                    TurnEvent::TextDelta {
                        text: "Fait et vérifié.".into(),
                    },
                    TurnEvent::Completed {
                        reason: StopReason::EndTurn,
                    },
                ],
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        fixture
            .session
            .add_root(node(
                &fixture.session,
                ProviderId::Mistral,
                PermissionMode::Bypass,
            ))
            .await
            .unwrap();
        fixture.session.run_turn("Crée a et b").await.unwrap();
        // Exactly three rounds — no spurious verification loop.
        assert_eq!(provider.requests.lock().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn a_failed_tool_result_is_delivered_to_the_model_with_its_error_flag() {
        // The runtime feeds a structured error back rather than swallowing it, so
        // the model can see the failure instead of assuming success.
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![
                vec![
                    TurnEvent::ToolCallCompleted {
                        call: ProviderToolCall {
                            id: "x".into(),
                            name: "outil_inexistant".into(),
                            arguments: serde_json::json!({}),
                        },
                    },
                    TurnEvent::Completed {
                        reason: StopReason::ToolUse,
                    },
                ],
                vec![
                    TurnEvent::TextDelta {
                        text: "L'outil a échoué, je le signale.".into(),
                    },
                    TurnEvent::Completed {
                        reason: StopReason::EndTurn,
                    },
                ],
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider]);
        let agent = fixture
            .session
            .add_root(node(
                &fixture.session,
                ProviderId::Mistral,
                PermissionMode::Bypass,
            ))
            .await
            .unwrap();
        fixture.session.run_turn("Utilise un outil").await.unwrap();
        let snapshot = fixture.session.snapshot().await;
        let history = snapshot.histories.get(&agent).expect("history");
        let json = serde_json::to_string(history).unwrap();
        assert!(json.contains("\"is_error\":true"));
        assert!(json.contains("\"role\":\"tool\""));
    }

    #[tokio::test]
    async fn computer_tool_results_precede_the_only_retained_capture() {
        let call = |id: &str, image: &str| TurnEvent::ToolCallCompleted {
            call: ProviderToolCall {
                id: id.into(),
                name: "computer".into(),
                arguments: serde_json::json!({"image": image}),
            },
        };
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Local,
            vec![
                vec![
                    call("A", "image-a"),
                    call("B", "image-b"),
                    TurnEvent::Completed {
                        reason: StopReason::ToolUse,
                    },
                ],
                vec![
                    call("C", "image-c"),
                    TurnEvent::Completed {
                        reason: StopReason::ToolUse,
                    },
                ],
                vec![
                    TurnEvent::TextDelta {
                        text: "Terminé".into(),
                    },
                    TurnEvent::Completed {
                        reason: StopReason::EndTurn,
                    },
                ],
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        fixture
            .session
            .inner
            .tools
            .register(FakeComputerTool)
            .expect("computer");
        fixture
            .session
            .add_root(seeing_node(
                &fixture.session,
                ProviderId::Local,
                PermissionMode::Bypass,
            ))
            .await
            .unwrap();
        fixture.session.run_turn("Observe le bureau").await.unwrap();

        let requests = provider.requests.lock().expect("requests");
        assert_eq!(requests.len(), 3);
        let messages = &requests[1].messages;
        let tail = &messages[messages.len() - 4..];
        assert!(
            matches!(&tail[0], Message::Assistant { tool_calls, .. } if tool_calls.iter().map(|call| call.id.as_str()).collect::<Vec<_>>() == ["A", "B"])
        );
        assert!(matches!(&tail[1], Message::Tool { call_id, .. } if call_id == "A"));
        assert!(matches!(&tail[2], Message::Tool { call_id, .. } if call_id == "B"));
        assert!(
            matches!(&tail[3], Message::User { text, images } if text.starts_with("[Capture actuelle du bureau") && images.len() == 1 && images[0].data == "image-b")
        );
        let captures = requests[2]
            .messages
            .iter()
            .filter_map(|message| match message {
                Message::User { text, images }
                    if text.starts_with("[Capture actuelle du bureau") =>
                {
                    Some(images)
                }
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(captures.len(), 1);
        assert_eq!(captures[0].len(), 1);
        assert_eq!(captures[0][0].data, "image-c");
    }

    fn scripted_tool_turns(tools: &[(&str, &str)]) -> Vec<Vec<TurnEvent>> {
        let mut first: Vec<TurnEvent> = tools
            .iter()
            .map(|(id, name)| TurnEvent::ToolCallCompleted {
                call: ProviderToolCall {
                    id: (*id).into(),
                    name: (*name).into(),
                    arguments: serde_json::json!({"image": format!("capture-{id}")}),
                },
            })
            .collect();
        first.push(TurnEvent::Completed {
            reason: StopReason::ToolUse,
        });
        vec![
            first,
            vec![
                TurnEvent::TextDelta {
                    text: "Terminé".into(),
                },
                TurnEvent::Completed {
                    reason: StopReason::EndTurn,
                },
            ],
        ]
    }

    #[tokio::test]
    async fn images_of_several_tools_reach_the_model_in_one_labelled_message() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Local,
            scripted_tool_turns(&[("A", "computer"), ("B", "mcp")]),
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        fixture
            .session
            .inner
            .tools
            .register(FakeComputerTool)
            .expect("computer");
        fixture
            .session
            .inner
            .tools
            .register(FakeRenderTool)
            .expect("mcp");
        fixture
            .session
            .add_root(seeing_node(
                &fixture.session,
                ProviderId::Local,
                PermissionMode::Bypass,
            ))
            .await
            .unwrap();
        fixture.session.run_turn("Rends la scène").await.unwrap();

        let requests = provider.requests.lock().expect("requests");
        // Desktop control keeps the whole catalogue next to the computer
        // tool, and says so.
        let offered = requests[0]
            .tools
            .iter()
            .map(|tool| tool.name.as_str())
            .collect::<Vec<_>>();
        let catalogue = fixture.session.inner.tools.definitions();
        assert_eq!(offered.len(), catalogue.len(), "{offered:?}");
        for name in ["computer", "mcp", "request_user_input", "tool_search"] {
            assert!(offered.contains(&name), "{name} absent : {offered:?}");
        }
        assert!(requests[0].system.contains("MODE CONTRÔLE DU BUREAU : tu pilotes le PC avec computer ET tu gardes tous tes autres outils"));
        assert!(requests[0].system.contains("mcp"));
        let last = requests[1].messages.last().expect("vision message");
        assert!(matches!(last, Message::User { text, images }
            if text.starts_with("[Images renvoyées par les outils") && text.contains("computer (1), mcp (1)")
                && images.iter().map(|image| image.data.as_str()).collect::<Vec<_>>() == ["capture-A", "render-png"]));
        let render = requests[1]
            .messages
            .iter()
            .find_map(|message| match message {
                Message::Tool { name, content, .. } if name == "mcp" => Some(content.clone()),
                _ => None,
            })
            .expect("mcp result");
        assert!(
            render.contains("[image 1 jointe au message suivant]")
                && !render.contains("render-png")
        );
    }

    #[tokio::test]
    async fn a_model_without_vision_is_told_the_image_was_not_sent() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Local,
            scripted_tool_turns(&[("A", "mcp")]),
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        fixture
            .session
            .inner
            .tools
            .register(FakeRenderTool)
            .expect("mcp");
        fixture
            .session
            .add_root(node(
                &fixture.session,
                ProviderId::Local,
                PermissionMode::Bypass,
            ))
            .await
            .unwrap();
        fixture.session.run_turn("Rends la scène").await.unwrap();

        let requests = provider.requests.lock().expect("requests");
        assert!(requests[1]
            .messages
            .iter()
            .all(|message| !matches!(message, Message::User { images, .. } if !images.is_empty())));
        let render = requests[1]
            .messages
            .iter()
            .find_map(|message| match message {
                Message::Tool { content, .. } => Some(content.clone()),
                _ => None,
            })
            .expect("tool result");
        assert!(
            render.contains("images_not_sent")
                && render.contains("ne lit pas les images")
                && !render.contains("render-png")
        );
    }

    #[tokio::test]
    async fn plan_mode_waits_for_approval_before_implementation_round() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![
                vec![
                    TurnEvent::TextDelta {
                        text: "1. Lire\n2. Modifier".into(),
                    },
                    TurnEvent::Completed {
                        reason: StopReason::EndTurn,
                    },
                ],
                vec![
                    TurnEvent::TextDelta {
                        text: "Implémentation terminée".into(),
                    },
                    TurnEvent::Completed {
                        reason: StopReason::EndTurn,
                    },
                ],
            ],
        ));
        let fixture = fixture(SessionRunMode::Plan, vec![provider]);
        fixture
            .session
            .add_root(node(
                &fixture.session,
                ProviderId::Mistral,
                PermissionMode::Plan,
            ))
            .await
            .unwrap();
        let mut events = fixture.session.subscribe();
        let running = {
            let session = fixture.session.clone();
            tokio::spawn(async move { session.run_turn("Prépare puis exécute").await })
        };
        let frame = next_matching(&mut events, |event| {
            matches!(event, Event::PlanReady { .. })
        })
        .await;
        let Event::PlanReady {
            request_id,
            content,
            ..
        } = frame.event
        else {
            unreachable!()
        };
        assert!(content.contains("Modifier"));
        fixture
            .session
            .decide_plan(&request_id, PlanAnswer::Approve)
            .unwrap();
        running.await.unwrap().unwrap();
        assert!(fixture
            .session
            .tree()
            .await
            .iter()
            .all(|agent| agent.state.is_terminal()));
    }

    #[tokio::test]
    async fn dag_dependency_runs_after_its_predecessor_even_on_another_provider() {
        let mistral = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![vec![
                TurnEvent::TextDelta { text: "A".into() },
                TurnEvent::Completed {
                    reason: StopReason::EndTurn,
                },
            ]],
        ));
        let claude = Arc::new(ScriptedProvider::new(
            ProviderId::Claude,
            vec![vec![
                TurnEvent::TextDelta { text: "B".into() },
                TurnEvent::Completed {
                    reason: StopReason::EndTurn,
                },
            ]],
        ));
        let fixture = fixture(SessionRunMode::Team, vec![mistral, claude]);
        let first = fixture
            .session
            .add_root(node(
                &fixture.session,
                ProviderId::Mistral,
                PermissionMode::ReadOnly,
            ))
            .await
            .unwrap();
        let second_node = node(
            &fixture.session,
            ProviderId::Claude,
            PermissionMode::ReadOnly,
        )
        .with_dependencies([first.clone()]);
        let second = fixture.session.add_root(second_node).await.unwrap();
        let mut events = fixture.session.subscribe();
        fixture.session.run_turn("Travail en équipe").await.unwrap();
        let mut first_done = None;
        let mut second_running = None;
        while let Ok(frame) = events.try_recv() {
            match frame.event {
                Event::AgentCompleted { agent_id, .. } if agent_id == first => {
                    first_done = Some(frame.seq)
                }
                Event::AgentStateChanged {
                    agent_id,
                    state: zaalis_core::AgentState::Running,
                } if agent_id == second => second_running = Some(frame.seq),
                _ => {}
            }
        }
        assert!(first_done.unwrap() < second_running.unwrap());
    }

    #[tokio::test]
    async fn budget_limit_pauses_and_extension_resumes() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![
                vec![
                    TurnEvent::ToolCallCompleted {
                        call: ProviderToolCall {
                            id: "read_1".into(),
                            name: "read".into(),
                            arguments: serde_json::json!({"path":"input.txt"}),
                        },
                    },
                    TurnEvent::Completed {
                        reason: StopReason::ToolUse,
                    },
                ],
                vec![
                    TurnEvent::TextDelta {
                        text: "après extension".into(),
                    },
                    TurnEvent::Completed {
                        reason: StopReason::EndTurn,
                    },
                ],
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider]);
        let mut limited = node(
            &fixture.session,
            ProviderId::Mistral,
            PermissionMode::ReadOnly,
        );
        limited.budget = Budget {
            max_rounds: Some(1),
            ..Budget::default_root()
        };
        fixture.session.add_root(limited).await.unwrap();
        let mut events = fixture.session.subscribe();
        let running = {
            let session = fixture.session.clone();
            tokio::spawn(async move { session.run_turn("Lis puis réponds").await })
        };
        let frame = next_matching(&mut events, |event| {
            matches!(event, Event::BudgetExhausted { .. })
        })
        .await;
        let Event::BudgetExhausted {
            request_id, limit, ..
        } = frame.event
        else {
            unreachable!()
        };
        assert_eq!(limit, "rounds");
        fixture
            .session
            .decide_budget(
                &request_id,
                BudgetAnswer {
                    additional_tokens: Some(10_000),
                    stop: false,
                },
            )
            .unwrap();
        running.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn spawn_agents_runs_a_batch_then_a_read_only_cross_review() {
        let text = |value: &str| {
            vec![
                TurnEvent::TextDelta { text: value.into() },
                TurnEvent::Completed { reason: StopReason::EndTurn },
            ]
        };
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![
                vec![
                    TurnEvent::ToolCallCompleted {
                        call: ProviderToolCall {
                            id: "batch_1".into(),
                            name: "spawn_agents".into(),
                            arguments: serde_json::json!({
                                "tasks":[
                                    {"objective":"Analyse le module A","role":{"name":"a","label":"Module A"}},
                                    {"objective":"Analyse le module B","role":{"name":"b","label":"Module B"}}
                                ],
                                "review":"cross"
                            }),
                        },
                    },
                    TurnEvent::Completed { reason: StopReason::ToolUse },
                ],
                text("Rapport enfant"),
                text("Rapport enfant"),
                text("Synthèse vérifiée"),
                text("Conclusion du parent"),
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        let parent = fixture
            .session
            .add_root(node(&fixture.session, ProviderId::Mistral, PermissionMode::Bypass))
            .await
            .unwrap();
        fixture.session.run_turn("Analyse A et B en parallèle").await.unwrap();

        let tree = fixture.session.tree().await;
        assert_eq!(tree.len(), 4, "parent, two workers and one reviewer");
        let children: Vec<_> = tree
            .iter()
            .filter(|agent| agent.parent_id.as_ref() == Some(&parent))
            .collect();
        assert_eq!(children.len(), 3);
        assert!(children.iter().all(|agent| matches!(agent.state, zaalis_core::AgentState::Done)));
        let reviewer = children
            .iter()
            .find(|agent| agent.role.name == "review")
            .expect("cross reviewer");
        assert_eq!(reviewer.permissions.mode, PermissionMode::ReadOnly);
        assert!(reviewer.objective.contains("Analyse le module A"));
        assert!(reviewer.objective.contains("Analyse le module B"));

        let requests = provider.requests.lock().expect("requests lock");
        assert_eq!(requests.len(), 5);
        let parent_view = format!("{:?}", requests[4].messages);
        assert!(parent_view.contains("vérification croisée effectuée"), "{parent_view}");
        assert!(parent_view.contains("Synthèse vérifiée"));
    }

    #[tokio::test]
    async fn a_small_model_batch_without_role_names_runs_on_the_parent_model() {
        let text = |value: &str| {
            vec![
                TurnEvent::TextDelta { text: value.into() },
                TurnEvent::Completed { reason: StopReason::EndTurn },
            ]
        };
        // The exact shape a q4 GGUF model sent: roles with a label but no
        // name, plus keys and a model the schema does not ask for.
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![
                vec![
                    TurnEvent::ToolCallCompleted {
                        call: ProviderToolCall {
                            id: "batch_gguf".into(),
                            name: "spawn_agents".into(),
                            arguments: serde_json::json!({
                                "tasks":[
                                    {"objective":"Rassemble la documentation","title":"Docs",
                                     "role":{"label":"Researcher","instructions":"Cherche les sources."},
                                     "model":{"provider":"openai","model":"gpt-x"},"budget":{}},
                                    {"prompt":"Analyse les formats de fichiers","role":"Reverse Engineer"}
                                ]
                            }),
                        },
                    },
                    TurnEvent::Completed { reason: StopReason::ToolUse },
                ],
                text("Rapport enfant"),
                text("Rapport enfant"),
                text("Conclusion du parent"),
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        let parent = fixture
            .session
            .add_root(node(&fixture.session, ProviderId::Mistral, PermissionMode::Bypass))
            .await
            .unwrap();
        fixture.session.run_turn("Lance des sous-agents").await.unwrap();

        let tree = fixture.session.tree().await;
        let parent_model = tree.iter().find(|agent| agent.id == parent).unwrap().model.clone();
        let children: Vec<_> = tree
            .iter()
            .filter(|agent| agent.parent_id.as_ref() == Some(&parent))
            .collect();
        assert_eq!(children.len(), 2, "both sub-agents start");
        assert!(children.iter().all(|agent| matches!(agent.state, zaalis_core::AgentState::Done)));
        assert!(children.iter().any(|agent| agent.role.name == "researcher" && agent.role.label == "Researcher"));
        assert!(children.iter().any(|agent| agent.objective == "Analyse les formats de fichiers"));
        for child in &children {
            assert_eq!(child.model.provider, parent_model.provider);
            assert_eq!(child.model.model, parent_model.model);
        }
    }

    #[tokio::test]
    async fn the_same_failing_call_repeated_ends_the_turn() {
        let failing = || {
            vec![
                TurnEvent::ToolCallCompleted {
                    call: ProviderToolCall {
                        id: format!("loop_{}", zaalis_core::now_ms()),
                        name: "spawn_agent".into(),
                        arguments: serde_json::json!({"role":{"label":"Docs"}}),
                    },
                },
                TurnEvent::Completed { reason: StopReason::ToolUse },
            ]
        };
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            (0..6).map(|_| failing()).collect(),
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        fixture
            .session
            .add_root(node(&fixture.session, ProviderId::Mistral, PermissionMode::Bypass))
            .await
            .unwrap();
        fixture.session.run_turn("Lis le fichier").await.unwrap();

        let requests = provider.requests.lock().expect("requests lock");
        assert_eq!(requests.len(), 3, "stops after three identical failures");
        let last = format!("{:?}", requests[2].messages);
        assert!(last.contains("arguments invalides pour l'outil « spawn_agent » : missing field `objective`"), "{last}");
        drop(requests);
        assert_eq!(fixture.session.tree().await.len(), 1, "no phantom sub-agent");
        assert!(last.contains("Ne le renvoie pas tel quel"), "{last}");
    }

    #[tokio::test]
    async fn spawn_agents_rejects_oversized_batches_and_background_review() {
        let fixture = fixture(SessionRunMode::Chat, vec![]);
        let parent = fixture
            .session
            .add_root(node(&fixture.session, ProviderId::Mistral, PermissionMode::Bypass))
            .await
            .unwrap();
        let task = serde_json::json!({"objective":"x"});
        for input in [
            serde_json::json!({"tasks":[]}),
            serde_json::json!({"tasks":vec![task.clone(); 9]}),
            serde_json::json!({"tasks":[task.clone()],"review":"debate","background":true}),
        ] {
            let dispatch = fixture
                .session
                .inner
                .tools
                .invoke(
                    ToolInvocation {
                        call_id: ToolCallId::from_raw("batch"),
                        name: "spawn_agents".into(),
                        input,
                    },
                    ToolContext {
                        agent_id: parent.clone(),
                        permissions: PermissionSet::new(PermissionMode::Bypass),
                        workspace: Workspace::open(&fixture.root).unwrap(),
                    },
                    CancellationToken::new(),
                )
                .await;
            assert!(
                !matches!(dispatch, ToolDispatch::Complete { outcome: ToolOutcome::Ok { .. }, .. }),
                "invalid batch accepted: {dispatch:?}"
            );
        }
        assert_eq!(fixture.session.tree().await.len(), 1);
    }

    #[tokio::test]
    async fn native_spawn_inherits_limits_runs_child_and_uses_snapshot_off_git() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![
                vec![
                    TurnEvent::ToolCallCompleted {
                        call: ProviderToolCall {
                            id: "spawn_1".into(),
                            name: "spawn_agent".into(),
                            arguments: serde_json::json!({
                                "objective":"Inspecte le projet",
                                "role":{"name":"inspect","label":"Inspection","instructions":"Lis précisément.","mutating":true}
                            }),
                        },
                    },
                    TurnEvent::Completed {
                        reason: StopReason::ToolUse,
                    },
                ],
                vec![
                    TurnEvent::ToolCallCompleted {
                        call: ProviderToolCall {
                            id: "child_write".into(),
                            name: "write".into(),
                            arguments: serde_json::json!({
                                "path":"child.txt","content":"depuis enfant\n"
                            }),
                        },
                    },
                    TurnEvent::Completed {
                        reason: StopReason::ToolUse,
                    },
                ],
                vec![
                    TurnEvent::TextDelta {
                        text: "Rapport enfant".into(),
                    },
                    TurnEvent::Completed {
                        reason: StopReason::EndTurn,
                    },
                ],
                vec![
                    TurnEvent::TextDelta {
                        text: "Rapport parent".into(),
                    },
                    TurnEvent::Completed {
                        reason: StopReason::EndTurn,
                    },
                ],
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        let parent = fixture
            .session
            .add_root(node(
                &fixture.session,
                ProviderId::Mistral,
                PermissionMode::Bypass,
            ))
            .await
            .unwrap();
        fixture
            .session
            .run_turn("Délègue l'inspection")
            .await
            .unwrap();
        let tree = fixture.session.tree().await;
        assert_eq!(tree.len(), 2);
        let child = tree
            .iter()
            .find(|agent| agent.parent_id.as_ref() == Some(&parent))
            .expect("child");
        assert!(matches!(
            child.workspace,
            Some(zaalis_core::Workspace::Snapshot { .. })
        ));
        assert!(matches!(child.state, zaalis_core::AgentState::Done));
        assert_eq!(child.model.provider, ProviderId::Mistral);
        assert!(
            child.permissions.mode.restriction_rank() <= PermissionMode::Bypass.restriction_rank()
        );
        assert!(child.depth == 1 && child.budget.max_depth <= Some(2));
        assert_eq!(provider.requests.lock().unwrap().len(), 4);
        let child_id = child.id.clone();
        let child_workspace = match child.workspace.as_ref().unwrap() {
            zaalis_core::Workspace::Snapshot { path } => PathBuf::from(path),
            other => panic!("expected snapshot, got {other:?}"),
        };
        assert_eq!(
            fs::read_to_string(child_workspace.join("child.txt")).unwrap(),
            "depuis enfant\n"
        );
        assert!(!fixture.root.join("child.txt").exists());

        let dispatch = fixture
            .session
            .inner
            .tools
            .invoke(
                ToolInvocation {
                    call_id: ToolCallId::from_raw("merge_1"),
                    name: "merge_agent".into(),
                    input: serde_json::json!({"agent_id":child_id}),
                },
                ToolContext {
                    agent_id: parent,
                    permissions: PermissionSet::new(PermissionMode::Supervised),
                    workspace: Workspace::open(&fixture.root).unwrap(),
                },
                CancellationToken::new(),
            )
            .await;
        let ToolDispatch::PermissionRequired(prompt) = dispatch else {
            panic!("a supervised merge requires explicit approval: {dispatch:?}");
        };
        let merged = fixture
            .session
            .inner
            .tools
            .resolve(
                &prompt.request_id,
                zaalis_core::PermissionAnswer::Allow {
                    scope: zaalis_core::GrantScope::Once,
                },
            )
            .await
            .unwrap();
        assert!(matches!(
            merged,
            ToolDispatch::Complete {
                outcome: ToolOutcome::Ok { .. },
                ..
            }
        ));
        assert_eq!(
            fs::read_to_string(fixture.root.join("child.txt")).unwrap(),
            "depuis enfant\n"
        );
    }

    /// A node whose model receives its tools as a text protocol (GGUF).
    fn fallback_node(session: &AgentSession, provider: ProviderId) -> AgentNode {
        let mut node = node(session, provider, PermissionMode::ReadOnly);
        node.model.capabilities = Some(zaalis_core::ModelCapabilities {
            native_tools: Some(false),
            ..Default::default()
        });
        node
    }

    fn read_call() -> TurnEvent {
        TurnEvent::ToolCallCompleted {
            call: ProviderToolCall {
                id: "gguf_read".into(),
                name: "read".into(),
                arguments: serde_json::json!({"path": "input.txt"}),
            },
        }
    }

    fn turn(events: Vec<TurnEvent>, reason: StopReason) -> Vec<TurnEvent> {
        let mut events = events;
        events.push(TurnEvent::Completed { reason });
        events
    }

    fn text(value: &str) -> TurnEvent {
        TurnEvent::TextDelta { text: value.into() }
    }

    fn invalid(reason: &str) -> TurnEvent {
        TurnEvent::InvalidToolCall { reason: reason.into() }
    }

    fn last_user_text(request: &TurnRequest) -> String {
        request
            .messages
            .iter()
            .rev()
            .find_map(|message| match message {
                Message::User { text, .. } => Some(text.clone()),
                _ => None,
            })
            .unwrap_or_default()
    }

    #[tokio::test]
    async fn an_unreadable_local_tool_call_is_sent_back_for_correction() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Gguf,
            vec![
                turn(vec![text("Je lis le fichier."), invalid("du texte suit l'appel JSON")], StopReason::EndTurn),
                turn(vec![read_call()], StopReason::ToolUse),
                turn(vec![text("Le fichier contient « fixture ».")], StopReason::EndTurn),
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        fixture.session.add_root(fallback_node(&fixture.session, ProviderId::Gguf)).await.unwrap();
        let mut events = fixture.session.subscribe();
        let usage = fixture.session.run_turn("Que contient input.txt ?").await.unwrap();

        assert_eq!(usage.tool_calls, 1, "the corrected call must really run");
        let requests = provider.requests.lock().expect("requests");
        assert_eq!(requests.len(), 3);
        let correction = last_user_text(&requests[1]);
        assert!(correction.contains("n'a pas été exécuté") && correction.contains("du texte suit l'appel JSON"));
        assert!(requests[2].messages.iter().any(|message| matches!(message,
            Message::Tool { content, is_error: false, .. } if content.contains("fixture"))));
        let mut shown = String::new();
        while let Ok(frame) = events.try_recv() {
            if let Event::TextDelta { text, .. } = frame.event {
                shown.push_str(&text);
            }
        }
        assert!(!shown.contains("invalide"), "a corrected call is not an error for the user: {shown}");
    }

    #[tokio::test]
    async fn repeated_unreadable_calls_end_with_a_visible_notice() {
        let attempt = || turn(vec![invalid("JSON mal formé ou incomplet")], StopReason::EndTurn);
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Gguf,
            vec![attempt(), attempt(), attempt()],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        let agent = fixture.session.add_root(fallback_node(&fixture.session, ProviderId::Gguf)).await.unwrap();
        let mut events = fixture.session.subscribe();
        let usage = fixture.session.run_turn("Analyse le projet").await.unwrap();

        // Two corrections, then the turn stops instead of looping.
        assert_eq!(provider.requests.lock().expect("requests").len(), 3);
        assert_eq!(usage.tool_calls, 0);
        let mut shown = String::new();
        let mut summary = String::new();
        while let Ok(frame) = events.try_recv() {
            match frame.event {
                Event::TextDelta { text, .. } => shown.push_str(&text),
                Event::AgentCompleted { report, .. } => summary = report.summary,
                _ => {}
            }
        }
        assert!(shown.contains("appel d'outil invalide (JSON mal formé ou incomplet)"));
        assert_eq!(summary, shown);
        assert!(matches!(
            fixture.session.tree().await.get(&agent).unwrap().state,
            zaalis_core::AgentState::Done
        ));
    }

    #[tokio::test]
    async fn an_announced_action_is_nudged_once_per_stretch_without_a_call() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Gguf,
            vec![
                turn(vec![text("Je vais analyser le projet.\n\nCommençons par lister le dossier principal.")], StopReason::EndTurn),
                turn(vec![read_call()], StopReason::ToolUse),
                turn(vec![text("Je vais maintenant lire la suite.")], StopReason::EndTurn),
                turn(vec![text("Je vais encore lire la suite.")], StopReason::EndTurn),
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        fixture.session.add_root(fallback_node(&fixture.session, ProviderId::Gguf)).await.unwrap();
        fixture.session.run_turn("analyse et dit moi que contien le projet").await.unwrap();

        let requests = provider.requests.lock().expect("requests");
        // A tool call between two announcements re-arms the nudge; two
        // announcements in a row without a call end the turn.
        assert_eq!(requests.len(), 4);
        assert!(last_user_text(&requests[1]).contains("annoncé une action sans l'exécuter"));
        assert!(last_user_text(&requests[3]).contains("annoncé une action sans l'exécuter"));
        let nudges = requests[3].messages.iter().filter(|message| matches!(message,
            Message::User { text, .. } if text.contains("annoncé une action"))).count();
        assert_eq!(nudges, 2);
    }

    #[tokio::test]
    async fn a_model_with_native_tools_gets_a_native_nudge() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![
                turn(vec![text("Je vais lister le dossier.")], StopReason::EndTurn),
                turn(vec![text("Le dossier contient trois fichiers.")], StopReason::EndTurn),
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        fixture
            .session
            .add_root(node(&fixture.session, ProviderId::Mistral, PermissionMode::ReadOnly))
            .await
            .unwrap();
        fixture.session.run_turn("Liste le dossier").await.unwrap();
        let requests = provider.requests.lock().expect("requests");
        assert_eq!(requests.len(), 2);
        let nudge = last_user_text(&requests[1]);
        assert!(nudge.contains("appelle-le maintenant"));
        assert!(!nudge.contains("tool_call"));
    }

    fn todo_call(id: &str, status: &str) -> TurnEvent {
        TurnEvent::ToolCallCompleted {
            call: ProviderToolCall {
                id: id.into(),
                name: "todo".into(),
                arguments: serde_json::json!({"items":[
                    {"id":"1","text":"Écrire le module","status":"completed"},
                    {"id":"2","text":"Lancer les tests","status":status}
                ]}),
            },
        }
    }

    #[tokio::test]
    async fn stopping_with_open_todos_relaunches_the_model() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![
                turn(vec![todo_call("todo-1", "pending")], StopReason::ToolUse),
                turn(vec![text("Le module est écrit.")], StopReason::EndTurn),
                turn(vec![todo_call("todo-2", "completed")], StopReason::ToolUse),
                turn(vec![text("Tout est fait et testé.")], StopReason::EndTurn),
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        fixture
            .session
            .add_root(node(&fixture.session, ProviderId::Mistral, PermissionMode::Bypass))
            .await
            .unwrap();
        fixture.session.run_turn("Écris le module et teste-le").await.unwrap();
        let requests = provider.requests.lock().expect("requests");
        // Relaunched once for the open item, then ends once the list is done.
        assert_eq!(requests.len(), 4);
        let reminder = last_user_text(&requests[2]);
        assert!(reminder.contains("1 étape(s) non terminée(s)"));
        assert!(reminder.contains("Lancer les tests"));
    }

    #[tokio::test]
    async fn open_todos_relaunch_at_most_twice_in_a_row() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![
                turn(vec![todo_call("todo-1", "pending")], StopReason::ToolUse),
                turn(vec![text("Arrêt.")], StopReason::EndTurn),
                turn(vec![text("Toujours arrêté.")], StopReason::EndTurn),
                turn(vec![text("Bloqué : pas d'environnement de test.")], StopReason::EndTurn),
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        fixture
            .session
            .add_root(node(&fixture.session, ProviderId::Mistral, PermissionMode::Bypass))
            .await
            .unwrap();
        fixture.session.run_turn("Écris le module et teste-le").await.unwrap();
        assert_eq!(provider.requests.lock().expect("requests").len(), 4);
    }

    #[test]
    fn only_a_short_unfinished_announcement_counts_as_pending() {
        use crate::runner::announces_pending_action as pending;
        assert!(pending("Je vais analyser le projet.\n\nCommençons par lister le contenu du dossier principal."));
        assert!(pending("Let me read the configuration first."));
        assert!(!pending("Le projet contient un serveur Express et une interface web."));
        assert!(!pending("Je vais bien, merci !"));
        assert!(!pending(&format!("Je vais lister les points suivants :\n\n{}", "- un point détaillé\n".repeat(60))));
    }

    #[tokio::test]
    async fn a_read_is_never_reported_as_a_changed_file() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![
                turn(vec![read_call()], StopReason::ToolUse),
                turn(vec![read_call()], StopReason::ToolUse),
                turn(vec![text("Le fichier contient « fixture ».")], StopReason::EndTurn),
            ],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        fixture
            .session
            .add_root(node(&fixture.session, ProviderId::Mistral, PermissionMode::ReadOnly))
            .await
            .unwrap();
        let mut events = fixture.session.subscribe();
        fixture.session.run_turn("Lis input.txt").await.unwrap();

        let requests = provider.requests.lock().expect("requests");
        assert!(requests.iter().all(|request| !request.system.contains("Fichiers déjà créés/modifiés")));
        // Without a change, the prompt is identical round after round, which
        // is what lets a local engine reuse its cached prefix.
        assert!(requests.windows(2).all(|pair| pair[0].system == pair[1].system));
        while let Ok(frame) = events.try_recv() {
            if let Event::AgentCompleted { report, .. } = frame.event {
                assert!(report.files_changed.is_empty(), "{:?}", report.files_changed);
            }
        }
    }

    /// A tool whose description alone fills a small context window.
    #[derive(Debug)]
    struct BulkyTool;

    #[async_trait]
    impl Tool for BulkyTool {
        fn definition(&self) -> ToolDefinition {
            ToolDefinition {
                name: "deep_search".into(),
                description: "recherche approfondie ".repeat(1200),
                input_schema: serde_json::json!({"type":"object"}),
            }
        }

        fn access(
            &self,
            _input: &serde_json::Value,
            context: &ToolContext,
        ) -> zaalis_core::Result<AccessRequest> {
            Ok(AccessRequest::new(context.agent_id.clone(), "deep_search", AccessKind::Network))
        }

        async fn execute(
            &self,
            _input: serde_json::Value,
            _context: ToolContext,
            _cancel: CancellationToken,
        ) -> zaalis_core::Result<ToolResult> {
            Ok(ToolResult { summary: "rien".into(), value: serde_json::json!({}) })
        }
    }

    #[tokio::test]
    async fn a_small_context_keeps_the_essential_tools_instead_of_failing() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Gguf,
            vec![turn(vec![text("Le dossier contient input.txt.")], StopReason::EndTurn)],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        fixture.session.inner.tools.register(BulkyTool).expect("bulky tool");
        let mut node = fallback_node(&fixture.session, ProviderId::Gguf);
        node.model.capabilities.as_mut().expect("capabilities").max_context = Some(8192);
        fixture.session.add_root(node).await.unwrap();
        fixture.session.run_turn("Que contient le dossier ?").await.unwrap();

        let requests = provider.requests.lock().expect("requests");
        let names: Vec<_> = requests[0].tools.iter().map(|tool| tool.name.as_str()).collect();
        assert!(!names.contains(&"deep_search"), "the bulky tool must be dropped: {names:?}");
        assert!(names.contains(&"read") && names.contains(&"list"));
        assert!(requests[0].system.contains("CONTEXTE RÉDUIT"));
    }

    #[tokio::test]
    async fn a_large_context_keeps_every_tool() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Gguf,
            vec![turn(vec![text("ok")], StopReason::EndTurn)],
        ));
        let fixture = fixture(SessionRunMode::Chat, vec![provider.clone()]);
        fixture.session.inner.tools.register(BulkyTool).expect("bulky tool");
        let mut node = fallback_node(&fixture.session, ProviderId::Gguf);
        node.model.capabilities.as_mut().expect("capabilities").max_context = Some(131_072);
        fixture.session.add_root(node).await.unwrap();
        fixture.session.run_turn("Bonjour").await.unwrap();
        let requests = provider.requests.lock().expect("requests");
        assert!(requests[0].tools.iter().any(|tool| tool.name == "deep_search"));
        assert!(!requests[0].system.contains("CONTEXTE RÉDUIT"));
    }

    #[tokio::test]
    async fn turn_after_cancel_succeeds_without_poisoning_token() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![vec![
                TurnEvent::TextDelta {
                    text: "Reprise réussie".into(),
                },
                TurnEvent::Completed {
                    reason: StopReason::EndTurn,
                },
            ]],
        ));
        let f = fixture(SessionRunMode::Chat, vec![provider]);
        f.session
            .add_root(node(
                &f.session,
                ProviderId::Mistral,
                PermissionMode::ReadOnly,
            ))
            .await
            .unwrap();
        f.session.cancel().await;
        let usage = f.session.run_turn("Nouveau tour après annulation").await.unwrap();
        assert_eq!(usage.rounds, 1);
    }

    #[tokio::test]
    async fn readonly_agent_entering_and_exiting_plan_mode_keeps_readonly() {
        let provider = Arc::new(ScriptedProvider::new(
            ProviderId::Mistral,
            vec![
                vec![
                    TurnEvent::ToolCallCompleted {
                        call: ProviderToolCall {
                            id: "p1".into(),
                            name: "enter_plan_mode".into(),
                            arguments: serde_json::json!({}),
                        },
                    },
                    TurnEvent::Completed {
                        reason: StopReason::ToolUse,
                    },
                ],
                vec![
                    TurnEvent::TextDelta {
                        text: "Plan lecture seule".into(),
                    },
                    TurnEvent::Completed {
                        reason: StopReason::EndTurn,
                    },
                ],
                vec![
                    TurnEvent::TextDelta {
                        text: "Toujours lecture seule".into(),
                    },
                    TurnEvent::Completed {
                        reason: StopReason::EndTurn,
                    },
                ],
            ],
        ));
        let f = fixture(SessionRunMode::Chat, vec![provider]);
        let agent = f
            .session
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
            tokio::spawn(async move { session.run_turn("Planifie").await })
        };
        let frame = next_matching(&mut events, |event| matches!(event, Event::PlanReady { .. })).await;
        let Event::PlanReady { request_id, .. } = frame.event else {
            unreachable!()
        };
        f.session.decide_plan(&request_id, PlanAnswer::Approve).unwrap();
        running.await.unwrap().unwrap();
        let tree = f.session.tree().await;
        assert_eq!(tree.get(&agent).unwrap().permissions.mode, PermissionMode::ReadOnly);
    }

    #[tokio::test]
    async fn turn_error_still_emits_session_error_and_turn_completed() {
        let f = fixture(SessionRunMode::Chat, vec![]);
        let mut events = f.session.subscribe();
        let result = f.session.run_turn("").await;
        assert!(result.is_err());
        let mut kinds = Vec::new();
        while let Ok(frame) = events.try_recv() {
            kinds.push(frame.event.kind());
        }
        assert!(kinds.contains(&"session_error"), "{kinds:?}");
        assert_eq!(kinds.last(), Some(&"turn_completed"));
    }
}
