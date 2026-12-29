//! What a command printed: bounded, readable, and without secrets.

use std::collections::VecDeque;

/// Kept for each stream. The first lines say what ran, the last ones how it
/// ended: when a compilation prints megabytes, what goes is the middle.
const HEAD_BYTES: usize = 32 * 1024;
const TAIL_BYTES: usize = 96 * 1024;

#[derive(Debug, Default)]
struct Stream {
    head: Vec<u8>,
    tail: VecDeque<u8>,
    dropped: usize,
}

impl Stream {
    fn append(&mut self, bytes: &[u8]) {
        let first = if self.tail.is_empty() {
            bytes.len().min(HEAD_BYTES.saturating_sub(self.head.len()))
        } else {
            0
        };
        self.head.extend_from_slice(&bytes[..first]);
        self.tail.extend(&bytes[first..]);
        let excess = self.tail.len().saturating_sub(TAIL_BYTES);
        self.tail.drain(..excess);
        self.dropped += excess;
    }

    /// `last`: nothing more will come. Otherwise a character cut in two by the
    /// read is kept for the next time.
    fn take(&mut self, last: bool) -> String {
        let mut head = std::mem::take(&mut self.head);
        let mut tail: Vec<u8> = std::mem::take(&mut self.tail).into();
        let dropped = std::mem::take(&mut self.dropped);
        if dropped == 0 {
            head.append(&mut tail);
            if !last {
                let cut = head.len() - unfinished(&head);
                self.head = head.split_off(cut);
            }
            return decode(&head);
        }
        // Whole lines on both sides of the hole.
        let end = head.iter().rposition(|byte| *byte == b'\n').map_or(head.len(), |at| at + 1);
        let start = tail.iter().position(|byte| *byte == b'\n').map_or(0, |at| at + 1);
        let missing = dropped + (head.len() - end) + start;
        format!(
            "{}[… {missing} octets retirés au milieu ; pour tout lire, envoyer la sortie dans un fichier …]\n{}",
            decode(&head[..end]),
            decode(&tail[start..])
        )
    }
}

#[derive(Debug, Default)]
pub(crate) struct Captured {
    stdout: Stream,
    stderr: Stream,
    truncated: bool,
}

impl Captured {
    pub(crate) fn append(&mut self, stderr: bool, bytes: &[u8]) {
        let stream = if stderr { &mut self.stderr } else { &mut self.stdout };
        stream.append(bytes);
        self.truncated |= stream.dropped > 0;
    }

    /// What was printed since the last reading, left in place. Each stream is
    /// given apart: a line of one never continues a line of the other.
    pub(crate) fn unread(&self) -> [String; 2] {
        [&self.stdout, &self.stderr].map(|stream| {
            let mut text = decode(&stream.head);
            if stream.dropped > 0 {
                text.push('\n');
            }
            text.push_str(&decode(&stream.tail.iter().copied().collect::<Vec<_>>()));
            text
        })
    }

    /// Bytes received and not read yet: tells whether there is anything new.
    pub(crate) fn unread_bytes(&self) -> usize {
        [&self.stdout, &self.stderr]
            .iter()
            .map(|stream| stream.head.len() + stream.tail.len() + stream.dropped)
            .sum()
    }

    /// Hand the captured text out, with secrets masked.
    ///
    /// This is the single place every one-shot and background process output
    /// leaves the crate, so masking here covers the model, the transcript and
    /// the UI at once.
    pub(crate) fn drain(&mut self, last: bool) -> (String, String, bool) {
        let clean = |text: String| zaalis_secrets::sanitize(&text).into_owned();
        let truncated = std::mem::take(&mut self.truncated);
        (clean(self.stdout.take(last)), clean(self.stderr.take(last)), truncated)
    }
}

/// Length of the UTF-8 character left unfinished at the end, if any.
fn unfinished(bytes: &[u8]) -> usize {
    (1..=bytes.len().min(3))
        .find(|size| {
            let end = &bytes[bytes.len() - size..];
            end[0] >= 0xC0
                && std::str::from_utf8(end).is_err_and(|error| error.error_len().is_none())
        })
        .unwrap_or(0)
}

/// UTF-8, or line by line the older encodings Windows programs still print.
fn decode(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(_) => bytes
            .split_inclusive(|byte| *byte == b'\n')
            .map(|line| match std::str::from_utf8(line) {
                Ok(text) => text.to_owned(),
                Err(_) => legacy(line),
            })
            .collect(),
    }
}

#[cfg(not(windows))]
fn legacy(line: &[u8]) -> String {
    String::from_utf8_lossy(line).into_owned()
}

/// `cmd` and the console tools print in the console's encoding (850 in French),
/// the others in the Windows one (1252). They put accents at opposite ends:
/// 0x80–0x9F for the first, 0xC0–0xFF for the second.
// Windows offers this conversion only as a system call.
#[cfg(windows)]
#[allow(unsafe_code)]
fn legacy(line: &[u8]) -> String {
    use windows_sys::Win32::Globalization::{GetACP, GetOEMCP, MultiByteToWideChar};
    // SAFETY: both only read a system setting.
    let page = unsafe {
        if line.iter().any(|byte| (0x80..=0x9F).contains(byte)) { GetOEMCP() } else { GetACP() }
    };
    let Ok(length) = i32::try_from(line.len()) else {
        return String::from_utf8_lossy(line).into_owned();
    };
    // Never more UTF-16 units than bytes in these encodings.
    let mut wide = vec![0_u16; line.len()];
    // SAFETY: both pointers cover exactly the lengths given.
    let written = unsafe {
        MultiByteToWideChar(page, 0, line.as_ptr(), length, wide.as_mut_ptr(), length)
    };
    match usize::try_from(written) {
        Ok(count) if count > 0 => String::from_utf16_lossy(&wide[..count]),
        _ => String::from_utf8_lossy(line).into_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_output_keeps_its_beginning_and_above_all_its_end() {
        let mut captured = Captured::default();
        captured.append(false, b"cargo build\n");
        for line in 0..60_000 {
            captured.append(false, format!("ligne {line}\n").as_bytes());
        }
        captured.append(false, "erreur : voilà la cause\n".as_bytes());
        let (stdout, stderr, truncated) = captured.drain(true);
        assert!(truncated && stderr.is_empty());
        assert!(stdout.starts_with("cargo build\nligne 0\n"));
        assert!(stdout.ends_with("ligne 59999\nerreur : voilà la cause\n"));
        assert!(stdout.contains("octets retirés au milieu"));
        assert!(stdout.len() < HEAD_BYTES + TAIL_BYTES + 200);
        // The next poll starts afresh.
        captured.append(false, b"suite\n");
        assert_eq!(captured.drain(true), ("suite\n".into(), String::new(), false));
    }

    #[test]
    fn a_character_cut_between_two_polls_comes_out_whole() {
        for text in ["é", "aé", "abcdé", "→", "ab→", "🦀", "abc🦀", "éé🦀"] {
            let bytes = text.as_bytes();
            for cut in 0..=bytes.len() {
                let mut captured = Captured::default();
                captured.append(false, &bytes[..cut]);
                let mut seen = captured.drain(false).0;
                captured.append(false, &bytes[cut..]);
                seen += &captured.drain(true).0;
                assert_eq!(seen, text, "cut at {cut}");
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn accents_of_older_windows_programs_are_read() {
        // Wine and an English Windows use 437 and 1252: same bytes for these.
        assert_eq!(decode(b"R\x82pertoire\nutf \xC3\xA9\n"), "Répertoire\nutf é\n");
        assert_eq!(decode(b"R\xE9pertoire"), "Répertoire");
    }
}
