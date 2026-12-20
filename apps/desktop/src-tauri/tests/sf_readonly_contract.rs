use personal_hq_desktop_lib::sf_client::{
    CredentialSource, RotatingCredentialSource, SfClient, SfClientConfig,
};
use personal_hq_desktop_lib::sf_readonly::{
    get_trace_timeline, list_checkpoints, list_flow_runs, list_flows, list_traces,
    resume_trace_stream,
};
use serde_json::json;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Debug, Clone)]
struct ObservedRequest {
    head: String,
    path: String,
    authorization: Option<String>,
    last_event_id: Option<String>,
}

async fn read_request_head(stream: &mut tokio::net::TcpStream) -> Option<ObservedRequest> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(idx) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
            break idx + 4;
        }
        if buf.len() > 64 * 1024 {
            return None;
        }
    };
    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let header = |name: &str| {
        head.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case(name)
                .then(|| value.trim().to_string())
        })
    };
    let path = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or_default()
        .to_string();
    let authorization = header("authorization");
    let last_event_id = header("last-event-id");
    Some(ObservedRequest {
        head,
        path,
        authorization,
        last_event_id,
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

async fn spawn_json_server(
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
    let task = tokio::spawn(async move {
        for (status, body, extra) in responses {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            if let Some(request) = read_request_head(&mut stream).await {
                observed_clone.lock().unwrap().push(request);
            }
            write_json_response(&mut stream, status, &body, &extra).await;
        }
    });
    (addr, observed, task)
}

fn test_client(addr: SocketAddr, tokens: &[&'static str]) -> SfClient {
    let source = Arc::new(RotatingCredentialSource::new(tokens.to_vec()));
    let mut config = SfClientConfig::with_static_base(format!("http://{addr}"), "unused");
    config.credential_source = source as Arc<dyn CredentialSource>;
    config.timeout = Duration::from_secs(2);
    SfClient::new(config)
}

#[tokio::test]
async fn flows_flow_runs_and_checkpoints_use_fixed_paths_and_project_unknown_fields() {
    let flows_body = json!({
        "flows": [{
            "ref": "composed:v1",
            "digest": "sha256:abc",
            "definition": {
                "apiVersion": "sf/v2",
                "kind": "Composition",
                "id": "flow-1",
                "revision": 3,
                "level": "project",
                "nodes": [{}, {}],
                "expiresAt": "2027-01-01T00:00:00Z"
            },
            "referencedBy": ["req-1"]
        }]
    })
    .to_string();
    let flow_runs_body = json!({
        "runs": [{
            "factoryId": "factory-a",
            "projectId": "proj-a",
            "rootRunId": "root-1",
            "status": "running",
            "plan": {
                "request": {
                    "goal": "token=synthetic-goal-secret at C:\\Users\\alice\\work",
                    "requirementId": "req-1"
                },
                "gaps": [{"code": "plan_gap", "owner": "pm", "nextAction": "clarify"}]
            },
            "outcomes": {"local": "ready"},
            "nodes": [{
                "nodePath": "build/node",
                "status": "running",
                "attempts": [{}, {}]
            }]
        }]
    })
    .to_string();
    let checkpoints_body = json!({
        "checkpoints": [{
            "factoryId": "factory-a",
            "projectId": "proj-a",
            "requirementId": "req-1",
            "current": {
                "development": {
                    "stage": "development",
                    "status": "pending",
                    "summary": "awaiting approval"
                }
            },
            "exceptions": []
        }]
    })
    .to_string();
    let (addr, observed, server) = spawn_json_server(vec![
        ("200 OK", flows_body, String::new()),
        ("200 OK", flow_runs_body, String::new()),
        ("200 OK", checkpoints_body, String::new()),
    ])
    .await;
    let client = test_client(addr, &["synthetic-readonly-token"]);

    let flows = list_flows(&client, "factory-a", "proj-a").await.unwrap();
    assert_eq!(flows.flows.len(), 1);
    let flow = &flows.flows[0];
    assert_eq!(flow.ref_id.as_deref(), Some("composed:v1"));
    assert_eq!(flow.kind.as_deref(), Some("Composition"));
    assert_eq!(flow.node_count, Some(2));
    assert_eq!(flow.referenced_by, vec!["req-1".to_string()]);
    assert!(!flows.retried_after_refresh);

    let runs = list_flow_runs(&client, "factory-a", "proj-a")
        .await
        .unwrap();
    let run = &runs.runs[0];
    assert_eq!(run.outcomes.local.as_deref(), Some("ready"));
    assert_eq!(run.outcomes.delivery, None);
    assert_eq!(run.outcomes.live, None);
    assert_eq!(run.requirement_id.as_deref(), Some("req-1"));
    assert_eq!(run.nodes.len(), 1);
    assert_eq!(run.nodes[0].attempt_count, 2);
    assert_eq!(run.nodes[0].last_attempt_status, None);
    let goal = run.goal.as_deref().unwrap();
    assert!(goal.contains("<HOME>"), "goal={goal}");
    assert!(goal.contains("REDACTED"), "goal={goal}");
    assert!(!goal.contains("synthetic-goal-secret"));
    assert!(!goal.contains("alice"));

    let checkpoints = list_checkpoints(&client, "factory-a", "proj-a")
        .await
        .unwrap();
    let stages = &checkpoints.checkpoints[0].stages;
    assert_eq!(
        stages
            .development
            .as_ref()
            .and_then(|stage| stage.status.as_deref()),
        Some("pending")
    );
    assert!(stages.merge.is_none());
    assert!(stages.release.is_none());

    let requests = observed.lock().unwrap().clone();
    assert_eq!(
        requests.iter().map(|r| r.path.as_str()).collect::<Vec<_>>(),
        vec![
            "/api/v2/factories/factory-a/projects/proj-a/flows",
            "/api/v2/factories/factory-a/projects/proj-a/flow-runs",
            "/api/v2/factories/factory-a/projects/proj-a/checkpoints",
        ]
    );
    assert!(requests
        .iter()
        .all(|r| r.authorization.as_deref() == Some("Bearer synthetic-readonly-token")));
    assert!(requests.iter().all(|r| r.head.starts_with("GET /api/v2/")));
    server.abort();
}

#[tokio::test]
async fn invalid_identifiers_and_cursors_fail_closed_before_any_network_call() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let client = test_client(addr, &["synthetic-token"]);

    let err = list_flows(&client, "factory/../escape", "proj-a")
        .await
        .unwrap_err();
    assert_eq!(err.code(), "SF_BLOCKED");
    let err = list_flows(&client, "factory-a", "proj?a=1")
        .await
        .unwrap_err();
    assert_eq!(err.code(), "SF_BLOCKED");
    let err = get_trace_timeline(
        &client,
        "factory-a",
        "proj-a",
        "run-1",
        Some(9_007_199_254_740_992),
        None,
        "live",
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), "SF_BLOCKED");
    let err = get_trace_timeline(
        &client,
        "factory-a",
        "proj-a",
        "run-1",
        None,
        None,
        "unexpected",
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), "SF_BLOCKED");

    let unexpected = tokio::time::timeout(Duration::from_millis(150), listener.accept()).await;
    assert!(
        unexpected.is_err(),
        "invalid input must not open a connection"
    );
}

#[tokio::test]
async fn sf_errors_map_to_stable_readonly_ipc_codes() {
    // 401 twice: credentials refresh once, then fail closed as stale auth.
    let (addr, observed, server) = spawn_json_server(vec![
        ("401 Unauthorized", "{}".to_string(), String::new()),
        ("401 Unauthorized", "{}".to_string(), String::new()),
    ])
    .await;
    let client = test_client(addr, &["older-token", "newer-token"]);
    let err = list_flows(&client, "factory-a", "proj-a")
        .await
        .unwrap_err();
    assert_eq!(err.code(), "SF_AUTH_STALE");
    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    assert_eq!(
        requests[0].authorization.as_deref(),
        Some("Bearer older-token")
    );
    assert_eq!(
        requests[1].authorization.as_deref(),
        Some("Bearer newer-token")
    );
    server.abort();

    for (status, body, extra, expected) in [
        (
            "404 Not Found",
            "{}".to_string(),
            String::new(),
            "SF_NOT_FOUND",
        ),
        (
            "403 Forbidden",
            "{}".to_string(),
            String::new(),
            "SF_BLOCKED",
        ),
        (
            "409 Conflict",
            "{}".to_string(),
            String::new(),
            "SF_BLOCKED",
        ),
        (
            "500 Internal Server Error",
            "{}".to_string(),
            String::new(),
            "SF_UPSTREAM",
        ),
        (
            "302 Found",
            String::new(),
            "Location: http://127.0.0.1:1/steal\r\n".to_string(),
            "SF_BLOCKED",
        ),
        (
            "200 OK",
            "{not json".to_string(),
            String::new(),
            "SF_PROTOCOL",
        ),
    ] {
        let (addr, _observed, server) = spawn_json_server(vec![(status, body, extra)]).await;
        let client = test_client(addr, &["synthetic-token"]);
        let err = list_flows(&client, "factory-a", "proj-a")
            .await
            .unwrap_err();
        assert_eq!(err.code(), expected, "status={status}");
        server.abort();
    }

    // Connection refused maps to SF_UNAVAILABLE without leaking the URL token.
    let unused = {
        let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        probe.local_addr().unwrap()
    };
    let client = test_client(unused, &["synthetic-token"]);
    let err = list_flows(&client, "factory-a", "proj-a")
        .await
        .unwrap_err();
    assert_eq!(err.code(), "SF_UNAVAILABLE");
}

#[tokio::test]
async fn trace_timeline_first_anomaly_truncates_and_redacts_later_attempts_but_live_mode_does_not()
{
    let timeline = json!({
        "summary": {
            "runId": "run-1",
            "factoryId": "factory-a",
            "projectId": "proj-a",
            "status": "failed",
            "local": "failed",
            "delivery": "unknown",
            "stopReason": "C:\\Users\\alice\\logs\\run.log"
        },
        "coverage": {
            "legacy": false,
            "gaps": [{"from": 4, "to": 6}],
            "issues": ["pending_unknown"],
            "pending": 2,
            "lastSeq": 10,
            "complete": false
        },
        "events": [
            {"seq": 1, "kind": "stage", "type": "stage.started", "status": "running", "spanId": "span-1"},
            {
                "seq": 2,
                "kind": "attempt",
                "type": "dispatch.retry",
                "status": "failed",
                "spanId": "span-2",
                "previousSpanId": "span-1",
                "attempt": 1,
                "providerId": "provider-a",
                "model": "model-a",
                "reason": "token=synthetic-retry-secret"
            },
            {
                "seq": 3,
                "kind": "attempt",
                "type": "attempt.started",
                "status": "running",
                "spanId": "span-3",
                "previousSpanId": "span-2",
                "attempt": 2,
                "providerId": "provider-b",
                "model": "model-b",
                "reason": "retrying"
            },
            {
                "seq": 4,
                "kind": "attempt",
                "type": "attempt.completed",
                "status": "succeeded",
                "spanId": "span-4",
                "providerId": "provider-b",
                "model": "model-b",
                "attempt": 3
            },
            {
                "seq": 4,
                "kind": "attempt",
                "type": "should.ignore.duplicate",
                "status": "succeeded",
                "spanId": "span-4-dup"
            }
        ]
    })
    .to_string();
    let (addr, observed, server) = spawn_json_server(vec![
        ("200 OK", timeline.clone(), String::new()),
        ("200 OK", timeline, String::new()),
        ("200 OK", r#"{"traces":[]}"#.to_string(), String::new()),
    ])
    .await;
    let client = test_client(addr, &["synthetic-token"]);

    let first = get_trace_timeline(
        &client,
        "factory-a",
        "proj-a",
        "run-1",
        None,
        None,
        "first_anomaly",
    )
    .await
    .unwrap();
    assert_eq!(
        first
            .events
            .iter()
            .map(|event| event.seq)
            .collect::<Vec<_>>(),
        vec![1, 2]
    );
    assert!(first.replay.truncated);
    assert_eq!(first.replay.truncated_after_seq, Some(2));
    assert_eq!(first.replay.truncated_event_count, 2);
    let anomaly = first.replay.first_anomaly.as_ref().unwrap();
    assert_eq!(anomaly.seq, 2);
    assert_eq!(anomaly.origin, "terminal_failure");
    assert_eq!(anomaly.event_type.as_deref(), Some("dispatch.retry"));
    assert!(!first.replay.reassignments.is_empty());
    for marker in &first.replay.reassignments {
        if marker.at_seq > 2 {
            assert!(marker.redacted, "marker={marker:?}");
            assert_eq!(marker.span_id, None);
            assert_eq!(marker.from_provider_id, None);
            assert_eq!(marker.to_provider_id, None);
            assert_eq!(marker.reason, None);
        }
    }
    assert_eq!(first.coverage.gaps.len(), 1);
    assert_eq!(first.coverage.gaps[0].from, 4);
    assert_eq!(first.coverage.issues, vec!["pending_unknown".to_string()]);
    assert!(!first.coverage.complete);
    let stop_reason = first.summary.stop_reason.as_deref().unwrap();
    assert!(stop_reason.contains("<HOME>"), "stop={stop_reason}");
    assert!(!stop_reason.contains("alice"));
    let reason = first.events[1].reason.as_deref().unwrap();
    assert!(!reason.contains("synthetic-retry-secret"));
    assert!(reason.contains("REDACTED"));

    let live = get_trace_timeline(
        &client,
        "factory-a",
        "proj-a",
        "run-1",
        Some(2),
        Some(9),
        "live",
    )
    .await
    .unwrap();
    assert_eq!(
        live.events
            .iter()
            .map(|event| event.seq)
            .collect::<Vec<_>>(),
        vec![1, 2, 3, 4]
    );
    assert_eq!(
        live.events[3].event_type.as_deref(),
        Some("attempt.completed")
    );
    assert_eq!(live.replay.mode, "live");
    assert!(!live.replay.truncated);
    assert_eq!(live.replay.truncated_event_count, 0);
    assert!(live
        .replay
        .reassignments
        .iter()
        .any(|marker| marker.at_seq == 3
            && marker.kind == "provider_switch"
            && !marker.redacted
            && marker.from_provider_id.as_deref() == Some("provider-a")
            && marker.to_provider_id.as_deref() == Some("provider-b")));

    let traces = list_traces(&client, "factory-a", "proj-a").await.unwrap();
    assert!(traces.traces.is_empty());

    let requests = observed.lock().unwrap().clone();
    assert_eq!(
        requests[0].path,
        "/api/v1/factories/factory-a/traces/run-1?projectId=proj-a"
    );
    assert_eq!(
        requests[1].path,
        "/api/v1/factories/factory-a/traces/run-1/replay?projectId=proj-a&atSeq=9&afterSeq=2"
    );
    assert_eq!(
        requests[2].path,
        "/api/v1/factories/factory-a/traces?projectId=proj-a&limit=100"
    );
    server.abort();
}

async fn spawn_stream_server(
    total: u64,
) -> (
    SocketAddr,
    Arc<Mutex<Vec<ObservedRequest>>>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let observed = Arc::new(Mutex::new(Vec::new()));
    let observed_clone = observed.clone();
    let task = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let Some(request) = read_request_head(&mut stream).await else {
                continue;
            };
            let after = request
                .path
                .split_once("afterSeq=")
                .and_then(|(_, rest)| rest.split('&').next())
                .and_then(|value| value.parse::<u64>().ok())
                .unwrap_or(0);
            observed_clone.lock().unwrap().push(request);
            let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
            if stream.write_all(header.as_bytes()).await.is_err() {
                continue;
            }
            let end = (after + 2_000).min(total);
            for seq in (after + 1)..=end {
                let frame = format!(
                    "id: {seq}\nevent: trace\ndata: {{\"seq\":{seq},\"type\":\"node.started\",\"status\":\"running\"}}\n\n"
                );
                if stream.write_all(frame.as_bytes()).await.is_err() {
                    break;
                }
            }
            if end == total {
                let coverage = format!(
                    "event: coverage\ndata: {{\"legacy\":false,\"gaps\":[],\"issues\":[],\"pending\":0,\"lastSeq\":{total},\"complete\":true}}\n\n"
                );
                let _ = stream.write_all(coverage.as_bytes()).await;
            }
            let _ = stream.flush().await;
            let _ = stream.shutdown().await;
        }
    });
    (addr, observed, task)
}

#[tokio::test]
async fn trace_stream_resumes_5000_events_without_duplicates_or_silent_holes() {
    let total = 5_000u64;
    let (addr, observed, server) = spawn_stream_server(total).await;
    let client = test_client(addr, &["synthetic-stream-token"]);

    let mut all_seqs: Vec<u64> = Vec::new();
    let mut cursor = 0u64;
    let mut truncated_batches = 0u32;
    for _ in 0..3 {
        let batch = resume_trace_stream(
            &client,
            "factory-a",
            "proj-a",
            "run-1",
            cursor,
            Some(2_000),
            Some(500),
        )
        .await
        .unwrap();
        assert!(batch.gaps.is_empty(), "unexpected gaps: {:?}", batch.gaps);
        all_seqs.extend(batch.events.iter().map(|event| event.seq));
        assert!(batch.next_after_seq >= cursor);
        cursor = batch.next_after_seq;
        if batch.truncated {
            truncated_batches += 1;
            assert!(!batch.closed);
        } else {
            assert!(batch.closed);
            let coverage = batch.coverage.as_ref().expect("coverage event");
            assert!(coverage.complete);
            assert_eq!(coverage.last_seq, total);
        }
    }
    assert_eq!(cursor, total);
    assert_eq!(truncated_batches, 2);
    assert_eq!(all_seqs.len() as u64, total);
    assert!(all_seqs.windows(2).all(|pair| pair[1] == pair[0] + 1));
    assert_eq!(all_seqs.first(), Some(&1));
    assert_eq!(all_seqs.last(), Some(&total));

    let requests = observed.lock().unwrap().clone();
    assert_eq!(requests.len(), 3);
    assert_eq!(
        requests
            .iter()
            .map(|request| request.path.as_str())
            .collect::<Vec<_>>(),
        vec![
            "/api/v1/factories/factory-a/traces/run-1/stream?afterSeq=0&projectId=proj-a",
            "/api/v1/factories/factory-a/traces/run-1/stream?afterSeq=2000&projectId=proj-a",
            "/api/v1/factories/factory-a/traces/run-1/stream?afterSeq=4000&projectId=proj-a",
        ]
    );
    assert_eq!(
        requests
            .iter()
            .map(|request| request.last_event_id.as_deref())
            .collect::<Vec<_>>(),
        vec![Some("0"), Some("2000"), Some("4000")]
    );
    assert!(requests
        .iter()
        .all(|request| request.authorization.as_deref() == Some("Bearer synthetic-stream-token")));
    server.abort();
}

#[tokio::test]
async fn trace_stream_reports_sequence_gaps_explicitly_and_drops_duplicates() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let _ = read_request_head(&mut stream).await;
        let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
        stream.write_all(header.as_bytes()).await.unwrap();
        for seq in [1u64, 2, 5, 5] {
            let frame = format!(
                "id: {seq}\nevent: trace\ndata: {{\"seq\":{seq},\"type\":\"node.started\",\"status\":\"running\"}}\n\n"
            );
            stream.write_all(frame.as_bytes()).await.unwrap();
        }
        stream.flush().await.unwrap();
        let _ = stream.shutdown().await;
    });
    let client = test_client(addr, &["synthetic-stream-token"]);
    let batch = resume_trace_stream(
        &client,
        "factory-a",
        "proj-a",
        "run-1",
        0,
        Some(10),
        Some(500),
    )
    .await
    .unwrap();
    assert_eq!(
        batch
            .events
            .iter()
            .map(|event| event.seq)
            .collect::<Vec<_>>(),
        vec![1, 2, 5]
    );
    assert_eq!(batch.gaps.len(), 1);
    let gap = &batch.gaps[0];
    assert_eq!(gap.from_seq, Some(3));
    assert_eq!(gap.to_seq, Some(4));
    assert_eq!(gap.last_continuous_seq, Some(2));
    assert_eq!(gap.observed_seq, Some(5));
    assert_eq!(batch.next_after_seq, 5);
    assert!(batch.closed);
    assert!(!batch.truncated);
    server.abort();
}
