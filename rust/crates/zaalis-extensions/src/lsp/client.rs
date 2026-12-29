//! The questions asked to a server, whatever protocol it speaks.
//!
//! Files are read from the disk before each question: the agent edits them
//! with its other tools, and the server must answer about what is there now.

use super::connection::{Connection, Refusal};
use super::servers::{Dialect, Launch};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use zaalis_core::{Result, ZaalisError};

const MAX_FILE: u64 = 4 * 1024 * 1024;
const MAX_OPEN: usize = 64;
const LOADING: Duration = Duration::from_secs(90);
/// Time left to a server that announces nothing, to say it is loading.
const GRACE: Duration = Duration::from_millis(400);
/// rust-analyzer says when it is ready, but not at once.
const RUST_GRACE: Duration = Duration::from_secs(5);
const DIAGNOSTICS: Duration = Duration::from_secs(8);

/// 0-based line, 0-based UTF-16 column.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Position {
    pub line: u32,
    pub column: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Location {
    pub path: PathBuf,
    pub at: Position,
}

#[derive(Debug, Clone)]
pub(super) struct Symbol {
    pub name: String,
    pub kind: String,
    pub path: Option<PathBuf>,
    pub at: Position,
    pub depth: usize,
}

#[derive(Debug, Clone)]
pub(super) struct Diagnostic {
    pub severity: &'static str,
    pub at: Position,
    pub message: String,
}

#[derive(Debug)]
struct Document {
    text: String,
    version: i64,
    used: u64,
}

#[derive(Debug, Default)]
struct Documents {
    open: HashMap<PathBuf, Document>,
    clock: u64,
}

#[derive(Debug)]
pub(super) struct Client {
    pub launch: Launch,
    connection: Connection,
    capabilities: Value,
    documents: Mutex<Documents>,
    loaded: std::sync::atomic::AtomicBool,
}

/// The same file under one name: drive letter, slashes and escapes vary from
/// one server to the other.
pub(super) fn file_key(uri: &str) -> String {
    let path = path_of(uri).map(|path| path.to_string_lossy().replace('\\', "/")).unwrap_or_else(|| uri.to_owned());
    if cfg!(windows) { path.to_lowercase() } else { path }
}

fn path_of(uri: &str) -> Option<PathBuf> {
    url::Url::parse(uri).ok()?.to_file_path().ok()
}

fn uri_of(path: &Path) -> Result<String> {
    url::Url::from_file_path(path)
        .map(String::from)
        .map_err(|()| ZaalisError::invalid("chemin sans adresse de fichier"))
}

pub(super) fn slashes(path: &Path) -> String {
    dunce::simplified(path).to_string_lossy().replace('\\', "/")
}

impl Client {
    pub async fn start(launch: Launch, cancel: &CancellationToken) -> Result<Self> {
        let connection = Connection::start(&launch)?;
        let mut capabilities = Value::Null;
        if launch.dialect == Dialect::Lsp {
            let root = uri_of(&launch.root)?;
            let answer = connection
                .request("initialize", json!({
                    "processId": std::process::id(),
                    "clientInfo": {"name":"zaalis"},
                    "rootUri": root,
                    "workspaceFolders": [{"uri":root,"name":launch.root.file_name().map(|name| name.to_string_lossy()).unwrap_or_default()}],
                    "initializationOptions": launch.options,
                    "capabilities": {
                        "general": {"positionEncodings":["utf-16"]},
                        "window": {"workDoneProgress":true},
                        "workspace": {"configuration":true,"workspaceFolders":true,"symbol":{}},
                        "textDocument": {
                            "synchronization": {"didSave":true},
                            "definition": {"linkSupport":true},
                            "implementation": {"linkSupport":true},
                            "references": {},
                            "hover": {"contentFormat":["plaintext","markdown"]},
                            "documentSymbol": {"hierarchicalDocumentSymbolSupport":true},
                            "publishDiagnostics": {},
                            "diagnostic": {}
                        },
                        "experimental": {"serverStatusNotification":true}
                    }
                }), cancel)
                .await?
                .map_err(refused)?;
            capabilities = answer["capabilities"].clone();
            connection.notify("initialized", json!({}));
        }
        Ok(Self {
            launch,
            connection,
            capabilities,
            documents: Mutex::default(),
            loaded: std::sync::atomic::AtomicBool::new(false),
        })
    }

    pub fn is_closed(&self) -> bool {
        self.connection.is_closed()
    }

    /// Bring the open files up to date, open this one and give its text.
    pub async fn sync(&self, path: &Path) -> Result<String> {
        let mut documents = self.documents.lock().await;
        let known: Vec<PathBuf> = documents.open.keys().filter(|open| *open != path).cloned().collect();
        for open in known {
            match read(&open).await {
                Ok(text) => self.update(&mut documents, &open, text)?,
                Err(_) => self.close(&mut documents, &open)?,
            }
        }
        let text = read(path).await?;
        self.update(&mut documents, path, text.clone())?;
        documents.clock += 1;
        let clock = documents.clock;
        if let Some(document) = documents.open.get_mut(path) {
            document.used = clock;
        }
        if documents.open.len() > MAX_OPEN {
            if let Some(oldest) = documents.open.iter().min_by_key(|(_, document)| document.used).map(|(path, _)| path.clone()) {
                self.close(&mut documents, &oldest)?;
            }
        }
        Ok(text)
    }

    fn update(&self, documents: &mut Documents, path: &Path, text: String) -> Result<()> {
        let version = match documents.open.get(path) {
            Some(document) if document.text == text => return Ok(()),
            Some(document) => document.version + 1,
            None => 1,
        };
        match self.launch.dialect {
            Dialect::TsServer => {
                // Opening again replaces the text.
                self.connection.notify("open", json!({"file":slashes(path),"fileContent":text,"projectRootPath":slashes(&self.launch.root)}));
            }
            Dialect::Lsp => {
                let uri = uri_of(path)?;
                self.connection.shared.diagnostics.lock().expect("diagnostics lock poisoned").remove(&file_key(&uri));
                if version == 1 {
                    let language = super::servers::language_id(path).unwrap_or(&self.launch.language);
                    self.connection.notify("textDocument/didOpen", json!({"textDocument":{"uri":uri,"languageId":language,"version":version,"text":text}}));
                } else {
                    self.connection.notify("textDocument/didChange", json!({"textDocument":{"uri":uri,"version":version},"contentChanges":[{"text":text}]}));
                    self.connection.notify("textDocument/didSave", json!({"textDocument":{"uri":uri}}));
                }
            }
        }
        let used = documents.clock;
        documents.open.insert(path.to_path_buf(), Document { text, version, used });
        Ok(())
    }

    fn close(&self, documents: &mut Documents, path: &Path) -> Result<()> {
        documents.open.remove(path);
        match self.launch.dialect {
            Dialect::TsServer => self.connection.notify("close", json!({"file":slashes(path)})),
            Dialect::Lsp => self.connection.notify("textDocument/didClose", json!({"textDocument":{"uri":uri_of(path)?}})),
        }
        Ok(())
    }

    /// False when the project is still being read: say so with the answer.
    pub async fn ready(&self, cancel: &CancellationToken) -> Result<bool> {
        use std::sync::atomic::Ordering;
        if self.launch.dialect == Dialect::TsServer || self.loaded.load(Ordering::SeqCst) {
            return Ok(true);
        }
        let grace = if self.launch.name == "rust-analyzer" { RUST_GRACE } else { GRACE };
        let ready = self.connection.settled(grace, LOADING, cancel).await?;
        self.loaded.store(ready, Ordering::SeqCst);
        Ok(ready)
    }

    async fn ask(&self, method: &str, params: Value, cancel: &CancellationToken) -> Result<Value> {
        // ContentModified, ServerCancelled: "ask again", in the protocol.
        for attempt in 0..5_u64 {
            match self.connection.request(method, params.clone(), cancel).await? {
                Ok(value) => return Ok(value),
                Err(refusal) if [-32801, -32802].contains(&refusal.code) => {
                    tokio::time::sleep(Duration::from_millis(200 * (attempt + 1))).await;
                }
                // tsserver says "no" for "nothing found".
                Err(refusal) if refusal.message.starts_with("No content available") => return Ok(Value::Null),
                Err(refusal) => return Err(refused(refusal)),
            }
        }
        Err(ZaalisError::timeout("le serveur de langage relit encore le projet : réessaie"))
    }

    fn supports(&self, capability: &str) -> Result<()> {
        match &self.capabilities[capability] {
            Value::Null | Value::Bool(false) if self.launch.dialect == Dialect::Lsp => Err(ZaalisError::unsupported(
                format!("{} ne propose pas cette recherche : utilise grep", self.launch.name),
            )),
            _ => Ok(()),
        }
    }

    pub async fn locations(&self, operation: &str, path: &Path, at: Position, cancel: &CancellationToken) -> Result<Vec<Location>> {
        let mut found = if self.launch.dialect == Dialect::TsServer {
            let body = self.ask(operation, ts_place(path, at), cancel).await?;
            let list = if operation == "references" { &body["refs"] } else { &body };
            list.as_array().into_iter().flatten().filter_map(|item| {
                Some(Location { path: PathBuf::from(item["file"].as_str()?), at: ts_position(&item["start"])? })
            }).collect::<Vec<_>>()
        } else {
            self.supports(&format!("{operation}Provider"))?;
            let mut params = json!({"textDocument":{"uri":uri_of(path)?},"position":{"line":at.line,"character":at.column}});
            if operation == "references" {
                params["context"] = json!({"includeDeclaration":true});
            }
            let body = self.ask(&format!("textDocument/{operation}"), params, cancel).await?;
            let list = match body { Value::Array(list) => list, Value::Null => Vec::new(), one => vec![one] };
            list.iter().filter_map(lsp_location).collect()
        };
        found.sort();
        found.dedup();
        Ok(found)
    }

    pub async fn hover(&self, path: &Path, at: Position, cancel: &CancellationToken) -> Result<String> {
        if self.launch.dialect == Dialect::TsServer {
            let body = self.ask("quickinfo", ts_place(path, at), cancel).await?;
            let mut text = body["displayString"].as_str().unwrap_or_default().to_owned();
            let documentation = ts_text(&body["documentation"]);
            if !documentation.is_empty() {
                text.push_str("\n\n");
                text.push_str(&documentation);
            }
            return Ok(text);
        }
        self.supports("hoverProvider")?;
        let body = self
            .ask("textDocument/hover", json!({"textDocument":{"uri":uri_of(path)?},"position":{"line":at.line,"character":at.column}}), cancel)
            .await?;
        Ok(lsp_text(&body["contents"]).trim().to_owned())
    }

    pub async fn symbols(&self, path: &Path, cancel: &CancellationToken) -> Result<Vec<Symbol>> {
        let mut found = Vec::new();
        if self.launch.dialect == Dialect::TsServer {
            let body = self.ask("navtree", json!({"file":slashes(path)}), cancel).await?;
            ts_tree(&body["childItems"], 0, &mut found);
        } else {
            self.supports("documentSymbolProvider")?;
            let body = self.ask("textDocument/documentSymbol", json!({"textDocument":{"uri":uri_of(path)?}}), cancel).await?;
            lsp_tree(&body, 0, &mut found);
            for symbol in &mut found {
                symbol.path = None;
            }
        }
        Ok(found)
    }

    pub async fn search(&self, query: &str, path: &Path, limit: usize, cancel: &CancellationToken) -> Result<Vec<Symbol>> {
        if self.launch.dialect == Dialect::TsServer {
            let body = self
                .ask("navto", json!({"searchValue":query,"file":slashes(path),"maxResultCount":limit}), cancel)
                .await?;
            return Ok(body.as_array().into_iter().flatten().filter_map(|item| {
                Some(Symbol {
                    name: qualified(item["name"].as_str()?, &item["containerName"]),
                    kind: item["kind"].as_str().unwrap_or_default().to_owned(),
                    path: Some(PathBuf::from(item["file"].as_str()?)),
                    at: ts_position(&item["start"])?,
                    depth: 0,
                })
            }).collect());
        }
        self.supports("workspaceSymbolProvider")?;
        let body = self.ask("workspace/symbol", json!({"query":query}), cancel).await?;
        let mut found = Vec::new();
        lsp_tree(&body, 0, &mut found);
        Ok(found)
    }

    /// `None`: the server said nothing about this file in time.
    pub async fn diagnostics(&self, path: &Path, cancel: &CancellationToken) -> Result<Option<Vec<Diagnostic>>> {
        let mut found: Vec<Diagnostic> = Vec::new();
        if self.launch.dialect == Dialect::TsServer {
            for command in ["syntacticDiagnosticsSync", "semanticDiagnosticsSync"] {
                let body = self.ask(command, json!({"file":slashes(path)}), cancel).await?;
                found.extend(body.as_array().into_iter().flatten().filter_map(|item| Some(Diagnostic {
                    severity: match item["category"].as_str() { Some("error") => "erreur", Some("warning") => "avertissement", _ => return None },
                    at: ts_position(&item["start"])?,
                    message: format!("TS{} {}", item["code"], item["text"].as_str().unwrap_or_default()),
                })));
            }
            found.sort_by_key(|item| item.at);
            return Ok(Some(found));
        }
        let uri = uri_of(path)?;
        let list = if self.capabilities["diagnosticProvider"].is_object() {
            let body = self.ask("textDocument/diagnostic", json!({"textDocument":{"uri":uri}}), cancel).await?;
            body["items"].as_array().cloned().unwrap_or_default()
        } else {
            let key = file_key(&uri);
            let shared = &self.connection.shared;
            let deadline = tokio::time::Instant::now() + DIAGNOSTICS;
            loop {
                let changed = shared.changed.notified();
                tokio::pin!(changed);
                changed.as_mut().enable();
                if let Some(list) = shared.diagnostics.lock().expect("diagnostics lock poisoned").get(&key) {
                    break list.clone();
                }
                if self.is_closed() || tokio::time::Instant::now() >= deadline {
                    return Ok(None);
                }
                tokio::select! {
                    () = &mut changed => {}
                    () = tokio::time::sleep_until(deadline) => {}
                    () = cancel.cancelled() => return Err(ZaalisError::cancelled()),
                }
            }
        };
        found.extend(list.iter().filter_map(|item| Some(Diagnostic {
            severity: match item["severity"].as_i64().unwrap_or(1) { 1 => "erreur", 2 => "avertissement", _ => return None },
            at: lsp_position(&item["range"]["start"])?,
            message: match item["source"].as_str() {
                Some(source) => format!("[{source}] {}", item["message"].as_str().unwrap_or_default()),
                None => item["message"].as_str().unwrap_or_default().to_owned(),
            },
        })));
        found.sort_by_key(|item| item.at);
        Ok(Some(found))
    }

    /// Without a tsconfig, TypeScript only knows the files reached from the
    /// open ones: an absence of references then proves nothing.
    pub async fn partial_project(&self, path: &Path, cancel: &CancellationToken) -> bool {
        self.launch.dialect == Dialect::TsServer
            && self
                .ask("projectInfo", json!({"file":slashes(path),"needFileNameList":false}), cancel)
                .await
                .is_ok_and(|body| body["configFileName"].as_str().is_some_and(|name| name.contains("inferredProject")))
    }
}

fn refused(refusal: Refusal) -> ZaalisError {
    ZaalisError::tool(format!("serveur de langage : {}", refusal.message.lines().next().unwrap_or_default()))
}

async fn read(path: &Path) -> Result<String> {
    if tokio::fs::metadata(path).await?.len() > MAX_FILE {
        return Err(ZaalisError::invalid("fichier trop gros pour le serveur de langage"));
    }
    Ok(String::from_utf8_lossy(&tokio::fs::read(path).await?).into_owned())
}

fn ts_place(path: &Path, at: Position) -> Value {
    json!({"file":slashes(path),"line":at.line + 1,"offset":at.column + 1})
}

fn number(value: &Value) -> Option<u32> {
    value.as_u64().and_then(|value| u32::try_from(value).ok())
}

fn ts_position(value: &Value) -> Option<Position> {
    Some(Position { line: number(&value["line"])?.checked_sub(1)?, column: number(&value["offset"])?.checked_sub(1)? })
}

fn lsp_position(value: &Value) -> Option<Position> {
    Some(Position { line: number(&value["line"])?, column: number(&value["character"])? })
}

fn lsp_location(value: &Value) -> Option<Location> {
    let uri = value["uri"].as_str().or_else(|| value["targetUri"].as_str())?;
    let range = [&value["targetSelectionRange"], &value["range"], &value["targetRange"]]
        .into_iter()
        .find(|range| range.is_object())?;
    Some(Location { path: path_of(uri)?, at: lsp_position(&range["start"])? })
}

/// Text, or a list of parts, depending on the version.
fn ts_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts.iter().filter_map(|part| part["text"].as_str()).collect(),
        _ => String::new(),
    }
}

fn lsp_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts.iter().map(lsp_text).filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n\n"),
        Value::Object(_) => value["value"].as_str().unwrap_or_default().to_owned(),
        _ => String::new(),
    }
}

fn qualified(name: &str, container: &Value) -> String {
    match container.as_str() {
        Some(container) if !container.is_empty() => format!("{container}.{name}"),
        _ => name.to_owned(),
    }
}

fn ts_tree(items: &Value, depth: usize, found: &mut Vec<Symbol>) {
    for item in items.as_array().into_iter().flatten() {
        let kind = item["kind"].as_str().unwrap_or_default();
        let at = [&item["nameSpan"]["start"], &item["spans"][0]["start"]].into_iter().find_map(ts_position);
        if let (Some(name), Some(at), false) = (item["text"].as_str(), at, kind == "alias") {
            found.push(Symbol { name: name.to_owned(), kind: kind.to_owned(), path: None, at, depth });
        }
        ts_tree(&item["childItems"], depth + 1, found);
    }
}

fn lsp_tree(items: &Value, depth: usize, found: &mut Vec<Symbol>) {
    for item in items.as_array().into_iter().flatten() {
        let place = lsp_location(&item["location"]);
        let at = lsp_position(&item["selectionRange"]["start"]).or(place.as_ref().map(|place| place.at));
        let path = place.map(|place| place.path).or_else(|| item["location"]["uri"].as_str().and_then(path_of));
        if let Some(name) = item["name"].as_str() {
            found.push(Symbol {
                name: qualified(name, &item["containerName"]),
                kind: symbol_kind(item["kind"].as_u64()).to_owned(),
                path,
                at: at.unwrap_or(Position { line: 0, column: 0 }),
                depth,
            });
        }
        lsp_tree(&item["children"], depth + 1, found);
    }
}

fn symbol_kind(kind: Option<u64>) -> &'static str {
    const KINDS: [&str; 26] = [
        "file", "module", "namespace", "package", "class", "method", "property", "field", "constructor", "enum",
        "interface", "function", "variable", "constant", "string", "number", "boolean", "array", "object", "key",
        "null", "enum member", "struct", "event", "operator", "type parameter",
    ];
    kind.and_then(|kind| usize::try_from(kind).ok()).and_then(|kind| KINDS.get(kind.wrapping_sub(1)).copied()).unwrap_or("symbol")
}
