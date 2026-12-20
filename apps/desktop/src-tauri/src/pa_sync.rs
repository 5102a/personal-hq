//! M2-04 read-only PA sync / reconciliation projection.
//!
//! The PA read-only CLI surface exposes exactly three ops (`brief`, `history`,
//! `projects`). There is no daemon health endpoint and this module never adds a
//! write op or starts a daemon. Instead it composes one `brief` read with one
//! bounded `history` read (the newest `PA_HISTORY_PAGE_LIMIT` entries, derived
//! from `brief.sequence`) and derives a fail-closed reconciliation snapshot:
//!
//! - every task is classified as `reconciled`, `pending`, `unknown` or
//!   `failed` from the fields PA actually reported;
//! - lease evidence is `known` only when a non-truncated `transfer` entry for
//!   the task was observed in the newest history tail; anything else is
//!   `unknown` and is never defaulted;
//! - a malformed delegation, an unrecognized status, or a completed task with
//!   no evidence is reported as `unknown` rather than guessed;
//! - every outward-facing string field passes through
//!   [`sanitize_text`] again at the DTO boundary.
//!
//! Host-side errors reuse the existing `PA_*` codes from [`PaError`]; this
//! module introduces no new error code and no new mutation command.

use crate::pa_client::{PaBrief, PaClient, PaError, PaHistoryPage, PaTask, PA_HISTORY_PAGE_LIMIT};
use crate::sanitize::sanitize_text;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

/// Maximum number of recent reconciliation-related history entries exposed.
pub const RECONCILIATION_RECORD_LIMIT: usize = 20;

/// Known PA delegation systems. Any other value is rejected as `unknown`.
pub const DELEGATION_SYSTEMS: [&str; 4] = ["sf", "ad", "acp", "aap"];

/// Non-terminal PA task statuses that are recognized as in-flight/pending.
pub const ACTIVE_TASK_STATUSES: [&str; 12] = [
    "ready",
    "sending",
    "accepted",
    "running",
    "observing",
    "paused",
    "cancel_requested",
    "submitted",
    "waiting",
    "blocked",
    "queued",
    "in_progress",
];

/// History actions that describe delegation/reconciliation activity.
pub const RECONCILIATION_ACTIONS: [&str; 9] = [
    "reserve",
    "transfer",
    "sync",
    "observeAd",
    "trackAd",
    "request_cancel",
    "result",
    "submit",
    "cancel",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaSyncTaskDto {
    pub task_id: String,
    pub goal_id: Option<String>,
    pub title: String,
    pub owner: String,
    pub status: String,
    pub version: u64,
    /// One of `DELEGATION_SYSTEMS`, or `null` when absent/unrecognized.
    pub delegation_system: Option<&'static str>,
    /// SF scope project identifiers when present and syntactically safe.
    pub delegation_factory_id: Option<String>,
    pub delegation_project_id: Option<String>,
    pub exception: Option<String>,
    pub observed_at: Option<String>,
    pub waiting_for: Vec<String>,
    pub lease_state: &'static str,
    pub lease_epoch: Option<u64>,
    pub lease_holder: Option<String>,
    pub lease_expires_at: Option<i64>,
    pub lease_truncated: bool,
    /// `reconciled` | `pending` | `unknown` | `failed`.
    pub reconciliation: &'static str,
    /// Static reason code derived from the classification rules.
    pub reconciliation_reason: &'static str,
    pub latest_history_seq: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaReconciliationRecordDto {
    pub seq: u64,
    pub kind: String,
    pub task_id: String,
    pub at: String,
    pub action: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaSyncCountsDto {
    pub reconciled: usize,
    pub pending: usize,
    pub unknown: usize,
    pub failed: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaSyncStatusDto {
    /// `brief.sequence` observed at the start of the read.
    pub sequence: u64,
    /// The `after` cursor sent to the `history` read (entries are `seq > after`).
    pub history_after_seq: u64,
    /// True only when the whole history was observed (`after == 0` and the tail
    /// ends exactly at `brief.sequence`).
    pub history_window_complete: bool,
    pub history_entry_count: usize,
    /// True when a history entry has `seq > brief.sequence`.
    pub brief_stale: bool,
    /// Static completeness gap codes, never free text.
    pub gaps: Vec<&'static str>,
    pub tasks: Vec<PaSyncTaskDto>,
    pub reconciliation_records: Vec<PaReconciliationRecordDto>,
    pub counts: PaSyncCountsDto,
}

#[derive(Debug, Clone)]
struct LeaseEvidence {
    epoch: u64,
    holder: Option<String>,
    expires_at: Option<i64>,
}

enum DelegationInfo {
    None,
    Known {
        system: &'static str,
        factory_id: Option<String>,
        project_id: Option<String>,
    },
    Malformed(&'static str),
}

fn safe_scope_id(raw: &str) -> Option<String> {
    let valid = {
        let mut bytes = raw.bytes();
        match bytes.next() {
            Some(first) if first.is_ascii_alphanumeric() => {}
            _ => return None,
        }
        raw.len() >= 1
            && raw.len() <= 128
            && bytes.all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-')
            })
    };
    if !valid {
        return None;
    }
    Some(sanitize_text(raw))
}

fn interpret_delegation(value: Option<&Value>) -> DelegationInfo {
    let Some(value) = value else {
        return DelegationInfo::None;
    };
    let Some(map) = value.as_object() else {
        return DelegationInfo::Malformed("delegation_malformed");
    };
    let Some(system_value) = map.get("system") else {
        return DelegationInfo::Malformed("delegation_system_missing");
    };
    let Some(raw_system) = system_value.as_str() else {
        return DelegationInfo::Malformed("delegation_malformed");
    };
    let clean_system = sanitize_text(raw_system);
    let Some(known) = DELEGATION_SYSTEMS
        .iter()
        .find(|candidate| **candidate == clean_system)
    else {
        return DelegationInfo::Malformed("delegation_system_unknown");
    };
    if *known != "sf" {
        return DelegationInfo::Known {
            system: known,
            factory_id: None,
            project_id: None,
        };
    }
    let scope = map.get("scope").and_then(Value::as_object);
    let factory_id = scope
        .and_then(|scope| scope.get("factoryId"))
        .and_then(Value::as_str)
        .and_then(safe_scope_id);
    let project_id = scope
        .and_then(|scope| scope.get("projectId"))
        .and_then(Value::as_str)
        .and_then(safe_scope_id);
    DelegationInfo::Known {
        system: known,
        factory_id,
        project_id,
    }
}

fn exception_reason(exception: &str) -> &'static str {
    match exception {
        "needs_reconciliation" => "needs_reconciliation",
        "connection_unavailable" => "connection_unavailable",
        "plan_mismatch" => "plan_mismatch",
        _ => "exception_pending",
    }
}

fn classify_task(
    status: &str,
    exception: Option<&str>,
    evidence_empty: bool,
    waiting_for_nonempty: bool,
    delegation: &DelegationInfo,
) -> (&'static str, &'static str) {
    if let DelegationInfo::Malformed(reason) = delegation {
        return ("unknown", reason);
    }
    if status == "completed" {
        if let Some(exception) = exception {
            return ("pending", exception_reason(exception));
        }
        if evidence_empty {
            return ("unknown", "completed_without_evidence");
        }
        return ("reconciled", "completed_with_evidence");
    }
    if matches!(status, "failed" | "cancelled") {
        return ("failed", "terminal_failure");
    }
    if ACTIVE_TASK_STATUSES.contains(&status) {
        if let Some(exception) = exception {
            return ("pending", exception_reason(exception));
        }
        if waiting_for_nonempty {
            return ("pending", "dependency_pending");
        }
        return ("pending", "task_in_progress");
    }
    ("unknown", "status_unknown")
}

/// Pure derivation from the two read-only PA snapshots.
pub fn derive_snapshot(brief: &PaBrief, page: &PaHistoryPage, after: u64) -> PaSyncStatusDto {
    let entries = &page.entries;
    let last_seq = entries.last().map(|entry| entry.seq);
    let brief_stale = entries.iter().any(|entry| entry.seq > brief.sequence);
    let tail_consistent = if brief.sequence == 0 {
        entries.is_empty()
    } else {
        !brief_stale && last_seq == Some(brief.sequence)
    };
    let window_complete = after == 0 && tail_consistent && !brief_stale;

    let mut gaps: Vec<&'static str> = Vec::new();
    if brief_stale {
        gaps.push("brief_history_diverged");
    } else if !tail_consistent {
        gaps.push("history_tail_incomplete");
    }
    if after > 0 {
        gaps.push("history_window_truncated");
    }

    let leases_trusted = tail_consistent && !brief_stale;
    let mut transfers: BTreeMap<String, LeaseEvidence> = BTreeMap::new();
    if leases_trusted {
        for entry in entries {
            if entry.action != "transfer" {
                continue;
            }
            let Some(lease) = entry.data.get("lease").and_then(Value::as_object) else {
                continue;
            };
            let Some(epoch) = lease.get("epoch").and_then(Value::as_u64) else {
                continue;
            };
            transfers.insert(
                entry.id.clone(),
                LeaseEvidence {
                    epoch,
                    holder: lease
                        .get("holder")
                        .and_then(Value::as_str)
                        .map(sanitize_text),
                    expires_at: lease.get("expiresAt").and_then(Value::as_i64),
                },
            );
        }
    }

    let mut counts = PaSyncCountsDto::default();
    let mut tasks: Vec<PaSyncTaskDto> = Vec::with_capacity(brief.tasks.len());
    for task in &brief.tasks {
        let dto = derive_task(task, entries, &transfers, leases_trusted, window_complete);
        match dto.reconciliation {
            "reconciled" => counts.reconciled += 1,
            "pending" => counts.pending += 1,
            "failed" => counts.failed += 1,
            _ => counts.unknown += 1,
        }
        tasks.push(dto);
    }

    let reconciliation_records = entries
        .iter()
        .rev()
        .filter(|entry| RECONCILIATION_ACTIONS.contains(&entry.action.as_str()))
        .take(RECONCILIATION_RECORD_LIMIT)
        .map(|entry| PaReconciliationRecordDto {
            seq: entry.seq,
            kind: sanitize_text(&entry.kind),
            task_id: sanitize_text(&entry.id),
            at: sanitize_text(&entry.at),
            action: sanitize_text(&entry.action),
        })
        .collect();

    PaSyncStatusDto {
        sequence: brief.sequence,
        history_after_seq: after,
        history_window_complete: window_complete,
        history_entry_count: entries.len(),
        brief_stale,
        gaps,
        tasks,
        reconciliation_records,
        counts,
    }
}

fn derive_task(
    task: &PaTask,
    entries: &[crate::pa_client::PaHistoryEntry],
    transfers: &BTreeMap<String, LeaseEvidence>,
    leases_trusted: bool,
    window_complete: bool,
) -> PaSyncTaskDto {
    let status = sanitize_text(&task.status);
    let exception = task.exception.as_deref().map(sanitize_text);
    let delegation = interpret_delegation(task.delegation.as_ref());
    let (delegation_system, delegation_factory_id, delegation_project_id) = match &delegation {
        DelegationInfo::Known {
            system,
            factory_id,
            project_id,
        } => (Some(*system), factory_id.clone(), project_id.clone()),
        _ => (None, None, None),
    };
    let (reconciliation, reconciliation_reason) = classify_task(
        &status,
        exception.as_deref(),
        task.evidence.is_empty(),
        !task.waiting_for.is_empty(),
        &delegation,
    );
    let latest_history_seq = entries
        .iter()
        .filter(|entry| entry.id == task.id)
        .map(|entry| entry.seq)
        .max();

    let (lease_state, lease_epoch, lease_holder, lease_expires_at, lease_truncated) =
        if leases_trusted {
            match transfers.get(&task.id) {
                Some(evidence) => (
                    "known",
                    Some(evidence.epoch),
                    evidence.holder.clone(),
                    evidence.expires_at,
                    false,
                ),
                None => ("unknown", None, None, None, !window_complete),
            }
        } else {
            ("unknown", None, None, None, true)
        };

    PaSyncTaskDto {
        task_id: sanitize_text(&task.id),
        goal_id: task.goal_id.as_deref().map(sanitize_text),
        title: sanitize_text(&task.title),
        owner: sanitize_text(&task.owner),
        status,
        version: task.version,
        delegation_system,
        delegation_factory_id,
        delegation_project_id,
        exception,
        observed_at: task.observed_at.as_deref().map(sanitize_text),
        waiting_for: task
            .waiting_for
            .iter()
            .map(|value| sanitize_text(value))
            .collect(),
        lease_state,
        lease_epoch,
        lease_holder,
        lease_expires_at,
        lease_truncated,
        reconciliation,
        reconciliation_reason,
        latest_history_seq,
    }
}

/// Performs the two read-only PA CLI calls and returns the derived snapshot.
///
/// The history cursor starts at `brief.sequence - 100`, so one bounded page
/// covers the newest history tail instead of the oldest 100 entries.
pub async fn sync_status(client: &PaClient) -> Result<PaSyncStatusDto, PaError> {
    let brief = client.brief().await?;
    let after = brief.sequence.saturating_sub(PA_HISTORY_PAGE_LIMIT as u64);
    let page = client.history(after).await?;
    Ok(derive_snapshot(&brief, &page, after))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pa_client::{LeaseView, PaGoal, PaHistoryEntry, PaTask};
    use serde_json::json;

    fn task(id: &str, status: &str, evidence: Vec<Value>) -> PaTask {
        PaTask {
            id: id.to_owned(),
            goal_id: Some("g1".to_owned()),
            title: format!("title {id}"),
            owner: "codex".to_owned(),
            depends_on: Vec::new(),
            version: 1,
            status: status.to_owned(),
            delegation: None,
            evidence,
            exception: None,
            observed_at: None,
            waiting_for: Vec::new(),
            lease: LeaseView::unknown(false),
        }
    }

    fn entry(seq: u64, id: &str, action: &str, data: Value) -> PaHistoryEntry {
        PaHistoryEntry {
            seq,
            kind: "task".to_owned(),
            id: id.to_owned(),
            at: "2026-01-01T00:00:00Z".to_owned(),
            action: action.to_owned(),
            data,
        }
    }

    fn brief_with(sequence: u64, tasks: Vec<PaTask>) -> PaBrief {
        PaBrief {
            sequence,
            goals: vec![PaGoal {
                id: "g1".to_owned(),
                title: "goal".to_owned(),
                acceptance: "acceptance".to_owned(),
                priority: 1,
                status: None,
            }],
            decisions: Vec::new(),
            tasks,
        }
    }

    fn page_with(entries: Vec<PaHistoryEntry>) -> PaHistoryPage {
        PaHistoryPage {
            page_limit_reached: entries.len() >= PA_HISTORY_PAGE_LIMIT,
            next_after: None,
            entries,
        }
    }

    #[test]
    fn classifies_completed_pending_unknown_and_failed_fail_closed() {
        let mut reconciled = task("t-done", "completed", vec![json!({"ok": true})]);
        reconciled.delegation = Some(json!({
            "system": "sf",
            "scope": {"factoryId": "factory-a", "projectId": "proj-a"}
        }));
        let pending = task("t-pending", "paused", vec![]);
        let mut needs = task("t-needs", "paused", vec![]);
        needs.exception = Some("needs_reconciliation".to_owned());
        let mut connection = task("t-conn", "paused", vec![]);
        connection.exception = Some("connection_unavailable".to_owned());
        let no_evidence = task("t-no-evidence", "completed", vec![]);
        let unknown_status = task("t-weird", "mystery-status", vec![]);
        let failed = task("t-failed", "failed", vec![]);
        let cancelled = task("t-cancelled", "cancelled", vec![]);
        let mut bad_delegation = task("t-bad-del", "ready", vec![]);
        bad_delegation.delegation = Some(json!("not-an-object"));
        let mut unknown_system = task("t-unknown-sys", "running", vec![]);
        unknown_system.delegation = Some(json!({"system": "future-system"}));
        let mut waiting = task("t-waiting", "ready", vec![]);
        waiting.waiting_for = vec!["t-pending".to_owned()];

        let brief = brief_with(
            2,
            vec![
                reconciled,
                pending,
                needs,
                connection,
                no_evidence,
                unknown_status,
                failed,
                cancelled,
                bad_delegation,
                unknown_system,
                waiting,
            ],
        );
        let page = page_with(vec![
            entry(
                1,
                "t-done",
                "transfer",
                json!({"lease": {"epoch": 4, "holder": "hq", "expiresAt": 1767225600000i64}}),
            ),
            entry(2, "t-done", "created", json!({})),
        ]);

        let snapshot = derive_snapshot(&brief, &page, 0);

        assert!(snapshot.history_window_complete);
        assert!(!snapshot.brief_stale);
        assert!(snapshot.gaps.is_empty());
        assert_eq!(snapshot.history_entry_count, 2);

        let by_id = |id: &str| {
            snapshot
                .tasks
                .iter()
                .find(|item| item.task_id == id)
                .expect("task present")
        };
        let done = by_id("t-done");
        assert_eq!(done.reconciliation, "reconciled");
        assert_eq!(done.reconciliation_reason, "completed_with_evidence");
        assert_eq!(done.delegation_system, Some("sf"));
        assert_eq!(done.delegation_factory_id.as_deref(), Some("factory-a"));
        assert_eq!(done.delegation_project_id.as_deref(), Some("proj-a"));
        assert_eq!(done.lease_state, "known");
        assert_eq!(done.lease_epoch, Some(4));
        assert_eq!(done.lease_holder.as_deref(), Some("hq"));
        assert_eq!(done.lease_expires_at, Some(1767225600000));
        assert!(!done.lease_truncated);

        assert_eq!(by_id("t-pending").reconciliation, "pending");
        assert_eq!(by_id("t-pending").reconciliation_reason, "task_in_progress");
        assert_eq!(by_id("t-pending").lease_state, "unknown");
        assert!(!by_id("t-pending").lease_truncated);

        assert_eq!(by_id("t-needs").reconciliation, "pending");
        assert_eq!(
            by_id("t-needs").reconciliation_reason,
            "needs_reconciliation"
        );
        assert_eq!(by_id("t-conn").reconciliation, "pending");
        assert_eq!(
            by_id("t-conn").reconciliation_reason,
            "connection_unavailable"
        );

        assert_eq!(by_id("t-no-evidence").reconciliation, "unknown");
        assert_eq!(
            by_id("t-no-evidence").reconciliation_reason,
            "completed_without_evidence"
        );
        assert_eq!(by_id("t-weird").reconciliation, "unknown");
        assert_eq!(by_id("t-weird").reconciliation_reason, "status_unknown");
        assert_eq!(by_id("t-failed").reconciliation, "failed");
        assert_eq!(by_id("t-cancelled").reconciliation, "failed");
        assert_eq!(by_id("t-bad-del").reconciliation, "unknown");
        assert_eq!(
            by_id("t-bad-del").reconciliation_reason,
            "delegation_malformed"
        );
        assert_eq!(by_id("t-unknown-sys").delegation_system, None);
        assert_eq!(by_id("t-unknown-sys").reconciliation, "unknown");
        assert_eq!(
            by_id("t-unknown-sys").reconciliation_reason,
            "delegation_system_unknown"
        );
        assert_eq!(
            by_id("t-waiting").reconciliation_reason,
            "dependency_pending"
        );

        assert_eq!(
            snapshot.counts,
            PaSyncCountsDto {
                reconciled: 1,
                pending: 4,
                unknown: 4,
                failed: 2,
            }
        );
        assert_eq!(snapshot.reconciliation_records.len(), 1);
        assert_eq!(snapshot.reconciliation_records[0].seq, 1);
        assert_eq!(snapshot.reconciliation_records[0].action, "transfer");
    }

    #[test]
    fn exposed_records_are_newest_first_and_bounded() {
        let brief = brief_with(60, Vec::new());
        let mut entries = Vec::new();
        for seq in 1..=60u64 {
            entries.push(entry(
                seq,
                &format!("t{seq}"),
                if seq % 2 == 0 { "sync" } else { "created" },
                json!({}),
            ));
        }
        let snapshot = derive_snapshot(&brief, &page_with(entries), 0);
        assert!(snapshot.history_window_complete);
        assert_eq!(
            snapshot.reconciliation_records.len(),
            RECONCILIATION_RECORD_LIMIT
        );
        assert_eq!(snapshot.reconciliation_records[0].seq, 60);
        assert_eq!(snapshot.reconciliation_records[0].action, "sync");
        assert_eq!(
            snapshot
                .reconciliation_records
                .last()
                .map(|record| record.seq),
            Some(22)
        );
    }

    #[test]
    fn truncated_window_keeps_known_tail_lease_and_marks_absent_leases_unknown() {
        let mut leased = task("t-leased", "running", vec![]);
        leased.delegation = Some(json!({"system": "ad"}));
        let plain = task("t-plain", "ready", vec![]);
        let brief = brief_with(150, vec![leased, plain]);
        let mut entries = vec![entry(
            51,
            "t-leased",
            "transfer",
            json!({"lease": {"epoch": 9, "holder": "agent", "expiresAt": 10}}),
        )];
        for seq in 52..=150u64 {
            entries.push(entry(seq, "t-filler", "created", json!({})));
        }
        assert_eq!(entries.len(), 100);

        let snapshot = derive_snapshot(&brief, &page_with(entries), 50);
        assert_eq!(snapshot.history_after_seq, 50);
        assert!(!snapshot.history_window_complete);
        assert_eq!(snapshot.gaps, vec!["history_window_truncated"]);
        let leased = snapshot
            .tasks
            .iter()
            .find(|item| item.task_id == "t-leased")
            .expect("leased task");
        assert_eq!(leased.lease_state, "known");
        assert_eq!(leased.lease_epoch, Some(9));
        assert!(!leased.lease_truncated);
        let plain = snapshot
            .tasks
            .iter()
            .find(|item| item.task_id == "t-plain")
            .expect("plain task");
        assert_eq!(plain.lease_state, "unknown");
        assert_eq!(plain.lease_epoch, None);
        assert!(plain.lease_truncated);
    }

    #[test]
    fn stale_or_short_history_never_produces_a_known_lease() {
        let mut task = task("t1", "running", vec![]);
        task.delegation = Some(json!({"system": "sf"}));
        let brief = brief_with(5, vec![task]);
        let transfer = entry(
            6,
            "t1",
            "transfer",
            json!({"lease": {"epoch": 2, "holder": "hq", "expiresAt": 1}}),
        );
        let stale = derive_snapshot(&brief, &page_with(vec![transfer]), 0);
        assert!(stale.brief_stale);
        assert_eq!(stale.tasks[0].lease_state, "unknown");
        assert_eq!(stale.tasks[0].lease_epoch, None);
        assert!(stale.tasks[0].lease_truncated);
        assert!(stale.gaps.contains(&"brief_history_diverged"));

        let brief = brief_with(5, vec![task_with_transfer_target()]);
        let short_page = page_with(vec![entry(
            2,
            "t1",
            "transfer",
            json!({"lease": {"epoch": 2, "holder": "hq", "expiresAt": 1}}),
        )]);
        let short = derive_snapshot(&brief, &short_page, 0);
        assert!(!short.brief_stale);
        assert!(short.gaps.contains(&"history_tail_incomplete"));
        assert_eq!(short.tasks[0].lease_state, "unknown");
        assert_eq!(short.tasks[0].lease_epoch, None);
        assert!(short.tasks[0].lease_truncated);
    }

    fn task_with_transfer_target() -> PaTask {
        let mut task = task("t1", "running", vec![]);
        task.delegation = Some(json!({"system": "sf"}));
        task
    }

    #[test]
    fn empty_brief_and_empty_history_are_complete_and_not_unknown() {
        let brief = brief_with(0, Vec::new());
        let snapshot = derive_snapshot(&brief, &page_with(Vec::new()), 0);
        assert!(snapshot.history_window_complete);
        assert!(!snapshot.brief_stale);
        assert!(snapshot.gaps.is_empty());
        assert_eq!(snapshot.history_entry_count, 0);
        assert_eq!(
            snapshot.counts,
            PaSyncCountsDto {
                reconciled: 0,
                pending: 0,
                unknown: 0,
                failed: 0,
            }
        );
    }

    #[test]
    fn every_outward_string_is_sanitized_and_scope_ids_are_validated() {
        let secret_path = ["C:", "Users", "alice", "secret.txt"].join("\\");
        let secret_email = "alice@example.org";
        let secret_token = "token=synthetic-sync-secret";
        let mut malicious = task("t1", "paused", vec![]);
        malicious.title = format!("title {secret_token} {secret_path}");
        malicious.owner = secret_email.to_owned();
        malicious.exception = Some(format!("Bearer synthetic-exception {secret_token}"));
        malicious.observed_at = Some(secret_email.to_owned());
        malicious.waiting_for = vec![secret_path.clone()];
        malicious.delegation = Some(json!({
            "system": "sf",
            "scope": {
                "factoryId": format!("factory {secret_token}"),
                "projectId": "proj-a"
            }
        }));
        let brief = brief_with(1, vec![malicious]);
        let page = page_with(vec![PaHistoryEntry {
            seq: 1,
            kind: secret_path.clone(),
            id: "t1".to_owned(),
            at: secret_email.to_owned(),
            action: "sync".to_owned(),
            data: json!({"lease": {"epoch": 1, "holder": secret_email, "expiresAt": 1}}),
        }]);
        let snapshot = derive_snapshot(&brief, &page, 0);
        let rendered = serde_json::to_string(&snapshot).expect("serialize");
        for secret in [
            "alice",
            "synthetic-sync-secret",
            "synthetic-exception",
            "alice@example.org",
        ] {
            assert!(
                !rendered.contains(secret),
                "leaked {secret:?} in {rendered}"
            );
        }
        assert_eq!(snapshot.tasks[0].delegation_factory_id, None);
        assert_eq!(
            snapshot.tasks[0].delegation_project_id.as_deref(),
            Some("proj-a")
        );
        assert_eq!(snapshot.tasks[0].lease_state, "unknown");
        assert_eq!(snapshot.tasks[0].status, "paused");
        assert_eq!(snapshot.tasks[0].reconciliation, "pending");
    }

    #[test]
    fn completed_with_exception_is_pending_not_reconciled() {
        let mut task = task("t1", "completed", vec![json!({"ok": true})]);
        task.exception = Some("needs_reconciliation".to_owned());
        let snapshot = derive_snapshot(&brief_with(0, vec![task]), &page_with(vec![]), 0);
        assert_eq!(snapshot.tasks[0].reconciliation, "pending");
        assert_eq!(
            snapshot.tasks[0].reconciliation_reason,
            "needs_reconciliation"
        );
    }

    #[test]
    fn contract_fixture_matches_wire_shape() {
        let mut reconciled = task("task-reconciled", "completed", vec![json!({"ok": true})]);
        reconciled.delegation = Some(json!({
            "system": "sf",
            "scope": {"factoryId": "factory-a", "projectId": "proj-a"}
        }));
        reconciled.observed_at = Some("2026-01-02T00:00:00Z".to_owned());
        let mut pending = task("task-pending", "paused", vec![]);
        pending.delegation = Some(json!({"system": "ad"}));
        pending.exception = Some("needs_reconciliation".to_owned());
        let mut unknown = task("task-unknown", "ready", vec![]);
        unknown.delegation = Some(json!({"system": 7}));
        let failed = task("task-failed", "failed", vec![]);
        let brief = brief_with(42, vec![reconciled, pending, unknown, failed]);
        let page = page_with(vec![
            entry(
                40,
                "task-reconciled",
                "transfer",
                json!({"lease": {"epoch": 4, "holder": "hq", "expiresAt": 1767225600000i64}}),
            ),
            entry(41, "task-pending", "sync", json!({"note": "synthetic"})),
            entry(42, "task-failed", "observeAd", json!({})),
        ]);

        let snapshot = derive_snapshot(&brief, &page, 0);
        let actual = serde_json::to_value(&snapshot).expect("serialize snapshot");
        let expected: Value =
            serde_json::from_str(include_str!("../../src/ipc/paSyncContract.json"))
                .expect("parse contract fixture");
        assert_eq!(actual, expected);
    }
}
