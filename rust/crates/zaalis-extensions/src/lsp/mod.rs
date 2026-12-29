//! `lsp`: ask the language server of the project instead of searching text.
//!
//! Inspired by the tool of Grok Build, written for Zaalis: a symbol is named,
//! not pointed at by a column the model would have to count; TypeScript needs
//! nothing more than the package of the project; and starting a server, which
//! may run code of the project, follows the permission of a command.

mod client;
mod connection;
mod servers;
#[cfg(test)]
mod tests;

use async_trait::async_trait;
use client::{Client, Location, Position};
use serde::Deserialize;
use serde_json::{json, Value};
use servers::{launch_for, Launch, UserServers};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::OnceCell;
use tokio_util::sync::CancellationToken;
use zaalis_core::{AccessKind, Result, ZaalisError};
use zaalis_fs::Workspace;
use zaalis_guard::AccessRequest;
use zaalis_tools::{Tool, ToolContext, ToolDefinition, ToolResult};

const DEFAULT_LIMIT: usize = 40;
const MAX_LIMIT: usize = 200;
const MAX_SERVERS: usize = 6;
const IDLE: Duration = Duration::from_secs(10 * 60);
const MAX_LINE: usize = 160;
const MAX_HOVER: usize = 3_000;

type Key = (PathBuf, String);

#[derive(Debug)]
struct Running {
    client: Arc<OnceCell<Client>>,
    workspace: PathBuf,
    used: Instant,
}

#[derive(Debug, Default)]
struct Pool {
    running: Mutex<HashMap<Key, Running>>,
    /// Commands already allowed: a server that stopped may start again.
    allowed: Mutex<HashSet<Key>>,
}

#[derive(Debug)]
pub struct LspTool {
    /// An unreadable `lsp.json` is told when the tool is used: it must not
    /// prevent the whole session from starting.
    user: Result<UserServers>,
    pool: Arc<Pool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Operation {
    Definition,
    References,
    Implementation,
    Hover,
    Symbols,
    WorkspaceSymbols,
    Diagnostics,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    operation: Operation,
    path: String,
    #[serde(default)]
    symbol: Option<String>,
    #[serde(default)]
    line: Option<u32>,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

impl LspTool {
    pub fn new(user_root: Option<&Path>) -> Self {
        Self { user: UserServers::load(user_root), pool: Arc::default() }
    }

    fn prepare(&self, input: &Value, workspace: &Workspace) -> Result<(Input, zaalis_fs::ResolvedPath, Launch)> {
        let args: Input = serde_json::from_value(input.clone())?;
        // A long-running process, which the strict sandbox refuses; and one
        // that would not go through the proxy of the network policy.
        let set = |name: &str| std::env::var(name).unwrap_or_default().to_ascii_lowercase();
        if set("ZAALIS_SANDBOX_MODE") == "strict" || ["dev", "on", "1", "strict"].contains(&set("ZAALIS_NET_POLICY").as_str()) {
            return Err(ZaalisError::unsupported("serveur de langage refusé par le bac à sable : utilise grep et read"));
        }
        let path = workspace.resolve(&args.path)?;
        if !path.is_file() {
            return Err(ZaalisError::not_found(format!("fichier introuvable : {}", args.path)));
        }
        let user = self.user.as_ref().map_err(|error| ZaalisError::new(error.code, error.message.clone()))?;
        let launch = launch_for(user, workspace, path.absolute())?;
        Ok((args, path, launch))
    }

    async fn client(&self, launch: &Launch, workspace: &Workspace, cancel: &CancellationToken) -> Result<Arc<OnceCell<Client>>> {
        let key = (launch.root.clone(), launch.command());
        self.pool.allowed.lock().expect("allowed lock poisoned").insert(key.clone());
        let client = {
            let mut running = self.pool.running.lock().expect("running lock poisoned");
            running.retain(|_, entry| entry.client.get().is_none_or(|client| !client.is_closed()));
            if running.len() >= MAX_SERVERS && !running.contains_key(&key) {
                if let Some(oldest) = running.iter().min_by_key(|(_, entry)| entry.used).map(|(key, _)| key.clone()) {
                    running.remove(&oldest);
                }
            }
            if running.is_empty() {
                stop_when_idle(Arc::downgrade(&self.pool));
            }
            let entry = running.entry(key).or_insert_with(|| Running {
                client: Arc::default(),
                workspace: workspace.root().to_path_buf(),
                used: Instant::now(),
            });
            entry.used = Instant::now();
            Arc::clone(&entry.client)
        };
        client.get_or_try_init(|| Client::start(launch.clone(), cancel)).await?;
        Ok(client)
    }
}

/// A server of a large project holds gigabytes: not for the whole session.
fn stop_when_idle(pool: std::sync::Weak<Pool>) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            let Some(pool) = pool.upgrade() else { return };
            let mut running = pool.running.lock().expect("running lock poisoned");
            running.retain(|_, entry| entry.used.elapsed() < IDLE);
            if running.is_empty() {
                return;
            }
        }
    });
}

#[async_trait]
impl Tool for LspTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "lsp".into(),
            description: "Interroger le serveur de langage du projet : pour un symbole, plus exact et plus court que grep puis read. definition, references, implementation, hover (type et documentation), symbols (plan de path), workspace_symbols (chercher query dans tout le projet), diagnostics (erreurs de path, à lire après une modification). Désigne le symbole par son nom (symbol) ; line départage plusieurs occurrences.".into(),
            input_schema: json!({"type":"object","properties":{
                "operation":{"type":"string","enum":["definition","references","implementation","hover","symbols","workspace_symbols","diagnostics"]},
                "path":{"type":"string","description":"Fichier où le symbole apparaît ; pour workspace_symbols, un fichier du même langage"},
                "symbol":{"type":"string"},
                "line":{"type":"integer","minimum":1},
                "query":{"type":"string"},
                "limit":{"type":"integer","minimum":1,"maximum":MAX_LIMIT}
            },"required":["operation","path"],"additionalProperties":false}),
        }
    }

    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        let (_, path, launch) = self.prepare(input, &context.workspace)?;
        let command = launch.command();
        let allowed = self.pool.allowed.lock().expect("allowed lock poisoned").contains(&(launch.root, command.clone()));
        let request = if allowed {
            AccessRequest::new(context.agent_id.clone(), "lsp", AccessKind::Read).with_target(path.relative())
        } else {
            AccessRequest::new(context.agent_id.clone(), "lsp", AccessKind::Execute).with_target(command)
        };
        Ok(request.sensitive(path.is_sensitive()))
    }

    async fn execute(&self, input: Value, context: ToolContext, cancel: CancellationToken) -> Result<ToolResult> {
        let (args, path, launch) = self.prepare(&input, &context.workspace)?;
        let limit = args.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
        let cell = self.client(&launch, &context.workspace, &cancel).await?;
        let client = cell.get().ok_or_else(|| ZaalisError::internal("serveur de langage absent"))?;
        let text = client.sync(path.absolute()).await?;
        let mut notes = Vec::new();
        if !client.ready(&cancel).await? {
            notes.push("Le serveur lit encore le projet : ce résultat peut être incomplet.");
        }
        let file = path.absolute();
        let mut lines = Lines::new(&context.workspace);
        let (summary, result) = match args.operation {
            Operation::Definition | Operation::References | Operation::Implementation => {
                let at = locate(&text, args.symbol.as_deref(), args.line)?;
                let (method, title) = match args.operation {
                    Operation::Definition => ("definition", "définition(s)"),
                    Operation::References => ("references", "référence(s)"),
                    _ => ("implementation", "implémentation(s)"),
                };
                let found = client.locations(method, file, at, &cancel).await?;
                if args.operation == Operation::References && client.partial_project(file, &cancel).await {
                    notes.push("Projet sans tsconfig ni jsconfig : seuls les fichiers reliés par des imports sont vus. Complète avec grep.");
                }
                (format!("{} {title}", found.len()), lines.locations(&found, limit))
            }
            Operation::Hover => {
                let at = locate(&text, args.symbol.as_deref(), args.line)?;
                let hover: String = client.hover(file, at, &cancel).await?.chars().take(MAX_HOVER).collect();
                (if hover.is_empty() { "Aucune information" } else { "Type et documentation" }.into(), hover)
            }
            Operation::Symbols => {
                let found = client.symbols(file, &cancel).await?;
                let shown = found.iter().take(limit)
                    .map(|symbol| format!("{}{}: {} {}", "  ".repeat(symbol.depth), symbol.at.line + 1, symbol.kind, symbol.name))
                    .collect();
                (format!("{} symbole(s)", found.len()), listing(shown, found.len()))
            }
            Operation::WorkspaceSymbols => {
                let query = args.query.as_deref().or(args.symbol.as_deref()).map(str::trim).filter(|query| !query.is_empty())
                    .ok_or_else(|| ZaalisError::invalid("query attendu avec workspace_symbols"))?;
                let found = client.search(query, file, limit, &cancel).await?;
                let shown = found.iter().take(limit)
                    .map(|symbol| format!("{}:{} {} {}", symbol.path.as_deref().map(|path| lines.name(path)).unwrap_or_default(), symbol.at.line + 1, symbol.kind, symbol.name))
                    .collect();
                (format!("{} symbole(s)", found.len()), listing(shown, found.len()))
            }
            Operation::Diagnostics => match client.diagnostics(file, &cancel).await? {
                Some(found) => {
                    let errors = found.iter().filter(|item| item.severity == "erreur").count();
                    let shown = found.iter().take(limit)
                        .map(|item| format!("{}:{} {} {}", item.at.line + 1, item.at.column + 1, item.severity, cut(&item.message, 400)))
                        .collect();
                    (format!("{errors} erreur(s), {} avertissement(s)", found.len() - errors), listing(shown, found.len()))
                }
                None => {
                    notes.push("Le serveur n'a rien dit de ce fichier : vérifie avec le compilateur ou les tests.");
                    ("Diagnostic indisponible".into(), String::new())
                }
            },
        };
        let mut value = json!({"server":launch.name,"result":result});
        if !notes.is_empty() {
            value["note"] = json!(notes.join(" "));
        }
        Ok(ToolResult { summary, value })
    }

    async fn release(&self, workspace: &Path) {
        self.pool.running.lock().expect("running lock poisoned").retain(|_, entry| !entry.workspace.starts_with(workspace));
    }
}

/// Where the symbol is: on the given line, else its nearest occurrence.
fn locate(text: &str, symbol: Option<&str>, line: Option<u32>) -> Result<Position> {
    // `Client::start`, `client.start()` and `start` designate the same word.
    let word = symbol
        .map(|symbol| symbol.trim().trim_end_matches("()"))
        .and_then(|symbol| symbol.rsplit(|c: char| !in_word(c)).find(|part| !part.is_empty()))
        .ok_or_else(|| ZaalisError::invalid("symbol attendu : le nom à chercher dans path"))?;
    let wanted = line.unwrap_or(1).saturating_sub(1);
    let mut best: Option<Position> = None;
    for (index, content) in text.lines().enumerate() {
        let index = u32::try_from(index).unwrap_or(u32::MAX);
        let Some(at) = whole_word(content, word) else { continue };
        let found = Position { line: index, column: u32::try_from(content[..at].encode_utf16().count()).unwrap_or(0) };
        if best.is_none_or(|best| index.abs_diff(wanted) < best.line.abs_diff(wanted)) {
            best = Some(found);
        }
    }
    best.ok_or_else(|| ZaalisError::not_found(format!("« {word} » n'apparaît pas dans ce fichier")))
}

fn in_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

fn whole_word(line: &str, word: &str) -> Option<usize> {
    line.match_indices(word)
        .map(|(at, _)| at)
        .find(|at| {
            !line[..*at].chars().next_back().is_some_and(in_word)
                && !line[at + word.len()..].chars().next().is_some_and(in_word)
        })
}

fn cut(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max { text.to_owned() } else { text.chars().take(max).chain(['…']).collect() }
}

fn listing(mut shown: Vec<String>, total: usize) -> String {
    if total > shown.len() {
        shown.push(format!("… et {} autre(s) : augmente limit pour les voir", total - shown.len()));
    }
    shown.join("\n")
}

/// Quotes the source of each place, so that no `read` is needed to see it.
struct Lines<'a> {
    workspace: &'a Workspace,
    files: HashMap<PathBuf, Option<Vec<String>>>,
}

impl<'a> Lines<'a> {
    fn new(workspace: &'a Workspace) -> Self {
        Self { workspace, files: HashMap::new() }
    }

    /// Relative inside the project, whole outside of it.
    fn name(&self, path: &Path) -> String {
        dunce::canonicalize(path)
            .ok()
            .and_then(|path| path.strip_prefix(self.workspace.root()).ok().map(client::slashes))
            .unwrap_or_else(|| client::slashes(path))
    }

    fn quote(&mut self, path: &Path, line: u32) -> String {
        let workspace = self.workspace;
        self.files
            .entry(path.to_path_buf())
            .or_insert_with(|| {
                let inside = workspace.contains(path) && !workspace.is_sensitive_relative(&client::slashes(path));
                inside
                    .then(|| std::fs::read_to_string(path).ok())
                    .flatten()
                    .map(|text| text.lines().map(str::to_owned).collect())
            })
            .as_ref()
            .and_then(|lines| lines.get(line as usize))
            .map(|text| zaalis_secrets::sanitize(&cut(text, MAX_LINE)).into_owned())
            .unwrap_or_default()
    }

    fn locations(&mut self, found: &[Location], limit: usize) -> String {
        let mut shown = Vec::new();
        let mut current = None;
        for location in found.iter().take(limit) {
            if current != Some(&location.path) {
                shown.push(self.name(&location.path));
                current = Some(&location.path);
            }
            let quote = self.quote(&location.path, location.at.line);
            shown.push(format!("  {}: {quote}", location.at.line + 1).trim_end().to_owned());
        }
        if found.len() > limit {
            shown.push(format!("… et {} autre(s) : augmente limit pour les voir", found.len() - limit));
        }
        shown.join("\n")
    }
}
