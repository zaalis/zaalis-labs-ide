//! Waiting for background processes instead of asking again and again.
//!
//! Every `poll` costs the model a whole round, and most of them learn nothing.
//! One wait returns when a process ends or prints the awaited line.

use crate::{ExecRuntime, ProcessPoll, ProcessSession};
use serde::Serialize;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use zaalis_core::{Result, ZaalisError};

const TICK: Duration = Duration::from_millis(100);
const DEFAULT_WAIT: Duration = Duration::from_secs(120);
const MAX_WAIT: Duration = Duration::from_secs(600);
pub const MAX_PROCESSES: usize = 16;
/// The end of an output says how it went. The whole of a long compilation
/// would cost tens of thousands of tokens at every step.
const TAIL_CHARS: usize = 6_000;

#[derive(Debug, Clone, Default)]
pub struct WaitOptions {
    pub process_ids: Vec<String>,
    /// Return once every process is over rather than the first one.
    pub all: bool,
    /// Regular expression looked for in what is printed and not read yet.
    pub until: Option<String>,
    pub timeout: Option<Duration>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitReason {
    Exited,
    Matched,
    TimedOut,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProcessWait {
    pub reason: WaitReason,
    /// The line that matched `until`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_process: Option<String>,
    pub waited_ms: u64,
    pub processes: Vec<ProcessPoll>,
}

impl ExecRuntime {
    pub async fn wait(&self, options: WaitOptions, cancel: CancellationToken) -> Result<ProcessWait> {
        let mut ids = options.process_ids;
        ids.sort();
        ids.dedup();
        if ids.is_empty() || ids.len() > MAX_PROCESSES {
            return Err(ZaalisError::invalid(format!("attendre 1 à {MAX_PROCESSES} processus")));
        }
        let until = options
            .until
            .as_deref()
            .filter(|pattern| !pattern.is_empty())
            .map(|pattern| {
                regex::RegexBuilder::new(pattern)
                    .size_limit(1 << 20)
                    .build()
                    .map_err(|error| ZaalisError::invalid(format!("until : expression invalide ({error})")))
            })
            .transpose()?;
        let mut sessions = Vec::with_capacity(ids.len());
        for id in &ids {
            sessions.push(self.session(id).await?);
        }
        let started = Instant::now();
        let deadline = started + options.timeout.unwrap_or(DEFAULT_WAIT).min(MAX_WAIT);
        let mut seen = vec![0_usize; sessions.len()];
        let (reason, matched) = loop {
            // Before looking at the output: what a process printed just before
            // ending is then searched too.
            let mut over = 0;
            for session in &sessions {
                over += usize::from(ended(session).await?);
            }
            if let Some(until) = &until {
                if let Some(found) = find(&sessions, &mut seen, until) {
                    break (WaitReason::Matched, Some(found));
                }
            }
            if over == sessions.len() || (over > 0 && !options.all) {
                break (WaitReason::Exited, None);
            }
            if Instant::now() >= deadline {
                break (WaitReason::TimedOut, None);
            }
            tokio::select! {
                () = cancel.cancelled() => return Err(ZaalisError::cancelled()),
                () = tokio::time::sleep_until(deadline.min(Instant::now() + TICK)) => {}
            }
        };
        let mut processes = Vec::with_capacity(ids.len());
        for id in &ids {
            let mut poll = self.poll(id).await?;
            poll.truncated |= keep_end(&mut poll.stdout) | keep_end(&mut poll.stderr);
            processes.push(poll);
        }
        Ok(ProcessWait {
            reason,
            matched_process: matched.as_ref().map(|(index, _)| ids[*index].clone()),
            matched: matched.map(|(_, line)| line),
            waited_ms: started.elapsed().as_millis() as u64,
            processes,
        })
    }
}

/// Over, and its last lines received.
async fn ended(session: &ProcessSession) -> Result<bool> {
    if session.child.lock().await.try_wait()?.is_none() {
        return Ok(false);
    }
    let readers = std::mem::take(&mut *session.readers.lock().expect("readers lock poisoned"));
    crate::join_readers(readers).await;
    Ok(true)
}

fn find(
    sessions: &[Arc<ProcessSession>],
    seen: &mut [usize],
    until: &regex::Regex,
) -> Option<(usize, String)> {
    for (index, session) in sessions.iter().enumerate() {
        let captured = session.captured.lock().expect("capture lock poisoned");
        let bytes = captured.unread_bytes();
        if bytes == seen[index] {
            continue;
        }
        seen[index] = bytes;
        let texts = captured.unread();
        drop(captured);
        let line = texts.iter().flat_map(|text| text.lines()).find(|line| until.is_match(line));
        if let Some(line) = line {
            let line: String = line.trim_end().chars().take(500).collect();
            return Some((index, zaalis_secrets::sanitize(&line).into_owned()));
        }
    }
    None
}

/// Keep the end, from the beginning of a line. True when something was cut.
fn keep_end(text: &mut String) -> bool {
    let count = text.chars().count();
    if count <= TAIL_CHARS {
        return false;
    }
    let from = text.char_indices().nth(count - TAIL_CHARS).map_or(0, |(at, _)| at);
    let from = text[from..].find('\n').map_or(from, |at| from + at + 1);
    *text = format!("[… début de la sortie retiré …]\n{}", &text[from..]);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runtime() -> (tempfile::TempDir, ExecRuntime) {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let runtime = ExecRuntime::new(dir.path()).expect("runtime");
        (dir, runtime)
    }

    fn later(text: &str) -> String {
        if cfg!(windows) {
            format!("ping -n 2 127.0.0.1 > nul & echo {text}& ping -n 20 127.0.0.1 > nul")
        } else {
            format!("sleep 1; echo {text}; sleep 20")
        }
    }

    fn short(text: &str) -> String {
        if cfg!(windows) { format!("ping -n 2 127.0.0.1 > nul & echo {text}") } else { format!("sleep 1; echo {text}") }
    }

    fn options(ids: &[&str]) -> WaitOptions {
        WaitOptions { process_ids: ids.iter().map(|id| (*id).to_owned()).collect(), ..WaitOptions::default() }
    }

    #[tokio::test]
    async fn one_wait_replaces_the_polls_until_the_awaited_line() {
        let (_dir, runtime) = runtime();
        let server = runtime.start(&later("Listening on 4000")).await.expect("start");
        let wait = runtime
            .wait(
                WaitOptions { until: Some(r"listening|Listening on \d+".into()), ..options(&[&server.process_id]) },
                CancellationToken::new(),
            )
            .await
            .expect("wait");
        assert_eq!(wait.reason, WaitReason::Matched);
        assert_eq!(wait.matched.as_deref(), Some("Listening on 4000"));
        assert_eq!(wait.matched_process.as_deref(), Some(server.process_id.as_str()));
        assert!(wait.processes[0].running, "a server keeps running");
        assert!(wait.processes[0].stdout.contains("Listening on 4000"));
        // Already read: the same line is not an event twice.
        let again = runtime
            .wait(
                WaitOptions {
                    until: Some("Listening".into()),
                    timeout: Some(Duration::from_millis(250)),
                    ..options(&[&server.process_id])
                },
                CancellationToken::new(),
            )
            .await
            .expect("wait");
        assert_eq!(again.reason, WaitReason::TimedOut);
        runtime.kill(&server.process_id).await.expect("kill");
    }

    #[tokio::test]
    async fn the_first_or_every_process_can_be_awaited() {
        let (_dir, runtime) = runtime();
        let quick = runtime.start(&short("fini")).await.expect("start");
        let slow = runtime.start(&later("rien")).await.expect("start");
        let ids = [quick.process_id.as_str(), slow.process_id.as_str()];
        let first = runtime.wait(options(&ids), CancellationToken::new()).await.expect("wait");
        assert_eq!(first.reason, WaitReason::Exited);
        let done = first.processes.iter().find(|p| p.process_id == quick.process_id).expect("quick");
        assert!(!done.running && done.exit_code == Some(0) && done.stdout.contains("fini"));
        assert!(first.processes.iter().any(|p| p.process_id == slow.process_id && p.running));
        let every = runtime
            .wait(
                WaitOptions { all: true, timeout: Some(Duration::from_millis(200)), ..options(&ids) },
                CancellationToken::new(),
            )
            .await
            .expect("wait");
        assert_eq!(every.reason, WaitReason::TimedOut);
        runtime.kill(&slow.process_id).await.expect("kill");
    }

    #[tokio::test]
    async fn a_wait_stops_with_the_task_and_refuses_what_it_cannot_do() {
        let (_dir, runtime) = runtime();
        let slow = runtime.start(&later("rien")).await.expect("start");
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(runtime.wait(options(&[&slow.process_id]), cancel).await.is_err());
        let invalid = WaitOptions { until: Some("(".into()), ..options(&[&slow.process_id]) };
        assert!(runtime.wait(invalid, CancellationToken::new()).await.is_err());
        assert!(runtime.wait(options(&[]), CancellationToken::new()).await.is_err());
        assert!(runtime.wait(options(&["proc_inconnu"]), CancellationToken::new()).await.is_err());
        runtime.kill(&slow.process_id).await.expect("kill");
    }

    #[test]
    fn a_long_output_is_reduced_to_its_end() {
        let mut text: String = (0..5_000).map(|line| format!("ligne é {line}\n")).collect();
        assert!(keep_end(&mut text));
        assert!(text.ends_with("ligne é 4999\n") && text.chars().count() < TAIL_CHARS + 50);
        assert!(text.lines().nth(1).is_some_and(|line| line.starts_with("ligne é ")));
        let mut short = "court".to_owned();
        assert!(!keep_end(&mut short) && short == "court");
    }
}
