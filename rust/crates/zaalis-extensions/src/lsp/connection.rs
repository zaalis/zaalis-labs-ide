//! One language server process: framing, answers, and what it announces.

use super::servers::{Dialect, Launch};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, Notify};
use tokio_util::sync::CancellationToken;
use zaalis_core::{Result, ZaalisError};

const MAX_BODY: usize = 32 * 1024 * 1024;
const MAX_HEADER: u64 = 8 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

type Answer = std::result::Result<Value, Refusal>;

#[derive(Debug, Clone)]
pub(super) struct Refusal {
    pub code: i64,
    pub message: String,
}

#[derive(Debug)]
pub(super) struct Shared {
    dialect: Dialect,
    outgoing: mpsc::UnboundedSender<Vec<u8>>,
    pending: Mutex<HashMap<i64, oneshot::Sender<Answer>>>,
    /// Last diagnostics pushed for each file, by normalised path.
    pub diagnostics: Mutex<HashMap<String, Vec<Value>>>,
    busy: Mutex<HashSet<String>>,
    /// Said by the servers that know when they are ready (rust-analyzer).
    quiescent: Mutex<Option<bool>>,
    pub changed: Notify,
    closed: AtomicBool,
    stderr: Mutex<String>,
}

#[derive(Debug)]
pub(super) struct Connection {
    pub shared: Arc<Shared>,
    next_id: AtomicI64,
    /// Killed when the connection goes, with what it started (`cargo check`).
    _child: Box<dyn zaalis_exec::ChildWrapper>,
}

impl Connection {
    pub fn start(launch: &Launch) -> Result<Self> {
        let mut command = Command::new(&launch.program);
        command
            .args(&launch.args)
            .current_dir(&launch.root)
            .env_clear()
            .envs(zaalis_exec::development_environment(None))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000); // no console window
        let mut child = zaalis_exec::spawn_contained(command)?;
        let gone = || ZaalisError::io("serveur de langage indisponible");
        let mut input = child.stdin().take().ok_or_else(gone)?;
        let output = child.stdout().take().ok_or_else(gone)?;
        let mut errors = child.stderr().take().ok_or_else(gone)?;
        let (outgoing, mut messages) = mpsc::unbounded_channel::<Vec<u8>>();
        let shared = Arc::new(Shared {
            dialect: launch.dialect,
            outgoing,
            pending: Mutex::default(),
            diagnostics: Mutex::default(),
            busy: Mutex::default(),
            quiescent: Mutex::default(),
            changed: Notify::new(),
            closed: AtomicBool::new(false),
            stderr: Mutex::default(),
        });
        tokio::spawn(async move {
            while let Some(message) = messages.recv().await {
                if input.write_all(&message).await.is_err() || input.flush().await.is_err() {
                    break;
                }
            }
        });
        // Weak: a reader must not keep the server of a finished session alive.
        let reader = Arc::downgrade(&shared);
        tokio::spawn(async move {
            let mut output = BufReader::new(output);
            while let Ok(Some(message)) = read_message(&mut output).await {
                let Some(shared) = reader.upgrade() else { return };
                shared.receive(message);
            }
            if let Some(shared) = reader.upgrade() {
                shared.close();
            }
        });
        let log = Arc::downgrade(&shared);
        tokio::spawn(async move {
            let mut buffer = [0_u8; 1024];
            while let Ok(count @ 1..) = errors.read(&mut buffer).await {
                let Some(shared) = log.upgrade() else { return };
                let mut text = shared.stderr.lock().expect("stderr lock poisoned");
                if text.len() < 2_000 {
                    text.push_str(&String::from_utf8_lossy(&buffer[..count]));
                }
            }
        });
        Ok(Self { shared, next_id: AtomicI64::new(1), _child: child })
    }

    pub fn is_closed(&self) -> bool {
        self.shared.closed.load(Ordering::SeqCst)
    }

    pub fn notify(&self, method: &str, params: Value) {
        self.shared.send(match self.shared.dialect {
            Dialect::Lsp => json!({"jsonrpc":"2.0","method":method,"params":params}),
            Dialect::TsServer => {
                json!({"seq":self.next_id.fetch_add(1, Ordering::SeqCst),"type":"request","command":method,"arguments":params})
            }
        });
    }

    pub async fn request(&self, method: &str, params: Value, cancel: &CancellationToken) -> Result<Answer> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (sender, answer) = oneshot::channel();
        self.shared.pending.lock().expect("pending lock poisoned").insert(id, sender);
        // After registering: a server that stops now empties `pending` for us.
        if self.is_closed() {
            return Err(self.stopped());
        }
        self.shared.send(match self.shared.dialect {
            Dialect::Lsp => json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}),
            Dialect::TsServer => json!({"seq":id,"type":"request","command":method,"arguments":params}),
        });
        let result = tokio::select! {
            answer = answer => answer.map_err(|_| self.stopped()),
            () = tokio::time::sleep(REQUEST_TIMEOUT) => Err(ZaalisError::timeout(format!("le serveur de langage n'a pas répondu à {method}"))),
            () = cancel.cancelled() => Err(ZaalisError::cancelled()),
        };
        if result.is_err() {
            self.shared.pending.lock().expect("pending lock poisoned").remove(&id);
            if self.shared.dialect == Dialect::Lsp {
                self.notify("$/cancelRequest", json!({"id":id}));
            }
        }
        result
    }

    fn stopped(&self) -> ZaalisError {
        let text = self.shared.stderr.lock().expect("stderr lock poisoned").trim().to_owned();
        let text: String = zaalis_secrets::sanitize(&text).chars().take(600).collect();
        ZaalisError::io(if text.is_empty() {
            "le serveur de langage s'est arrêté".to_owned()
        } else {
            format!("le serveur de langage s'est arrêté : {text}")
        })
    }

    /// Wait until the project is loaded. False: still working at the end of
    /// the delay, an answer may be incomplete.
    pub async fn settled(&self, grace: Duration, limit: Duration, cancel: &CancellationToken) -> Result<bool> {
        let started = tokio::time::Instant::now();
        loop {
            let changed = self.shared.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if self.is_closed() {
                return Err(self.stopped());
            }
            let busy = !self.shared.busy.lock().expect("busy lock poisoned").is_empty();
            let quiescent = *self.shared.quiescent.lock().expect("quiescent lock poisoned");
            let elapsed = started.elapsed();
            if quiescent == Some(true) || (quiescent.is_none() && !busy && elapsed >= grace) {
                return Ok(true);
            }
            if elapsed >= limit {
                return Ok(false);
            }
            let next = if busy || quiescent.is_some() { limit - elapsed } else { grace - elapsed };
            tokio::select! {
                () = &mut changed => {}
                () = tokio::time::sleep(next) => {}
                () = cancel.cancelled() => return Err(ZaalisError::cancelled()),
            }
        }
    }
}

impl Shared {
    fn send(&self, message: Value) {
        let body = message.to_string();
        let bytes = match self.dialect {
            Dialect::Lsp => format!("Content-Length: {}\r\n\r\n{body}", body.len()),
            Dialect::TsServer => format!("{body}\n"),
        };
        let _ = self.outgoing.send(bytes.into_bytes());
    }

    fn settle(&self, id: i64, answer: Answer) {
        if let Some(sender) = self.pending.lock().expect("pending lock poisoned").remove(&id) {
            let _ = sender.send(answer);
        }
    }

    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.pending.lock().expect("pending lock poisoned").clear();
        self.changed.notify_waiters();
    }

    fn receive(&self, message: Value) {
        if self.dialect == Dialect::TsServer {
            if message["type"] == "response" {
                let answer = if message["success"] == true {
                    Ok(message["body"].clone())
                } else {
                    Err(Refusal { code: 0, message: message["message"].as_str().unwrap_or("refus").to_owned() })
                };
                self.settle(message["request_seq"].as_i64().unwrap_or(-1), answer);
            }
            return;
        }
        let Some(method) = message["method"].as_str() else {
            let answer = match message.get("error") {
                Some(error) if !error.is_null() => Err(Refusal {
                    code: error["code"].as_i64().unwrap_or(0),
                    message: error["message"].as_str().unwrap_or("refus").to_owned(),
                }),
                _ => Ok(message["result"].clone()),
            };
            self.settle(message["id"].as_i64().unwrap_or(-1), answer);
            return;
        };
        let params = &message["params"];
        if let Some(id) = message.get("id") {
            // Requests of the server. It never writes in the project through us.
            let reply = match method {
                "workspace/configuration" => {
                    let count = params["items"].as_array().map_or(0, Vec::len);
                    json!({"jsonrpc":"2.0","id":id,"result":vec![Value::Null; count]})
                }
                "client/registerCapability" | "client/unregisterCapability"
                | "window/workDoneProgress/create" | "window/showMessageRequest"
                | "workspace/diagnostic/refresh" => json!({"jsonrpc":"2.0","id":id,"result":null}),
                "workspace/applyEdit" => json!({"jsonrpc":"2.0","id":id,"result":{"applied":false}}),
                _ => json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"non pris en charge"}}),
            };
            self.send(reply);
            return;
        }
        match method {
            "textDocument/publishDiagnostics" => {
                let file = params["uri"].as_str().map(super::client::file_key).unwrap_or_default();
                let list = params["diagnostics"].as_array().cloned().unwrap_or_default();
                self.diagnostics.lock().expect("diagnostics lock poisoned").insert(file, list);
            }
            "$/progress" => {
                let token = params["token"].to_string();
                let mut busy = self.busy.lock().expect("busy lock poisoned");
                match params["value"]["kind"].as_str() {
                    Some("begin") => { busy.insert(token); }
                    Some("end") => { busy.remove(&token); }
                    _ => return,
                }
            }
            "experimental/serverStatus" => {
                *self.quiescent.lock().expect("quiescent lock poisoned") = params["quiescent"].as_bool();
            }
            _ => return,
        }
        self.changed.notify_waiters();
    }
}

/// Both dialects answer with the same framing. `None` at the end.
pub(super) async fn read_message<R: AsyncRead + Unpin>(reader: &mut BufReader<R>) -> Result<Option<Value>> {
    let mut length = None;
    loop {
        let mut line = Vec::new();
        if (&mut *reader).take(MAX_HEADER).read_until(b'\n', &mut line).await? == 0 {
            return Ok(None);
        }
        let line = String::from_utf8_lossy(&line);
        let line = line.trim();
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = value.trim().parse::<usize>().ok();
            }
            continue;
        }
        // The body of the previous message may end with a line break.
        if !line.is_empty() || length.is_none() {
            continue;
        }
        let size = length.filter(|size| *size <= MAX_BODY)
            .ok_or_else(|| ZaalisError::invalid("réponse du serveur de langage trop volumineuse"))?;
        let mut body = vec![0_u8; size];
        reader.read_exact(&mut body).await?;
        return Ok(Some(serde_json::from_slice(&body)?));
    }
}
