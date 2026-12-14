use crate::session::SessionInner;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::RwLock;
use zaalis_core::{
    now_ms, AgentId, ArtifactRef, BoardPost, BoardPostId, MentionTarget, PostKind, Result,
    RosterName, TaskId, ThreadId, ZaalisError,
};
use zaalis_protocol::Event;

#[derive(Debug)]
pub struct SwarmBoard {
    posts: RwLock<Vec<BoardPost>>,
    next_seq: AtomicU64,
    cursors: RwLock<HashMap<AgentId, u64>>,
}

impl Default for SwarmBoard {
    fn default() -> Self {
        Self::new()
    }
}

impl SwarmBoard {
    pub fn new() -> Self {
        Self {
            posts: RwLock::new(Vec::new()),
            next_seq: AtomicU64::new(0),
            cursors: RwLock::new(HashMap::new()),
        }
    }

    pub async fn restore(&self, posts: Vec<BoardPost>, cursors: HashMap<AgentId, u64>) {
        let max_seq = posts.iter().map(|p| p.seq).max().unwrap_or(0);
        self.next_seq.store(max_seq, Ordering::SeqCst);
        *self.posts.write().await = posts;
        *self.cursors.write().await = cursors;
    }

    pub async fn post(
        &self,
        session: &SessionInner,
        author: RosterName,
        kind: PostKind,
        body: String,
        thread_id: Option<ThreadId>,
        task_id: Option<TaskId>,
        artifacts: Vec<ArtifactRef>,
        roster: &HashMap<RosterName, AgentId>,
    ) -> Result<BoardPost> {
        let trimmed = body.trim();
        if trimmed.is_empty() {
            return Err(ZaalisError::invalid("message du board vide"));
        }
        let mentions = parse_mentions(trimmed, roster);
        let seq = self.next_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let mut post = BoardPost {
            id: BoardPostId::new(),
            seq,
            author,
            kind,
            mentions,
            thread_id,
            task_id,
            body: trimmed.to_owned(),
            artifacts,
            ts_ms: now_ms(),
        };
        if let Some(store) = &session.config.usage_store {
            if let Ok(saved) = store.append_board_post(&session.config.session_id, &post) {
                post = saved;
                self.next_seq.fetch_max(post.seq, Ordering::SeqCst);
            }
        }
        self.posts.write().await.push(post.clone());
        session.events.emit(Event::BoardPosted { post: post.clone() });
        Ok(post)
    }

    pub async fn posts_after(&self, after_seq: u64) -> Vec<BoardPost> {
        self.posts
            .read()
            .await
            .iter()
            .filter(|post| post.seq > after_seq)
            .cloned()
            .collect()
    }

    pub fn last_seq(&self) -> u64 {
        self.next_seq.load(Ordering::SeqCst)
    }

    #[allow(dead_code)]
    pub async fn unread_for(&self, agent_id: &AgentId) -> Vec<BoardPost> {
        let cursor = self.cursors.read().await.get(agent_id).copied().unwrap_or(0);
        self.posts_after(cursor).await
    }

    pub async fn consume_unread_for(
        &self,
        agent_id: &AgentId,
        session: &SessionInner,
    ) -> Vec<BoardPost> {
        let cursor = self.cursors.read().await.get(agent_id).copied().unwrap_or(0);
        let unread = self.posts_after(cursor).await;
        if let Some(last) = unread.last() {
            self.cursors
                .write()
                .await
                .insert(agent_id.clone(), last.seq);
            if let Some(store) = &session.config.usage_store {
                let _ = store.set_agent_cursor(&session.config.session_id, agent_id, last.seq);
            }
        }
        unread
    }

    #[allow(dead_code)]
    pub async fn set_cursor(
        &self,
        agent_id: &AgentId,
        seq: u64,
        session: &SessionInner,
    ) {
        self.cursors.write().await.insert(agent_id.clone(), seq);
        if let Some(store) = &session.config.usage_store {
            let _ = store.set_agent_cursor(&session.config.session_id, agent_id, seq);
        }
    }
}

/// Extract `@name`, `@group` (prefix matching `<group>-*`), and `@all` targets
/// without misclassifying email addresses (`user@domain`).
pub fn parse_mentions(body: &str, roster: &HashMap<RosterName, AgentId>) -> Vec<MentionTarget> {
    let mut targets = Vec::new();
    let mut seen_members = HashSet::new();
    let mut seen_groups = HashSet::new();
    let mut saw_all = false;
    let bytes = body.as_bytes();
    let mut index = 0_usize;
    while index < bytes.len() {
        if bytes[index] == b'@' {
            let valid_boundary = index == 0
                || !(bytes[index - 1].is_ascii_alphanumeric()
                    || bytes[index - 1] == b'_'
                    || bytes[index - 1] == b'.');
            if valid_boundary {
                let start = index + 1;
                let mut end = start;
                while end < bytes.len()
                    && (bytes[end].is_ascii_lowercase()
                        || bytes[end].is_ascii_digit()
                        || bytes[end] == b'-'
                        || bytes[end] == b'_')
                {
                    end += 1;
                }
                if end > start && end - start <= 24 {
                    let token = &body[start..end];
                    if token == "all" {
                        if !saw_all {
                            saw_all = true;
                            targets.push(MentionTarget::All);
                        }
                    } else if let Ok(name) = RosterName::parse(token) {
                        if roster.contains_key(&name) {
                            if seen_members.insert(name.clone()) {
                                targets.push(MentionTarget::Member(name));
                            }
                        } else {
                            let prefix = format!("{token}-");
                            let has_group = roster.keys().any(|k| k.as_str().starts_with(&prefix));
                            if has_group && seen_groups.insert(token.to_owned()) {
                                targets.push(MentionTarget::Group(token.to_owned()));
                            } else if seen_members.insert(name.clone()) {
                                // Preserve explicit @member mention even if member joins right after.
                                targets.push(MentionTarget::Member(name));
                            }
                        }
                    }
                    index = end;
                    continue;
                }
            }
        }
        index += 1;
    }
    targets
}

/// Resolve recipients (`AgentId`s) for a board post, excluding its author.
pub fn resolve_recipients(
    post: &BoardPost,
    roster: &HashMap<RosterName, AgentId>,
) -> Vec<(RosterName, AgentId)> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for mention in &post.mentions {
        match mention {
            MentionTarget::All => {
                for (name, id) in roster {
                    if name != &post.author && seen.insert(id.clone()) {
                        out.push((name.clone(), id.clone()));
                    }
                }
            }
            MentionTarget::Member(name) => {
                if name != &post.author {
                    if let Some(id) = roster.get(name) {
                        if seen.insert(id.clone()) {
                            out.push((name.clone(), id.clone()));
                        }
                    }
                }
            }
            MentionTarget::Group(prefix) => {
                let needle = format!("{prefix}-");
                for (name, id) in roster {
                    if name != &post.author
                        && name.as_str().starts_with(&needle)
                        && seen.insert(id.clone())
                    {
                        out.push((name.clone(), id.clone()));
                    }
                }
            }
        }
    }
    out
}
