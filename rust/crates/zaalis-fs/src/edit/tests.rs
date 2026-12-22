use super::*;
use crate::path::Workspace;
use std::fs;
use tempfile::TempDir;

fn workspace() -> (TempDir, Workspace) {
    let dir = TempDir::new().expect("tempdir");
    let workspace = Workspace::open(dir.path()).expect("open");
    (dir, workspace)
}

#[test]
fn a_unique_match_is_replaced() {
    let out = apply_hunks(
        "let a = 1;\nlet b = 2;",
        &[Hunk::new("let a = 1;", "let a = 42;")],
    )
    .expect("apply");
    assert_eq!(out, "let a = 42;\nlet b = 2;");
}

#[test]
fn a_lost_trailing_space_no_longer_fails_the_edit() {
    // The model reproduced the line correctly but dropped the invisible
    // trailing space. Refusing here taught the model nothing and cost a
    // round trip.
    let content = "fn main() {   \n    let a = 1;\n}\n";
    let (out, notes) = apply_hunks_reporting(
        content,
        &[Hunk::new("fn main() {\n    let a = 1;", "fn main() {\n    let a = 2;")],
    )
    .expect("apply");
    assert!(out.contains("let a = 2;"));
    assert_eq!(notes.len(), 1, "la tolérance doit être signalée : {notes:?}");
    assert!(notes[0].contains("espaces de fin"));
}

#[test]
fn an_indentation_drift_matches_and_the_replacement_is_re_indented() {
    // The model quoted the block with no indentation; the file has it
    // nested. Pasting the replacement verbatim would break the block, so
    // the replacement is shifted to the file's own depth.
    let content = "class A:\n    def run(self):\n        return 1\n";
    let (out, notes) = apply_hunks_reporting(
        content,
        &[Hunk::new("def run(self):\n    return 1", "def run(self):\n    return 2")],
    )
    .expect("apply");
    assert_eq!(out, "class A:\n    def run(self):\n        return 2\n");
    assert!(notes[0].contains("indentation"), "{notes:?}");
}

#[test]
fn tolerance_never_resolves_an_ambiguity() {
    // Two near-misses is exactly the case where guessing edits the wrong
    // line, so it stays an error at every tier.
    let content = "  call(x)\n  other()\n      call(x)\n";
    let error = apply_hunks(content, &[Hunk::new("call(y)", "call(z)")]).expect_err("no match");
    assert!(error.message.contains("introuvable"));

    let error = apply_hunks(content, &[Hunk::new("call(x)", "call(z)")]).expect_err("ambiguous");
    assert!(error.message.contains("2 fois"), "{}", error.message);
}

#[test]
fn an_exact_match_is_never_reported_as_adjusted() {
    let (_, notes) = apply_hunks_reporting("a = 1\n", &[Hunk::new("a = 1", "a = 2")])
        .expect("apply");
    assert!(notes.is_empty());
}

#[test]
fn an_exact_match_wins_over_a_relaxed_one_elsewhere() {
    // The relaxed tiers only run when nothing matched exactly, so a file
    // containing both shapes still edits the one the model actually wrote.
    let content = "value = 1\n   value = 1   \n";
    let out = apply_hunks(content, &[Hunk::new("value = 1\n", "value = 2\n")]).expect("apply");
    assert_eq!(out, "value = 2\n   value = 1   \n");
}

#[test]
fn a_repeated_match_is_refused_with_its_line_numbers() {
    let content = "x = 1;\ny = 0;\nx = 1;\n";
    let error = apply_hunks(content, &[Hunk::new("x = 1;", "x = 2;")]).expect_err("ambiguous");
    assert!(error.message.contains("2 fois"));
    assert!(error.message.contains("1, 3"), "{}", error.message);
    // The file is untouched — the caller got a hard error, not a guess.
}

#[test]
fn a_repeated_match_can_be_disambiguated_by_occurrence() {
    let content = "x = 1;\ny = 0;\nx = 1;\n";
    let out = apply_hunks(content, &[Hunk::new("x = 1;", "x = 2;").nth(2)]).expect("apply");
    assert_eq!(out, "x = 1;\ny = 0;\nx = 2;\n");
}

#[test]
fn an_out_of_range_occurrence_is_refused() {
    let error = apply_hunks("a\n", &[Hunk::new("a", "b").nth(5)]).expect_err("range");
    assert!(error.message.contains("occurrence 5"));
}

#[test]
fn a_shorter_indentation_still_matches_as_a_substring() {
    // Standard search/replace semantics: the needle may start mid-line, and
    // the surrounding characters are preserved. This is what makes "replace
    // `false` with `true`" work without quoting the whole line.
    let out = apply_hunks(
        "function f() {\n    return 1;\n}\n",
        &[Hunk::new("return 1;", "return 2;")],
    )
    .expect("apply");
    assert_eq!(out, "function f() {\n    return 2;\n}\n");
}

#[test]
fn a_tab_versus_spaces_mismatch_applies_and_keeps_the_file_s_own_indentation() {
    // The file indents with a tab, the model sent spaces. This used to be
    // refused outright; the model's intent is unambiguous, so it now
    // applies — and the tab survives, because the replacement is re-anchored
    // to the file's indentation rather than the model's.
    let content = "function f() {\n\treturn 1;\n}\n";
    let (out, notes) =
        apply_hunks_reporting(content, &[Hunk::new("    return 1;", "    return 2;")])
            .expect("apply");
    assert_eq!(out, "function f() {\n\treturn 2;\n}\n");
    assert!(notes[0].contains("ligne 2"), "{notes:?}");
}

#[test]
fn a_genuinely_absent_search_still_says_where_it_nearly_matched() {
    // Tolerance covers whitespace, not different code: this one really is
    // absent, and the message still points at the closest line rather than
    // sending the agent to re-read the whole file.
    let content = "function f() {\n\treturn 1;\n}\n";
    let error = apply_hunks(content, &[Hunk::new("  return 1;  // cache", "x")])
        .expect_err("absent");
    assert!(error.message.contains("introuvable"), "{}", error.message);
}

#[test]
fn an_empty_search_appends() {
    let out = apply_hunks("a", &[Hunk::new("", "b")]).expect("apply");
    assert_eq!(out, "a\nb");
}

#[test]
fn later_hunks_may_match_what_earlier_hunks_produced() {
    let out = apply_hunks("one", &[Hunk::new("one", "two"), Hunk::new("two", "three")])
        .expect("apply");
    assert_eq!(out, "three");
}

#[test]
fn a_failing_hunk_aborts_the_whole_set() {
    let error = apply_hunks("a\nb\n", &[Hunk::new("a", "A"), Hunk::new("MISSING", "x")])
        .expect_err("second hunk fails");
    assert!(error.message.contains("hunk 2"));
}

#[test]
fn a_multi_file_transaction_writes_everything_or_nothing() {
    let (_dir, workspace) = workspace();
    fs::write(workspace.root().join("a.txt"), "alpha\n").expect("write");
    fs::write(workspace.root().join("b.txt"), "beta\n").expect("write");

    let mut transaction = Transaction::new();
    transaction
        .edit(
            &workspace.resolve("a.txt").unwrap(),
            &[Hunk::new("alpha", "ALPHA")],
        )
        .expect("stage a");
    transaction
        .edit(
            &workspace.resolve("b.txt").unwrap(),
            &[Hunk::new("beta", "BETA")],
        )
        .expect("stage b");

    let results = transaction.commit().expect("commit");
    assert_eq!(results.len(), 2);
    assert_eq!(
        fs::read_to_string(workspace.root().join("a.txt")).unwrap(),
        "ALPHA\n"
    );
    assert_eq!(
        fs::read_to_string(workspace.root().join("b.txt")).unwrap(),
        "BETA\n"
    );
}

#[test]
fn a_bad_hunk_in_the_second_file_leaves_the_first_untouched() {
    let (_dir, workspace) = workspace();
    fs::write(workspace.root().join("a.txt"), "alpha\n").expect("write");
    fs::write(workspace.root().join("b.txt"), "beta\n").expect("write");

    let mut transaction = Transaction::new();
    transaction
        .edit(
            &workspace.resolve("a.txt").unwrap(),
            &[Hunk::new("alpha", "ALPHA")],
        )
        .expect("stage a");
    // Staging fails, so nothing was ever written.
    assert!(transaction
        .edit(
            &workspace.resolve("b.txt").unwrap(),
            &[Hunk::new("NOPE", "x")]
        )
        .is_err());

    assert_eq!(
        fs::read_to_string(workspace.root().join("a.txt")).unwrap(),
        "alpha\n",
        "aucune écriture ne doit avoir eu lieu"
    );
}

#[test]
fn a_commit_failure_rolls_the_earlier_files_back() {
    let (_dir, workspace) = workspace();
    fs::write(workspace.root().join("a.txt"), "alpha\n").expect("write");
    // `blocker` is a file, so creating it as a parent directory fails — but
    // only at commit time, once `a.txt` has already been rewritten. That is
    // exactly the window rollback has to cover.
    fs::write(workspace.root().join("blocker"), "x").expect("write");

    let mut transaction = Transaction::new();
    transaction
        .edit(
            &workspace.resolve("a.txt").unwrap(),
            &[Hunk::new("alpha", "ALPHA")],
        )
        .expect("stage a");
    transaction
        .write(&workspace.resolve("blocker/child.txt").unwrap(), "beta")
        .expect("stage b");

    assert!(transaction.commit().is_err());
    assert_eq!(
        fs::read_to_string(workspace.root().join("a.txt")).unwrap(),
        "alpha\n",
        "le premier fichier doit avoir été restauré"
    );
}

#[test]
fn a_rolled_back_creation_removes_the_file_it_created() {
    let (_dir, workspace) = workspace();
    fs::write(workspace.root().join("blocker"), "x").expect("write");

    let mut transaction = Transaction::new();
    transaction
        .write(&workspace.resolve("fresh.txt").unwrap(), "new")
        .expect("stage fresh");
    transaction
        .write(&workspace.resolve("blocker/child.txt").unwrap(), "boom")
        .expect("stage blocked");

    assert!(transaction.commit().is_err());
    assert!(
        !workspace.root().join("fresh.txt").exists(),
        "un fichier créé puis annulé doit disparaître"
    );
}

#[test]
fn writing_a_new_file_creates_its_parent_directories() {
    let (_dir, workspace) = workspace();
    let mut transaction = Transaction::new();
    transaction
        .write(
            &workspace.resolve("deep/nested/file.txt").unwrap(),
            "content\n",
        )
        .expect("stage");
    let results = transaction.commit().expect("commit");
    assert!(results[0].created);
    assert_eq!(
        fs::read_to_string(workspace.root().join("deep/nested/file.txt")).unwrap(),
        "content\n"
    );
}

#[test]
fn an_edit_preserves_crlf_and_bom() {
    let (_dir, workspace) = workspace();
    fs::write(
        workspace.root().join("w.txt"),
        b"\xEF\xBB\xBFalpha\r\nbeta\r\n",
    )
    .expect("write");

    let mut transaction = Transaction::new();
    transaction
        .edit(
            &workspace.resolve("w.txt").unwrap(),
            &[Hunk::new("beta", "BETA")],
        )
        .expect("stage");
    transaction.commit().expect("commit");

    let raw = fs::read(workspace.root().join("w.txt")).expect("read");
    assert_eq!(raw, b"\xEF\xBB\xBFalpha\r\nBETA\r\n".to_vec());
}

#[test]
fn a_no_op_edit_is_an_error_rather_than_a_silent_success() {
    let (_dir, workspace) = workspace();
    fs::write(workspace.root().join("a.txt"), "same\n").expect("write");
    let mut transaction = Transaction::new();
    let error = transaction
        .edit(
            &workspace.resolve("a.txt").unwrap(),
            &[Hunk::new("same", "same")],
        )
        .expect_err("no-op");
    assert!(error.message.contains("ne change rien"));
}

#[test]
fn editing_a_missing_file_points_at_write() {
    let (_dir, workspace) = workspace();
    let mut transaction = Transaction::new();
    let error = transaction
        .edit(
            &workspace.resolve("ghost.txt").unwrap(),
            &[Hunk::new("a", "b")],
        )
        .expect_err("missing");
    assert!(error.message.contains("write"));
}

#[test]
fn a_preview_reports_the_diff_without_writing() {
    let (_dir, workspace) = workspace();
    fs::write(workspace.root().join("a.txt"), "alpha\n").expect("write");
    let mut transaction = Transaction::new();
    transaction
        .edit(
            &workspace.resolve("a.txt").unwrap(),
            &[Hunk::new("alpha", "ALPHA")],
        )
        .expect("stage");

    let preview = transaction.preview();
    assert_eq!(preview[0].added, 1);
    assert_eq!(preview[0].removed, 1);
    assert!(preview[0].diff.contains("+ALPHA"));
    assert_eq!(
        fs::read_to_string(workspace.root().join("a.txt")).unwrap(),
        "alpha\n",
        "un aperçu n'écrit rien"
    );
}

#[test]
fn the_legacy_search_replace_block_still_parses() {
    // Migration path: a model still emitting the fenced text protocol keeps
    // working while providers move to native tool calling.
    let body = "<<<<<<< SEARCH\nold line\n=======\nnew line\n>>>>>>> REPLACE";
    let hunks = parse_search_replace(body);
    assert_eq!(hunks.len(), 1);
    assert_eq!(hunks[0].search, "old line");
    assert_eq!(hunks[0].replace, "new line");
}

#[test]
fn an_unterminated_legacy_block_is_ignored() {
    let hunks = parse_search_replace("<<<<<<< SEARCH\nold\n=======\nnew");
    assert!(hunks.is_empty());
}

#[test]
fn snapshots_capture_the_bytes_needed_for_a_checkpoint() {
    let (_dir, workspace) = workspace();
    fs::write(workspace.root().join("a.txt"), "alpha\n").expect("write");
    let captured = snapshot(&[
        workspace.resolve("a.txt").unwrap(),
        workspace.resolve("missing.txt").unwrap(),
    ])
    .expect("snapshot");
    assert_eq!(captured.len(), 1);
    assert_eq!(captured["a.txt"], b"alpha\n".to_vec());
}
