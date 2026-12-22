use super::*;
use tempfile::TempDir;

fn echo_command(text: &str) -> String {
    if cfg!(windows) {
        format!("echo {text}")
    } else {
        format!("printf '{text}\\n'")
    }
}

fn wait_command() -> &'static str {
    if cfg!(windows) {
        "ping -n 6 127.0.0.1 > nul"
    } else {
        "sleep 5"
    }
}

#[cfg(windows)]
#[test]
fn installed_blender_is_found_without_a_path_entry() {
    let root = TempDir::new().expect("tempdir");
    for version in ["5.2", "5.10"] {
        let directory = root.path().join("Blender Foundation").join(format!("Blender {version}"));
        std::fs::create_dir_all(&directory).expect("version directory");
        std::fs::write(directory.join("blender.exe"), []).expect("executable fixture");
    }
    let found = find_blender_executable([root.path().to_path_buf()]).expect("installed Blender");
    assert!(found.ends_with(Path::new("Blender 5.10").join("blender.exe")));
}

#[tokio::test]
async fn one_shot_command_captures_output_and_status() {
    let dir = TempDir::new().expect("tempdir");
    let runtime = ExecRuntime::new(dir.path()).expect("runtime");
    let output = runtime
        .run(&echo_command("ZAALIS_OK"), None, CancellationToken::new())
        .await
        .expect("run");
    assert!(output.success);
    assert!(output.stdout.contains("ZAALIS_OK"));
    assert!(!output.truncated);
}

#[tokio::test]
async fn timeout_kills_the_child_and_reports_it() {
    let dir = TempDir::new().expect("tempdir");
    let runtime = ExecRuntime::new(dir.path()).expect("runtime");
    let output = runtime
        .run(
            wait_command(),
            Some(Duration::from_millis(50)),
            CancellationToken::new(),
        )
        .await
        .expect("run");
    assert!(output.timed_out);
    assert!(!output.success);
}

#[tokio::test]
async fn cancellation_is_a_typed_error() {
    let dir = TempDir::new().expect("tempdir");
    let runtime = ExecRuntime::new(dir.path()).expect("runtime");
    let cancel = CancellationToken::new();
    let trigger = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(30)).await;
        trigger.cancel();
    });
    let error = runtime
        .run(wait_command(), None, cancel)
        .await
        .expect_err("cancelled");
    assert_eq!(error.code, zaalis_core::ErrorCode::Cancelled);
}

#[tokio::test]
async fn background_process_can_be_polled_and_killed() {
    let dir = TempDir::new().expect("tempdir");
    let runtime = ExecRuntime::new(dir.path()).expect("runtime");
    let started = runtime.start(wait_command()).await.expect("start");
    assert!(
        runtime
            .poll(&started.process_id)
            .await
            .expect("poll")
            .running
    );
    let stopped = runtime.kill(&started.process_id).await.expect("kill");
    assert!(!stopped.running);
    runtime
        .remove_finished(&started.process_id)
        .await
        .expect("remove");
    assert!(runtime.list().await.is_empty());
}

#[tokio::test]
async fn a_command_inherits_the_egress_proxy_when_a_policy_is_active() {
    // The variables are what a cooperating tool reads, so asserting on them
    // is asserting on the mechanism: no proxy variables reach the child,
    // no policy is being applied to it.
    let network = NetworkPolicy {
        policy: Some(zaalis_netpolicy::DomainPolicy::development_default()),
        proxy: tokio::sync::OnceCell::new(),
    };
    let environment = network.environment().await;
    assert!(
        environment
            .iter()
            .any(|(name, value)| name == "HTTPS_PROXY" && value.starts_with("http://127.0.0.1:")),
        "la commande doit être pointée vers le proxy local : {environment:?}"
    );
    assert!(environment.iter().any(|(name, _)| name == "NO_PROXY"));
}

#[tokio::test]
async fn no_policy_means_no_proxy_variables_at_all() {
    // The default has to stay invisible: a user who never asked for egress
    // control must not find their build talking to a proxy.
    let network = NetworkPolicy {
        policy: None,
        proxy: tokio::sync::OnceCell::new(),
    };
    assert!(network.environment().await.is_empty());
}

/// `cmd` knows nothing of `\"`: an argument in quotes must reach the program
/// whole, without a stray quote.
#[tokio::test]
async fn quoted_arguments_reach_the_program_untouched() {
    let dir = TempDir::new().expect("tempdir");
    std::fs::create_dir(dir.path().join("mon dossier")).expect("folder");
    std::fs::write(dir.path().join("mon dossier").join("a b.txt"), "CONTENU\n").expect("file");
    let runtime = ExecRuntime::new(dir.path()).expect("runtime");
    let command = if cfg!(windows) {
        r#"type "mon dossier\a b.txt" && echo "fin""#
    } else {
        r#"cat "mon dossier/a b.txt" && echo '"fin"'"#
    };
    let output = runtime.run(command, None, CancellationToken::new()).await.expect("run");
    assert!(output.success, "{output:?}");
    assert_eq!(output.stdout.split_whitespace().collect::<Vec<_>>(), ["CONTENU", "\"fin\""]);
}

#[tokio::test]
async fn output_is_bounded_in_memory() {
    let dir = TempDir::new().expect("tempdir");
    let runtime = ExecRuntime::new(dir.path()).expect("runtime");
    let command = if cfg!(windows) {
        "for /L %i in (1,1,100000) do @echo 1234567890"
    } else {
        "head -c 1200000 /dev/zero | tr '\\0' x"
    };
    let output = runtime
        .run(command, None, CancellationToken::new())
        .await
        .expect("run");
    assert!(output.truncated);
    assert!(output.stdout.len() <= 256 * 1024);
}

#[tokio::test]
async fn a_program_left_running_does_not_hold_the_command() {
    let dir = TempDir::new().expect("tempdir");
    let runtime = ExecRuntime::new(dir.path()).expect("runtime");
    let command = if cfg!(windows) {
        "start /b ping -n 20 127.0.0.1 & echo parti"
    } else {
        "sleep 20 & echo parti"
    };
    let started = Instant::now();
    let output = runtime.run(command, None, CancellationToken::new()).await.expect("run");
    assert!(started.elapsed() < Duration::from_secs(10), "{output:?}");
    assert!(output.success && output.stdout.contains("parti"), "{output:?}");
    assert!(output.note.is_some_and(|note| note.contains("process")));
}

#[tokio::test]
async fn the_last_poll_holds_the_last_words() {
    let dir = TempDir::new().expect("tempdir");
    let runtime = ExecRuntime::new(dir.path()).expect("runtime");
    for _ in 0..10 {
        let started = runtime.start(&echo_command("cause")).await.expect("start");
        let mut seen = String::new();
        loop {
            let poll = runtime.poll(&started.process_id).await.expect("poll");
            seen += &poll.stdout;
            if !poll.running {
                break;
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(seen.contains("cause"));
    }
}

#[cfg(windows)]
#[tokio::test]
async fn a_command_on_several_lines_is_refused_rather_than_cut() {
    let dir = TempDir::new().expect("tempdir");
    let runtime = ExecRuntime::new(dir.path()).expect("runtime");
    let error = runtime.run("echo a\necho b", None, CancellationToken::new()).await.expect_err("refused");
    assert!(error.message.contains("première ligne"));
}
