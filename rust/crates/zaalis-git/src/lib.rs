//! Git operations used by the universal tool runtime.
//!
//! Commands are always passed as argument arrays, never through a shell. Git
//! is run with prompting disabled so a daemon cannot hang on credentials.

use serde::{Deserialize, Serialize};
use std::ffi::{OsStr, OsString};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use zaalis_core::{Result, ZaalisError};

const MAX_GIT_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const LOCK_RETRY_DELAYS_MS: [u64; 5] = [150, 300, 600, 1200, 2000];

#[derive(Debug, Clone)]
pub struct GitRepository {
    root: PathBuf,
    managed_worktrees: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitStatus {
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub entries: Vec<StatusEntry>,
    pub clean: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StatusEntry {
    pub index: char,
    pub worktree: char,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitDiff {
    pub text: String,
    pub truncated: bool,
    pub bytes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BranchInfo {
    pub name: String,
    pub current: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreeInfo {
    pub path: String,
    pub head: String,
    pub branch: Option<String>,
    pub bare: bool,
    pub detached: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreeDiff {
    pub patch: Vec<u8>,
    pub files_changed: Vec<String>,
    pub files_deleted: Vec<String>,
    pub binary_files: Vec<String>,
    pub has_changes: bool,
}

impl GitRepository {
    pub fn open(root: impl AsRef<Path>) -> Result<Self> {
        let root = dunce_path(root.as_ref())?;
        let probe = run_git_at(&root, ["rev-parse", "--show-toplevel"])?;
        let git_root = dunce_path(Path::new(probe.trim()))?;
        if git_root != root {
            return Err(ZaalisError::invalid(format!(
                "le workspace doit être la racine Git : {}",
                git_root.display()
            )));
        }
        let managed_worktrees = managed_worktrees_root(&root);
        Ok(Self {
            root,
            managed_worktrees,
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn managed_worktrees(&self) -> &Path {
        &self.managed_worktrees
    }

    pub fn head_sha(&self) -> Result<String> {
        Ok(self.git(["rev-parse", "HEAD"])?.trim().to_owned())
    }

    pub fn status(&self) -> Result<GitStatus> {
        let text = self.git([
            "status",
            "--porcelain=v1",
            "--branch",
            "--untracked-files=all",
        ])?;
        parse_status(&text)
    }

    pub fn diff(&self, staged: bool, path: Option<&str>) -> Result<GitDiff> {
        let mut args = vec!["diff"];
        if staged {
            args.push("--cached");
        }
        args.extend(["--no-ext-diff", "--no-color", "--"]);
        if let Some(path) = path.filter(|value| !value.is_empty()) {
            reject_pathspec(path)?;
            args.push(path);
        }
        let bytes = self.git_bytes(args)?;
        let full_len = bytes.len();
        let truncated = full_len > MAX_GIT_OUTPUT_BYTES;
        let visible = &bytes[..full_len.min(MAX_GIT_OUTPUT_BYTES)];
        Ok(GitDiff {
            text: String::from_utf8_lossy(visible).into_owned(),
            truncated,
            bytes: full_len,
        })
    }

    pub fn branches(&self) -> Result<Vec<BranchInfo>> {
        let text = self.git(["branch", "--format=%(HEAD)%00%(refname:short)"])?;
        let mut branches = Vec::new();
        for line in text.lines() {
            let Some((head, name)) = line.split_once('\0') else {
                continue;
            };
            branches.push(BranchInfo {
                name: name.to_owned(),
                current: head == "*",
            });
        }
        Ok(branches)
    }

    pub fn create_branch(&self, name: &str, start_point: Option<&str>) -> Result<()> {
        validate_ref(name)?;
        let mut args = vec!["branch", "--", name];
        if let Some(start) = start_point.filter(|value| !value.is_empty()) {
            validate_ref(start)?;
            args.push(start);
        }
        self.git_with_lock_retry(args).map(|_| ())
    }

    pub fn commit_all(&self, message: &str) -> Result<String> {
        if message.trim().is_empty() || message.contains('\0') {
            return Err(ZaalisError::invalid("message de commit Git invalide"));
        }
        self.git_with_lock_retry(["add", "-A"])?;
        self.git_with_lock_retry(["commit", "-m", message])?;
        self.head_sha()
    }

    pub fn worktrees(&self) -> Result<Vec<WorktreeInfo>> {
        parse_worktrees(&self.git(["worktree", "list", "--porcelain"])?)
    }

    pub fn add_worktree(&self, name: &str, branch: &str, create_branch: bool) -> Result<PathBuf> {
        let component = safe_component(name)?;
        validate_ref(branch)?;
        let destination = self.managed_worktrees.join(component);
        if destination.exists() {
            return Err(ZaalisError::invalid(format!(
                "worktree déjà présent : {}",
                destination.display()
            )));
        }
        std::fs::create_dir_all(&self.managed_worktrees)?;
        let destination_text = destination.to_string_lossy().into_owned();
        let args = if create_branch {
            vec!["worktree", "add", "-b", branch, &destination_text]
        } else {
            vec!["worktree", "add", &destination_text, branch]
        };
        if let Err(error) = self.git_with_lock_retry(args) {
            if destination.is_dir() {
                let _ = std::fs::remove_dir(&destination);
            }
            return Err(error);
        }
        dunce_path(&destination)
    }

    pub fn remove_worktree(&self, name: &str) -> Result<()> {
        self.remove_worktree_opts(name, false, false)
    }

    pub fn remove_worktree_opts(
        &self,
        name: &str,
        force: bool,
        discard_unmerged: bool,
    ) -> Result<()> {
        let component = safe_component(name)?;
        let destination = self.managed_worktrees.join(component);
        let canonical_parent = dunce_path(&self.managed_worktrees)?;
        let canonical_target = dunce_path(&destination)?;
        if canonical_target.parent() != Some(canonical_parent.as_path()) {
            return Err(ZaalisError::outside_workspace("worktree non géré"));
        }
        if !discard_unmerged {
            let status = run_git_at(&canonical_target, ["status", "--porcelain"])?;
            if !status.trim().is_empty() {
                return Err(ZaalisError::invalid(format!(
                    "le worktree '{component}' contient des modifications non validées"
                )));
            }
        }
        let destination_text = canonical_target.to_string_lossy().into_owned();
        let mut args = vec!["worktree", "remove"];
        if force || discard_unmerged {
            args.push("--force");
        }
        args.extend(["--", &destination_text]);
        self.git_with_lock_retry(args)?;
        self.prune_worktrees()?;
        Ok(())
    }

    /// Copy the parent's uncommitted work (tracked edits, deletions and new
    /// files that are not ignored) into a fresh worktree, so the agent working
    /// there sees the project as it really is, not as of the last commit.
    pub fn seed_worktree(&self, worktree: &Path) -> Result<()> {
        let pending = self.diff_worktree_against_base(&self.root, Some("HEAD"))?;
        if pending.patch.is_empty() {
            return Ok(());
        }
        let args = ["apply", "--binary", "--whitespace=nowarn"].map(OsString::from);
        let output = run_git_once(&dunce_path(worktree)?, &args, Some(&pending.patch))?;
        output_result(output).map(|_| ())
    }

    /// Commit the worktree's current state on its own branch and remember it as
    /// the point later diffs start from.
    pub fn mark_baseline(&self, worktree: &Path) -> Result<()> {
        let worktree = dunce_path(worktree)?;
        run_git_at(&worktree, ["add", "-A"])?;
        if !run_git_at(&worktree, ["status", "--porcelain"])?.trim().is_empty() {
            run_git_at(
                &worktree,
                [
                    "-c", "user.name=Zaalis",
                    "-c", "user.email=agent@zaalis.local",
                    "-c", "commit.gpgsign=false",
                    "-c", "core.hooksPath=/dev/null",
                    "commit", "-q", "--no-verify", "-m", "zaalis: base du sous-agent",
                ],
            )?;
        }
        let reference = baseline_ref(&worktree)?;
        run_git_at(&worktree, ["update-ref", reference.as_str(), "HEAD"])?;
        Ok(())
    }

    /// Remove a managed worktree together with its `zaalis/` branch and baseline.
    pub fn discard_worktree(&self, worktree: &Path, branch: &str) -> Result<()> {
        let name = worktree
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or_else(|| ZaalisError::invalid("worktree sans nom"))?;
        let reference = baseline_ref(worktree)?;
        self.remove_worktree_opts(name, true, true)?;
        let _ = self.git_with_lock_retry(["update-ref", "-d", reference.as_str()]);
        if branch.starts_with("zaalis/") {
            validate_ref(branch)?;
            let _ = self.git_with_lock_retry(["branch", "-D", "--", branch]);
        }
        Ok(())
    }

    pub fn prune_worktrees(&self) -> Result<()> {
        self.git_with_lock_retry(["worktree", "prune"]).map(|_| ())
    }

    /// Computes a binary-safe diff of `worktree_path` against `base_ref`, including
    /// committed changes on the worktree branch, staged/unstaged edits, deletions,
    /// and untracked files, without mutating either repository index.
    pub fn diff_worktree_against_base(
        &self,
        worktree_path: &Path,
        base_ref: Option<&str>,
    ) -> Result<WorktreeDiff> {
        let wt = dunce_path(worktree_path)?;
        let base = self.resolve_worktree_base(&wt, base_ref)?;
        let guard = TempIndexGuard::new()?;

        run_git_at_with_index(&wt, &guard.index_path, ["read-tree", &base])?;
        run_git_at_with_index(&wt, &guard.index_path, ["add", "-A"])?;

        let patch = run_git_bytes_with_index(
            &wt,
            &guard.index_path,
            [
                "diff",
                "--cached",
                "--binary",
                "--no-ext-diff",
                "--no-color",
                &base,
            ],
        )?;
        let name_status = run_git_bytes_with_index(
            &wt,
            &guard.index_path,
            [
                "diff",
                "--cached",
                "--name-status",
                "-z",
                "--no-renames",
                &base,
            ],
        )?;
        let numstat = run_git_bytes_with_index(
            &wt,
            &guard.index_path,
            [
                "diff",
                "--cached",
                "--numstat",
                "-z",
                "--no-renames",
                &base,
            ],
        )?;

        let (files_changed, files_deleted) = parse_name_status_z(&name_status);
        let binary_files = parse_binary_numstat_z(&numstat);
        let has_changes =
            !patch.is_empty() || !files_changed.is_empty() || !files_deleted.is_empty();

        Ok(WorktreeDiff {
            patch,
            files_changed,
            files_deleted,
            binary_files,
            has_changes,
        })
    }

    pub fn apply_patch_check(&self, patch: &[u8]) -> Result<()> {
        if patch.is_empty() {
            return Ok(());
        }
        let args = [OsString::from("apply"), OsString::from("--check"), OsString::from("--binary")];
        let output = run_git_once(&self.root, &args, Some(patch))?;
        output_result(output).map(|_| ())
    }

    pub fn apply_patch(&self, patch: &[u8]) -> Result<()> {
        if patch.is_empty() {
            return Ok(());
        }
        self.git_with_lock_retry_stdin(["apply", "--binary"], patch)
            .map(|_| ())
    }

    fn resolve_worktree_base(&self, wt: &Path, base_ref: Option<&str>) -> Result<String> {
        if let Some(reference) = base_ref.filter(|value| !value.is_empty()) {
            validate_ref(reference)?;
            return Ok(reference.to_owned());
        }
        let baseline = baseline_ref(wt)?;
        if let Ok(sha) = run_git_at(wt, ["rev-parse", "--verify", "-q", baseline.as_str()]) {
            return Ok(sha.trim().to_owned());
        }
        if let Ok(parent_head) = self.head_sha() {
            if let Ok(merge_base) = run_git_at(wt, ["merge-base", "HEAD", &parent_head]) {
                let trimmed = merge_base.trim();
                if !trimmed.is_empty() {
                    return Ok(trimmed.to_owned());
                }
            }
        }
        Ok("HEAD".to_owned())
    }

    fn git<I, S>(&self, args: I) -> Result<String>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let bytes = self.git_bytes(args)?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    fn git_bytes<I, S>(&self, args: I) -> Result<Vec<u8>>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let output = git_command(&self.root, args).output()?;
        output_result(output)
    }

    fn git_with_lock_retry<I, S>(&self, args: I) -> Result<Vec<u8>>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let owned: Vec<OsString> = args
            .into_iter()
            .map(|arg| arg.as_ref().to_os_string())
            .collect();
        run_git_with_lock_retry(&self.root, &owned, None)
    }

    fn git_with_lock_retry_stdin<I, S>(&self, args: I, stdin_bytes: &[u8]) -> Result<Vec<u8>>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let owned: Vec<OsString> = args
            .into_iter()
            .map(|arg| arg.as_ref().to_os_string())
            .collect();
        run_git_with_lock_retry(&self.root, &owned, Some(stdin_bytes))
    }
}

struct TempIndexGuard {
    dir: PathBuf,
    index_path: PathBuf,
}

impl TempIndexGuard {
    fn new() -> Result<Self> {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("zaalis-git-idx-{}-{id}", std::process::id()));
        std::fs::create_dir_all(&dir)?;
        let index_path = dir.join("index");
        if index_path.exists() {
            let _ = std::fs::remove_file(&index_path);
        }
        Ok(Self { dir, index_path })
    }
}

impl Drop for TempIndexGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn baseline_ref(worktree: &Path) -> Result<String> {
    let name = worktree
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| ZaalisError::invalid("worktree sans nom"))?;
    Ok(format!("refs/zaalis/base/{}", safe_component(name)?))
}

fn managed_worktrees_root(root: &Path) -> PathBuf {
    let override_root =
        std::env::var_os("ZAALIS_WORKTREE_ROOT").filter(|value| !value.is_empty());
    let local_app_data = std::env::var_os("LOCALAPPDATA").filter(|value| !value.is_empty());
    managed_worktrees_root_with_env(
        root,
        override_root.as_deref(),
        local_app_data.as_deref(),
    )
}

fn managed_worktrees_root_with_env(
    root: &Path,
    override_root: Option<&OsStr>,
    local_app_data: Option<&OsStr>,
) -> PathBuf {
    let repo_hash = short_repo_hash(root);
    let base = if let Some(override_path) = override_root {
        PathBuf::from(override_path)
    } else if cfg!(windows) {
        if let Some(app_data) = local_app_data {
            PathBuf::from(app_data).join("zaalis")
        } else {
            std::env::temp_dir().join("zaalis-wt")
        }
    } else {
        std::env::temp_dir().join("zaalis-wt")
    };
    if base.file_name() == Some(OsStr::new(".zaalis-worktrees")) {
        base.join(repo_hash)
    } else {
        base.join(".zaalis-worktrees").join(repo_hash)
    }
}

fn short_repo_hash(root: &Path) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in root.to_string_lossy().as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    let folded = ((hash >> 32) ^ hash) as u32;
    format!("{folded:08x}")
}

fn git_command<I, S>(root: &Path, args: I) -> Command
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut command = Command::new("git");
    command
        .current_dir(root)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_COMMON_DIR")
        .args(["-c", "core.longpaths=true", "-c", "safe.directory=*"])
        .args(args);
    command
}

fn run_git_at<I, S>(root: &Path, args: I) -> Result<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let output = git_command(root, args).output()?;
    Ok(String::from_utf8_lossy(&output_result(output)?).into_owned())
}

fn run_git_at_with_index<I, S>(root: &Path, index_path: &Path, args: I) -> Result<Vec<u8>>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    run_git_bytes_with_index(root, index_path, args)
}

fn run_git_bytes_with_index<I, S>(root: &Path, index_path: &Path, args: I) -> Result<Vec<u8>>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut command = git_command(root, args);
    command.env("GIT_INDEX_FILE", index_path);
    let output = command.output()?;
    output_result(output)
}

fn run_git_once(root: &Path, args: &[OsString], stdin_bytes: Option<&[u8]>) -> Result<Output> {
    let mut command = git_command(root, args);
    if let Some(input) = stdin_bytes {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        if let Some(mut stdin) = child.stdin.take() {
            if let Err(err) = stdin.write_all(input) {
                if err.kind() != std::io::ErrorKind::BrokenPipe {
                    return Err(err.into());
                }
            }
        }
        Ok(child.wait_with_output()?)
    } else {
        Ok(command.output()?)
    }
}

fn run_git_with_lock_retry(
    root: &Path,
    args: &[OsString],
    stdin_bytes: Option<&[u8]>,
) -> Result<Vec<u8>> {
    for delay_ms in LOCK_RETRY_DELAYS_MS {
        let output = run_git_once(root, args, stdin_bytes)?;
        if output.status.success() {
            return Ok(output.stdout);
        }
        let stderr = String::from_utf8_lossy(&output.stderr);
        if !is_lock_or_sharing_error(&stderr) {
            return output_result(output);
        }
        std::thread::sleep(Duration::from_millis(delay_ms));
    }
    let output = run_git_once(root, args, stdin_bytes)?;
    output_result(output)
}

fn is_lock_or_sharing_error(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    [
        "index.lock",
        "unable to create",
        "cannot lock ref",
        "another git process",
        "access is denied",
        "permission denied",
        "used by another process",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn parse_name_status_z(bytes: &[u8]) -> (Vec<String>, Vec<String>) {
    let mut changed = Vec::new();
    let mut deleted = Vec::new();
    let mut parts = bytes.split(|&b| b == 0);
    while let Some(status_bytes) = parts.next() {
        if status_bytes.is_empty() {
            continue;
        }
        let status = String::from_utf8_lossy(status_bytes);
        let Some(path_bytes) = parts.next() else {
            break;
        };
        let path = String::from_utf8_lossy(path_bytes).into_owned();
        match status.chars().next() {
            Some('D') => deleted.push(path),
            Some('R') | Some('C') => {
                let Some(new_bytes) = parts.next() else {
                    break;
                };
                let new_path = String::from_utf8_lossy(new_bytes).into_owned();
                if status.starts_with('R') {
                    deleted.push(path);
                }
                changed.push(new_path);
            }
            Some(_) => changed.push(path),
            None => {}
        }
    }
    (changed, deleted)
}

fn parse_binary_numstat_z(bytes: &[u8]) -> Vec<String> {
    let mut binary = Vec::new();
    for record in bytes.split(|&b| b == 0) {
        if record.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(record);
        let mut cols = text.splitn(3, '\t');
        let added = cols.next().unwrap_or("");
        let deleted = cols.next().unwrap_or("");
        let path = cols.next().unwrap_or("");
        if added == "-" && deleted == "-" && !path.is_empty() {
            binary.push(path.to_owned());
        }
    }
    binary
}

fn output_result(output: Output) -> Result<Vec<u8>> {
    if output.status.success() {
        return Ok(output.stdout);
    }
    let message = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    Err(ZaalisError::tool(if message.is_empty() {
        format!("git a quitté avec {}", output.status)
    } else {
        message
    }))
}

fn dunce_path(path: &Path) -> Result<PathBuf> {
    dunce::canonicalize(path).map_err(Into::into)
}

fn safe_component(value: &str) -> Result<&str> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains(['/', '\\', ':'])
        || trimmed.chars().any(char::is_control)
    {
        return Err(ZaalisError::invalid("nom de worktree invalide"));
    }
    Ok(trimmed)
}

fn validate_ref(value: &str) -> Result<()> {
    if value.trim().is_empty() || value.starts_with('-') || value.contains(['\0', '\n', '\r']) {
        return Err(ZaalisError::invalid("référence Git invalide"));
    }
    Ok(())
}

fn reject_pathspec(value: &str) -> Result<()> {
    if value.starts_with('-') || value.contains(['\0', '\n', '\r']) || value.contains("..") {
        return Err(ZaalisError::invalid("pathspec Git invalide"));
    }
    Ok(())
}

fn parse_status(text: &str) -> Result<GitStatus> {
    let mut branch = None;
    let mut upstream = None;
    let mut ahead = 0;
    let mut behind = 0;
    let mut entries = Vec::new();
    for line in text.lines() {
        if let Some(header) = line.strip_prefix("## ") {
            let (head, tracking) = header.split_once("...").unwrap_or((header, ""));
            branch = (head != "HEAD (no branch)").then(|| head.to_owned());
            if !tracking.is_empty() {
                let tracking = tracking.trim();
                let (name, counts) = tracking.split_once(" [").unwrap_or((tracking, ""));
                upstream = Some(name.to_owned());
                let counts = counts.trim_end_matches(']');
                for count in counts.split(", ") {
                    if let Some(value) = count.strip_prefix("ahead ") {
                        ahead = value.parse().unwrap_or(0);
                    }
                    if let Some(value) = count.strip_prefix("behind ") {
                        behind = value.parse().unwrap_or(0);
                    }
                }
            }
            continue;
        }
        let bytes = line.as_bytes();
        if bytes.len() < 3 {
            continue;
        }
        let body = &line[3..];
        let (path, original_path) = body
            .split_once(" -> ")
            .map_or((body.to_owned(), None), |(from, to)| {
                (to.to_owned(), Some(from.to_owned()))
            });
        entries.push(StatusEntry {
            index: bytes[0] as char,
            worktree: bytes[1] as char,
            path,
            original_path,
        });
    }
    Ok(GitStatus {
        branch,
        upstream,
        ahead,
        behind,
        clean: entries.is_empty(),
        entries,
    })
}

fn parse_worktrees(text: &str) -> Result<Vec<WorktreeInfo>> {
    let mut result = Vec::new();
    for block in text.split("\n\n").filter(|block| !block.trim().is_empty()) {
        let mut path = None;
        let mut head = None;
        let mut branch = None;
        let mut bare = false;
        let mut detached = false;
        for line in block.lines() {
            if let Some(value) = line.strip_prefix("worktree ") {
                path = Some(value.to_owned());
            } else if let Some(value) = line.strip_prefix("HEAD ") {
                head = Some(value.to_owned());
            } else if let Some(value) = line.strip_prefix("branch ") {
                branch = Some(value.trim_start_matches("refs/heads/").to_owned());
            } else if line == "bare" {
                bare = true;
            } else if line == "detached" {
                detached = true;
            }
        }
        result.push(WorktreeInfo {
            path: path.ok_or_else(|| ZaalisError::tool("sortie worktree sans chemin"))?,
            head: head.unwrap_or_default(),
            branch,
            bare,
            detached,
        });
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    fn repository() -> (TempDir, GitRepository) {
        let dir = TempDir::new().expect("tempdir");
        run_git_at(dir.path(), ["init", "-q"]).expect("init");
        run_git_at(dir.path(), ["config", "user.email", "test@zaalis.local"]).expect("email");
        run_git_at(dir.path(), ["config", "user.name", "Zaalis Test"]).expect("name");
        fs::write(dir.path().join("tracked.txt"), "one\n").expect("write");
        run_git_at(dir.path(), ["add", "tracked.txt"]).expect("add");
        run_git_at(dir.path(), ["commit", "-qm", "initial"]).expect("commit");
        let repo = GitRepository::open(dir.path()).expect("open");
        (dir, repo)
    }

    #[test]
    fn status_and_diff_are_structured() {
        let (dir, repo) = repository();
        fs::write(dir.path().join("tracked.txt"), "two\n").expect("edit");
        fs::write(dir.path().join("new.txt"), "new\n").expect("new");
        let status = repo.status().expect("status");
        assert!(!status.clean);
        assert!(status
            .entries
            .iter()
            .any(|entry| entry.path == "tracked.txt"));
        assert!(status.entries.iter().any(|entry| entry.path == "new.txt"));
        let diff = repo.diff(false, Some("tracked.txt")).expect("diff");
        assert!(diff.text.contains("-one"));
        assert!(diff.text.contains("+two"));
    }

    #[test]
    fn branches_and_worktrees_have_machine_readable_results() {
        let (_dir, repo) = repository();
        repo.create_branch("feature/test", None).expect("branch");
        assert!(repo
            .branches()
            .expect("branches")
            .iter()
            .any(|branch| branch.name == "feature/test"));
        let destination = repo
            .add_worktree("agent-1", "feature/test", false)
            .expect("worktree");
        assert!(destination.join("tracked.txt").exists());
        assert!(repo
            .worktrees()
            .expect("list")
            .iter()
            .any(|worktree| worktree.branch.as_deref() == Some("feature/test")));
        repo.remove_worktree("agent-1").expect("remove");
        assert!(!destination.exists());
    }

    #[test]
    fn unsafe_names_and_pathspecs_are_rejected_before_git() {
        let (_dir, repo) = repository();
        assert!(repo.add_worktree("../escape", "main", false).is_err());
        assert!(repo.diff(false, Some("../outside")).is_err());
        assert!(repo.create_branch("--help", None).is_err());
    }

    #[test]
    fn porcelain_parsers_cover_tracking_and_renames() {
        let parsed = parse_status(
            "## main...origin/main [ahead 2, behind 1]\nR  old.txt -> new.txt\n?? loose.txt\n",
        )
        .expect("parse");
        assert_eq!(parsed.branch.as_deref(), Some("main"));
        assert_eq!(parsed.upstream.as_deref(), Some("origin/main"));
        assert_eq!((parsed.ahead, parsed.behind), (2, 1));
        assert_eq!(parsed.entries[0].original_path.as_deref(), Some("old.txt"));
    }

    #[test]
    fn add_worktree_dirty_refusal_and_discard_unmerged() {
        let (_dir, repo) = repository();
        let wt = repo
            .add_worktree("dirty-wt", "feature/dirty", true)
            .expect("add_worktree");
        fs::write(wt.join("tracked.txt"), "dirty\n").expect("modify");
        fs::write(wt.join("untracked.txt"), "loose\n").expect("untracked");

        let err = repo
            .remove_worktree_opts("dirty-wt", false, false)
            .expect_err("dirty worktree must be refused");
        assert_eq!(err.code, zaalis_core::ErrorCode::InvalidRequest);
        assert!(wt.exists());

        assert!(repo.remove_worktree("dirty-wt").is_err());
        assert!(wt.exists());

        repo.remove_worktree_opts("dirty-wt", false, true)
            .expect("discard_unmerged=true removes dirty worktree");
        assert!(!wt.exists());
        assert!(!repo
            .worktrees()
            .expect("list")
            .iter()
            .any(|info| info.branch.as_deref() == Some("feature/dirty")));
    }

    #[test]
    fn diff_worktree_against_base_and_apply_patch_covers_all_change_types() {
        let (dir, repo) = repository();
        fs::write(dir.path().join("delete_me.txt"), "bye\n").expect("write delete_me");
        run_git_at(dir.path(), ["add", "delete_me.txt"]).expect("add");
        run_git_at(dir.path(), ["commit", "-qm", "add delete_me"]).expect("commit");
        let base_sha = repo.head_sha().expect("head_sha");
        assert_eq!(base_sha.len(), 40);

        let clean_wt = repo
            .add_worktree("clean-wt", "feature/clean", true)
            .expect("clean worktree");
        let clean_diff = repo
            .diff_worktree_against_base(&clean_wt, Some(&base_sha))
            .expect("clean diff");
        assert!(!clean_diff.has_changes);
        assert!(clean_diff.patch.is_empty());
        repo.remove_worktree("clean-wt").expect("remove clean");

        let wt = repo
            .add_worktree("diff-wt", "feature/diff", true)
            .expect("add worktree");

        // Committed change on the worktree branch.
        fs::write(wt.join("committed.txt"), "from branch commit\n").expect("committed");
        let wt_repo = GitRepository::open(&wt).expect("open wt");
        run_git_at(&wt, ["config", "user.email", "test@zaalis.local"]).expect("email");
        run_git_at(&wt, ["config", "user.name", "Zaalis Test"]).expect("name");
        wt_repo.commit_all("worktree commit").expect("commit_all");

        // Uncommitted modification, deletion, untracked text, and untracked binary file.
        fs::write(wt.join("tracked.txt"), "modified in worktree\n").expect("modify");
        fs::remove_file(wt.join("delete_me.txt")).expect("delete");
        fs::create_dir_all(wt.join("nested")).expect("mkdir nested");
        fs::write(wt.join("nested").join("new.txt"), "brand new\n").expect("untracked");
        fs::create_dir_all(wt.join("assets")).expect("mkdir assets");
        let binary_bytes: Vec<u8> = vec![0x00, 0x9f, 0x92, 0x96, 0x00, 0x01, 0x02, 0xff];
        fs::write(wt.join("assets").join("blob.bin"), &binary_bytes).expect("binary");

        let diff = repo
            .diff_worktree_against_base(&wt, Some(&base_sha))
            .expect("diff_worktree_against_base");
        assert!(diff.has_changes);
        assert!(diff.files_changed.contains(&"tracked.txt".to_owned()));
        assert!(diff.files_changed.contains(&"committed.txt".to_owned()));
        assert!(diff.files_changed.contains(&"nested/new.txt".to_owned()));
        assert!(diff.files_changed.contains(&"assets/blob.bin".to_owned()));
        assert!(diff.files_deleted.contains(&"delete_me.txt".to_owned()));
        assert!(diff.binary_files.contains(&"assets/blob.bin".to_owned()));

        let diff_default_base = repo
            .diff_worktree_against_base(&wt, None)
            .expect("diff_worktree_against_base default");
        assert_eq!(diff_default_base.files_changed, diff.files_changed);
        assert_eq!(diff_default_base.files_deleted, diff.files_deleted);
        assert_eq!(diff_default_base.binary_files, diff.binary_files);

        // Parent repo index and working tree remain clean before apply_patch.
        assert!(repo.status().expect("status").clean);

        repo.apply_patch_check(&diff.patch)
            .expect("apply_patch_check");
        repo.apply_patch(&diff.patch).expect("apply_patch");

        assert_eq!(
            fs::read_to_string(dir.path().join("tracked.txt")).expect("read tracked"),
            "modified in worktree\n"
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("committed.txt")).expect("read committed"),
            "from branch commit\n"
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("nested").join("new.txt")).expect("read new"),
            "brand new\n"
        );
        assert!(!dir.path().join("delete_me.txt").exists());
        assert_eq!(
            fs::read(dir.path().join("assets").join("blob.bin")).expect("read binary"),
            binary_bytes
        );

        repo.remove_worktree_opts("diff-wt", false, true)
            .expect("cleanup");
    }

    #[test]
    fn git_command_strips_git_env_and_sets_windows_safe_flags() {
        let cmd = git_command(Path::new("."), ["status"]);
        let envs: Vec<(&OsStr, Option<&OsStr>)> = cmd.get_envs().collect();
        for stripped in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"] {
            assert!(
                envs.iter()
                    .any(|(key, val)| *key == OsStr::new(stripped) && val.is_none()),
                "expected {stripped} to be removed"
            );
        }
        assert!(envs.iter().any(|(key, val)| {
            *key == OsStr::new("GIT_TERMINAL_PROMPT") && *val == Some(OsStr::new("0"))
        }));
        assert!(envs.iter().any(|(key, val)| {
            *key == OsStr::new("GIT_CONFIG_NOSYSTEM") && *val == Some(OsStr::new("1"))
        }));

        let args: Vec<&OsStr> = cmd.get_args().collect();
        assert_eq!(
            args,
            [
                OsStr::new("-c"),
                OsStr::new("core.longpaths=true"),
                OsStr::new("-c"),
                OsStr::new("safe.directory=*"),
                OsStr::new("status"),
            ]
        );
    }

    #[test]
    fn managed_worktrees_root_uses_short_deterministic_path_with_marker() {
        let repo_root = Path::new("E:\\workspace\\my-repo");
        let hash = short_repo_hash(repo_root);
        assert_eq!(hash.len(), 8);
        assert!(hash.chars().all(|ch| ch.is_ascii_hexdigit()));

        let overridden = managed_worktrees_root_with_env(
            repo_root,
            Some(OsStr::new("C:\\wt")),
            Some(OsStr::new("C:\\Users\\test\\AppData\\Local")),
        );
        assert_eq!(
            overridden,
            PathBuf::from("C:\\wt").join(".zaalis-worktrees").join(&hash)
        );

        // Built with the platform separator: Linux does not split on backslashes.
        let marked = Path::new("wt").join(".zaalis-worktrees");
        let already_marked =
            managed_worktrees_root_with_env(repo_root, Some(marked.as_os_str()), None);
        assert_eq!(already_marked, marked.join(&hash));

        let fallback = managed_worktrees_root_with_env(repo_root, None, None);
        assert!(fallback.to_string_lossy().contains(".zaalis-worktrees"));
        assert_eq!(fallback.file_name(), Some(OsStr::new(hash.as_str())));
    }

    #[test]
    fn lock_or_sharing_error_detection_matches_expected_messages() {
        assert!(is_lock_or_sharing_error("fatal: Unable to create '.git/index.lock': File exists."));
        assert!(is_lock_or_sharing_error("error: cannot lock ref 'refs/heads/main'"));
        assert!(is_lock_or_sharing_error("Another git process seems to be running in this repository"));
        assert!(is_lock_or_sharing_error("Access is denied."));
        assert!(is_lock_or_sharing_error("Permission denied"));
        assert!(is_lock_or_sharing_error("The process cannot access the file because it is being used by another process."));
        assert!(!is_lock_or_sharing_error("fatal: not a git repository"));
    }
}
