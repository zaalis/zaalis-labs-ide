//! The OpenAI chat-completions dialect.
//!
//! One adapter covers six of the eight providers zaalis supports — OpenAI,
//! Mistral, Moonshot, xAI, Ollama and llama.cpp — because they all speak this
//! wire format. Only the base URL, the auth header and the reasoning knob
//! differ, and those are configuration rather than code.

use crate::sse::{SseDecoder, DONE};
use crate::transport::{self, WireParser};
use crate::types::{
    Capabilities, ImagePart, Message, ModelProvider, ProviderError, ProviderErrorKind,
    ProviderState, ProviderStream, StopReason, ToolCallAccumulator, ToolInvocation, ToolSpec,
    TurnEvent, TurnRequest,
};
use async_trait::async_trait;
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;
use tokio_util::sync::CancellationToken;
use zaalis_core::{ProviderId, ReasoningLevel, Usage};

/// How the API key travels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthScheme {
    Bearer,
    /// Anthropic's `x-api-key`, kept here so the same builder serves both.
    XApiKey,
}

/// How a provider expects the reasoning slider to be expressed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReasoningStyle {
    /// Not supported; the field is omitted.
    None,
    /// `reasoning_effort: "low" | "medium" | "high"`.
    Effort,
}

/// Endpoint configuration for one OpenAI-compatible provider.
#[derive(Debug, Clone)]
pub struct OpenAiConfig {
    pub provider: ProviderId,
    pub base_url: String,
    pub api_key: Option<String>,
    pub auth: AuthScheme,
    pub default_model: String,
    pub reasoning: ReasoningStyle,
    pub capabilities: Capabilities,
}

impl OpenAiConfig {
    /// Defaults for each provider that speaks this dialect.
    ///
    /// The base URLs match what `server.js` already calls, so the Rust path is a
    /// drop-in for the existing `/api/chat` behaviour.
    pub fn for_provider(provider: ProviderId, api_key: Option<String>) -> Option<Self> {
        let (base_url, default_model, reasoning, capabilities) = match provider {
            ProviderId::Codex => (
                "https://api.openai.com/v1",
                "gpt-6.2-astra",
                ReasoningStyle::Effort,
                Capabilities {
                    reasoning: true,
                    vision: true,
                    max_context: 1_050_000,
                    max_concurrency: 6,
                    ..Capabilities::default()
                },
            ),
            ProviderId::Mistral => (
                "https://api.mistral.ai/v1",
                "mistral-medium-3-5",
                ReasoningStyle::None,
                Capabilities {
                    reasoning: true,
                    streamed_reasoning: true,
                    vision: false,
                    max_context: 128_000,
                    max_concurrency: 4,
                    ..Capabilities::default()
                },
            ),
            ProviderId::Kimi => (
                "https://api.moonshot.ai/v1",
                "kimi-k3.1-pro",
                ReasoningStyle::None,
                Capabilities {
                    reasoning: true,
                    max_context: 1_000_000,
                    max_concurrency: 4,
                    ..Capabilities::default()
                },
            ),
            ProviderId::Grok => (
                "https://api.x.ai/v1",
                "grok-4.7",
                // The grok-4.x models reason natively and reject
                // `reasoning_effort` outright, so it is never sent.
                ReasoningStyle::None,
                Capabilities {
                    reasoning: true,
                    vision: true,
                    max_context: 500_000,
                    max_concurrency: 4,
                    ..Capabilities::default()
                },
            ),
            ProviderId::Local => (
                // Ollama's OpenAI-compatible surface. Using it instead of
                // `/api/chat` is what gives local models native tool calling.
                "http://127.0.0.1:11434/v1",
                "llama3",
                ReasoningStyle::None,
                Capabilities {
                    native_tools: true,
                    parallel_tool_calls: false,
                    max_context: 32_768,
                    // One model in memory: extra concurrent requests queue at
                    // best and force a reload at worst.
                    max_concurrency: 1,
                    ..Capabilities::default()
                },
            ),
            ProviderId::Gguf => (
                "http://127.0.0.1:8091/v1",
                "local",
                ReasoningStyle::None,
                Capabilities {
                    native_tools: false,
                    parallel_tool_calls: false,
                    max_context: 32_768,
                    max_concurrency: 1,
                    ..Capabilities::default()
                },
            ),
            // These two have their own dialects, and a compatible endpoint has
            // no fixed URL: see [`OpenAiConfig::compat`].
            ProviderId::Claude | ProviderId::Gemini | ProviderId::Compat => return None,
        };

        Some(Self {
            provider,
            base_url: base_url.to_owned(),
            api_key,
            auth: AuthScheme::Bearer,
            default_model: default_model.to_owned(),
            reasoning,
            capabilities,
        })
    }

    /// A user-configured OpenAI-compatible endpoint. The key is optional because
    /// a self-hosted server (LM Studio, vLLM…) often runs without one.
    pub fn compat(base_url: impl Into<String>, api_key: Option<String>) -> Self {
        Self {
            provider: ProviderId::Compat,
            base_url: base_url.into().trim_end_matches('/').to_owned(),
            api_key: api_key.filter(|key| !key.trim().is_empty()),
            auth: AuthScheme::Bearer,
            default_model: String::new(),
            // The per-model facts sent by the server decide; nothing is sent
            // by default because unknown fields make some gateways fail.
            reasoning: ReasoningStyle::None,
            capabilities: Capabilities {
                reasoning: true,
                streamed_reasoning: true,
                max_context: 128_000,
                max_concurrency: 4,
                ..Capabilities::default()
            },
        }
    }

    /// Point at a different endpoint (self-hosted gateway, proxy, custom port).
    pub fn with_base_url(mut self, base_url: impl Into<String>) -> Self {
        self.base_url = base_url.into();
        self
    }

    pub fn endpoint(&self) -> String {
        format!("{}/chat/completions", self.base_url.trim_end_matches('/'))
    }

    /// Whether a local engine needs no key at all. A compatible endpoint is
    /// registered with its key when it needs one, so the server decides.
    pub fn needs_key(&self) -> bool {
        !self.provider.is_local() && self.provider != ProviderId::Compat
    }
}

/// HTTP implementation for every OpenAI-compatible endpoint.
#[derive(Debug, Clone)]
pub struct OpenAiProvider {
    client: reqwest::Client,
    config: OpenAiConfig,
}

impl OpenAiProvider {
    pub fn new(config: OpenAiConfig) -> Result<Self, ProviderError> {
        let client = transport::client()?;
        Ok(Self { client, config })
    }

    pub fn config(&self) -> &OpenAiConfig {
        &self.config
    }

    fn headers(&self) -> Result<HeaderMap, ProviderError> {
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        if self.config.needs_key() && self.config.api_key.as_deref().is_none_or(str::is_empty) {
            return Err(ProviderError::auth(format!(
                "aucune clé API configurée pour {}",
                self.config.provider.vendor()
            )));
        }
        if let Some(key) = self.config.api_key.as_deref().filter(|key| !key.is_empty()) {
            let (name, value) = match self.config.auth {
                AuthScheme::Bearer => (
                    AUTHORIZATION,
                    HeaderValue::from_str(&format!("Bearer {key}")),
                ),
                AuthScheme::XApiKey => (
                    reqwest::header::HeaderName::from_static("x-api-key"),
                    HeaderValue::from_str(key),
                ),
            };
            headers.insert(
                name,
                value.map_err(|_| ProviderError::auth("clé API invalide"))?,
            );
        }
        Ok(headers)
    }
}

#[async_trait]
impl ModelProvider for OpenAiProvider {
    fn id(&self) -> ProviderId {
        self.config.provider
    }

    fn capabilities(&self) -> Capabilities {
        self.config.capabilities
    }

    fn default_model(&self) -> &str {
        &self.config.default_model
    }

    async fn stream_turn(
        &self,
        request: TurnRequest,
        cancel: CancellationToken,
    ) -> Result<ProviderStream, ProviderError> {
        if request.binding.provider != self.config.provider {
            return Err(ProviderError::invalid(format!(
                "binding {} envoyé au provider {}",
                request.binding.provider, self.config.provider
            )));
        }
        let response = transport::send(
            self.client
                .post(self.config.endpoint())
                .headers(self.headers()?)
                .json(&build_request(&self.config, &request, true)),
            &cancel,
            self.config.provider.is_local(),
        )
        .await?;
        let native = self.config.capabilities.for_binding(&request.binding).native_tools;
        let parser = StreamParser::for_provider(self.config.provider);
        let parser = if self.config.provider == ProviderId::Gguf {
            parser.for_gguf(native, &request.tools)
        } else {
            parser.with_fallback_tools(!native && !request.tools.is_empty())
        };
        Ok(transport::stream_response(response, cancel, parser))
    }
}

/// Build the request body.
fn is_openai_reasoning_model(model: &str) -> bool {
    let bytes = model.as_bytes();
    model.starts_with("gpt-5") || (bytes.first() == Some(&b'o') && bytes.get(1).is_some_and(u8::is_ascii_digit))
}

pub fn build_request(config: &OpenAiConfig, request: &TurnRequest, stream: bool) -> Value {
    let capabilities = config.capabilities.for_binding(&request.binding);
    let model = request
        .binding
        .model
        .clone()
        .unwrap_or_else(|| config.default_model.clone());

    let mut system = request.system.trim().to_owned();
    // A provider without native tool calling (GGUF/llama.cpp) is given the tools
    // as a strict JSON protocol instead. The instructions and the parser in
    // `finish` are two halves of the same contract.
    let fallback_tools = !request.tools.is_empty() && !capabilities.native_tools;
    if fallback_tools {
        if !system.is_empty() {
            system.push_str("\n\n");
        }
        system.push_str(&fallback_tool_instructions(&request.tools));
    }

    let mut messages = Vec::new();
    if !system.is_empty() {
        messages.push(json!({ "role": "system", "content": system }));
    }
    for message in &request.messages {
        messages.push(encode_message(
            message,
            config.provider,
            capabilities.vision,
            capabilities.native_tools,
        ));
    }

    let mut body = json!({
        "model": model,
        "messages": messages,
        "stream": stream,
    });

    if !request.tools.is_empty() && capabilities.native_tools {
        body["tools"] = Value::Array(
            request
                .tools
                .iter()
                .map(|tool| encode_tool(config.provider, tool))
                .collect(),
        );
        body["tool_choice"] = json!("auto");
    }
    // OpenAI's own endpoint refuses `max_tokens` on its reasoning models and
    // takes `max_completion_tokens` on every chat model; compatible gateways
    // and local engines still expect the older name.
    let official_openai = config.base_url.starts_with("https://api.openai.com");
    if let Some(max) = request.max_output_tokens {
        let field = if official_openai { "max_completion_tokens" } else { "max_tokens" };
        body[field] = json!(max);
    }
    if let Some(temperature) = request.temperature {
        // Reasoning models only accept the default sampling parameters.
        if !(official_openai && is_openai_reasoning_model(&model)) {
            body["temperature"] = json!(temperature);
        }
    }
    let reasoning_style = request.binding.capabilities.as_ref().and_then(|facts| facts.reasoning)
        .map(|mode| match mode {
            zaalis_core::ReasoningMode::Effort => ReasoningStyle::Effort,
            _ => ReasoningStyle::None,
        }).unwrap_or(config.reasoning);
    if reasoning_style == ReasoningStyle::Effort {
        let effort = if config.provider == ProviderId::Gguf {
            gguf_effort_label(request.reasoning)
        } else if config.provider == ProviderId::Compat {
            // Stable values shared with subscriptionLevels in compat-providers.js.
            match request.reasoning.0 {
                4 => Some("max"),
                5 => Some("xhigh"),
                6 => Some("ultra"),
                7 => Some("persistent"),
                8 => Some("minimal"),
                9 => Some("none"),
                level => effort_label(ReasoningLevel(level)),
            }
        } else { effort_label(request.reasoning) };
        if let Some(effort) = effort {
            body["reasoning_effort"] = json!(effort);
        }
    }
    if config.provider == ProviderId::Gguf {
        body["chat_template_kwargs"] = json!({ "enable_thinking": request.reasoning.0 > 0 });
    }
    // Ask for usage on the final streamed chunk; providers that ignore the
    // option simply omit it, which the parser already tolerates.
    if stream {
        body["stream_options"] = json!({ "include_usage": true });
    }
    body
}

fn effort_label(level: ReasoningLevel) -> Option<&'static str> {
    match level.0 {
        0 => None,
        1 => Some("low"),
        2 => Some("medium"),
        _ => Some("high"),
    }
}

fn gguf_effort_label(level: ReasoningLevel) -> Option<&'static str> {
    match level.0 {
        0 => None,
        1 => Some("minimal"),
        2 => Some("low"),
        3 => Some("medium"),
        4 => Some("high"),
        5 => Some("xhigh"),
        // llama.cpp/OpenAI-compatible transports do not define a distinct
        // ultra wire value, so it is clamped to max.
        _ => Some("max"),
    }
}

fn encode_tool(provider: ProviderId, tool: &ToolSpec) -> Value {
    // Moonshot validates a strict JSON Schema subset for every nested node of
    // function parameters. Keep the canonical schema provider-neutral, then
    // project it only on the Kimi wire path so no tool behaviour or other
    // provider is affected.
    let parameters = if provider == ProviderId::Kimi {
        normalise_moonshot_schema(&tool.schema)
    } else {
        tool.schema.clone()
    };
    json!({
        "type": "function",
        "function": {
            "name": tool.name,
            "description": tool.description,
            "parameters": parameters,
        }
    })
}

fn normalise_moonshot_schema(schema: &Value) -> Value {
    let Value::Object(original) = schema else {
        return schema.clone();
    };
    let mut normalised = original.clone();

    for key in ["properties", "$defs", "definitions"] {
        if let Some(Value::Object(children)) = original.get(key) {
            normalised.insert(
                key.into(),
                Value::Object(
                    children
                        .iter()
                        .map(|(name, child)| (name.clone(), normalise_moonshot_schema(child)))
                        .collect(),
                ),
            );
        }
    }
    for key in ["items", "additionalProperties", "not"] {
        if let Some(child) = original.get(key) {
            normalised.insert(key.into(), normalise_moonshot_schema(child));
        }
    }
    for key in ["oneOf", "anyOf", "allOf"] {
        if let Some(Value::Array(children)) = original.get(key) {
            normalised.insert(
                key.into(),
                Value::Array(children.iter().map(normalise_moonshot_schema).collect()),
            );
        }
    }

    if normalised.get("type").is_none() {
        if let Some(kind) = inferred_moonshot_type(&normalised) {
            normalised.insert("type".into(), Value::String(kind.into()));
        }
    }
    if normalised.get("type").and_then(Value::as_str) == Some("object")
        && !normalised.contains_key("required")
    {
        // An omitted `required` means the same thing as an empty array in JSON
        // Schema, but Moonshot's validator requires it to be explicit.
        normalised.insert("required".into(), Value::Array(Vec::new()));
    }
    Value::Object(normalised)
}

fn inferred_moonshot_type(schema: &Map<String, Value>) -> Option<&'static str> {
    if let Some(value) = schema.get("const") {
        return value_type(value);
    }
    if let Some(Value::Array(values)) = schema.get("enum") {
        let mut types = BTreeSet::new();
        for value in values {
            types.insert(value_type(value)?);
        }
        if types.len() == 1 {
            return types.into_iter().next();
        }
    }
    if schema.contains_key("properties")
        || schema.contains_key("required")
        || schema.contains_key("additionalProperties")
    {
        return Some("object");
    }
    if schema.contains_key("items") {
        return Some("array");
    }
    let variants = ["oneOf", "anyOf", "allOf"]
        .into_iter()
        .find_map(|key| schema.get(key).and_then(Value::as_array))?;
    (!variants.is_empty()
        && variants
            .iter()
            .all(|variant| variant.get("type").and_then(Value::as_str) == Some("object")))
    .then_some("object")
}

fn value_type(value: &Value) -> Option<&'static str> {
    match value {
        Value::String(_) => Some("string"),
        Value::Bool(_) => Some("boolean"),
        Value::Array(_) => Some("array"),
        Value::Object(_) => Some("object"),
        Value::Number(number) if number.is_i64() || number.is_u64() => Some("integer"),
        Value::Number(_) => Some("number"),
        Value::Null => None,
    }
}

/// The JSON tool protocol handed to a model that has no native tool calling.
/// Its shape is exactly what [`classify_fallback`] accepts.
fn fallback_tool_instructions(tools: &[ToolSpec]) -> String {
    let mut out = String::from(
        "Tu ne disposes pas d'appels d'outils natifs. Pour APPELER un outil, termine ta réponse par UN SEUL objet JSON, sur sa propre ligne :\n\
        {\"tool_call\":{\"name\":\"<nom>\",\"arguments\":{ ... }}}\n\
        Règles : une courte phrase avant le JSON est permise ; n'écris RIEN après le JSON (le résultat de l'outil te sera renvoyé dans le message suivant) ; un seul appel par réponse ; les arguments respectent le schéma de l'outil ci-dessous. N'annonce jamais une action sans inclure son appel JSON dans la même réponse. Toute sortie non conforme est rejetée sans être exécutée. Si aucun outil n'est nécessaire, réponds normalement en texte (aucun JSON).\n\nOutils disponibles :\n",
    );
    for tool in tools {
        out.push_str(&format!(
            "- {} : {}\n  schéma des arguments : {}\n",
            tool.name, tool.description, tool.schema
        ));
    }
    out
}

/// What the complete answer of a model without native tools turned out to be.
#[derive(Debug, Clone, PartialEq)]
enum FallbackAnswer {
    /// Ordinary text: no tool envelope in it.
    Text,
    /// Exactly one well-formed call, after an optional short announcement.
    /// `visible_end` is where the announcement ends in the raw text.
    Call {
        visible_end: usize,
        call: ToolInvocation,
    },
    /// The model tried to call a tool, but the answer is not a call that can
    /// be trusted. Nothing runs; `reason` tells the model what to fix.
    Invalid {
        visible_end: usize,
        reason: &'static str,
    },
}

/// Longest announcement accepted before a call. Beyond that the answer is a
/// text that merely ends with JSON, not an action.
const MAX_FALLBACK_PREFACE_CHARS: usize = 4000;

/// Tags local chat templates train models to wrap a call in. `<tool_call>` is
/// the Hermes/Qwen convention; the others are what small models improvise.
const CALL_TAGS: [(&str, &str); 4] = [
    ("<tool_call>", "</tool_call>"),
    ("<function_calls>", "</function_calls>"),
    ("<function_call>", "</function_call>"),
    // Qwen templates list the tool definitions inside `<tools>`; a small
    // model sometimes echoes that tag around its call. Loose mode only.
    ("<tools>", "</tools>"),
];

/// The call tags in effect: `<tools>` is only read in loose (GGUF) mode.
fn call_tags(loose: bool) -> impl Iterator<Item = &'static (&'static str, &'static str)> {
    CALL_TAGS.iter().filter(move |(open, _)| loose || *open != "<tools>")
}

/// Closing braces a small model may forget at the very end of a call.
const MAX_MISSING_CLOSERS: usize = 3;

/// Fences a model may put around a call; the longest spelling comes first.
const CALL_FENCES: [&str; 6] = ["```json", "```JSON", "```Json", "```xml", "```XML", "```"];

/// Where a tool envelope starts: one of [`CALL_TAGS`], a `{` whose first key
/// is `"tool_call"`, or — only when `loose` — a `{` whose first key is
/// `"name"`, the bare `{"name":…,"arguments":…}` a local model often writes.
fn envelope_start(text: &str, loose: bool) -> Option<usize> {
    let tagged = call_tags(loose).filter_map(|(open, _)| text.find(open)).min();
    let bare = text.match_indices('{').map(|(index, _)| index).find(|&index| {
        let after = text[index + 1..].trim_start();
        after.starts_with("\"tool_call\"") || (loose && after.starts_with("\"name\""))
    });
    match (tagged, bare) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    }
}

/// Read a model answer under the fallback protocol (strict form only).
#[cfg(test)]
fn classify_fallback(text: &str) -> FallbackAnswer {
    classify_text_call(text, &[], false)
}

/// Where the announcement before a call ends: at the call, or at the fence
/// opened just before it.
fn announcement_end(text: &str, start: usize, loose: bool) -> usize {
    let mut before = text[..start].trim_end();
    // Loose mode: an improvised wrapper tag (`<xml>`, `<response>`) opened just
    // before the call belongs to the call, not to the announcement.
    if loose {
        if let Some(open) = trailing_tag(before, false) {
            before = before[..before.len() - open].trim_end();
        }
    }
    CALL_FENCES
        .iter()
        .find_map(|fence| before.strip_suffix(fence))
        .map(str::len)
        .unwrap_or(before.len())
}

/// Length of a simple tag (`<word>` or, with `closing`, `</word>`) at the end
/// of `text`; letters, digits, `_` and `-` only, no attributes.
fn trailing_tag(text: &str, closing: bool) -> Option<usize> {
    let inner = text.strip_suffix('>')?;
    let open = inner.rfind('<')?;
    let name = &inner[open + 1..];
    let name = if closing { name.strip_prefix('/')? } else { name };
    (!name.is_empty()
        && name.len() <= 32
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'))
    .then_some(text.len() - open)
}

/// A simple closing tag at the start of `text`, returning what follows it.
fn leading_closing_tag(text: &str) -> Option<&str> {
    let end = text.find('>')?;
    trailing_tag(&text[..=end], true).map(|_| text[end + 1..].trim_start())
}

/// `<spawn_agent objective="…" role="…"/>`: the XML attribute form some local
/// models fall back to. Read only for an offered tool, as one self-closing
/// element ending the answer; attribute values become string arguments.
fn attribute_call(text: &str, known_tools: &[String]) -> Option<FallbackAnswer> {
    let (start, name) = known_tools
        .iter()
        .filter_map(|name| {
            let open = format!("<{name}");
            text.match_indices(&open)
                .map(|(index, _)| index)
                .find(|&index| text[index + open.len()..].starts_with(char::is_whitespace))
                .map(|index| (index, name))
        })
        .min_by_key(|(index, _)| *index)?;
    let body_start = start + 1 + name.len();
    let close = text[body_start..].find("/>")? + body_start;
    let mut rest = text[close + 2..].trim_start();
    for closing in ["```"] {
        if let Some(after) = rest.strip_prefix(closing) {
            rest = after.trim_start();
        }
    }
    if !rest.is_empty() {
        return None;
    }
    let mut arguments = serde_json::Map::new();
    let mut attributes = text[body_start..close].trim();
    while !attributes.is_empty() {
        let (key, after) = attributes.split_once('=')?;
        let after = after.trim_start();
        let quote = after.chars().next().filter(|c| *c == '"' || *c == '\'')?;
        let end = after[1..].find(quote)? + 1;
        let value = after[1..end]
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&amp;", "&");
        let key = key.trim();
        if key.is_empty() || key.contains(char::is_whitespace) {
            return None;
        }
        arguments.insert(key.to_owned(), Value::String(value));
        attributes = after[end + 1..].trim_start();
    }
    Some(FallbackAnswer::Call {
        visible_end: announcement_end(text, start, true),
        call: ToolInvocation {
            id: format!("gguf_{name}_{}_{}", zaalis_core::now_ms(), next_fallback_call_number()),
            name: name.clone(),
            arguments: Value::Object(arguments),
        },
    })
}

/// Read one JSON value at the start of `body`, returning it and the bytes it
/// used. With `repair`, a value cut short only by missing closing braces at
/// the very end of the answer is completed (small models often drop the last
/// `}`); a cut string or anything else still fails.
fn read_call_json(body: &str, repair: bool) -> Option<(Value, usize)> {
    let mut values = serde_json::Deserializer::from_str(body).into_iter::<Value>();
    match values.next() {
        Some(Ok(value)) => return Some((value, values.byte_offset())),
        // A missing `}` before a closing fence reads as a syntax error, not EOF.
        Some(Err(_)) if repair => {}
        _ => return None,
    }
    let mut trimmed = body.trim_end();
    loop {
        let before = trimmed;
        for closing in CALL_TAGS.iter().map(|(_, close)| *close).chain(["```"]) {
            trimmed = trimmed.strip_suffix(closing).unwrap_or(trimmed).trim_end();
        }
        if let Some(length) = trailing_tag(trimmed, true) {
            trimmed = trimmed[..trimmed.len() - length].trim_end();
        }
        if trimmed == before {
            break;
        }
    }
    (1..=MAX_MISSING_CLOSERS).find_map(|missing| {
        let candidate = format!("{trimmed}{}", "}".repeat(missing));
        serde_json::from_str::<Value>(&candidate).ok().map(|value| (value, body.len()))
    })
}

/// Read a call a model wrote as text.
///
/// Accepted: one envelope, bare or in a ```json fence or a call tag,
/// optionally after a short announcement — the shape small local models
/// produce even when told to answer with JSON only. Refused (fail-closed,
/// nothing runs): malformed or truncated JSON, a second call, prose after the
/// call (often an invented result), non-object arguments. The tool still
/// validates its own arguments.
///
/// `known_tools` enables the loose `{"name":…,"arguments":…}` shape, and only
/// for a name that is one of the tools offered this turn: an example of JSON
/// in an ordinary answer is never mistaken for an action.
///
/// `repair` (GGUF, answer not cut by the token limit) completes a call whose
/// only defect is missing closing braces at the very end.
fn classify_text_call(text: &str, known_tools: &[String], repair: bool) -> FallbackAnswer {
    let loose = !known_tools.is_empty();
    let Some(start) = envelope_start(text, loose) else {
        return if loose {
            attribute_call(text, known_tools).unwrap_or(FallbackAnswer::Text)
        } else {
            FallbackAnswer::Text
        };
    };
    // The announcement ends where the envelope's opening fence or tag begins.
    let visible_end = announcement_end(text, start, loose);
    let invalid = |reason| FallbackAnswer::Invalid {
        visible_end,
        reason,
    };
    if strip_reasoning_tags(&text[..visible_end]).trim().chars().count()
        > MAX_FALLBACK_PREFACE_CHARS
    {
        return invalid("texte trop long avant l'appel JSON");
    }

    let tag = call_tags(loose).find(|(open, _)| text[start..].starts_with(open));
    let tagged = tag.is_some();
    let json_start = match tag {
        Some((open, _)) => {
            let inner = &text[start + open.len()..];
            start + open.len() + (inner.len() - inner.trim_start().len())
        }
        None => start,
    };
    let Some((value, used)) = read_call_json(&text[json_start..], repair && loose) else {
        return invalid("JSON mal formé ou incomplet");
    };
    let mut rest = text[json_start + used..].trim_start();
    for closing in call_tags(loose).map(|(_, close)| *close).chain(["```"]) {
        if let Some(after) = rest.strip_prefix(closing) {
            rest = after.trim_start();
        }
    }
    if loose {
        // The closing half of an improvised wrapper (`</xml>`), then its fence.
        if let Some(after) = leading_closing_tag(rest) {
            rest = after.strip_prefix("```").unwrap_or(after).trim_start();
        }
    }
    if !rest.is_empty() {
        return invalid(if envelope_start(rest, loose).is_some() {
            "plusieurs appels dans la même réponse"
        } else {
            "du texte suit l'appel JSON"
        });
    }

    fn named(value: &Value) -> Option<&str> {
        value.get("name").and_then(Value::as_str).map(str::trim)
    }
    let call = match value.get("tool_call") {
        Some(call) => call,
        // Hermes/Qwen-style `<tool_call>{"name":…,"arguments":…}</tool_call>`.
        None if tagged && value.get("name").is_some() => &value,
        // A bare `{"name":…,"arguments":…}`: only for an offered tool.
        None if loose
            && named(&value).is_some_and(|name| known_tools.iter().any(|tool| tool == name))
            && (value.get("arguments").is_some() || value.get("parameters").is_some()) =>
        {
            &value
        }
        None if loose && named(&value).is_some() && !tagged => return FallbackAnswer::Text,
        None => return invalid("enveloppe JSON sans clé tool_call"),
    };
    if call.is_array() {
        return invalid("plusieurs appels dans la même réponse");
    }
    let Some(name) = call
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
    else {
        return invalid("nom d'outil manquant");
    };
    let arguments = match call
        .get("arguments")
        .or_else(|| call.get("parameters"))
        .cloned()
    {
        None | Some(Value::Null) => json!({}),
        Some(object @ Value::Object(_)) => object,
        // Some models serialise the arguments a second time, as in the native
        // OpenAI wire format. Only an embedded JSON object is accepted.
        Some(Value::String(encoded)) => match serde_json::from_str::<Value>(&encoded) {
            Ok(object @ Value::Object(_)) => object,
            _ => return invalid("les arguments doivent être un objet JSON"),
        },
        Some(_) => return invalid("les arguments doivent être un objet JSON"),
    };
    FallbackAnswer::Call {
        visible_end,
        call: ToolInvocation {
            // Unique per call: the timeline, the history and the tool router
            // tell calls apart by id, and a model may call one tool many times.
            id: format!("gguf_{name}_{}_{}", zaalis_core::now_ms(), next_fallback_call_number()),
            name: name.to_owned(),
            arguments,
        },
    }
}

/// A process-wide sequence for fallback call ids.
fn next_fallback_call_number() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// Remove `<think>…</think>` blocks and stray reasoning tags from visible
/// text. Reasoning templates sometimes leak a closing `</think>` into the
/// content when thinking is disabled.
fn strip_reasoning_tags(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(open) = rest.find("<think>") {
        out.push_str(&rest[..open]);
        rest = match rest[open..].find("</think>") {
            Some(close) => &rest[open + close + "</think>".len()..],
            None => "",
        };
    }
    out.push_str(rest);
    out.replace("</think>", "")
}

/// Markers after which fallback text is held back until the answer is
/// complete: one of them may begin a tool envelope or a reasoning tag.
const HOLD_MARKERS: [&str; 6] = ["{", "```", "<tool", "<function_call", "<think", "</think"];

/// How much of `pending` can be shown now, and whether a marker was reached.
fn streamable_prefix(pending: &str) -> (usize, bool) {
    if let Some(index) = HOLD_MARKERS
        .iter()
        .filter_map(|marker| pending.find(marker))
        .min()
    {
        return (index, true);
    }
    // Keep back a tail that could still grow into a marker (`<thi`, "``").
    let partial = HOLD_MARKERS
        .iter()
        .flat_map(|marker| (1..marker.len()).map(move |length| &marker[..length]))
        .filter(|prefix| pending.ends_with(prefix))
        .map(str::len)
        .max()
        .unwrap_or(0);
    (pending.len() - partial, false)
}

fn encode_message(message: &Message, provider: ProviderId, vision: bool, native_tools: bool) -> Value {
    match message {
        Message::User { text, images } if images.is_empty() || !vision => {
            json!({ "role": "user", "content": text })
        }
        Message::User { text, images } => {
            let mut parts = vec![json!({ "type": "text", "text": text })];
            parts.extend(images.iter().map(encode_image));
            json!({ "role": "user", "content": parts })
        }
        Message::Assistant {
            provider_state: Some(state),
            ..
        } if state.provider == provider && native_tools => state.value.clone(),
        Message::Assistant {
            provider_state: Some(state),
            ..
        } if state.provider == provider => {
            // The fallback call is withheld from the visible text stream, but
            // the local model still needs to see its own call on the next round.
            json!({ "role": "assistant", "content": state.value.get("content").cloned().unwrap_or(Value::Null) })
        }
        Message::Assistant {
            text, tool_calls, ..
        } => {
            let mut value = json!({ "role": "assistant", "content": text });
            // Native `tool_calls` are only understood where native tools are on.
            // Under the GGUF fallback the call already lives in `text` as the
            // JSON envelope, so no native array is attached.
            if !tool_calls.is_empty() && native_tools {
                value["tool_calls"] = Value::Array(
                    tool_calls
                        .iter()
                        .map(|call| {
                            json!({
                                "id": call.id,
                                "type": "function",
                                "function": {
                                    "name": call.name,
                                    "arguments": call.arguments.to_string(),
                                }
                            })
                        })
                        .collect(),
                );
            }
            value
        }
        // A model without native tools cannot read a `role:"tool"` message, so
        // the result is handed back as ordinary user text instead.
        Message::Tool {
            call_id,
            name,
            content,
            ..
        } => {
            if !native_tools {
                json!({
                    "role": "user",
                    "content": format!("[Résultat de l'outil {name}]\n{content}"),
                })
            } else {
                json!({
                    "role": "tool",
                    "tool_call_id": call_id,
                    "content": content,
                })
            }
        }
    }
}

fn encode_image(image: &ImagePart) -> Value {
    json!({
        "type": "image_url",
        "image_url": { "url": format!("data:{};base64,{}", image.mime, image.data) }
    })
}

/// Incremental parser for one streamed response.
#[derive(Debug, Default)]
pub struct StreamParser {
    decoder: SseDecoder,
    calls: ToolCallAccumulator,
    finish_reason: Option<String>,
    started_calls: BTreeSet<usize>,
    usage: Option<Usage>,
    done: bool,
    failed: bool,
    provider: Option<ProviderId>,
    text: String,
    reasoning: String,
    content_parts: Vec<Value>,
    fallback_tools: bool,
    /// Bytes of `text` already shown under the fallback protocol.
    streamed: usize,
    /// A possible envelope began: the rest waits for the complete answer.
    held: bool,
    /// GGUF with native tools: the request carried `tools`, and a call the
    /// model wrote as text anyway is recovered as a real call. Never set for
    /// another provider.
    native_salvage: bool,
    /// Tools offered this turn; enables the loose `{"name","arguments"}` shape.
    known_tools: Vec<String>,
}

impl StreamParser {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn for_provider(provider: ProviderId) -> Self {
        Self {
            provider: Some(provider),
            fallback_tools: provider == ProviderId::Gguf,
            ..Self::default()
        }
    }

    fn with_fallback_tools(mut self, enabled: bool) -> Self {
        self.fallback_tools = enabled;
        self
    }

    /// How a GGUF answer is read. Every other provider keeps the plain
    /// behaviour of [`Self::with_fallback_tools`]: this changes nothing for
    /// cloud models or Ollama.
    ///
    /// - text protocol (`native == false`): unchanged, plus the loose shape
    ///   for an offered tool;
    /// - native tools: llama.cpp parses the calls it recognises; text is still
    ///   held back and a call written in another shape (```json, a
    ///   `<function_calls>` tag…) is recovered instead of being shown as JSON.
    fn for_gguf(mut self, native: bool, tools: &[ToolSpec]) -> Self {
        if tools.is_empty() {
            self.fallback_tools = false;
            return self;
        }
        self.fallback_tools = true;
        self.native_salvage = native;
        self.known_tools = tools.iter().map(|tool| tool.name.clone()).collect();
        self
    }

    /// Feed raw bytes, returning the events they produced.
    pub fn push(&mut self, chunk: &str) -> Vec<TurnEvent> {
        self.push_bytes(chunk.as_bytes())
    }

    /// Feed an arbitrary network chunk without assuming UTF-8 boundaries.
    pub fn push_bytes(&mut self, chunk: &[u8]) -> Vec<TurnEvent> {
        let mut events = Vec::new();
        for payload in self.decoder.push_bytes(chunk) {
            if payload == DONE {
                self.done = true;
                continue;
            }
            match serde_json::from_str::<Value>(&payload) {
                Ok(value) => self.handle(&value, &mut events),
                // A malformed chunk in the middle of a stream is not worth
                // aborting a turn over; the next one usually parses.
                Err(_) => continue,
            }
        }
        events
    }

    fn handle(&mut self, value: &Value, events: &mut Vec<TurnEvent>) {
        if let Some(error) = value.get("error") {
            self.failed = true;
            events.push(TurnEvent::Failed {
                error: ProviderError::new(
                    ProviderErrorKind::Transient,
                    error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("erreur du fournisseur")
                        .to_owned(),
                ),
            });
            return;
        }

        // Most providers report usage at the top level of the last chunk;
        // Moonshot/Kimi nests it in the final choice instead.
        if let Some(usage) = value
            .get("usage")
            .or_else(|| value.pointer("/choices/0/usage"))
            .filter(|usage| !usage.is_null())
        {
            self.usage = Some(parse_usage(usage));
        }

        let Some(choice) = value.get("choices").and_then(|c| c.get(0)) else {
            return;
        };
        if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
            self.finish_reason = Some(reason.to_owned());
        }

        let delta = choice.get("delta").or_else(|| choice.get("message"));
        let Some(delta) = delta else { return };

        if let Some(content) = delta.get("content") {
            emit_content(content, events, self.fallback_tools);
            collect_content(content, &mut self.text, &mut self.content_parts);
            if self.fallback_tools {
                self.stream_fallback_text(events);
            }
        }
        // Several providers expose reasoning under their own key; accept all the
        // spellings rather than special-casing per vendor.
        for key in ["reasoning_content", "reasoning", "thinking"] {
            if let Some(text) = delta.get(key).and_then(Value::as_str) {
                if !text.is_empty() {
                    events.push(TurnEvent::ReasoningDelta {
                        text: text.to_owned(),
                    });
                    self.reasoning.push_str(text);
                }
            }
        }

        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for (position, call) in calls.iter().enumerate() {
                let index = call
                    .get("index")
                    .and_then(Value::as_u64)
                    .map(|value| value as usize)
                    .unwrap_or(position);
                let id = call.get("id").and_then(Value::as_str);
                let function = call.get("function");
                let name = function.and_then(|f| f.get("name")).and_then(Value::as_str);
                let arguments_value = function.and_then(|f| f.get("arguments"));
                let owned_arguments = arguments_value
                    .filter(|arguments| !arguments.is_string())
                    .map(Value::to_string);
                let arguments = arguments_value
                    .and_then(Value::as_str)
                    .or(owned_arguments.as_deref());

                self.calls.push(index, id, name, arguments);
                if !self.started_calls.contains(&index) {
                    if let Some((id, name)) = self.calls.identity(index) {
                        events.push(TurnEvent::ToolCallStarted {
                            id: id.to_owned(),
                            name: name.to_owned(),
                        });
                        self.started_calls.insert(index);
                    }
                }
                if let Some(arguments) = arguments.filter(|arguments| !arguments.is_empty()) {
                    let id = self
                        .calls
                        .identity(index)
                        .map(|(id, _)| id)
                        .unwrap_or_default();
                    events.push(TurnEvent::ToolCallDelta {
                        id: id.to_owned(),
                        arguments: arguments.to_owned(),
                    });
                }
            }
        }
    }

    /// Under the fallback protocol, show the answer as it streams up to the
    /// first character that may open a tool envelope; the rest waits for the
    /// complete answer so raw protocol JSON never reaches the user.
    fn stream_fallback_text(&mut self, events: &mut Vec<TurnEvent>) {
        if self.held {
            return;
        }
        let pending = &self.text[self.streamed..];
        let (length, held) = streamable_prefix(pending);
        if length > 0 {
            events.push(TurnEvent::TextDelta {
                text: pending[..length].to_owned(),
            });
        }
        self.streamed += length;
        self.held = held;
    }

    /// The held-back part of the fallback text up to `end`, cleaned for display.
    fn fallback_remainder(&self, end: usize) -> Option<TurnEvent> {
        let start = self.streamed.min(end);
        let text = strip_reasoning_tags(&self.text[start..end]);
        let text = if end < self.text.len() { text.trim_end().to_owned() } else { text };
        (!text.trim().is_empty()).then_some(TurnEvent::TextDelta { text })
    }

    /// Close the stream and emit the terminal events.
    pub fn finish(mut self) -> Vec<TurnEvent> {
        let mut events = Vec::new();
        if let Some(payload) = self.decoder.finish() {
            if payload == DONE {
                self.done = true;
            } else if let Ok(value) = serde_json::from_str::<Value>(&payload) {
                self.handle(&value, &mut events);
            }
        }

        let mut calls = std::mem::take(&mut self.calls).finish();
        // Fallback protocol: no native tool call arrived, so read the JSON
        // envelope out of the text. Anything that is not exactly one call is
        // never run — fail-closed — and an attempted call is reported so the
        // runtime can ask the model to correct it.
        if self.fallback_tools {
            // An answer cut by the token limit is never completed: its
            // arguments may be missing whole fields.
            let repair = self.finish_reason.as_deref() != Some("length");
            let mut answer = if calls.is_empty() {
                classify_text_call(&self.text, &self.known_tools, repair)
            } else {
                FallbackAnswer::Text
            };
            // With native tools the model was never taught the JSON protocol:
            // asking it to fix one would only confuse it. A text that is not
            // a readable call is shown as an ordinary answer.
            if self.native_salvage && matches!(answer, FallbackAnswer::Invalid { .. }) {
                answer = FallbackAnswer::Text;
            }
            match answer {
                FallbackAnswer::Text => events.extend(self.fallback_remainder(self.text.len())),
                FallbackAnswer::Call { visible_end, call } => {
                    events.extend(self.fallback_remainder(visible_end));
                    if self.native_salvage {
                        // Replayed as a native call: the history then shows
                        // the model the format its template expects.
                        self.text.truncate(visible_end);
                        self.text = self.text.trim_end().to_owned();
                    }
                    calls.push(call);
                }
                FallbackAnswer::Invalid {
                    visible_end,
                    reason,
                } => {
                    events.extend(self.fallback_remainder(visible_end));
                    events.push(TurnEvent::InvalidToolCall {
                        reason: reason.to_owned(),
                    });
                }
            }
        }
        let has_calls = !calls.is_empty();
        for call in &calls {
            events.push(TurnEvent::ToolCallCompleted { call: call.clone() });
        }
        if let Some(usage) = self.usage {
            events.push(TurnEvent::Usage { usage });
        }
        if let Some(provider) = self.provider {
            let content = if self.content_parts.is_empty() {
                // A leaked reasoning tag is not part of what the model said.
                Value::String(if self.fallback_tools {
                    strip_reasoning_tags(&self.text)
                } else {
                    self.text
                })
            } else {
                Value::Array(self.content_parts)
            };
            let mut state = json!({ "role": "assistant", "content": content });
            if !self.reasoning.is_empty() {
                state["reasoning_content"] = Value::String(self.reasoning);
            }
            // The GGUF fallback state carries the call in its `content` text, so
            // no native `tool_calls` array is replayed to it.
            if !calls.is_empty() && (!self.fallback_tools || self.native_salvage) {
                state["tool_calls"] = Value::Array(
                    calls
                        .iter()
                        .map(|call| {
                            json!({
                                "id": call.id,
                                "type": "function",
                                "function": {
                                    "name": call.name,
                                    "arguments": call.arguments.to_string(),
                                }
                            })
                        })
                        .collect(),
                );
            }
            events.push(TurnEvent::AssistantState {
                state: ProviderState {
                    provider,
                    value: state,
                },
            });
        }
        if !self.failed {
            events.push(TurnEvent::Completed {
                reason: match self.finish_reason.as_deref() {
                    Some("tool_calls") => StopReason::ToolUse,
                    Some("length") => StopReason::MaxTokens,
                    _ if has_calls => StopReason::ToolUse,
                    _ => StopReason::EndTurn,
                },
            });
        }
        events
    }
}

impl WireParser for StreamParser {
    fn push_bytes(&mut self, chunk: &[u8]) -> Vec<TurnEvent> {
        StreamParser::push_bytes(self, chunk)
    }

    fn finish(self) -> Vec<TurnEvent> {
        StreamParser::finish(self)
    }

    fn truncated(&self) -> bool {
        // The connection closed before the provider said it was finished (no
        // `finish_reason`, no `[DONE]`): the answer is cut. Ending the turn
        // there made a long task stop silently halfway, and a cut tool call
        // could run with half its arguments.
        !self.failed && !self.done && self.finish_reason.is_none()
    }
}

fn emit_content(content: &Value, events: &mut Vec<TurnEvent>, suppress_text: bool) {
    match content {
        Value::String(text) if !text.is_empty() && !suppress_text => {
            events.push(TurnEvent::TextDelta { text: text.clone() });
        }
        Value::Array(parts) => {
            for part in parts {
                let kind = part.get("type").and_then(Value::as_str).unwrap_or_default();
                let text = part
                    .get("text")
                    .or_else(|| part.get("thinking"))
                    .or_else(|| part.get("content"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if text.is_empty() {
                    continue;
                }
                if kind.contains("think") || kind.contains("reason") {
                    events.push(TurnEvent::ReasoningDelta {
                        text: text.to_owned(),
                    });
                } else if !suppress_text {
                    events.push(TurnEvent::TextDelta {
                        text: text.to_owned(),
                    });
                }
            }
        }
        _ => {}
    }
}

fn collect_content(content: &Value, text: &mut String, content_parts: &mut Vec<Value>) {
    match content {
        Value::String(delta) => text.push_str(delta),
        Value::Array(parts) => {
            for part in parts {
                let kind = part.get("type").and_then(Value::as_str).unwrap_or_default();
                if !kind.contains("think") && !kind.contains("reason") {
                    if let Some(value) = part.get("text").or_else(|| part.get("content")).and_then(Value::as_str) {
                        text.push_str(value);
                    }
                }
            }
            content_parts.extend(parts.iter().cloned());
        }
        _ => {}
    }
}

/// Parse a non-streamed response in one go, for providers or models where
/// streaming is unavailable.
pub fn parse_complete(value: &Value) -> Vec<TurnEvent> {
    let mut parser = StreamParser::new();
    let mut events = Vec::new();
    parser.handle(value, &mut events);
    events.extend(parser.finish());
    events
}

fn parse_usage(value: &Value) -> Usage {
    let number = |key: &str| value.get(key).and_then(Value::as_u64).unwrap_or(0);
    Usage {
        input_tokens: number("prompt_tokens"),
        output_tokens: number("completion_tokens"),
        cached_tokens: value
            .get("prompt_tokens_details")
            .and_then(|details| details.get("cached_tokens"))
            .and_then(Value::as_u64)
            .unwrap_or(0),
        reasoning_tokens: value
            .get("completion_tokens_details")
            .and_then(|details| details.get("reasoning_tokens"))
            .and_then(Value::as_u64)
            .unwrap_or(0),
        ..Usage::default()
    }
}

#[cfg(test)]
mod tests {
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
}

