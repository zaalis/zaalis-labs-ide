//! Bounded command execution and persistent background processes.
//!
//! The permission guard classifies the original command before this crate is
//! called. Here the invariants are operational: fixed workspace cwd, no
//! interactive credential prompts, bounded output, timeout, cancellation and
//! kill-on-drop children.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{Mutex as AsyncMutex, RwLock};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use zaalis_core::{Result, ZaalisError};

mod capture;
mod pty;
mod sandbox;
use capture::Captured;
pub use pty::{PtyInfo, PtyPoll, PtyRuntime, PtyStarted};
pub use sandbox::{SandboxCapabilities, SandboxLevel, SandboxPolicy};

#[cfg(windows)]
use process_wrap::tokio::JobObject;
#[cfg(unix)]
use process_wrap::tokio::ProcessGroup;
use process_wrap::tokio::{ChildWrapper, CommandWrap, KillOnDrop};

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_TIMEOUT: Duration = Duration::from_secs(60 * 60);
/// Once the command itself is over, how long to wait for the end of its output:
/// a program it left running may hold it open for hours.
const OUTPUT_GRACE: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommandOutput {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<i32>,
    pub success: bool,
    pub timed_out: bool,
    pub truncated: bool,
    pub duration_ms: u64,
    /// What the caller should know beyond the exit code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessStarted {
    pub process_id: String,
    pub command: String,
    /// Short name the agent gave the job ("Compilation app"), shown in the UI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessPoll {
    pub process_id: String,
    pub command: String,
    pub stdout: String,
    pub stderr: String,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub truncated: bool,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessInfo {
    pub process_id: String,
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
}

#[derive(Debug)]
struct ProcessSession {
    command: String,
    label: Option<String>,
    child: AsyncMutex<Box<dyn ChildWrapper>>,
    captured: Arc<Mutex<Captured>>,
    readers: Mutex<Vec<JoinHandle<()>>>,
    started: Instant,
    exit_code: Mutex<Option<i32>>,
}

#[derive(Debug, Clone)]
pub struct ExecRuntime {
    root: PathBuf,
    processes: Arc<RwLock<HashMap<String, Arc<ProcessSession>>>>,
    sandbox_policy: SandboxPolicy,
    network: Arc<NetworkPolicy>,
}

/// The egress policy applied to commands, and the proxy that enforces it.
///
/// The proxy is started on first use rather than in `new`: binding a listener
/// needs an async context, and a runtime created for a workspace nobody ends up
/// running a command in should not have opened a socket.
#[derive(Debug)]
struct NetworkPolicy {
    policy: Option<zaalis_netpolicy::DomainPolicy>,
    proxy: tokio::sync::OnceCell<Option<Arc<zaalis_netpolicy::EgressProxy>>>,
}

impl NetworkPolicy {
    /// Read the policy from the environment.
    ///
    /// Off by default. Turning it on has to be a decision, because a policy
    /// that surprises a user mid-build teaches them to disable it.
    fn from_environment() -> Self {
        let mode = std::env::var("ZAALIS_NET_POLICY").unwrap_or_default();
        let extra: Vec<String> = std::env::var("ZAALIS_NET_ALLOW")
            .unwrap_or_default()
            .split(',')
            .map(|host| host.trim().to_owned())
            .filter(|host| !host.is_empty())
            .collect();
        let policy = match mode.to_ascii_lowercase().as_str() {
            // The registries a build actually needs, and nothing else.
            "dev" | "on" | "1" => {
                Some(zaalis_netpolicy::DomainPolicy::development_default().with_allow(extra))
            }
            // Nothing but what the user named.
            "strict" => Some(zaalis_netpolicy::DomainPolicy::default().with_allow(extra)),
            _ => None,
        };
        Self {
            policy,
            proxy: tokio::sync::OnceCell::new(),
        }
    }

    async fn proxy(&self) -> Option<Arc<zaalis_netpolicy::EgressProxy>> {
        self.proxy
            .get_or_init(|| async {
                let policy = self.policy.clone()?;
                match zaalis_netpolicy::EgressProxy::start(policy).await {
                    Ok(proxy) => Some(Arc::new(proxy)),
                    // Fail closed on the *policy*, not on the command: if the
                    // proxy cannot start, commands run without it, and the
                    // capability report says so rather than pretending.
                    Err(error) => {
                        eprintln!("zaalis: proxy réseau indisponible — {}", error.message);
                        None
                    }
                }
            })
            .await
            .clone()
    }

    async fn environment(&self) -> Vec<(String, String)> {
        match self.proxy().await {
            Some(proxy) => proxy.environment(),
            None => Vec::new(),
        }
    }
}

impl ExecRuntime {
    pub fn new(root: impl AsRef<Path>) -> Result<Self> {
        let root = dunce::canonicalize(root)?;
        if !root.is_dir() {
            return Err(ZaalisError::invalid("cwd d'exécution invalide"));
        }
        let sandbox_policy = SandboxPolicy {
            required: match std::env::var("ZAALIS_SANDBOX_MODE")
                .unwrap_or_default()
                .to_ascii_lowercase()
                .as_str()
            {
                "strict" => SandboxLevel::Strict,
                _ => SandboxLevel::ProcessTree,
            },
        };
        // Probing the strict backends takes time: only when one is asked for.
        if sandbox_policy.required == SandboxLevel::Strict {
            sandbox_policy.validate()?;
        }
        Ok(Self {
            root,
            processes: Arc::new(RwLock::new(HashMap::new())),
            sandbox_policy,
            network: Arc::new(NetworkPolicy::from_environment()),
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn sandbox_level(&self) -> SandboxLevel {
        self.sandbox_policy.required
    }

    pub async fn run(
        &self,
        command: &str,
        timeout: Option<Duration>,
        cancel: CancellationToken,
    ) -> Result<CommandOutput> {
        validate_command(command)?;
        #[cfg(windows)]
        let resolved_command = resolve_windows_version_command(command);
        #[cfg(windows)]
        let command = resolved_command.as_deref().unwrap_or(command);
        if self.sandbox_policy.required == SandboxLevel::Strict {
            return run_strict(&self.root, command, timeout, cancel).await;
        }
        let started = Instant::now();
        let child = spawn_shell(&self.root, command, &self.network.environment().await)?;
        finish(child, started, timeout, cancel).await
    }

    pub async fn start(&self, command: &str) -> Result<ProcessStarted> {
        self.start_named(command, None).await
    }

    /// Start a background process with a display name for the activity pane.
    pub async fn start_named(&self, command: &str, label: Option<&str>) -> Result<ProcessStarted> {
        let label = label
            .map(|label| label.trim().chars().take(80).collect::<String>())
            .filter(|label| !label.is_empty());
        if self.sandbox_policy.required == SandboxLevel::Strict {
            return Err(ZaalisError::unsupported(
                "processus persistant refusé en sandbox strict",
            ));
        }
        validate_command(command)?;
        let mut child = spawn_shell(&self.root, command, &self.network.environment().await)?;
        let captured = Arc::new(Mutex::new(Captured::default()));
        let readers = take_readers(&mut child, Arc::clone(&captured))?;
        let process_id = format!("proc_{}", uuid::Uuid::now_v7().simple());
        let session = Arc::new(ProcessSession {
            command: command.into(),
            label: label.clone(),
            child: AsyncMutex::new(child),
            captured,
            readers: Mutex::new(readers),
            started: Instant::now(),
            exit_code: Mutex::new(None),
        });
        self.processes
            .write()
            .await
            .insert(process_id.clone(), session);
        Ok(ProcessStarted {
            process_id,
            command: command.into(),
            label,
        })
    }

    pub async fn poll(&self, process_id: &str) -> Result<ProcessPoll> {
        let session = self.session(process_id).await?;
        let status = session.child.lock().await.try_wait()?;
        if let Some(status) = status {
            *session.exit_code.lock().expect("exit lock poisoned") = status.code();
            // Nobody polls again once told it is over: the last lines, which
            // say why it stopped, must be in this answer.
            let readers = std::mem::take(&mut *session.readers.lock().expect("readers lock poisoned"));
            join_readers(readers).await;
        }
        let exit_code = *session.exit_code.lock().expect("exit lock poisoned");
        let (stdout, stderr, truncated) = session
            .captured
            .lock()
            .expect("capture lock poisoned")
            .drain(status.is_some());
        Ok(ProcessPoll {
            process_id: process_id.into(),
            command: session.command.clone(),
            stdout,
            stderr,
            running: status.is_none(),
            exit_code,
            truncated,
            duration_ms: session.started.elapsed().as_millis() as u64,
        })
    }

    pub async fn write(&self, process_id: &str, input: &str) -> Result<()> {
        let session = self.session(process_id).await?;
        let mut child = session.child.lock().await;
        let stdin = child
            .stdin()
            .as_mut()
            .ok_or_else(|| ZaalisError::tool("stdin du processus fermé"))?;
        stdin.write_all(input.as_bytes()).await?;
        stdin.flush().await?;
        Ok(())
    }

    pub async fn kill(&self, process_id: &str) -> Result<ProcessPoll> {
        let session = self.session(process_id).await?;
        let status = {
            let mut child = session.child.lock().await;
            match child.try_wait()? {
                Some(status) => status,
                None => {
                    child.start_kill()?;
                    child.wait().await?
                }
            }
        };
        *session.exit_code.lock().expect("exit lock poisoned") = status.code();
        self.poll(process_id).await
    }

    pub async fn list(&self) -> Vec<ProcessInfo> {
        let sessions: Vec<_> = self
            .processes
            .read()
            .await
            .iter()
            .map(|(id, session)| (id.clone(), Arc::clone(session)))
            .collect();
        let mut result = Vec::with_capacity(sessions.len());
        for (process_id, session) in sessions {
            let status = session.child.lock().await.try_wait().ok().flatten();
            if let Some(status) = status {
                *session.exit_code.lock().expect("exit lock poisoned") = status.code();
            }
            let exit_code = *session.exit_code.lock().expect("exit lock poisoned");
            result.push(ProcessInfo {
                process_id,
                command: session.command.clone(),
                label: session.label.clone(),
                running: status.is_none(),
                exit_code,
                duration_ms: session.started.elapsed().as_millis() as u64,
            });
        }
        result.sort_by(|left, right| left.process_id.cmp(&right.process_id));
        result
    }

    pub async fn remove_finished(&self, process_id: &str) -> Result<()> {
        let session = self.session(process_id).await?;
        if session.child.lock().await.try_wait()?.is_none() {
            return Err(ZaalisError::invalid("le processus tourne encore"));
        }
        self.processes.write().await.remove(process_id);
        Ok(())
    }

    async fn session(&self, process_id: &str) -> Result<Arc<ProcessSession>> {
        self.processes
            .read()
            .await
            .get(process_id)
            .cloned()
            .ok_or_else(|| ZaalisError::not_found(format!("processus inconnu : {process_id}")))
    }
}

fn validate_command(command: &str) -> Result<()> {
    if command.trim().is_empty() {
        return Err(ZaalisError::invalid("commande vide"));
    }
    if command.contains('\0') || command.len() > 32_768 {
        return Err(ZaalisError::invalid("commande invalide ou trop longue"));
    }
    // Running half a command and reporting a success is worse than refusing.
    if cfg!(windows) && command.trim().contains('\n') {
        return Err(ZaalisError::invalid(
            "cmd.exe n'exécute que la première ligne d'une commande. Relier les commandes avec &&, répéter -m pour un message de commit de plusieurs lignes, ou écrire un script dans un fichier puis le lancer.",
        ));
    }
    Ok(())
}

/// A version probe can use Blender's standard Windows install directory even
/// when the GUI installer did not add blender.exe to PATH. The permission guard
/// has already reviewed the original `blender --version` command.
#[cfg(windows)]
fn resolve_windows_version_command(command: &str) -> Option<String> {
    let mut words = command.split_whitespace();
    let executable = words.next()?;
    let flag = words.next()?;
    if words.next().is_some()
        || !executable.eq_ignore_ascii_case("blender")
        || !["--version", "-v"].iter().any(|option| flag.eq_ignore_ascii_case(option))
    {
        return None;
    }
    if std::env::var_os("PATH").is_some_and(|value| {
        std::env::split_paths(&value).any(|directory| directory.join("blender.exe").is_file())
    }) {
        return None;
    }
    let roots = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from);
    let path = find_blender_executable(roots)?;
    Some(format!("\"{}\" {flag}", path.display()))
}

#[cfg(windows)]
fn find_blender_executable(roots: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    for root in roots {
        for parent in [root.join("Blender Foundation"), root.join("Programs").join("Blender Foundation")] {
            let Ok(entries) = std::fs::read_dir(parent) else { continue };
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                let Some(version) = name.strip_prefix("Blender ") else { continue };
                let numbers = version.split('.').map(str::parse::<u32>).collect::<std::result::Result<Vec<_>, _>>();
                let Ok(numbers) = numbers else { continue };
                let executable = entry.path().join("blender.exe");
                if executable.is_file() {
                    candidates.push((numbers, executable));
                }
            }
        }
    }
    candidates.into_iter().max_by(|left, right| left.0.cmp(&right.0)).map(|(_, path)| path)
}

fn worktree_slot_env(root: &Path) -> Option<(u16, u16)> {
    let text = root.to_string_lossy();
    let is_isolated = root.components().any(|c| {
        let s = c.as_os_str().to_string_lossy();
        s == ".zaalis-worktrees"
            || s == ".zaalis-snapshots"
            || s.starts_with("swarm-")
            || s.starts_with("wt-")
    }) || text.contains(".zaalis-worktrees");
    if !is_isolated {
        return None;
    }
    let key = root
        .file_name()
        .map(|n| n.to_string_lossy())
        .unwrap_or_else(|| text.as_ref().into());
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in key.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    let slot = ((hash % 64) as u16) + 1;
    Some((slot, slot * 100))
}

fn spawn_shell(
    root: &Path,
    command: &str,
    proxy_environment: &[(String, String)],
) -> Result<Box<dyn ChildWrapper>> {
    let mut process = Command::from(shell_command(command));
    process
        .current_dir(root)
        .env_clear()
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (name, value) in development_environment(Some(command)) {
        process.env(name, value);
    }
    if let Some((slot, offset)) = worktree_slot_env(root) {
        process.env("ZAALIS_WORKTREE_SLOT", slot.to_string());
        process.env("ZAALIS_PORT_OFFSET", offset.to_string());
    }
    // After the development copy, so an inherited HTTP_PROXY can never override the
    // one the policy is enforcing.
    for (name, value) in proxy_environment {
        process.env(name, value);
    }
    let mut wrapped = CommandWrap::from(process);
    wrapped.wrap(KillOnDrop);
    #[cfg(windows)]
    wrapped.wrap(JobObject);
    #[cfg(unix)]
    wrapped.wrap(ProcessGroup::leader());
    wrapped.spawn().map_err(Into::into)
}

/// Does this command line run `git` or `gh`?
fn uses_github_tools(command: &str) -> bool {
    command
        .split(|c: char| c.is_whitespace() || ";|&()<>\"'`{}=".contains(c))
        .any(|word| {
            let name = word.rsplit(['/', '\\']).next().unwrap_or(word).to_ascii_lowercase();
            let name = name.strip_suffix(".exe").unwrap_or(&name);
            name == "git" || name == "gh"
        })
}

/// What a developer's own shell would have: the user profile (git identity,
/// `gh` login, cargo/npm/rustup homes), program folders and toolchain roots.
/// Without it `git commit` has no author, `cargo` no home and `gh` no login.
/// API keys of the IDE itself are never copied; the connected GitHub account
/// is, for git and gh commands only, so they work like in the user's terminal.
pub(crate) fn development_environment(
    command: Option<&str>,
) -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
    #[cfg(windows)]
    const ALLOWED: &[&str] = &[
        "SystemRoot", "SystemDrive", "windir", "ComSpec", "PATH", "PATHEXT", "TEMP", "TMP",
        "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "HOME", "APPDATA", "LOCALAPPDATA", "ProgramData",
        "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles",
        "CommonProgramFiles(x86)", "CommonProgramW6432", "PUBLIC", "ALLUSERSPROFILE", "USERNAME",
        "USERDOMAIN", "COMPUTERNAME", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
        "PSModulePath", "DriverData", "CARGO_HOME", "RUSTUP_HOME", "JAVA_HOME", "GOPATH",
        "GOROOT", "NVM_HOME", "NVM_SYMLINK", "VCPKG_ROOT", "VSINSTALLDIR", "ANDROID_HOME",
        "ANDROID_SDK_ROOT", "PYTHONHOME", "CONDA_PREFIX", "LANG",
    ];
    #[cfg(not(windows))]
    const ALLOWED: &[&str] = &[
        "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TMPDIR", "LANG", "LC_ALL",
        "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "SSH_AUTH_SOCK",
        "CARGO_HOME", "RUSTUP_HOME", "JAVA_HOME", "GOPATH", "GOROOT", "NVM_DIR", "ANDROID_HOME",
        "PYTHONHOME", "CONDA_PREFIX", "DISPLAY", "WAYLAND_DISPLAY",
    ];
    let mut environment: Vec<(std::ffi::OsString, std::ffi::OsString)> = ALLOWED
        .iter()
        .filter_map(|name| std::env::var_os(name).map(|value| ((*name).into(), value)))
        .collect();
    // Piped, Python on Windows falls back to an encoding without → or ✓, and
    // stops with an error at the first one.
    if cfg!(windows) {
        environment.push(("PYTHONIOENCODING".into(), "utf-8".into()));
    }
    // Only for commands that call git or gh themselves: an install script or a
    // test run has no business reading the account token.
    if let Some(token) = std::env::var_os("ZAALIS_GITHUB_TOKEN")
        .filter(|token| !token.is_empty() && command.is_some_and(uses_github_tools))
    {
        environment.push(("GH_TOKEN".into(), token.clone()));
        environment.push(("GITHUB_TOKEN".into(), token));
        // An empty helper resets the list (the user's credential manager
        // would open a window nobody sees), then one answers with the token.
        environment.push(("GIT_CONFIG_COUNT".into(), "2".into()));
        environment.push(("GIT_CONFIG_KEY_0".into(), "credential.https://github.com.helper".into()));
        environment.push(("GIT_CONFIG_VALUE_0".into(), "".into()));
        environment.push(("GIT_CONFIG_KEY_1".into(), "credential.https://github.com.helper".into()));
        environment.push((
            "GIT_CONFIG_VALUE_1".into(),
            "!f() { test \"$1\" = get && echo username=x-access-token && echo \"password=$GH_TOKEN\"; }; f".into(),
        ));
    }
    environment
}

#[cfg(unix)]
fn copy_minimal_environment(process: &mut Command) {
    #[cfg(windows)]
    const ALLOWED: &[&str] = &["SystemRoot", "ComSpec", "PATH", "PATHEXT", "TEMP", "TMP"];
    #[cfg(not(windows))]
    const ALLOWED: &[&str] = &["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"];
    for name in ALLOWED {
        if let Some(value) = std::env::var_os(name) {
            process.env(name, value);
        }
    }
}

/// The system shell, ready to run `command` exactly as typed.
#[cfg(windows)]
pub fn shell_command(command: &str) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    let mut process = std::process::Command::new("cmd.exe");
    // The usual argument quoting turns `"` into `\"`, which cmd passes on:
    // `git commit -m "a b"` then received two broken arguments. With /s, cmd
    // removes the outer pair of quotes and nothing else.
    process.raw_arg(format!("/d /s /c \"{}\"", command.trim()));
    process
}

/// The system shell, ready to run `command` exactly as typed.
#[cfg(not(windows))]
pub fn shell_command(command: &str) -> std::process::Command {
    let mut process = std::process::Command::new("sh");
    process.args(["-lc", command]);
    process
}

fn take_readers(
    child: &mut Box<dyn ChildWrapper>,
    captured: Arc<Mutex<Captured>>,
) -> Result<Vec<JoinHandle<()>>> {
    let stdout = child
        .stdout()
        .take()
        .ok_or_else(|| ZaalisError::internal("stdout non capturé"))?;
    let stderr = child
        .stderr()
        .take()
        .ok_or_else(|| ZaalisError::internal("stderr non capturé"))?;
    Ok(vec![
        tokio::spawn(capture_reader(stdout, Arc::clone(&captured), false)),
        tokio::spawn(capture_reader(stderr, captured, true)),
    ])
}

async fn capture_reader<R: AsyncRead + Unpin>(
    mut reader: R,
    captured: Arc<Mutex<Captured>>,
    stderr: bool,
) {
    let mut buffer = [0_u8; 8 * 1024];
    loop {
        match reader.read(&mut buffer).await {
            Ok(0) | Err(_) => return,
            Ok(read) => captured
                .lock()
                .expect("capture lock poisoned")
                .append(stderr, &buffer[..read]),
        }
    }
}

/// Wait for the end of the output, but not for ever. Returns whether it came.
async fn join_readers(readers: Vec<JoinHandle<()>>) -> bool {
    let end = tokio::time::Instant::now() + OUTPUT_GRACE;
    let mut complete = true;
    for mut reader in readers {
        if tokio::time::timeout_at(end, &mut reader).await.is_err() {
            reader.abort();
            complete = false;
        }
    }
    complete
}

/// Follow a one-shot command to its end, its timeout or its cancellation.
async fn finish(
    mut child: Box<dyn ChildWrapper>,
    started: Instant,
    timeout: Option<Duration>,
    cancel: CancellationToken,
) -> Result<CommandOutput> {
    let captured = Arc::new(Mutex::new(Captured::default()));
    let readers = take_readers(&mut child, Arc::clone(&captured))?;
    let timeout = timeout.unwrap_or(DEFAULT_TIMEOUT).min(MAX_TIMEOUT);
    let mut timed_out = false;
    let status = tokio::select! {
        // The command itself, not everything it started: waiting for the whole
        // group would last as long as a build daemon or a window it opened.
        status = async { child.inner_mut().wait().await } => status?,
        () = cancel.cancelled() => {
            child.start_kill()?;
            let _ = child.wait().await;
            join_readers(readers).await;
            return Err(ZaalisError::cancelled());
        }
        () = tokio::time::sleep(timeout) => {
            timed_out = true;
            child.start_kill()?;
            child.wait().await?
        }
    };
    let complete = join_readers(readers).await;
    // On Windows nothing would ever end it, and its open pipe keeps a thread.
    if cfg!(windows) && !complete {
        let _ = child.start_kill();
    }
    let note = (!complete && !timed_out).then(|| {
        format!(
            "La commande est terminée, mais un programme qu'elle a lancé {}. Pour garder un programme ouvert et lire ce qu'il affiche, utiliser process.",
            if cfg!(windows) { "était encore ouvert : il a été arrêté" } else { "tourne encore ; sa sortie n'est plus lue" }
        )
    });
    let (stdout, stderr, truncated) = captured.lock().expect("capture lock poisoned").drain(true);
    Ok(CommandOutput {
        stdout,
        stderr,
        exit_code: status.code(),
        success: status.success() && !timed_out,
        timed_out,
        truncated,
        duration_ms: started.elapsed().as_millis() as u64,
        note,
    })
}

#[cfg(windows)]
async fn run_strict(
    root: &Path,
    command: &str,
    timeout: Option<Duration>,
    cancel: CancellationToken,
) -> Result<CommandOutput> {
    let (control_tx, control_rx) = std::sync::mpsc::channel();
    let (result_tx, mut result_rx) = tokio::sync::oneshot::channel();
    let root = root.to_path_buf();
    let command = command.to_owned();
    std::thread::Builder::new()
        .name("zaalis-strict-sandbox".into())
        .spawn(move || {
            let _ = result_tx.send(run_strict_blocking(&root, &command, timeout, control_rx));
        })?;
    tokio::select! {
        result = &mut result_rx => result.map_err(|_| ZaalisError::internal("worker sandbox interrompu"))?,
        () = cancel.cancelled() => {
            let _ = control_tx.send(());
            let _ = result_rx.await;
            Err(ZaalisError::cancelled())
        }
    }
}

#[cfg(windows)]
fn run_strict_blocking(
    root: &Path,
    command: &str,
    timeout: Option<Duration>,
    control: std::sync::mpsc::Receiver<()>,
) -> Result<CommandOutput> {
    use sandboxrs_windows::{Sandbox, Stdio};
    use std::io::Read;

    fn capture_blocking(reader: &mut impl Read, captured: Arc<Mutex<Captured>>, stderr: bool) {
        let mut buffer = [0_u8; 8 * 1024];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) | Err(_) => return,
                Ok(read) => captured
                    .lock()
                    .expect("capture lock poisoned")
                    .append(stderr, &buffer[..read]),
            }
        }
    }

    let started = Instant::now();
    let timeout = timeout.unwrap_or(DEFAULT_TIMEOUT).min(MAX_TIMEOUT);
    let mut builder = Sandbox::builder(root)
        .max_memory(2 * 1024 * 1024 * 1024)
        .max_processes(64);
    // The workspace is read-write by construction; everything a build needs to
    // *read* has to be granted explicitly. Without this the sandbox is airtight
    // and useless: `cargo build` cannot reach its own toolchain, so strict mode
    // would fail on its first command and be switched off.
    for path in sandbox::read_only_roots() {
        builder = builder.read_only(path);
    }
    let sandbox = builder
        .build()
        .map_err(|error| ZaalisError::denied(format!("sandbox strict : {error}")))?;
    let shell = std::env::var_os("ComSpec").unwrap_or_else(|| "cmd.exe".into());
    let mut process = sandbox.command(shell);
    // This library always quotes its arguments its own way (see `shell_command`):
    // a command with quotes goes through a variable, which cmd reads verbatim.
    let through_variable = command.contains('"');
    process
        .args(["/d", "/s", "/c", if through_variable { "%ZAALIS_COMMAND%" } else { command }])
        .current_dir(root)
        .env_clear()
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for name in ["SystemRoot", "ComSpec", "PATH", "PATHEXT", "TEMP", "TMP"] {
        if let Some(value) = std::env::var_os(name) {
            process.env(name, value);
        }
    }
    if through_variable {
        process.env("ZAALIS_COMMAND", command);
    }
    let mut child = process
        .spawn()
        .map_err(|error| ZaalisError::tool(format!("lancement sandbox strict : {error}")))?;
    let captured = Arc::new(Mutex::new(Captured::default()));
    let mut readers = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        let capture = Arc::clone(&captured);
        readers.push(std::thread::spawn(move || {
            capture_blocking(&mut stdout, capture, false)
        }));
    }
    if let Some(mut stderr) = child.stderr.take() {
        let capture = Arc::clone(&captured);
        readers.push(std::thread::spawn(move || {
            capture_blocking(&mut stderr, capture, true)
        }));
    }
    let mut timed_out = false;
    let mut cancelled = false;
    let status = loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|error| ZaalisError::io(error.to_string()))?
        {
            break status;
        }
        if control.try_recv().is_ok() {
            cancelled = true;
            child
                .kill()
                .map_err(|error| ZaalisError::io(error.to_string()))?;
        }
        if !timed_out && started.elapsed() >= timeout {
            timed_out = true;
            child
                .kill()
                .map_err(|error| ZaalisError::io(error.to_string()))?;
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    for reader in readers {
        let _ = reader.join();
    }
    if cancelled {
        return Err(ZaalisError::cancelled());
    }
    let (stdout, stderr, truncated) = captured.lock().expect("capture lock poisoned").drain(true);
    Ok(CommandOutput {
        stdout,
        stderr,
        exit_code: status.code(),
        success: status.success() && !timed_out,
        timed_out,
        truncated,
        duration_ms: started.elapsed().as_millis() as u64,
        note: None,
    })
}

#[cfg(unix)]
async fn run_strict(
    root: &Path,
    command: &str,
    timeout: Option<Duration>,
    cancel: CancellationToken,
) -> Result<CommandOutput> {
    let helper = sandbox::sandbox_helper()
        .ok_or_else(|| ZaalisError::denied("helper sandbox strict introuvable"))?;
    let started = Instant::now();
    let mut process = Command::new(helper);
    process
        .arg(root)
        .arg(command)
        .current_dir(root)
        .env_clear()
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    copy_minimal_environment(&mut process);
    let mut wrapped = CommandWrap::from(process);
    wrapped.wrap(KillOnDrop);
    wrapped.wrap(ProcessGroup::leader());
    let child = wrapped.spawn()?;
    finish(child, started, timeout, cancel).await
}

#[cfg(not(any(windows, unix)))]
async fn run_strict(
    _root: &Path,
    _command: &str,
    _timeout: Option<Duration>,
    _cancel: CancellationToken,
) -> Result<CommandOutput> {
    Err(ZaalisError::unsupported(
        "sandbox strict non implémentée sur cette plateforme",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn echo_command(text: &str) -> String {
        if cfg!(windows) {
            format!("echo {text}")
        } else {
            format!("printf '{text}\\n'")
        }
    }

    fn wait_command() -> &'static str {
        if cfg!(windows) {
            "ping -n 6 127.0.0.1 > nul"
        } else {
            "sleep 5"
        }
    }

    #[cfg(windows)]
    #[test]
    fn installed_blender_is_found_without_a_path_entry() {
        let root = TempDir::new().expect("tempdir");
        for version in ["5.2", "5.10"] {
            let directory = root.path().join("Blender Foundation").join(format!("Blender {version}"));
            std::fs::create_dir_all(&directory).expect("version directory");
            std::fs::write(directory.join("blender.exe"), []).expect("executable fixture");
        }
        let found = find_blender_executable([root.path().to_path_buf()]).expect("installed Blender");
        assert!(found.ends_with(Path::new("Blender 5.10").join("blender.exe")));
    }

    #[tokio::test]
    async fn one_shot_command_captures_output_and_status() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = ExecRuntime::new(dir.path()).expect("runtime");
        let output = runtime
            .run(&echo_command("ZAALIS_OK"), None, CancellationToken::new())
            .await
            .expect("run");
        assert!(output.success);
        assert!(output.stdout.contains("ZAALIS_OK"));
        assert!(!output.truncated);
    }

    #[tokio::test]
    async fn timeout_kills_the_child_and_reports_it() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = ExecRuntime::new(dir.path()).expect("runtime");
        let output = runtime
            .run(
                wait_command(),
                Some(Duration::from_millis(50)),
                CancellationToken::new(),
            )
            .await
            .expect("run");
        assert!(output.timed_out);
        assert!(!output.success);
    }

    #[tokio::test]
    async fn cancellation_is_a_typed_error() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = ExecRuntime::new(dir.path()).expect("runtime");
        let cancel = CancellationToken::new();
        let trigger = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            trigger.cancel();
        });
        let error = runtime
            .run(wait_command(), None, cancel)
            .await
            .expect_err("cancelled");
        assert_eq!(error.code, zaalis_core::ErrorCode::Cancelled);
    }

    #[tokio::test]
    async fn background_process_can_be_polled_and_killed() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = ExecRuntime::new(dir.path()).expect("runtime");
        let started = runtime.start(wait_command()).await.expect("start");
        assert!(
            runtime
                .poll(&started.process_id)
                .await
                .expect("poll")
                .running
        );
        let stopped = runtime.kill(&started.process_id).await.expect("kill");
        assert!(!stopped.running);
        runtime
            .remove_finished(&started.process_id)
            .await
            .expect("remove");
        assert!(runtime.list().await.is_empty());
    }

    #[tokio::test]
    async fn a_command_inherits_the_egress_proxy_when_a_policy_is_active() {
        // The variables are what a cooperating tool reads, so asserting on them
        // is asserting on the mechanism: no proxy variables reach the child,
        // no policy is being applied to it.
        let network = NetworkPolicy {
            policy: Some(zaalis_netpolicy::DomainPolicy::development_default()),
            proxy: tokio::sync::OnceCell::new(),
        };
        let environment = network.environment().await;
        assert!(
            environment
                .iter()
                .any(|(name, value)| name == "HTTPS_PROXY" && value.starts_with("http://127.0.0.1:")),
            "la commande doit être pointée vers le proxy local : {environment:?}"
        );
        assert!(environment.iter().any(|(name, _)| name == "NO_PROXY"));
    }

    #[tokio::test]
    async fn no_policy_means_no_proxy_variables_at_all() {
        // The default has to stay invisible: a user who never asked for egress
        // control must not find their build talking to a proxy.
        let network = NetworkPolicy {
            policy: None,
            proxy: tokio::sync::OnceCell::new(),
        };
        assert!(network.environment().await.is_empty());
    }

    /// `cmd` knows nothing of `\"`: an argument in quotes must reach the program
    /// whole, without a stray quote.
    #[tokio::test]
    async fn quoted_arguments_reach_the_program_untouched() {
        let dir = TempDir::new().expect("tempdir");
        std::fs::create_dir(dir.path().join("mon dossier")).expect("folder");
        std::fs::write(dir.path().join("mon dossier").join("a b.txt"), "CONTENU\n").expect("file");
        let runtime = ExecRuntime::new(dir.path()).expect("runtime");
        let command = if cfg!(windows) {
            r#"type "mon dossier\a b.txt" && echo "fin""#
        } else {
            r#"cat "mon dossier/a b.txt" && echo '"fin"'"#
        };
        let output = runtime.run(command, None, CancellationToken::new()).await.expect("run");
        assert!(output.success, "{output:?}");
        assert_eq!(output.stdout.split_whitespace().collect::<Vec<_>>(), ["CONTENU", "\"fin\""]);
    }

    #[tokio::test]
    async fn output_is_bounded_in_memory() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = ExecRuntime::new(dir.path()).expect("runtime");
        let command = if cfg!(windows) {
            "for /L %i in (1,1,100000) do @echo 1234567890"
        } else {
            "head -c 1200000 /dev/zero | tr '\\0' x"
        };
        let output = runtime
            .run(command, None, CancellationToken::new())
            .await
            .expect("run");
        assert!(output.truncated);
        assert!(output.stdout.len() <= 256 * 1024);
    }

    #[tokio::test]
    async fn a_program_left_running_does_not_hold_the_command() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = ExecRuntime::new(dir.path()).expect("runtime");
        let command = if cfg!(windows) {
            "start /b ping -n 20 127.0.0.1 & echo parti"
        } else {
            "sleep 20 & echo parti"
        };
        let started = Instant::now();
        let output = runtime.run(command, None, CancellationToken::new()).await.expect("run");
        assert!(started.elapsed() < Duration::from_secs(10), "{output:?}");
        assert!(output.success && output.stdout.contains("parti"), "{output:?}");
        assert!(output.note.is_some_and(|note| note.contains("process")));
    }

    #[tokio::test]
    async fn the_last_poll_holds_the_last_words() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = ExecRuntime::new(dir.path()).expect("runtime");
        for _ in 0..10 {
            let started = runtime.start(&echo_command("cause")).await.expect("start");
            let mut seen = String::new();
            loop {
                let poll = runtime.poll(&started.process_id).await.expect("poll");
                seen += &poll.stdout;
                if !poll.running {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            assert!(seen.contains("cause"));
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_command_on_several_lines_is_refused_rather_than_cut() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = ExecRuntime::new(dir.path()).expect("runtime");
        let error = runtime.run("echo a\necho b", None, CancellationToken::new()).await.expect_err("refused");
        assert!(error.message.contains("première ligne"));
    }
}

#[cfg(test)]
mod github_token_tests {
    use super::uses_github_tools;

    #[test]
    fn only_git_and_gh_commands_receive_the_account_token() {
        for yes in ["git push", "cd a && git fetch", "gh pr list", "\"C:\\Git\\bin\\git.exe\" pull", "x=$(git rev-parse HEAD)"] {
            assert!(uses_github_tools(yes), "{yes}");
        }
        for no in ["npm install", "cargo test", "node gitlab.js", "cat .gitignore", "python high.py"] {
            assert!(!uses_github_tools(no), "{no}");
        }
    }
}
