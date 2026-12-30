//! The permission engine.
//!
//! Every tool call from every surface — IDE chat, Agents panel, CLI, MCP, skill,
//! hook, subagent — passes through [`Guard::evaluate`]. There is exactly one
//! implementation on purpose: three permission systems would drift, and the
//! loosest one would become the real policy.

use crate::command::{analyse, canonical_prefix, CommandAnalysis, Finding};
use globset::GlobMatcher;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use zaalis_core::{
    AccessKind, AgentId, Decision, DecisionReason, GrantScope, PermissionMode, PermissionRule,
    PermissionSet,
};

/// Written into the target of a VM or laboratory request that asks for a
/// connected machine. The guard keys its confirmation on it.
pub const VM_NETWORK_MARK: &str = "réseau Internet + réseau local";
/// Target prefix of a `DELETE /repos/{owner}/{repo}` call: always confirmed.
pub const GITHUB_REPO_DELETE_MARK: &str = "suppression du dépôt GitHub";
/// Prefix of the other GitHub API calls that are hard to undo: deletions,
/// merges, branch protection and repository settings.
pub const GITHUB_DESTRUCTIVE_MARK: &str = "GitHub (irréversible)";
/// Written into the target of a VM request that opens a session on a server
/// the user registered over SSH.
pub const VM_REMOTE_MARK: &str = "hôte SSH distant";
/// Written after the command of a build on the user's own Mac.
pub const MAC_BUILD_MARK: &str = "sur votre Mac";

/// What a tool is about to do.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccessRequest {
    pub agent_id: AgentId,
    /// Tool name, for the audit trail and the prompt wording.
    pub tool: String,
    pub kind: AccessKind,
    /// The concrete target: a workspace-relative path, a command line, a URL, an
    /// MCP `server.tool`. `None` for accesses with no target.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    /// Set by the caller when the path matched the built-in sensitive list.
    /// Passed in rather than recomputed so `zaalis-guard` does not need to know
    /// how paths are resolved.
    #[serde(default)]
    pub sensitive: bool,
    /// The caller proved, from structured fields, that this sandbox reaches
    /// another network. The French marks in `target` stay as a second signal.
    #[serde(default)]
    pub networked: bool,
    /// What the user must read before answering (the text about to be typed,
    /// where a click lands). Shown in the question only: rules and remembered
    /// answers go by `target`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl AccessRequest {
    pub fn new(agent_id: AgentId, tool: impl Into<String>, kind: AccessKind) -> Self {
        Self {
            agent_id,
            tool: tool.into(),
            kind,
            target: None,
            sensitive: false,
            networked: false,
            detail: None,
        }
    }

    pub fn with_target(mut self, target: impl Into<String>) -> Self {
        self.target = Some(target.into());
        self
    }

    pub fn with_detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into()).filter(|detail| !detail.is_empty());
        self
    }

    pub fn sensitive(mut self, sensitive: bool) -> Self {
        self.sensitive = sensitive;
        self
    }

    pub fn networked(mut self, networked: bool) -> Self {
        self.networked = networked;
        self
    }

    fn target_text(&self) -> &str {
        self.target.as_deref().unwrap_or_default()
    }
}

/// A recorded approval.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct GrantKey {
    pub kind: AccessKind,
    pub target: String,
}

/// One line of the audit trail.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AuditEntry {
    pub ts_ms: u64,
    pub agent_id: AgentId,
    pub tool: String,
    pub kind: AccessKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    pub mode: PermissionMode,
    pub outcome: &'static str,
    pub reason: DecisionReason,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub findings: Vec<String>,
}

/// The evaluation result plus the material the prompt and the audit trail need.
#[derive(Debug, Clone, PartialEq)]
pub struct Evaluation {
    pub decision: Decision,
    /// Findings from command analysis, when the target was a shell command.
    pub findings: Vec<Finding>,
    pub entry: AuditEntry,
}

impl Evaluation {
    pub fn is_allow(&self) -> bool {
        self.decision.is_allow()
    }

    pub fn needs_prompt(&self) -> bool {
        matches!(self.decision, Decision::Ask { .. })
    }

    /// Findings phrased for the approval prompt.
    pub fn risk_descriptions(&self) -> Vec<String> {
        self.findings
            .iter()
            .map(|finding| finding.describe().to_owned())
            .collect()
    }
}

/// The permission engine for one session.
#[derive(Debug, Default)]
pub struct Guard {
    session_grants: HashSet<GrantKey>,
    session_denials: HashSet<GrantKey>,
    persisted: Vec<PermissionRule>,
    /// Rules added in this session that storage has not seen yet.
    pending_persist: Vec<PermissionRule>,
    audit: Vec<AuditEntry>,
    /// Path of the plan file, relative to the workspace. The only writable path
    /// in plan mode.
    plan_file: String,
    integration_read_only: bool,
}

impl Guard {
    pub fn new() -> Self {
        Self {
            plan_file: "plan.md".to_owned(),
            integration_read_only: std::env::var("ZAALIS_GITHUB_READ_ONLY").as_deref() == Ok("1"),
            ..Default::default()
        }
    }

    /// Rules restored from storage, treated exactly like `allow` rules.
    pub fn with_persisted(mut self, rules: Vec<PermissionRule>) -> Self {
        self.persisted = rules;
        self
    }

    pub fn with_plan_file(mut self, path: impl Into<String>) -> Self {
        self.plan_file = path.into();
        self
    }

    pub fn audit(&self) -> &[AuditEntry] {
        &self.audit
    }

    pub fn persisted_rules(&self) -> &[PermissionRule] {
        &self.persisted
    }

    /// Record the user's answer to a prompt.
    ///
    /// A `Network` answer is remembered by *host*, not by full URL, so approving
    /// one page on a domain covers the whole domain for the session — one prompt
    /// per external host rather than one per URL.
    pub fn record_answer(&mut self, request: &AccessRequest, allowed: bool, scope: GrantScope) {
        let key = grant_key(request);
        let target = key.target.clone();
        if !allowed {
            self.session_denials.insert(key);
            return;
        }
        match scope {
            GrantScope::Once => {}
            GrantScope::Session => {
                self.session_grants.insert(key);
            }
            GrantScope::Always => {
                self.session_grants.insert(key.clone());
                let pattern = match request.kind {
                    // A persisted network grant is stored as a `domain:` rule so
                    // it matches every URL on that host, the same way an allow
                    // rule written by hand would.
                    AccessKind::Network => format!("domain:{target}"),
                    // A command is widened to its stable head when that is safe,
                    // so "always" survives a change of arguments. See
                    // [`crate::command::canonical_prefix`] for why it stops
                    // where it does.
                    AccessKind::Execute => {
                        canonical_prefix(&analyse(&target)).unwrap_or_else(|| target.clone())
                    }
                    _ => target,
                };
                let rule = PermissionRule::new(request.kind, Some(pattern));
                if !self.persisted.contains(&rule) {
                    self.persisted.push(rule.clone());
                    self.pending_persist.push(rule);
                }
            }
        }
    }

    /// Would a yes "for this session" spare the user the next identical prompt?
    ///
    /// Some prompts come back whatever was answered (credential files, what
    /// would wreck the machine). A client must not offer a choice that would not
    /// be kept, so the policy itself is asked rather than described twice.
    pub fn session_answer_holds(&mut self, request: &AccessRequest, permissions: &PermissionSet) -> bool {
        let key = grant_key(request);
        if !self.session_grants.insert(key.clone()) {
            return false;
        }
        let analysis = analyse_request(request);
        let holds = matches!(self.decide(request, permissions, &analysis), Decision::Allow { .. });
        self.session_grants.remove(&key);
        holds
    }

    /// Record that a reviewer approved one action.
    ///
    /// Deliberately *not* a grant: the approval covers this call and nothing
    /// else, so an identical second call is reviewed again. What it does leave
    /// behind is an audit line, because a decision taken without the user is
    /// exactly the decision they must be able to find afterwards.
    pub fn record_reviewed(&mut self, request: &AccessRequest, reason: &str) {
        self.audit.push(AuditEntry {
            ts_ms: 0,
            agent_id: request.agent_id.clone(),
            tool: request.tool.clone(),
            kind: request.kind,
            target: request.target.clone(),
            mode: PermissionMode::default(),
            outcome: "reviewed",
            reason: DecisionReason::ModeAuto,
            findings: vec![format!("relecture : {reason}")],
        });
    }

    /// Take the rules added since the last call, for the caller to store.
    ///
    /// The guard deliberately owns no storage: it runs in tests, in the CLI and
    /// in the daemon, and only one of those has a database. Handing the rules
    /// out means "always" can mean *always* — until this existed, an approval
    /// marked permanent lived in memory and died with the process.
    pub fn drain_new_rules(&mut self) -> Vec<PermissionRule> {
        std::mem::take(&mut self.pending_persist)
    }

    /// Decide whether one access may proceed.
    ///
    /// The order below is the policy. It is deliberately short and readable:
    /// a permission engine nobody can follow is a permission engine nobody can
    /// audit.
    pub fn evaluate(
        &mut self,
        request: &AccessRequest,
        permissions: &PermissionSet,
        now_ms: u64,
    ) -> Evaluation {
        let analysis = analyse_request(request);

        let mut decision = self.decide(request, permissions, &analysis);
        if let (Decision::Ask { summary, .. }, Some(detail)) = (&mut decision, &request.detail) {
            summary.push_str(" — ");
            summary.push_str(detail);
        }
        let entry = AuditEntry {
            ts_ms: now_ms,
            agent_id: request.agent_id.clone(),
            tool: request.tool.clone(),
            kind: request.kind,
            target: request.target.clone(),
            mode: permissions.mode,
            outcome: match &decision {
                Decision::Allow { .. } => "allow",
                Decision::Deny { .. } => "deny",
                Decision::Ask { .. } => "ask",
            },
            reason: decision.reason(),
            findings: analysis
                .findings
                .iter()
                .map(|finding| finding.as_str().to_owned())
                .collect(),
        };
        self.audit.push(entry.clone());

        Evaluation {
            decision,
            findings: analysis.findings,
            entry,
        }
    }

    fn decide(
        &self,
        request: &AccessRequest,
        permissions: &PermissionSet,
        analysis: &CommandAnalysis,
    ) -> Decision {
        let target = request.target_text();

        // An immutable boundary preceding autonomous modes and saved approvals.
        if self.integration_read_only && (request.tool.starts_with("git_") || !matches!(request.kind, AccessKind::Read | AccessKind::Search | AccessKind::Session)) {
            return Decision::Deny { reason: DecisionReason::ModeReadOnly,
                message: "GitHub : projet en lecture seule, action refusée par l’intégration".to_owned() };
        }

        // 1. Hard prohibitions. No mode, not even bypass, waves these through.
        let prohibitions = analysis.hard_prohibitions();
        if !prohibitions.is_empty() {
            let reasons = prohibitions
                .iter()
                .map(|finding| finding.describe())
                .collect::<Vec<_>>()
                .join(", ");
            // When the payload was hidden, say what it actually was. A refusal
            // the user cannot check is a refusal they learn to click past.
            let revealed = analysis
                .decoded
                .iter()
                .map(|text| truncate(text, 200))
                .collect::<Vec<_>>()
                .join(" ; ");
            return Decision::Deny {
                reason: DecisionReason::HardProhibition,
                message: if revealed.is_empty() {
                    format!("commande refusée : {reasons}")
                } else {
                    format!("commande refusée : {reasons} — contenu décodé : {revealed}")
                },
            };
        }

        // 2. Explicit denials always win, including over allow rules.
        if let Some(rule) = matching_rule(&permissions.deny, request.kind, target) {
            return Decision::Deny {
                reason: DecisionReason::PolicyDeny,
                message: format!("refusé par la règle {rule}"),
            };
        }
        let session_key = GrantKey {
            kind: request.kind,
            target: target.to_owned(),
        };
        if self.session_denials.contains(&session_key) {
            return Decision::Deny {
                reason: DecisionReason::UserDenied,
                message: "refusé plus tôt dans cette session".to_owned(),
            };
        }

        // Read-only and Plan are hard session boundaries. Previously a grant
        // saved in an earlier Auto turn was checked first and could bypass
        // this mode, including VM and desktop actions.
        if permissions.mode == PermissionMode::ReadOnly && request.kind.is_mutating() {
            return Decision::Deny {
                reason: DecisionReason::ModeReadOnly,
                message: "mode lecture seule : aucune action modificatrice".to_owned(),
            };
        }
        if permissions.mode == PermissionMode::Plan && request.kind.is_mutating() {
            let writing_plan = matches!(request.kind, AccessKind::Write | AccessKind::Edit)
                && target == self.plan_file;
            return if writing_plan {
                Decision::Allow { reason: DecisionReason::PlanModeGuard }
            } else {
                Decision::Deny {
                    reason: DecisionReason::PlanModeGuard,
                    message: format!("mode plan : seul {} est modifiable ; proposez le plan puis demandez sa validation", self.plan_file),
                }
            };
        }

        // A project the user has not approved yet never runs on their Mac by
        // itself: rules written for commands of this PC do not cover it, nor
        // does the autonomous mode. The first yes is then remembered.
        if request.tool == "mac_build"
            && request.kind == AccessKind::Execute
            && request.sensitive
            && permissions.mode != PermissionMode::Bypass
            && !self.session_grants.contains(&session_key)
        {
            return Decision::Ask {
                reason: DecisionReason::RiskyCommand,
                summary: format!("compiler {MAC_BUILD_MARK} : {target}"),
            };
        }

        // 3. Explicit allowances, from the policy or from an earlier answer.
        if let Some(_rule) = matching_rule(&permissions.allow, request.kind, target) {
            return Decision::Allow {
                reason: DecisionReason::PolicyAllow,
            };
        }
        // Deleting a whole GitHub repository cannot be undone, whatever the mode.
        if request.kind == AccessKind::Delete && target.starts_with(GITHUB_REPO_DELETE_MARK) {
            return Decision::Ask {
                reason: DecisionReason::RiskyCommand,
                summary: format!("{target} — suppression définitive"),
            };
        }

        // 3b. Autonomous modes ("Autonome" in the UI, and bypass): the agent
        //     runs every command, edit, MCP call, VM and desktop action on its
        //     own. The only prompts left are guard rails against wrecking the
        //     machine itself or leaking private keys — never ordinary work.
        //     "Ignorer les permissions" (bypass) asks nothing at all: the user
        //     accepted the full-access warning before choosing it.
        if matches!(permissions.mode, PermissionMode::Auto | PermissionMode::Bypass) {
            if permissions.mode == PermissionMode::Auto {
                if let Some(why) = catastrophic(request, analysis) {
                    return Decision::Ask {
                        reason: DecisionReason::RiskyCommand,
                        summary: format!("{target} — {why}"),
                    };
                }
                // Passwords and API keys: what the model reads, it can repeat.
                // One yes per file (or command) covers the rest of the session.
                if reads_credentials(request, analysis)
                    && !self.session_grants.contains(&session_key)
                    && matching_rule(&self.persisted, request.kind, target).is_none()
                {
                    return Decision::Ask {
                        reason: DecisionReason::ModeAsk,
                        summary: format!("lecture d'un fichier de mots de passe ou de clés : {target}"),
                    };
                }
            }
            return Decision::Allow {
                reason: DecisionReason::ModeAuto,
            };
        }

        // A remembered yes must not reopen a credential file. An explicit
        // allow rule, checked just above, is still the user's written policy.
        if request.sensitive
            && matches!(
                request.kind,
                AccessKind::Read | AccessKind::Write | AccessKind::Edit | AccessKind::Delete
            )
        {
            return Decision::Ask {
                reason: DecisionReason::ModeAsk,
                summary: format!("accès à un fichier sensible : {target}"),
            };
        }
        if matching_rule(&self.persisted, request.kind, target).is_some() {
            return Decision::Allow {
                reason: DecisionReason::PersistedGrant,
            };
        }
        if self.session_grants.contains(&session_key) {
            return Decision::Allow {
                reason: DecisionReason::SessionGrant,
            };
        }

        // 4a. A VM or laboratory run with network access reaches the Internet,
        //     the local network and services listening on the host's loopback
        //     (QEMU user networking maps 10.0.2.2 to it). The sandbox capability
        //     covers isolated machines only, so this always asks, whatever the
        //     mode, unless the user saved an explicit allowance above.
        let reaches_network = request.networked
            || target.contains(VM_NETWORK_MARK)
            || target.contains(VM_REMOTE_MARK);
        if request.kind == AccessKind::Sandbox
            && ["vm", "laboratory"].contains(&request.tool.as_str())
            && reaches_network
        {
            return Decision::Ask {
                reason: DecisionReason::ModeAsk,
                summary: if target.contains(VM_REMOTE_MARK) {
                    format!("{target} : l'agent pourra lancer des commandes sur ce serveur")
                } else {
                    format!("{target} : la machine pourra joindre Internet et le réseau local")
                },
            };
        }

        // 4. Credential files are never auto-approved. A model that reads `.env`
        //    can leak every key the user owns through its own answer, so this
        //    outranks the mode — only an explicit rule (checked above) allows it.
        if request.sensitive {
            return Decision::Ask {
                reason: DecisionReason::ModeAsk,
                summary: if request.kind == AccessKind::Mcp && runs_code(target) {
                    format!("{target} — exécute du code sur ce PC")
                } else if matches!(
                    request.kind,
                    AccessKind::Read | AccessKind::Write | AccessKind::Edit | AccessKind::Delete
                ) && request.tool != "merge_agent" && request.tool != "swarm_land"
                {
                    format!("accès à un fichier sensible : {target}")
                } else {
                    describe(request)
                },
            };
        }

        // VM commands have a separate capability, no host executable/path/UAC.
        // This mode is always autonomous, without widening host permissions.
        if request.kind == AccessKind::Sandbox && ["vm", "laboratory"].contains(&request.tool.as_str()) {
            return Decision::Allow { reason: DecisionReason::PolicyAllow };
        }

        // 6a. Network: an outbound fetch to an external host confirms once per
        //     host in the confirming modes; a search query (no URL host) and
        //     the automatic modes go straight through. So `web_search` never
        //     prompts, while `web_fetch` to a new domain asks once and is then
        //     remembered for the session — the exfiltration control that a bare
        //     "network is non-mutating" auto-allow could not provide.
        if request.kind == AccessKind::Network {
            let Some(host) = external_host(target) else {
                return Decision::Allow {
                    reason: DecisionReason::NonMutating,
                };
            };
            let host_key = GrantKey {
                kind: AccessKind::Network,
                target: host.clone(),
            };
            if self.session_denials.contains(&host_key) {
                return Decision::Deny {
                    reason: DecisionReason::UserDenied,
                    message: format!("hôte web refusé plus tôt dans cette session : {host}"),
                };
            }
            if self.session_grants.contains(&host_key) {
                return Decision::Allow {
                    reason: DecisionReason::SessionGrant,
                };
            }
            return match permissions.mode {
                PermissionMode::Bypass | PermissionMode::Auto | PermissionMode::Semi => {
                    Decision::Allow {
                        reason: DecisionReason::ModeAuto,
                    }
                }
                PermissionMode::Supervised | PermissionMode::ReadOnly | PermissionMode::Plan => {
                    Decision::Ask {
                        reason: DecisionReason::ModeAsk,
                        summary: format!("accès web au domaine {host}"),
                    }
                }
            };
        }

        // MCP tools can write, send or delete. An empty server allow-list is
        // marked sensitive above, so it asks in every mode below the
        // autonomous ones. A tool the user named still asks in the confirming
        // modes.
        if request.kind == AccessKind::Mcp {
            return match permissions.mode {
                PermissionMode::ReadOnly | PermissionMode::Plan | PermissionMode::Supervised => {
                    Decision::Ask {
                        reason: DecisionReason::ModeAsk,
                        summary: format!("appel MCP : {target}"),
                    }
                }
                PermissionMode::Semi | PermissionMode::Auto | PermissionMode::Bypass => {
                    Decision::Allow {
                        reason: DecisionReason::ModeAuto,
                    }
                }
            };
        }

        // 6b. Reads, searches and bookkeeping never need approval.
        if !request.kind.is_mutating() {
            return Decision::Allow {
                reason: DecisionReason::NonMutating,
            };
        }

        // 7. Read-only forbids every mutation.
        if permissions.mode == PermissionMode::ReadOnly {
            return Decision::Deny {
                reason: DecisionReason::ModeReadOnly,
                message: "mode lecture seule : aucune modification autorisée".to_owned(),
            };
        }

        // 8. Commands carrying a serious finding always ask, whatever the mode.
        if analysis.requires_confirmation() {
            return Decision::Ask {
                reason: DecisionReason::RiskyCommand,
                summary: format!(
                    "{target} — {}",
                    analysis
                        .describe()
                        .first()
                        .cloned()
                        .unwrap_or_else(|| "commande sensible".to_owned())
                ),
            };
        }

        // 9. Mode defaults.
        match permissions.mode {
            PermissionMode::Bypass => Decision::Allow {
                reason: DecisionReason::ModeAuto,
            },
            PermissionMode::Auto => {
                // In auto mode an unrecognised binary is the line: recognised
                // tooling runs, anything else asks once.
                if request.kind == AccessKind::Execute && !analysis.all_known_binaries() {
                    Decision::Ask {
                        reason: DecisionReason::ModeAsk,
                        summary: format!("{target} — binaire non reconnu"),
                    }
                } else {
                    Decision::Allow {
                        reason: DecisionReason::ModeAuto,
                    }
                }
            }
            PermissionMode::Semi => {
                if request.kind == AccessKind::Execute
                    || (request.kind == AccessKind::Computer && computer_changes_the_desktop(target))
                {
                    Decision::Ask {
                        reason: DecisionReason::ModeAsk,
                        summary: if request.kind == AccessKind::Computer {
                            format!("piloter le PC : {target}")
                        } else {
                            format!("exécuter : {target}")
                        },
                    }
                } else {
                    Decision::Allow {
                        reason: DecisionReason::ModeAuto,
                    }
                }
            }
            // The behaviour change that matters: supervised asks, it no longer
            // just refuses. The old engine returned a flat denial here, so a
            // supervised agent stopped instead of requesting approval.
            PermissionMode::Supervised => Decision::Ask {
                reason: DecisionReason::ModeAsk,
                summary: describe(request),
            },
            PermissionMode::ReadOnly | PermissionMode::Plan => Decision::Deny {
                reason: DecisionReason::ModeReadOnly,
                message: format!("mode {} : modification refusée", permissions.mode),
            },
        }
    }
}

/// What an answer is remembered under: the host for the network, otherwise the
/// exact target.
fn grant_key(request: &AccessRequest) -> GrantKey {
    let target = request.target_text();
    GrantKey {
        kind: request.kind,
        target: match request.kind {
            AccessKind::Network => external_host(target).unwrap_or_else(|| target.to_owned()),
            _ => target.to_owned(),
        },
    }
}

fn analyse_request(request: &AccessRequest) -> CommandAnalysis {
    if request.kind == AccessKind::Execute {
        analyse(request.target_text())
    } else {
        CommandAnalysis {
            segments: Vec::new(),
            findings: Vec::new(),
            decoded: Vec::new(),
        }
    }
}

/// Shorten a decoded payload for a message, on a character boundary.
fn truncate(text: &str, limit: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= limit {
        return trimmed.to_owned();
    }
    let cut: String = trimmed.chars().take(limit).collect();
    format!("{cut}…")
}

fn describe(request: &AccessRequest) -> String {
    let target = request.target_text();
    match request.kind {
        AccessKind::Write => format!("écrire {target}"),
        AccessKind::Edit => format!("modifier {target}"),
        AccessKind::Delete => format!("supprimer {target}"),
        AccessKind::Execute => format!("exécuter : {target}"),
        AccessKind::Computer => format!("piloter le PC : {target}"),
        _ => format!("{} {target}", request.tool),
    }
}

/// The host of a `Network` target, when the target is an `http(s)` URL.
///
/// Search queries and hostless targets return `None`, so they never trigger a
/// host confirmation. Mirrors the authority parsing used by `domain:` rules so
/// the two stay consistent.
fn external_host(target: &str) -> Option<String> {
    let (scheme, rest) = target.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let authority = rest.split('/').next().unwrap_or(rest);
    let authority = authority.split('@').next_back().unwrap_or(authority);
    let host = authority.split(':').next().unwrap_or(authority);
    if host.is_empty() {
        None
    } else {
        Some(host.to_ascii_lowercase())
    }
}

/// Find the first rule matching this access.
fn matching_rule<'a>(
    rules: &'a [PermissionRule],
    kind: AccessKind,
    target: &str,
) -> Option<&'a PermissionRule> {
    rules.iter().find(|rule| {
        rule.kind == kind
            && match &rule.pattern {
                None => true,
                Some(pattern) => pattern_matches(pattern, target),
            }
    })
}

/// Match a rule pattern against a target.
///
/// Paths use glob semantics; commands use prefix-with-`*` semantics, because
/// `Exec(npm *)` should cover `npm run build -- --watch` and a path glob would
/// stop at the first separator.
fn pattern_matches(pattern: &str, target: &str) -> bool {
    if let Some(host) = pattern.strip_prefix("domain:") {
        return target
            .split("://")
            .nth(1)
            .and_then(|rest| rest.split('/').next())
            .map(|authority| {
                let authority = authority.split('@').next_back().unwrap_or(authority);
                let authority = authority.split(':').next().unwrap_or(authority);
                authority.eq_ignore_ascii_case(host)
                    || authority
                        .to_ascii_lowercase()
                        .ends_with(&format!(".{}", host.to_ascii_lowercase()))
            })
            .unwrap_or(false);
    }

    if let Some(prefix) = pattern.strip_suffix('*') {
        if target.starts_with(prefix) {
            return true;
        }
    }
    if pattern == target {
        return true;
    }
    compile(pattern).is_some_and(|matcher| matcher.is_match(target))
}

/// Does the name of an MCP tool (`server:tool`) say it runs arbitrary code?
fn runs_code(target: &str) -> bool {
    let tool = target.rsplit(':').next().unwrap_or(target).to_ascii_lowercase();
    ["execute", "exec_", "run_code", "run_command", "eval", "python", "script", "shell", "terminal"]
        .iter()
        .any(|word| tool.contains(word))
}

/// The guard rails autonomous modes keep: what would wreck the machine, the
/// user's personal folders or shared history, or leak private keys.
fn catastrophic(request: &AccessRequest, analysis: &CommandAnalysis) -> Option<&'static str> {
    let target = request.target_text();
    if target.starts_with(GITHUB_DESTRUCTIVE_MARK) {
        return Some("action GitHub difficile à annuler");
    }
    match request.kind {
        AccessKind::Delete if target.starts_with(GITHUB_REPO_DELETE_MARK) => {
            return Some("suppression définitive d'un dépôt GitHub")
        }
        AccessKind::Delete if is_critical_path(target) => {
            return Some("suppression d'un dossier système ou personnel entier")
        }
        AccessKind::Read | AccessKind::Write | AccessKind::Edit | AccessKind::Delete
            if request.sensitive && is_private_key(target) =>
        {
            return Some("accès à une clé privée")
        }
        AccessKind::Execute => {}
        _ => return None,
    }
    for segment in &analysis.segments {
        let args: Vec<String> = segment
            .arguments
            .iter()
            .map(|argument| argument.to_ascii_lowercase())
            .collect();
        let has = |needle: &str| args.iter().any(|argument| argument == needle);
        match segment.binary.as_str() {
            "format" | "diskpart" | "mkfs" | "fdisk" | "format-volume" | "clear-disk"
            | "initialize-disk" | "remove-partition" => {
                return Some("formatage ou partitionnement d'un disque")
            }
            "shutdown" | "reboot" | "halt" | "poweroff" | "stop-computer" | "restart-computer" => {
                return Some("arrêt ou redémarrage du PC")
            }
            "bcdedit" => return Some("modification du démarrage de Windows"),
            "rm" | "unlink" | "rmdir" | "rd" | "del" | "erase" | "remove-item" | "ri"
            | "rimraf" => {
                if segment.arguments.iter().any(|argument| is_critical_path(argument)) {
                    return Some("suppression d'un dossier système ou personnel entier");
                }
            }
            "reg" if has("delete") && args.iter().any(|a| a.starts_with("hklm") || a.starts_with("hkey_local_machine")) => {
                return Some("suppression dans le registre système")
            }
            "git" if has("push")
                && (has("--force") || has("-f") || args.iter().any(|a| a.starts_with("--force-with-lease") || a.starts_with('+'))) =>
            {
                return Some("réécriture forcée de l'historique distant")
            }
            _ => {}
        }
        if segment.arguments.iter().any(|argument| is_private_key(argument)) {
            return Some("accès à une clé privée");
        }
    }
    None
}

/// The content of a credential file (`.env`, `.npmrc`, `*.pem`…) is about to
/// reach the model. Writing one, or saving it in a checkpoint, does not count.
fn reads_credentials(request: &AccessRequest, analysis: &CommandAnalysis) -> bool {
    match request.kind {
        AccessKind::Read | AccessKind::Search => {
            request.sensitive
                && !request.tool.starts_with("checkpoint")
                && !request.target_text().split(", ").all(is_template)
        }
        AccessKind::Execute => {
            analysis.has(Finding::SensitiveRead)
                && !analysis.segments.iter().flat_map(|segment| &segment.arguments).any(|argument| is_template(argument))
        }
        _ => false,
    }
}

/// `.env.example` and its kin hold names, not secrets.
fn is_template(path: &str) -> bool {
    let path = path.trim_matches(['"', '\'']).to_ascii_lowercase();
    [".example", ".sample", ".template", ".dist"].iter().any(|end| path.ends_with(end))
}

/// Private keys and cloud credentials: what a leaked transcript must never hold.
fn is_private_key(target: &str) -> bool {
    let target = target.to_ascii_lowercase().replace('\\', "/");
    [".ssh/", "id_rsa", "id_ed25519", "id_ecdsa", ".aws/", ".gnupg/", ".azure/", ".kube/config"]
        .iter()
        .any(|marker| target.contains(marker))
}

/// A drive root, a system folder, a whole user profile or one of its personal
/// folders (Desktop, Documents…). Project sub-folders are never critical.
fn is_critical_path(raw: &str) -> bool {
    const PERSONAL: &[&str] = &[
        "desktop", "bureau", "documents", "downloads", "téléchargements", "pictures", "images",
        "music", "musique", "videos", "vidéos", "onedrive",
    ];
    const SYSTEM: &[&str] = &[
        "windows", "program files", "program files (x86)", "programdata", "etc", "usr", "bin",
        "sbin", "boot", "lib", "lib64", "var", "opt", "system", "library", "applications", "root",
    ];
    const HOMES: &[&str] = &[
        "~", "$home", "${home}", "%userprofile%", "$env:userprofile", "%homepath%",
        "%systemroot%", "$env:systemroot", "%windir%", "$env:windir", "%programfiles%",
        "$env:programfiles", "..", "../..",
    ];
    let original = raw.trim().trim_matches(['"', '\'']).to_ascii_lowercase().replace('\\', "/");
    if original.is_empty() || original.starts_with('-') || original == "*" || original.starts_with("./") {
        return false;
    }
    let mut path = original.clone();
    loop {
        let trimmed = path.trim_end_matches('*').trim_end_matches('/').to_owned();
        if trimmed == path {
            break;
        }
        path = trimmed;
    }
    if path.is_empty() {
        return original.starts_with('/');
    }
    if HOMES.contains(&path.as_str()) {
        return true;
    }
    for home in ["~/", "$home/", "${home}/", "%userprofile%/", "$env:userprofile/"] {
        if let Some(rest) = path.strip_prefix(home) {
            return PERSONAL.contains(&rest);
        }
    }
    let bytes = path.as_bytes();
    let parts: Vec<&str> = if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        path[2..].trim_start_matches('/').split('/').filter(|part| !part.is_empty()).collect()
    } else if let Some(rest) = path.strip_prefix('/') {
        let parts: Vec<&str> = rest.split('/').filter(|part| !part.is_empty()).collect();
        // Git Bash spells C:\ as /c.
        if parts.first().is_some_and(|drive| drive.len() == 1) {
            parts[1..].to_vec()
        } else {
            parts
        }
    } else {
        return false;
    };
    match parts.as_slice() {
        [] => true,
        [first, ..] if SYSTEM.contains(first) => parts.len() <= 2 || *first == "windows",
        ["users" | "home"] | ["users" | "home", _] => true,
        ["users" | "home", _, folder] => PERSONAL.contains(folder),
        _ => false,
    }
}

/// Everything but looking: a new gesture is a change until proven otherwise.
fn computer_changes_the_desktop(target: &str) -> bool {
    !matches!(
        target,
        "observe" | "inspect" | "zoom" | "menus" | "wait" | "cursor_position"
    )
}

fn compile(pattern: &str) -> Option<GlobMatcher> {
    // `literal_separator` is what makes `src/*.js` mean "in src" rather than
    // "anywhere under src". Without it a rule scoped to one directory silently
    // covers the whole subtree, which is the wrong direction for a permission.
    globset::GlobBuilder::new(pattern)
        .literal_separator(true)
        .build()
        .ok()
        .map(|glob| glob.compile_matcher())
}

#[cfg(test)]
mod tests;
