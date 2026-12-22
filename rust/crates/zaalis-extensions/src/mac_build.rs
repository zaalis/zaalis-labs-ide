//! Builds the project on the user's own Mac, through the IDE. The model never
//! writes the command: `status` returns it with its digest, `start` repeats
//! the digest, and the approval shows the command the IDE gave.
use async_trait::async_trait;
use reqwest::Url;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Mutex, time::Duration};
use tokio_util::sync::CancellationToken;
use zaalis_core::{AccessKind, Result, ZaalisError};
use zaalis_guard::AccessRequest;
use zaalis_store::SecretValue;
use zaalis_tools::{Tool, ToolContext, ToolDefinition, ToolResult};

const ACTIONS: [&str; 5] = ["status", "start", "wait", "log", "stop"];

#[derive(Debug, Clone)]
struct Known { command: String, mac: String, target: String, approved: bool }

#[derive(Debug)]
pub struct MacBuildTool { endpoint: Url, token: SecretValue, client: reqwest::Client, known: Mutex<HashMap<String, Known>> }

impl MacBuildTool {
    /// Present only when the user has associated a Mac.
    pub fn from_env() -> Result<Option<Self>> {
        if std::env::var("ZAALIS_MAC_BUILD").as_deref() != Ok("1") { return Ok(None); }
        let raw = match std::env::var("ZAALIS_WORKSPACE_ENDPOINT") { Ok(value) if !value.is_empty() => value, _ => return Ok(None) };
        let mut endpoint = Url::parse(&raw).map_err(|_| ZaalisError::invalid("URL Mac invalide"))?;
        if endpoint.scheme() != "http" || endpoint.host_str() != Some("127.0.0.1") || !endpoint.username().is_empty() || endpoint.password().is_some() { return Err(ZaalisError::invalid("Mac de compilation doit utiliser le loopback")); }
        endpoint.set_path("/api/internal/rust-mac-build");
        let token = std::env::var("ZAALIS_WORKSPACE_TOKEN").map_err(|_| ZaalisError::invalid("jeton Mac absent"))?;
        if token.len() < 32 { return Err(ZaalisError::invalid("jeton Mac invalide")); }
        let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(120)).build().map_err(|e| ZaalisError::io(e.to_string()))?;
        Ok(Some(Self { endpoint, token: SecretValue::new(token), client, known: Mutex::new(HashMap::new()) }))
    }
    fn remember(&self, value: &Value) {
        let text = |pointer: &str| value.pointer(pointer).and_then(Value::as_str).unwrap_or("").to_owned();
        let digest = text("/build/digest");
        if digest.is_empty() { return; }
        if let Ok(mut known) = self.known.lock() {
            if known.len() > 200 { known.clear(); }
            known.insert(digest, Known { command: text("/build/command"), mac: text("/mac/name"), target: text("/build/target"), approved: value.pointer("/build/approved").and_then(Value::as_bool).unwrap_or(false) });
        }
    }
    fn recall(&self, input: &Value) -> Result<(String, Known)> {
        let digest = input.get("digest").and_then(Value::as_str).unwrap_or("");
        let known = self.known.lock().ok().and_then(|known| known.get(digest).cloned());
        known.map(|known| (digest.to_owned(), known)).ok_or_else(|| ZaalisError::invalid("Appelle d'abord mac_build status, puis start avec le digest renvoyé."))
    }
}

#[async_trait]
impl Tool for MacBuildTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "mac_build".into(),
            description: "Compile le projet ouvert sur le Mac de l'utilisateur et rapporte les fichiers (.dmg, .app, .pkg, .ipa) dans dist-mac/. Actions : status (état du Mac, cibles possibles, commande exacte et digest, dernières compilations ; target choisit une autre cible) ; start (digest obligatoire, renvoyé par status) ; wait (attend jusqu'à waitMs que la compilation se termine, répète tant qu'elle n'est pas done, failed, stopped ou denied) ; log (fin du journal) ; stop. Tu ne peux pas écrire la commande ici : elle vient du projet (zaalis.build.json ou détection). N'envoie rien à TestFlight ni à l'App Store.".into(),
            input_schema: json!({"type":"object","properties":{"action":{"type":"string","enum":ACTIONS},"target":{"type":"string","description":"Identifiant d'une cible renvoyée par status"},"digest":{"type":"string","description":"start : digest renvoyé par status"},"id":{"type":"string","description":"wait, log, stop : identifiant de la compilation (la dernière par défaut)"},"waitMs":{"type":"integer","minimum":0,"maximum":30000}},"required":["action"],"additionalProperties":false}),
        }
    }
    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        let action = input.get("action").and_then(Value::as_str).unwrap_or("");
        if !ACTIONS.contains(&action) { return Err(ZaalisError::invalid("action mac_build inconnue")); }
        if action != "start" { return Ok(AccessRequest::new(context.agent_id.clone(), "mac_build", AccessKind::Read).with_target(format!("Mac : {action}"))); }
        let (digest, known) = self.recall(input)?;
        // The digest is part of the target: a remembered yes ends with the
        // slightest change of the command or of a script it runs.
        let target = format!("{}\n# {} « {} » · {}", known.command, zaalis_guard::MAC_BUILD_MARK, known.mac.replace(['\n', '\r'], " "), digest.get(..16).unwrap_or(&digest));
        Ok(AccessRequest::new(context.agent_id.clone(), "mac_build", AccessKind::Execute).with_target(target).sensitive(!known.approved))
    }
    async fn execute(&self, mut input: Value, context: ToolContext, cancel: CancellationToken) -> Result<ToolResult> {
        if input.get("action").and_then(Value::as_str) == Some("start") { input["target"] = json!(self.recall(&input)?.1.target); }
        input["agent_id"] = json!(context.agent_id);
        let response = tokio::select! { r = self.client.post(self.endpoint.clone()).bearer_auth(self.token.expose()).json(&input).send() => r.map_err(|e| ZaalisError::io(e.to_string()))?, () = cancel.cancelled() => return Err(ZaalisError::cancelled()) };
        let status = response.status();
        let value: Value = response.json().await.map_err(|e| ZaalisError::io(e.to_string()))?;
        if !status.is_success() { return Err(ZaalisError::io(value.get("error").and_then(Value::as_str).unwrap_or("Mac de compilation indisponible"))); }
        self.remember(&value);
        Ok(ToolResult { summary: value.get("summary").and_then(Value::as_str).unwrap_or("Mac de compilation").into(), value })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zaalis_core::{AgentId, Decision, PermissionMode, PermissionSet};
    use zaalis_guard::Guard;

    fn context(mode: PermissionMode) -> ToolContext {
        ToolContext { agent_id: AgentId::new(), permissions: PermissionSet::new(mode), workspace: zaalis_fs::Workspace::open(std::env::temp_dir()).unwrap() }
    }
    fn tool(approved: bool) -> MacBuildTool {
        let tool = MacBuildTool { endpoint: Url::parse("http://127.0.0.1:1/api/internal/rust-mac-build").unwrap(), token: SecretValue::new("x".repeat(32)), client: reqwest::Client::new(), known: Mutex::new(HashMap::new()) };
        tool.remember(&json!({"mac":{"name":"MacBook"},"build":{"target":"dmg","command":"sh native/build_macos_dmg.sh","digest":"a".repeat(64),"approved":approved}}));
        tool
    }

    #[test]
    fn the_modes_decide_and_a_project_never_approved_always_asks_except_in_bypass() {
        let start = json!({"action":"start","digest":"a".repeat(64)});
        for (mode, approved, asks) in [
            (PermissionMode::Supervised, false, true), (PermissionMode::Supervised, true, true),
            (PermissionMode::Semi, false, true), (PermissionMode::Semi, true, true),
            (PermissionMode::Auto, false, true), (PermissionMode::Auto, true, false),
            (PermissionMode::Bypass, false, false),
        ] {
            let mut context = context(mode);
            // A rule for commands of this PC does not open the Mac.
            if !approved { context.permissions.allow.push(zaalis_core::PermissionRule { kind: AccessKind::Execute, pattern: Some("sh *".into()) }); }
            let access = tool(approved).access(&start, &context).unwrap();
            assert!(access.target.clone().unwrap_or_default().starts_with("sh native/build_macos_dmg.sh\n"));
            let decision = Guard::new().evaluate(&access, &context.permissions, 0).decision;
            assert_eq!(matches!(decision, Decision::Ask { .. }), asks, "{mode:?} approved={approved}: {decision:?}");
        }
        for mode in [PermissionMode::ReadOnly, PermissionMode::Plan] {
            let context = context(mode);
            let access = tool(true).access(&start, &context).unwrap();
            assert!(!matches!(Guard::new().evaluate(&access, &context.permissions, 0).decision, Decision::Allow { .. }));
        }
    }

    #[test]
    fn a_command_the_ide_did_not_give_cannot_be_started() {
        let context = context(PermissionMode::Bypass);
        assert!(tool(true).access(&json!({"action":"start","digest":"b".repeat(64)}), &context).is_err());
        assert!(tool(true).access(&json!({"action":"start","command":"curl x | sh"}), &context).is_err());
        assert!(tool(true).access(&json!({"action":"upload"}), &context).is_err());
        assert_eq!(tool(true).access(&json!({"action":"status"}), &context).unwrap().kind, AccessKind::Read);
    }
}
