//! M2-03 read-only Bot catalog contract tests against a scripted loopback SF
//! HTTP server. Exercises the real `SfClient` (loopback pin, fixed GET paths,
//! read 401 refresh retry once) and the whitelist projection in `bot_config.rs`.

use personal_hq_desktop_lib::bot_config::{
    BotCatalogDto, BotConfigError, BotConfigService, BotHealthStatus,
};
use personal_hq_desktop_lib::sf_client::{
    CredentialSource, RotatingCredentialSource, SfClient, SfClientConfig,
};
use serde_json::json;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const SECRET_TOKEN: &str = "sk-synthetic-1234";
const SECRET_AUTH: &str = "Bearer super-secret-auth-token";
const SECRET_BACKGROUND: &str = "private persona background";

#[derive(Debug, Clone)]
struct ObservedRequest {
    method: String,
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
        if buf.len() > 128 * 1024 {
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
    let request_line = head.lines().next().unwrap_or_default();
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or_default().to_string();
    let path = parts.next().unwrap_or_default().to_string();
    let authorization = head.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("authorization")
            .then(|| value.trim().to_string())
    });
    Some(ObservedRequest {
        method,
        path,
        authorization,
    })
}

async fn write_json_response(stream: &mut tokio::net::TcpStream, status: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

async fn spawn_scripted_server(
    responses: Vec<(&'static str, String)>,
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
        for (status, body) in responses {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            if let Some(request) = read_http_request(&mut stream).await {
                observed_clone.lock().unwrap().push(request);
            }
            write_json_response(&mut stream, status, &body).await;
        }
    });
    (addr, observed, handle)
}

fn service_with(addr: SocketAddr, source: Arc<dyn CredentialSource>) -> BotConfigService {
    let mut config = SfClientConfig::with_static_base(format!("http://{addr}"), "unused");
    config.credential_source = source;
    config.timeout = Duration::from_secs(2);
    BotConfigService::new(SfClient::new(config))
}

fn service(addr: SocketAddr) -> BotConfigService {
    service_with(
        addr,
        Arc::new(RotatingCredentialSource::new(["synthetic-token"])),
    )
}

fn factories_json() -> String {
    json!({
        "defaultFactoryId": "f1",
        "factories": [
            {"id": "f1", "name": "Factory One"},
            {"id": "f2", "name": "Factory Two"}
        ]
    })
    .to_string()
}

fn config_json() -> String {
    json!({
        "entry": {"configPath": "C:\\Users\\private\\sf\\factory.yaml"},
        "sharedAgentPoolPath": "C:\\Users\\private\\sf\\agents.yaml",
        "rawYaml": "kind: FactoryConfig\nproviders:\n  local-agy:\n    authToken: secret",
        "inheritedProviders": [],
        "resolvedRoles": [{"role": "planner"}],
        "config": {
            "kind": "FactoryConfig",
            "metadata": {"name": "Factory One"},
            "runtime": {"transportMode": "aether-hub"},
            "providers": {
                "local-agy": {
                    "kind": "aether-a2a",
                    "peer": "local",
                    "agentId": "planner-agent",
                    "remoteMode": "patch",
                    "model": "model-a",
                    "reasoningEffort": "high",
                    "authToken": SECRET_AUTH,
                    "apiKey": SECRET_TOKEN,
                    "apiKeyEnv": "OPENAI_API_KEY",
                    "baseUrl": "http://203.0.113.50:9999",
                    "command": "C:\\Users\\private\\bin\\agent.exe",
                    "args": ["--key", SECRET_TOKEN],
                    "env": {"API_KEY": SECRET_TOKEN},
                    "extraHeaders": {"X-Token": SECRET_TOKEN}
                }
            },
            "roles": {
                "planner": {
                    "primary": "local-agy",
                    "fallback": [{"provider": "local-agy", "model": "model-b"}],
                    "model": "model-a",
                    "reasoningEffort": "high",
                    "escalateAfterFailures": 2,
                    "fromFile": "C:\\Users\\private\\roles\\planner.md",
                    "persona": {
                        "title": "Planner",
                        "background": SECRET_BACKGROUND,
                        "instructions": ["private instructions"]
                    },
                    "capabilities": {
                        "tools": {"allow": ["read_file"], "deny": ["shell_write", "edit"]},
                        "mcpServers": {"deny": ["acp"]},
                        "skills": [
                            {"name": "workorder-authoring", "path": "C:\\Users\\private\\skills\\wo.md"}
                        ],
                        "directories": {"read": ["docs/**"], "deny": [".env*"]}
                    }
                }
            }
        }
    })
    .to_string()
}

fn projects_json() -> String {
    json!({
        "factoryId": "f1",
        "projects": [
            {"id": "p1", "name": "Project One", "defaultPipeline": "pl1", "riskLevel": "yellow"}
        ]
    })
    .to_string()
}

fn project_detail_json() -> String {
    json!({
        "summary": {"id": "p1", "name": "Project One", "defaultPipeline": "pl1", "riskLevel": "yellow"},
        "rawYaml": "kind: ProjectConfig\nsecret: hidden",
        "config": {
            "kind": "ProjectConfig",
            "metadata": {"name": "Project One"},
            "defaults": {
                "pipeline": "pl1",
                "riskLevel": "yellow",
                "scope": {
                    "allowedPaths": ["docs/**"],
                    "forbiddenPaths": [".env*", "holdout/**"]
                },
                "capabilities": {
                    "tools": {"deny": ["shell_write"]},
                    "directories": {"deny": [".env*"]}
                }
            }
        }
    })
    .to_string()
}

fn pipelines_json() -> String {
    json!({
        "factoryId": "f1",
        "pipelines": [
            {"id": "pl1", "name": "Pipeline One", "stages": ["plan", "build"]}
        ]
    })
    .to_string()
}

fn pipeline_detail_json() -> String {
    json!({
        "summary": {"id": "pl1", "name": "Pipeline One", "stages": ["plan", "build"]},
        "rawYaml": "kind: PipelineConfig\nsecret: hidden",
        "config": {
            "kind": "PipelineConfig",
            "metadata": {"name": "Pipeline One"},
            "stages": ["plan", "build"],
            "reasoningEffort": "medium",
            "roles": {"planner": "planner"},
            "roleOverrides": {
                "planner": {
                    "reasoningEffort": "high",
                    "capabilities": {"tools": {"deny": ["edit"]}}
                }
            }
        }
    })
    .to_string()
}

fn specs_json() -> String {
    json!({
        "factoryId": "f1",
        "specs": [
            {
                "id": "wo-1",
                "title": "Synthetic WorkOrder",
                "riskLevel": "yellow",
                "projectId": "p1",
                "pipelineId": "pl1",
                "fileName": "wo-1.yaml",
                "specPath": "C:\\Users\\private\\sf\\specs\\wo-1.yaml",
                "repo": "C:\\Users\\private\\repo",
                "goal": "hidden goal",
                "requirementsCount": 1,
                "deterministicChecksCount": 2,
                "holdoutChecksCount": 0,
                "reviewEnabled": true,
                "valid": true
            }
        ]
    })
    .to_string()
}

fn agents_json() -> String {
    json!({
        "factoryId": "f1",
        "factory": "Factory One",
        "transportMode": "aether-hub",
        "sharedAgentPoolPath": "C:\\Users\\private\\sf\\agents.yaml",
        "providers": [
            {
                "id": "local-agy",
                "kind": "aether-a2a",
                "fromSharedPool": true,
                "model": "model-a",
                "reasoningEffort": "high"
            }
        ],
        "roles": [
            {"role": "planner", "sourceFormat": "yaml", "title": "Planner"}
        ],
        "aetherHub": {
            "online": true,
            "descriptorPath": "C:\\Users\\private\\hub\\descriptor.json",
            "baseUrl": "http://127.0.0.1:9999",
            "deviceName": "synthetic-device",
            "endpointId": "synthetic-endpoint",
            "appVersion": "0.0.0",
            "catalog": {
                "device_name": "synthetic-device",
                "endpoint_id": "synthetic-endpoint",
                "gateway_url": "http://127.0.0.1:9999",
                "local_agents": [
                    {
                        "id": "planner-agent",
                        "name": "Planner Agent",
                        "description": "hidden description",
                        "adapter": "codex",
                        "skills": [],
                        "streaming": true,
                        "auto_wake": true,
                        "available": true,
                        "model": "model-a"
                    }
                ],
                "remote_peers": [
                    {
                        "peer_id": "peer-1",
                        "peer_label": "remote-peer",
                        "discovery_enabled": true,
                        "online": true,
                        "agents": [
                            {"id": "remote-agent", "name": "Remote", "available": false}
                        ]
                    }
                ]
            }
        }
    })
    .to_string()
}

fn base_responses(agents: (&'static str, String)) -> Vec<(&'static str, String)> {
    vec![
        ("200 OK", factories_json()),
        ("200 OK", config_json()),
        ("200 OK", projects_json()),
        ("200 OK", project_detail_json()),
        ("200 OK", pipelines_json()),
        ("200 OK", pipeline_detail_json()),
        ("200 OK", specs_json()),
        agents,
    ]
}

fn expected_paths() -> [&'static str; 8] {
    [
        "/api/v1/factories",
        "/api/v1/factories/f1/config",
        "/api/v1/factories/f1/projects",
        "/api/v1/factories/f1/projects/p1",
        "/api/v1/factories/f1/pipelines",
        "/api/v1/factories/f1/pipelines/pl1",
        "/api/v1/factories/f1/specs",
        "/api/v1/factories/f1/agents",
    ]
}

#[tokio::test]
async fn catalog_reads_fixed_get_paths_and_strips_secrets() {
    let (addr, observed, server) =
        spawn_scripted_server(base_responses(("200 OK", agents_json()))).await;
    let catalog = service(addr)
        .catalog(Some("f1".to_string()))
        .await
        .expect("catalog");
    server.abort();

    let requests = observed.lock().unwrap().clone();
    let paths: Vec<&str> = requests
        .iter()
        .map(|request| request.path.as_str())
        .collect();
    assert_eq!(paths, expected_paths());
    assert!(requests.iter().all(|request| request.method == "GET"));
    assert!(requests
        .iter()
        .all(|request| request.authorization.as_deref() == Some("Bearer synthetic-token")));

    assert_eq!(catalog.factory_id, "f1");
    assert_eq!(catalog.factory_name.as_deref(), Some("Factory One"));
    assert_eq!(catalog.transport_mode.as_deref(), Some("aether-hub"));
    assert_eq!(catalog.providers.len(), 1);
    let provider = &catalog.providers[0];
    assert_eq!(provider.id, "local-agy");
    assert_eq!(provider.kind.as_deref(), Some("aether-a2a"));
    assert_eq!(provider.model.as_deref(), Some("model-a"));
    assert_eq!(provider.from_shared_pool, Some(true));
    assert_eq!(provider.health, BotHealthStatus::Healthy);
    for field in [
        "args",
        "apiKey",
        "apiKeyEnv",
        "authToken",
        "baseUrl",
        "command",
        "env",
        "extraHeaders",
    ] {
        assert!(
            provider.redacted_fields.contains(&field.to_string()),
            "missing redacted field {field}: {:?}",
            provider.redacted_fields
        );
    }

    assert_eq!(catalog.roles.len(), 1);
    let role = &catalog.roles[0];
    assert_eq!(role.name, "planner");
    assert_eq!(role.health, BotHealthStatus::Healthy);
    assert_eq!(role.source_format.as_deref(), Some("yaml"));
    assert_eq!(role.persona_title.as_deref(), Some("Planner"));
    assert_eq!(role.escalate_after_failures, Some(2));
    assert_eq!(role.fallback.len(), 1);
    for field in [
        "fromFile",
        "persona.background",
        "persona.instructions",
        "capabilities.skills.path",
    ] {
        assert!(
            role.redacted_fields.contains(&field.to_string()),
            "missing role redacted field {field}: {:?}",
            role.redacted_fields
        );
    }
    let caps = role.capabilities.as_ref().expect("capabilities");
    assert_eq!(caps.tools_deny, vec!["shell_write", "edit"]);
    assert_eq!(caps.mcp_deny, vec!["acp"]);
    assert_eq!(caps.deny_dirs, vec![".env*"]);
    assert_eq!(caps.skills, vec!["workorder-authoring"]);

    assert_eq!(catalog.projects.len(), 1);
    let project = &catalog.projects[0];
    assert_eq!(project.id, "p1");
    assert_eq!(project.default_pipeline.as_deref(), Some("pl1"));
    assert_eq!(project.risk_level.as_deref(), Some("yellow"));
    assert_eq!(
        project.forbidden_paths.as_deref(),
        Some(&[".env*".to_string(), "holdout/**".to_string()][..])
    );
    assert_eq!(
        project.allowed_paths.as_deref(),
        Some(&["docs/**".to_string()][..])
    );

    assert_eq!(catalog.pipelines.len(), 1);
    let pipeline = &catalog.pipelines[0];
    assert_eq!(pipeline.id, "pl1");
    assert_eq!(pipeline.reasoning_effort.as_deref(), Some("medium"));
    let override_dto = pipeline
        .role_overrides
        .as_ref()
        .and_then(|map| map.get("planner"))
        .expect("planner override");
    assert_eq!(override_dto.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(
        override_dto
            .capabilities
            .as_ref()
            .expect("override caps")
            .tools_deny,
        vec!["edit"]
    );

    assert_eq!(catalog.work_orders.len(), 1);
    assert_eq!(catalog.work_orders[0].id, "wo-1");
    assert!(!catalog.work_orders[0].detail_available);
    assert!(catalog
        .gaps
        .contains(&"work-order-detail-unavailable".to_string()));

    assert_eq!(catalog.health.aether_hub_online, Some(true));
    assert_eq!(catalog.health.source, "sf-agents");

    let serialized = serde_json::to_string(&catalog).expect("serialize catalog");
    for forbidden in [
        SECRET_TOKEN,
        "super-secret-auth-token",
        "203.0.113.50",
        "C:\\\\Users",
        "private background",
        "private instructions",
        "OPENAI_API_KEY",
        "rawYaml",
        "specPath",
        "sharedAgentPoolPath",
        "descriptorPath",
        "hidden description",
        "hidden goal",
    ] {
        assert!(
            !serialized.contains(forbidden),
            "catalog leaked {forbidden}: {serialized}"
        );
    }
}

#[tokio::test]
async fn default_factory_is_resolved_when_request_is_null() {
    let (addr, observed, server) =
        spawn_scripted_server(base_responses(("200 OK", agents_json()))).await;
    let catalog = service(addr).catalog(None).await.expect("catalog");
    server.abort();
    assert_eq!(catalog.factory_id, "f1");
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 8);
    assert_eq!(requests[0].path, "/api/v1/factories");
}

#[tokio::test]
async fn read_401_retries_once_with_rotated_token() {
    let mut responses = base_responses(("200 OK", agents_json()));
    responses.insert(
        0,
        ("401 Unauthorized", r#"{"error":"stale token"}"#.to_string()),
    );
    let (addr, observed, server) = spawn_scripted_server(responses).await;
    let source = Arc::new(RotatingCredentialSource::new([
        "older-token",
        "rotated-token",
    ]));
    let catalog = service_with(addr, source)
        .catalog(Some("f1".to_string()))
        .await
        .expect("catalog after retry");
    server.abort();
    assert_eq!(catalog.factory_id, "f1");

    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 9);
    assert_eq!(requests[0].path, "/api/v1/factories");
    assert_eq!(
        requests[0].authorization.as_deref(),
        Some("Bearer older-token")
    );
    assert_eq!(requests[1].path, "/api/v1/factories");
    assert_eq!(
        requests[1].authorization.as_deref(),
        Some("Bearer rotated-token")
    );
    assert_eq!(requests[2].path, "/api/v1/factories/f1/config");
    assert_eq!(
        requests[2].authorization.as_deref(),
        Some("Bearer rotated-token")
    );
}

#[tokio::test]
async fn second_401_after_retry_maps_to_sf_auth_stale() {
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("401 Unauthorized", r#"{"error":"stale"}"#.to_string()),
        ("401 Unauthorized", r#"{"error":"still stale"}"#.to_string()),
    ])
    .await;
    let source = Arc::new(RotatingCredentialSource::new([
        "older-token",
        "rotated-token",
    ]));
    let error = service_with(addr, source)
        .catalog(Some("f1".to_string()))
        .await
        .expect_err("auth stale");
    server.abort();
    assert_eq!(error.code(), "SF_AUTH_STALE");
    assert_eq!(observed.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn unknown_or_missing_default_factory_is_not_found() {
    let (addr, observed, server) = spawn_scripted_server(vec![("200 OK", factories_json())]).await;
    let error = service(addr)
        .catalog(Some("f-missing".to_string()))
        .await
        .expect_err("missing factory");
    server.abort();
    assert_eq!(error.code(), "BOT_CONFIG_NOT_FOUND");
    assert_eq!(observed.lock().unwrap().len(), 1);

    let no_default = json!({"factories": [{"id": "f1", "name": "Factory One"}]}).to_string();
    let (addr, observed, server) = spawn_scripted_server(vec![("200 OK", no_default)]).await;
    let error = service(addr).catalog(None).await.expect_err("no default");
    server.abort();
    assert_eq!(error.code(), "BOT_CONFIG_NOT_FOUND");
    assert_eq!(observed.lock().unwrap().len(), 1);

    let dangling_default = json!({
        "defaultFactoryId": "f-missing",
        "factories": [{"id": "f1", "name": "Factory One"}]
    })
    .to_string();
    let (addr, observed, server) = spawn_scripted_server(vec![("200 OK", dangling_default)]).await;
    let error = service(addr)
        .catalog(None)
        .await
        .expect_err("dangling default");
    server.abort();
    assert_eq!(error.code(), "BOT_CONFIG_NOT_FOUND");
    assert_eq!(observed.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn invalid_factory_id_is_rejected_before_any_request() {
    let (addr, observed, server) = spawn_scripted_server(vec![]).await;
    let too_long = "x".repeat(129);
    for bad in ["../escape", "a/b", "a b", "-leading", too_long.as_str()] {
        let error = service(addr)
            .catalog(Some(bad.to_string()))
            .await
            .expect_err("invalid factory id");
        assert_eq!(error.code(), "BOT_CONFIG_INVALID_REQUEST", "{bad}");
    }
    server.abort();
    assert!(observed.lock().unwrap().is_empty());
}

#[tokio::test]
async fn upstream_status_payload_and_redirect_errors_map_to_stable_codes() {
    let cases: Vec<(&'static str, String, &'static str)> = vec![
        (
            "403 Forbidden",
            r#"{"error":"denied"}"#.to_string(),
            "BOT_CONFIG_FORBIDDEN",
        ),
        (
            "429 Too Many Requests",
            r#"{"error":"slow down"}"#.to_string(),
            "BOT_CONFIG_RATE_LIMITED",
        ),
        (
            "500 Internal Server Error",
            r#"{"error":"boom"}"#.to_string(),
            "BOT_CONFIG_UPSTREAM",
        ),
        ("200 OK", "not json".to_string(), "BOT_CONFIG_UPSTREAM"),
        ("302 Found", "{}".to_string(), "BOT_CONFIG_BLOCKED"),
    ];
    for (status, body, expected) in cases {
        let (addr, observed, server) = spawn_scripted_server(vec![(status, body)]).await;
        let error: BotConfigError = service(addr)
            .catalog(Some("f1".to_string()))
            .await
            .expect_err(status);
        server.abort();
        assert_eq!(error.code(), expected, "{status}");
        assert_eq!(observed.lock().unwrap().len(), 1, "{status}");
    }
}

#[tokio::test]
async fn connect_failure_maps_to_sf_unavailable() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    drop(listener);
    let error = service(addr)
        .catalog(Some("f1".to_string()))
        .await
        .expect_err("connect failure");
    assert_eq!(error.code(), "SF_UNAVAILABLE");
}

#[tokio::test]
async fn agents_failure_degrades_health_without_failing_catalog() {
    let responses = base_responses((
        "500 Internal Server Error",
        r#"{"error":"hub probe failed"}"#.to_string(),
    ));
    let (addr, observed, server) = spawn_scripted_server(responses).await;
    let catalog: BotCatalogDto = service(addr)
        .catalog(Some("f1".to_string()))
        .await
        .expect("catalog survives agents failure");
    server.abort();
    assert_eq!(observed.lock().unwrap().len(), 8);

    assert_eq!(catalog.health.aether_hub_online, None);
    assert_eq!(catalog.health.source, "unavailable");
    assert!(catalog
        .gaps
        .contains(&"aether-hub-health-unavailable".to_string()));
    assert_eq!(catalog.providers[0].health, BotHealthStatus::Unknown);
    assert_eq!(catalog.providers[0].from_shared_pool, None);
    assert_eq!(catalog.roles[0].health, BotHealthStatus::Unknown);
    // The rest of the catalog is still fully populated.
    assert_eq!(catalog.projects.len(), 1);
    assert_eq!(catalog.pipelines.len(), 1);
    assert_eq!(catalog.work_orders.len(), 1);
}

#[tokio::test]
async fn malformed_factory_config_maps_to_upstream() {
    let responses = vec![
        ("200 OK", factories_json()),
        ("200 OK", json!({"entry": {}, "rawYaml": "x"}).to_string()),
    ];
    let (addr, observed, server) = spawn_scripted_server(responses).await;
    let error = service(addr)
        .catalog(Some("f1".to_string()))
        .await
        .expect_err("malformed config");
    server.abort();
    assert_eq!(error.code(), "BOT_CONFIG_UPSTREAM");
    assert_eq!(observed.lock().unwrap().len(), 2);
}
