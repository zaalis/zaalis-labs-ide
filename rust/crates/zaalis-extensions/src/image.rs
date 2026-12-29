//! `image_generate`: a picture made or edited by the image model of the
//! user's xAI account, written in the project. The account stays in the IDE.
use async_trait::async_trait;
use base64::Engine;
use reqwest::Url;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use zaalis_core::{AccessKind, Result, ZaalisError};
use zaalis_guard::AccessRequest;
use zaalis_store::SecretValue;
use zaalis_tools::{Tool, ToolContext, ToolDefinition, ToolResult};

const MAX_SOURCES: usize = 3;
const MAX_SOURCE: u64 = 5 * 1024 * 1024;
const EXTENSIONS: [&str; 4] = ["png", "jpg", "jpeg", "webp"];

#[derive(Debug)]
pub struct ImageTool { endpoint: Url, token: SecretValue, client: reqwest::Client }

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    prompt: String,
    path: String,
    #[serde(default)]
    sources: Vec<String>,
    #[serde(default)]
    ratio: Option<String>,
}

impl ImageTool {
    /// Present only when the user has an xAI account or key.
    pub fn from_env() -> Result<Option<Self>> {
        if std::env::var("ZAALIS_IMAGES").as_deref() != Ok("1") { return Ok(None); }
        let raw = match std::env::var("ZAALIS_WORKSPACE_ENDPOINT") { Ok(value) if !value.is_empty() => value, _ => return Ok(None) };
        let token = std::env::var("ZAALIS_WORKSPACE_TOKEN").map_err(|_| ZaalisError::invalid("jeton image absent"))?;
        Self::new(&raw, token).map(Some)
    }
    fn new(raw: &str, token: String) -> Result<Self> {
        let mut endpoint = Url::parse(raw).map_err(|_| ZaalisError::invalid("URL image invalide"))?;
        if endpoint.scheme() != "http" || endpoint.host_str() != Some("127.0.0.1") || !endpoint.username().is_empty() || endpoint.password().is_some() { return Err(ZaalisError::invalid("les images passent par le loopback")); }
        endpoint.set_path("/api/internal/rust-image");
        if token.len() < 32 { return Err(ZaalisError::invalid("jeton image invalide")); }
        let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(420)).build().map_err(|e| ZaalisError::io(e.to_string()))?;
        Ok(Self { endpoint, token: SecretValue::new(token), client })
    }
}

fn target(input: &Value, context: &ToolContext) -> Result<(Input, zaalis_fs::ResolvedPath)> {
    let args: Input = serde_json::from_value(input.clone())?;
    if args.prompt.trim().is_empty() || args.sources.len() > MAX_SOURCES {
        return Err(ZaalisError::invalid(format!("prompt attendu, et {MAX_SOURCES} sources au plus")));
    }
    let path = context.workspace.resolve(&args.path)?;
    let extension = path.absolute().extension().and_then(|e| e.to_str()).unwrap_or_default().to_ascii_lowercase();
    if !EXTENSIONS.contains(&extension.as_str()) { return Err(ZaalisError::invalid("path : fichier .jpg, .png ou .webp attendu")); }
    if path.exists() { return Err(ZaalisError::invalid("ce fichier existe déjà : choisis un autre nom")); }
    Ok((args, path))
}

fn kind(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0x89, b'P', b'N', b'G', ..] => Some("image/png"),
        [0xFF, 0xD8, 0xFF, ..] => Some("image/jpeg"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("image/webp"),
        _ => None,
    }
}

#[async_trait]
impl Tool for ImageTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "image_generate".into(),
            description: "Créer une image avec le compte xAI de l'utilisateur, ou en transformer (sources), et l'enregistrer dans le projet. Chaque appel consomme son quota : un seul essai, sauf demande contraire.".into(),
            input_schema: json!({"type":"object","properties":{
                "prompt":{"type":"string","maxLength":8000},
                "path":{"type":"string","description":"Nouveau fichier, .jpg de préférence"},
                "sources":{"type":"array","items":{"type":"string"},"maxItems":MAX_SOURCES,"description":"Images du projet à transformer, envoyées à xAI"},
                "ratio":{"type":"string","enum":["auto","1:1","16:9","9:16","4:3","3:4","3:2","2:3"]}
            },"required":["prompt","path"],"additionalProperties":false}),
        }
    }
    fn access(&self, input: &Value, context: &ToolContext) -> Result<AccessRequest> {
        let (args, path) = target(input, context)?;
        for source in &args.sources { context.workspace.resolve(source)?; }
        Ok(AccessRequest::new(context.agent_id.clone(), "image_generate", AccessKind::Write).with_target(path.relative()).sensitive(path.is_sensitive()).networked(true))
    }
    async fn execute(&self, input: Value, context: ToolContext, cancel: CancellationToken) -> Result<ToolResult> {
        let (args, path) = target(&input, &context)?;
        let mut sources = Vec::with_capacity(args.sources.len());
        for source in &args.sources {
            let file = context.workspace.resolve(source)?;
            if std::fs::metadata(file.absolute())?.len() > MAX_SOURCE { return Err(ZaalisError::invalid(format!("image source trop lourde (5 Mo au plus) : {source}"))); }
            let bytes = std::fs::read(file.absolute())?;
            let mime = kind(&bytes).ok_or_else(|| ZaalisError::invalid(format!("source qui n'est pas une image PNG, JPEG ou WebP : {source}")))?;
            sources.push(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)));
        }
        let body = json!({"agent_id":context.agent_id,"prompt":args.prompt,"ratio":args.ratio,"sources":sources});
        let send = async {
            let response = self.client.post(self.endpoint.clone()).bearer_auth(self.token.expose()).json(&body).send().await.map_err(|e| ZaalisError::io(e.to_string()))?;
            let success = response.status().is_success();
            let value: Value = response.json().await.map_err(|e| ZaalisError::io(e.to_string()))?;
            if success { Ok(value) } else { Err(ZaalisError::tool(value["error"].as_str().unwrap_or("image indisponible").to_owned())) }
        };
        let value = tokio::select! { value = send => value?, () = cancel.cancelled() => return Err(ZaalisError::cancelled()) };
        let bytes = base64::engine::general_purpose::STANDARD.decode(value["b64"].as_str().unwrap_or_default()).map_err(|_| ZaalisError::tool("image reçue illisible"))?;
        let mime = kind(&bytes).ok_or_else(|| ZaalisError::tool("la réponse n'est pas une image"))?;
        if let Some(folder) = path.absolute().parent() { std::fs::create_dir_all(folder)?; }
        // Never over a file that appeared in the meantime.
        std::io::Write::write_all(&mut std::fs::OpenOptions::new().write(true).create_new(true).open(path.absolute())?, &bytes)?;
        Ok(ToolResult { summary: format!("Image créée : {}", path.relative()), value: json!({"path":path.relative(),"mime":mime,"bytes":bytes.len()}) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use zaalis_core::{AgentId, PermissionMode, PermissionSet};

    const TOKEN: &str = "0123456789abcdef0123456789abcdef";
    const JPEG: [u8; 5] = [0xFF, 0xD8, 0xFF, 0xE0, 1];

    /// Answers once, and gives back what it was asked.
    async fn server(status: &'static str, reply: Value) -> (String, tokio::task::JoinHandle<String>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://127.0.0.1:{}/", listener.local_addr().unwrap().port());
        let asked = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buffer = [0_u8; 4096];
            loop {
                let count = socket.read(&mut buffer).await.unwrap();
                request.extend_from_slice(&buffer[..count]);
                let text = String::from_utf8_lossy(&request);
                let done = text.split_once("\r\n\r\n").is_some_and(|(head, body)| {
                    head.lines().find_map(|line| line.to_lowercase().strip_prefix("content-length: ").and_then(|n| n.parse::<usize>().ok())).is_some_and(|size| body.len() >= size)
                });
                if done || count == 0 { break; }
            }
            let body = reply.to_string();
            socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
            String::from_utf8(request).unwrap()
        });
        (address, asked)
    }

    fn context(root: &std::path::Path) -> ToolContext {
        ToolContext { agent_id: AgentId::from_raw("agt_image"), permissions: PermissionSet::new(PermissionMode::Bypass), workspace: zaalis_fs::Workspace::open(root).unwrap() }
    }

    #[tokio::test]
    async fn a_picture_is_transformed_and_written_once() {
        let dir = tempfile::TempDir::new().unwrap();
        std::fs::write(dir.path().join("photo.jpg"), JPEG).unwrap();
        let encoded = base64::engine::general_purpose::STANDARD.encode(JPEG);
        let (address, asked) = server("200 OK", json!({"b64":encoded,"mime":"image/jpeg"})).await;
        let tool = ImageTool::new(&address, TOKEN.into()).unwrap();
        let input = json!({"prompt":"en bleu","path":"assets/bleu.jpg","sources":["photo.jpg"]});
        let access = tool.access(&input, &context(dir.path())).unwrap();
        assert_eq!((access.kind, access.target.as_deref()), (AccessKind::Write, Some("assets/bleu.jpg")));
        let result = tool.execute(input.clone(), context(dir.path()), CancellationToken::new()).await.unwrap();
        assert_eq!(result.value, json!({"path":"assets/bleu.jpg","mime":"image/jpeg","bytes":5}));
        assert_eq!(std::fs::read(dir.path().join("assets/bleu.jpg")).unwrap(), JPEG);
        let asked = asked.await.unwrap();
        assert!(asked.starts_with("POST /api/internal/rust-image ") && asked.contains(TOKEN));
        assert!(asked.contains(&format!("data:image/jpeg;base64,{encoded}")));
        assert!(tool.access(&input, &context(dir.path())).is_err(), "an existing file is never replaced");
    }

    #[tokio::test]
    async fn nothing_is_written_when_it_fails() {
        let dir = tempfile::TempDir::new().unwrap();
        std::fs::write(dir.path().join("notes.png"), "texte").unwrap();
        let (address, _asked) = server("400 Bad Request", json!({"error":"quota épuisé"})).await;
        let tool = ImageTool::new(&address, TOKEN.into()).unwrap();
        let error = tool.execute(json!({"prompt":"x","path":"a.png"}), context(dir.path()), CancellationToken::new()).await.unwrap_err();
        assert!(error.message.contains("quota épuisé"));
        for input in [
            json!({"prompt":"x","path":"b.png","sources":["notes.png"]}),
            json!({"prompt":"x","path":"b.exe"}),
            json!({"prompt":"x","path":"../dehors.png"}),
            json!({"prompt":" ","path":"b.png"}),
        ] {
            assert!(tool.execute(input, context(dir.path()), CancellationToken::new()).await.is_err());
        }
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        assert!(ImageTool::new("http://exemple.fr/", TOKEN.into()).is_err());
    }
}
