//! Which language server answers for a file, and how to start it.
//!
//! Only programs already on this PC: the ones of PATH, the TypeScript of the
//! project, or what the user wrote in their own `lsp.json`. A project cannot
//! name a program to run.

use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use zaalis_core::{Result, ZaalisError};
use zaalis_fs::Workspace;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Dialect {
    Lsp,
    /// The server inside the `typescript` package, which speaks its own protocol.
    TsServer,
}

#[derive(Debug, Clone)]
pub(super) struct Launch {
    pub name: String,
    pub dialect: Dialect,
    pub program: PathBuf,
    pub args: Vec<String>,
    /// Folder the server works on: the project of the file, not always the
    /// folder opened in the IDE.
    pub root: PathBuf,
    pub language: String,
    pub options: Value,
}

impl Launch {
    /// The command as the user reads it in a permission request.
    pub fn command(&self) -> String {
        std::iter::once(self.program.display().to_string())
            .chain(self.args.iter().cloned())
            .map(|part| if part.contains(' ') { format!("\"{part}\"") } else { part })
            .collect::<Vec<_>>()
            .join(" ")
    }
}

struct Known {
    program: &'static str,
    args: &'static [&'static str],
}

struct Language {
    extensions: &'static [(&'static str, &'static str)],
    /// What marks the folder of a project.
    markers: &'static [&'static str],
    servers: &'static [Known],
    install: &'static str,
}

const STDIO: &[&str] = &["--stdio"];
const NONE: &[&str] = &[];

const LANGUAGES: &[Language] = &[
    Language {
        extensions: &[
            ("ts", "typescript"), ("mts", "typescript"), ("cts", "typescript"), ("tsx", "typescriptreact"),
            ("js", "javascript"), ("mjs", "javascript"), ("cjs", "javascript"), ("jsx", "javascriptreact"),
        ],
        markers: &["tsconfig.json", "jsconfig.json", "package.json"],
        servers: &[Known { program: "typescript-language-server", args: STDIO }],
        install: "npm install --save-dev typescript",
    },
    Language {
        extensions: &[("rs", "rust")],
        markers: &["Cargo.toml"],
        servers: &[Known { program: "rust-analyzer", args: NONE }],
        install: "rustup component add rust-analyzer",
    },
    Language {
        extensions: &[("py", "python"), ("pyi", "python")],
        markers: &["pyproject.toml", "setup.py", "requirements.txt"],
        servers: &[
            Known { program: "basedpyright-langserver", args: STDIO },
            Known { program: "pyright-langserver", args: STDIO },
            Known { program: "pylsp", args: NONE },
        ],
        install: "npm install -g pyright",
    },
    Language {
        extensions: &[("go", "go")],
        markers: &["go.work", "go.mod"],
        servers: &[Known { program: "gopls", args: NONE }],
        install: "go install golang.org/x/tools/gopls@latest",
    },
    Language {
        extensions: &[
            ("c", "c"), ("h", "cpp"), ("cc", "cpp"), ("cpp", "cpp"), ("cxx", "cpp"), ("hpp", "cpp"), ("hh", "cpp"),
        ],
        markers: &["compile_commands.json", "CMakeLists.txt", "Makefile"],
        servers: &[Known { program: "clangd", args: NONE }],
        install: "installer LLVM (clangd)",
    },
    Language {
        extensions: &[("cs", "csharp")],
        markers: &["global.json", "Directory.Build.props"],
        servers: &[Known { program: "csharp-ls", args: NONE }],
        install: "dotnet tool install --global csharp-ls",
    },
    Language {
        extensions: &[("php", "php")],
        markers: &["composer.json"],
        servers: &[Known { program: "intelephense", args: STDIO }],
        install: "npm install -g intelephense",
    },
    Language {
        extensions: &[("rb", "ruby")],
        markers: &["Gemfile"],
        servers: &[Known { program: "ruby-lsp", args: NONE }],
        install: "gem install ruby-lsp",
    },
    Language {
        extensions: &[("lua", "lua")],
        markers: &[".luarc.json"],
        servers: &[Known { program: "lua-language-server", args: NONE }],
        install: "installer lua-language-server",
    },
    Language {
        extensions: &[("zig", "zig")],
        markers: &["build.zig"],
        servers: &[Known { program: "zls", args: NONE }],
        install: "installer zls",
    },
];

/// `lsp.json` of the user: {"servers":{"nom":{"command":…,"args":[…],"extensions":["py"]}}}
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct UserServers {
    #[serde(default)]
    servers: BTreeMap<String, UserServer>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct UserServer {
    command: String,
    #[serde(default)]
    args: Vec<String>,
    extensions: Vec<String>,
    #[serde(default)]
    options: Value,
}

impl UserServers {
    pub fn load(user_root: Option<&Path>) -> Result<Self> {
        let Some(path) = user_root.map(|root| root.join("lsp.json")) else {
            return Ok(Self::default());
        };
        match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text)
                .map_err(|error| ZaalisError::invalid(format!("lsp.json invalide : {error}"))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(error.into()),
        }
    }
}

/// One server handles several languages: `.ts` and `.tsx`, C and C++.
pub(super) fn language_id(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    LANGUAGES.iter().flat_map(|known| known.extensions).find(|(ext, _)| *ext == extension).map(|(_, id)| *id)
}

pub(super) fn launch_for(user: &UserServers, workspace: &Workspace, file: &Path) -> Result<Launch> {
    let extension = file
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let known = LANGUAGES
        .iter()
        .find_map(|known| known.extensions.iter().find(|(ext, _)| *ext == extension).map(|(_, id)| (known, *id)));
    let language = known.map_or(extension.as_str(), |(_, id)| id).to_owned();
    let root = project_root(workspace.root(), file, known.map_or(&[], |(known, _)| known.markers));

    for (name, server) in &user.servers {
        if !server.extensions.iter().any(|ext| ext.trim_start_matches('.').eq_ignore_ascii_case(&extension)) {
            continue;
        }
        let program = find_program(&server.command, workspace.root()).ok_or_else(|| {
            ZaalisError::not_found(format!("lsp.json : programme introuvable pour {name} : {}", server.command))
        })?;
        return Ok(Launch {
            name: name.clone(),
            dialect: Dialect::Lsp,
            program,
            args: server.args.clone(),
            root,
            language,
            options: server.options.clone(),
        });
    }
    let Some((known, _)) = known else {
        return Err(ZaalisError::unsupported(format!(
            "aucun serveur de langage connu pour .{extension} : utilise grep et read"
        )));
    };
    if language.starts_with("typescript") || language.starts_with("javascript") {
        if let (Some(server), Some(node)) =
            (project_typescript(workspace.root(), file), find_program("node", workspace.root()))
        {
            return Ok(Launch {
                name: "tsserver".into(),
                dialect: Dialect::TsServer,
                program: node,
                args: vec![
                    server.display().to_string(),
                    "--disableAutomaticTypingAcquisition".into(),
                    "--suppressDiagnosticEvents".into(),
                ],
                root,
                language,
                options: Value::Null,
            });
        }
    }
    for server in known.servers {
        if let Some(program) = find_program(server.program, workspace.root()) {
            return Ok(Launch {
                name: server.program.into(),
                dialect: Dialect::Lsp,
                program,
                args: server.args.iter().map(|arg| (*arg).to_owned()).collect(),
                root,
                language,
                options: options_of(server.program),
            });
        }
    }
    Err(ZaalisError::not_found(format!(
        "aucun serveur de langage installé pour .{extension}. Utilise grep et read ; l'utilisateur peut l'ajouter avec : {}",
        known.install
    )))
}

fn options_of(program: &str) -> Value {
    match program {
        // Its own build folder: it must never hold the lock of a `cargo`
        // command the agent runs, nor start one at each saved file.
        "rust-analyzer" => json!({"checkOnSave":false,"cargo":{"targetDir":true},"files":{"watcher":"server"}}),
        _ => Value::Null,
    }
}

/// The nearest marked folder above the file, without leaving the workspace.
/// For Cargo and Go, the outermost: a workspace is one project.
fn project_root(workspace: &Path, file: &Path, markers: &[&str]) -> PathBuf {
    let outermost = markers.iter().any(|marker| ["Cargo.toml", "go.mod"].contains(marker));
    let mut found = None;
    for folder in file.ancestors().skip(1).take_while(|folder| folder.starts_with(workspace)) {
        if markers.iter().any(|marker| folder.join(marker).is_file()) {
            found = Some(folder.to_path_buf());
            if !outermost {
                break;
            }
        }
    }
    found.unwrap_or_else(|| workspace.to_path_buf())
}

fn project_typescript(workspace: &Path, file: &Path) -> Option<PathBuf> {
    file.ancestors()
        .skip(1)
        .take_while(|folder| folder.starts_with(workspace))
        .map(|folder| folder.join("node_modules/typescript/lib/tsserver.js"))
        .chain(std::env::var_os("APPDATA").map(|roaming| {
            PathBuf::from(roaming).join("npm/node_modules/typescript/lib/tsserver.js")
        }))
        .find(|path| path.is_file())
        .map(|path| dunce::simplified(&path).to_path_buf())
}

/// An absolute program, from PATH only: a file of the project named `node.exe`
/// or `gopls.exe` must not be the one that starts.
fn find_program(name: &str, workspace: &Path) -> Option<PathBuf> {
    let given = Path::new(name);
    if given.is_absolute() {
        return given.is_file().then(|| given.to_path_buf());
    }
    if given.components().count() != 1 {
        return None;
    }
    let suffixes: &[&str] = if cfg!(windows) && given.extension().is_none() { &[".exe", ".cmd", ".bat"] } else { &[""] };
    std::env::split_paths(&std::env::var_os("PATH")?)
        .filter(|folder| folder.is_absolute())
        .flat_map(|folder| suffixes.iter().map(move |suffix| folder.join(format!("{name}{suffix}"))))
        .find(|path| {
            path.is_file() && !dunce::canonicalize(path).is_ok_and(|real| real.starts_with(workspace))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_project_is_the_marked_folder_and_a_cargo_workspace_is_one_project() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        std::fs::create_dir_all(root.join("rust/crates/a/src")).unwrap();
        std::fs::create_dir_all(root.join("web/src")).unwrap();
        for file in ["rust/Cargo.toml", "rust/crates/a/Cargo.toml", "package.json", "web/package.json"] {
            std::fs::write(root.join(file), "").unwrap();
        }
        assert_eq!(project_root(&root, &root.join("rust/crates/a/src/lib.rs"), &["Cargo.toml"]), root.join("rust"));
        assert_eq!(project_root(&root, &root.join("web/src/a.ts"), &["package.json"]), root.join("web"));
        assert_eq!(project_root(&root, &root.join("seul.py"), &["pyproject.toml"]), root);
    }

    #[test]
    fn a_program_of_the_project_is_never_started_in_place_of_the_real_one() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let name = if cfg!(windows) { "gopls.exe" } else { "gopls" };
        std::fs::write(root.join(name), "").unwrap();
        assert!(find_program("./gopls", &root).is_none());
        assert!(find_program("sub/gopls", &root).is_none());
        let found = find_program("gopls", &root);
        assert!(found.is_none_or(|path| !path.starts_with(&root)));
    }

    #[test]
    fn a_missing_server_says_how_to_go_on() {
        let dir = tempfile::TempDir::new().unwrap();
        let workspace = Workspace::open(dir.path()).unwrap();
        let error = launch_for(&UserServers::default(), &workspace, &workspace.root().join("a.xyz")).unwrap_err();
        assert!(error.message.contains("grep"));
        let user: UserServers = serde_json::from_value(json!({"servers":{"x":{"command":"zaalis-absent","extensions":[".xyz"]}}})).unwrap();
        let error = launch_for(&user, &workspace, &workspace.root().join("a.xyz")).unwrap_err();
        assert!(error.message.contains("zaalis-absent"));
    }
}
