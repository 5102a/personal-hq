//! M2-04 contract tests for the read-only PA sync/reconciliation projection.
//!
//! Every case runs against a synthetic fixture in a temporary directory: a
//! fake `node` batch program plus per-op output files. No real PA installation,
//! daemon, database or network is touched.

use personal_hq_desktop_lib::pa_client::{PaClient, PaClientConfig};
use personal_hq_desktop_lib::pa_sync::sync_status;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tempfile::TempDir;

const FAKE_NODE_SCRIPT: &str = "@echo off\r\n\
setlocal enabledelayedexpansion\r\n\
if \"%~1\"==\"--version\" (\r\n\
  type \"%PHQ_FAKE_NODE_DIR%\\version.txt\"\r\n\
  exit /b 0\r\n\
)\r\n\
more > \"%PHQ_FAKE_NODE_DIR%\\stdin.txt\"\r\n\
if exist \"%PHQ_FAKE_NODE_DIR%\\history.txt\" (\r\n\
  findstr /c:\"history\" \"%PHQ_FAKE_NODE_DIR%\\stdin.txt\" >nul\r\n\
  if not errorlevel 1 (\r\n\
    type \"%PHQ_FAKE_NODE_DIR%\\history.txt\"\r\n\
    exit /b 0\r\n\
  )\r\n\
)\r\n\
if exist \"%PHQ_FAKE_NODE_DIR%\\brief.txt\" type \"%PHQ_FAKE_NODE_DIR%\\brief.txt\"\r\n\
exit /b 0\r\n";

struct Fixture {
    directory: TempDir,
    node: PathBuf,
    script: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().expect("tempdir");
        let root = directory.path();
        let node = root.join("fake-node.cmd");
        fs::write(&node, FAKE_NODE_SCRIPT).expect("write fake node");
        fs::write(root.join("version.txt"), "v24.12.0\r\n").expect("write version");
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

    fn stdin_request(&self) -> String {
        fs::read_to_string(self.root().join("stdin.txt"))
            .expect("stdin captured")
            .trim()
            .to_owned()
    }
}

#[tokio::test]
async fn sync_status_requests_the_newest_history_window_and_joins_leases() {
    let fixture = Fixture::new();
    fixture.write(
        "brief.txt",
        r#"{
          "sequence": 150,
          "goals": [],
          "decisions": [],
          "tasks": [{
            "id": "t-lease",
            "goalId": "g1",
            "title": "leased task",
            "owner": "hq",
            "dependsOn": [],
            "version": 2,
            "status": "completed",
            "delegation": {"system": "sf", "scope": {"factoryId": "f1", "projectId": "p1"}},
            "evidence": [{"ok": true}],
            "observedAt": "2026-01-02T00:00:00Z",
            "waitingFor": []
          }, {
            "id": "t-pending",
            "goalId": "g1",
            "title": "pending task",
            "owner": "hq",
            "dependsOn": [],
            "version": 1,
            "status": "paused",
            "delegation": {"system": "ad"},
            "evidence": [],
            "exception": "needs_reconciliation",
            "waitingFor": []
          }]
        }"#,
    );
    let mut entries = vec![
        r#"{"seq":51,"kind":"task","id":"t-lease","at":"2026-01-01T00:00:00Z","action":"transfer","data":{"lease":{"epoch":7,"holder":"hq","expiresAt":1767225600000}}}"#.to_owned(),
    ];
    for seq in 52..=150u64 {
        if seq == 149 {
            entries.push(r#"{"seq":149,"kind":"task","id":"t-pending","at":"2026-01-01T00:00:00Z","action":"sync","data":{"token":"synthetic-secret-token"}}"#.to_owned());
        } else {
            entries.push(format!(
                r#"{{"seq":{seq},"kind":"task","id":"t-filler","at":"2026-01-01T00:00:00Z","action":"created","data":{{}}}}"#
            ));
        }
    }
    fixture.write(
        "history.txt",
        &format!("{{\"entries\":[{}]}}", entries.join(",")),
    );

    let snapshot = sync_status(&fixture.client()).await.expect("sync status");

    // The cursor must cover the newest 100 entries (151..=250 would be wrong)
    // and the last history call sent that cursor to the CLI.
    assert_eq!(snapshot.sequence, 150);
    assert_eq!(snapshot.history_after_seq, 50);
    assert_eq!(snapshot.history_entry_count, 100);
    assert!(!snapshot.history_window_complete);
    assert_eq!(snapshot.gaps, vec!["history_window_truncated"]);
    assert_eq!(snapshot.counts.reconciled, 1);
    assert_eq!(snapshot.counts.pending, 1);

    let lease = snapshot
        .tasks
        .iter()
        .find(|task| task.task_id == "t-lease")
        .expect("leased task");
    assert_eq!(lease.lease_state, "known");
    assert_eq!(lease.lease_epoch, Some(7));
    assert_eq!(lease.reconciliation, "reconciled");
    assert_eq!(lease.delegation_factory_id.as_deref(), Some("f1"));
    assert_eq!(lease.delegation_project_id.as_deref(), Some("p1"));

    let pending = snapshot
        .tasks
        .iter()
        .find(|task| task.task_id == "t-pending")
        .expect("pending task");
    assert_eq!(pending.lease_state, "unknown");
    assert!(pending.lease_truncated);

    let rendered = serde_json::to_string(&snapshot).expect("serialize");
    assert!(!rendered.contains("synthetic-secret-token"));
    assert!(!rendered.contains("\"token\""));
    assert_eq!(snapshot.reconciliation_records[0].action, "sync");

    let request = fixture.stdin_request();
    assert_eq!(
        request,
        personal_hq_desktop_lib::pa_client::PaReadOnlyOp::History { after: 50 }.to_request_json()
    );
}

#[tokio::test]
async fn sync_status_propagates_pa_cli_failures_without_inventing_success() {
    let fixture = Fixture::new();
    // No brief.txt: fake node returns empty stdout, which must fail closed as
    // PA_OUTPUT_EMPTY instead of yielding an empty "all fine" snapshot.
    let error = sync_status(&fixture.client())
        .await
        .expect_err("empty PA output must fail closed");
    assert_eq!(error.code(), "PA_OUTPUT_EMPTY");
}
