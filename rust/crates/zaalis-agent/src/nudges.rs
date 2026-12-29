//! What keeps a turn going the right way: reminders sent to a model that
//! stopped early, repeats the same failure or wrote an unreadable call, and
//! the desktop-mode instructions.

use zaalis_protocol::ToolOutcome;

/// The same tool failing with the same error this many times in a row ends
/// the turn: past that point the model is looping, not making progress.
pub(crate) const MAX_REPEATED_TOOL_FAILURES: u32 = 3;
pub(crate) const REPEATED_FAILURE_HINT: &str = "Cet appel a déjà échoué avec la même erreur. Ne le renvoie pas tel quel : corrige les arguments selon le schéma, utilise un autre outil, ou explique le blocage à l'utilisateur.";

/// Consecutive identical failures of one tool, whatever the arguments: a
/// model that varies only an objective text is still repeating one mistake.
#[derive(Debug, Default)]
pub(crate) struct FailureStreak {
    key: Option<(String, String)>,
    count: u32,
}

impl FailureStreak {
    /// Record one outcome and return how many times in a row it has failed
    /// the same way (0 after a success or a different error).
    pub(crate) fn observe(&mut self, tool: &str, outcome: &ToolOutcome) -> u32 {
        let error = match outcome {
            ToolOutcome::Error { message, .. } => message.clone(),
            ToolOutcome::Denied { reason, .. } => reason.clone(),
            _ => {
                *self = Self::default();
                return 0;
            }
        };
        let key = (tool.to_owned(), error);
        if self.key.as_ref() == Some(&key) {
            self.count = self.count.saturating_add(1);
        } else {
            self.key = Some(key);
            self.count = 1;
        }
        self.count
    }
}
/// Relaunches, in a row and without any tool call in between, of a model that
/// stopped while its todo list still had open items. Past that, the model is
/// telling us it is done or blocked: the turn ends normally.
pub(crate) const MAX_TODO_NUDGES_IN_A_ROW: u32 = 2;
/// Total relaunches for open todos in one turn: a long task gets many, a model
/// that keeps a stale list forever cannot loop until the safety ceiling.
pub(crate) const MAX_TODO_NUDGES: u32 = 40;

/// The reminder sent when the model stops with work left on its own list.
pub(crate) fn todo_continue_prompt(open: &[String]) -> String {
    let shown: Vec<String> = open.iter().take(8).map(|item| format!("- {item}")).collect();
    let more = open.len().saturating_sub(shown.len());
    format!(
        "Ta liste de travail contient encore {} étape(s) non terminée(s) :\n{}{}\nContinue le travail maintenant avec les outils, sans redemander de confirmation. Si une étape est réellement terminée, marque-la completed avec todo ; si elle est impossible ou bloquée, retire-la de la liste et explique pourquoi dans ta réponse finale.",
        open.len(),
        shown.join("\n"),
        if more > 0 { format!("\n… et {more} autre(s)") } else { String::new() }
    )
}

/// The open items of a todo tool result (anything not completed).
pub(crate) fn open_todo_items(outcome: &ToolOutcome) -> Option<Vec<String>> {
    let ToolOutcome::Ok { result, .. } = outcome else { return None };
    let items = result.as_array()?;
    Some(
        items
            .iter()
            .filter(|item| item.get("status").and_then(serde_json::Value::as_str) != Some("completed"))
            .filter_map(|item| item.get("text").and_then(serde_json::Value::as_str))
            .map(str::to_owned)
            .collect(),
    )
}

/// Same reminder as ACTION_NUDGE, for a model that calls tools natively.
pub(crate) const NATIVE_ACTION_NUDGE: &str = "Tu as annoncé une action sans l'exécuter. Si un outil est nécessaire, appelle-le maintenant ; sinon donne directement ta réponse finale.";
pub(crate) const ACTION_NUDGE: &str = "Tu as annoncé une action sans l'exécuter. Si un outil est nécessaire, réponds maintenant par son appel JSON {\"tool_call\":{\"name\":\"…\",\"arguments\":{…}}} et rien après ; sinon donne directement ta réponse finale.";

/// The instruction sent back when a call under the fallback protocol could
/// not be read. It names the defect, since a small model fixes what it is told.
pub(crate) fn tool_repair_prompt(reason: &str) -> String {
    format!(
        "Ton appel d'outil n'a pas été exécuté : {reason}. Réessaie en terminant ta réponse par UN SEUL objet JSON valide, sans rien écrire après :\n{{\"tool_call\":{{\"name\":\"<nom>\",\"arguments\":{{ ... }}}}}}\nSi aucun outil n'est nécessaire, réponds directement en texte."
    )
}

/// Whether a short answer ends by announcing an action it never performed
/// ("Commençons par lister le dossier."). Small local models without native
/// tools often stop there; only then is the model reminded to act.
pub(crate) fn announces_pending_action(text: &str) -> bool {
    let text = text.trim();
    if text.is_empty() || text.chars().count() > 600 {
        return false;
    }
    let last = text
        .rsplit("\n\n")
        .next()
        .unwrap_or(text)
        .to_lowercase();
    const ANNOUNCES: [&str; 12] = [
        "je vais", "je commence", "commençons", "commencons", "laisse-moi", "laissez-moi",
        "je m'apprête", "d'abord", "let me", "i'll", "i will", "first,",
    ];
    const ACTIONS: [&str; 30] = [
        "lister", "lire", "analyser", "explorer", "examiner", "afficher", "vérifier", "verifier",
        "rechercher", "chercher", "ouvrir", "exécuter", "executer", "lancer", "regarder",
        "consulter", "parcourir", "inspecter", "créer", "modifier", "list", "read", "check",
        "look", "open", "run", "search", "explore", "inspect", "create",
    ];
    ANNOUNCES.iter().any(|phrase| last.contains(phrase))
        && ACTIONS.iter().any(|verb| last.contains(verb))
}

/// The desktop-mode instructions, naming the tools the turn actually has.
pub(crate) fn desktop_mode_prompt(tools: &[zaalis_tools::ToolDefinition]) -> String {
    let has = |name: &str| tools.iter().any(|tool| tool.name == name);
    let mut prompt = String::from("\n\nMODE CONTRÔLE DU BUREAU : tu pilotes le PC avec computer ET tu gardes tous tes autres outils");
    let others: Vec<&str> = [
        ("run", "run (commandes)"),
        ("process", "process (tâches de fond)"),
        ("read", "fichiers (read/write/edit)"),
        ("browser", "browser"),
        ("web_search", "web_search/web_fetch"),
        ("workspace", "workspace (projet, GitHub)"),
        ("mcp", "mcp, mcp_resources"),
        ("skill", "skill"),
        ("spawn_agent", "sous-agents"),
    ]
    .iter()
    .filter(|(name, _)| has(name))
    .map(|(_, label)| *label)
    .collect();
    if !others.is_empty() {
        prompt.push_str(" : ");
        prompt.push_str(&others.join(", "));
    }
    prompt.push_str(". Choisis le chemin le plus sûr : une commande, un fichier, une API ou un serveur MCP (Blender par exemple) bat une suite de clics ; garde computer pour ce qui n’existe qu’à l’écran. ");
    prompt.push_str("Gestes de computer : click/double_click/triple_click (sélectionner une ligne), mouse_down/mouse_up (glisser précis, sélection longue), hold_key (maintenir une touche N secondes), cursor_position, clipboard_read/clipboard_write (coller un long texte, récupérer un texte copié), zoom (agrandir une zone pour lire un petit texte), batch (jusqu’à 40 gestes en un appel). ");
    prompt.push_str("Va vite : prévois toute la suite et envoie-la en un batch, avec element (identifiant ou nom) pour les contrôles ; un batch rend la fenêtre obtenue, n’ajoute pas d’inspect derrière. Le verdict dit si l’écran a VRAIMENT changé : fie-toi à lui. Pas de longue réflexion entre deux gestes simples. Termine dès que le résultat demandé est confirmé.");
    prompt
}
