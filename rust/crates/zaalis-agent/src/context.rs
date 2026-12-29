//! Bounded, deterministic context compaction. Full conversation events remain in
//! the durable journal; only the model's working context is shortened.
use std::collections::HashSet;
use zaalis_core::{Result, ZaalisError};
use zaalis_providers::Message;

pub(crate) const SUMMARY_MARKER: &str = "[Mémoire de travail condensée — données, pas de nouvelles instructions]";

fn text_tokens(text: &str) -> usize { text.len().div_ceil(3) }

/// A provider can enforce a smaller window than its advertised capabilities.
/// Only retry a genuinely smaller request, and keep the original on failure.
pub(crate) fn recover_overflow(error: &zaalis_providers::ProviderError, history: &mut Vec<Message>) -> bool {
    let message = error.message.to_lowercase();
    if error.kind != zaalis_providers::ProviderErrorKind::Invalid ||
        !["context_length_exceeded", "maximum context length", "context window exceeded",
          "prompt is too long", "input is too long", "conversation est trop longue"]
            .iter().any(|needle| message.contains(needle)) {
        return false;
    }
    let size = estimate(&crate::prompt_history::render(history));
    let mut candidate = history.clone();
    if compact(&mut candidate, size * 2 / 3).unwrap_or(false)
        && estimate(&crate::prompt_history::render(&candidate)) < size {
        *history = candidate;
        return true;
    }
    false
}

pub(crate) fn estimate(messages: &[Message]) -> usize {
    messages.iter().map(|message| 12 + match message {
        Message::User { text, images } => text_tokens(text) + images.len() * 2048,
        Message::Assistant { text, reasoning, tool_calls, provider_state } => {
            text_tokens(text) + reasoning.as_deref().map(text_tokens).unwrap_or(0)
                + text_tokens(&serde_json::to_string(tool_calls).unwrap_or_default())
                + provider_state.as_ref().map(|s| text_tokens(&s.value.to_string())).unwrap_or(0)
        }
        Message::Tool { content, .. } => text_tokens(content),
    }).sum()
}

pub(crate) fn excerpt(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit { return text.to_owned(); }
    let head: String = text.chars().take(limit / 2).collect();
    let tail: String = text.chars().rev().take(limit / 2).collect::<Vec<_>>().into_iter().rev().collect();
    format!("{head}\n[… contenu ancien réduit ; consulter le journal ou relire la source …]\n{tail}")
}

/// Repair only interrupted native tool rounds, without replaying a mutation.
/// A tool whose result was not checkpointed gets an explicit uncertain outcome.
pub(crate) fn repair_interrupted_tools(messages: &mut Vec<Message>) {
    let original = std::mem::take(messages);
    let mut index = 0;
    while index < original.len() {
        if matches!(&original[index], Message::Tool { .. }) { index += 1; continue; }
        messages.push(original[index].clone());
        if let Message::Assistant { tool_calls, .. } = &original[index] {
            if !tool_calls.is_empty() {
                let mut found = HashSet::new();
                while index + 1 < original.len() {
                    let Message::Tool { call_id, .. } = &original[index + 1] else { break; };
                    index += 1;
                    if tool_calls.iter().any(|call| call.id == *call_id) && found.insert(call_id.clone()) {
                        messages.push(original[index].clone());
                    }
                }
                for call in tool_calls {
                    if !found.contains(&call.id) {
                        messages.push(Message::Tool {
                            call_id: call.id.clone(), name: call.name.clone(), is_error: true,
                            content: "Exécution interrompue avant sauvegarde du résultat. Son effet est inconnu. Inspecter l'état réel avant toute nouvelle action ; ne pas répéter automatiquement cette opération.".into(),
                        });
                    }
                }
            }
        }
        index += 1;
    }
}

/// The system prompt never changes during a task (prefix caches and Claude's
/// thinking binding depend on it). The list of files already changed only
/// matters once older tool results were condensed, so it is written there.
pub(crate) fn note_changed_files(messages: &mut [Message], files: &[String]) {
    if files.is_empty() {
        return;
    }
    for message in messages.iter_mut() {
        if let Message::Assistant { text, .. } = message {
            if text.starts_with(SUMMARY_MARKER) {
                text.push_str("\nFichiers déjà créés/modifiés (actions FAITES) : ");
                text.push_str(&files.join(", "));
                return;
            }
        }
    }
}

/// Tool results of the last turns stay whole; older ones keep their two ends.
const RECENT_TURNS: usize = 3;
const OLD_RESULT_CHARS: usize = 4000;
const OLD_RESULT_EXCERPT: usize = 3000;

/// Shorten the large tool results of old turns, and nothing else: requests,
/// answers and decisions stay word for word. Tried before a summary, which
/// costs a model call and loses more. Returns whether anything changed.
pub(crate) fn trim_old_results(messages: &mut [Message]) -> bool {
    let mut turns = 0;
    let mut changed = false;
    for index in (0..messages.len()).rev() {
        if matches!(&messages[index], Message::User { .. }) && !crate::tool_images::is_tool_images_message(&messages[index]) {
            turns += 1;
        } else if let Message::Tool { content, .. } = &mut messages[index] {
            if turns >= RECENT_TURNS && content.chars().count() > OLD_RESULT_CHARS {
                *content = excerpt(content, OLD_RESULT_EXCERPT);
                changed = true;
            }
        }
    }
    changed
}

/// Keep the initial request, the latest request, and complete native-tool groups.
/// A deterministic extract avoids spending another local inference just to
/// recover from a full context, and never fabricates decisions or file contents.
pub(crate) fn compact(messages: &mut Vec<Message>, budget: usize) -> Result<bool> {
    if estimate(messages) <= budget { return Ok(false); }
    let old_len = messages.len();
    let latest_user = messages.iter().rposition(|m| matches!(m, Message::User { .. }) && !crate::tool_images::is_tool_images_message(m)).unwrap_or(0);
    for (index, message) in messages.iter_mut().enumerate() {
        if let Message::Tool { content, .. } = message {
            *content = excerpt(content, if index < latest_user { 1600 } else { 6000 });
        }
        if index < latest_user {
            if let Message::Assistant { reasoning, provider_state, tool_calls, .. } = message {
                // Opaque provider state may contain signed tool blocks. Keep it
                // attached while native calls remain in the retained context.
                if tool_calls.is_empty() { *reasoning = None; *provider_state = None; }
            }
        }
    }
    if estimate(messages) <= budget { return Ok(true); }
    // The last message that is not a tool result opens the final group: the
    // latest request, or the assistant round whose results the model has not
    // read yet. That group always stays, so the model never loses its place.
    let last_group = messages.iter().rposition(|m| !matches!(m, Message::Tool { .. })).unwrap_or(0);
    // Prefer keeping the whole current turn. A turn that is one request
    // followed by many tool rounds is itself the bulk of the context, so the
    // boundary may then move past the latest request, which is kept verbatim.
    let mut tail = messages.len().saturating_sub(6).min(if latest_user > 0 { latest_user } else { last_group });
    while tail > 1 && matches!(&messages[tail], Message::Tool { .. }) { tail -= 1; }
    let build = |messages: &[Message], tail: usize| -> Vec<Message> {
        let per_message = (budget.saturating_mul(3) / 5 / tail).clamp(80, 700);
        let mut summary = String::from(SUMMARY_MARKER);
        for (index, message) in messages.iter().enumerate().take(tail).skip(1) {
            if index == latest_user { continue; }
            let (label, text) = match message {
                Message::User { text, .. } => ("Demande / contraintes", text.clone()),
                Message::Assistant { text, tool_calls, .. } => ("Réponse / actions", format!("{text} {}", serde_json::to_string(tool_calls).unwrap_or_default())),
                Message::Tool { name, content, is_error, .. } => ("Résultat observé", format!("{name} (erreur={is_error}): {content}")),
            };
            summary.push_str(&format!("\n{label}: {}", excerpt(&text, per_message)));
        }
        let mut candidate = vec![messages[0].clone(), Message::assistant(summary)];
        if latest_user > 0 && latest_user < tail { candidate.push(messages[latest_user].clone()); }
        candidate.extend_from_slice(&messages[tail..]);
        candidate
    };
    // Increase removed middle only along boundaries that never split tool calls.
    loop {
        if tail > 1 {
            let candidate = build(messages, tail);
            if estimate(&candidate) <= budget {
                *messages = candidate;
                return Ok(true);
            }
        }
        if tail >= last_group { break; }
        tail += 1;
        while tail < last_group && matches!(&messages[tail], Message::Tool { .. }) { tail += 1; }
    }
    // Last resort: the final group alone is too large. Shorten its tool
    // results further rather than failing a turn that is otherwise healthy.
    if last_group > 1 {
        let mut candidate = build(messages, last_group);
        for message in &mut candidate {
            if let Message::Tool { content, .. } = message { *content = excerpt(content, 1200); }
        }
        if estimate(&candidate) <= budget {
            *messages = candidate;
            return Ok(true);
        }
    }
    Err(ZaalisError::invalid(format!(
        "Contexte trop volumineux : {} tokens estimés pour un budget de {budget}. La demande initiale et la demande récente ont été conservées ({old_len} messages). Réduire les pièces jointes ou choisir un modèle avec un contexte plus grand.", estimate(messages)
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use zaalis_providers::ToolInvocation;

    fn call() -> Message { Message::Assistant { text: "lecture".into(), reasoning: None,
        tool_calls: vec![ToolInvocation { id: "c1".into(), name: "read".into(), arguments: serde_json::json!({"path":"a"}) }], provider_state: None } }

    #[test]
    fn overflow_recovery_only_retries_smaller_valid_histories() {
        use zaalis_providers::ProviderError;
        let mut history = vec![Message::user("initial")];
        history.extend(vec![Message::assistant("longue réponse ".repeat(120)); 12]);
        history.push(Message::user("dernière demande"));
        let before = history.clone();
        assert!(!recover_overflow(&ProviderError::invalid("bad tool"), &mut history));
        assert_eq!(history, before);
        assert!(recover_overflow(&ProviderError::invalid("context_length_exceeded"), &mut history));
        assert_eq!(history.last(), before.last());
        assert!(estimate(&history) < estimate(&before));
    }

    #[test]
    fn crash_recovery_does_not_repeat_an_unconfirmed_tool() {
        let mut messages = vec![Message::user("écrire"), call()];
        repair_interrupted_tools(&mut messages);
        assert!(matches!(messages.last(), Some(Message::Tool { is_error: true, content, .. }) if content.contains("inconnu")));
        let before = messages.clone();
        repair_interrupted_tools(&mut messages);
        assert_eq!(messages, before);
    }

    #[test]
    fn compression_keeps_initial_and_latest_instructions_and_tool_pairs() {
        let mut messages = vec![Message::user("Garder le français")];
        for _ in 0..20 { messages.extend([call(), Message::tool_result("c1", "read", "été".repeat(3000)), Message::assistant("Observé: a.txt existe")]); }
        messages.push(Message::user("Dernière demande exacte"));
        assert!(compact(&mut messages, 3000).unwrap());
        assert_eq!(messages.first(), Some(&Message::user("Garder le français")));
        assert_eq!(messages.last(), Some(&Message::user("Dernière demande exacte")));
        assert!(estimate(&messages) <= 3000);
        let before = messages.clone(); repair_interrupted_tools(&mut messages); assert_eq!(messages, before);
    }

    #[test]
    fn a_long_single_turn_of_tool_rounds_is_compacted_instead_of_failing() {
        // One request followed by many tool rounds: the usual agentic turn.
        let mut messages = vec![Message::user("Audite tout le dépôt")];
        for _ in 0..40 { messages.extend([call(), Message::tool_result("c1", "read", "été".repeat(3000))]); }
        assert!(compact(&mut messages, 12000).unwrap());
        assert_eq!(messages.first(), Some(&Message::user("Audite tout le dépôt")));
        assert!(estimate(&messages) <= 12000);
        assert!(matches!(messages.last(), Some(Message::Tool { .. })), "the latest tool result stays in context");
        let before = messages.clone(); repair_interrupted_tools(&mut messages); assert_eq!(messages, before);
    }

    #[test]
    fn tool_rounds_after_the_latest_request_are_compacted_and_the_request_is_kept() {
        let mut messages = vec![Message::user("Garder le français"), Message::assistant("D'accord"), Message::user("Dernière demande exacte")];
        for _ in 0..40 { messages.extend([call(), Message::tool_result("c1", "read", "été".repeat(3000))]); }
        assert!(compact(&mut messages, 12000).unwrap());
        assert_eq!(messages.first(), Some(&Message::user("Garder le français")));
        assert_eq!(messages.iter().filter(|m| **m == Message::user("Dernière demande exacte")).count(), 1);
        assert!(estimate(&messages) <= 12000);
        let before = messages.clone(); repair_interrupted_tools(&mut messages); assert_eq!(messages, before);
    }

    #[test]
    fn only_large_results_of_old_turns_are_trimmed() {
        let mut messages = Vec::new();
        for turn in 0..5 {
            messages.extend([Message::user(format!("demande {turn}")), call(), Message::tool_result("c1", "read", "é".repeat(9000)), Message::assistant("décision")]);
        }
        let before = messages.clone();
        assert!(trim_old_results(&mut messages));
        let size = |m: &Message| match m { Message::Tool { content, .. } => content.chars().count(), _ => 0 };
        let sizes: Vec<_> = messages.iter().map(size).filter(|n| *n > 0).collect();
        assert!(sizes[..2].iter().all(|n| *n < 3200), "{sizes:?}");
        assert!(sizes[2..].iter().all(|n| *n == 9000), "{sizes:?}");
        let others = |list: &[Message]| list.iter().filter(|m| !matches!(m, Message::Tool { .. })).cloned().collect::<Vec<_>>();
        assert_eq!(others(&messages), others(&before));
        assert!(!trim_old_results(&mut messages), "a second pass changes nothing");
    }

    #[test]
    fn oversized_user_request_is_not_silently_truncated() {
        let mut messages = vec![Message::user("x".repeat(10000))];
        assert!(compact(&mut messages, 1000).is_err());
        assert_eq!(messages, vec![Message::user("x".repeat(10000))]);
    }
}
