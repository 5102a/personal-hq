use personal_hq_desktop_lib::sanitize::sanitize_text;
use personal_hq_desktop_lib::sf_client::{
    validate_api_path, validate_loopback_base_url, validate_loopback_base_url_async, AuthMode,
    CredentialSource, DaemonDescriptorCredentialSource, RotatingCredentialSource, SfClient,
    SfClientConfig, SfErrorCode,
};
use reqwest::Method;
use serde_json::json;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Debug, Clone)]
struct ObservedRequest {
    raw: String,
    path: String,
    authorization: Option<String>,
}

async fn read_http_request(stream: &mut tokio::net::TcpStream) -> Option<ObservedRequest> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(idx) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break idx + 4;
        }
        if buf.len() > 64 * 1024 {
            return None;
        }
    };
    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let content_length = head
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().ok())
                .flatten()
        })
        .unwrap_or(0);
    while buf.len() < header_end + content_length {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let path = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or_default()
        .to_string();
    let authorization = head.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("authorization")
            .then(|| value.trim().to_string())
    });
    Some(ObservedRequest {
        raw: String::from_utf8_lossy(&buf).to_string(),
        path,
        authorization,
    })
}

async fn write_json_response(
    stream: &mut tokio::net::TcpStream,
    status: &str,
    body: &str,
    extra: &str,
) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{extra}\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

async fn spawn_scripted_server(
    responses: Vec<(&'static str, String, String)>,
) -> (
    SocketAddr,
    Arc<Mutex<Vec<ObservedRequest>>>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let observed = Arc::new(Mutex::new(Vec::new()));
    let observed_clone = observed.clone();
    let handle = tokio::spawn(async move {
        for (status, body, extra) in responses {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            if let Some(request) = read_http_request(&mut stream).await {
                observed_clone.lock().unwrap().push(request);
            }
            write_json_response(&mut stream, status, &body, &extra).await;
        }
    });
    (addr, observed, handle)
}

fn test_config(addr: SocketAddr, source: Arc<dyn CredentialSource>) -> SfClientConfig {
    let mut config = SfClientConfig::with_static_base(format!("http://{addr}"), "unused");
    config.credential_source = source;
    config.timeout = Duration::from_secs(2);
    config
}

#[tokio::test]
async fn readonly_401_reloads_credentials_once_and_retries_successfully() {
    let (addr, observed, server) = spawn_scripted_server(vec![
        (
            "401 Unauthorized",
            r#"{"error":"stale token"}"#.to_string(),
            String::new(),
        ),
        ("200 OK", r#"{"ok":true}"#.to_string(), String::new()),
    ])
    .await;
    let source = Arc::new(RotatingCredentialSource::new([
        "older-token",
        "rotated-token",
    ]));
    let client = SfClient::new(test_config(addr, source.clone()));
    let response = client
        .get_json("/api/v1/health", AuthMode::RequiredBearer)
        .await
        .unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(response.body, json!({"ok": true}));
    assert!(response.retried_after_refresh);
    assert_eq!(source.reads(), 2);
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    assert_eq!(
        requests[0].authorization.as_deref(),
        Some("Bearer older-token")
    );
    assert_eq!(
        requests[1].authorization.as_deref(),
        Some("Bearer rotated-token")
    );
    assert!(requests
        .iter()
        .all(|request| request.path == "/api/v1/health"));
    assert!(!requests[0].raw.contains("rotated-token"));
    assert!(!requests[1].raw.contains("older-token"));
    server.abort();
}

#[tokio::test]
async fn write_401_is_never_replayed() {
    let (addr, observed, server) = spawn_scripted_server(vec![(
        "401 Unauthorized",
        r#"{"error":"write rejected"}"#.to_string(),
        String::new(),
    )])
    .await;
    let source = Arc::new(RotatingCredentialSource::new(["old-token", "new-token"]));
    let client = SfClient::new(test_config(addr, source.clone()));
    let err = client
        .post_json("/api/v1/sessions", &json!({"instruction":"synthetic"}))
        .await
        .unwrap_err();
    assert_eq!(err.code, SfErrorCode::Unauthorized);
    assert!(!err.retried_after_refresh);
    assert_eq!(source.reads(), 1);
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 1);
    assert_eq!(
        requests[0].authorization.as_deref(),
        Some("Bearer old-token")
    );
    server.abort();
}

#[tokio::test]
async fn second_401_after_refresh_is_marked_and_not_retried_again() {
    let (addr, observed, server) = spawn_scripted_server(vec![
        (
            "401 Unauthorized",
            r#"{"error":"first"}"#.to_string(),
            String::new(),
        ),
        (
            "401 Unauthorized",
            r#"{"error":"second"}"#.to_string(),
            String::new(),
        ),
    ])
    .await;
    let source = Arc::new(RotatingCredentialSource::new([
        "token-a", "token-b", "token-c",
    ]));
    let client = SfClient::new(test_config(addr, source.clone()));
    let err = client
        .get_json("/api/v1/health", AuthMode::RequiredBearer)
        .await
        .unwrap_err();
    assert_eq!(err.code, SfErrorCode::Unauthorized);
    assert_eq!(err.status, Some(401));
    assert!(err.retried_after_refresh);
    assert_eq!(source.reads(), 2);
    assert_eq!(observed.lock().unwrap().len(), 2);
    server.abort();
}

#[tokio::test]
async fn v2_read_requests_upgrade_to_required_bearer_and_keep_token_out_of_url() {
    let (addr, observed, server) = spawn_scripted_server(vec![(
        "200 OK",
        r#"{"items":[]}"#.to_string(),
        String::new(),
    )])
    .await;
    let source = Arc::new(RotatingCredentialSource::new(["v2-token"]));
    let client = SfClient::new(test_config(addr, source));
    let response = client
        .get_json("/api/v2/factories/f1/projects", AuthMode::None)
        .await
        .unwrap();
    assert_eq!(response.status, 200);
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].path, "/api/v2/factories/f1/projects");
    assert!(!requests[0].path.contains("v2-token"));
    assert_eq!(
        requests[0].authorization.as_deref(),
        Some("Bearer v2-token")
    );
    server.abort();
}

#[tokio::test]
async fn redirects_and_non_loopback_targets_are_blocked_before_escape() {
    let lan_redirect = ["192", "168", "1", "200"].join(".");
    for status in ["302 Found", "307 Temporary Redirect"] {
        let location = format!("Location: http://{lan_redirect}/steal\r\n");
        let (addr, observed, server) =
            spawn_scripted_server(vec![(status, String::new(), location)]).await;
        let client = SfClient::new(SfClientConfig::with_static_base(
            format!("http://{addr}"),
            "synthetic-token",
        ));
        let err = client
            .get_json("/api/v1/health", AuthMode::None)
            .await
            .unwrap_err();
        assert_eq!(err.code, SfErrorCode::RedirectBlocked);
        assert_eq!(
            err.status,
            Some(if status.starts_with("302") { 302 } else { 307 })
        );
        assert_eq!(observed.lock().unwrap().len(), 1);
        server.abort();
    }

    let lan_a = ["192", "168", "1", "20"].join(".");
    let metadata = ["169", "254", "169", "254"].join(".");
    let candidates = [
        "http://0.0.0.0:18920".to_string(),
        "http://127.0.0.2:18920".to_string(),
        format!("http://{lan_a}:18920"),
        format!("http://{metadata}:18920"),
        "http://[::]:18920".to_string(),
        "http://[fe80::1]:18920".to_string(),
        "http://[2001:db8::1]:18920".to_string(),
        "http://example.invalid:18920".to_string(),
        "https://evil.example:18920".to_string(),
        "ftp://127.0.0.1:18920".to_string(),
        "http://user:pass@127.0.0.1:18920".to_string(),
        "http://127.0.0.1:18920/path".to_string(),
        "http://127.0.0.1:18920/?token=secret".to_string(),
        "http://localhost.:18920".to_string(),
    ];
    for candidate in candidates {
        assert!(
            validate_loopback_base_url(&candidate).is_err(),
            "must reject {candidate}"
        );
    }
    for bad_path in [
        "http://127.0.0.1:18920/api/v1/health",
        "//evil.invalid/api/v1/health",
        "/api/v1/../secret",
        "/api/v1/%2e%2e/secret",
        "/api/v2/%2fetc/passwd",
        "/health",
        "/api/v1/health#frag",
        "/api/v1/health\r\nX: y",
        "/api/v1/health\\..\\secret",
        "/api/v1/health?x=1%00",
    ] {
        let _ = validate_api_path(bad_path).unwrap_err();
    }
}

#[tokio::test]
async fn timeout_and_dynamic_daemon_descriptor_do_not_leak_token() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (_stream, _) = listener.accept().await.unwrap();
        tokio::time::sleep(Duration::from_secs(3)).await;
    });
    let mut config = SfClientConfig::with_static_base(format!("http://{addr}"), "unused");
    config.timeout = Duration::from_millis(100);
    let client = SfClient::new(config);
    let err = client
        .get_json("/api/v1/health", AuthMode::RequiredBearer)
        .await
        .unwrap_err();
    assert_eq!(err.code, SfErrorCode::Timeout);
    assert!(err.retryable);
    server.abort();

    let dir = tempdir().unwrap();
    let descriptor = dir.path().join("daemon.json");
    let secret = format!("daemon-{}", "b".repeat(32));
    std::fs::write(
        &descriptor,
        serde_json::to_vec(&json!({
            "url": "http://127.0.0.1:18920",
            "wsUrl": "ws://127.0.0.1:18920/api/v1/ws",
            "token": secret,
            "homeDir": "C:\\Users\\private-user\\.software-factory"
        }))
        .unwrap(),
    )
    .unwrap();
    let source = DaemonDescriptorCredentialSource::from_path(descriptor);
    assert_eq!(source.load().unwrap(), secret);
    assert!(!format!("{source:?}").contains(&secret));
    assert!(!format!("{source:?}").contains("private-user"));
    let summary = SfClient::discover_descriptor_from(&source).unwrap();
    assert_eq!(summary.host, "127.0.0.1");
    assert_eq!(summary.port, 18920);
    assert!(summary.has_token);
    assert!(!format!("{summary:?}").contains(&secret));
    assert_eq!(
        sanitize_text(&format!("failed with token={secret}")),
        "failed with token=REDACTED"
    );
}

#[tokio::test]
async fn ipv6_loopback_rest_and_valid_query_paths_preserve_session_id() {
    let listener = TcpListener::bind("[::1]:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");
    assert_eq!(
        validate_loopback_base_url_async(&base_url).await.unwrap(),
        format!("{base_url}/")
    );

    let observed = Arc::new(Mutex::new(Vec::new()));
    let observed_clone = observed.clone();
    let server = tokio::spawn(async move {
        for _ in 0..2 {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            if let Some(request) = read_http_request(&mut stream).await {
                observed_clone.lock().unwrap().push(request);
            }
            write_json_response(
                &mut stream,
                "200 OK",
                r#"{"sessionId":"sess-ipv6-1","factoryId":"f-1","projectId":"p-1","runId":"r-1","authToken":"plain-secret"}"#,
                "",
            )
            .await;
        }
    });

    let client = SfClient::new(SfClientConfig::with_static_base(base_url, "ipv6-token"));
    let query_path = "/api/v1/factories/f-1/traces?from=2026-12-19T00:00:00Z&q=hello%20world";
    let resp = client
        .get_json(query_path, AuthMode::RequiredBearer)
        .await
        .unwrap();
    assert_eq!(resp.status, 200);
    assert_eq!(resp.body["sessionId"], "sess-ipv6-1");
    assert_eq!(resp.body["factoryId"], "f-1");
    assert_eq!(resp.body["projectId"], "p-1");
    assert_eq!(resp.body["runId"], "r-1");
    assert_eq!(resp.body["authToken"], "REDACTED");

    let breaker_path = "/api/v1/pool/breakers/openai%3Agpt-4/reset";
    let resp2 = client.post_json(breaker_path, &json!({})).await.unwrap();
    assert_eq!(resp2.status, 200);

    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].path, query_path);
    assert_eq!(requests[1].path, breaker_path);
    server.abort();
}

#[tokio::test]
async fn dynamic_daemon_descriptor_discovers_url_and_refreshes_port_on_401() {
    let (addr_b, observed_b, server_b) = spawn_scripted_server(vec![(
        "200 OK",
        r#"{"sessionId":"sess-restarted","ok":true}"#.to_string(),
        String::new(),
    )])
    .await;

    let dir = tempdir().unwrap();
    let descriptor_path = dir.path().join("daemon.json");

    // Server A returns 401 and atomically updates daemon.json to point to Server B (new port + token).
    let listener_a = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr_a = listener_a.local_addr().unwrap();
    std::fs::write(
        &descriptor_path,
        serde_json::to_vec(&json!({
            "url": format!("http://{addr_a}"),
            "token": "token-port-a"
        }))
        .unwrap(),
    )
    .unwrap();

    let descriptor_for_a = descriptor_path.clone();
    let observed_a = Arc::new(Mutex::new(Vec::new()));
    let observed_a_clone = observed_a.clone();
    let server_a = tokio::spawn(async move {
        if let Ok((mut stream, _)) = listener_a.accept().await {
            if let Some(request) = read_http_request(&mut stream).await {
                observed_a_clone.lock().unwrap().push(request);
            }
            std::fs::write(
                &descriptor_for_a,
                serde_json::to_vec(&json!({
                    "url": format!("http://{addr_b}"),
                    "token": "token-port-b"
                }))
                .unwrap(),
            )
            .unwrap();
            write_json_response(
                &mut stream,
                "401 Unauthorized",
                r#"{"error":"rotated"}"#,
                "",
            )
            .await;
        }
    });

    let config = SfClientConfig {
        base_url: None,
        credential_source: Arc::new(DaemonDescriptorCredentialSource::from_path(
            descriptor_path.clone(),
        )),
        timeout: Duration::from_secs(2),
        ws_idle_timeout: Duration::from_secs(2),
        buffer: Default::default(),
    };
    let client = SfClient::new(config);
    let response = client
        .get_json("/api/v1/health", AuthMode::RequiredBearer)
        .await
        .unwrap();
    assert_eq!(response.status, 200);
    assert!(response.retried_after_refresh);
    assert_eq!(response.body["sessionId"], "sess-restarted");
    assert_eq!(
        observed_a.lock().unwrap()[0].authorization.as_deref(),
        Some("Bearer token-port-a")
    );
    assert_eq!(
        observed_b.lock().unwrap()[0].authorization.as_deref(),
        Some("Bearer token-port-b")
    );

    server_a.abort();
    server_b.abort();
}

#[test]
fn daemon_descriptor_rejects_symlinks_oversize_and_parent_traversal() {
    let dir = tempdir().unwrap();

    // 1. Oversize (> 64 KiB) rejected.
    let oversized = dir.path().join("oversized.json");
    let big = format!(
        r#"{{"url":"http://127.0.0.1:18920","token":"tok","pad":"{}"}}"#,
        "x".repeat(70 * 1024)
    );
    std::fs::write(&oversized, big).unwrap();
    let err = DaemonDescriptorCredentialSource::from_path(oversized)
        .load()
        .unwrap_err();
    assert_eq!(err.code, SfErrorCode::CredentialFormat);

    // 2. Parent traversal path component rejected.
    let traversal = dir.path().join("..").join("daemon.json");
    let err = DaemonDescriptorCredentialSource::from_path(traversal)
        .load()
        .unwrap_err();
    assert_eq!(err.code, SfErrorCode::InvalidCredential);

    // 3. Symlink (or NTFS directory junction on unprivileged Windows) rejected.
    let real_dir = dir.path().join("real-home");
    std::fs::create_dir(&real_dir).unwrap();
    let real_file = real_dir.join("daemon.json");
    std::fs::write(
        &real_file,
        br#"{"url":"http://127.0.0.1:18920","token":"real-tok"}"#,
    )
    .unwrap();

    #[cfg(unix)]
    {
        let link_file = dir.path().join("link-daemon.json");
        std::os::unix::fs::symlink(&real_file, &link_file).unwrap();
        let err = DaemonDescriptorCredentialSource::from_path(link_file)
            .load()
            .unwrap_err();
        assert_eq!(err.code, SfErrorCode::InvalidCredential);

        let link_dir = dir.path().join("link-home");
        std::os::unix::fs::symlink(&real_dir, &link_dir).unwrap();
        let err = DaemonDescriptorCredentialSource::from_home(&link_dir)
            .load()
            .unwrap_err();
        assert_eq!(err.code, SfErrorCode::InvalidCredential);
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        // Directory junction works without SeCreateSymbolicLinkPrivilege on Windows.
        let junction_dir = dir.path().join("junction-home");
        let status = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                junction_dir.to_str().unwrap(),
                real_dir.to_str().unwrap(),
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .expect("create NTFS directory junction");
        assert!(
            status.status.success(),
            "mklink /J failed: {}",
            String::from_utf8_lossy(&status.stderr)
        );
        let err = DaemonDescriptorCredentialSource::from_home(&junction_dir)
            .load()
            .unwrap_err();
        assert_eq!(err.code, SfErrorCode::InvalidCredential);

        // Also test file symlink when Developer Mode / privilege permits it.
        let link_file = dir.path().join("link-daemon.json");
        if std::os::windows::fs::symlink_file(&real_file, &link_file).is_ok() {
            let err = DaemonDescriptorCredentialSource::from_path(link_file)
                .load()
                .unwrap_err();
            assert_eq!(err.code, SfErrorCode::InvalidCredential);
        }
    }
}

#[tokio::test]
async fn put_delete_and_unauthenticated_write_guards_enforce_contract() {
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", r#"{"updated":true}"#.to_string(), String::new()),
        ("200 OK", r#"{"deleted":true}"#.to_string(), String::new()),
    ])
    .await;
    let source = Arc::new(RotatingCredentialSource::new(["write-token"]));
    let client = SfClient::new(test_config(addr, source));

    // Unauthenticated write is rejected before opening any socket.
    let err = client
        .request_json(
            Method::POST,
            "/api/v1/sessions",
            Some(&json!({})),
            AuthMode::None,
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, SfErrorCode::InvalidPath);
    assert!(observed.lock().unwrap().is_empty());

    let put_resp = client
        .put_json("/api/v1/sessions/s1", &json!({"name": "x"}))
        .await
        .unwrap();
    assert_eq!(put_resp.body["updated"], true);
    let del_resp = client.delete_json("/api/v1/sessions/s1").await.unwrap();
    assert_eq!(del_resp.body["deleted"], true);
    assert_eq!(observed.lock().unwrap().len(), 2);
    server.abort();
}
