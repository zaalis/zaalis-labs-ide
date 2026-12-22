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
