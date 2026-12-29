//! Keep an invariant first-round catalogue. An explicitly described tool
//! becomes native on the next round; dispatch always uses the live registry.
use std::collections::BTreeSet;
use zaalis_providers::{Message, ToolSpec};

const CORE: &[&str] = &[
    "read",
    "list",
    "glob",
    "grep",
    "edit",
    "write",
    "apply_patch",
    "run",
    "todo",
    "tool_search",
    "tool_describe",
    "tool_call",
    "request_user_input",
    "mcp",
    "workspace",
    "web_search",
    "web_fetch",
    "enter_plan_mode",
    "exit_plan_mode",
    "computer",
    "process",
];

// Compact registries (including the desktop-only runtime) keep all schemas.
// The threshold is independent of changes to the always-on list above.
const EAGER_LIMIT: usize = 24;

fn words_of(text: &str) -> BTreeSet<String> {
    // Recalled memories precede the request: not the user's words.
    let request = text.rsplit("DEMANDE ACTUELLE :").next().unwrap_or(text);
    request
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .take(512)
        .map(str::to_lowercase)
        .collect()
}

pub fn select(tools: &mut Vec<ToolSpec>, history: &[Message], system: &mut String) {
    if tools.len() <= EAGER_LIMIT
        || !["tool_search", "tool_describe", "tool_call"]
            .iter()
            .all(|n| tools.iter().any(|t| t.name == *n))
    {
        return;
    }
    let mut active = BTreeSet::new();
    // Given from the first round to the last, like the core ones.
    let mut chosen = BTreeSet::new();
    // Keep explicitly requested tools ready without paying an extra discovery
    // round. Every request counts, not only the latest: a tool that came and
    // went with the wording of each message would change the start of the
    // request, and the provider would read the whole conversation again
    // instead of serving it from its prompt cache.
    let mut requests = history.iter().filter_map(|m| match m {
        Message::User { text, .. } if !crate::tool_images::is_tool_images_message(m) => {
            Some(words_of(text))
        }
        _ => None,
    });
    let opening = requests.next().unwrap_or_default();
    let words: BTreeSet<_> = requests.flatten().chain(opening.iter().cloned()).collect();
    if [
        "agent",
        "agents",
        "subagent",
        "subagents",
        "fourmilière",
        "parallel",
        "parallèle",
        "délègue",
    ]
    .iter()
    .any(|w| words.contains(*w))
    {
        active.extend(["spawn_agents", "agent_wait", "agent_status"]);
    }
    // Asking the language server replaces several searches: worth its schema
    // only when the request is about the code's symbols. The first request
    // decides: later on, one discovery round costs less than a catalogue that
    // changes and makes the provider read the whole conversation again.
    if [
        "référence", "références", "définition", "symbole", "symboles", "renomme", "renommer",
        "refactorise", "refactoriser", "refactoring", "refactor", "rename", "reference", "references",
        "definition", "symbol", "symbols", "typescript", "diagnostics",
    ]
    .iter()
    .any(|w| opening.contains(*w))
    {
        chosen.insert("lsp");
    }
    if ["image", "images", "logo", "illustration", "illustrations", "picture"].iter().any(|w| opening.contains(*w)) {
        chosen.insert("image_generate");
    }
    if words.contains("arborescence") {
        active.insert("tree");
    }
    for message in history {
        if let Message::Assistant { tool_calls, .. } = message {
            for call in tool_calls {
                active.insert(call.name.as_str());
                if matches!(call.name.as_str(), "spawn_agent" | "spawn_agents") {
                    active.extend(["agent_wait", "agent_status", "agent_cancel", "agent_message"]);
                }
                if matches!(call.name.as_str(), "tool_describe" | "tool_call") {
                    if let Some(name) = call.arguments.get("name").and_then(|v| v.as_str()) {
                        active.insert(name);
                    }
                }
            }
        }
    }
    let mut deferred: Vec<_> = tools
        .iter()
        // Listed as "to load", a tool already given would be loaded again.
        .filter(|t| !CORE.contains(&t.name.as_str()) && !chosen.contains(t.name.as_str()))
        .map(|t| t.name.clone())
        .collect();
    if deferred.is_empty() {
        return;
    }
    deferred.sort();
    system.push_str("\nOutils supplémentaires disponibles : ");
    system.push_str(&deferred.join(", "));
    system.push_str(". Cherche avec tool_search, charge le schéma par tool_describe({name}), puis appelle directement ou par tool_call({name,arguments}).");
    tools.retain(|t| {
        CORE.contains(&t.name.as_str())
            || active.contains(t.name.as_str())
            || chosen.contains(t.name.as_str())
            || words.contains(&t.name)
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use zaalis_providers::ToolInvocation;
    #[test]
    fn only_the_first_request_decides_for_the_language_server() {
        let all: Vec<_> = CORE.iter().copied().chain(["lsp", "image_generate", "example", "tree"])
            .map(|name| ToolSpec { name: name.into(), description: name.into(), schema: serde_json::json!({"type":"object"}) })
            .collect();
        let offered = |requests: &[&str]| {
            let mut tools = all.clone();
            let history: Vec<_> = requests.iter().map(|text| Message::user(*text)).collect();
            let mut system = String::new();
            select(&mut tools, &history, &mut system);
            let given = tools.iter().any(|tool| tool.name == "lsp");
            assert!(!given || !system.contains("lsp") || requests.last().is_some_and(|text| text.contains("lsp")));
            given
        };
        assert!(offered(&["Trouve les références de total"]));
        assert!(offered(&["Trouve les références de total", "Merci"]));
        assert!(!offered(&["Corrige le test", "Trouve les références de total"]));
        // Named: always given.
        assert!(offered(&["Corrige le test", "utilise lsp"]));
    }
    #[test]
    fn every_deferred_tool_can_be_loaded_without_mutating_the_registry() {
        let all: Vec<_> = CORE
            .iter()
            .copied()
            .chain(["example", "agent_status", "tree", "lsp"])
            .map(|name| ToolSpec {
                name: name.into(),
                description: name.into(),
                schema: serde_json::json!({"type":"object"}),
            })
            .collect();
        let mut first = all.clone();
        let mut system = String::new();
        select(&mut first, &[], &mut system);
        assert_eq!(first.len(), CORE.len());
        let mut explicit = all.clone();
        select(
            &mut explicit,
            &[Message::user("Affiche l'arborescence via tree")],
            &mut String::new(),
        );
        assert!(explicit.iter().any(|t| t.name == "tree"));
        // The next request does not name it: the catalogue stays the same.
        let mut later = all.clone();
        select(
            &mut later,
            &[
                Message::user("Affiche l'arborescence via tree"),
                Message::assistant("fait"),
                Message::user("[{\"agent\":\"agt_1\"}]\nDEMANDE ACTUELLE :\nMerci, continue"),
            ],
            &mut String::new(),
        );
        assert_eq!(later, explicit);
        for name in ["example", "agent_status", "tree"] {
            assert!(system.contains(name));
            let mut next = all.clone();
            let mut prefix = String::new();
            let history = [Message::Assistant {
                text: String::new(),
                reasoning: None,
                provider_state: None,
                tool_calls: vec![ToolInvocation {
                    id: "1".into(),
                    name: "tool_describe".into(),
                    arguments: serde_json::json!({"name":name}),
                }],
            }];
            select(&mut next, &history, &mut prefix);
            assert!(next.iter().any(|t| t.name == name));
            assert_eq!(system, prefix);
        }
    }
}
