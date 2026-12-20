//! M2-01 controlled write contract tests against a scripted loopback SF HTTP
//! server. Each test drives the real `SfClient` and `WriteOpsService`, so the
//! wire shape, auth retry rules, local guards and non-replay guarantees are all
//! exercised end to end.

use personal_hq_desktop_lib::sf_client::{
    CredentialSource, RotatingCredentialSource, SfClient, SfClientConfig,
};
use personal_hq_desktop_lib::write_ops::{
    ReconcilePreflightDto, WriteAction, WriteConfirmDto, WriteConfirmRequest, WriteOpsError,
    WriteOpsService, WritePreflightDto, WritePreflightRequest,
};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const DIGEST_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DIGEST_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const DIGEST_C: &str = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

#[derive(Debug, Clone)]
struct ObservedRequest {
    method: String,
    path: String,
    authorization: Option<String>,
    body: Value,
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
    let body_bytes = &buf[header_end..buf.len().min(header_end + content_length)];
    let body = serde_json::from_slice::<Value>(body_bytes).unwrap_or(Value::Null);
    Some(ObservedRequest {
        method,
        path,
        authorization,
        body,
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

fn service_with(addr: SocketAddr, source: Arc<dyn CredentialSource>) -> WriteOpsService {
    let mut config = SfClientConfig::with_static_base(format!("http://{addr}"), "unused");
    config.credential_source = source;
    config.timeout = Duration::from_secs(2);
    WriteOpsService::new(SfClient::new(config))
}

fn service(addr: SocketAddr) -> WriteOpsService {
    service_with(
        addr,
        Arc::new(RotatingCredentialSource::new(["synthetic-token"])),
    )
}

fn detail_json(mutate: impl FnOnce(&mut Value)) -> Value {
    let mut detail = json!({
        "summary": {
            "sessionId": "sess-1",
            "factoryId": "factory-1",
            "projectId": "project-1",
            "specId": "spec-1",
            "status": "paused_for_approval",
            "currentStage": "approval",
            "approved": false,
            "updatedAt": "2026-12-20T00:00:00Z",
            "health": {"status": "active", "reason": "ok", "lastSeq": 4},
            "wait": {
                "approvalId": "approval-1",
                "reason": "yellow_gate_approval",
                "since": "2026-12-20T00:00:00Z",
                "gaps": []
            },
            "actions": {
                "kind": "approval",
                "nextAction": "Approve or reject the waiting plan",
                "receiptDigest": DIGEST_A
            }
        },
        "state": {"approvalProvenance": "audit"},
        "events": [{"seq": 3}, {"seq": 7}]
    });
    mutate(&mut detail);
    detail
}

fn preflight_request(action: &str) -> WritePreflightRequest {
    WritePreflightRequest {
        session_id: "sess-1".to_string(),
        action: action.to_string(),
        factory_id: Some("factory-1".to_string()),
        project_id: Some("project-1".to_string()),
    }
}

fn confirm_request(action: &str, preflight: &WritePreflightDto) -> WriteConfirmRequest {
    WriteConfirmRequest {
        session_id: "sess-1".to_string(),
        action: action.to_string(),
        factory_id: Some("factory-1".to_string()),
        project_id: Some("project-1".to_string()),
        confirm_digest: preflight.confirm_digest.clone(),
        expected_revision: preflight.expected_revision,
        basis: Some("synthetic approval basis".to_string()),
        grant_ref: None,
        expected_snapshot: preflight
            .reconcile
            .as_ref()
            .and_then(|item| item.snapshot_digest.clone()),
    }
}

fn count_posts(requests: &[ObservedRequest]) -> usize {
    requests
        .iter()
        .filter(|request| request.method == "POST")
        .count()
}

#[tokio::test]
async fn preflight_retries_read_401_once_and_returns_snapshot() {
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("401 Unauthorized", r#"{"error":"stale token"}"#.to_string()),
        ("200 OK", detail_json(|_| {}).to_string()),
    ])
    .await;
    let source = Arc::new(RotatingCredentialSource::new([
        "older-token",
        "rotated-token",
    ]));
    let preflight = service_with(addr, source.clone())
        .preflight(preflight_request("approve"))
        .await
        .expect("preflight");
    assert_eq!(preflight.action, "approve");
    assert_eq!(preflight.session_id, "sess-1");
    assert_eq!(preflight.factory_id, "factory-1");
    assert_eq!(preflight.project_id.as_deref(), Some("project-1"));
    assert_eq!(preflight.expected_revision, 7);
    assert_eq!(preflight.confirm_digest.len(), 64);
    assert!(preflight
        .confirm_digest
        .bytes()
        .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()));
    assert!(!preflight.blocked);
    assert!(!preflight.needs_reconciliation);
    assert!(!preflight.requires_grant_ref);
    assert!(preflight.reconcile.is_none());
    assert_eq!(preflight.snapshot.status, "paused_for_approval");
    assert_eq!(
        preflight.snapshot.approval_id.as_deref(),
        Some("approval-1")
    );
    assert_eq!(preflight.snapshot.receipt_digest.as_deref(), Some(DIGEST_A));
    assert_eq!(preflight.snapshot.actions_kind.as_deref(), Some("approval"));
    assert_eq!(preflight.snapshot.approval_provenance, "audit");
    assert_eq!(source.reads(), 2);
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    assert_eq!(
        requests[0].path,
        "/api/v1/sessions/sess-1?factoryId=factory-1"
    );
    assert_eq!(
        requests[0].authorization.as_deref(),
        Some("Bearer older-token")
    );
    assert_eq!(
        requests[1].authorization.as_deref(),
        Some("Bearer rotated-token")
    );
    server.abort();
}

#[tokio::test]
async fn approve_confirm_revalidates_then_posts_once() {
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", detail_json(|_| {}).to_string()),
        ("200 OK", detail_json(|_| {}).to_string()),
        (
            "202 Accepted",
            json!({"sessionId": "sess-1", "factoryId": "factory-1", "status": "running"})
                .to_string(),
        ),
    ])
    .await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request("approve"))
        .await
        .expect("preflight");
    let mut request = confirm_request("approve", &preflight);
    request.basis = Some("  ship it after checks  ".to_string());
    let receipt = svc.confirm(request).await.expect("confirm");
    assert_eq!(receipt.outcome, "approved");
    assert_eq!(receipt.action, "approve");
    assert!(receipt.applied);
    assert_eq!(receipt.status.as_deref(), Some("running"));
    assert_eq!(receipt.http_status, 202);

    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0].method, "GET");
    assert_eq!(requests[1].method, "GET");
    assert_eq!(requests[2].method, "POST");
    assert_eq!(requests[2].path, "/api/v1/sessions/sess-1/approve");
    assert_eq!(
        requests[2].authorization.as_deref(),
        Some("Bearer synthetic-token")
    );
    assert_eq!(requests[2].body["factoryId"], "factory-1");
    assert_eq!(requests[2].body["approvalId"], "approval-1");
    assert_eq!(requests[2].body["decision"], "approve");
    assert_eq!(requests[2].body["expectedReceiptDigest"], DIGEST_A);
    assert_eq!(requests[2].body["comment"], "ship it after checks");
    assert_eq!(requests[2].body["wait"], false);
    assert!(requests[2].body.get("grantRef").is_none());
    server.abort();
}

#[tokio::test]
async fn reject_confirm_posts_reject_decision_with_basis() {
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", detail_json(|_| {}).to_string()),
        ("200 OK", detail_json(|_| {}).to_string()),
        (
            "200 OK",
            json!({"sessionId": "sess-1", "factoryId": "factory-1", "status": "cancelled"})
                .to_string(),
        ),
    ])
    .await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request("reject"))
        .await
        .expect("preflight");
    let mut request = confirm_request("reject", &preflight);
    request.basis = Some("risk too high".to_string());
    let receipt = svc.confirm(request).await.expect("confirm");
    assert_eq!(receipt.outcome, "rejected");
    assert_eq!(receipt.status.as_deref(), Some("cancelled"));
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[2].path, "/api/v1/sessions/sess-1/approve");
    assert_eq!(requests[2].body["decision"], "reject");
    assert_eq!(requests[2].body["comment"], "risk too high");
    server.abort();
}

#[tokio::test]
async fn strict_mode_missing_grant_ref_is_blocked_without_post() {
    let strict_detail = detail_json(|value| {
        value["state"]["approvalProvenance"] = json!("strict");
    });
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", strict_detail.to_string()),
        ("200 OK", strict_detail.to_string()),
    ])
    .await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request("approve"))
        .await
        .expect("preflight");
    assert!(preflight.requires_grant_ref);
    assert!(!preflight.blocked);
    let error = svc
        .confirm(confirm_request("approve", &preflight))
        .await
        .unwrap_err();
    assert_eq!(error.code(), "WRITE_OPS_GRANT_REF_REQUIRED");
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    assert_eq!(count_posts(&requests), 0);
    assert!(requests.iter().all(|request| request.method == "GET"));
    server.abort();
}

#[tokio::test]
async fn strict_mode_valid_grant_ref_is_forwarded_once() {
    let strict_detail = detail_json(|value| {
        value["state"]["approvalProvenance"] = json!("strict");
    });
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", strict_detail.to_string()),
        ("200 OK", strict_detail.to_string()),
        (
            "202 Accepted",
            json!({"sessionId": "sess-1", "factoryId": "factory-1", "status": "running"})
                .to_string(),
        ),
    ])
    .await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request("approve"))
        .await
        .expect("preflight");
    let mut request = confirm_request("approve", &preflight);
    request.grant_ref = Some(DIGEST_C.to_string());
    let receipt = svc.confirm(request).await.expect("confirm");
    assert_eq!(receipt.outcome, "approved");
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 3);
    assert_eq!(count_posts(&requests), 1);
    assert_eq!(requests[2].path, "/api/v1/sessions/sess-1/approve");
    assert_eq!(requests[2].body["grantRef"], DIGEST_C);
    server.abort();
}

#[tokio::test]
async fn audit_mode_never_forwards_grant_ref() {
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", detail_json(|_| {}).to_string()),
        ("200 OK", detail_json(|_| {}).to_string()),
        (
            "202 Accepted",
            json!({"sessionId": "sess-1", "factoryId": "factory-1", "status": "running"})
                .to_string(),
        ),
    ])
    .await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request("approve"))
        .await
        .expect("preflight");
    assert!(!preflight.requires_grant_ref);
    let mut request = confirm_request("approve", &preflight);
    request.grant_ref = Some(DIGEST_C.to_string());
    let receipt = svc.confirm(request).await.expect("confirm");
    assert_eq!(receipt.outcome, "approved");
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 3);
    assert_eq!(count_posts(&requests), 1);
    assert!(requests[2].body.get("grantRef").is_none());
    server.abort();
}

#[tokio::test]
async fn malformed_grant_ref_fails_before_http() {
    let (addr, observed, server) = spawn_scripted_server(vec![]).await;
    let svc = service(addr);
    let mut request = WriteConfirmRequest {
        session_id: "sess-1".to_string(),
        action: "approve".to_string(),
        factory_id: Some("factory-1".to_string()),
        project_id: Some("project-1".to_string()),
        confirm_digest: DIGEST_A.to_string(),
        expected_revision: 7,
        basis: Some("ok".to_string()),
        grant_ref: Some("G".repeat(64)),
        expected_snapshot: None,
    };
    let error = svc.confirm(request.clone()).await.unwrap_err();
    assert_eq!(error.code(), "WRITE_OPS_INVALID_REQUEST");
    request.grant_ref = Some("a".repeat(63));
    assert_eq!(
        svc.confirm(request).await.unwrap_err().code(),
        "WRITE_OPS_INVALID_REQUEST"
    );
    assert!(observed.lock().unwrap().is_empty());
    server.abort();
}

#[tokio::test]
async fn blank_basis_fails_before_any_http_request() {
    let (addr, observed, server) = spawn_scripted_server(vec![]).await;
    let svc = service(addr);
    let mut request = WriteConfirmRequest {
        session_id: "sess-1".to_string(),
        action: "reject".to_string(),
        factory_id: Some("factory-1".to_string()),
        project_id: None,
        confirm_digest: DIGEST_A.to_string(),
        expected_revision: 7,
        basis: Some(" \n\t ".to_string()),
        grant_ref: None,
        expected_snapshot: None,
    };
    assert_eq!(
        svc.confirm(request.clone()).await.unwrap_err().code(),
        "WRITE_OPS_APPROVAL_BASIS_REQUIRED"
    );
    request.basis = None;
    assert_eq!(
        svc.confirm(request).await.unwrap_err().code(),
        "WRITE_OPS_APPROVAL_BASIS_REQUIRED"
    );
    assert!(observed.lock().unwrap().is_empty());
    server.abort();
}

#[tokio::test]
async fn non_decision_basis_is_rejected_before_http() {
    let (addr, observed, server) = spawn_scripted_server(vec![]).await;
    let svc = service(addr);
    for (action, basis) in [("resume", "   "), ("cancel", ""), ("reconcile", "\n")] {
        let request = WriteConfirmRequest {
            session_id: "sess-1".to_string(),
            action: action.to_string(),
            factory_id: Some("factory-1".to_string()),
            project_id: None,
            confirm_digest: DIGEST_A.to_string(),
            expected_revision: 7,
            basis: Some(basis.to_string()),
            grant_ref: None,
            expected_snapshot: if action == "reconcile" {
                Some(DIGEST_B.to_string())
            } else {
                None
            },
        };
        assert_eq!(
            svc.confirm(request).await.unwrap_err().code(),
            "WRITE_OPS_INVALID_REQUEST",
            "{action}"
        );
    }
    assert!(observed.lock().unwrap().is_empty());
    server.abort();
}

#[tokio::test]
async fn cross_action_preflight_replay_is_rejected_without_post() {
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", detail_json(|_| {}).to_string()),
        ("200 OK", detail_json(|_| {}).to_string()),
    ])
    .await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request("approve"))
        .await
        .expect("preflight");
    let mut request = confirm_request("cancel", &preflight);
    request.basis = None;
    let error = svc.confirm(request).await.unwrap_err();
    assert_eq!(error.code(), "WRITE_OPS_CONFLICT");
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    assert_eq!(count_posts(&requests), 0);
    server.abort();
}

#[tokio::test]
async fn stale_digest_or_revision_fails_closed_without_post() {
    let original = detail_json(|_| {});
    let changed = detail_json(|value| {
        value["summary"]["status"] = json!("running");
        value["events"] = json!([{"seq": 3}, {"seq": 8}]);
    });
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", original.to_string()),
        ("200 OK", changed.to_string()),
        ("200 OK", original.to_string()),
        ("200 OK", original.to_string()),
    ])
    .await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request("approve"))
        .await
        .expect("preflight");
    let error = svc
        .confirm(confirm_request("approve", &preflight))
        .await
        .unwrap_err();
    assert_eq!(error.code(), "WRITE_OPS_CONFLICT");

    let preflight = svc
        .preflight(preflight_request("approve"))
        .await
        .expect("preflight again");
    let mut request = confirm_request("approve", &preflight);
    request.expected_revision += 1;
    let error = svc.confirm(request).await.unwrap_err();
    assert_eq!(error.code(), "WRITE_OPS_CONFLICT");

    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 4);
    assert_eq!(count_posts(&requests), 0);
    server.abort();
}

#[tokio::test]
async fn confirm_read_401_retries_once_before_single_post() {
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", detail_json(|_| {}).to_string()),
        ("401 Unauthorized", r#"{"error":"stale"}"#.to_string()),
        ("200 OK", detail_json(|_| {}).to_string()),
        (
            "202 Accepted",
            json!({"sessionId": "sess-1", "factoryId": "factory-1", "status": "running"})
                .to_string(),
        ),
    ])
    .await;
    let source = Arc::new(RotatingCredentialSource::new([
        "token-1", "token-2", "token-3", "token-4",
    ]));
    let svc = service_with(addr, source);
    let preflight = svc
        .preflight(preflight_request("approve"))
        .await
        .expect("preflight");
    let receipt = svc
        .confirm(confirm_request("approve", &preflight))
        .await
        .expect("confirm");
    assert_eq!(receipt.outcome, "approved");
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 4);
    assert_eq!(
        requests
            .iter()
            .map(|request| request.method.as_str())
            .collect::<Vec<_>>(),
        vec!["GET", "GET", "GET", "POST"]
    );
    assert_eq!(requests[1].authorization.as_deref(), Some("Bearer token-2"));
    assert_eq!(requests[2].authorization.as_deref(), Some("Bearer token-3"));
    assert_eq!(requests[3].authorization.as_deref(), Some("Bearer token-4"));
    server.abort();
}

#[tokio::test]
async fn write_401_is_never_replayed() {
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", detail_json(|_| {}).to_string()),
        ("200 OK", detail_json(|_| {}).to_string()),
        (
            "401 Unauthorized",
            r#"{"error":"write rejected"}"#.to_string(),
        ),
    ])
    .await;
    let source = Arc::new(RotatingCredentialSource::new([
        "old-token",
        "new-token",
        "never-used",
    ]));
    let svc = service_with(addr, source.clone());
    let preflight = svc
        .preflight(preflight_request("approve"))
        .await
        .expect("preflight");
    let error = svc
        .confirm(confirm_request("approve", &preflight))
        .await
        .unwrap_err();
    assert_eq!(error.code(), "SF_AUTH_STALE");
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 3);
    assert_eq!(count_posts(&requests), 1);
    assert_eq!(requests[2].path, "/api/v1/sessions/sess-1/approve");
    assert_eq!(source.reads(), 3);
    server.abort();
}

#[tokio::test]
async fn write_5xx_returns_upstream_without_replay() {
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", detail_json(|_| {}).to_string()),
        ("200 OK", detail_json(|_| {}).to_string()),
        (
            "500 Internal Server Error",
            r#"{"error":"boom"}"#.to_string(),
        ),
    ])
    .await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request("approve"))
        .await
        .expect("preflight");
    let error = svc
        .confirm(confirm_request("approve", &preflight))
        .await
        .unwrap_err();
    assert_eq!(error.code(), "WRITE_OPS_UPSTREAM");
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 3);
    assert_eq!(count_posts(&requests), 1);
    server.abort();
}

#[tokio::test]
async fn needs_reconciliation_blocks_resume_without_post() {
    let blocked = detail_json(|value| {
        value["summary"]["status"] = json!("running");
        value["summary"]["health"] = json!({
            "status": "needs_reconciliation",
            "reason": "owner died before dispatch",
            "lastSeq": 9
        });
        value["events"] = json!([{"seq": 3}, {"seq": 9}]);
    });
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", blocked.to_string()),
        ("200 OK", blocked.to_string()),
    ])
    .await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request("resume"))
        .await
        .expect("preflight");
    assert!(preflight.blocked);
    assert_eq!(
        preflight.block_reason_code.as_deref(),
        Some("RECONCILE_REQUIRED")
    );
    assert!(preflight.needs_reconciliation);
    assert!(preflight.reconcile.is_none());
    let mut request = confirm_request("resume", &preflight);
    request.basis = None;
    let error = svc.confirm(request).await.unwrap_err();
    assert_eq!(error.code(), "RECONCILE_REQUIRED");
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    assert_eq!(count_posts(&requests), 0);
    server.abort();
}

async fn assert_needs_reconciliation_blocks_action(action: &str, status: &str) {
    let blocked = detail_json(|value| {
        value["summary"]["status"] = json!(status);
        value["summary"]["health"] = json!({
            "status": "needs_reconciliation",
            "reason": "owner died before dispatch",
            "lastSeq": 9
        });
        if action == "cancel" {
            value["summary"]["actions"] = json!({"kind": "unavailable", "nextAction": "Reconcile"});
        }
        value["events"] = json!([{"seq": 3}, {"seq": 9}]);
    });
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", blocked.to_string()),
        ("200 OK", blocked.to_string()),
    ])
    .await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request(action))
        .await
        .expect("preflight");
    assert!(preflight.blocked, "{action}");
    assert_eq!(
        preflight.block_reason_code.as_deref(),
        Some("RECONCILE_REQUIRED"),
        "{action}"
    );
    assert!(preflight.needs_reconciliation, "{action}");
    assert!(preflight.reconcile.is_none(), "{action}");
    let mut request = confirm_request(action, &preflight);
    if action == "cancel" {
        request.basis = None;
    }
    let error = svc.confirm(request).await.unwrap_err();
    assert_eq!(error.code(), "RECONCILE_REQUIRED", "{action}");
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 2, "{action}");
    assert_eq!(count_posts(&requests), 0, "{action}");
    assert!(
        requests.iter().all(|request| request.method == "GET"),
        "{action}"
    );
    server.abort();
}

#[tokio::test]
async fn needs_reconciliation_blocks_approve_without_post() {
    assert_needs_reconciliation_blocks_action("approve", "paused_for_approval").await;
}

#[tokio::test]
async fn needs_reconciliation_blocks_reject_without_post() {
    assert_needs_reconciliation_blocks_action("reject", "paused_for_approval").await;
}

#[tokio::test]
async fn needs_reconciliation_blocks_cancel_without_post() {
    assert_needs_reconciliation_blocks_action("cancel", "running").await;
}

#[tokio::test]
async fn resume_waiting_inputs_posts_approval_id_once() {
    let waiting = detail_json(|value| {
        value["summary"]["status"] = json!("waiting_inputs");
        value["summary"]["wait"] = json!({
            "approvalId": "approval-2",
            "reason": "external_inputs",
            "since": "2026-12-20T00:00:00Z",
            "gaps": []
        });
        value["summary"]["actions"] = json!({
            "kind": "unavailable",
            "nextAction": "Provide external inputs"
        });
        value["state"]["approvalProvenance"] = json!("strict");
    });
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", waiting.to_string()),
        ("200 OK", waiting.to_string()),
        (
            "202 Accepted",
            json!({"sessionId": "sess-1", "factoryId": "factory-1", "status": "running"})
                .to_string(),
        ),
    ])
    .await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request("resume"))
        .await
        .expect("preflight");
    assert!(!preflight.blocked);
    let mut request = confirm_request("resume", &preflight);
    request.basis = None;
    let receipt = svc.confirm(request).await.expect("confirm");
    assert_eq!(receipt.outcome, "resumed");
    assert_eq!(receipt.status.as_deref(), Some("running"));
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[2].path, "/api/v1/sessions/sess-1/resume");
    assert_eq!(requests[2].body["factoryId"], "factory-1");
    assert_eq!(requests[2].body["approvalId"], "approval-2");
    assert_eq!(requests[2].body["approve"], false);
    assert_eq!(requests[2].body["wait"], false);
    server.abort();
}

#[tokio::test]
async fn cancel_reports_owner_unconfirmed_honestly() {
    let running = detail_json(|value| {
        value["summary"]["status"] = json!("running");
        value["summary"]["actions"] = json!({"kind": "unavailable", "nextAction": "Reconcile"});
        value["events"] = json!([{"seq": 6}]);
    });
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", running.to_string()),
        ("200 OK", running.to_string()),
        (
            "200 OK",
            json!({"sessionId": "sess-1", "cancelled": false, "reason": "owner_unconfirmed"})
                .to_string(),
        ),
    ])
    .await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request("cancel"))
        .await
        .expect("preflight");
    assert!(!preflight.blocked);
    assert!(!preflight.needs_reconciliation);
    let mut request = confirm_request("cancel", &preflight);
    request.basis = None;
    let receipt = svc.confirm(request).await.expect("confirm");
    assert_eq!(receipt.outcome, "cancel_unconfirmed");
    assert!(!receipt.applied);
    assert_eq!(receipt.reason.as_deref(), Some("owner_unconfirmed"));
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[2].path, "/api/v1/sessions/sess-1/cancel");
    assert_eq!(requests[2].body, json!({"factoryId": "factory-1"}));
    server.abort();
}

#[tokio::test]
async fn reconcile_two_step_uses_dry_run_digest_and_confirms_once() {
    let running = detail_json(|value| {
        value["summary"]["status"] = json!("running");
        value["summary"]["actions"] = json!({"kind": "unavailable", "nextAction": "Reconcile"});
        value["events"] = json!([{"seq": 7}]);
    });
    let dry_run = json!({
        "snapshotDigest": DIGEST_B,
        "classification": "safe_auto_resume",
        "canApply": true,
        "applied": false,
        "holds": [],
        "reason": "Owner exited before dispatch. Recheck admission before resuming.",
        "previousStatus": "running",
        "newStatus": "running",
        "proposedStatus": "waiting_inputs",
        "lastSeq": 7,
        "mode": "startup",
        "runId": "sess-1",
        "factoryId": "factory-1"
    });
    let applied = json!({
        "snapshotDigest": DIGEST_B,
        "classification": "safe_auto_resume",
        "canApply": true,
        "applied": true,
        "holds": [],
        "reason": "Owner exited before dispatch. Recheck admission before resuming.",
        "previousStatus": "running",
        "newStatus": "waiting_inputs",
        "proposedStatus": "waiting_inputs",
        "lastSeq": 7,
        "mode": "startup",
        "runId": "sess-1",
        "factoryId": "factory-1"
    });
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", running.to_string()),
        ("200 OK", dry_run.to_string()),
        ("200 OK", running.to_string()),
        ("200 OK", applied.to_string()),
    ])
    .await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request("reconcile"))
        .await
        .expect("preflight");
    assert!(!preflight.blocked);
    let reconcile: &ReconcilePreflightDto = preflight.reconcile.as_ref().expect("reconcile");
    assert_eq!(reconcile.snapshot_digest.as_deref(), Some(DIGEST_B));
    assert_eq!(
        reconcile.classification.as_deref(),
        Some("safe_auto_resume")
    );
    assert!(reconcile.can_apply);
    assert!(!reconcile.applied);
    let mut request = confirm_request("reconcile", &preflight);
    request.basis = None;
    let receipt: WriteConfirmDto = svc.confirm(request).await.expect("confirm");
    assert_eq!(receipt.outcome, "reconciled");
    assert!(receipt.applied);
    assert_eq!(receipt.new_status.as_deref(), Some("waiting_inputs"));
    assert_eq!(receipt.classification.as_deref(), Some("safe_auto_resume"));

    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 4);
    assert_eq!(requests[1].method, "POST");
    assert_eq!(requests[1].path, "/api/v1/sessions/sess-1/reconcile");
    assert_eq!(
        requests[1].body,
        json!({"factoryId": "factory-1", "dryRun": true})
    );
    assert_eq!(requests[3].method, "POST");
    assert_eq!(
        requests[3].body,
        json!({"factoryId": "factory-1", "dryRun": false, "expectedSnapshot": DIGEST_B})
    );
    server.abort();
}

#[tokio::test]
async fn reconcile_confirm_stale_snapshot_conflict_is_not_replayed() {
    let running = detail_json(|value| {
        value["summary"]["status"] = json!("running");
        value["events"] = json!([{"seq": 7}]);
    });
    let dry_run = json!({
        "snapshotDigest": DIGEST_B,
        "classification": "safe_auto_resume",
        "canApply": true,
        "applied": false,
        "holds": [],
        "reason": "ok",
        "previousStatus": "running",
        "newStatus": "running",
        "proposedStatus": "waiting_inputs",
        "lastSeq": 7
    });
    let (addr, observed, server) = spawn_scripted_server(vec![
        ("200 OK", running.to_string()),
        ("200 OK", dry_run.to_string()),
        ("200 OK", running.to_string()),
        (
            "409 Conflict",
            r#"{"error":"Stale recovery snapshot"}"#.to_string(),
        ),
    ])
    .await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request("reconcile"))
        .await
        .expect("preflight");
    let mut request = confirm_request("reconcile", &preflight);
    request.basis = None;
    request.expected_snapshot = Some(DIGEST_C.to_string());
    let error = svc.confirm(request).await.unwrap_err();
    assert_eq!(error.code(), "WRITE_OPS_CONFLICT");
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 4);
    assert_eq!(count_posts(&requests), 2);
    assert_eq!(requests[3].body["expectedSnapshot"], DIGEST_C);
    server.abort();
}

#[tokio::test]
async fn reconcile_preflight_blocks_when_can_apply_is_false() {
    let running = detail_json(|value| {
        value["summary"]["status"] = json!("running");
        value["events"] = json!([{"seq": 7}]);
    });
    let dry_run = json!({
        "snapshotDigest": DIGEST_B,
        "classification": "needs_reconciliation",
        "canApply": false,
        "applied": false,
        "holds": ["dispatch_unconfirmed"],
        "reason": "dispatch_unconfirmed",
        "previousStatus": "running",
        "newStatus": "running",
        "proposedStatus": "running",
        "lastSeq": 7
    });
    let (addr, _observed, server) = spawn_scripted_server(vec![
        ("200 OK", running.to_string()),
        ("200 OK", dry_run.to_string()),
    ])
    .await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request("reconcile"))
        .await
        .expect("preflight");
    assert!(preflight.blocked);
    assert_eq!(
        preflight.block_reason_code.as_deref(),
        Some("WRITE_OPS_NOT_ACTIONABLE")
    );
    let reconcile = preflight.reconcile.as_ref().expect("reconcile");
    assert_eq!(reconcile.holds, vec!["dispatch_unconfirmed".to_string()]);
    assert!(!reconcile.can_apply);
    server.abort();
}

#[tokio::test]
async fn reconcile_confirm_without_expected_snapshot_fails_before_http() {
    let (addr, observed, server) = spawn_scripted_server(vec![]).await;
    let svc = service(addr);
    let mut request = WriteConfirmRequest {
        session_id: "sess-1".to_string(),
        action: "reconcile".to_string(),
        factory_id: Some("factory-1".to_string()),
        project_id: None,
        confirm_digest: DIGEST_A.to_string(),
        expected_revision: 7,
        basis: None,
        grant_ref: None,
        expected_snapshot: None,
    };
    assert_eq!(
        svc.confirm(request.clone()).await.unwrap_err().code(),
        "WRITE_OPS_INVALID_REQUEST"
    );
    request.expected_snapshot = Some("not-a-digest".to_string());
    assert_eq!(
        svc.confirm(request).await.unwrap_err().code(),
        "WRITE_OPS_INVALID_REQUEST"
    );
    assert!(observed.lock().unwrap().is_empty());
    server.abort();
}

#[tokio::test]
async fn outward_dto_sanitizes_secrets_and_user_paths() {
    let sensitive = detail_json(|value| {
        value["summary"]["error"] = json!("failed token=synthetic-error-token");
        value["summary"]["health"]["reason"] = json!("contact alice@example.org");
        value["summary"]["actions"]["nextAction"] =
            json!("inspect C:\\Users\\alice\\secret.txt with token=synthetic-next-action");
    });
    let (addr, _observed, server) =
        spawn_scripted_server(vec![("200 OK", sensitive.to_string())]).await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request("approve"))
        .await
        .expect("preflight");
    let rendered = serde_json::to_string(&preflight).expect("serialize");
    for secret in [
        "synthetic-error-token",
        "synthetic-next-action",
        "alice",
        "example.org",
    ] {
        assert!(
            !rendered.contains(secret),
            "leaked {secret:?} in {rendered}"
        );
    }
    assert!(rendered.contains("REDACTED"));
    assert!(rendered.contains("<HOME>"));
    server.abort();
}

#[tokio::test]
async fn project_and_factory_scope_mismatch_fails_closed() {
    let (addr, observed, server) =
        spawn_scripted_server(vec![("200 OK", detail_json(|_| {}).to_string())]).await;
    let svc = service(addr);
    let mut request = preflight_request("approve");
    request.project_id = Some("project-other".to_string());
    let error = svc.preflight(request).await.unwrap_err();
    assert_eq!(error.code(), "WRITE_OPS_CONFLICT");
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 1);
    server.abort();

    let (addr, observed, server) =
        spawn_scripted_server(vec![("200 OK", detail_json(|_| {}).to_string())]).await;
    let svc = service(addr);
    let mut request = preflight_request("approve");
    request.factory_id = Some("factory-other".to_string());
    let error = svc.preflight(request).await.unwrap_err();
    assert_eq!(error.code(), "WRITE_OPS_CONFLICT");
    assert_eq!(observed.lock().unwrap().len(), 1);
    server.abort();
}

#[tokio::test]
async fn invalid_action_and_identifiers_fail_before_http() {
    let (addr, observed, server) = spawn_scripted_server(vec![]).await;
    let svc = service(addr);
    let mut request = preflight_request("clean");
    assert_eq!(
        svc.preflight(request.clone()).await.unwrap_err().code(),
        "WRITE_OPS_INVALID_REQUEST"
    );
    request.action = "approve".to_string();
    request.session_id = "../escape".to_string();
    assert_eq!(
        svc.preflight(request.clone()).await.unwrap_err().code(),
        "WRITE_OPS_INVALID_REQUEST"
    );
    request.session_id = "sess-1".to_string();
    request.factory_id = None;
    assert_eq!(
        svc.preflight(request).await.unwrap_err().code(),
        "WRITE_OPS_INVALID_REQUEST"
    );
    assert!(observed.lock().unwrap().is_empty());
    server.abort();
}

#[tokio::test]
async fn approve_requires_pending_approval_action_and_status() {
    let preview = detail_json(|value| {
        value["summary"]["actions"]["kind"] = json!("preview");
    });
    let (addr, observed, server) =
        spawn_scripted_server(vec![("200 OK", preview.to_string())]).await;
    let svc = service(addr);
    let preflight = svc
        .preflight(preflight_request("approve"))
        .await
        .expect("preflight");
    assert!(preflight.blocked);
    assert_eq!(
        preflight.block_reason_code.as_deref(),
        Some("WRITE_OPS_NOT_ACTIONABLE")
    );
    assert_eq!(count_posts(&observed.lock().unwrap()), 0);
    server.abort();
}

#[tokio::test]
async fn empty_approval_id_or_receipt_digest_blocks_without_post() {
    for pointer in ["/summary/wait/approvalId", "/summary/actions/receiptDigest"] {
        let empty = detail_json(|value| {
            *value.pointer_mut(pointer).expect("pointer") = json!("");
        });
        let (addr, observed, server) = spawn_scripted_server(vec![
            ("200 OK", empty.to_string()),
            ("200 OK", empty.to_string()),
        ])
        .await;
        let svc = service(addr);
        let preflight = svc
            .preflight(preflight_request("approve"))
            .await
            .expect("preflight");
        assert!(preflight.blocked, "{pointer}");
        assert_eq!(
            preflight.block_reason_code.as_deref(),
            Some("WRITE_OPS_NOT_ACTIONABLE"),
            "{pointer}"
        );
        let error = svc
            .confirm(confirm_request("approve", &preflight))
            .await
            .unwrap_err();
        assert_eq!(error.code(), "WRITE_OPS_NOT_ACTIONABLE", "{pointer}");
        let requests = observed.lock().unwrap().clone();
        assert_eq!(requests.len(), 2, "{pointer}");
        assert_eq!(count_posts(&requests), 0, "{pointer}");
        server.abort();
    }
}

#[tokio::test]
async fn unknown_response_shape_maps_to_upstream_and_never_posts() {
    let (addr, observed, server) =
        spawn_scripted_server(vec![("200 OK", r#"{"unexpected":true}"#.to_string())]).await;
    let svc = service(addr);
    let error: WriteOpsError = svc
        .preflight(preflight_request("approve"))
        .await
        .unwrap_err();
    assert_eq!(error.code(), "WRITE_OPS_UPSTREAM");
    assert_eq!(count_posts(&observed.lock().unwrap()), 0);
    server.abort();
}

#[tokio::test]
async fn action_enum_round_trips_all_supported_actions() {
    for action in [
        WriteAction::Approve,
        WriteAction::Reject,
        WriteAction::Resume,
        WriteAction::Cancel,
        WriteAction::Reconcile,
    ] {
        assert_eq!(WriteAction::parse(action.as_str()).unwrap(), action);
    }
}
