use super::*;
use zaalis_core::{AgentId, PermissionMode, PermissionSet, ToolCallId};
use zaalis_guard::Guard;
use zaalis_protocol::ToolOutcome;
use zaalis_tools::{ToolDispatch, ToolInvocation, ToolRuntime};

struct Bench {
    _dir: tempfile::TempDir,
    root: PathBuf,
    runtime: ToolRuntime,
    context: ToolContext,
}

fn node_present() -> bool {
    std::process::Command::new("node").arg("--version").output().is_ok_and(|output| output.status.success())
}

fn bench(user: Option<Value>) -> Bench {
    let dir = tempfile::TempDir::new().unwrap();
    let root = dunce::canonicalize(dir.path()).unwrap().join("projet é");
    std::fs::create_dir(&root).unwrap();
    let home = dir.path().join("home");
    std::fs::create_dir(&home).unwrap();
    if let Some(user) = user {
        std::fs::write(home.join("lsp.json"), user.to_string()).unwrap();
    }
    let runtime = ToolRuntime::new(Guard::new());
    runtime.register(LspTool::new(Some(&home))).unwrap();
    let context = ToolContext {
        agent_id: AgentId::from_raw("agt_test"),
        permissions: PermissionSet::new(PermissionMode::Bypass),
        workspace: Workspace::open(&root).unwrap(),
    };
    Bench { _dir: dir, root, runtime, context }
}

fn fake(args: &[&str]) -> Value {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/fake-lsp.cjs");
    let args: Vec<_> = std::iter::once(script.to_string_lossy().into_owned()).chain(args.iter().map(|arg| (*arg).to_owned())).collect();
    json!({"servers":{"faux":{"command":"node","args":args,"extensions":["faux"]}}})
}

impl Bench {
    fn write(&self, name: &str, text: &str) {
        let path = self.root.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    async fn dispatch(&self, input: Value, context: &ToolContext) -> ToolDispatch {
        let invocation = ToolInvocation { call_id: ToolCallId::new(), name: "lsp".into(), input };
        self.runtime.invoke(invocation, context.clone(), CancellationToken::new()).await
    }

    async fn ask(&self, input: Value) -> std::result::Result<(String, Value), String> {
        match self.dispatch(input, &self.context).await {
            ToolDispatch::Complete { outcome: ToolOutcome::Ok { summary, result, .. }, .. } => Ok((summary, result)),
            other => Err(format!("{other:?}")),
        }
    }

    async fn text(&self, input: Value) -> String {
        self.ask(input).await.unwrap().1["result"].as_str().unwrap().to_owned()
    }
}

#[tokio::test]
async fn a_standard_server_is_waited_for_and_follows_the_edits() {
    if !node_present() { return; }
    let bench = bench(Some(fake(&[])));
    bench.write("a.faux", "définir élan\nutiliser élan 🦀 élan\n");
    bench.write("b.faux", "élan ailleurs\n");
    // The server refuses until it is loaded, then twice more.
    let found = bench.text(json!({"operation":"references","path":"a.faux","symbol":"élan"})).await;
    assert_eq!(found, "a.faux\n  1: définir élan\n  2: utiliser élan 🦀 élan\n  2: utiliser élan 🦀 élan");
    // A file edited by another tool since: the answer is about its new text.
    bench.write("a.faux", "\n\ndéfinir élan ERREUR\n");
    assert_eq!(bench.text(json!({"operation":"definition","path":"a.faux","symbol":"élan"})).await, "a.faux\n  3: définir élan ERREUR");
    let (summary, value) = bench.ask(json!({"operation":"diagnostics","path":"a.faux"})).await.unwrap();
    assert_eq!((summary.as_str(), value["result"].as_str().unwrap()), ("1 erreur(s), 0 avertissement(s)", "3:14 erreur [faux] mot interdit"));
    bench.write("a.faux", "définir élan\n");
    assert_eq!(bench.ask(json!({"operation":"diagnostics","path":"a.faux"})).await.unwrap().0, "0 erreur(s), 0 avertissement(s)");
    assert_eq!(bench.text(json!({"operation":"hover","path":"a.faux","symbol":"élan"})).await, "mot élan\n\naide");
    assert_eq!(bench.text(json!({"operation":"symbols","path":"a.faux"})).await, "1: class Boîte\n  2: method ouvrir");
    assert_eq!(bench.text(json!({"operation":"workspace_symbols","path":"a.faux","query":"ouvrir"})).await, "a.faux:2 function Boîte.ouvrir");
    // Not announced by this server.
    assert!(bench.ask(json!({"operation":"implementation","path":"a.faux","symbol":"élan"})).await.unwrap_err().contains("grep"));
    // It dies during a question; the next one starts another.
    assert!(bench.ask(json!({"operation":"workspace_symbols","path":"a.faux","query":"meurs"})).await.is_err());
    assert_eq!(bench.text(json!({"operation":"definition","path":"a.faux","symbol":"élan"})).await, "a.faux\n  1: définir élan");
}

#[tokio::test]
async fn a_server_that_cannot_start_says_why() {
    if !node_present() { return; }
    let bench = bench(Some(fake(&["--broken"])));
    bench.write("a.faux", "mot\n");
    let error = bench.ask(json!({"operation":"hover","path":"a.faux","symbol":"mot"})).await.unwrap_err();
    assert!(error.contains("composant absent"), "{error}");
}

#[tokio::test]
async fn starting_a_server_follows_the_permission_of_a_command() {
    if !node_present() { return; }
    let bench = bench(Some(fake(&[])));
    bench.write("a.faux", "mot\n");
    let question = json!({"operation":"hover","path":"a.faux","symbol":"mot"});
    let with = |mode| ToolContext { permissions: PermissionSet::new(mode), ..bench.context.clone() };
    assert!(matches!(
        bench.dispatch(question.clone(), &with(PermissionMode::ReadOnly)).await,
        ToolDispatch::Complete { outcome: ToolOutcome::Denied { .. }, .. }
    ));
    let ToolDispatch::PermissionRequired(prompt) = bench.dispatch(question.clone(), &with(PermissionMode::Supervised)).await else {
        panic!("the start must be asked");
    };
    assert!(prompt.target.unwrap().contains("fake-lsp.cjs"));
    // Once started, asking it is reading.
    bench.ask(question.clone()).await.unwrap();
    for mode in [PermissionMode::ReadOnly, PermissionMode::Supervised] {
        assert!(matches!(
            bench.dispatch(question.clone(), &with(mode)).await,
            ToolDispatch::Complete { outcome: ToolOutcome::Ok { .. }, .. }
        ));
    }
    // Outside the project: refused like any other read.
    assert!(bench.ask(json!({"operation":"symbols","path":"../home/lsp.json"})).await.is_err());
}

#[tokio::test]
async fn the_copy_of_a_sub_agent_can_be_removed() {
    if !node_present() { return; }
    let bench = bench(Some(fake(&[])));
    bench.write("a.faux", "mot\n");
    bench.text(json!({"operation":"hover","path":"a.faux","symbol":"mot"})).await;
    bench.runtime.release_workspace(&bench.root).await;
    let mut removed = false;
    for _ in 0..50 {
        removed = std::fs::remove_dir_all(&bench.root).is_ok();
        if removed { break; }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(removed, "the server still holds the folder");
}

#[tokio::test]
async fn typescript_answers_with_the_package_of_the_project() {
    let package = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../node_modules/typescript/lib/tsserver.js");
    if !node_present() || !package.is_file() { return; }
    let bench = bench(None);
    bench.write("node_modules/typescript/lib/tsserver.js", &format!("require({:?})", dunce::canonicalize(package).unwrap()));
    bench.write("tsconfig.json", r#"{"compilerOptions":{"strict":true,"noEmit":true},"include":["src"]}"#);
    bench.write("src/panier.ts", "export interface Prix { total(): number }\n/** Somme du panier. */\nexport function somme(a: number, b: number): number { return a + b; }\nexport class Panier implements Prix {\n  total() { return somme(1, 2); }\n}\n");
    bench.write("src/page.ts", "import { somme } from './panier';\nconst é = '🦀', t = somme(3, 4);\nconsole.log(é, t);\n");
    let found = bench.text(json!({"operation":"references","path":"src/panier.ts","symbol":"somme"})).await;
    assert_eq!(found, "src/page.ts\n  1: import { somme } from './panier';\n  2: const é = '🦀', t = somme(3, 4);\nsrc/panier.ts\n  3: export function somme(a: number, b: number): number { return a + b; }\n  5: total() { return somme(1, 2); }");
    // After an emoji on the same line: columns count as the server does.
    let found = bench.text(json!({"operation":"definition","path":"src/page.ts","symbol":"somme","line":2})).await;
    assert!(found.starts_with("src/panier.ts\n  3:"), "{found}");
    let hover = bench.text(json!({"operation":"hover","path":"src/page.ts","symbol":"somme()"})).await;
    assert!(hover.contains("somme(a: number, b: number): number") && hover.contains("Somme du panier."), "{hover}");
    let found = bench.text(json!({"operation":"implementation","path":"src/panier.ts","symbol":"Prix"})).await;
    assert!(found.contains("class Panier"), "{found}");
    let symbols = bench.text(json!({"operation":"symbols","path":"src/panier.ts"})).await;
    assert!(symbols.contains("4: class Panier\n  5: method total"), "{symbols}");
    let found = bench.text(json!({"operation":"workspace_symbols","path":"src/page.ts","query":"Panier"})).await;
    assert!(found.contains("src/panier.ts:4 class Panier"), "{found}");
    assert_eq!(bench.ask(json!({"operation":"diagnostics","path":"src/page.ts"})).await.unwrap().0, "0 erreur(s), 0 avertissement(s)");
    // An error made in another file by an edit is seen where it hurts.
    bench.write("src/panier.ts", "export function somme(a: number): number { return a; }\n");
    let (summary, value) = bench.ask(json!({"operation":"diagnostics","path":"src/page.ts"})).await.unwrap();
    assert!(summary.starts_with("1 erreur(s)") && value["result"].as_str().unwrap().contains("TS2554"), "{summary} {value}");
    assert!(value["note"].is_null());
}

#[tokio::test]
async fn a_project_without_configuration_is_not_presented_as_complete() {
    let package = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../node_modules/typescript/lib/tsserver.js");
    if !node_present() || !package.is_file() { return; }
    let bench = bench(None);
    bench.write("node_modules/typescript/lib/tsserver.js", &format!("require({:?})", dunce::canonicalize(package).unwrap()));
    bench.write("a.js", "function seul() {}\nseul();\n");
    let (_, value) = bench.ask(json!({"operation":"references","path":"a.js","symbol":"seul"})).await.unwrap();
    assert!(value["note"].as_str().is_some_and(|note| note.contains("grep")), "{value}");
}

#[test]
fn a_symbol_is_found_as_a_whole_word_near_the_given_line() {
    let text = "startup\nstart()\nx\n  client.start\n";
    let at = |symbol, line| locate(text, Some(symbol), line).map(|at| (at.line, at.column));
    assert_eq!(at("start", None).unwrap(), (1, 0));
    assert_eq!(at("Client::start()", Some(4)).unwrap(), (3, 9));
    assert_eq!(locate("🦀é f", Some("f"), None).unwrap().column, 4);
    assert!(at("art", None).is_err());
    assert!(locate(text, None, Some(1)).is_err());
}

#[tokio::test]
async fn a_broken_user_file_only_breaks_this_tool() {
    let dir = tempfile::TempDir::new().unwrap();
    std::fs::write(dir.path().join("lsp.json"), "{").unwrap();
    let tool = LspTool::new(Some(dir.path()));
    let workspace = Workspace::open(dir.path()).unwrap();
    std::fs::write(dir.path().join("a.rs"), "").unwrap();
    let error = tool.prepare(&json!({"operation":"symbols","path":"a.rs"}), &workspace).unwrap_err();
    assert!(error.message.contains("lsp.json"));
}
