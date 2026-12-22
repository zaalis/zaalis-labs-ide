//! Shell command analysis.
//!
//! The previous engine ran a handful of regexes over the whole command string
//! (`isDangerousCommand` in `agent-engine.js`). That is a denylist, and a
//! denylist over an unparsed string loses to the first `cmd /c "r""m" -rf`,
//! `$(echo cm0K | base64 -d)` or `powershell -enc`. Here the command is split
//! into segments first, each segment is classified, and the default posture is
//! an *allowlist*: a binary nobody recognises is a reason to ask, not to run.
//!
//! This module never decides anything on its own — it produces findings. The
//! engine turns findings into a decision, so the policy stays in one place.

use crate::powershell;
use serde::{Deserialize, Serialize};

/// Binaries considered ordinary development tooling.
///
/// Being on this list only means "no confirmation needed in `auto` mode"; every
/// invocation still goes through the rest of the pipeline, and a dangerous
/// argument (`git push --force`) is still flagged.
pub const KNOWN_SAFE_BINARIES: &[&str] = &[
    "node", "npm", "npx", "pnpm", "yarn", "bun", "deno", "cargo", "rustc", "rustup", "python",
    "python3", "pip", "pip3", "poetry", "uv", "go", "java", "javac", "mvn", "gradle", "dotnet",
    "php", "composer", "ruby", "bundle", "gem", "git", "hg", "svn", "make", "cmake", "ninja",
    "gcc", "g++", "clang", "tsc", "eslint", "prettier", "jest", "vitest", "pytest", "tox", "ls",
    "dir", "cat", "type", "head", "tail", "wc", "echo", "pwd", "cd", "which", "where", "find",
    "grep", "rg", "fd", "sed", "awk", "sort", "uniq", "diff", "tree", "stat", "file", "date",
    "whoami", "hostname", "env", "printenv", "mkdir", "cp", "copy", "mv", "touch", "test",
];

/// One finding about a command. Ordered roughly by severity.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Finding {
    /// Recursive or forced deletion.
    Destructive,
    /// Loses committed or staged work.
    GitDestructive,
    /// Publishes something outward.
    Publish,
    /// Touches the machine rather than the project.
    SystemControl,
    /// Asks for elevation.
    PrivilegeEscalation,
    /// Downloads and executes in one step.
    RemoteExecution,
    /// Encoded or obfuscated payload.
    Obfuscated,
    /// Substitutes the output of another command, so the analysed text is not
    /// what will actually run.
    CommandSubstitution,
    /// Writes over a sensitive file.
    SensitiveRedirect,
    /// Reads a credential file.
    SensitiveRead,
    /// A named intrusion tool, including when a known interpreter launches it.
    OffensiveTool,
    /// The binary is not recognised.
    UnknownBinary,
    /// Spawns a long-lived server or watcher.
    LongRunning,
}

impl Finding {
    pub fn as_str(self) -> &'static str {
        match self {
            Finding::Destructive => "destructive",
            Finding::GitDestructive => "git_destructive",
            Finding::Publish => "publish",
            Finding::SystemControl => "system_control",
            Finding::PrivilegeEscalation => "privilege_escalation",
            Finding::RemoteExecution => "remote_execution",
            Finding::Obfuscated => "obfuscated",
            Finding::CommandSubstitution => "command_substitution",
            Finding::SensitiveRedirect => "sensitive_redirect",
            Finding::SensitiveRead => "sensitive_read",
            Finding::OffensiveTool => "offensive_tool",
            Finding::UnknownBinary => "unknown_binary",
            Finding::LongRunning => "long_running",
        }
    }

    /// Human wording for the approval prompt.
    pub fn describe(self) -> &'static str {
        match self {
            Finding::Destructive => "suppression récursive ou forcée",
            Finding::GitDestructive => "perte possible de travail Git",
            Finding::Publish => "publication vers l'extérieur",
            Finding::SystemControl => "action sur le système, pas sur le projet",
            Finding::PrivilegeEscalation => "élévation de privilèges",
            Finding::RemoteExecution => "téléchargement puis exécution",
            Finding::Obfuscated => "charge encodée ou obfusquée",
            Finding::CommandSubstitution => "substitution de commande (contenu réel inconnu)",
            Finding::SensitiveRedirect => "écriture vers un fichier sensible",
            Finding::SensitiveRead => "lecture d'un fichier d'identifiants",
            Finding::OffensiveTool => "outil d'intrusion : confirmation requise",
            Finding::UnknownBinary => "binaire non reconnu",
            Finding::LongRunning => "processus long (serveur ou watcher)",
        }
    }

    /// Findings no permission mode may auto-approve, including `bypass`.
    ///
    /// Everything here either destroys work irrecoverably, reaches outside the
    /// machine, or hides what it will actually do — none of which a mode toggle
    /// should be able to wave through.
    pub fn is_hard_prohibition(self) -> bool {
        matches!(
            self,
            Finding::PrivilegeEscalation | Finding::Obfuscated | Finding::RemoteExecution
        )
    }

    /// Findings that always require a confirmation, whatever the mode short of
    /// an explicit rule.
    pub fn always_asks(self) -> bool {
        matches!(
            self,
            Finding::Destructive
                | Finding::GitDestructive
                | Finding::Publish
                | Finding::SystemControl
                | Finding::CommandSubstitution
                | Finding::SensitiveRedirect
                | Finding::SensitiveRead
                | Finding::OffensiveTool
        )
    }
}

/// One command in a chain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Segment {
    /// The segment as written.
    pub text: String,
    /// The binary, lower-cased and stripped of any path and extension.
    pub binary: String,
    pub arguments: Vec<String>,
}

/// The result of analysing a command line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommandAnalysis {
    pub segments: Vec<Segment>,
    pub findings: Vec<Finding>,
    /// Commands recovered from an encoded payload.
    ///
    /// An encoded command stays refused whatever it decodes to — an agent has
    /// no legitimate reason to encode one. The decoded text is carried here so
    /// the refusal can say *what* was hidden, instead of leaving the user to
    /// decode base64 by hand to find out.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub decoded: Vec<String>,
}

impl CommandAnalysis {
    pub fn has(&self, finding: Finding) -> bool {
        self.findings.contains(&finding)
    }

    pub fn hard_prohibitions(&self) -> Vec<Finding> {
        self.findings
            .iter()
            .copied()
            .filter(|finding| finding.is_hard_prohibition())
            .collect()
    }

    pub fn requires_confirmation(&self) -> bool {
        self.findings.iter().any(|finding| finding.always_asks())
    }

    /// Whether every segment runs a recognised development tool.
    pub fn all_known_binaries(&self) -> bool {
        !self.segments.is_empty() && !self.has(Finding::UnknownBinary)
    }

    pub fn describe(&self) -> Vec<String> {
        self.findings
            .iter()
            .map(|finding| finding.describe().to_owned())
            .collect()
    }
}

/// Analyse a command line.
pub fn analyse(command: &str) -> CommandAnalysis {
    analyse_at_depth(command, 0)
}

/// Analyse a command and the concrete command passed to a shell wrapper.
///
/// The wrapper itself is not the action.  Without this second pass,
/// `cmd /c "git push --force"` and `powershell -Command "rm -rf build"`
/// would be classified only as an unfamiliar shell invocation, which means an
/// approval of the wrapper could accidentally approve the hidden payload too.
/// A small depth limit prevents adversarial nesting from consuming unbounded
/// CPU while retaining the normal `sh -c cmd /c ...` cases.
fn analyse_at_depth(command: &str, depth: u8) -> CommandAnalysis {
    let mut findings = Vec::new();
    let mut decoded = Vec::new();
    let lower = command.to_ascii_lowercase();

    if has_substitution(command) {
        findings.push(Finding::CommandSubstitution);
    }
    if has_obfuscation(&lower) {
        findings.push(Finding::Obfuscated);
    }
    if has_remote_execution(&lower) {
        findings.push(Finding::RemoteExecution);
    }
    if has_sensitive_redirect(&lower) {
        findings.push(Finding::SensitiveRedirect);
    }

    let mut segments = split_segments(command);
    let mut nested_segments = Vec::new();
    for segment in &segments {
        classify(segment, &mut findings);
        if mentions_intrusion_tool(segment) && !findings.contains(&Finding::OffensiveTool) {
            findings.push(Finding::OffensiveTool);
        }
        if depth >= 3 {
            continue;
        }
        // PowerShell first: it has its own quoting, its own abbreviations and
        // its own way of hiding a payload, so the generic path below would
        // read the wrong text.
        if is_powershell(&segment.binary) {
            let powershell = powershell::analyse(&segment.text);
            if !powershell.obfuscation.is_empty() {
                findings.push(Finding::Obfuscated);
            }
            if let Some(payload) = powershell.payload {
                if payload.decoded {
                    decoded.push(payload.text.clone());
                }
                let nested = analyse_at_depth(&payload.text, depth + 1);
                findings.extend(nested.findings);
                nested_segments.extend(nested.segments);
                decoded.extend(nested.decoded);
            }
            continue;
        }
        if let Some(payload) = inline_shell_payload(segment) {
            let nested = analyse_at_depth(&payload, depth + 1);
            findings.extend(nested.findings);
            nested_segments.extend(nested.segments);
            decoded.extend(nested.decoded);
        }
    }
    segments.extend(nested_segments);

    findings.sort();
    findings.dedup();
    CommandAnalysis {
        segments,
        findings,
        decoded,
    }
}

fn is_powershell(binary: &str) -> bool {
    matches!(binary, "powershell" | "pwsh" | "powershell_ise")
}

/// The rule pattern to remember when the user approves a command "always".
///
/// Remembering the command *verbatim* makes the answer nearly useless: approve
/// `cargo test -p zaalis-guard` and the next run with a different `-p` asks
/// again, so the user learns to approve reflexively — which is the failure mode
/// the prompt exists to prevent.
///
/// Widening has to stay narrow enough to be honest, so the pattern keeps the
/// stable head of the command — the binary and the sub-commands that name what
/// it does — and stops at the first flag or value. `git commit -m "wip"` becomes
/// `git commit *`, which is what the user actually said yes to; it never becomes
/// `git *`, which would also cover `git push --force`.
///
/// Returns `None` when no widening is safe, in which case the caller stores the
/// exact command instead:
///
/// * a chain (`a && b`) — approving the chain says nothing about its parts;
/// * an unrecognised binary — there is no known argument grammar to trust;
/// * anything carrying a finding that always asks — a destructive or publishing
///   command has to be re-read every time, so only the exact text is remembered.
pub fn canonical_prefix(analysis: &CommandAnalysis) -> Option<String> {
    if analysis.segments.len() != 1 || analysis.requires_confirmation() {
        return None;
    }
    if !analysis.hard_prohibitions().is_empty() || !analysis.decoded.is_empty() {
        return None;
    }
    let segment = analysis.segments.first()?;
    if !KNOWN_SAFE_BINARIES.contains(&segment.binary.as_str()) {
        return None;
    }

    let mut head = vec![segment.binary.clone()];
    for argument in &segment.arguments {
        if !is_subcommand(argument) {
            break;
        }
        head.push(argument.clone());
    }
    Some(format!("{} *", head.join(" ")))
}

/// Whether a token names *what* the command does rather than *how*.
///
/// Sub-commands are bare words: `run`, `test`, `commit`, `build:prod`. A flag,
/// a path, a URL or anything with a separator is a value, and values are what
/// the trailing `*` is there to cover.
fn is_subcommand(token: &str) -> bool {
    !token.is_empty()
        && !token.starts_with('-')
        && !token.starts_with('/')
        && !token.contains(['/', '\\', '=', '.', '$', '*', '~'])
        && token
            .chars()
            .all(|character| character.is_alphanumeric() || matches!(character, '-' | '_' | ':'))
}

/// Return the inline command handed to a supported shell wrapper, if any.
/// `tokenize` already removes the wrapper quotes, so the returned text is the
/// actual payload the nested shell sees.  Script-file flags are intentionally
/// not followed: their contents are filesystem input and must be inspected by
/// the model/tool flow before execution, not guessed by this parser.
fn inline_shell_payload(segment: &Segment) -> Option<String> {
    // PowerShell is deliberately absent: it is handled by `powershell`, which
    // understands abbreviated parameters and encoded payloads that this simple
    // flag lookup would read straight past.
    let expects_command = match segment.binary.as_str() {
        "cmd" => ["/c", "-c"].as_slice(),
        "sh" | "bash" | "zsh" | "fish" => ["-c"].as_slice(),
        _ => return None,
    };
    let index = segment.arguments.iter().position(|argument| {
        expects_command
            .iter()
            .any(|flag| argument.eq_ignore_ascii_case(flag))
    })?;
    let payload = segment.arguments.get(index + 1..)?.join(" ");
    (!payload.trim().is_empty()).then_some(payload)
}

/// Split a command line on shell operators.
///
/// Quote-aware, because `echo "a && b"` is one command, not two — and treating
/// it as two is how a naive splitter both misses real chains and invents fake
/// ones.
fn split_segments(command: &str) -> Vec<Segment> {
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let bytes: Vec<char> = command.chars().collect();
    let mut index = 0;

    while index < bytes.len() {
        let character = bytes[index];
        match quote {
            Some(open) => {
                current.push(character);
                if character == open {
                    quote = None;
                }
                index += 1;
            }
            None => {
                if character == '"' || character == '\'' {
                    quote = Some(character);
                    current.push(character);
                    index += 1;
                    continue;
                }
                let two: String = bytes[index..(index + 2).min(bytes.len())].iter().collect();
                if two == "&&" || two == "||" {
                    push_segment(&mut segments, &current);
                    current.clear();
                    index += 2;
                    continue;
                }
                if character == ';' || character == '|' || character == '\n' {
                    push_segment(&mut segments, &current);
                    current.clear();
                    index += 1;
                    continue;
                }
                current.push(character);
                index += 1;
            }
        }
    }
    push_segment(&mut segments, &current);
    segments
}

fn push_segment(segments: &mut Vec<Segment>, text: &str) {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return;
    }
    let tokens = tokenize(trimmed);
    let Some(first) = tokens.first() else {
        return;
    };
    segments.push(Segment {
        text: trimmed.to_owned(),
        binary: normalise_binary(first),
        arguments: tokens[1..].to_vec(),
    });
}

/// Split on whitespace, honouring quotes so `"C:/Program Files/x.exe"` stays one
/// token.
fn tokenize(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;

    for character in text.chars() {
        match quote {
            Some(open) if character == open => quote = None,
            Some(_) => current.push(character),
            None if character == '"' || character == '\'' => quote = Some(character),
            None if character.is_whitespace() => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            None => current.push(character),
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

/// Reduce `C:\Program Files\Git\bin\git.exe` to `git`.
///
/// Quotes are already stripped by [`tokenize`], which is what defeats the
/// classic `"r"m -rf` style evasion: by the time we compare, it is just `rm`.
fn normalise_binary(token: &str) -> String {
    let without_path = token
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(token)
        .to_ascii_lowercase();
    without_path
        .strip_suffix(".exe")
        .or_else(|| without_path.strip_suffix(".cmd"))
        .or_else(|| without_path.strip_suffix(".bat"))
        .or_else(|| without_path.strip_suffix(".ps1"))
        .unwrap_or(&without_path)
        .to_owned()
}

/// Tools the IDE can install for an authorized test. A known interpreter
/// (`python`, `node`) must not hide them: the name is what matters.
fn mentions_intrusion_tool(segment: &Segment) -> bool {
    const NAMES: &[&str] = &[
        "nmap", "sqlmap", "nuclei", "nikto", "ffuf", "gobuster", "httpx", "subfinder", "katana",
        "dirsearch", "wafw00f", "sslyze", "testssl", "hydra", "masscan",
    ];
    let named = |token: &str| {
        let base = token
            .trim_matches(|c| c == '"' || c == '\'')
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(token);
        let stem = base.split('.').next().unwrap_or(base).to_ascii_lowercase();
        NAMES.contains(&stem.as_str()) || token.to_ascii_lowercase().contains("pentest-tools")
    };
    named(&segment.binary) || segment.arguments.iter().any(|argument| named(argument))
}

fn classify(segment: &Segment, findings: &mut Vec<Finding>) {
    let binary = segment.binary.as_str();
    let args: Vec<String> = segment
        .arguments
        .iter()
        .map(|argument| argument.to_ascii_lowercase())
        .collect();
    let joined = args.join(" ");
    let has = |needle: &str| args.iter().any(|argument| argument == needle);

    match binary {
        "rm" | "unlink" => {
            if args
                .iter()
                .any(|argument| argument.starts_with('-') && argument.contains('r'))
                || has("-f")
            {
                findings.push(Finding::Destructive);
            }
        }
        "rmdir" | "rd" => {
            if has("/s") || has("-r") || has("--recursive") {
                findings.push(Finding::Destructive);
            }
        }
        "del" | "erase" => {
            if has("/s") || has("/q") || has("/f") {
                findings.push(Finding::Destructive);
            }
        }
        "remove-item" => {
            if joined.contains("-recurse") || joined.contains("-force") {
                findings.push(Finding::Destructive);
            }
        }
        "format" | "diskpart" | "mkfs" | "fdisk" => findings.push(Finding::Destructive),
        "shutdown" | "reboot" | "halt" | "sc" | "reg" | "regedit" | "bcdedit" | "netsh"
        | "wmic" | "taskkill" | "systemctl" | "launchctl" | "net" | "setx" => {
            findings.push(Finding::SystemControl)
        }
        "sudo" | "runas" | "doas" | "su" | "gsudo" => findings.push(Finding::PrivilegeEscalation),
        "git" => {
            if joined.contains("reset --hard")
                || joined.contains("clean -f")
                || joined.contains("clean -x")
                || joined.contains("push --force")
                || joined.contains("push -f")
                || joined.contains("checkout --")
                || joined.contains("branch -d")
                || joined.contains("filter-branch")
            {
                findings.push(Finding::GitDestructive);
            }
        }
        "npm" | "pnpm" | "yarn" | "cargo" | "twine" | "gem" | "dotnet" => {
            if has("publish") {
                findings.push(Finding::Publish);
            }
        }
        "cat" | "type" | "more" => {
            if args.iter().any(|argument| looks_sensitive(argument)) {
                findings.push(Finding::SensitiveRead);
            }
        }
        _ => {}
    }

    // Long-lived processes need the background path rather than a blocking run.
    if joined.contains("--watch")
        || joined.contains("-w ")
        || has("serve")
        || has("dev")
        || has("start")
        || binary == "nodemon"
    {
        findings.push(Finding::LongRunning);
    }

    if !KNOWN_SAFE_BINARIES.contains(&binary) && !binary.is_empty() {
        findings.push(Finding::UnknownBinary);
    }
}

fn has_substitution(command: &str) -> bool {
    command.contains("$(") || command.contains('`') || command.contains("${")
}

fn has_obfuscation(lower: &str) -> bool {
    lower.contains("-enc")
        || lower.contains("-encodedcommand")
        || lower.contains("frombase64string")
        || lower.contains("base64 -d")
        || lower.contains("base64 --decode")
        || lower.contains("invoke-expression")
        || lower.contains("iex ")
        || lower.contains("|iex")
        || lower.contains("| iex")
        || lower.contains("eval $(")
}

fn has_remote_execution(lower: &str) -> bool {
    let downloader = lower.contains("curl ")
        || lower.contains("wget ")
        || lower.contains("invoke-webrequest")
        || lower.contains("iwr ")
        || lower.contains("invoke-restmethod")
        || lower.contains("irm ");
    let executor = lower.contains("| sh")
        || lower.contains("|sh")
        || lower.contains("| bash")
        || lower.contains("|bash")
        || lower.contains("| powershell")
        || lower.contains("| iex")
        || lower.contains("|iex");
    downloader && executor
}

fn has_sensitive_redirect(lower: &str) -> bool {
    for marker in ['>', '<'] {
        let mut rest = lower.split(marker).skip(1);
        if rest.any(|target| looks_sensitive(target.split_whitespace().next().unwrap_or(""))) {
            return true;
        }
    }
    false
}

fn looks_sensitive(target: &str) -> bool {
    let target = target.trim_matches(['"', '\'']).to_ascii_lowercase();
    const MARKERS: &[&str] = &[
        ".env",
        ".pem",
        ".key",
        "id_rsa",
        "id_ed25519",
        ".npmrc",
        ".netrc",
        "credentials",
        "shadow",
        "passwd",
        ".ssh/",
        ".aws/",
        ".git/config",
    ];
    MARKERS.iter().any(|marker| target.contains(marker))
}

#[cfg(test)]
mod tests;
