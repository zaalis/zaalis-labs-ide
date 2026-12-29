//! What a parent tells a sub-agent that is already working.
//!
//! A message joins the conversation between two model rounds, never in the
//! middle of a tool call. The box closes in the same step as the last look
//! into it: a message is either read by the sub-agent or refused to the parent.
use std::collections::HashMap;
use std::sync::Mutex;
use zaalis_core::{AgentId, Result, ZaalisError};

pub(crate) const MAX_CHARS: usize = 8_000;
const MAX_WAITING: usize = 16;

#[derive(Debug)]
enum Letterbox {
    Open(Vec<String>),
    Closed,
}

#[derive(Debug, Default)]
pub(crate) struct Inbox {
    boxes: Mutex<HashMap<AgentId, Letterbox>>,
}

impl Inbox {
    fn boxes(&self) -> std::sync::MutexGuard<'_, HashMap<AgentId, Letterbox>> {
        self.boxes.lock().expect("inbox lock poisoned")
    }

    /// The agent starts working. What was sent while it waited for its turn
    /// is kept. Closed again, whatever the way out, when the guard goes.
    pub fn open(&self, agent: &AgentId) -> OpenInbox<'_> {
        let mut boxes = self.boxes();
        if !matches!(boxes.get(agent), Some(Letterbox::Open(_))) {
            boxes.insert(agent.clone(), Letterbox::Open(Vec::new()));
        }
        OpenInbox { inbox: self, agent: agent.clone() }
    }

    /// Returns how many messages are waiting, this one included.
    pub fn send(&self, agent: &AgentId, text: &str) -> Result<usize> {
        let text = text.trim();
        if text.is_empty() || text.chars().count() > MAX_CHARS {
            return Err(ZaalisError::invalid(format!("message de 1 à {MAX_CHARS} caractères attendu")));
        }
        let mut boxes = self.boxes();
        match boxes.entry(agent.clone()).or_insert_with(|| Letterbox::Open(Vec::new())) {
            Letterbox::Closed => Err(ZaalisError::invalid(
                "ce sous-agent a terminé : lis son rapport, ou lances-en un autre",
            )),
            Letterbox::Open(waiting) if waiting.len() >= MAX_WAITING => {
                Err(ZaalisError::invalid("trop de messages attendent déjà ce sous-agent"))
            }
            Letterbox::Open(waiting) => {
                waiting.push(text.to_owned());
                Ok(waiting.len())
            }
        }
    }
}

#[derive(Debug)]
pub(crate) struct OpenInbox<'a> {
    inbox: &'a Inbox,
    agent: AgentId,
}

impl OpenInbox<'_> {
    pub fn read(&self) -> Option<String> {
        match self.inbox.boxes().get_mut(&self.agent) {
            Some(Letterbox::Open(waiting)) => prompt(std::mem::take(waiting)),
            _ => None,
        }
    }

    /// The agent is about to conclude: one last message, or no more at all.
    pub fn read_or_close(&self) -> Option<String> {
        let mut boxes = self.inbox.boxes();
        let last = match boxes.get_mut(&self.agent) {
            Some(Letterbox::Open(waiting)) => prompt(std::mem::take(waiting)),
            _ => None,
        };
        if last.is_none() {
            boxes.insert(self.agent.clone(), Letterbox::Closed);
        }
        last
    }
}

impl Drop for OpenInbox<'_> {
    fn drop(&mut self) {
        self.inbox.boxes().insert(self.agent.clone(), Letterbox::Closed);
    }
}

fn prompt(messages: Vec<String>) -> Option<String> {
    (!messages.is_empty()).then(|| {
        format!(
            "Message de l'agent qui t'a confié ce travail. Tiens-en compte et continue :\n{}",
            messages.join("\n\n")
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_is_read_once_or_refused_never_lost() {
        let inbox = Inbox::default();
        let agent = AgentId::from_raw("agt_child");
        // Sent before the sub-agent had its turn.
        assert_eq!(inbox.send(&agent, "d'abord").unwrap(), 1);
        let open = inbox.open(&agent);
        assert!(open.read().unwrap().ends_with("d'abord"));
        assert!(open.read().is_none());
        inbox.send(&agent, "ensuite").unwrap();
        assert!(open.read_or_close().unwrap().ends_with("ensuite"));
        assert!(open.read_or_close().is_none());
        assert!(inbox.send(&agent, "trop tard").is_err());
        drop(open);
        // The same agent resumed.
        let open = inbox.open(&agent);
        inbox.send(&agent, "reprise").unwrap();
        assert!(open.read().is_some());
        drop(open);
        assert!(inbox.send(&agent, "échec ou annulation").is_err());
    }

    #[test]
    fn messages_are_bounded() {
        let inbox = Inbox::default();
        let agent = AgentId::from_raw("agt_child");
        assert!(inbox.send(&agent, "  ").is_err());
        assert!(inbox.send(&agent, &"é".repeat(MAX_CHARS + 1)).is_err());
        for _ in 0..MAX_WAITING {
            inbox.send(&agent, "suite").unwrap();
        }
        assert!(inbox.send(&agent, "de trop").is_err());
    }
}
