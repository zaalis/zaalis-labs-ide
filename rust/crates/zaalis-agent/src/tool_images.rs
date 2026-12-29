//! Images returned by tools: taken out of the results and handed to the model
//! as vision attachments, within per-call and per-round limits.

use zaalis_protocol::ToolOutcome;
use zaalis_providers::Message;

pub(crate) const COMPUTER_CAPTURE_PROMPT: &str =
    "[Capture actuelle du bureau — utilise cette image pour poursuivre le contrôle.]";
/// Label of the vision message carrying images that tools other than the
/// desktop capture returned (a Blender render, an image file that was read…).
pub(crate) const TOOL_IMAGES_PROMPT_PREFIX: &str = "[Images renvoyées par les outils";
/// Images one tool call may hand to the model, and one round in total: enough
/// for "before / after" or a few views, bounded so a request stays affordable.
pub(crate) const MAX_IMAGES_PER_CALL: usize = 4;
pub(crate) const MAX_IMAGES_PER_ROUND: usize = 8;

/// Takes the images out of a tool result so they reach the model as vision
/// attachments rather than as base64 text. Two shapes are understood:
///   - `images: [{mime, data}]`, the IDE's own tools (desktop capture, read);
///   - MCP content items `{type:"image", data, mimeType}`, which any MCP
///     server may return; each is replaced by a short text placeholder.
pub(crate) fn detach_tool_images(outcome: &mut ToolOutcome) -> Vec<zaalis_providers::ImagePart> {
    let ToolOutcome::Ok { result, .. } = outcome else {
        return Vec::new();
    };
    let Some(object) = result.as_object_mut() else {
        return Vec::new();
    };
    let mut detached = Vec::new();
    if let Some(images) = object
        .remove("images")
        .and_then(|value| value.as_array().cloned())
    {
        detached.extend(images.iter().filter_map(|image| {
            image_part(image.get("mime")?.as_str()?, image.get("data")?.as_str()?)
        }));
        detached.truncate(MAX_IMAGES_PER_CALL);
    }
    if let Some(content) = object
        .get_mut("content")
        .and_then(serde_json::Value::as_array_mut)
    {
        for item in content.iter_mut() {
            if item.get("type").and_then(serde_json::Value::as_str) != Some("image") {
                continue;
            }
            let part = item
                .get("mimeType")
                .or_else(|| item.get("mime"))
                .and_then(serde_json::Value::as_str)
                .zip(item.get("data").and_then(serde_json::Value::as_str))
                .and_then(|(mime, data)| image_part(mime, data));
            let placeholder = match part {
                Some(part) if detached.len() < MAX_IMAGES_PER_CALL => {
                    detached.push(part);
                    format!("[image {} jointe au message suivant]", detached.len())
                }
                Some(_) => "[image non transmise : trop d’images pour un seul appel]".to_owned(),
                None => "[image illisible ignorée]".to_owned(),
            };
            *item = serde_json::json!({ "type": "text", "text": placeholder });
        }
    }
    if !detached.is_empty() {
        object.insert("capture_attached".into(), serde_json::Value::Bool(true));
        object.insert(
            "images_attached".into(),
            serde_json::Value::from(detached.len()),
        );
    }
    detached
}

/// A malformed or unexpectedly enormous reply must never be replayed into a
/// provider request.
pub(crate) fn image_part(mime: &str, data: &str) -> Option<zaalis_providers::ImagePart> {
    if !mime.starts_with("image/") || mime.len() > 64 || data.is_empty() || data.len() > 12_000_000
    {
        return None;
    }
    Some(zaalis_providers::ImagePart {
        mime: mime.into(),
        data: data.into(),
    })
}

/// The vision message for this round's images, labelled with where they come
/// from. A desktop capture alone keeps the wording the desktop mode expects.
pub(crate) fn tool_images_message(
    round_images: Vec<(String, Vec<zaalis_providers::ImagePart>)>,
) -> Option<Message> {
    let mut sources = Vec::new();
    let mut images = Vec::new();
    for (tool, list) in round_images {
        let room = MAX_IMAGES_PER_ROUND.saturating_sub(images.len());
        if room == 0 {
            break;
        }
        let taken = list.len().min(room);
        sources.push((tool, taken));
        images.extend(list.into_iter().take(taken));
    }
    if images.is_empty() {
        return None;
    }
    let text = if sources.len() == 1 && sources[0].0 == "computer" && images.len() == 1 {
        COMPUTER_CAPTURE_PROMPT.to_owned()
    } else {
        let listed = sources
            .iter()
            .map(|(tool, count)| format!("{tool} ({count})"))
            .collect::<Vec<_>>()
            .join(", ");
        format!("{TOOL_IMAGES_PROMPT_PREFIX} de ce tour : {listed} — examine-les pour poursuivre la tâche.]")
    };
    Some(Message::User { text, images })
}

pub(crate) fn is_tool_images_message(message: &Message) -> bool {
    matches!(message, Message::User { text, images }
        if !images.is_empty()
            && (text == COMPUTER_CAPTURE_PROMPT || text.starts_with(TOOL_IMAGES_PROMPT_PREFIX)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn computer_capture_is_an_attachment_not_tool_result_text() {
        let screenshot = "a".repeat(2_700_000);
        let mut outcome = ToolOutcome::Ok {
            summary: "computer observe".into(),
            result: json!({
                "name": "computer",
                "text": "Capture d’écran actuelle fournie au modèle.",
                "images": [{ "mime": "image/png", "data": screenshot }]
            }),
            duration_ms: 1,
        };

        let images = detach_tool_images(&mut outcome);

        assert_eq!(images.len(), 1);
        assert_eq!(images[0].data.len(), 2_700_000);
        let encoded = serde_json::to_string(&outcome).expect("outcome serializes");
        assert!(!encoded.contains("aaaa"));
        assert_eq!(outcome_result(&outcome)["capture_attached"], true);
        assert_eq!(outcome_result(&outcome)["images_attached"], 1);
    }

    #[test]
    fn mcp_image_content_becomes_attachments_with_text_placeholders() {
        let item = |data: &str| json!({ "type": "image", "mimeType": "image/png", "data": data });
        let mut outcome = ToolOutcome::Ok {
            summary: "MCP blender.viewport_screenshot".into(),
            result: json!({
                "content": [
                    { "type": "text", "text": "Vue 3D" },
                    item("one"), item("two"), item("three"), item("four"), item("five"),
                    { "type": "image", "mimeType": "text/html", "data": "<script>" },
                ],
                "isError": false
            }),
            duration_ms: 1,
        };

        let images = detach_tool_images(&mut outcome);

        assert_eq!(
            images
                .iter()
                .map(|image| image.data.as_str())
                .collect::<Vec<_>>(),
            ["one", "two", "three", "four"]
        );
        let result = outcome_result(&outcome);
        let content = result["content"].as_array().unwrap();
        assert_eq!(content[0]["text"], "Vue 3D");
        assert_eq!(
            content[1],
            json!({ "type": "text", "text": "[image 1 jointe au message suivant]" })
        );
        assert_eq!(
            content[5]["text"],
            "[image non transmise : trop d’images pour un seul appel]"
        );
        assert_eq!(content[6]["text"], "[image illisible ignorée]");
        assert!(content.iter().all(|item| item["type"] == "text"));
        assert_eq!(result["images_attached"], 4);
    }

    #[test]
    fn a_round_of_images_is_one_labelled_vision_message() {
        let part = |data: &str| zaalis_providers::ImagePart {
            mime: "image/png".into(),
            data: data.into(),
        };
        assert!(tool_images_message(Vec::new()).is_none());
        let desktop = tool_images_message(vec![("computer".into(), vec![part("d")])]).unwrap();
        assert!(
            matches!(&desktop, Message::User { text, images } if text == COMPUTER_CAPTURE_PROMPT && images.len() == 1)
        );
        let mixed = tool_images_message(vec![
            ("computer".into(), vec![part("d")]),
            (
                "mcp".into(),
                (0..10).map(|i| part(&i.to_string())).collect(),
            ),
        ])
        .unwrap();
        let Message::User { text, images } = &mixed else {
            panic!("user message")
        };
        assert!(text.starts_with(TOOL_IMAGES_PROMPT_PREFIX));
        assert!(text.contains("computer (1), mcp (7)"));
        assert_eq!(images.len(), MAX_IMAGES_PER_ROUND);
        assert!(is_tool_images_message(&mixed) && is_tool_images_message(&desktop));
        assert!(!is_tool_images_message(&Message::user(
            "[Images renvoyées par les outils, sans image]"
        )));
    }

    fn outcome_result(outcome: &ToolOutcome) -> &serde_json::Value {
        match outcome {
            ToolOutcome::Ok { result, .. } => result,
            _ => panic!("expected successful tool outcome"),
        }
    }
}
