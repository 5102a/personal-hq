//! M1-04 contract tests for the read-only PA CLI adapter.
//!
//! Every case runs against a synthetic fixture in a temporary directory: a fake
//! `node` batch program plus fixed-output files. No real PA installation, no
//! real `pa.local.sqlite`, and no network is touched.

use personal_hq_desktop_lib::logging::{Logger, MemorySink};
use personal_hq_desktop_lib::pa_client::{
    parse_brief, parse_history, parse_projects, LeaseProjection, LeaseState, NodeVersion, PaClient,
    PaClientConfig, PaError, PaReadOnlyOp, PA_GOAL_WRITE_OPS, PA_READ_ONLY_OPS,
};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tempfile::TempDir;

const SYNTHETIC_TOKEN: &str = "synthetic-hub-token-value";

/// Fake `node` program: `--version` prints `version.txt`, any other argument
/// drains stdin into `stdin.txt` and then emits the configured fixed output.
const FAKE_NODE_SCRIPT: &str = "@echo off\r\n\
setlocal enabledelayedexpansion\r\n\
if \"%~1\"==\"--version\" (\r\n\
  type \"%PHQ_FAKE_NODE_DIR%\\version.txt\"\r\n\
  exit /b 0\r\n\
)\r\n\
if exist \"%PHQ_FAKE_NODE_DIR%\\sleep.txt\" ping -n 15 127.0.0.1 >nul\r\n\
more > \"%PHQ_FAKE_NODE_DIR%\\stdin.txt\"\r\n\
if exist \"%PHQ_FAKE_NODE_DIR%\\stderr.txt\" type \"%PHQ_FAKE_NODE_DIR%\\stderr.txt\" 1>&2\r\n\
set PHQ_EXIT_CODE=0\r\n\
if exist \"%PHQ_FAKE_NODE_DIR%\\exitcode.txt\" set /p PHQ_EXIT_CODE=<\"%PHQ_FAKE_NODE_DIR%\\exitcode.txt\"\r\n\
if exist \"%PHQ_FAKE_NODE_DIR%\\stdout.txt\" type \"%PHQ_FAKE_NODE_DIR%\\stdout.txt\"\r\n\
exit /b !PHQ_EXIT_CODE!\r\n";

struct Fixture {
    directory: TempDir,
    node: PathBuf,
    script: PathBuf,
}

impl Fixture {
    fn new(version: &str) -> Self {
        let directory = tempfile::tempdir().expect("tempdir");
        let root = directory.path();
        let node = root.join("fake-node.cmd");
        fs::write(&node, FAKE_NODE_SCRIPT).expect("write fake node");
        fs::write(root.join("version.txt"), format!("{version}\r\n")).expect("write version");
        let script = root.join("cli.ts");
        fs::write(&script, "// synthetic PA CLI entry\n").expect("write cli script");
        Self {
            directory,
            node,
            script,
        }
    }

    fn root(&self) -> &Path {
        self.directory.path()
    }

    fn write(&self, name: &str, content: &str) {
        fs::write(self.root().join(name), content).expect("write fixture file");
    }

    fn client(&self) -> PaClient {
        PaClient::new(
            PaClientConfig::new(&self.node, &self.script)
                .env(
                    "PHQ_FAKE_NODE_DIR",
                    self.root().to_string_lossy().into_owned(),
                )
                .timeout(Duration::from_secs(20)),
        )
    }

    fn stdin_request(&self) -> Option<String> {
        fs::read_to_string(self.root().join("stdin.txt")).ok()
    }
}

fn brief_document() -> String {
    r#"{
      "sequence": 42,
      "goals": [{"id":"g1","title":"goal","acceptance":"acc","priority":2,"status":"open"}],
      "decisions": [{"id":"d1","goalId":"g1","sourceRef":"ref","summary":"sum"}],
      "tasks": [{
        "id":"t1","goalId":"g1","title":"task","owner":"hq","dependsOn":["t0"],
        "version":3,"status":"ready","evidence":[{"note":"kept"}],"waitingFor":["t0"]
      }]
    }"#
    .to_owned()
}

fn history_document() -> String {
    r#"{
      "entries": [
        {"seq":1,"kind":"task","id":"t1","at":"2026-01-01T00:00:00Z","action":"created","data":{"id":"t1"}},
        {"seq":2,"kind":"task","id":"t1","at":"2026-01-02T00:00:00Z","action":"transfer",
         "data":{"id":"t1","lease":{"epoch":4,"holder":"hq","expiresAt":1767225600000}}}
      ]
    }"#
    .to_owned()
}

fn projects_document() -> String {
    r#"{"projects":[{"id":"p1","factoryId":"f1","riskLevel":"high","baseSha":"abc123","checks":["lint","test"]}]}"#
        .to_owned()
}

#[tokio::test]
async fn compatible_runtime_returns_a_parsed_brief_with_unknown_lease() {
    let fixture = Fixture::new("v24.12.0");
    fixture.write("stdout.txt", &brief_document());

    let brief = fixture.client().brief().await.expect("brief");

    assert_eq!(brief.sequence, 42);
    assert_eq!(brief.goals.len(), 1);
    assert_eq!(brief.decisions[0].source_ref, "ref");
    assert_eq!(brief.tasks[0].waiting_for, vec!["t0".to_owned()]);
    assert_eq!(brief.tasks[0].lease.state, LeaseState::Unknown);
    assert_eq!(brief.tasks[0].lease.epoch, None);

    let request = fixture.stdin_request().expect("stdin captured");
    assert_eq!(request.trim(), PaReadOnlyOp::Brief.to_request_json());
}

#[tokio::test]
async fn history_page_projects_transfer_leases_without_tokens() {
    let fixture = Fixture::new("v24.19.0");
    fixture.write("stdout.txt", &history_document());

    let page = fixture.client().history(0).await.expect("history");

    assert_eq!(page.entries.len(), 2);
    assert!(!page.page_limit_reached);
    assert_eq!(page.next_after, None);
    let projection = LeaseProjection::from_history(&page);
    assert!(projection.complete);
    let view = projection.lease_for("t1");
    assert_eq!(view.state, LeaseState::Known);
    assert_eq!(view.epoch, Some(4));
    assert_eq!(view.holder.as_deref(), Some("hq"));
    assert!(!view.truncated);
    assert_eq!(projection.lease_for("missing").state, LeaseState::Unknown);

    let request = fixture.stdin_request().expect("stdin captured");
    assert_eq!(
        request.trim(),
        PaReadOnlyOp::History { after: 0 }.to_request_json()
    );
}

#[tokio::test]
async fn projects_response_is_parsed() {
    let fixture = Fixture::new("v25.1.0");
    fixture.write("stdout.txt", &projects_document());

    let projects = fixture.client().projects().await.expect("projects");

    assert_eq!(projects.projects.len(), 1);
    assert_eq!(projects.projects[0].factory_id, "f1");
    assert_eq!(projects.projects[0].risk_level.as_deref(), Some("high"));
    assert_eq!(projects.projects[0].checks, vec!["lint", "test"]);
}

#[tokio::test]
async fn node_below_24_12_returns_pa_runtime_incompatible_without_calling_the_cli() {
    let fixture = Fixture::new("v22.20.0");
    fixture.write("stdout.txt", &brief_document());

    let error = fixture.client().brief().await.expect_err("must fail");

    assert_eq!(
        error,
        PaError::RuntimeIncompatible {
            detected: NodeVersion::parse("v22.20.0").expect("parse")
        }
    );
    assert_eq!(error.code(), "PA_RUNTIME_INCOMPATIBLE");
    assert!(
        fixture.stdin_request().is_none(),
        "the CLI must not be invoked when the runtime gate fails"
    );
}

#[tokio::test]
async fn unreadable_version_banner_fails_closed() {
    let fixture = Fixture::new("not-a-node-banner");
    fixture.write("stdout.txt", &brief_document());

    let error = fixture.client().brief().await.expect_err("must fail");

    assert_eq!(error, PaError::RuntimeVersionUnknown);
    assert_eq!(error.code(), "PA_RUNTIME_VERSION_UNKNOWN");
    assert!(fixture.stdin_request().is_none());
}

#[tokio::test]
async fn missing_node_program_is_reported_without_panicking() {
    let directory = tempfile::tempdir().expect("tempdir");
    let script = directory.path().join("cli.ts");
    fs::write(&script, "// synthetic\n").expect("write script");
    let client = PaClient::new(PaClientConfig::new(
        directory.path().join("absent-node.exe"),
        &script,
    ));

    let error = client.brief().await.expect_err("must fail");

    assert_eq!(error, PaError::SpawnFailed);
    assert_eq!(error.code(), "PA_CLI_SPAWN_FAILED");
}

#[tokio::test]
async fn undiscoverable_node_program_name_is_reported() {
    let directory = tempfile::tempdir().expect("tempdir");
    let script = directory.path().join("cli.ts");
    fs::write(&script, "// synthetic\n").expect("write script");
    let client = PaClient::new(PaClientConfig::new(
        "phq-definitely-not-installed-node",
        &script,
    ));

    let error = client.brief().await.expect_err("must fail");

    assert_eq!(error, PaError::NodeNotFound);
    assert_eq!(error.code(), "PA_NODE_NOT_FOUND");
}

#[tokio::test]
async fn missing_cli_script_is_reported_before_any_spawn() {
    let fixture = Fixture::new("v24.12.0");
    let client = PaClient::new(
        PaClientConfig::new(&fixture.node, fixture.root().join("absent-cli.ts")).env(
            "PHQ_FAKE_NODE_DIR",
            fixture.root().to_string_lossy().into_owned(),
        ),
    );

    let error = client.brief().await.expect_err("must fail");

    assert_eq!(error, PaError::CliScriptMissing);
    assert_eq!(error.code(), "PA_CLI_SCRIPT_MISSING");
}

#[tokio::test]
async fn empty_malformed_and_truncated_stdout_fail_closed() {
    let empty = Fixture::new("v24.12.0");
    fs::write(empty.root().join("stdout.txt"), "   \r\n").expect("write stdout");
    assert_eq!(
        empty.client().brief().await.expect_err("must fail"),
        PaError::OutputEmpty
    );

    let malformed = Fixture::new("v24.12.0");
    malformed.write("stdout.txt", "this is not json");
    assert_eq!(
        malformed.client().brief().await.expect_err("must fail"),
        PaError::OutputMalformed
    );

    let truncated = Fixture::new("v24.12.0");
    truncated.write("stdout.txt", &brief_document());
    let client = PaClient::new(
        PaClientConfig::new(&truncated.node, &truncated.script)
            .env(
                "PHQ_FAKE_NODE_DIR",
                truncated.root().to_string_lossy().into_owned(),
            )
            .max_output_bytes(16),
    );
    assert_eq!(
        client.brief().await.expect_err("must fail"),
        PaError::OutputTruncated
    );
}

#[tokio::test]
async fn response_with_missing_fields_is_rejected() {
    let fixture = Fixture::new("v24.12.0");
    fixture.write("stdout.txt", r#"{"sequence":1,"goals":[],"decisions":[]}"#);

    let error = fixture.client().brief().await.expect_err("must fail");

    assert_eq!(error, PaError::OutputMalformed);
}

#[tokio::test]
async fn whitelisted_cli_error_is_passed_through_and_unknown_code_is_not() {
    let whitelisted = Fixture::new("v24.12.0");
    whitelisted.write("stderr.txt", "{\"error\":\"read_only\"}\r\n");
    whitelisted.write("exitcode.txt", "1");
    let error = whitelisted.client().brief().await.expect_err("must fail");
    assert_eq!(error.code(), "PA_CLI_REJECTED");
    assert_eq!(error.cli_code(), Some("read_only"));

    let unknown = Fixture::new("v24.12.0");
    unknown.write("stderr.txt", "{\"error\":\"invalid_or_unavailable\"}\r\n");
    unknown.write("exitcode.txt", "1");
    let error = unknown.client().brief().await.expect_err("must fail");
    assert_eq!(error, PaError::CliFailed);
    assert_eq!(error.cli_code(), None);
}

#[tokio::test]
async fn timeout_is_reported_as_a_stable_code() {
    let fixture = Fixture::new("v24.12.0");
    fixture.write("sleep.txt", "1");
    fixture.write("stdout.txt", &brief_document());
    let client = PaClient::new(
        PaClientConfig::new(&fixture.node, &fixture.script)
            .env(
                "PHQ_FAKE_NODE_DIR",
                fixture.root().to_string_lossy().into_owned(),
            )
            .timeout(Duration::from_millis(700)),
    );

    let error = client.brief().await.expect_err("must fail");

    assert_eq!(error, PaError::Timeout);
    assert_eq!(error.code(), "PA_CLI_TIMEOUT");
}

#[tokio::test]
async fn child_environment_never_carries_lease_variables() {
    let fixture = Fixture::new("v24.12.0");
    fixture.write("stdout.txt", &brief_document());
    let client = PaClient::new(
        PaClientConfig::new(&fixture.node, &fixture.script)
            .env(
                "PHQ_FAKE_NODE_DIR",
                fixture.root().to_string_lossy().into_owned(),
            )
            .env("PA_LEASE_TOKEN", SYNTHETIC_TOKEN)
            .env("PA_LEASE_TASK", "task_1")
            .env("PA_LEASE_EPOCH", "1"),
    );

    let vars = client.child_env();
    assert!(vars
        .iter()
        .all(|(key, _)| !key.to_ascii_uppercase().starts_with("PA_LEASE_")));
    assert!(vars
        .iter()
        .all(|(_, value)| !value.contains(SYNTHETIC_TOKEN)));

    client.brief().await.expect("brief");
}

#[tokio::test]
async fn failures_are_logged_with_codes_and_without_payload_or_paths() {
    let fixture = Fixture::new("v22.20.0");
    fixture.write("stdout.txt", &brief_document());
    let sink = Arc::new(MemorySink::new());
    let logger = Arc::new(Logger::with_shared_sink(sink.clone()));
    let client = PaClient::with_logger(
        PaClientConfig::new(&fixture.node, &fixture.script).env(
            "PHQ_FAKE_NODE_DIR",
            fixture.root().to_string_lossy().into_owned(),
        ),
        logger,
    );

    let _ = client.brief().await.expect_err("must fail");

    let lines = sink.lines().expect("lines");
    assert!(!lines.is_empty());
    assert!(lines
        .iter()
        .any(|line| line.contains("PA_RUNTIME_INCOMPATIBLE")));
    for line in &lines {
        // The record carries only static codes: no response payload, no
        // detected version, no filesystem path, and no program name.
        assert!(
            !line.contains("waitingFor"),
            "response payload leaked: {line}"
        );
        assert!(
            !line.contains("v22.20.0"),
            "detected version leaked: {line}"
        );
        assert!(
            !line.contains(&fixture.root().to_string_lossy().into_owned()),
            "fixture path leaked: {line}"
        );
        assert!(
            !line.contains("fake-node.cmd"),
            "program name leaked: {line}"
        );
    }
}

#[tokio::test]
async fn read_only_ops_are_the_only_requests_the_adapter_can_send() {
    let fixture = Fixture::new("v24.12.0");
    fixture.write("stdout.txt", &brief_document());

    fixture.client().brief().await.expect("brief");
    let brief_request = fixture.stdin_request().expect("stdin");
    assert!(brief_request.contains("\"op\":\"brief\""));

    let seen: Vec<&str> = [
        PaReadOnlyOp::Brief,
        PaReadOnlyOp::History { after: 5 },
        PaReadOnlyOp::Projects,
        PaReadOnlyOp::GoalWorkspace,
        PaReadOnlyOp::GoalDraft,
        PaReadOnlyOp::GoalProposalPreview,
        PaReadOnlyOp::OperatingView,
        PaReadOnlyOp::AdjustmentExecution,
        PaReadOnlyOp::DeliveryAcceptance,
        PaReadOnlyOp::OutcomeProgress,
        PaReadOnlyOp::AcceptanceRework,
        PaReadOnlyOp::DecisionInbox,
        PaReadOnlyOp::ChangeBriefing,
    ]
    .iter()
    .map(PaReadOnlyOp::as_str)
    .collect();
    assert_eq!(seen, PA_READ_ONLY_OPS.to_vec());
    for op in PA_READ_ONLY_OPS {
        assert!(matches!(
            op,
            "brief"
                | "history"
                | "projects"
                | "goalWorkspace"
                | "goalDraft"
                | "goalProposalPreview"
                | "operatingView"
                | "adjustmentExecution"
                | "deliveryAcceptance"
                | "outcomeProgress"
                | "acceptanceRework"
                | "decisionInbox"
                | "changeBriefing"
        ));
    }
    assert_eq!(
        PA_GOAL_WRITE_OPS,
        ["goalReviseConfirm", "goalProposalConfirm"]
    );
    for write_op in PA_GOAL_WRITE_OPS {
        assert!(!PA_READ_ONLY_OPS.contains(&write_op));
    }
}

#[test]
fn parsers_reject_non_object_and_truncated_documents() {
    assert_eq!(
        parse_brief(&serde_json::json!("nope")),
        Err(PaError::OutputMalformed)
    );
    assert_eq!(
        parse_history(&serde_json::json!({"entries": "nope"})),
        Err(PaError::OutputMalformed)
    );
    assert_eq!(
        parse_projects(&serde_json::json!({})),
        Err(PaError::OutputMalformed)
    );
}
