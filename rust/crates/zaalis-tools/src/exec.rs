use crate::{Tool, ToolContext, ToolDefinition, ToolResult, ToolRuntime};
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use zaalis_core::{AccessKind, Result, ZaalisError};
use zaalis_exec::{ExecRuntime, PtyRuntime, SandboxLevel, WaitOptions, WaitReason};
use zaalis_guard::AccessRequest;

#[derive(Debug, Clone, Copy)]
enum ExecKind {
    Run,
    Process,
    Pty,
}

#[derive(Debug, Clone)]
pub struct ExecTool {
    kind: ExecKind,
    runtimes: Arc<ExecRuntimes>,
}

#[derive(Debug)]
pub(crate) struct ExecRuntimes {
    entries: Mutex<HashMap<PathBuf, RuntimePair>>,
}

type RuntimePair = (Arc<ExecRuntime>, Arc<PtyRuntime>);

impl ExecRuntimes {
    fn new(exec: ExecRuntime) -> Result<Self> {
        let root = exec.root().to_path_buf();
        let pty = Arc::new(PtyRuntime::new(&root)?);
        let mut entries = HashMap::new();
        entries.insert(root, (Arc::new(exec), pty));
        Ok(Self {
            entries: Mutex::new(entries),
        })
    }

    fn all(&self) -> Vec<Arc<ExecRuntime>> {
        self.entries
            .lock()
            .expect("exec runtimes lock poisoned")
            .values()
            .map(|entry| Arc::clone(&entry.0))
            .collect()
    }

    fn for_root(&self, root: &Path) -> Result<(Arc<ExecRuntime>, Arc<PtyRuntime>)> {
        let root = root.to_path_buf();
        let mut entries = self.entries.lock().expect("exec runtimes lock poisoned");
        if let Some(entry) = entries.get(&root) {
            return Ok((Arc::clone(&entry.0), Arc::clone(&entry.1)));
        }
        let exec = Arc::new(ExecRuntime::new(&root)?);
        let pty = Arc::new(PtyRuntime::new(&root)?);
        entries.insert(root, (Arc::clone(&exec), Arc::clone(&pty)));
        Ok((exec, pty))
    }
}

impl ExecTool {
    fn name(&self) -> &'static str {
        match self.kind {
            ExecKind::Run => "run",
            ExecKind::Process => "process",
            ExecKind::Pty => "pty",
        }
    }

    fn runtimes(&self, context: &ToolContext) -> Result<(Arc<ExecRuntime>, Arc<PtyRuntime>)> {
        let runtimes = self.runtimes.for_root(context.workspace.root())?;
        if runtimes.0.sandbox_level() == SandboxLevel::Strict && !matches!(self.kind, ExecKind::Run)
        {
            return Err(zaalis_core::ZaalisError::unsupported(
                "processus persistant et PTY refusés en sandbox strict",
            ));
        }
        Ok(runtimes)
    }
}

impl ToolRuntime {
    /// Every background process the agents started, across workspaces.
    pub async fn background_processes(&self) -> Vec<zaalis_exec::ProcessInfo> {
        let runtimes = self.exec_runtimes.lock().expect("exec handle poisoned").clone();
        let Some(runtimes) = runtimes else { return Vec::new() };
        let mut all = Vec::new();
        for runtime in runtimes.all() {
            all.extend(runtime.list().await);
        }
        all.sort_by(|left, right| left.process_id.cmp(&right.process_id));
        all
    }

    /// Stop a background process at the user's request. This is the user
    /// acting, not the model, so the guard is not consulted.
    pub async fn kill_background_process(&self, process_id: &str) -> Result<zaalis_exec::ProcessPoll> {
        let runtimes = self.exec_runtimes.lock().expect("exec handle poisoned").clone();
        let runtimes = runtimes.ok_or_else(|| ZaalisError::not_found("aucun processus"))?;
        for runtime in runtimes.all() {
            if runtime.list().await.iter().any(|process| process.process_id == process_id) {
                return runtime.kill(process_id).await;
            }
        }
        Err(ZaalisError::not_found(format!("processus inconnu : {process_id}")))
    }

    /// Stop every background process spawned inside `workspace_root` (used before Windows worktree removal).
    pub async fn kill_workspace_processes(&self, workspace_root: &Path) {
        self.release_workspace(workspace_root).await;
        let Some(runtimes) = self.exec_runtimes.lock().expect("exec handle poisoned").clone() else {
            return;
        };
        let target = dunce::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
        let matching: Vec<Arc<ExecRuntime>> = {
            let entries = runtimes.entries.lock().expect("exec runtimes lock poisoned");
            entries
                .iter()
                .filter(|(root, _)| {
                    let canon = dunce::canonicalize(root).unwrap_or_else(|_| (*root).clone());
                    canon == target || canon.starts_with(&target)
                })
                .map(|(_, (exec, _))| Arc::clone(exec))
                .collect()
        };
        for runtime in matching {
            for process in runtime.list().await {
                let _ = runtime.kill(&process.process_id).await;
            }
        }
    }
}

pub fn register_exec_tools(runtime: &mut ToolRuntime, exec: ExecRuntime) -> Result<()> {
    let runtimes = Arc::new(ExecRuntimes::new(exec)?);
    *runtime.exec_runtimes.lock().expect("exec handle poisoned") = Some(Arc::clone(&runtimes));
    runtime.register(ExecTool {
        kind: ExecKind::Run,
        runtimes: Arc::clone(&runtimes),
    })?;
    runtime.register(ExecTool {
        kind: ExecKind::Process,
        runtimes: Arc::clone(&runtimes),
    })?;
    runtime.register(ExecTool {
        kind: ExecKind::Pty,
        runtimes,
    })?;
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RunInput {
    command: String,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum ProcessInput {
    Start {
        command: String,
        #[serde(default)]
        name: Option<String>,
    },
    Poll { process_id: String },
    Wait {
        process_ids: Vec<String>,
        #[serde(default)]
        until: Option<String>,
        #[serde(default)]
        all: bool,
        #[serde(default)]
        timeout_ms: Option<u64>,
    },
    Write { process_id: String, input: String },
    Kill { process_id: String },
    List,
    Remove { process_id: String },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum PtyInput {
    Start {
        #[serde(default)]
        command: Option<String>,
        #[serde(default = "default_rows")]
        rows: u16,
        #[serde(default = "default_cols")]
        cols: u16,
    },
    Poll {
        pty_id: String,
    },
    Write {
        pty_id: String,
        input: String,
    },
    Resize {
        pty_id: String,
        rows: u16,
        cols: u16,
    },
    Kill {
        pty_id: String,
    },
    List,
    Remove {
        pty_id: String,
    },
}

fn default_rows() -> u16 {
    24
}
fn default_cols() -> u16 {
    80
}

/// The shell that receives the command, so the model writes the right syntax.
#[cfg(windows)]
const SHELL_NOTE: &str = " La commande passe par cmd.exe : syntaxe cmd (&&, %VAR%, dir, type) ; pour PowerShell, écris powershell -NoProfile -Command \"…\".";
#[cfg(not(windows))]
const SHELL_NOTE: &str = " La commande passe par sh (syntaxe POSIX).";

#[async_trait]
impl Tool for ExecTool {
    fn definition(&self) -> ToolDefinition {
        let (description, input_schema) = match self.kind {
            ExecKind::Run => (
                "Exécuter une commande qui se termine seule (test court, git, script) et attendre sa sortie. Pour un serveur, un watcher ou une longue compilation utilise process ; pour un programme qui pose des questions, pty.",
                object(
                    json!({"command":{"type":"string"},"timeout_ms":{"type":"integer","minimum":1,"maximum":3600000}}),
                    &["command"],
                ),
            ),
            ExecKind::Process => (
                "Démarrer, interroger, alimenter ou arrêter un processus persistant (compilation longue, serveur, watcher, tests). Donne toujours un `name` court au démarrage : l'utilisateur voit la tâche dans Activité des agents et peut l'arrêter. Pour attendre, un seul wait (fin du processus, ou ligne `until` comme « error|Listening on ») au lieu de poll répétés.",
                json!({"type":"object","oneOf":[
                    object(json!({"action":{"const":"start"},"command":{"type":"string"},"name":{"type":"string","description":"Nom court affiché à l'utilisateur dans Activité des agents, ex. « Compilation app », « Serveur de dev », « Tests »"}}), &["action","command"]),
                    object(json!({"action":{"const":"poll"},"process_id":{"type":"string"}}), &["action","process_id"]),
                    object(json!({"action":{"const":"wait"},"process_ids":{"type":"array","items":{"type":"string"},"minItems":1,"maxItems":16},"until":{"type":"string","description":"Expression régulière cherchée dans la sortie non lue"},"all":{"type":"boolean","description":"Attendre la fin de tous, pas du premier"},"timeout_ms":{"type":"integer","minimum":0,"maximum":600000,"description":"120000 par défaut"}}), &["action","process_ids"]),
                    object(json!({"action":{"const":"write"},"process_id":{"type":"string"},"input":{"type":"string"}}), &["action","process_id","input"]),
                    object(json!({"action":{"const":"kill"},"process_id":{"type":"string"}}), &["action","process_id"]),
                    object(json!({"action":{"const":"list"}}), &["action"]),
                    object(json!({"action":{"const":"remove"},"process_id":{"type":"string"}}), &["action","process_id"])
                ]}),
            ),
            ExecKind::Pty => (
                "Pseudo-console interactive, seulement pour un programme qui exige un terminal (invites, menus, REPL). Sinon utilise run, ou process pour une tâche longue.",
                json!({"type":"object","oneOf":[
                    object(json!({"action":{"const":"start"},"command":{"type":"string"},"rows":{"type":"integer","minimum":2,"maximum":500},"cols":{"type":"integer","minimum":10,"maximum":1000}}), &["action"]),
                    object(json!({"action":{"const":"poll"},"pty_id":{"type":"string"}}), &["action","pty_id"]),
                    object(json!({"action":{"const":"write"},"pty_id":{"type":"string"},"input":{"type":"string"}}), &["action","pty_id","input"]),
                    object(json!({"action":{"const":"resize"},"pty_id":{"type":"string"},"rows":{"type":"integer"},"cols":{"type":"integer"}}), &["action","pty_id","rows","cols"]),
                    object(json!({"action":{"const":"kill"},"pty_id":{"type":"string"}}), &["action","pty_id"]),
                    object(json!({"action":{"const":"list"}}), &["action"]),
                    object(json!({"action":{"const":"remove"},"pty_id":{"type":"string"}}), &["action","pty_id"])
                ]}),
            ),
        };
        ToolDefinition {
            name: self.name().into(),
            description: if matches!(self.kind, ExecKind::Run) { format!("{description}{SHELL_NOTE}") } else { description.into() },
            input_schema,
        }
    }

    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        self.runtimes(context)?;
        let (kind, target) = match self.kind {
            ExecKind::Run => {
                let args: RunInput = serde_json::from_value(input.clone())?;
                (AccessKind::Execute, args.command)
            }
            ExecKind::Process => match serde_json::from_value(input.clone())? {
                ProcessInput::Start { command, .. } => (AccessKind::Execute, command),
                ProcessInput::Write { process_id, input } => {
                    validate_interactive_input(&input)?;
                    (
                        AccessKind::Execute,
                        format!("process {process_id} input: {input}"),
                    )
                }
                ProcessInput::Kill { process_id } => {
                    (AccessKind::Execute, format!("process kill {process_id}"))
                }
                ProcessInput::Poll { process_id } => {
                    (AccessKind::Session, format!("process poll {process_id}"))
                }
                ProcessInput::Wait { process_ids, .. } => {
                    (AccessKind::Session, format!("process wait {}", process_ids.join(" ")))
                }
                ProcessInput::Remove { process_id } => {
                    (AccessKind::Session, format!("process remove {process_id}"))
                }
                ProcessInput::List => (AccessKind::Session, "process list".into()),
            },
            ExecKind::Pty => match serde_json::from_value(input.clone())? {
                PtyInput::Start { command, .. } => (
                    AccessKind::Execute,
                    command.unwrap_or_else(|| "interactive shell".into()),
                ),
                PtyInput::Write { pty_id, input } => {
                    validate_interactive_input(&input)?;
                    (AccessKind::Execute, format!("pty {pty_id} input: {input}"))
                }
                PtyInput::Kill { pty_id } => (AccessKind::Execute, format!("pty kill {pty_id}")),
                PtyInput::Poll { pty_id } => (AccessKind::Session, format!("pty poll {pty_id}")),
                PtyInput::Resize { pty_id, .. } => {
                    (AccessKind::Session, format!("pty resize {pty_id}"))
                }
                PtyInput::Remove { pty_id } => {
                    (AccessKind::Session, format!("pty remove {pty_id}"))
                }
                PtyInput::List => (AccessKind::Session, "pty list".into()),
            },
        };
        Ok(AccessRequest::new(context.agent_id.clone(), self.name(), kind).with_target(target))
    }

    async fn execute(
        &self,
        input: Value,
        context: ToolContext,
        cancel: CancellationToken,
    ) -> Result<ToolResult> {
        let (runtime, pty) = self.runtimes(&context)?;
        let (summary, value) = match self.kind {
            ExecKind::Run => {
                let args: RunInput = serde_json::from_value(input)?;
                let timeout = args.timeout_ms.map(Duration::from_millis);
                let output = runtime.run(&args.command, timeout, cancel).await?;
                let summary = if output.timed_out {
                    "Commande interrompue après expiration du délai".into()
                } else {
                    format!("Commande terminée avec le code {:?}", output.exit_code)
                };
                (summary, serde_json::to_value(output)?)
            }
            ExecKind::Process => match serde_json::from_value(input)? {
                ProcessInput::Start { command, name } => {
                    let started = runtime.start_named(&command, name.as_deref()).await?;
                    (
                        format!(
                            "Processus {} démarré{}",
                            started.process_id,
                            started.label.as_deref().map(|label| format!(" ({label})")).unwrap_or_default()
                        ),
                        serde_json::to_value(started)?,
                    )
                }
                ProcessInput::Poll { process_id } => {
                    let poll = runtime.poll(&process_id).await?;
                    (
                        if poll.running {
                            "Processus en cours"
                        } else {
                            "Processus terminé"
                        }
                        .into(),
                        serde_json::to_value(poll)?,
                    )
                }
                ProcessInput::Wait { process_ids, until, all, timeout_ms } => {
                    let options = WaitOptions {
                        process_ids,
                        all,
                        until,
                        timeout: timeout_ms.map(Duration::from_millis),
                    };
                    let wait = runtime.wait(options, cancel).await?;
                    let summary = match (&wait.reason, &wait.matched) {
                        (WaitReason::Matched, Some(line)) => format!("Ligne attendue : {line}"),
                        (WaitReason::TimedOut, _) => "Toujours en cours à la fin du délai".into(),
                        _ => {
                            let over = wait.processes.iter().filter(|process| !process.running).count();
                            format!("{over} processus terminé(s) sur {}", wait.processes.len())
                        }
                    };
                    (summary, serde_json::to_value(wait)?)
                }
                ProcessInput::Write { process_id, input } => {
                    runtime.write(&process_id, &input).await?;
                    (
                        "Entrée envoyée au processus".into(),
                        json!({"process_id":process_id,"bytes":input.len()}),
                    )
                }
                ProcessInput::Kill { process_id } => {
                    let poll = runtime.kill(&process_id).await?;
                    ("Processus arrêté".into(), serde_json::to_value(poll)?)
                }
                ProcessInput::List => {
                    let processes = runtime.list().await;
                    (
                        format!("{} processus", processes.len()),
                        serde_json::to_value(processes)?,
                    )
                }
                ProcessInput::Remove { process_id } => {
                    runtime.remove_finished(&process_id).await?;
                    (
                        "Processus retiré de l'historique".into(),
                        json!({"process_id":process_id}),
                    )
                }
            },
            ExecKind::Pty => match serde_json::from_value(input)? {
                PtyInput::Start {
                    command,
                    rows,
                    cols,
                } => {
                    let started = pty.start(command.as_deref(), rows, cols)?;
                    (
                        format!("PTY {} démarré", started.pty_id),
                        serde_json::to_value(started)?,
                    )
                }
                PtyInput::Poll { pty_id } => {
                    let poll = pty.poll(&pty_id)?;
                    (
                        if poll.running {
                            "PTY en cours"
                        } else {
                            "PTY terminé"
                        }
                        .into(),
                        serde_json::to_value(poll)?,
                    )
                }
                PtyInput::Write { pty_id, input } => {
                    pty.write(&pty_id, &input)?;
                    (
                        "Entrée envoyée au PTY".into(),
                        json!({"pty_id":pty_id,"bytes":input.len()}),
                    )
                }
                PtyInput::Resize { pty_id, rows, cols } => {
                    pty.resize(&pty_id, rows, cols)?;
                    (
                        "PTY redimensionné".into(),
                        json!({"pty_id":pty_id,"rows":rows.clamp(2,500),"cols":cols.clamp(10,1000)}),
                    )
                }
                PtyInput::Kill { pty_id } => {
                    let poll = pty.kill(&pty_id)?;
                    ("PTY arrêté".into(), serde_json::to_value(poll)?)
                }
                PtyInput::List => {
                    let sessions = pty.list();
                    (
                        format!("{} PTY", sessions.len()),
                        serde_json::to_value(sessions)?,
                    )
                }
                PtyInput::Remove { pty_id } => {
                    pty.remove_finished(&pty_id)?;
                    (
                        "PTY retiré de l'historique".into(),
                        json!({"pty_id":pty_id}),
                    )
                }
            },
        };
        Ok(ToolResult { summary, value })
    }
}

fn validate_interactive_input(input: &str) -> Result<()> {
    if input.contains('\0') || input.len() > 32_768 {
        return Err(ZaalisError::invalid(
            "entree interactive invalide ou trop longue",
        ));
    }
    Ok(())
}

fn object(properties: Value, required: &[&str]) -> Value {
    json!({"type":"object","properties":properties,"required":required,"additionalProperties":false})
}
