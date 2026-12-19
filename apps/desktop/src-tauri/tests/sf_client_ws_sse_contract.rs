use futures_util::{SinkExt, StreamExt};
use personal_hq_desktop_lib::sf_client::{
    CredentialSource, DaemonDescriptorCredentialSource, RotatingCredentialSource, SfClient,
    SfClientConfig, SfErrorCode, SseStreamItem, WsReconnectPolicy,
};
use personal_hq_desktop_lib::stream_buffer::{BufferConfig, SseKind};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;

#[derive(Debug, Clone)]
struct WsHandshake {
    target: String,
    headers: Vec<(String, String)>,
}

impl WsHandshake {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

fn handshake_from_request(request: &Request) -> WsHandshake {
    let headers = request
        .headers()
        .iter()
        .filter_map(|(name, value)| {
            Some((name.as_str().to_string(), value.to_str().ok()?.to_string()))
        })
        .collect();
    WsHandshake {
        target: request.uri().to_string(),
        headers,
    }
}

enum WsHandshakePlan {
    AcceptAll,
    RejectThenAccept(Vec<u16>),
}

struct ScriptedWsServer {
    addr: SocketAddr,
    seen: Arc<Mutex<Vec<WsHandshake>>>,
    task: tokio::task::JoinHandle<()>,
}

impl ScriptedWsServer {
    async fn start<F, Fut>(plan: WsHandshakePlan, script: F) -> Self
    where
        F: Fn(tokio_tungstenite::WebSocketStream<TcpStream>) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        Self::start_on("127.0.0.1:0", plan, script).await
    }

    async fn start_on<F, Fut>(bind_addr: &str, plan: WsHandshakePlan, script: F) -> Self
    where
        F: Fn(tokio_tungstenite::WebSocketStream<TcpStream>) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        let listener = TcpListener::bind(bind_addr).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen_clone = seen.clone();
        let plan = Arc::new(Mutex::new(plan));
        let task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let seen_inner = seen_clone.clone();
                let plan_inner = plan.clone();
                let callback = move |request: &Request,
                                     mut response: Response|
                      -> Result<Response, ErrorResponse> {
                    seen_inner
                        .lock()
                        .unwrap()
                        .push(handshake_from_request(request));
                    let mut guard = plan_inner.lock().unwrap();
                    if let WsHandshakePlan::RejectThenAccept(statuses) = &mut *guard {
                        if !statuses.is_empty() {
                            let code = statuses.remove(0);
                            let status = StatusCode::from_u16(code)
                                .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                            return Err(tokio_tungstenite::tungstenite::http::Response::builder()
                                .status(status)
                                .body(Some(format!("rejected {code}")))
                                .unwrap());
                        }
                    }
                    if let Some(protocol) = request
                        .headers()
                        .get("sec-websocket-protocol")
                        .and_then(|value| value.to_str().ok())
                    {
                        response
                            .headers_mut()
                            .insert("sec-websocket-protocol", protocol.parse().unwrap());
                    }
                    Ok(response)
                };
                if let Ok(ws) = tokio_tungstenite::accept_hdr_async(stream, callback).await {
                    script(ws).await;
                }
            }
        });
        Self { addr, seen, task }
    }
}

async fn spawn_single_ws() -> (ScriptedWsServer, tokio::sync::mpsc::Receiver<Value>) {
    let (tx, rx) = tokio::sync::mpsc::channel(4);
    let server = ScriptedWsServer::start(WsHandshakePlan::AcceptAll, move |mut ws| {
        let tx = tx.clone();
        async move {
            if let Some(Ok(tokio_tungstenite::tungstenite::Message::Text(text))) = ws.next().await {
                let _ = tx
                    .send(serde_json::from_str::<Value>(text.as_str()).unwrap())
                    .await;
                let reply = json!({
                    "type": "ack",
                    "sessionId": "sess-ws-42",
                    "factoryId": "factory-1",
                    "token": "synthetic-ws-secret-1234567890abcdef1234567890abcdef",
                    "accessToken": "plain-ws-access-token",
                    "path": "C:\\Users\\private-user\\project"
                });
                let _ = ws
                    .send(tokio_tungstenite::tungstenite::Message::Text(
                        reply.to_string().into(),
                    ))
                    .await;
            }
            let _ = ws.close(None).await;
        }
    })
    .await;
    (server, rx)
}

#[tokio::test]
async fn ws_uses_header_auth_loopback_origin_and_redacts_frames() {
    let (server, mut received) = spawn_single_ws().await;
    let source = Arc::new(RotatingCredentialSource::new(["ws-token-one"]));
    let client = SfClient::new(ws_config(server.addr, source.clone()));
    tokio::time::timeout(Duration::from_secs(3), async {
        let mut ws = client.connect_ws().await.unwrap();
        assert_ok_ws_headers(&server, "ws-token-one", server.addr.port());
        assert_eq!(source.reads(), 1);
        ws.send_json(&json!({
            "type": "subscribe",
            "factoryId": "factory-1",
            "sessionId": "sess-ws-42",
            "token": "client-synthetic-secret-abcdefabcdefabcdefabcdefabcdef",
            "path": "C:\\Users\\private-user\\work"
        }))
        .await
        .unwrap();
        let sent = received.recv().await.unwrap();
        assert_eq!(sent["type"], "subscribe");
        assert_eq!(sent["factoryId"], "factory-1");
        assert_eq!(sent["sessionId"], "sess-ws-42");
        assert_eq!(sent["token"], "REDACTED");
        assert_eq!(sent["path"], "C:\\Users\\<HOME>\\work");
        let reply = ws.recv_json(Duration::from_secs(2)).await.unwrap();
        assert_eq!(reply["type"], "ack");
        assert_eq!(reply["sessionId"], "sess-ws-42");
        assert_eq!(reply["factoryId"], "factory-1");
        assert_eq!(reply["token"], "REDACTED");
        assert_eq!(reply["accessToken"], "REDACTED");
        assert_eq!(reply["path"], "C:\\Users\\<HOME>\\project");
        ws.close().await;
    })
    .await
    .unwrap();
    server.task.abort();
}

fn assert_ok_ws_headers(server: &ScriptedWsServer, token: &str, port: u16) {
    let seen = server.seen.lock().unwrap();
    let first = seen.first().expect("WS handshake was not observed");
    assert_eq!(first.target, "/api/v1/ws");
    assert!(!first.target.contains(token));
    let expected_authorization = format!("Bearer {token}");
    assert_eq!(
        first.header("authorization"),
        Some(expected_authorization.as_str())
    );
    assert_eq!(first.header("sec-websocket-protocol"), Some("sf-ws"));
    let expected_host = format!("127.0.0.1:{port}");
    assert_eq!(first.header("host"), Some(expected_host.as_str()));
    let expected_origin = format!("http://127.0.0.1:{port}");
    assert_eq!(first.header("origin"), Some(expected_origin.as_str()));
}

#[tokio::test]
async fn ws_401_reloads_once_and_second_401_is_marked() {
    let server =
        ScriptedWsServer::start(WsHandshakePlan::RejectThenAccept(vec![401]), |_ws| async {}).await;
    let source = Arc::new(RotatingCredentialSource::new(["ws-old", "ws-new"]));
    let client = SfClient::new(ws_config(server.addr, source.clone()));
    let ws = tokio::time::timeout(Duration::from_secs(3), client.connect_ws())
        .await
        .unwrap()
        .unwrap();
    assert!(ws.retried_after_refresh());
    assert_eq!(source.reads(), 2);
    {
        let seen = server.seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].header("authorization"), Some("Bearer ws-old"));
        assert_eq!(seen[1].header("authorization"), Some("Bearer ws-new"));
    }
    drop(ws);
    server.task.abort();

    let server = ScriptedWsServer::start(
        WsHandshakePlan::RejectThenAccept(vec![401, 401]),
        |_ws| async {},
    )
    .await;
    let source = Arc::new(RotatingCredentialSource::new(["ws-a", "ws-b", "ws-c"]));
    let client = SfClient::new(ws_config(server.addr, source.clone()));
    let err = tokio::time::timeout(Duration::from_secs(3), client.connect_ws())
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(err.code, SfErrorCode::Unauthorized);
    assert!(err.retried_after_refresh);
    assert_eq!(source.reads(), 2);
    assert_eq!(server.seen.lock().unwrap().len(), 2);
    server.task.abort();
}

#[tokio::test]
async fn ws_rejects_redirect_and_surfaces_peer_close_timeout_and_policy_bounds() {
    let server =
        ScriptedWsServer::start(WsHandshakePlan::RejectThenAccept(vec![302]), |_ws| async {}).await;
    let client = SfClient::new(ws_config(
        server.addr,
        Arc::new(RotatingCredentialSource::new(["redirect-token"])),
    ));
    let err = tokio::time::timeout(Duration::from_secs(3), client.connect_ws())
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(err.code, SfErrorCode::RedirectBlocked);
    assert_eq!(err.status, Some(302));
    server.task.abort();

    let server = ScriptedWsServer::start(WsHandshakePlan::AcceptAll, |mut ws| async move {
        let _ = ws.close(None).await;
    })
    .await;
    let client = SfClient::new(ws_config(
        server.addr,
        Arc::new(RotatingCredentialSource::new(["close-token"])),
    ));
    let mut ws = client.connect_ws().await.unwrap();
    let err = tokio::time::timeout(Duration::from_secs(2), ws.recv_json(Duration::from_secs(1)))
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(err.code, SfErrorCode::ConnectionClosed);
    server.task.abort();

    let server = ScriptedWsServer::start(WsHandshakePlan::AcceptAll, |ws| async move {
        tokio::time::sleep(Duration::from_secs(2)).await;
        drop(ws);
    })
    .await;
    let client = SfClient::new(ws_config(
        server.addr,
        Arc::new(RotatingCredentialSource::new(["idle-token"])),
    ));
    let mut ws = client.connect_ws().await.unwrap();
    let err = tokio::time::timeout(
        Duration::from_millis(250),
        ws.recv_json(Duration::from_millis(50)),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(err.code, SfErrorCode::Timeout);
    assert!(err.retryable);
    server.task.abort();

    let server = ScriptedWsServer::start(WsHandshakePlan::AcceptAll, |_ws| async {}).await;
    let client = SfClient::new(ws_config(
        server.addr,
        Arc::new(RotatingCredentialSource::new(["policy-token"])),
    ));
    let err = client
        .connect_ws_with_reconnect(
            WsReconnectPolicy {
                max_attempts: 0,
                backoff: Duration::from_millis(1),
            },
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, SfErrorCode::ConnectionClosed);
    assert!(server.seen.lock().unwrap().is_empty());
    server.task.abort();
}

struct ScriptedSseServer {
    addr: SocketAddr,
    requests: Arc<Mutex<Vec<String>>>,
    task: tokio::task::JoinHandle<()>,
}

impl ScriptedSseServer {
    async fn start(responses: Vec<(&'static str, String)>) -> Self {
        Self::start_with_behavior(responses, false).await
    }

    async fn start_with_behavior(
        responses: Vec<(&'static str, String)>,
        hold_open_until_close: bool,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let requests_clone = requests.clone();
        let task = tokio::spawn(async move {
            for (status, body) in responses {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let mut buf = Vec::new();
                let mut chunk = [0u8; 2048];
                while let Ok(n) = stream.read(&mut chunk).await {
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if buf.windows(4).any(|window| window == b"\r\n\r\n") {
                        break;
                    }
                    if buf.len() > 32 * 1024 {
                        break;
                    }
                }
                requests_clone
                    .lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&buf).to_string());
                if status.starts_with("200") {
                    let header = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n\r\n"
                    );
                    if stream.write_all(header.as_bytes()).await.is_err() {
                        continue;
                    }
                    let _ = stream.write_all(body.as_bytes()).await;
                    let _ = stream.flush().await;
                    if hold_open_until_close {
                        let mut close_buf = [0u8; 1];
                        let _ = tokio::time::timeout(
                            Duration::from_secs(3),
                            stream.read(&mut close_buf),
                        )
                        .await;
                    }
                } else {
                    write_http_response(&mut stream, status, "", &body).await;
                }
            }
        });
        Self {
            addr,
            requests,
            task,
        }
    }
}

fn event_item(item: SseStreamItem) -> (String, String) {
    match item {
        SseStreamItem::Event(event) => (event.event, event.data),
        other => panic!("expected event, got {other:?}"),
    }
}

#[tokio::test]
async fn trace_sse_sends_after_seq_and_last_event_id_and_dedups_replay() {
    let body = concat!(
        ": heartbeat\n",
        "id: 5\nevent: trace\ndata: {\"type\":\"old\",\"seq\":5}\n\n",
        "id: 6\nevent: trace\ndata: {\"type\":\"one\",\"seq\":6,\"sessionId\":\"sess-trace-1\",\"runId\":\"run-one\",\"token\":\"synthetic-secret-1234567890abcdef1234567890abcdef\"}\n\n",
        "id: 6\nevent: trace\ndata: {\"type\":\"duplicate\",\"seq\":6}\n\n",
        "id: 7\nevent: coverage\ndata: {\"coveredThroughSeq\":7}\n\n",
    )
    .to_string();
    let server = ScriptedSseServer::start(vec![("200 OK", body)]).await;
    let client = SfClient::new(sse_config(
        server.addr,
        Arc::new(RotatingCredentialSource::new(["trace-token"])),
    ));
    tokio::time::timeout(Duration::from_secs(3), async {
        let mut session = client
            .open_trace_stream("factory-one", "run-one", 5)
            .await
            .unwrap();
        let (event, data) = event_item(session.next_item(Duration::from_secs(2)).await.unwrap());
        assert_eq!(event, "trace");
        let data: Value = serde_json::from_str(&data).unwrap();
        assert_eq!(data["type"], "one");
        assert_eq!(data["seq"], 6);
        assert_eq!(data["sessionId"], "sess-trace-1");
        assert_eq!(data["runId"], "run-one");
        assert_eq!(data["token"], "REDACTED");
        let (event, _) = event_item(session.next_item(Duration::from_secs(2)).await.unwrap());
        assert_eq!(event, "coverage");
        assert_eq!(
            session.next_item(Duration::from_secs(2)).await.unwrap(),
            SseStreamItem::Closed(SseKind::Trace)
        );
        assert_eq!(session.last_seq(), Some(7));
    })
    .await
    .unwrap();
    let requests = server.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 1);
    let first_line = requests[0].lines().next().unwrap();
    assert_eq!(
        first_line,
        "GET /api/v1/factories/factory-one/traces/run-one/stream?afterSeq=5 HTTP/1.1"
    );
    assert!(requests[0]
        .to_ascii_lowercase()
        .contains("last-event-id: 5\r"));
    assert!(requests[0].contains("Bearer trace-token"));
    server.task.abort();
}

#[tokio::test]
async fn session_sse_forces_after_seq_query_dedups_and_omits_last_event_id() {
    let body = concat!(
        "id: 5\nevent: session\ndata: {\"seq\":5,\"text\":\"old\"}\n\n",
        "id: 6\nevent: session\ndata: {\"seq\":6,\"text\":\"first\"}\n\n",
        "id: 6\nevent: session\ndata: {\"seq\":6,\"text\":\"duplicate\"}\n\n",
        "id: 7\nevent: session\ndata: {\"seq\":7,\"text\":\"second\"}\n\n",
    )
    .to_string();
    let server = ScriptedSseServer::start(vec![("200 OK", body)]).await;
    let client = SfClient::new(sse_config(
        server.addr,
        Arc::new(RotatingCredentialSource::new(["session-token"])),
    ));
    tokio::time::timeout(Duration::from_secs(3), async {
        let mut session = client.open_session_stream("session-one", 5).await.unwrap();
        let (_, first) = event_item(session.next_item(Duration::from_secs(2)).await.unwrap());
        let (_, second) = event_item(session.next_item(Duration::from_secs(2)).await.unwrap());
        let first: Value = serde_json::from_str(&first).unwrap();
        let second: Value = serde_json::from_str(&second).unwrap();
        assert_eq!(first["seq"], 6);
        assert_eq!(first["text"], "first");
        assert_eq!(second["seq"], 7);
        assert_eq!(second["text"], "second");
        assert_eq!(
            session.next_item(Duration::from_secs(2)).await.unwrap(),
            SseStreamItem::Closed(SseKind::Session)
        );
        assert_eq!(session.last_seq(), Some(7));
    })
    .await
    .unwrap();
    let requests = server.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 1);
    let first_line = requests[0].lines().next().unwrap();
    assert_eq!(
        first_line,
        "GET /api/v1/sessions/session-one/stream?afterSeq=5 HTTP/1.1"
    );
    assert!(!requests[0].to_ascii_lowercase().contains("last-event-id:"));
    server.task.abort();
}

#[tokio::test]
async fn sse_401_reloads_once_and_redirect_is_blocked() {
    let server = ScriptedSseServer::start(vec![
        ("401 Unauthorized", "{\"error\":\"stale\"}".to_string()),
        (
            "200 OK",
            "id: 1\nevent: trace\ndata: {\"seq\":1,\"ok\":true}\n\n".to_string(),
        ),
    ])
    .await;
    let source = Arc::new(RotatingCredentialSource::new(["sse-old", "sse-new"]));
    let client = SfClient::new(sse_config(server.addr, source.clone()));
    tokio::time::timeout(Duration::from_secs(3), async {
        let mut session = client
            .open_trace_stream("factory-one", "run-one", 0)
            .await
            .unwrap();
        assert!(session.retried_after_refresh());
        let (_, data) = event_item(session.next_item(Duration::from_secs(2)).await.unwrap());
        assert_eq!(data, "{\"ok\":true,\"seq\":1}");
    })
    .await
    .unwrap();
    assert_eq!(source.reads(), 2);
    let requests = server.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    assert!(requests[0].contains("Bearer sse-old"));
    assert!(requests[1].contains("Bearer sse-new"));
    server.task.abort();

    let server = ScriptedSseServer::start(vec![
        ("401 Unauthorized", "{}".to_string()),
        ("401 Unauthorized", "{}".to_string()),
    ])
    .await;
    let source = Arc::new(RotatingCredentialSource::new(["a", "b", "c"]));
    let client = SfClient::new(sse_config(server.addr, source.clone()));
    let err = client
        .open_session_stream("session-one", 0)
        .await
        .unwrap_err();
    assert_eq!(err.code, SfErrorCode::Unauthorized);
    assert!(err.retried_after_refresh);
    assert_eq!(source.reads(), 2);
    assert_eq!(server.requests.lock().unwrap().len(), 2);
    server.task.abort();

    let server = ScriptedSseServer::start(vec![("302 Found", String::new())]).await;
    let client = SfClient::new(sse_config(
        server.addr,
        Arc::new(RotatingCredentialSource::new(["redirect-token"])),
    ));
    let err = client
        .open_trace_stream("factory-one", "run-one", 0)
        .await
        .unwrap_err();
    assert_eq!(err.code, SfErrorCode::RedirectBlocked);
    server.task.abort();
}

#[tokio::test]
async fn sse_bounded_buffer_emits_gap_for_eviction_and_oversized_event() {
    let body = concat!(
        "id: 1\nevent: trace\ndata: {\"seq\":1}\n\n",
        "id: 2\nevent: trace\ndata: {\"seq\":2}\n\n",
        "id: 3\nevent: trace\ndata: {\"seq\":3}\n\n",
        "id: 4\nevent: trace\ndata: {\"seq\":4,\"payload\":\"",
    )
    .to_string()
        + &"x".repeat(5000)
        + "\"}\n\n";
    let server = ScriptedSseServer::start(vec![("200 OK", body)]).await;
    let client = SfClient::new(sse_config(
        server.addr,
        Arc::new(RotatingCredentialSource::new(["buffer-token"])),
    ));
    tokio::time::timeout(Duration::from_secs(3), async {
        let mut session = client
            .open_trace_stream("factory-one", "run-one", 0)
            .await
            .unwrap();
        let mut saw_eviction_gap = false;
        let mut saw_oversize_gap = false;
        loop {
            match session.next_item(Duration::from_secs(2)).await.unwrap() {
                SseStreamItem::Gap(gap) => {
                    if gap.reason.contains("evicted") {
                        assert_eq!(gap.from_seq, Some(1));
                        assert_eq!(gap.last_continuous_seq, Some(0));
                        saw_eviction_gap = true;
                    } else {
                        assert_eq!(gap.from_seq, Some(4));
                        assert_eq!(gap.to_seq, Some(4));
                        assert_eq!(gap.resume_after_seq, Some(3));
                        assert!(gap.reason.contains("exceeds"));
                        saw_oversize_gap = true;
                    }
                }
                SseStreamItem::Event(_) => {}
                SseStreamItem::Closed(_) => break,
            }
        }
        assert!(saw_eviction_gap);
        assert!(saw_oversize_gap);
        assert_eq!(session.buffer().len(), 2);
        assert!(session.buffer().bytes() <= 4096);
        assert_eq!(session.last_seq(), Some(4));
        assert_eq!(session.buffer().dropped_range(), Some((1, 4)));
    })
    .await
    .unwrap();
    server.task.abort();
}

#[tokio::test]
async fn sse_idle_timeout_can_resume_and_drop_closes_connection() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 2048];
        let _ = stream.read(&mut buf).await;
        let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n\r\n";
        stream.write_all(header.as_bytes()).await.unwrap();
        stream
            .write_all(b"id: 1\nevent: trace\ndata: {\"seq\":1}\n\n")
            .await
            .unwrap();
        stream.flush().await.unwrap();
        tokio::time::sleep(Duration::from_millis(250)).await;
        stream
            .write_all(b"id: 2\nevent: trace\ndata: {\"seq\":2}\n\n")
            .await
            .unwrap();
        stream.flush().await.unwrap();
        let mut close_buf = [0u8; 1];
        let closed =
            tokio::time::timeout(Duration::from_secs(2), stream.read(&mut close_buf)).await;
        assert!(closed.is_ok());
    });
    let client = SfClient::new(sse_config(
        addr,
        Arc::new(RotatingCredentialSource::new(["idle-sse-token"])),
    ));
    tokio::time::timeout(Duration::from_secs(4), async {
        let mut session = client
            .open_trace_stream("factory-one", "run-one", 0)
            .await
            .unwrap();
        let (_, first) = event_item(session.next_item(Duration::from_secs(2)).await.unwrap());
        assert!(first.contains("\"seq\":1"));
        let err = session
            .next_item(Duration::from_millis(75))
            .await
            .unwrap_err();
        assert_eq!(err.code, SfErrorCode::Timeout);
        let (_, second) = event_item(session.next_item(Duration::from_secs(2)).await.unwrap());
        assert!(second.contains("\"seq\":2"));
        drop(session);
    })
    .await
    .unwrap();
    server.await.unwrap();
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: &str,
    extra_headers: &str,
    body: &str,
) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{extra_headers}\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

fn ws_config(addr: SocketAddr, source: Arc<dyn CredentialSource>) -> SfClientConfig {
    let mut config = SfClientConfig::with_static_base(format!("http://{addr}"), "unused");
    config.credential_source = source;
    config.timeout = Duration::from_secs(2);
    config.ws_idle_timeout = Duration::from_secs(2);
    config
}

fn sse_config(addr: SocketAddr, source: Arc<dyn CredentialSource>) -> SfClientConfig {
    let mut config = ws_config(addr, source);
    config.buffer = BufferConfig::new(2, 4096);
    config
}

#[tokio::test]
async fn sse_long_lived_stream_survives_beyond_config_timeout() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 2048];
        let _ = stream.read(&mut buf).await;
        let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n\r\n";
        stream.write_all(header.as_bytes()).await.unwrap();
        for seq in 1..=4u64 {
            let frame = format!(
                "id: {seq}\nevent: trace\ndata: {{\"seq\":{seq},\"sessionId\":\"sess-long\"}}\n\n"
            );
            stream.write_all(frame.as_bytes()).await.unwrap();
            stream.flush().await.unwrap();
            if seq < 4 {
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
        }
    });

    // Total stream duration (~360ms) intentionally exceeds config.timeout (200ms).
    let mut config = sse_config(
        addr,
        Arc::new(RotatingCredentialSource::new(["long-sse-token"])),
    );
    config.timeout = Duration::from_millis(200);
    config.buffer = BufferConfig::new(10, 8192);
    let client = SfClient::new(config);

    tokio::time::timeout(Duration::from_secs(4), async {
        let mut session = client
            .open_trace_stream_scoped("factory-one", "run-one", Some("proj-1"), 0)
            .await
            .unwrap();
        for expected_seq in 1..=4u64 {
            let (ev, data) = event_item(session.next_item(Duration::from_secs(2)).await.unwrap());
            assert_eq!(ev, "trace");
            let parsed: Value = serde_json::from_str(&data).unwrap();
            assert_eq!(parsed["seq"], expected_seq);
            assert_eq!(parsed["sessionId"], "sess-long");
        }
        assert_eq!(
            session.next_item(Duration::from_secs(2)).await.unwrap(),
            SseStreamItem::Closed(SseKind::Trace)
        );
    })
    .await
    .unwrap();
    server.await.unwrap();
}

#[tokio::test]
async fn ws_reconnect_retries_only_retryable_errors_and_exits_early_on_non_retryable() {
    // 1. Retryable 503 succeeds on attempt 2 and delivers the subscription frame intact.
    let (tx, mut rx) = tokio::sync::mpsc::channel(4);
    let server = ScriptedWsServer::start(
        WsHandshakePlan::RejectThenAccept(vec![503]),
        move |mut ws| {
            let tx = tx.clone();
            async move {
                if let Some(Ok(tokio_tungstenite::tungstenite::Message::Text(text))) =
                    ws.next().await
                {
                    let _ = tx
                        .send(serde_json::from_str::<Value>(text.as_str()).unwrap())
                        .await;
                }
                let _ = ws.close(None).await;
            }
        },
    )
    .await;
    let client = SfClient::new(ws_config(
        server.addr,
        Arc::new(RotatingCredentialSource::new(["retry-ws-token"])),
    ));
    let sub = json!({"type": "subscribe", "sessionId": "sess-reconnected"});
    let ws = client
        .connect_ws_with_reconnect(
            WsReconnectPolicy {
                max_attempts: 3,
                backoff: Duration::from_millis(10),
            },
            Some(&sub),
        )
        .await
        .unwrap();
    assert_eq!(server.seen.lock().unwrap().len(), 2);
    let sent = rx.recv().await.unwrap();
    assert_eq!(sent["sessionId"], "sess-reconnected");
    ws.close().await;
    server.task.abort();

    // 2. Persistent 401: connect_ws does 1 internal refresh (2 handshakes); outer reconnect must NOT retry.
    let server_401 = ScriptedWsServer::start(
        WsHandshakePlan::RejectThenAccept(vec![401, 401, 401, 401]),
        |_ws| async {},
    )
    .await;
    let source = Arc::new(RotatingCredentialSource::new(["t1", "t2", "t3", "t4"]));
    let client = SfClient::new(ws_config(server_401.addr, source.clone()));
    let err = client
        .connect_ws_with_reconnect(
            WsReconnectPolicy {
                max_attempts: 3,
                backoff: Duration::from_millis(5),
            },
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, SfErrorCode::Unauthorized);
    assert!(err.retried_after_refresh);
    assert_eq!(source.reads(), 2);
    assert_eq!(server_401.seen.lock().unwrap().len(), 2);
    server_401.task.abort();

    // 3. Non-retryable 302 RedirectBlocked exits immediately on first attempt (1 handshake).
    let server_302 = ScriptedWsServer::start(
        WsHandshakePlan::RejectThenAccept(vec![302, 302, 302]),
        |_ws| async {},
    )
    .await;
    let client = SfClient::new(ws_config(
        server_302.addr,
        Arc::new(RotatingCredentialSource::new(["tok"])),
    ));
    let err = client
        .connect_ws_with_reconnect(
            WsReconnectPolicy {
                max_attempts: 3,
                backoff: Duration::from_millis(5),
            },
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, SfErrorCode::RedirectBlocked);
    assert_eq!(server_302.seen.lock().unwrap().len(), 1);
    server_302.task.abort();

    // 4. Non-retryable LoopbackRequired exits immediately without sleeping/retrying.
    let lan = ["192", "168", "1", "20"].join(".");
    let bad_client = SfClient::new(SfClientConfig::with_static_base(
        format!("http://{lan}:18920"),
        "tok",
    ));
    let err = bad_client
        .connect_ws_with_reconnect(
            WsReconnectPolicy {
                max_attempts: 3,
                backoff: Duration::from_secs(5),
            },
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, SfErrorCode::LoopbackRequired);
}

#[tokio::test]
async fn ipv6_loopback_ws_and_sse_work_end_to_end() {
    // 1. IPv6 WebSocket
    let (tx, mut rx) = tokio::sync::mpsc::channel(4);
    let ws_server =
        ScriptedWsServer::start_on("[::1]:0", WsHandshakePlan::AcceptAll, move |mut ws| {
            let tx = tx.clone();
            async move {
                if let Some(Ok(tokio_tungstenite::tungstenite::Message::Text(text))) =
                    ws.next().await
                {
                    let _ = tx
                        .send(serde_json::from_str::<Value>(text.as_str()).unwrap())
                        .await;
                    let _ = ws
                        .send(tokio_tungstenite::tungstenite::Message::Text(
                            json!({"type": "ack", "sessionId": "sess-v6"})
                                .to_string()
                                .into(),
                        ))
                        .await;
                }
                let _ = ws.close(None).await;
            }
        })
        .await;

    let ws_client = SfClient::new(ws_config(
        ws_server.addr,
        Arc::new(RotatingCredentialSource::new(["v6-ws-token"])),
    ));
    let mut ws = ws_client.connect_ws().await.unwrap();
    {
        let seen = ws_server.seen.lock().unwrap();
        let port = ws_server.addr.port();
        assert_eq!(
            seen[0].header("host"),
            Some(format!("[::1]:{port}").as_str())
        );
        assert_eq!(
            seen[0].header("origin"),
            Some(format!("http://[::1]:{port}").as_str())
        );
    }
    ws.send_json(&json!({"type": "subscribe", "sessionId": "sess-v6"}))
        .await
        .unwrap();
    assert_eq!(rx.recv().await.unwrap()["sessionId"], "sess-v6");
    let reply = ws.recv_json(Duration::from_secs(2)).await.unwrap();
    assert_eq!(reply["sessionId"], "sess-v6");
    ws.close().await;
    ws_server.task.abort();

    // 2. IPv6 SSE (also verifies scoped projectId query parameter)
    let listener = TcpListener::bind("[::1]:0").await.unwrap();
    let sse_addr = listener.local_addr().unwrap();
    let observed_req = Arc::new(Mutex::new(String::new()));
    let observed_req_clone = observed_req.clone();
    let sse_server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 2048];
        let n = stream.read(&mut buf).await.unwrap();
        *observed_req_clone.lock().unwrap() = String::from_utf8_lossy(&buf[..n]).to_string();
        let response = concat!(
            "HTTP/1.1 200 OK\r\n",
            "Content-Type: text/event-stream\r\n",
            "Cache-Control: no-cache\r\n\r\n",
            "id: 1\nevent: trace\ndata: {\"seq\":1,\"sessionId\":\"sess-v6-sse\"}\n\n"
        );
        stream.write_all(response.as_bytes()).await.unwrap();
    });

    let sse_client = SfClient::new(sse_config(
        sse_addr,
        Arc::new(RotatingCredentialSource::new(["v6-sse-token"])),
    ));
    let mut session = sse_client
        .open_trace_stream_scoped("f1", "r1", Some("proj-v6"), 0)
        .await
        .unwrap();
    let (_, data) = event_item(session.next_item(Duration::from_secs(2)).await.unwrap());
    let parsed: Value = serde_json::from_str(&data).unwrap();
    assert_eq!(parsed["sessionId"], "sess-v6-sse");
    sse_server.await.unwrap();
    let first_line = observed_req
        .lock()
        .unwrap()
        .lines()
        .next()
        .unwrap()
        .to_string();
    assert_eq!(
        first_line,
        "GET /api/v1/factories/f1/traces/r1/stream?afterSeq=0&projectId=proj-v6 HTTP/1.1"
    );
}

#[tokio::test]
async fn dynamic_daemon_descriptor_ws_and_sse_refresh_port_on_401() {
    let dir = tempdir().unwrap();

    // --- WS dynamic port refresh on 401 ---
    let ws_descriptor = dir.path().join("ws-daemon.json");
    let ws_b = ScriptedWsServer::start(WsHandshakePlan::AcceptAll, |_ws| async {}).await;
    let ws_b_addr = ws_b.addr;

    let ws_a_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_a_addr = ws_a_listener.local_addr().unwrap();
    std::fs::write(
        &ws_descriptor,
        serde_json::to_vec(&json!({
            "url": format!("http://{ws_a_addr}"),
            "token": "ws-old-port"
        }))
        .unwrap(),
    )
    .unwrap();
    let ws_descriptor_clone = ws_descriptor.clone();
    let ws_a = tokio::spawn(async move {
        if let Ok((stream, _)) = ws_a_listener.accept().await {
            let _ = tokio_tungstenite::accept_hdr_async(
                stream,
                move |_req: &Request, _resp: Response| -> Result<Response, ErrorResponse> {
                    std::fs::write(
                        &ws_descriptor_clone,
                        serde_json::to_vec(&json!({
                            "url": format!("http://{ws_b_addr}"),
                            "token": "ws-new-port"
                        }))
                        .unwrap(),
                    )
                    .unwrap();
                    Err(tokio_tungstenite::tungstenite::http::Response::builder()
                        .status(StatusCode::UNAUTHORIZED)
                        .body(Some("rotated".to_string()))
                        .unwrap())
                },
            )
            .await;
        }
    });

    let ws_client = SfClient::new(SfClientConfig {
        base_url: None,
        credential_source: Arc::new(DaemonDescriptorCredentialSource::from_path(ws_descriptor)),
        timeout: Duration::from_secs(2),
        ws_idle_timeout: Duration::from_secs(2),
        buffer: BufferConfig::new(4, 4096),
    });
    let ws = ws_client.connect_ws().await.unwrap();
    assert!(ws.retried_after_refresh());
    assert_eq!(
        ws_b.seen.lock().unwrap()[0].header("authorization"),
        Some("Bearer ws-new-port")
    );
    ws.close().await;
    ws_a.abort();
    ws_b.task.abort();

    // --- SSE dynamic port refresh on 401 ---
    let sse_descriptor = dir.path().join("sse-daemon.json");
    let sse_b = ScriptedSseServer::start(vec![(
        "200 OK",
        "id: 1\nevent: trace\ndata: {\"seq\":1,\"sessionId\":\"sess-sse-b\"}\n\n".to_string(),
    )])
    .await;
    let sse_b_addr = sse_b.addr;

    let sse_a_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sse_a_addr = sse_a_listener.local_addr().unwrap();
    std::fs::write(
        &sse_descriptor,
        serde_json::to_vec(&json!({
            "url": format!("http://{sse_a_addr}"),
            "token": "sse-old-port"
        }))
        .unwrap(),
    )
    .unwrap();
    let sse_descriptor_clone = sse_descriptor.clone();
    let sse_a = tokio::spawn(async move {
        if let Ok((mut stream, _)) = sse_a_listener.accept().await {
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf).await;
            std::fs::write(
                &sse_descriptor_clone,
                serde_json::to_vec(&json!({
                    "url": format!("http://{sse_b_addr}"),
                    "token": "sse-new-port"
                }))
                .unwrap(),
            )
            .unwrap();
            write_http_response(&mut stream, "401 Unauthorized", "", r#"{"error":"old"}"#).await;
        }
    });

    let sse_client = SfClient::new(SfClientConfig {
        base_url: None,
        credential_source: Arc::new(DaemonDescriptorCredentialSource::from_path(sse_descriptor)),
        timeout: Duration::from_secs(2),
        ws_idle_timeout: Duration::from_secs(2),
        buffer: BufferConfig::new(4, 4096),
    });
    let mut session = sse_client.open_trace_stream("f1", "r1", 0).await.unwrap();
    assert!(session.retried_after_refresh());
    let (_, data) = event_item(session.next_item(Duration::from_secs(2)).await.unwrap());
    assert!(data.contains("\"sessionId\":\"sess-sse-b\""));
    assert!(sse_b.requests.lock().unwrap()[0].contains("Bearer sse-new-port"));
    sse_a.abort();
    sse_b.task.abort();
}
