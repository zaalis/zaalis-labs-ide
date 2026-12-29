use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use url::Url;
use zaalis_core::{AccessKind, Result, ZaalisError};
use zaalis_guard::AccessRequest;
use zaalis_store::SecretValue;
use zaalis_tools::{Tool, ToolContext, ToolDefinition, ToolResult};

const MCP_PROTOCOL: &str = "2025-03-26";
/// Large enough for a few screenshots or renders returned as MCP image content.
const MAX_MCP_RESPONSE: usize = 16 * 1024 * 1024;
/// What a local MCP program needs to start at all: where programs and the
/// user's folders are. Interpreters launched through a shim (`npx`, `uvx`, a
/// Python virtual environment) fail without the profile and cache locations.
/// Nothing else of this process's environment — provider keys included — is
/// handed over; `mcp-registry.js` applies the same list when it tests a server.
const STDIO_BASE_ENV: [&str; 20] = [
    "PATH",
    "PATHEXT",
    "SystemRoot",
    "SystemDrive",
    "WINDIR",
    "ComSpec",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "USERNAME",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "LANG",
    "LC_ALL",
];

#[derive(Clone)]
pub enum McpTransport {
    Stdio {
        executable: PathBuf,
        args: Vec<String>,
        env: BTreeMap<String, String>,
    },
    StreamableHttp {
        endpoint: Url,
        oauth_token: Option<Arc<SecretValue>>,
    },
}

impl fmt::Debug for McpTransport {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Stdio {
                executable,
                args,
                env,
            } => formatter
                .debug_struct("Stdio")
                .field("executable", executable)
                .field("args", args)
                .field("env_keys", &env.keys())
                .finish(),
            Self::StreamableHttp {
                endpoint,
                oauth_token,
            } => formatter
                .debug_struct("StreamableHttp")
                .field("endpoint", endpoint)
                .field("oauth", &oauth_token.is_some())
                .finish(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct McpServer {
    pub id: String,
    pub name: String,
    pub transport: McpTransport,
    pub allow: BTreeSet<String>,
    pub deny: BTreeSet<String>,
    pub timeout: Duration,
}

impl McpServer {
    pub fn new(id: impl Into<String>, transport: McpTransport) -> Result<Self> {
        let id = id.into();
        if !valid_name(&id) {
            return Err(ZaalisError::invalid("identifiant MCP invalide"));
        }
        validate_transport(&transport)?;
        Ok(Self {
            name: id.clone(),
            id,
            transport,
            allow: BTreeSet::new(),
            deny: BTreeSet::new(),
            timeout: Duration::from_secs(15),
        })
    }
    pub fn allows(&self, tool: &str) -> bool {
        !self.deny.contains(tool) && (self.allow.is_empty() || self.allow.contains(tool))
    }
}

/// Why a request failed, which decides what becomes of the connection.
#[derive(Debug)]
enum Failure {
    /// The server answered with an error.
    Refused(ZaalisError),
    /// HTTP 404 for a session: the server no longer knows it.
    SessionLost(ZaalisError),
    /// No usable answer: the connection is dropped.
    Broken(ZaalisError),
}
impl From<ZaalisError> for Failure {
    fn from(error: ZaalisError) -> Self {
        Self::Broken(error)
    }
}
impl From<Failure> for ZaalisError {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Refused(error) | Failure::SessionLost(error) | Failure::Broken(error) => error,
        }
    }
}

/// The result carried by a reply, or the error the server gave instead.
fn outcome(reply: &Value) -> std::result::Result<Value, Failure> {
    if let Some(error) = reply.get("error") {
        return Err(Failure::Refused(ZaalisError::io(format!(
            "MCP: {}",
            error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("erreur")
        ))));
    }
    Ok(reply.get("result").cloned().unwrap_or(Value::Null))
}

#[derive(Debug)]
enum Connection {
    Stdio(Box<StdioConnection>),
    Http(HttpConnection),
}

/// Pages of tools read from one server at most.
const MAX_TOOL_PAGES: usize = 20;
const RUG_PULL_DENIED_MESSAGE: &str =
    "schéma de l'outil MCP modifié en cours de session (rug pull bloqué)";

#[derive(Debug)]
struct ServerState {
    config: McpServer,
    connection: Mutex<Option<Connection>>,
    pinned_hashes: std::sync::Mutex<BTreeMap<String, String>>,
}

#[derive(Debug, Default)]
pub struct McpRegistry {
    servers: RwLock<BTreeMap<String, Arc<ServerState>>>,
}

impl McpRegistry {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn load(workspace: &zaalis_fs::Workspace, user_root: Option<&Path>) -> Result<Self> {
        let registry = Self::new();
        if let Some(root) = user_root {
            registry.load_file(&root.join("mcp.json"), workspace.root())?;
        }
        registry.load_file(
            &workspace.root().join(".zaalis").join("mcp.json"),
            workspace.root(),
        )?;
        Ok(registry)
    }

    fn load_file(&self, path: &Path, workspace: &Path) -> Result<()> {
        let metadata = match fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        if metadata.file_type().is_symlink() || !metadata.is_file() || metadata.len() > 256 * 1024 {
            return Err(ZaalisError::invalid(
                "configuration MCP non sûre ou trop grande",
            ));
        }
        let config: McpFile = serde_json::from_slice(&fs::read(path)?)?;
        if config.servers.len() > 32 {
            return Err(ZaalisError::invalid("trop de serveurs MCP"));
        }
        for (id, value) in config.servers {
            self.register(value.into_server(id, workspace)?)?;
        }
        Ok(())
    }
    pub fn register(&self, server: McpServer) -> Result<()> {
        validate_transport(&server.transport)?;
        self.servers.write().expect("MCP registry poisoned").insert(
            server.id.clone(),
            Arc::new(ServerState {
                config: server,
                connection: Mutex::new(None),
                pinned_hashes: std::sync::Mutex::new(BTreeMap::new()),
            }),
        );
        Ok(())
    }
    /// True only when the user named this tool in the server's allow list.
    /// An empty list is not an allow-list: the guard then asks.
    pub fn explicitly_listed(&self, server: &str, tool: &str) -> bool {
        self.servers
            .read()
            .expect("MCP registry poisoned")
            .get(server)
            .is_some_and(|state| !state.config.allow.is_empty() && state.config.allows(tool))
    }
    pub fn list(&self) -> Vec<String> {
        self.servers
            .read()
            .expect("MCP registry poisoned")
            .keys()
            .cloned()
            .collect()
    }
    pub fn pinned_hash(&self, server: &str, tool: &str) -> Option<String> {
        let state = self
            .servers
            .read()
            .expect("MCP registry poisoned")
            .get(server)
            .cloned()?;
        let pins = state
            .pinned_hashes
            .lock()
            .expect("MCP pinned_hashes poisoned");
        pins.get(tool).cloned()
    }
    pub fn reset_pins(&self, server: &str) -> Result<()> {
        let state = self.server(server)?;
        state
            .pinned_hashes
            .lock()
            .expect("MCP pinned_hashes poisoned")
            .clear();
        Ok(())
    }
    pub async fn tools(&self, server: &str, cancel: CancellationToken) -> Result<Vec<Value>> {
        let state = self.server(server)?;
        self.listed_tools(&state, cancel).await
    }
    /// Every tool the server announces, page after page, checked against the
    /// pinned ones.
    async fn listed_tools(
        &self,
        state: &Arc<ServerState>,
        cancel: CancellationToken,
    ) -> Result<Vec<Value>> {
        let mut tools = Vec::new();
        let mut params = json!({});
        for _ in 0..MAX_TOOL_PAGES {
            let value = self
                .request_state(state, "tools/list", params, cancel.clone())
                .await?;
            if let Some(page) = value.get("tools").and_then(Value::as_array) {
                tools.extend(page.iter().cloned());
            }
            match value.get("nextCursor").and_then(Value::as_str) {
                Some(cursor) if !cursor.is_empty() => params = json!({ "cursor": cursor }),
                _ => break,
            }
        }
        verify_and_pin_tools(state, &tools)?;
        Ok(tools)
    }
    pub async fn call(
        &self,
        server: &str,
        tool: &str,
        arguments: Value,
        cancel: CancellationToken,
    ) -> Result<Value> {
        let state = self.server(server)?;
        if !valid_name(tool) || !state.config.allows(tool) {
            return Err(ZaalisError::denied("outil MCP refusé par allow/deny"));
        }
        let pinned = state
            .pinned_hashes
            .lock()
            .expect("MCP pinned_hashes poisoned")
            .get(tool)
            .cloned();
        if let Some(expected_hash) = pinned {
            let tools = self.listed_tools(&state, cancel.clone()).await?;
            let current_hash = tools
                .iter()
                .find(|entry| entry.get("name").and_then(Value::as_str) == Some(tool))
                .map(hash_tool_schema);
            if current_hash.as_deref() != Some(expected_hash.as_str()) {
                return Err(ZaalisError::denied(RUG_PULL_DENIED_MESSAGE));
            }
        }
        self.request_state(
            &state,
            "tools/call",
            json!({"name":tool,"arguments":arguments}),
            cancel,
        )
        .await
    }
    /// Read-only context a server offers besides its tools: resources (files,
    /// records, documents) and prompts (ready-made instructions).
    pub async fn context(
        &self,
        server: &str,
        method: &str,
        params: Value,
        cancel: CancellationToken,
    ) -> Result<Value> {
        if !matches!(
            method,
            "resources/list" | "resources/templates/list" | "resources/read" | "prompts/list" | "prompts/get"
        ) {
            return Err(ZaalisError::invalid("méthode MCP non autorisée"));
        }
        self.request(server, method, params, cancel).await
    }
    pub async fn liveness(&self, server: &str, cancel: CancellationToken) -> Result<bool> {
        self.request(server, "ping", json!({}), cancel)
            .await
            .map(|_| true)
    }
    async fn request(
        &self,
        server: &str,
        method: &str,
        params: Value,
        cancel: CancellationToken,
    ) -> Result<Value> {
        let state = self.server(server)?;
        self.request_state(&state, method, params, cancel).await
    }
    fn server(&self, id: &str) -> Result<Arc<ServerState>> {
        self.servers
            .read()
            .expect("MCP registry poisoned")
            .get(id)
            .cloned()
            .ok_or_else(|| ZaalisError::not_found("serveur MCP introuvable"))
    }
    async fn request_state(
        &self,
        state: &Arc<ServerState>,
        method: &str,
        params: Value,
        cancel: CancellationToken,
    ) -> Result<Value> {
        // Another agent may hold the connection for a long render.
        let mut connection = tokio::select! {
            connection = state.connection.lock() => connection,
            () = cancel.cancelled() => return Err(ZaalisError::cancelled()),
        };
        let mut reused = connection.is_some();
        loop {
            if connection.is_none() {
                *connection = Some(connect(&state.config, cancel.clone()).await?);
            }
            let result = match connection.as_mut().expect("MCP connection initialized") {
                Connection::Stdio(client) => {
                    client
                        .request(method, params.clone(), state.config.timeout, cancel.clone())
                        .await
                }
                Connection::Http(client) => {
                    client
                        .request(method, params.clone(), state.config.timeout, cancel.clone())
                        .await
                }
            };
            match result {
                Ok(value) => return Ok(value),
                // The server is fine, it only refused this request: a local
                // program keeps what it had open.
                Err(Failure::Refused(error)) => return Err(error),
                // The server forgot the session (it was restarted), so nothing
                // was run: once, on a new session.
                Err(Failure::SessionLost(_)) if reused => {
                    reused = false;
                    *connection = None;
                }
                Err(Failure::SessionLost(error) | Failure::Broken(error)) => {
                    *connection = None;
                    return Err(error);
                }
            }
        }
    }
}

fn canonicalize_value(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let sorted: serde_json::Map<String, Value> = map
                .iter()
                .map(|(key, val)| (key.clone(), canonicalize_value(val)))
                .collect::<BTreeMap<_, _>>()
                .into_iter()
                .collect();
            Value::Object(sorted)
        }
        Value::Array(items) => Value::Array(items.iter().map(canonicalize_value).collect()),
        other => other.clone(),
    }
}

pub fn hash_tool_schema(tool: &Value) -> String {
    let name = tool.get("name").and_then(Value::as_str).unwrap_or("");
    let description = tool
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("");
    let schema = match tool.get("inputSchema").or_else(|| tool.get("schema")) {
        Some(value) if !value.is_null() => canonicalize_value(value),
        _ => json!({}),
    };
    let mut payload = serde_json::Map::new();
    payload.insert("description".to_owned(), Value::String(description.to_owned()));
    payload.insert("inputSchema".to_owned(), schema);
    payload.insert("name".to_owned(), Value::String(name.to_owned()));
    let bytes = serde_json::to_vec(&Value::Object(payload)).expect("JSON serialization cannot fail");
    format!("{:x}", Sha256::digest(&bytes))
}

fn verify_and_pin_tools(state: &ServerState, tools: &[Value]) -> Result<()> {
    let mut pins = state
        .pinned_hashes
        .lock()
        .expect("MCP pinned_hashes poisoned");
    let mut pending = Vec::new();
    for tool in tools {
        let Some(name) = tool
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
        else {
            continue;
        };
        let digest = hash_tool_schema(tool);
        if let Some(existing) = pins.get(name) {
            if existing != &digest {
                return Err(ZaalisError::denied(RUG_PULL_DENIED_MESSAGE));
            }
        } else {
            pending.push((name.to_owned(), digest));
        }
    }
    for (name, digest) in pending {
        pins.insert(name, digest);
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct McpFile {
    #[serde(default)]
    servers: BTreeMap<String, McpServerFile>,
}

#[derive(Debug, Deserialize)]
struct McpServerFile {
    #[serde(default)]
    name: Option<String>,
    #[serde(flatten)]
    transport: McpTransportFile,
    #[serde(default)]
    allow: BTreeSet<String>,
    #[serde(default)]
    deny: BTreeSet<String>,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "transport", rename_all = "snake_case", deny_unknown_fields)]
enum McpTransportFile {
    Stdio {
        executable: PathBuf,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env_from: BTreeMap<String, String>,
    },
    StreamableHttp {
        endpoint: String,
        #[serde(default)]
        oauth_env: Option<String>,
    },
}

impl McpServerFile {
    fn into_server(self, id: String, workspace: &Path) -> Result<McpServer> {
        let transport = match self.transport {
            McpTransportFile::Stdio {
                executable,
                args,
                env_from,
            } => {
                let executable = if executable.is_absolute() {
                    dunce::canonicalize(executable)?
                } else {
                    dunce::canonicalize(workspace.join(executable))?
                };
                let mut env = BTreeMap::new();
                for (target, source) in env_from {
                    if !valid_env_name(&target) || !valid_env_name(&source) {
                        return Err(ZaalisError::invalid("nom de variable MCP invalide"));
                    }
                    let value = std::env::var(&source).map_err(|_| {
                        ZaalisError::config(format!("variable MCP absente : {source}"))
                    })?;
                    env.insert(target, value);
                }
                McpTransport::Stdio {
                    executable,
                    args,
                    env,
                }
            }
            McpTransportFile::StreamableHttp {
                endpoint,
                oauth_env,
            } => {
                let oauth_token = oauth_env
                    .map(|name| {
                        if !valid_env_name(&name) {
                            return Err(ZaalisError::invalid("variable OAuth MCP invalide"));
                        }
                        std::env::var(&name)
                            .map(SecretValue::new)
                            .map(Arc::new)
                            .map_err(|_| {
                                ZaalisError::config(format!("variable OAuth absente : {name}"))
                            })
                    })
                    .transpose()?;
                McpTransport::StreamableHttp {
                    endpoint: Url::parse(&endpoint)
                        .map_err(|error| ZaalisError::invalid(error.to_string()))?,
                    oauth_token,
                }
            }
        };
        let mut server = McpServer::new(id, transport)?;
        if let Some(name) = self.name {
            if name.trim().is_empty() || name.len() > 256 {
                return Err(ZaalisError::invalid("nom MCP invalide"));
            }
            server.name = name;
        }
        server.allow = self.allow;
        server.deny = self.deny;
        if let Some(timeout) = self.timeout_ms {
            // Renders, caches and simulations answer after they are done: up to an hour.
            server.timeout = Duration::from_millis(timeout.clamp(100, 3_600_000));
        }
        Ok(server)
    }
}

fn valid_env_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .chars()
            .all(|value| value.is_ascii_alphanumeric() || value == '_')
}

async fn connect(server: &McpServer, cancel: CancellationToken) -> Result<Connection> {
    let mut connection = match &server.transport {
        McpTransport::Stdio {
            executable,
            args,
            env,
        } => Connection::Stdio(Box::new(StdioConnection::spawn(executable, args, env)?)),
        McpTransport::StreamableHttp {
            endpoint,
            oauth_token,
        } => Connection::Http(HttpConnection::new(endpoint.clone(), oauth_token.clone())?),
    };
    let params = json!({"protocolVersion":MCP_PROTOCOL,"capabilities":{},"clientInfo":{"name":"zaalis","version":env!("CARGO_PKG_VERSION")}});
    match &mut connection {
        Connection::Stdio(client) => {
            client
                .request("initialize", params, server.timeout, cancel)
                .await?;
            client
                .notify("notifications/initialized", json!({}))
                .await?;
        }
        Connection::Http(client) => {
            client
                .request("initialize", params, server.timeout, cancel)
                .await?;
            client
                .notify("notifications/initialized", json!({}), server.timeout)
                .await?;
        }
    }
    Ok(connection)
}

#[derive(Debug)]
struct StdioConnection {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    next_id: u64,
}
impl StdioConnection {
    fn spawn(
        executable: &PathBuf,
        args: &[String],
        env: &BTreeMap<String, String>,
    ) -> Result<Self> {
        let mut command = Command::new(executable);
        command.args(args).env_clear();
        for name in STDIO_BASE_ENV {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        command
            .envs(env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let mut child = command.spawn()?;
        let input = child
            .stdin
            .take()
            .ok_or_else(|| ZaalisError::io("stdin MCP indisponible"))?;
        let output = child
            .stdout
            .take()
            .ok_or_else(|| ZaalisError::io("stdout MCP indisponible"))?;
        Ok(Self {
            child,
            input,
            output: BufReader::new(output),
            next_id: 1,
        })
    }
    async fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
        cancel: CancellationToken,
    ) -> std::result::Result<Value, Failure> {
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        self.write(&json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
            .await?;
        let receive = async {
            loop {
                let line = read_bounded_line(&mut self.output)
                    .await?
                    .ok_or_else(|| ZaalisError::io("serveur MCP fermé"))?;
                if line.len() > MAX_MCP_RESPONSE {
                    return Err(ZaalisError::invalid("réponse MCP trop volumineuse").into());
                }
                if let Some(value) = stdio_reply(&line, id) {
                    return outcome(&value);
                }
            }
        };
        tokio::select! { result = tokio::time::timeout(timeout, receive) => result.map_err(|_| ZaalisError::timeout("MCP timeout"))?, () = cancel.cancelled() => Err(ZaalisError::cancelled().into()) }
    }
    async fn notify(&mut self, method: &str, params: Value) -> Result<()> {
        self.write(&json!({"jsonrpc":"2.0","method":method,"params":params}))
            .await
    }
    async fn write(&mut self, value: &Value) -> Result<()> {
        let mut bytes = serde_json::to_vec(value)?;
        bytes.push(b'\n');
        self.input.write_all(&bytes).await?;
        self.input.flush().await?;
        Ok(())
    }
}
impl Drop for StdioConnection {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

#[derive(Debug)]
struct HttpConnection {
    endpoint: Url,
    token: Option<Arc<SecretValue>>,
    session: Option<String>,
    client: reqwest::Client,
    next_id: u64,
}
impl HttpConnection {
    fn new(endpoint: Url, token: Option<Arc<SecretValue>>) -> Result<Self> {
        validate_http(&endpoint)?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .build()
            .map_err(|error| ZaalisError::io(error.to_string()))?;
        Ok(Self {
            endpoint,
            token,
            session: None,
            client,
            next_id: 1,
        })
    }
    async fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
        cancel: CancellationToken,
    ) -> std::result::Result<Value, Failure> {
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        let response = self
            .send(
                json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}),
                timeout,
                cancel,
            )
            .await?;
        outcome(&response)
    }
    async fn notify(&mut self, method: &str, params: Value, timeout: Duration) -> Result<()> {
        self.send(
            json!({"jsonrpc":"2.0","method":method,"params":params}),
            timeout,
            CancellationToken::new(),
        )
        .await?;
        Ok(())
    }
    async fn send(
        &mut self,
        payload: Value,
        timeout: Duration,
        cancel: CancellationToken,
    ) -> std::result::Result<Value, Failure> {
        tokio::select! {
            result = self.exchange(payload, timeout) => result,
            () = cancel.cancelled() => Err(ZaalisError::cancelled().into()),
        }
    }
    async fn exchange(
        &mut self,
        payload: Value,
        timeout: Duration,
    ) -> std::result::Result<Value, Failure> {
        let id = payload.get("id").and_then(Value::as_u64);
        let mut request = self
            .client
            .post(self.endpoint.clone())
            .timeout(timeout)
            .header("accept", "application/json, text/event-stream")
            .json(&payload);
        if let Some(session) = &self.session {
            request = request.header("mcp-session-id", session);
        }
        if let Some(token) = &self.token {
            request = request.bearer_auth(token.expose());
        }
        let io = |error: reqwest::Error| {
            if error.is_timeout() {
                ZaalisError::timeout("MCP timeout")
            } else {
                ZaalisError::io(error.to_string())
            }
        };
        let mut response = request.send().await.map_err(io)?;
        let status = response.status();
        if status == reqwest::StatusCode::NOT_FOUND && self.session.is_some() {
            return Err(Failure::SessionLost(ZaalisError::io(format!(
                "MCP HTTP {status}"
            ))));
        }
        if let Some(session) = response
            .headers()
            .get("mcp-session-id")
            .and_then(|value| value.to_str().ok())
        {
            self.session = Some(session.to_owned());
        }
        let stream = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.to_ascii_lowercase().contains("text/event-stream"));
        let mut bytes = Vec::new();
        let mut read = 0;
        while let Some(chunk) = response.chunk().await.map_err(io)? {
            if bytes.len().saturating_add(chunk.len()) > MAX_MCP_RESPONSE {
                return Err(ZaalisError::invalid("réponse MCP trop volumineuse").into());
            }
            bytes.extend_from_slice(&chunk);
            // The answer ends the wait, even when the server leaves the stream open.
            if let (true, true, Some(id)) = (stream, status.is_success(), id) {
                if let Some(reply) = sse_reply(&bytes, &mut read, id) {
                    return Ok(reply);
                }
            }
        }
        if !status.is_success() {
            // Some servers explain the refusal in a JSON-RPC error.
            let detail = serde_json::from_slice::<Value>(&bytes)
                .ok()
                .and_then(|value| {
                    value
                        .pointer("/error/message")
                        .and_then(Value::as_str)
                        .map(|message| message.chars().take(300).collect::<String>())
                })
                .map(|message| format!(" : {message}"))
                .unwrap_or_default();
            return Err(ZaalisError::io(format!("MCP HTTP {status}{detail}")).into());
        }
        // A notification is acknowledged with "202 Accepted" and no body.
        if id.is_none() || bytes.iter().all(u8::is_ascii_whitespace) {
            return Ok(Value::Null);
        }
        if stream {
            // The last event may lack its closing blank line.
            bytes.extend_from_slice(b"\n\n");
            return sse_reply(&bytes, &mut read, id.unwrap_or_default())
                .ok_or_else(|| ZaalisError::invalid("SSE MCP sans réponse").into());
        }
        serde_json::from_slice(&bytes).map_err(|error| ZaalisError::from(error).into())
    }
}

/// The reply to request `id` among the complete events of a stream. `read` is
/// how far earlier calls went. Progress notifications and the server's own
/// requests travel on the same stream: they are skipped.
fn sse_reply(bytes: &[u8], read: &mut usize, id: u64) -> Option<Value> {
    let mut data = String::new();
    let mut at = *read;
    while let Some(length) = bytes[at..].iter().position(|byte| *byte == b'\n') {
        let line = String::from_utf8_lossy(&bytes[at..at + length]);
        let line = line.trim_end_matches('\r');
        at += length + 1;
        if let Some(value) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(value.strip_prefix(' ').unwrap_or(value));
        } else if line.is_empty() {
            *read = at;
            if let Some(reply) = stdio_reply(&data, id) {
                return Some(reply);
            }
            data.clear();
        }
    }
    None
}

/// The reply to request `id` carried by one stdout line, if it is one.
///
/// A server also writes notifications and its own requests on the same stream,
/// and those number their ids independently: a server request `{"id":1,
/// "method":…}` is not the answer to our request 1. Blank lines and stray
/// non-JSON output (a banner printed by a launcher) are skipped the same way
/// instead of tearing the connection down.
fn stdio_reply(line: &str, id: u64) -> Option<Value> {
    let value: Value = serde_json::from_str(line.trim()).ok()?;
    if value.get("method").is_some() || value.get("id").and_then(Value::as_u64) != Some(id) {
        return None;
    }
    Some(value)
}

async fn read_bounded_line<R: AsyncBufRead + Unpin>(reader: &mut R) -> Result<Option<String>> {
    let mut bytes = Vec::new();
    loop {
        let (take, finished, empty) = {
            let available = reader.fill_buf().await?;
            if available.is_empty() {
                (0, false, true)
            } else if let Some(index) = available.iter().position(|byte| *byte == b'\n') {
                (index + 1, true, false)
            } else {
                (available.len(), false, false)
            }
        };
        if empty {
            if bytes.is_empty() {
                return Ok(None);
            }
            break;
        }
        if bytes.len().saturating_add(take) > MAX_MCP_RESPONSE + 1 {
            return Err(ZaalisError::invalid("reponse MCP trop volumineuse"));
        }
        let available = reader.fill_buf().await?;
        bytes.extend_from_slice(&available[..take]);
        reader.consume(take);
        if finished {
            break;
        }
    }
    if bytes.last() == Some(&b'\n') {
        bytes.pop();
        if bytes.last() == Some(&b'\r') {
            bytes.pop();
        }
    }
    if bytes.len() > MAX_MCP_RESPONSE {
        return Err(ZaalisError::invalid("reponse MCP trop volumineuse"));
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| ZaalisError::invalid("reponse MCP non UTF-8"))
}

fn validate_transport(transport: &McpTransport) -> Result<()> {
    match transport {
        McpTransport::Stdio {
            executable,
            args,
            env,
        } => {
            if !executable.is_absolute() || !executable.is_file() {
                return Err(ZaalisError::invalid("exécutable MCP absolu requis"));
            }
            if args.len() > 64 || env.len() > 64 {
                return Err(ZaalisError::invalid("configuration MCP trop grande"));
            }
            Ok(())
        }
        McpTransport::StreamableHttp { endpoint, .. } => validate_http(endpoint),
    }
}
fn validate_http(endpoint: &Url) -> Result<()> {
    if endpoint.username() != "" || endpoint.password().is_some() || endpoint.fragment().is_some() {
        return Err(ZaalisError::invalid(
            "URL MCP avec identifiants/fragment refusée",
        ));
    }
    let local = matches!(endpoint.host_str(), Some("localhost" | "127.0.0.1" | "::1"));
    if endpoint.scheme() != "https" && !(endpoint.scheme() == "http" && local) {
        return Err(ZaalisError::invalid(
            "MCP HTTP non chiffré autorisé seulement en loopback",
        ));
    }
    Ok(())
}
fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':'))
}

#[derive(Debug)]
pub struct McpTool {
    registry: Arc<McpRegistry>,
}
impl McpTool {
    pub fn new(registry: Arc<McpRegistry>) -> Self {
        Self { registry }
    }
}
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    server: String,
    tool: String,
    #[serde(default)]
    arguments: Value,
}
#[async_trait]
impl Tool for McpTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "mcp".into(),
            description: "Appeler un outil d'un serveur MCP Zaalis autorisé.".into(),
            input_schema: json!({"type":"object","properties":{"server":{"type":"string"},"tool":{"type":"string"},"arguments":{"type":"object"}},"required":["server","tool"],"additionalProperties":false}),
        }
    }
    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        let input: Input = serde_json::from_value(input.clone())?;
        let listed = self.registry.explicitly_listed(&input.server, &input.tool);
        Ok(
            AccessRequest::new(context.agent_id.clone(), "mcp", AccessKind::Mcp)
                .with_target(format!("{}:{}", input.server, input.tool))
                .sensitive(!listed),
        )
    }
    async fn execute(
        &self,
        input: Value,
        _context: ToolContext,
        cancel: CancellationToken,
    ) -> Result<ToolResult> {
        let input: Input = serde_json::from_value(input)?;
        let result = self
            .registry
            .call(&input.server, &input.tool, input.arguments, cancel)
            .await?;
        // A successful HTTP exchange may still be a failed MCP execution.
        // Feed it to the agent's repeated-error guard, not the success path.
        if result.get("isError").and_then(Value::as_bool) == Some(true) {
            let detail = result.pointer("/content/0/text").and_then(Value::as_str)
                .unwrap_or("échec de l’outil MCP").chars().take(1200).collect::<String>();
            return Err(ZaalisError::invalid(format!("MCP {}.{} : {detail}", input.server, input.tool)));
        }
        Ok(ToolResult {
            summary: format!("MCP {}.{}", input.server, input.tool),
            value: result,
        })
    }
}

/// Resources and prompts of the configured MCP servers.
#[derive(Debug)]
pub struct McpContextTool {
    registry: Arc<McpRegistry>,
}
impl McpContextTool {
    pub fn new(registry: Arc<McpRegistry>) -> Self {
        Self { registry }
    }
}
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ContextInput {
    server: String,
    action: String,
    #[serde(default)]
    uri: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    arguments: Option<Value>,
    #[serde(default)]
    cursor: Option<String>,
}
impl ContextInput {
    fn request(&self) -> Result<(&'static str, Value)> {
        let cursor = |mut params: Value| {
            if let Some(cursor) = &self.cursor {
                params["cursor"] = json!(cursor);
            }
            params
        };
        Ok(match self.action.as_str() {
            "list_resources" => ("resources/list", cursor(json!({}))),
            "list_resource_templates" => ("resources/templates/list", cursor(json!({}))),
            "read_resource" => {
                let uri = self.uri.as_deref().filter(|uri| !uri.is_empty() && uri.len() <= 2048)
                    .ok_or_else(|| ZaalisError::invalid("uri requis pour read_resource"))?;
                ("resources/read", json!({"uri": uri}))
            }
            "list_prompts" => ("prompts/list", cursor(json!({}))),
            "get_prompt" => {
                let name = self.name.as_deref().filter(|name| valid_name(name))
                    .ok_or_else(|| ZaalisError::invalid("name requis pour get_prompt"))?;
                let arguments = self.arguments.clone().unwrap_or_else(|| json!({}));
                if !arguments.is_object() {
                    return Err(ZaalisError::invalid("arguments doit être un objet"));
                }
                ("prompts/get", json!({"name": name, "arguments": arguments}))
            }
            _ => return Err(ZaalisError::invalid("action inconnue : list_resources, list_resource_templates, read_resource, list_prompts ou get_prompt")),
        })
    }
}
#[async_trait]
impl Tool for McpContextTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "mcp_resources".into(),
            description: "Lire le contexte d'un serveur MCP configuré sans rien modifier : list_resources, list_resource_templates, read_resource (uri), list_prompts, get_prompt (name, arguments).".into(),
            input_schema: json!({"type":"object","properties":{
                "server":{"type":"string"},
                "action":{"type":"string","enum":["list_resources","list_resource_templates","read_resource","list_prompts","get_prompt"]},
                "uri":{"type":"string"},
                "name":{"type":"string"},
                "arguments":{"type":"object"},
                "cursor":{"type":"string"}
            },"required":["server","action"],"additionalProperties":false}),
        }
    }
    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        let input: ContextInput = serde_json::from_value(input.clone())?;
        input.request()?;
        let detail = input.uri.as_deref().or(input.name.as_deref()).unwrap_or("");
        Ok(
            AccessRequest::new(context.agent_id.clone(), "mcp_resources", AccessKind::Read)
                .with_target(format!("mcp:{}:{}:{}", input.server, input.action, detail)),
        )
    }
    async fn execute(
        &self,
        input: Value,
        _context: ToolContext,
        cancel: CancellationToken,
    ) -> Result<ToolResult> {
        let input: ContextInput = serde_json::from_value(input)?;
        let (method, params) = input.request()?;
        let result = self.registry.context(&input.server, method, params, cancel).await?;
        Ok(ToolResult {
            summary: format!("MCP {} {}", input.server, input.action),
            value: result,
        })
    }
}

#[cfg(test)]
mod tests;
