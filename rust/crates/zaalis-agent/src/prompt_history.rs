//! Request-only encoding. Checkpoints, events and native call IDs stay intact.
use serde_json::Value;
use std::collections::HashMap;
use zaalis_providers::Message;

pub(crate) fn render(history: &[Message]) -> Vec<Message> {
    let mut seen = HashMap::new();
    let mut messages = history.to_vec();
    for (index, message) in messages.iter_mut().enumerate() {
        let Message::Tool {
            content,
            is_error: false,
            name,
            ..
        } = message
        else {
            continue;
        };
        let Message::Tool {
            content: original,
            name: tool,
            ..
        } = &history[index]
        else {
            continue;
        };
        // Compare the exact serialized ToolOutcome, ignoring only its final
        // runtime field. Show the current latency even on a repeated result.
        if original.len() >= 512 && original.starts_with(r#"{"status":"ok","#) {
            if let Some((payload, time)) = original.rsplit_once(r#","duration_ms":"#) {
                if let Some(ms) = time.strip_suffix('}').and_then(|s| s.parse::<u64>().ok()) {
                    if let Some(first) = seen.get(&(tool, payload)) {
                        *content = format!("[Résultat identique à T{first} ; durée {ms} ms]");
                        continue;
                    }
                    seen.insert((tool, payload), index);
                    *content = format!("[T{index}] ");
                    if name == "read" {
                        if let Some(short) = numbered_lines(original) {
                            content.push_str(&short);
                            continue;
                        }
                    }
                    content.push_str(original);
                }
            }
        }
    }
    messages
}

fn numbered_lines(original: &str) -> Option<String> {
    let mut outcome: Value = serde_json::from_str(original).ok()?;
    let result = outcome.get_mut("result")?;
    let files = if result.is_array() {
        result
    } else {
        result.get_mut("files")?
    };
    for file in files.as_array_mut()? {
        file.get("path")?.as_str()?;
        for line in file.get_mut("lines")?.as_array_mut()? {
            // Keep clipped lines and future formats in full.
            if line.as_object()?.len() == 2 {
                *line = Value::String(format!(
                    "{}:{}",
                    line.get("number")?.as_u64()?,
                    line.get("text")?.as_str()?
                ));
            }
        }
    }
    let short = outcome.to_string();
    (short.len() < original.len()).then_some(short)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use zaalis_protocol::ToolOutcome;

    fn read(id: &str, duration_ms: u64, marker: &str) -> Message {
        let mut lines: Vec<_> = (1..=160)
            .map(|number| json!({"number":number,"text":format!("const v{number} = {number};")}))
            .collect();
        lines[76]["text"] = json!(marker);
        lines[159]["clipped"] = json!(true);
        let outcome = ToolOutcome::Ok {
            summary: "lecture".into(),
            result: json!([{"path":"test.js","lines":lines,"truncated":true,"next_offset":161}]),
            duration_ms,
        };
        Message::Tool {
            call_id: id.into(),
            name: "read".into(),
            content: serde_json::to_string(&outcome).unwrap(),
            is_error: false,
        }
    }

    fn body(message: &Message) -> &str {
        let Message::Tool { content, .. } = message else {
            panic!()
        };
        content
    }

    #[test]
    fn exact_replays_only_and_no_dangling_references() {
        let history = vec![
            read("a", 1, "clé Ω"),
            read("b", 2, "clé Ω"),
            read("c", 3, "clé B"),
        ];
        let view = render(&history);
        assert!(body(&view[0]).contains("77:clé Ω"));
        assert!(body(&view[0]).contains(r#""clipped":true"#));
        assert!(body(&view[0]).contains(r#""next_offset":161"#));
        assert!(body(&view[1]).contains("identique à T0"));
        assert!(body(&view[1]).contains("2 ms"));
        assert!(matches!(&view[1],Message::Tool{call_id,..} if call_id=="b"));
        assert!(body(&view[2]).contains("77:clé B"));
        assert!(body(&render(&history[1..])[0]).contains("77:clé Ω"));
        assert_eq!(history[1], read("b", 2, "clé Ω"));
        assert!(crate::context::estimate(&view) < crate::context::estimate(&history) / 2);
    }

    #[test]
    fn errors_and_unrelated_messages_stay_intact() {
        let mut failed = read("error", 1, "a");
        if let Message::Tool { is_error, .. } = &mut failed {
            *is_error = true;
        }
        let history = vec![
            Message::user("question"),
            Message::assistant("réponse"),
            failed.clone(),
            failed,
        ];
        assert_eq!(render(&history), history);
    }
}
