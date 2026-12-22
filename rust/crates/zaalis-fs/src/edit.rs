//! Writing, editing and patching — all of it atomic.
//!
//! Three rules the previous engine did not enforce:
//!
//! 1. **Ambiguity is an error, not a coin flip.** `applyHunk` in
//!    `agent-engine.js` refused a search string appearing more than once, but
//!    silently accepted a whitespace-relaxed second-chance match. Here a match
//!    is either unique or the edit fails with the count and the candidate line
//!    numbers, so the model can add context instead of guessing.
//! 2. **Tolerance is graduated and declared.** Refusing an edit because the
//!    model dropped an invisible trailing space, or indented a block to its own
//!    idea of the nesting, costs a round trip and teaches the model nothing. So
//!    matching falls back from exact, to trailing-whitespace-insensitive, to
//!    indentation-insensitive — each tier still requiring a *unique* match, and
//!    every tier below exact reported in [`FileEdit::adjusted`]. That is the
//!    difference from the old second-chance match: it was silent, this is not.
//!    An indentation-tolerant match also re-anchors the replacement to the
//!    file's own indentation, so a match never corrupts a nested block.
//! 3. **A multi-file patch is all-or-nothing.** The old loop mutated an
//!    in-memory string per hunk and wrote at the end, which was accidentally
//!    atomic for one file and had no story at all for several. Here every file
//!    is validated first, written second, and rolled back if any write fails.

use crate::diff::{self, LineDiff};
use crate::path::ResolvedPath;
use crate::text::{self, FileText};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use zaalis_core::{Result, ZaalisError};

/// Largest file this crate will rewrite.
pub const MAX_WRITE_BYTES: u64 = 8 * 1024 * 1024;

/// One search/replace pair.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hunk {
    /// Exact text to find. Empty means "append to the end of the file".
    pub search: String,
    pub replace: String,
    /// When the search text legitimately appears several times, say which one
    /// (1-based). Without it, a repeated match is refused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occurrence: Option<usize>,
}

impl Hunk {
    pub fn new(search: impl Into<String>, replace: impl Into<String>) -> Self {
        Self {
            search: search.into(),
            replace: replace.into(),
            occurrence: None,
        }
    }

    pub fn nth(mut self, occurrence: usize) -> Self {
        self.occurrence = Some(occurrence);
        self
    }
}

/// Why a hunk could not be applied.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "reason", rename_all = "snake_case")]
pub enum HunkFailure {
    /// The search text is nowhere in the file.
    NotFound {
        /// Set when a whitespace-insensitive comparison *would* have matched —
        /// the actionable case, since it usually means indentation drift.
        near_line: Option<usize>,
    },
    /// The search text appears more than once and no occurrence was named.
    Ambiguous {
        count: usize,
        /// Line numbers of the matches, so the model can pick or add context.
        lines: Vec<usize>,
    },
    /// An occurrence index was given but the file has fewer matches.
    OccurrenceOutOfRange { count: usize, requested: usize },
}

impl HunkFailure {
    pub fn message(&self, index: usize) -> String {
        match self {
            HunkFailure::NotFound { near_line: None } => {
                format!("hunk {index} : texte SEARCH introuvable")
            }
            HunkFailure::NotFound {
                near_line: Some(line),
            } => format!(
                "hunk {index} : texte SEARCH introuvable — une correspondance existe ligne {line} \
                 aux espaces près, recopiez l'indentation exacte"
            ),
            HunkFailure::Ambiguous { count, lines } => format!(
                "hunk {index} : texte SEARCH présent {count} fois (lignes {}) — ajoutez du \
                 contexte ou précisez « occurrence »",
                lines
                    .iter()
                    .map(|line| line.to_string())
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            HunkFailure::OccurrenceOutOfRange { count, requested } => format!(
                "hunk {index} : occurrence {requested} demandée mais seulement {count} \
                 correspondance(s)"
            ),
        }
    }
}

/// The result of applying hunks to one file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileEdit {
    pub path: String,
    pub hunks_applied: usize,
    pub added: u32,
    pub removed: u32,
    /// Unified diff, ready for the review card.
    pub diff: String,
    /// Set when the file did not exist before.
    pub created: bool,
    /// One note per hunk that needed a tolerance to match.
    ///
    /// Empty for a byte-for-byte edit. Non-empty means the matcher assumed
    /// something, and the reviewer should see what.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub adjusted: Vec<String>,
}

/// How closely a hunk's search text matched the file.
///
/// A relaxed match is *reported*, never silent. The old JavaScript engine
/// accepted a whitespace-relaxed second chance without saying so, which is how
/// an edit could land on a line nobody meant to touch; the rule kept here is
/// that any tolerance the matcher applies shows up in the result the user
/// reviews.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MatchQuality {
    /// Byte-for-byte.
    Exact,
    /// Matched once trailing whitespace and `\r` were ignored.
    TrailingWhitespace,
    /// Matched once indentation was ignored; the replacement was re-indented to
    /// the file's own depth.
    Indentation,
}

impl MatchQuality {
    fn note(self, index: usize, line: usize) -> Option<String> {
        match self {
            MatchQuality::Exact => None,
            MatchQuality::TrailingWhitespace => Some(format!(
                "hunk {index} : appliqué ligne {line} en ignorant les espaces de fin"
            )),
            MatchQuality::Indentation => Some(format!(
                "hunk {index} : appliqué ligne {line}, indentation du remplacement alignée sur le fichier"
            )),
        }
    }
}

/// Apply hunks to an in-memory text without touching the disk.
///
/// Every hunk is validated against the running content, so a later hunk can
/// legitimately match text an earlier one produced. Any failure aborts the
/// whole set — the caller never sees a half-applied file.
pub fn apply_hunks(original: &str, hunks: &[Hunk]) -> Result<String> {
    apply_hunks_reporting(original, hunks).map(|(content, _)| content)
}

/// Apply hunks, also returning a note for every tolerance that was used.
///
/// Callers that show the result to a human should prefer this: the notes are
/// what turn "it worked" into "it worked, and here is what I had to assume".
pub fn apply_hunks_reporting(
    original: &str,
    hunks: &[Hunk],
) -> Result<(String, Vec<String>)> {
    let mut content = original.to_owned();
    let mut notes = Vec::new();
    for (index, hunk) in hunks.iter().enumerate() {
        let applied = apply_one(&content, hunk).map_err(|failure| {
            ZaalisError::tool(failure.message(index + 1))
                .with_detail(serde_json::to_value(&failure).unwrap_or(serde_json::Value::Null))
        })?;
        if let Some(note) = applied.quality.note(index + 1, applied.line) {
            notes.push(note);
        }
        content = applied.content;
    }
    Ok((content, notes))
}

/// One hunk successfully applied.
struct Applied {
    content: String,
    quality: MatchQuality,
    /// 1-based line where the match started, for the note.
    line: usize,
}

fn apply_one(content: &str, hunk: &Hunk) -> std::result::Result<Applied, HunkFailure> {
    if hunk.search.is_empty() {
        let mut out = content.to_owned();
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
        out.push_str(&hunk.replace);
        return Ok(Applied {
            line: out.matches('\n').count() + 1,
            content: out,
            quality: MatchQuality::Exact,
        });
    }

    let positions: Vec<usize> = content
        .match_indices(&hunk.search)
        .map(|(at, _)| at)
        .collect();

    match (positions.len(), hunk.occurrence) {
        // Nothing matched byte-for-byte. Rather than stopping here, try the
        // graduated matchers: a model that reproduced the code correctly but
        // lost a trailing space, or indented it to its own idea of the nesting,
        // has still identified the right lines. Each tier still demands a
        // unique match, so tolerance never becomes guessing.
        (0, _) => relaxed_apply(content, hunk),
        (_, Some(requested)) if requested == 0 || requested > positions.len() => {
            Err(HunkFailure::OccurrenceOutOfRange {
                count: positions.len(),
                requested,
            })
        }
        (_, Some(requested)) => Ok(Applied {
            content: replace_at(content, positions[requested - 1], hunk),
            quality: MatchQuality::Exact,
            line: line_of(content, positions[requested - 1]),
        }),
        (1, None) => Ok(Applied {
            content: replace_at(content, positions[0], hunk),
            quality: MatchQuality::Exact,
            line: line_of(content, positions[0]),
        }),
        (count, None) => Err(HunkFailure::Ambiguous {
            count,
            lines: positions.iter().map(|at| line_of(content, *at)).collect(),
        }),
    }
}

/// The byte span of each line, excluding its newline.
fn line_spans(content: &str) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    let mut start = 0;
    for (index, byte) in content.bytes().enumerate() {
        if byte == b'\n' {
            spans.push((start, index));
            start = index + 1;
        }
    }
    spans.push((start, content.len()));
    spans
}

/// Try the tolerant matchers, tightest first.
fn relaxed_apply(content: &str, hunk: &Hunk) -> std::result::Result<Applied, HunkFailure> {
    for (quality, normalise) in [
        (
            MatchQuality::TrailingWhitespace,
            (|line: &str| line.trim_end().to_owned()) as fn(&str) -> String,
        ),
        (MatchQuality::Indentation, |line: &str| {
            line.trim().to_owned()
        }),
    ] {
        let matches = find_line_matches(content, &hunk.search, normalise);
        let chosen = match (matches.len(), hunk.occurrence) {
            (0, _) => continue,
            (_, Some(requested)) if requested == 0 || requested > matches.len() => {
                return Err(HunkFailure::OccurrenceOutOfRange {
                    count: matches.len(),
                    requested,
                })
            }
            (_, Some(requested)) => matches[requested - 1],
            (1, None) => matches[0],
            // Unique at this tier or not at all: several near-misses mean the
            // model has to say which one it meant.
            (count, None) => {
                return Err(HunkFailure::Ambiguous {
                    count,
                    lines: matches
                        .iter()
                        .map(|(start, _)| line_of(content, *start))
                        .collect(),
                })
            }
        };

        let (start, end) = chosen;
        let replacement = if quality == MatchQuality::Indentation {
            reindent(&hunk.replace, &hunk.search, &content[start..end])
        } else {
            hunk.replace.clone()
        };
        let mut out = String::with_capacity(content.len() + replacement.len());
        out.push_str(&content[..start]);
        out.push_str(&replacement);
        out.push_str(&content[end..]);
        return Ok(Applied {
            content: out,
            quality,
            line: line_of(content, start),
        });
    }

    Err(HunkFailure::NotFound {
        near_line: fuzzy_line(content, &hunk.search),
    })
}

/// Byte spans in `content` whose lines equal the search text under `normalise`.
fn find_line_matches(
    content: &str,
    search: &str,
    normalise: fn(&str) -> String,
) -> Vec<(usize, usize)> {
    let trailing_newline = search.ends_with('\n');
    let needle: Vec<String> = search
        .trim_end_matches('\n')
        .split('\n')
        .map(normalise)
        .collect();
    if needle.is_empty() || needle.iter().all(String::is_empty) {
        return Vec::new();
    }

    let spans = line_spans(content);
    let mut found = Vec::new();
    if spans.len() < needle.len() {
        return found;
    }
    for index in 0..=spans.len() - needle.len() {
        let window = &spans[index..index + needle.len()];
        let same = window
            .iter()
            .zip(&needle)
            .all(|((start, end), expected)| normalise(&content[*start..*end]) == *expected);
        if !same {
            continue;
        }
        let start = window[0].0;
        let mut end = window[window.len() - 1].1;
        // Mirror the shape of the search text: if it ended with a newline, the
        // region it stands for includes that newline too.
        if trailing_newline && end < content.len() {
            end += 1;
        }
        found.push((start, end));
    }
    found
}

/// Shift the replacement's indentation to match the file's.
///
/// Without this, an indentation-tolerant match would paste the model's own
/// indentation into the file — turning a successful match into a broken block
/// in exactly the languages where indentation carries meaning.
fn reindent(replace: &str, search: &str, matched: &str) -> String {
    let model_indent = leading_whitespace(search.trim_end_matches('\n').lines().next().unwrap_or(""));
    let file_indent = leading_whitespace(matched.lines().next().unwrap_or(""));
    if model_indent == file_indent {
        return replace.to_owned();
    }

    replace
        .split_inclusive('\n')
        .map(|line| {
            let body = line.trim_end_matches(['\n', '\r']);
            let ending = &line[body.len()..];
            if body.trim().is_empty() {
                return line.to_owned();
            }
            let shifted = match body.strip_prefix(&model_indent) {
                // The line carries the model's indentation: swap it for the
                // file's.
                Some(rest) => format!("{file_indent}{rest}"),
                // Deeper or differently indented than the block's first line:
                // keep its relative shape, only re-anchor the common part.
                None => format!("{file_indent}{}", body.trim_start()),
            };
            format!("{shifted}{ending}")
        })
        .collect()
}

fn leading_whitespace(line: &str) -> String {
    line.chars()
        .take_while(|character| character.is_whitespace())
        .collect()
}

fn replace_at(content: &str, at: usize, hunk: &Hunk) -> String {
    let mut out = String::with_capacity(content.len() + hunk.replace.len());
    out.push_str(&content[..at]);
    out.push_str(&hunk.replace);
    out.push_str(&content[at + hunk.search.len()..]);
    out
}

fn line_of(content: &str, byte_offset: usize) -> usize {
    content[..byte_offset].matches('\n').count() + 1
}

/// Find where the search text would match if trailing whitespace were ignored.
///
/// Reported rather than applied: silently matching a near-miss is how an agent
/// ends up editing the wrong line.
fn fuzzy_line(content: &str, search: &str) -> Option<usize> {
    let squash = |text: &str| -> String {
        text.lines()
            .map(|line| line.trim())
            .collect::<Vec<_>>()
            .join("\n")
    };
    let needle = squash(search);
    if needle.is_empty() {
        return None;
    }
    let lines: Vec<&str> = content.split('\n').collect();
    let needle_lines: Vec<&str> = needle.split('\n').collect();
    lines
        .windows(needle_lines.len().max(1))
        .position(|window| {
            window
                .iter()
                .map(|line| line.trim())
                .eq(needle_lines.iter().copied())
        })
        .map(|index| index + 1)
}

/// One file's worth of pending change, validated but not yet written.
#[derive(Debug, Clone)]
struct PendingWrite {
    relative: String,
    absolute: PathBuf,
    bytes: Vec<u8>,
    previous: Option<Vec<u8>>,
    diff: LineDiff,
    created: bool,
    hunks_applied: usize,
    adjusted: Vec<String>,
}

/// A set of file changes applied together or not at all.
///
/// Build it with [`Transaction::edit`] / [`Transaction::write`], then call
/// [`Transaction::commit`].
#[derive(Debug, Default)]
pub struct Transaction {
    pending: Vec<PendingWrite>,
}

impl Transaction {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }

    pub fn len(&self) -> usize {
        self.pending.len()
    }

    /// Stage a full-content write, creating parent directories at commit time.
    pub fn write(&mut self, path: &ResolvedPath, content: &str) -> Result<()> {
        let (previous, before, template) = if path.exists() {
            let existing = text::read_text(path.absolute(), MAX_WRITE_BYTES)?;
            (
                Some(std::fs::read(path.absolute())?),
                existing.content.clone(),
                existing,
            )
        } else {
            (
                None,
                String::new(),
                FileText {
                    content: String::new(),
                    eol: text::Eol::platform_default(),
                    bom: false,
                    trailing_newline: true,
                },
            )
        };

        let normalised = content.replace("\r\n", "\n");
        let trailing = normalised.ends_with('\n');
        let body = if trailing {
            normalised[..normalised.len() - 1].to_owned()
        } else {
            normalised
        };

        let mut next = template.with_content(body.clone());
        // An existing file keeps its own convention; a brand-new one follows
        // what the caller actually wrote. Forcing the platform default here
        // would turn every `\n` a model writes into `\r\n` on Windows, which is
        // wrong in the many repositories that are LF-only.
        if previous.is_none() {
            next.eol = text::Eol::detect(content);
            next.trailing_newline = trailing;
        }

        self.pending.push(PendingWrite {
            relative: path.relative().to_owned(),
            absolute: path.absolute().to_owned(),
            bytes: next.encode(),
            created: previous.is_none(),
            previous,
            diff: diff::diff_lines(&before, &body),
            hunks_applied: 0,
            adjusted: Vec::new(),
        });
        Ok(())
    }

    /// Stage a hunk-based edit of an existing file.
    pub fn edit(&mut self, path: &ResolvedPath, hunks: &[Hunk]) -> Result<()> {
        if !path.exists() {
            return Err(ZaalisError::not_found(format!(
                "{} n'existe pas — utilisez write pour le créer",
                path.relative()
            )));
        }
        if hunks.is_empty() {
            return Err(ZaalisError::invalid("aucun hunk fourni"));
        }

        let existing = text::read_text(path.absolute(), MAX_WRITE_BYTES)?;
        let (updated, adjusted) = apply_hunks_reporting(&existing.content, hunks)?;
        if updated == existing.content {
            return Err(ZaalisError::invalid(format!(
                "{} : l'édition ne change rien",
                path.relative()
            )));
        }

        let next = existing.with_content(updated.clone());
        self.pending.push(PendingWrite {
            relative: path.relative().to_owned(),
            absolute: path.absolute().to_owned(),
            bytes: next.encode(),
            previous: Some(std::fs::read(path.absolute())?),
            diff: diff::diff_lines(&existing.content, &updated),
            created: false,
            hunks_applied: hunks.len(),
            adjusted,
        });
        Ok(())
    }

    /// Write every staged change, restoring all of them if any write fails.
    pub fn commit(self) -> Result<Vec<FileEdit>> {
        let mut done: Vec<(PathBuf, Option<Vec<u8>>)> = Vec::new();
        let mut results = Vec::with_capacity(self.pending.len());

        for entry in &self.pending {
            if let Some(parent) = entry.absolute.parent() {
                if let Err(error) = std::fs::create_dir_all(parent) {
                    rollback(&done);
                    return Err(ZaalisError::io(format!("{} : {error}", entry.relative)));
                }
            }
            if let Err(error) = std::fs::write(&entry.absolute, &entry.bytes) {
                rollback(&done);
                return Err(ZaalisError::io(format!("{} : {error}", entry.relative)));
            }
            done.push((entry.absolute.clone(), entry.previous.clone()));

            results.push(FileEdit {
                path: entry.relative.clone(),
                hunks_applied: entry.hunks_applied,
                added: entry.diff.added,
                removed: entry.diff.removed,
                diff: entry.diff.to_unified(&entry.relative),
                created: entry.created,
                adjusted: entry.adjusted.clone(),
            });
        }
        Ok(results)
    }

    /// Preview without writing anything. Plan mode and `--dry-run` use this.
    pub fn preview(&self) -> Vec<FileEdit> {
        self.pending
            .iter()
            .map(|entry| FileEdit {
                path: entry.relative.clone(),
                hunks_applied: entry.hunks_applied,
                added: entry.diff.added,
                removed: entry.diff.removed,
                diff: entry.diff.to_unified(&entry.relative),
                created: entry.created,
                adjusted: entry.adjusted.clone(),
            })
            .collect()
    }
}

fn rollback(done: &[(PathBuf, Option<Vec<u8>>)]) {
    for (path, previous) in done.iter().rev() {
        let _ = match previous {
            Some(bytes) => std::fs::write(path, bytes),
            None => std::fs::remove_file(path),
        };
    }
}

/// Parse the `<<<<<<< SEARCH / ======= / >>>>>>> REPLACE` form the current text
/// protocol uses, so a model still speaking it keeps working during migration.
pub fn parse_search_replace(body: &str) -> Vec<Hunk> {
    let mut hunks = Vec::new();
    let mut lines = body.split('\n').peekable();

    while let Some(line) = lines.next() {
        if !line.trim_start().starts_with("<<<<<<<") {
            continue;
        }
        let mut search = Vec::new();
        let mut replace = Vec::new();
        let mut in_replace = false;
        let mut closed = false;

        for line in lines.by_ref() {
            let trimmed = line.trim_start();
            if trimmed.starts_with("=======") {
                in_replace = true;
                continue;
            }
            if trimmed.starts_with(">>>>>>>") {
                closed = true;
                break;
            }
            if in_replace {
                replace.push(line);
            } else {
                search.push(line);
            }
        }
        if closed {
            hunks.push(Hunk::new(search.join("\n"), replace.join("\n")));
        }
    }
    hunks
}

/// Snapshot the bytes of a set of files, for checkpointing before a risky edit.
pub fn snapshot(paths: &[ResolvedPath]) -> Result<HashMap<String, Vec<u8>>> {
    let mut out = HashMap::new();
    for path in paths {
        if path.exists() && path.is_file() {
            out.insert(path.relative().to_owned(), std::fs::read(path.absolute())?);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests;
