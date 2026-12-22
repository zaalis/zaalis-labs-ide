use super::*;
use crate::types::ToolInvocation;
use zaalis_core::ModelBinding;

fn config() -> OpenAiConfig {
    OpenAiConfig::for_provider(ProviderId::Mistral, Some("key".into())).expect("config")
}

fn request() -> TurnRequest {
    TurnRequest::new(
        ModelBinding::new(ProviderId::Mistral, Some("mistral-medium-3-5".into())),
        "tu es un agent",
        vec![Message::user("bonjour")],
    )
}

#[test]
fn one_adapter_serves_every_openai_compatible_provider() {
    for provider in [
        ProviderId::Codex,
        ProviderId::Mistral,
        ProviderId::Kimi,
        ProviderId::Grok,
        ProviderId::Local,
        ProviderId::Gguf,
    ] {
        assert!(
            OpenAiConfig::for_provider(provider, None).is_some(),
            "{provider} doit être couvert"
        );
    }
    // The two with their own dialects are handled elsewhere.
    assert!(OpenAiConfig::for_provider(ProviderId::Claude, None).is_none());
    assert!(OpenAiConfig::for_provider(ProviderId::Gemini, None).is_none());
}

#[test]
fn local_engines_declare_serial_concurrency() {
    // The correction that keeps a team of agents on a local model from being
    // slower than running them one at a time.
    for provider in [ProviderId::Local, ProviderId::Gguf] {
        let config = OpenAiConfig::for_provider(provider, None).expect("config");
        assert_eq!(config.capabilities.max_concurrency, 1);
        assert!(!config.needs_key());
    }
    assert!(config().needs_key());
}

#[test]
fn the_request_carries_the_system_prompt_and_messages() {
    let body = build_request(&config(), &request(), true);
    assert_eq!(body["model"], "mistral-medium-3-5");
    assert_eq!(body["stream"], true);
    assert_eq!(body["messages"][0]["role"], "system");
    assert_eq!(body["messages"][1]["role"], "user");
    assert_eq!(body["messages"][1]["content"], "bonjour");
}

#[test]
fn tools_are_sent_in_the_native_format() {
    let tools = vec![ToolSpec {
        name: "read".into(),
        description: "Lire un fichier".into(),
        schema: json!({"type": "object", "properties": {"path": {"type": "string"}}}),
    }];
    let body = build_request(&config(), &request().with_tools(tools), true);
    assert_eq!(body["tools"][0]["type"], "function");
    assert_eq!(body["tools"][0]["function"]["name"], "read");
    assert_eq!(body["tool_choice"], "auto");
}

#[test]
fn kimi_normalises_strict_nested_function_schemas() {
    let tools = vec![ToolSpec {
        name: "glob".into(),
        description: "Lister".into(),
        schema: json!({
            "type":"object",
            "properties":{"kind":{"enum":["file","dir"]}},
            "oneOf":[{"type":"object","properties":{"action":{"const":"list"}}}]
        }),
    }];
    let kimi =
        OpenAiConfig::for_provider(ProviderId::Kimi, Some("key".into())).expect("config");
    let body = build_request(&kimi, &request().with_tools(tools), true);
    let schema = &body["tools"][0]["function"]["parameters"];

    assert_eq!(schema["properties"]["kind"]["type"], "string");
    assert_eq!(schema["oneOf"][0]["properties"]["action"]["type"], "string");
    assert_eq!(schema["oneOf"][0]["required"], json!([]));
}

#[test]
fn a_provider_without_native_tools_omits_them_entirely() {
    let mut config = OpenAiConfig::for_provider(ProviderId::Gguf, None).expect("config");
    config.capabilities.native_tools = false;
    let tools = vec![ToolSpec {
        name: "read".into(),
        description: String::new(),
        schema: json!({}),
    }];
    let body = build_request(&config, &request().with_tools(tools), true);
    assert!(body.get("tools").is_none());
}

#[test]
fn reasoning_effort_is_only_sent_where_it_is_supported() {
    let mut request = request();
    request.reasoning = ReasoningLevel(3);

    // Mistral has no effort knob.
    assert!(build_request(&config(), &request, true)
        .get("reasoning_effort")
        .is_none());

    let openai = OpenAiConfig::for_provider(ProviderId::Codex, None).expect("config");
    assert_eq!(
        build_request(&openai, &request, true)["reasoning_effort"],
        "high"
    );

    // Grok rejects the parameter outright, so it is never sent.
    let grok = OpenAiConfig::for_provider(ProviderId::Grok, None).expect("config");
    assert!(build_request(&grok, &request, true)
        .get("reasoning_effort")
        .is_none());
}

#[test]
fn reasoning_off_sends_nothing() {
    let openai = OpenAiConfig::for_provider(ProviderId::Codex, None).expect("config");
    let body = build_request(&openai, &request(), true);
    assert!(body.get("reasoning_effort").is_none());
}

#[test]
fn gguf_thinking_toggle_and_ultra_are_sent_to_llama_cpp() {
    let config = OpenAiConfig::for_provider(ProviderId::Gguf, None).expect("config");
    let off = build_request(&config, &request(), false);
    assert_eq!(off["chat_template_kwargs"]["enable_thinking"], false);
    assert!(off.get("reasoning_effort").is_none());
    let mut active = request();
    active.reasoning = ReasoningLevel(7);
    active.binding.capabilities = Some(zaalis_core::ModelCapabilities {
        reasoning: Some(zaalis_core::ReasoningMode::Effort),
        ..Default::default()
    });
    let on = build_request(&config, &active, false);
    assert_eq!(on["chat_template_kwargs"]["enable_thinking"], true);
    assert_eq!(on["reasoning_effort"], "max");
}

#[test]
fn a_tool_result_is_encoded_with_its_call_id() {
    let mut request = request();
    request.messages.push(Message::Assistant {
        text: String::new(),
        reasoning: None,
        tool_calls: vec![ToolInvocation {
            id: "c1".into(),
            name: "read".into(),
            arguments: json!({"path": "a.js"}),
        }],
        provider_state: None,
    });
    request
        .messages
        .push(Message::tool_result("c1", "read", "contenu"));

    let body = build_request(&config(), &request, true);
    let assistant = &body["messages"][2];
    assert_eq!(assistant["tool_calls"][0]["id"], "c1");
    // Arguments travel as a JSON *string*, which is what the dialect wants.
    assert_eq!(
        assistant["tool_calls"][0]["function"]["arguments"],
        r#"{"path":"a.js"}"#
    );
    let tool = &body["messages"][3];
    assert_eq!(tool["role"], "tool");
    assert_eq!(tool["tool_call_id"], "c1");
}

#[test]
fn images_are_dropped_for_providers_without_vision() {
    let mut request = request();
    request.messages = vec![Message::User {
        text: "décris".into(),
        images: vec![ImagePart {
            mime: "image/png".into(),
            data: "AAAA".into(),
        }],
    }];

    let mut vision = config();
    vision.capabilities.vision = true;
    let with_vision = build_request(&vision, &request, true);
    assert!(with_vision["messages"][1]["content"].is_array());

    let mut blind = config();
    blind.capabilities.vision = false;
    let without = build_request(&blind, &request, true);
    assert!(without["messages"][1]["content"].is_string());
}

#[test]
fn a_streamed_answer_becomes_text_deltas() {
    let mut parser = StreamParser::new();
    let mut events = parser.push(
        "data: {\"choices\":[{\"delta\":{\"content\":\"bon\"}}]}\n\n\
             data: {\"choices\":[{\"delta\":{\"content\":\"jour\"}}]}\n\n",
    );
    events.extend(parser.finish());

    let text: String = events
        .iter()
        .filter_map(|event| match event {
            TurnEvent::TextDelta { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(text, "bonjour");
    assert!(matches!(
        events.last(),
        Some(TurnEvent::Completed {
            reason: StopReason::EndTurn
        })
    ));
}

#[test]
fn a_stream_cut_before_its_end_marker_is_reported_as_truncated() {
    let mut cut = StreamParser::new();
    cut.push("data: {\"choices\":[{\"delta\":{\"content\":\"Je compile\"}}]}\n\n");
    assert!(WireParser::truncated(&cut));
    let mut finished = StreamParser::new();
    finished.push("data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\n");
    assert!(!WireParser::truncated(&finished));
    let mut done = StreamParser::new();
    done.push("data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n");
    assert!(!WireParser::truncated(&done));
}

#[test]
fn a_streamed_tool_call_is_reassembled() {
    let mut parser = StreamParser::new();
    let mut events = parser.push(
        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"read\",\"arguments\":\"\"}}]}}]}\n\n\
             data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"{\\\"path\\\":\"}}]}}]}\n\n\
             data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"a.js\\\"}\"}}]}}],\"finish_reason\":\"tool_calls\"}\n\n\
             data: [DONE]\n\n",
    );
    events.extend(parser.finish());

    let completed: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            TurnEvent::ToolCallCompleted { call } => Some(call),
            _ => None,
        })
        .collect();
    assert_eq!(completed.len(), 1);
    assert_eq!(completed[0].name, "read");
    assert_eq!(completed[0].arguments["path"], "a.js");
    assert!(matches!(
        events.last(),
        Some(TurnEvent::Completed {
            reason: StopReason::ToolUse
        })
    ));
}

#[test]
fn two_parallel_tool_calls_stay_separate() {
    let mut parser = StreamParser::new();
    let mut events = parser.push(
        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[\
             {\"index\":0,\"id\":\"a\",\"function\":{\"name\":\"read\",\"arguments\":\"{}\"}},\
             {\"index\":1,\"id\":\"b\",\"function\":{\"name\":\"grep\",\"arguments\":\"{}\"}}]}}]}\n\n",
    );
    events.extend(parser.finish());

    let names: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            TurnEvent::ToolCallCompleted { call } => Some(call.name.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(names, vec!["read", "grep"]);
}

#[test]
fn reasoning_deltas_are_recognised_under_any_spelling() {
    for key in ["reasoning_content", "reasoning", "thinking"] {
        let mut parser = StreamParser::new();
        let events = parser.push(&format!(
            "data: {{\"choices\":[{{\"delta\":{{\"{key}\":\"je réfléchis\"}}}}]}}\n\n"
        ));
        assert!(
            events
                .iter()
                .any(|event| matches!(event, TurnEvent::ReasoningDelta { .. })),
            "« {key} » doit produire un delta de raisonnement"
        );
    }
}

#[test]
fn usage_nested_in_the_final_choice_is_measured() {
    let mut parser = StreamParser::new();
    let mut events = Vec::new();
    parser.handle(&json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop","usage":{"prompt_tokens":7,"completion_tokens":3}}]}), &mut events);
    events.extend(parser.finish());
    let usage = events.iter().find_map(|event| match event { TurnEvent::Usage { usage } => Some(*usage), _ => None }).expect("usage");
    assert_eq!((usage.input_tokens, usage.output_tokens), (7, 3));
}

#[test]
fn usage_is_reported_when_the_provider_sends_it() {
    let mut parser = StreamParser::new();
    parser.push(
        "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":120,\"completion_tokens\":45}}\n\n",
    );
    let events = parser.finish();
    let usage = events.iter().find_map(|event| match event {
        TurnEvent::Usage { usage } => Some(*usage),
        _ => None,
    });
    let usage = usage.expect("usage");
    assert_eq!(usage.input_tokens, 120);
    assert_eq!(usage.output_tokens, 45);
}

#[test]
fn a_provider_error_inside_the_stream_becomes_a_failure_event() {
    let mut parser = StreamParser::new();
    let events = parser.push("data: {\"error\":{\"message\":\"quota dépassé\"}}\n\n");
    assert!(matches!(events[0], TurnEvent::Failed { .. }));
}

#[test]
fn a_malformed_chunk_does_not_abort_the_turn() {
    let mut parser = StreamParser::new();
    let mut events = parser.push("data: {not json}\n\n");
    assert!(events.is_empty());
    events.extend(parser.push("data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\n"));
    assert!(matches!(events[0], TurnEvent::TextDelta { .. }));
}

#[test]
fn a_non_streamed_response_produces_the_same_events() {
    // Same vocabulary whether or not the provider streams, so the runtime
    // never needs two code paths.
    let value = json!({
        "choices": [{
            "message": {"content": "réponse complète"},
            "finish_reason": "stop"
        }],
        "usage": {"prompt_tokens": 10, "completion_tokens": 5}
    });
    let events = parse_complete(&value);
    assert!(matches!(events[0], TurnEvent::TextDelta { .. }));
    assert!(events
        .iter()
        .any(|event| matches!(event, TurnEvent::Usage { .. })));
    assert!(matches!(
        events.last(),
        Some(TurnEvent::Completed {
            reason: StopReason::EndTurn
        })
    ));
}

#[test]
fn endpoints_are_built_without_double_slashes() {
    let mut config = config();
    config.base_url = "https://api.mistral.ai/v1/".into();
    assert_eq!(
        config.endpoint(),
        "https://api.mistral.ai/v1/chat/completions"
    );
}

#[test]
fn gguf_receives_tools_as_a_strict_json_protocol_not_natively() {
    let config = OpenAiConfig::for_provider(ProviderId::Gguf, None).expect("config");
    let tools = vec![ToolSpec {
        name: "read".into(),
        description: "Lire un fichier".into(),
        schema: json!({"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}),
    }];
    let request = TurnRequest::new(
        ModelBinding::new(ProviderId::Gguf, Some("local".into())),
        "tu es un agent",
        vec![Message::user("lis a.js")],
    )
    .with_tools(tools);
    let body = build_request(&config, &request, true);
    // No native tools for a provider that cannot call them…
    assert!(body.get("tools").is_none());
    // …the tool travels inside a system message describing the JSON protocol.
    let carries_protocol = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|message| message["role"] == "system")
        .any(|message| {
            let content = message["content"].as_str().unwrap_or("");
            content.contains("tool_call") && content.contains("read")
        });
    assert!(carries_protocol, "le protocole JSON doit décrire l'outil");
}

#[test]
fn gguf_merges_tool_instructions_into_the_initial_system_message() {
    let config = OpenAiConfig::for_provider(ProviderId::Gguf, None).expect("config");
    let request = TurnRequest::new(
        ModelBinding::new(ProviderId::Gguf, Some("local".into())),
        "tu es un agent",
        vec![Message::user("lis a.js")],
    )
    .with_tools(vec![ToolSpec {
        name: "read".into(),
        description: "Lire un fichier".into(),
        schema: json!({"type":"object"}),
    }]);

    let body = build_request(&config, &request, true);
    let messages = body["messages"]
        .as_array()
        .expect("messages");
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0]["role"], "system");
    assert!(messages[0]["content"].as_str().unwrap_or("").contains("tool_call"));
    assert_eq!(messages[1]["role"], "user");
}

#[test]
fn a_gguf_tool_result_is_replayed_as_user_text() {
    let value = encode_message(
        &Message::tool_result("c1", "read", "contenu"),
        ProviderId::Gguf,
        false,
        false,
    );
    assert_eq!(value["role"], "user");
    let content = value["content"].as_str().unwrap();
    assert!(content.contains("read") && content.contains("contenu"));
}

fn fallback_call(text: &str) -> Option<ToolInvocation> {
    match classify_fallback(text) {
        FallbackAnswer::Call { call, .. } => Some(call),
        _ => None,
    }
}

fn fallback_refusal(text: &str) -> Option<&'static str> {
    match classify_fallback(text) {
        FallbackAnswer::Invalid { reason, .. } => Some(reason),
        _ => None,
    }
}

#[test]
fn the_fallback_parser_is_strict_and_fail_closed() {
    // No envelope at all is ordinary text, even when it mentions the word.
    assert_eq!(classify_fallback("je vais lire le fichier"), FallbackAnswer::Text);
    assert_eq!(classify_fallback("la clé \"tool_call\" sert au protocole"), FallbackAnswer::Text);
    // Prose after the call, empty name, non-object args: refused with a reason.
    assert_eq!(
        fallback_refusal("Voici : {\"tool_call\":{\"name\":\"read\"}} — fait"),
        Some("du texte suit l'appel JSON")
    );
    assert_eq!(fallback_refusal("{\"tool_call\":{\"name\":\"\"}}"), Some("nom d'outil manquant"));
    assert_eq!(
        fallback_refusal("{\"tool_call\":{\"name\":\"read\",\"arguments\":42}}"),
        Some("les arguments doivent être un objet JSON")
    );
    assert_eq!(
        fallback_refusal("{\"tool_call\":{\"name\":\"read\",\"arguments\":{\"path\":"),
        Some("JSON mal formé ou incomplet")
    );

    let call = fallback_call(
        "{\"tool_call\":{\"name\":\"read\",\"arguments\":{\"path\":\"a.js\"}}}",
    )
    .expect("valid envelope");
    assert_eq!(call.name, "read");
    assert_eq!(call.arguments["path"], "a.js");

    // A single code fence is tolerated; a missing arguments object defaults.
    let fenced = fallback_call("```json\n{\"tool_call\":{\"name\":\"grep\"}}\n```")
        .expect("fenced envelope");
    assert_eq!(fenced.name, "grep");
    assert_eq!(fenced.arguments, json!({}));
    let announced = fallback_call(
        "Je vais vérifier quelle version de Blender est installée.\n```json\n{\"tool_call\":{\"name\":\"run\",\"arguments\":{\"command\":\"blender --version\"}}}\n```",
    )
    .expect("a short preface followed by one tool block");
    assert_eq!(announced.name, "run");
    assert_eq!(announced.arguments["command"], "blender --version");
    assert_eq!(
        fallback_refusal("```json\n{\"tool_call\":{\"name\":\"run\"}}\n```\nEncore du texte"),
        Some("du texte suit l'appel JSON")
    );
    assert_eq!(
        fallback_refusal("```json\n{\"tool_call\":{\"name\":\"run\"}}\n```\n```json\n{\"tool_call\":{\"name\":\"read\"}}\n```"),
        Some("plusieurs appels dans la même réponse")
    );
    assert_eq!(
        fallback_refusal("{\"tool_call\":{\"name\":\"list\"}}\n{\"tool_call\":{\"name\":\"read\"}}"),
        Some("plusieurs appels dans la même réponse")
    );
}

/// The exact answers Qwen3.5-9B (GGUF, llama.cpp b9690) gave to « analyse
/// et dit moi que contien le projet », recorded on the wire. Each is a
/// valid call after an announcement, without a fence; all used to be
/// reported as « appel d'outil invalide ».
#[test]
fn recorded_local_model_answers_are_read_as_calls() {
    let recorded = [
        ("Je vais analyser le contenu du projet `firenow` situé dans `C:\\Users\\boque\\Desktop\\firenow`.\n\nCommençons par lister le contenu du dossier pour comprendre sa structure.\n\n{\"tool_call\":{\"name\":\"list\",\"arguments\":{\"path\":\"C:\\\\Users\\\\boque\\\\Desktop\\\\firenow\"}}}", "list"),
        ("Je vais d'abord explorer la structure du projet pour comprendre son architecture et son code actuel, puis je proposerai des axes d'amélioration.\n\n{\"tool_call\":{\"name\":\"tree\",\"arguments\":{\"depth\":3,\"max\":10,\"path\":\"C:\\\\Users\\\\boque\\\\Desktop\\\\firenow\"}}}", "tree"),
        ("Je vais analyser la structure du projet `firenow`.\n\nD'abord, je vais afficher l'arborescence complète du projet pour voir les fichiers et dossiers principaux.\n</think>\n\n{\"tool_call\":{\"name\":\"tree\",\"arguments\":{}}}", "tree"),
        ("Je vais analyser la structure du projet **firenow** pour voir ce qu'il contient.\n\n{\"tool_call\":{\"name\":\"list\",\"arguments\":{\"path\":\".\"}}}", "list"),
    ];
    for (answer, tool) in recorded {
        let call = fallback_call(answer).unwrap_or_else(|| panic!("appel non reconnu : {answer}"));
        assert_eq!(call.name, tool);
        assert!(call.arguments.is_object());
    }
    let FallbackAnswer::Call { visible_end, .. } = classify_fallback(recorded[0].0) else {
        unreachable!()
    };
    assert!(recorded[0].0[..visible_end].trim_end().ends_with("sa structure."));
}

#[test]
fn tagged_and_double_encoded_calls_are_accepted() {
    let hermes = fallback_call(
        "Je regarde.\n<tool_call>\n{\"name\": \"read\", \"arguments\": {\"path\": \"a.js\"}}\n</tool_call>",
    )
    .expect("Hermes/Qwen tagged call");
    assert_eq!((hermes.name.as_str(), &hermes.arguments["path"]), ("read", &json!("a.js")));
    let wrapped = fallback_call("<tool_call>{\"tool_call\":{\"name\":\"list\",\"arguments\":{}}}</tool_call>")
        .expect("our envelope inside tags");
    assert_eq!(wrapped.name, "list");
    let encoded = fallback_call("{\"tool_call\":{\"name\":\"read\",\"arguments\":\"{\\\"path\\\":\\\"b.js\\\"}\"}}")
        .expect("arguments serialised as a string");
    assert_eq!(encoded.arguments["path"], "b.js");
    assert!(fallback_call("{\"tool_call\":{\"name\":\"read\",\"arguments\":\"b.js\"}}").is_none());
    // Without the tag, a bare {"name":…} object is ordinary JSON, not a call.
    assert_eq!(classify_fallback("{\"name\":\"read\"}"), FallbackAnswer::Text);
}

#[test]
fn reasoning_tags_never_reach_the_visible_text() {
    assert_eq!(strip_reasoning_tags("a\n</think>\n\nb"), "a\n\n\nb");
    assert_eq!(strip_reasoning_tags("<think>plan</think>réponse"), "réponse");
    assert_eq!(strip_reasoning_tags("x<think>sans fin"), "x");
}

fn offered(names: &[&str]) -> Vec<ToolSpec> {
    names
        .iter()
        .map(|name| ToolSpec {
            name: (*name).into(),
            description: String::new(),
            schema: json!({"type":"object"}),
        })
        .collect()
}

fn completed_call(events: &[TurnEvent]) -> Option<&ToolInvocation> {
    events.iter().find_map(|event| match event {
        TurnEvent::ToolCallCompleted { call } => Some(call),
        _ => None,
    })
}

/// The exact answers a q4 GGUF model gave when native tools were offered.
const RECORDED_LOCAL_SHAPES: [&str; 3] = [
    "```json\n{\n  \"name\": \"spawn_agent\",\n  \"arguments\": {\n    \"objective\": \"Rassembler la documentation XVD\",\n    \"role\": {\"name\": \"docs\", \"label\": \"Docs\"}\n  }\n}\n```",
    "```xml\n<function_calls>\n    {\"name\": \"spawn_agent\", \"arguments\": {\"objective\": \"Rassembler la documentation XVD\", \"role\": {\"name\": \"doc\", \"label\": \"Doc\"}}}\n</function_calls>\n```",
    "Je lance la recherche.\n{\"name\": \"spawn_agent\", \"parameters\": {\"objective\": \"Rassembler la documentation XVD\"}}",
];

#[test]
fn gguf_recovers_calls_written_in_local_model_shapes() {
    for native in [true, false] {
        for answer in RECORDED_LOCAL_SHAPES {
            let mut parser = StreamParser::for_provider(ProviderId::Gguf)
                .for_gguf(native, &offered(&["spawn_agent", "read"]));
            let mut events = parser.push(&sse(answer));
            events.extend(parser.finish());
            let call = completed_call(&events)
                .unwrap_or_else(|| panic!("appel non récupéré (natif={native}) : {answer}"));
            assert_eq!(call.name, "spawn_agent");
            assert_eq!(call.arguments["objective"], "Rassembler la documentation XVD");
            let shown = visible_text(&events);
            assert!(!shown.contains("\"name\"") && !shown.contains("function_calls"), "JSON affiché : {shown}");
            let state = events.iter().find_map(|event| match event {
                TurnEvent::AssistantState { state } => Some(state.value.clone()),
                _ => None,
            }).expect("state");
            // Native mode replays a real call and no JSON in the content;
            // the text protocol keeps the call in the content, as before.
            assert_eq!(state.get("tool_calls").is_some(), native, "{state}");
            if native {
                assert!(!state["content"].as_str().unwrap_or("").contains("spawn_agent"), "{state}");
            }
        }
    }
}

fn gguf_answer(native: bool, answer: &str, finish: Option<&str>) -> Vec<TurnEvent> {
    let mut parser = StreamParser::for_provider(ProviderId::Gguf)
        .for_gguf(native, &offered(&["spawn_agent", "read"]));
    let mut events = parser.push(&sse(answer));
    if let Some(reason) = finish {
        events.extend(parser.push(&format!("data: {}\n\n", json!({"choices":[{"delta":{},"finish_reason":reason}]}))));
    }
    events.extend(parser.finish());
    events
}

#[test]
fn gguf_recovers_the_other_shapes_recorded_live() {
    // Recorded from q4_k_m against llama.cpp b9690.
    let missing_brace = "Bien sûr.\n\n{\"tool_call\":{\"name\":\"spawn_agent\",\"arguments\":{\"objective\":\"Rassembler la documentation XVD\",\"role\":{\"label\":\"Docs\",\"name\":\"docs\"}}}";
    let fenced_missing_brace = "Voici l'appel :\n\n```json\n{\"tool_call\":{\"name\":\"spawn_agent\",\"arguments\":{\"objective\":\"Rassembler la documentation XVD\",\"role\":{\"label\":\"Docs\"}}}\n```";
    let tools_tag = "```xml\n<tools>\n  {\n    \"name\": \"spawn_agent\",\n    \"arguments\": {\"objective\": \"Rassembler la documentation XVD\", \"role\": {\"label\": \"Expert\"}}\n  }\n</tools>\n```";
    let attributes = "```xml\n<spawn_agent objective=\"Rassembler la documentation XVD\" role=\"researcher\"/>\n```";
    let xml_wrapper = "<xml>\n  {\"name\": \"spawn_agent\", \"arguments\": {\"objective\": \"Rassembler la documentation XVD\", \"role\": {\"label\": \"Assistant\"}}}\n</xml>";
    let response_wrapper = "```xml\n<response>\n  {\"name\": \"spawn_agent\", \"arguments\": {\n    \"objective\": \"Rassembler la documentation XVD\"\n  }}\n</response>\n```";
    for native in [true, false] {
        for answer in [missing_brace, fenced_missing_brace, tools_tag, attributes, xml_wrapper, response_wrapper] {
            let events = gguf_answer(native, answer, Some("stop"));
            let call = completed_call(&events).unwrap_or_else(|| panic!("non récupéré (natif={native}) : {answer}"));
            assert_eq!(call.name, "spawn_agent");
            assert_eq!(call.arguments["objective"], "Rassembler la documentation XVD");
        }
    }
    let call = completed_call(&gguf_answer(true, attributes, None)).cloned().unwrap();
    assert_eq!(call.arguments["role"], "researcher");
}

#[test]
fn a_call_cut_by_the_token_limit_is_never_completed() {
    let cut = "{\"tool_call\":{\"name\":\"spawn_agent\",\"arguments\":{\"objective\":\"Rassembler la documentation XVD\",\"role\":{\"label\":\"Docs\"}}}";
    let events = gguf_answer(false, cut, Some("length"));
    assert!(completed_call(&events).is_none());
    // A cut string can never be completed, whatever the finish reason.
    let events = gguf_answer(false, "{\"tool_call\":{\"name\":\"read\",\"arguments\":{\"path\":\"a.j", Some("stop"));
    assert!(completed_call(&events).is_none());
}

#[test]
fn strict_mode_keeps_its_old_rules() {
    // Without offered tools (non-GGUF fallback) nothing new is accepted.
    assert_eq!(classify_text_call("<tools>{\"name\":\"read\",\"arguments\":{}}</tools>", &[], true), FallbackAnswer::Text);
    assert_eq!(classify_text_call("<read path=\"a.js\"/>", &[], true), FallbackAnswer::Text);
    assert!(matches!(
        classify_text_call("{\"tool_call\":{\"name\":\"read\",\"arguments\":{}}", &[], true),
        FallbackAnswer::Invalid { .. }
    ));
}

#[test]
fn a_loose_shape_needs_an_offered_tool_name_and_arguments() {
    let tools = offered(&["read"]);
    for (answer, expect_call) in [
        ("{\"name\": \"read\", \"arguments\": {\"path\": \"a.js\"}}", true),
        // Not an offered tool: an ordinary JSON answer.
        ("Exemple : {\"name\": \"Alice\", \"arguments\": {\"age\": 3}}", false),
        // An offered name but no arguments: data, not a call.
        ("{\"name\": \"read\"}", false),
    ] {
        let mut parser = StreamParser::for_provider(ProviderId::Gguf).for_gguf(true, &tools);
        let mut events = parser.push(&sse(answer));
        events.extend(parser.finish());
        assert_eq!(completed_call(&events).is_some(), expect_call, "{answer}");
        if !expect_call {
            assert_eq!(visible_text(&events), answer, "le texte doit rester affiché");
        }
    }
}

#[test]
fn gguf_native_mode_never_asks_for_a_json_correction() {
    let mut parser = StreamParser::for_provider(ProviderId::Gguf).for_gguf(true, &offered(&["read"]));
    let mut events = parser.push(&sse("{\"tool_call\":{\"name\":\"read\",\"arguments\":{\"path\":"));
    events.extend(parser.finish());
    assert!(!events.iter().any(|event| matches!(event, TurnEvent::InvalidToolCall { .. })));
    assert!(completed_call(&events).is_none());

    // The text protocol still reports it, as before.
    let mut parser = StreamParser::for_provider(ProviderId::Gguf).for_gguf(false, &offered(&["read"]));
    let mut events = parser.push(&sse("{\"tool_call\":{\"name\":\"read\",\"arguments\":{\"path\":"));
    events.extend(parser.finish());
    assert!(events.iter().any(|event| matches!(event, TurnEvent::InvalidToolCall { .. })));
}

#[test]
fn a_native_gguf_call_parsed_by_llama_cpp_is_kept_as_is() {
    let mut parser = StreamParser::for_provider(ProviderId::Gguf).for_gguf(true, &offered(&["read"]));
    let chunk = format!("data: {}\n\n", json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_x","function":{"name":"read","arguments":"{\"path\":\"a.js\"}"}}]},"finish_reason":"tool_calls"}]}));
    let mut events = parser.push(&chunk);
    events.extend(parser.finish());
    let call = completed_call(&events).expect("native call");
    assert_eq!((call.id.as_str(), call.name.as_str()), ("call_x", "read"));
    assert_eq!(events.iter().filter(|event| matches!(event, TurnEvent::ToolCallCompleted { .. })).count(), 1);
}

#[test]
fn cloud_providers_do_not_read_calls_out_of_text() {
    // The same text from a cloud model stays text: only GGUF salvages.
    for provider in [ProviderId::Codex, ProviderId::Mistral, ProviderId::Grok, ProviderId::Kimi, ProviderId::Local] {
        let mut parser = StreamParser::for_provider(provider).with_fallback_tools(false);
        let mut events = parser.push(&sse(RECORDED_LOCAL_SHAPES[0]));
        events.extend(parser.finish());
        assert!(completed_call(&events).is_none(), "{provider}");
        assert_eq!(visible_text(&events), RECORDED_LOCAL_SHAPES[0], "{provider}");
    }
}

#[test]
fn a_gguf_binding_with_native_tools_sends_them_natively() {
    let config = OpenAiConfig::for_provider(ProviderId::Gguf, None).expect("config");
    let mut binding = ModelBinding::new(ProviderId::Gguf, Some("local".into()));
    binding.capabilities = Some(zaalis_core::ModelCapabilities { native_tools: Some(true), ..Default::default() });
    let request = TurnRequest::new(binding, "tu es un agent", vec![Message::user("lis a.js")])
        .with_tools(offered(&["read"]));
    let body = build_request(&config, &request, true);
    assert_eq!(body["tools"][0]["function"]["name"], "read");
    let system = body["messages"][0]["content"].as_str().unwrap_or("");
    assert!(!system.contains("tool_call"), "pas de protocole texte en mode natif : {system}");
}

/// Live check against a running llama-server (`ZAALIS_LIVE_GGUF_URL`,
/// e.g. http://127.0.0.1:8097/v1). Ignored by default: it needs a GPU,
/// a model and a few seconds per round.
#[tokio::test]
#[ignore]
async fn live_gguf_spawn_agent_call_in_both_modes() {
    use futures_util::StreamExt;
    let Ok(url) = std::env::var("ZAALIS_LIVE_GGUF_URL") else { return };
    let rounds: usize = std::env::var("ZAALIS_LIVE_ROUNDS").ok().and_then(|v| v.parse().ok()).unwrap_or(3);
    let tools = vec![
        ToolSpec {
            name: "spawn_agent".into(),
            description: "Créer un sous-agent.".into(),
            schema: json!({"type":"object","properties":{"objective":{"type":"string"},
                "role":{"type":"object","properties":{"name":{"type":"string"},"label":{"type":"string"}},"required":["label"]}},
                "required":["objective"]}),
        },
        ToolSpec {
            name: "read".into(),
            description: "Lire un fichier.".into(),
            schema: json!({"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}),
        },
    ];
    let provider = OpenAiProvider::new(
        OpenAiConfig::for_provider(ProviderId::Gguf, None).expect("config").with_base_url(url),
    )
    .expect("provider");
    for native in [true, false] {
        let mut recovered = 0;
        for _ in 0..rounds {
            let mut binding = ModelBinding::new(ProviderId::Gguf, Some("local".into()));
            binding.capabilities = Some(zaalis_core::ModelCapabilities { native_tools: Some(native), ..Default::default() });
            let mut request = TurnRequest::new(
                binding,
                "Tu es un agent de développement. Utilise les outils fournis quand une action est nécessaire.",
                vec![Message::user("Lance un sous-agent qui rassemble la documentation sur le format XVD de la Xbox.")],
            )
            .with_tools(tools.clone());
            request.max_output_tokens = Some(800);
            let mut stream = provider.stream_turn(request, CancellationToken::new()).await.expect("stream");
            let mut events = Vec::new();
            while let Some(event) = stream.next().await { events.push(event); }
            match completed_call(&events) {
                Some(call) if call.name == "spawn_agent" && call.arguments.get("objective").is_some() => recovered += 1,
                other => {
                    let raw = events.iter().find_map(|event| match event {
                        TurnEvent::AssistantState { state } => Some(state.value["content"].to_string()),
                        _ => None,
                    });
                    let invalid = events.iter().find_map(|event| match event {
                        TurnEvent::InvalidToolCall { reason } => Some(reason.clone()),
                        _ => None,
                    });
                    eprintln!("natif={native}: pas d'appel ({other:?}, refus={invalid:?}) ; brut = {raw:?}");
                }
            }
        }
        eprintln!("natif={native}: {recovered}/{rounds} appels spawn_agent exploitables");
    }
}

fn visible_text(events: &[TurnEvent]) -> String {
    events
        .iter()
        .filter_map(|event| match event {
            TurnEvent::TextDelta { text } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

fn sse(content: &str) -> String {
    format!("data: {}\n\n", json!({"choices":[{"delta":{"content": content}}]}))
}

#[test]
fn a_fallback_announcement_streams_while_the_envelope_is_held_back() {
    let mut parser = StreamParser::for_provider(ProviderId::Gguf);
    let mut early = parser.push(&sse("Je vais lister "));
    early.extend(parser.push(&sse("le dossier.\n\n")));
    assert_eq!(visible_text(&early), "Je vais lister le dossier.\n\n");
    let held = parser.push(&sse("{\"tool_call\":{\"name\":\"list\",\"arguments\":{}}}"));
    assert!(visible_text(&held).is_empty(), "le JSON du protocole ne doit jamais s'afficher");
    let events = parser.finish();
    assert!(!visible_text(&events).contains("tool_call"));
    assert!(events.iter().any(|event| matches!(event, TurnEvent::ToolCallCompleted { call } if call.name == "list")));
}

#[test]
fn a_partial_marker_is_kept_until_it_is_resolved() {
    let mut parser = StreamParser::for_provider(ProviderId::Gguf);
    let first = parser.push(&sse("Réponse finale </thi"));
    assert_eq!(visible_text(&first), "Réponse finale ");
    let mut events = parser.push(&sse("nk> sans outil."));
    events.extend(parser.finish());
    assert_eq!(visible_text(&events), " sans outil.");
    assert!(events.iter().any(|event| matches!(event, TurnEvent::Completed { reason: StopReason::EndTurn })));
}

#[test]
fn plain_text_with_braces_is_shown_whole_at_the_end() {
    let mut parser = StreamParser::for_provider(ProviderId::Gguf);
    let mut events = parser.push(&sse("La config vaut {\"port\": 3000} par défaut."));
    events.extend(parser.finish());
    assert_eq!(visible_text(&events), "La config vaut {\"port\": 3000} par défaut.");
    assert!(!events.iter().any(|event| matches!(event, TurnEvent::InvalidToolCall { .. } | TurnEvent::ToolCallCompleted { .. })));
}

#[test]
fn a_gguf_stream_emitting_the_envelope_yields_one_tool_call() {
    let envelope = "Je vais lire le fichier.\n```json\n{\"tool_call\":{\"name\":\"read\",\"arguments\":{\"path\":\"a.js\"}}}\n```";
    let chunk = format!(
        "data: {}\n\n",
        json!({"choices":[{"delta":{"content": envelope}}]})
    );
    let mut parser = StreamParser::for_provider(ProviderId::Gguf);
    let streamed = parser.push(&chunk);
    // The announcement is shown; the fenced envelope never is.
    assert_eq!(visible_text(&streamed), "Je vais lire le fichier.\n");
    let events = parser.finish();
    assert!(!events.iter().any(|event| matches!(event, TurnEvent::TextDelta { .. })));
    let call = events
        .iter()
        .find_map(|event| match event {
            TurnEvent::ToolCallCompleted { call } => Some(call),
            _ => None,
        })
        .expect("the envelope must become a tool call");
    assert_eq!(call.name, "read");
    assert_eq!(call.arguments["path"], "a.js");
    let state = events.iter().find_map(|event| match event {
        TurnEvent::AssistantState { state } => Some(state.clone()),
        _ => None,
    }).expect("assistant state");
    let replay = encode_message(
        &Message::Assistant {
            text: String::new(),
            reasoning: None,
            tool_calls: vec![call.clone()],
            provider_state: Some(state),
        },
        ProviderId::Gguf,
        false,
        false,
    );
    assert!(replay["content"].as_str().unwrap_or("").contains("tool_call"));
    assert!(matches!(
        events.last(),
        Some(TurnEvent::Completed {
            reason: StopReason::ToolUse
        })
    ));
}

#[test]
fn ordinary_gguf_text_is_not_mistaken_for_a_tool_call() {
    let chunk = format!(
        "data: {}\n\n",
        json!({"choices":[{"delta":{"content":"Voici la réponse en texte."}}]})
    );
    let mut parser = StreamParser::for_provider(ProviderId::Gguf);
    // Plain text streams as it arrives instead of appearing all at the end.
    assert_eq!(visible_text(&parser.push(&chunk)), "Voici la réponse en texte.");
    let events = parser.finish();
    assert!(!events.iter().any(|event| matches!(event, TurnEvent::TextDelta { .. })));
    assert!(!events
        .iter()
        .any(|event| matches!(event, TurnEvent::ToolCallCompleted { .. })));
    assert!(matches!(
        events.last(),
        Some(TurnEvent::Completed {
            reason: StopReason::EndTurn
        })
    ));
}

#[test]
fn malformed_gguf_tool_output_is_reported_without_showing_the_internal_json() {
    let chunk = format!(
        "data: {}\n\n",
        json!({"choices":[{"delta":{"content":"```json\n{\"tool_call\":{\"name\":\"run\"}}\n```\nTerminé"}}]})
    );
    let mut parser = StreamParser::for_provider(ProviderId::Gguf);
    assert!(parser.push(&chunk).is_empty());
    let events = parser.finish();
    assert!(!events.iter().any(|event| matches!(event, TurnEvent::ToolCallCompleted { .. })));
    assert!(!visible_text(&events).contains("tool_call"));
    // The runtime decides between a correction round and a visible notice.
    assert!(events.iter().any(|event| matches!(event, TurnEvent::InvalidToolCall { reason } if reason == "du texte suit l'appel JSON")));
}

#[test]
fn openai_reasoning_models_get_the_parameters_they_accept() {
    let mut request = TurnRequest::new(
        zaalis_core::ModelBinding::new(ProviderId::Codex, Some("gpt-5.6".into())),
        "s",
        vec![Message::user("u")],
    );
    request.max_output_tokens = Some(100);
    request.temperature = Some(0.0);
    let official = OpenAiConfig::for_provider(ProviderId::Codex, Some("k".into())).expect("openai");
    let body = build_request(&official, &request, false);
    assert_eq!(body["max_completion_tokens"], 100);
    assert!(body.get("max_tokens").is_none() && body.get("temperature").is_none());
    let gateway = OpenAiConfig::compat("http://localhost:1/v1", None);
    let body = build_request(&gateway, &request, false);
    assert_eq!(body["max_tokens"], 100);
    assert!(body.get("temperature").is_some());
}
