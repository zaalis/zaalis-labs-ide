use super::*;
#[test]
fn private_networks_are_rejected_and_html_is_bounded_text() {
    for ip in ["127.0.0.1", "10.0.0.1", "169.254.169.254", "::1", "fc00::1"] {
        assert!(!is_public(ip.parse().unwrap()));
    }
    assert_eq!(
        html_to_text("<style>x{}</style><p>Hello &amp; monde</p>").unwrap(),
        "Hello & monde"
    );
}

#[tokio::test]
async fn ssrf_guard_refuses_dangerous_urls() {
    // Non-http(s) schemes, credentials and fragments are rejected before any
    // DNS lookup; private/loopback/metadata IP literals resolve offline and
    // are rejected on their address.
    for bad in [
        "file:///etc/passwd",
        "ftp://example.com/x",
        "http://user:pass@example.com/",
        "https://example.com/#frag",
        "http://localhost/admin",
        "http://127.0.0.1/",
        "http://10.0.0.1/",
        "http://192.168.1.1/",
        "http://169.254.169.254/latest/meta-data/",
    ] {
        let url = reqwest::Url::parse(bad).expect("parse");
        assert!(
            validate_and_resolve(&url).await.is_err(),
            "{bad} doit être refusé"
        );
    }
}

#[test]
fn ipv4_mapped_ipv6_uses_the_ipv4_public_policy() {
    assert!(!is_public(
        "::ffff:127.0.0.1".parse().expect("mapped loopback")
    ));
    assert!(!is_public(
        "::ffff:10.0.0.1".parse().expect("mapped private")
    ));
    assert!(!is_public(
        "::ffff:169.254.169.254".parse().expect("mapped metadata")
    ));
    assert!(is_public("::ffff:8.8.8.8".parse().expect("mapped public")));
}

#[test]
fn every_web_and_image_tool_is_registered_with_a_schema() {
    let runtime = zaalis_tools::ToolRuntime::new(zaalis_guard::Guard::new());
    register_web_tools(&runtime).expect("register");
    let names: Vec<_> = runtime
        .definitions()
        .into_iter()
        .map(|definition| definition.name)
        .collect();
    for expected in [
        "web_search",
        "web_fetch",
        "deep_search",
        "image_search",
        "fetch_asset",
        "download_asset",
        "video_info",
    ] {
        assert!(names.contains(&expected.to_owned()), "{expected} manquant");
    }
}

#[test]
fn known_video_platforms_use_their_oembed_endpoint() {
    let youtube = reqwest::Url::parse("https://www.youtube.com/watch?v=abc123").unwrap();
    let endpoint = known_oembed_endpoint(&youtube).expect("youtube oembed");
    assert!(endpoint
        .as_str()
        .starts_with("https://www.youtube.com/oembed"));
    assert!(endpoint.as_str().contains("format=json"));

    let vimeo = reqwest::Url::parse("https://vimeo.com/123456").unwrap();
    assert!(known_oembed_endpoint(&vimeo)
        .expect("vimeo oembed")
        .as_str()
        .starts_with("https://vimeo.com/api/oembed.json"));

    // Unknown hosts have no built-in endpoint (discovery handles them).
    let other = reqwest::Url::parse("https://example.com/watch/1").unwrap();
    assert!(known_oembed_endpoint(&other).is_none());
}

#[test]
fn an_oembed_link_is_discovered_in_a_page_head() {
    let html = r#"<head><link rel="alternate" type="application/json+oembed"
            href="https://host.test/oembed?url=x&amp;format=json" title="oEmbed"></head>"#;
    assert_eq!(
        parse_oembed_link(html).as_deref(),
        Some("https://host.test/oembed?url=x&format=json")
    );
    assert!(parse_oembed_link("<head><title>x</title></head>").is_none());
}

#[test]
fn a_filename_is_reduced_to_a_safe_basename() {
    assert_eq!(sanitize_filename("photo.png"), "photo.png");
    // Path components and traversal are stripped to the basename.
    assert_eq!(sanitize_filename("../../etc/passwd"), "passwd");
    assert_eq!(sanitize_filename("a b*c?.jpg"), "a_b_c_.jpg");
    // Leading dots (hidden files) are removed; empty falls back.
    assert_eq!(sanitize_filename("...."), "asset");
}

#[test]
fn the_extension_is_forced_to_match_the_real_mime() {
    assert_eq!(image_extension("image/png"), Some("png"));
    assert_eq!(image_extension("image/jpeg"), Some("jpg"));
    assert_eq!(image_extension("text/html"), None);
    // A stale image extension is replaced with the MIME-derived one…
    assert_eq!(
        ensure_extension("assets/logo.jpg", "png"),
        "assets/logo.png"
    );
    // …a missing one is appended…
    assert_eq!(ensure_extension("assets/logo", "webp"), "assets/logo.webp");
    // …and a non-image suffix is preserved as part of the stem.
    assert_eq!(ensure_extension("assets/v1.2", "png"), "assets/v1.2.png");
}

#[test]
fn a_download_target_defaults_under_assets() {
    let url = reqwest::Url::parse("https://cdn.example.com/a/b/rocket.PNG").unwrap();
    assert_eq!(intended_asset_path(&url, None), "assets/rocket.PNG");
    // An explicit path is honoured verbatim (still confined later by resolve).
    assert_eq!(
        intended_asset_path(&url, Some("static/img/hero.png")),
        "static/img/hero.png"
    );
    // A pathless URL still yields a usable name.
    let bare = reqwest::Url::parse("https://example.com/").unwrap();
    assert_eq!(intended_asset_path(&bare, None), "assets/asset");
}

#[test]
fn ddg_html_results_are_parsed_and_redirects_unwrapped() {
    let html = r#"
          <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&rut=x">Titre <b>A</b></a>
          <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">Un extrait &amp; plus.</a>
          <a class="result__a" href="https://direct.test/b">Titre B</a>
        "#;
    let rows = parse_ddg_html(html, 10);
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["url"], "https://example.com/a");
    assert_eq!(rows[0]["title"], "Titre A");
    assert_eq!(rows[0]["snippet"], "Un extrait & plus.");
    assert_eq!(rows[1]["url"], "https://direct.test/b");
}

#[test]
fn a_ddg_href_is_unwrapped_and_non_http_is_dropped() {
    assert_eq!(
        decode_ddg_href("//duckduckgo.com/l/?uddg=https%3A%2F%2Fsite.test%2Fx"),
        "https://site.test/x"
    );
    assert_eq!(
        decode_ddg_href("https://direct.test/y"),
        "https://direct.test/y"
    );
    assert_eq!(decode_ddg_href("javascript:alert(1)"), "");
}

// ── Real-network integration tests (run with `cargo test -- --ignored`) ──
// A stable Wikimedia test image and example.com keep them deterministic.

fn net_context(workspace: Workspace) -> ToolContext {
    ToolContext {
        agent_id: zaalis_core::AgentId::from_raw("agt_net"),
        permissions: zaalis_core::PermissionSet::new(zaalis_core::PermissionMode::Bypass),
        workspace,
    }
}

#[tokio::test]
#[ignore = "reseau"]
async fn real_image_search_returns_licensed_results() {
    let result = image_search(
        SearchInput {
            query: "Falcon 9 rocket".into(),
            max_results: Some(3),
        },
        CancellationToken::new(),
    )
    .await
    .expect("image_search");
    let results = result.value["results"].as_array().expect("results");
    assert!(!results.is_empty(), "des images réelles sont attendues");
    let first = &results[0];
    assert!(first["image_url"]
        .as_str()
        .unwrap_or_default()
        .starts_with("http"));
    assert_eq!(first["provenance"], "openverse");
    assert!(first.get("license").is_some());
    assert!(first.get("page_source").is_some());
}

#[tokio::test]
#[ignore = "reseau"]
async fn real_fetch_asset_confirms_an_image() {
    let result = fetch_asset(
        AssetInput {
            url: "https://upload.wikimedia.org/wikipedia/commons/a/a9/Example.jpg".into(),
        },
        CancellationToken::new(),
    )
    .await
    .expect("fetch_asset");
    assert_eq!(result.value["ok"], true);
    assert_eq!(result.value["is_image"], true);
    assert!(result.value["content_type"]
        .as_str()
        .unwrap_or_default()
        .starts_with("image/"));
}

#[tokio::test]
#[ignore = "reseau"]
async fn real_download_rejects_a_non_image() {
    // download_asset must refuse an HTML page: no image MIME, nothing written.
    let dir = tempfile::TempDir::new().unwrap();
    let workspace = Workspace::open(dir.path()).unwrap();
    let outcome = download_asset(
        DownloadInput {
            url: "https://example.com/".into(),
            path: None,
        },
        net_context(workspace),
        CancellationToken::new(),
    )
    .await;
    assert!(outcome.is_err(), "une page HTML n'est pas un asset image");
    assert!(!dir.path().join("assets").exists());
}

#[tokio::test]
#[ignore = "reseau"]
async fn real_download_asset_saves_confined_under_assets() {
    let dir = tempfile::TempDir::new().unwrap();
    let workspace = Workspace::open(dir.path()).unwrap();
    let result = download_asset(
        DownloadInput {
            url: "https://upload.wikimedia.org/wikipedia/commons/a/a9/Example.jpg".into(),
            path: None,
        },
        net_context(workspace),
        CancellationToken::new(),
    )
    .await
    .expect("download_asset");
    let path = result.value["path"].as_str().expect("path");
    assert!(path.starts_with("assets/"));
    assert!(path.ends_with(".jpg"), "extension cohérente avec le MIME");
    let written = dir.path().join(path);
    assert!(written.is_file(), "fichier écrit dans le workspace");
    assert!(written.starts_with(dir.path()), "confiné au workspace");
}

#[tokio::test]
#[ignore = "reseau"]
async fn real_fetch_marks_content_untrusted() {
    let result = fetch(
        FetchInput {
            url: "https://example.com/".into(),
            max_chars: Some(5_000),
        },
        CancellationToken::new(),
    )
    .await
    .expect("fetch");
    assert_eq!(result.value["untrusted"], true);
    assert!(result.value["notice"]
        .as_str()
        .unwrap_or_default()
        .contains("donnees non fiables"));
}

#[tokio::test]
#[ignore = "reseau"]
async fn real_web_search_returns_results() {
    let result = search(
        SearchInput {
            query: "SpaceX Starship".into(),
            max_results: Some(5),
        },
        CancellationToken::new(),
    )
    .await
    .expect("search");
    let results = result.value["results"].as_array().expect("results");
    assert!(
        !results.is_empty(),
        "la recherche doit renvoyer des résultats"
    );
}

#[tokio::test]
#[ignore = "reseau"]
async fn real_video_info_reads_youtube_oembed() {
    let result = video_info(
        AssetInput {
            url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ".into(),
        },
        CancellationToken::new(),
    )
    .await
    .expect("video_info");
    assert_eq!(result.value["available"], true);
    assert!(result.value["title"].as_str().is_some());
    assert!(result.value["embed_html"]
        .as_str()
        .unwrap_or_default()
        .contains("iframe"));
}
