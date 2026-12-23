//! HTTP and stream plumbing shared by every wire-format adapter.

use crate::{ProviderError, ProviderErrorKind, ProviderStream, StopReason, TurnEvent};
use async_stream::stream;
use futures_util::StreamExt;
use reqwest::header::RETRY_AFTER;
use serde_json::Value;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

pub(crate) trait WireParser: Send + 'static {
    fn push_bytes(&mut self, chunk: &[u8]) -> Vec<TurnEvent>;
    fn finish(self) -> Vec<TurnEvent>;
    /// Whether the stream ended without the provider's end marker.
    fn truncated(&self) -> bool {
        false
    }
}

/// Silence long enough to call a stream dead. Reasoning models (grok-4,
/// o-series) can think for minutes before the first byte, so this is generous.
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(600);

pub(crate) fn client() -> Result<reqwest::Client, ProviderError> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|error| ProviderError::transient(error.to_string()))
}

pub(crate) async fn send(
    request: reqwest::RequestBuilder,
    cancel: &CancellationToken,
    local: bool,
) -> Result<reqwest::Response, ProviderError> {
    let response = tokio::select! {
        _ = cancel.cancelled() => {
            return Err(ProviderError::new(ProviderErrorKind::Cancelled, "requête annulée"));
        }
        response = request.send() => response.map_err(|error| classify_transport(error, local))?,
    };
    if response.status().is_success() {
        Ok(response)
    } else {
        Err(classify_response(response).await)
    }
}

pub(crate) fn stream_response<P>(
    response: reqwest::Response,
    cancel: CancellationToken,
    mut parser: P,
) -> ProviderStream
where
    P: WireParser,
{
    let mut bytes = response.bytes_stream();
    let output = stream! {
        loop {
            let next = tokio::select! {
                _ = cancel.cancelled() => {
                    yield TurnEvent::Completed { reason: StopReason::Cancelled };
                    return;
                }
                next = tokio::time::timeout(STREAM_IDLE_TIMEOUT, bytes.next()) => match next {
                    Ok(next) => next,
                    // A stalled connection would otherwise hang the task
                    // forever; a timeout is retried by the runtime.
                    Err(_) => {
                        yield TurnEvent::Failed { error: ProviderError::new(
                            ProviderErrorKind::Timeout,
                            "aucune donnée du fournisseur depuis 10 minutes",
                        ) };
                        return;
                    }
                },
            };
            match next {
                Some(Ok(chunk)) => {
                    for event in parser.push_bytes(&chunk) {
                        let terminal = matches!(event, TurnEvent::Failed { .. });
                        yield event;
                        if terminal {
                            return;
                        }
                    }
                }
                Some(Err(error)) => {
                    yield TurnEvent::Failed { error: classify_transport(error, false) };
                    return;
                }
                None => break,
            }
        }
        if parser.truncated() {
            // Retried by the runtime: tools only run once a round completes.
            yield TurnEvent::Failed { error: ProviderError::transient(
                "flux du fournisseur interrompu avant la fin de la réponse",
            ) };
            return;
        }
        for event in parser.finish() {
            yield event;
        }
    };
    Box::pin(output)
}

fn classify_transport(error: reqwest::Error, local: bool) -> ProviderError {
    let kind = if error.is_timeout() {
        ProviderErrorKind::Timeout
    } else if local && (error.is_connect() || error.is_request()) {
        ProviderErrorKind::Unavailable
    } else {
        ProviderErrorKind::Transient
    };
    ProviderError::new(kind, error.to_string())
}

async fn classify_response(response: reqwest::Response) -> ProviderError {
    let status = response.status();
    let retry_after_header_ms = response
        .headers()
        .get(RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .map(|seconds| seconds.saturating_mul(1_000));
    let body = response.text().await.unwrap_or_default();
    // Some OpenAI-compatible APIs (including hosted Kimi deployments) put
    // their cooldown only in the JSON message, e.g. "try again after 1
    // seconds", and omit Retry-After. Preserve that signal so the shared
    // provider pool waits instead of retrying in a tight burst.
    let retry_after_ms = retry_after_header_ms.or_else(|| retry_after_from_body(&body));
    let parsed = serde_json::from_str::<Value>(&body).ok();
    let message = parsed
        .as_ref()
        .and_then(|value| value.get("error"))
        .and_then(|error| error.get("message").or(Some(error)))
        .and_then(Value::as_str)
        .unwrap_or(body.as_str());
    let message = if message.is_empty() {
        format!("HTTP {}", status.as_u16())
    } else {
        message.chars().take(4_096).collect()
    };
    match status.as_u16() {
        401 | 403 => ProviderError::auth(message),
        404 => ProviderError::new(ProviderErrorKind::ModelUnavailable, message),
        408 => ProviderError::new(ProviderErrorKind::Timeout, message),
        429 => ProviderError::rate_limited(message, retry_after_ms),
        500..=599 => ProviderError::transient(message),
        _ => ProviderError::invalid(small_context(&message).unwrap_or(message)),
    }
}

/// The refusal of the local engine when the conversation does not fit, e.g.
/// "request (6876 tokens) exceeds the available context size (4096 tokens)".
fn small_context(message: &str) -> Option<String> {
    let (request, rest) = message.split_once("exceeds the available context size")?;
    let number = |text: &str| {
        text.split(|c: char| !c.is_ascii_digit())
            .find(|digits| !digits.is_empty())
            .map(str::to_owned)
    };
    let (needed, set) = (number(request)?, number(rest)?);
    Some(format!(
        "Le contexte réglé pour ce modèle local est trop petit : il faut {needed} tokens, il y en a {set}. Augmentez « Contexte GGUF par défaut » dans les paramètres (16384 conseillé, ou plus), ou commencez une nouvelle conversation."
    ))
}

fn retry_after_from_body(body: &str) -> Option<u64> {
    let lower = body.to_ascii_lowercase();
    // Only explicit cooldown phrases count, and the number must follow them
    // directly: a bare "after" would pick up any unrelated figure further in
    // the body (an error code, a token count) as a delay.
    for marker in ["try again after", "retry after", "try again in", "retry in"] {
        let Some(offset) = lower.find(marker) else {
            continue;
        };
        let tail = lower[offset + marker.len()..].trim_start();
        let number_len = tail
            .find(|character: char| !(character.is_ascii_digit() || character == '.'))
            .unwrap_or(tail.len());
        let Ok(value) = tail[..number_len].parse::<f64>() else {
            continue;
        };
        let unit = tail[number_len..].trim_start();
        let factor = if unit.starts_with("ms") || unit.starts_with("millisecond") {
            1.0
        } else if unit.starts_with("min") || unit.starts_with("m ") || unit == "m" {
            60_000.0
        } else {
            1_000.0
        };
        return Some((value * factor).ceil().min(u64::MAX as f64) as u64);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::{retry_after_from_body, small_context};

    #[test]
    fn a_context_too_small_is_explained_with_what_to_do() {
        let told = small_context("request (6876 tokens) exceeds the available context size (4096 tokens), try increasing it").expect("explained");
        assert!(told.contains("6876") && told.contains("4096") && told.contains("Contexte GGUF"));
        assert_eq!(small_context("temperature must be positive"), None);
    }

    #[test]
    fn reads_provider_cooldown_from_a_rate_limit_message() {
        assert_eq!(
            retry_after_from_body(
                "request reached organization max RPM: 3, please try again after 1 seconds"
            ),
            Some(1_000)
        );
        assert_eq!(retry_after_from_body("rate limit exceeded"), None);
        assert_eq!(
            retry_after_from_body("Please try again in 1.5s."),
            Some(1_500)
        );
        assert_eq!(retry_after_from_body("retry after 200ms"), Some(200));
        assert_eq!(retry_after_from_body("try again after 2 minutes"), Some(120_000));
        // An unrelated number later in the body is not a cooldown.
        assert_eq!(
            retry_after_from_body(r#"{"error":{"message":"quota resets after midnight","code":429}}"#),
            None
        );
    }
}
