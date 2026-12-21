//! M1-08 P1-1 contract tests for IPC DTO-boundary sanitization.
//!
//! Every outward-facing string field and string array of the PA read-only DTOs
//! is constructed directly with token, PEM, bearer, 48-hex, user-path and email
//! payloads. Serialization must redact every one of them regardless of which
//! upstream field they came from. `pa_client` key-format validation is a
//! separate defense layer; these cases exercise the DTO `From` boundary on its
//! own.

use personal_hq_desktop_lib::ad_probe::AdHubProbeSummary;
use personal_hq_desktop_lib::pa_client::{
    LeaseState, LeaseView, PaDecision, PaGoal, PaHistoryEntry, PaProject, PaTask,
};
use personal_hq_desktop_lib::sanitize::sanitize_text;
use personal_hq_desktop_lib::{
    AdHubSummaryDto, PaDecisionDto, PaGoalDto, PaHistoryEntryDto, PaProjectDto, PaTaskDto,
};
use serde_json::{json, Value};

fn attack_vectors() -> Vec<(&'static str, String)> {
    let windows_path = ["C:", "Users", "alice", "secret.txt"].join("\\");
    let macos_path = ["", "Users", "bob", "secret.txt"].join("/");
    let pem = [
        "-----",
        "BEGIN ",
        "OPENSSH ",
        "PRIVATE KEY-----",
        "\nsynthetic-key-material\n",
        "-----",
        "END ",
        "OPENSSH ",
        "PRIVATE KEY-----",
    ]
    .concat();
    vec![
        (
            "token-assignment",
            "token=synthetic-token-secret".to_owned(),
        ),
        ("pem-block", pem),
        ("bearer", "Bearer synthetic-bearer-secret".to_owned()),
        (
            "hex-48",
            "0123456789abcdef0123456789abcdef0123456789abcdef".to_owned(),
        ),
        ("windows-user-path", windows_path),
        ("macos-user-path", macos_path),
        ("email", "alice@example.org".to_owned()),
    ]
}

fn payload(vector: &str) -> String {
    format!("prefix {vector}")
}

#[test]
fn every_outward_string_field_and_array_is_sanitized_at_the_dto_boundary() {
    for (label, vector) in attack_vectors() {
        let raw = payload(&vector);
        let clean = sanitize_text(&raw);
        assert_ne!(
            clean, raw,
            "vector {label} must be redacted by sanitize_text"
        );
        assert!(
            !clean.contains(&vector),
            "vector {label} leaked through sanitize_text: {clean:?}"
        );

        let goal = serde_json::to_value(PaGoalDto::from(PaGoal {
            id: raw.clone(),
            title: raw.clone(),
            acceptance: raw.clone(),
            priority: 7,
            status: Some(raw.clone()),
        }))
        .expect("serialize goal");
        assert_eq!(
            goal,
            json!({
                "id": clean,
                "title": clean,
                "acceptance": clean,
                "priority": 7,
                "status": clean,
            }),
            "goal fields must be redacted for {label}"
        );

        let decision = serde_json::to_value(PaDecisionDto::from(PaDecision {
            id: raw.clone(),
            goal_id: raw.clone(),
            source_ref: raw.clone(),
            summary: raw.clone(),
        }))
        .expect("serialize decision");
        assert_eq!(
            decision,
            json!({
                "id": clean,
                "goalId": clean,
                "sourceRef": clean,
                "summary": clean,
            }),
            "decision fields must be redacted for {label}"
        );

        let task = serde_json::to_value(PaTaskDto::from(PaTask {
            id: raw.clone(),
            goal_id: Some(raw.clone()),
            title: raw.clone(),
            owner: raw.clone(),
            depends_on: vec![raw.clone(), "t0".to_owned()],
            version: 3,
            status: raw.clone(),
            delegation: Some(json!({"token": raw.clone(), "note": raw.clone()})),
            evidence: vec![json!({"note": raw.clone(), "token": raw.clone()})],
            exception: Some(raw.clone()),
            observed_at: Some(raw.clone()),
            waiting_for: vec![raw.clone(), "t1".to_owned()],
            lease: LeaseView {
                state: LeaseState::Known,
                epoch: Some(4),
                holder: Some(raw.clone()),
                expires_at: Some(1_767_225_600_000),
                truncated: false,
            },
        }))
        .expect("serialize task");
        assert_eq!(
            task,
            json!({
                "id": clean,
                "goalId": clean,
                "title": clean,
                "owner": clean,
                "dependsOn": [clean, "t0"],
                "version": 3,
                "status": clean,
                "delegation": {"token": "REDACTED", "note": clean},
                "evidence": [{"note": clean, "token": "REDACTED"}],
                "exception": clean,
                "observedAt": clean,
                "waitingFor": [clean, "t1"],
                "lease": {
                    "state": "known",
                    "epoch": 4,
                    "holder": clean,
                    "expiresAt": 1_767_225_600_000i64,
                    "truncated": false,
                },
            }),
            "task fields must be redacted for {label}"
        );

        let history = serde_json::to_value(PaHistoryEntryDto::from(PaHistoryEntry {
            seq: 9,
            kind: raw.clone(),
            id: raw.clone(),
            at: raw.clone(),
            action: raw.clone(),
            data: json!({"note": raw.clone(), "authorization": raw.clone()}),
        }))
        .expect("serialize history entry");
        assert_eq!(
            history,
            json!({
                "seq": 9,
                "kind": clean,
                "id": clean,
                "at": clean,
                "action": clean,
                "data": {"note": clean, "authorization": "REDACTED"},
            }),
            "history fields must be redacted for {label}"
        );

        let project = serde_json::to_value(PaProjectDto::from(PaProject {
            id: raw.clone(),
            factory_id: raw.clone(),
            risk_level: Some(raw.clone()),
            base_sha: Some(raw.clone()),
            checks: vec![raw.clone(), "lint".to_owned()],
        }))
        .expect("serialize project");
        assert_eq!(
            project,
            json!({
                "id": clean,
                "factoryId": clean,
                "riskLevel": clean,
                "baseSha": clean,
                "checks": [clean, "lint"],
            }),
            "project fields must be redacted for {label}"
        );
    }
}

#[test]
fn normal_business_identifiers_and_timestamps_are_preserved() {
    let goal = serde_json::to_value(PaGoalDto::from(PaGoal {
        id: "goal_main".to_owned(),
        title: "Ship M1-08".to_owned(),
        acceptance: "Checks pass".to_owned(),
        priority: 2,
        status: Some("open".to_owned()),
    }))
    .expect("serialize goal");
    assert_eq!(goal["id"], "goal_main");
    assert_eq!(goal["status"], "open");

    let decision = serde_json::to_value(PaDecisionDto::from(PaDecision {
        id: "decision_1".to_owned(),
        goal_id: "goal_main".to_owned(),
        source_ref: "ref:main".to_owned(),
        summary: "Accepted".to_owned(),
    }))
    .expect("serialize decision");
    assert_eq!(decision["sourceRef"], "ref:main");

    let task = serde_json::to_value(PaTaskDto::from(PaTask {
        id: "task_1".to_owned(),
        goal_id: Some("goal_main".to_owned()),
        title: "Task".to_owned(),
        owner: "hq".to_owned(),
        depends_on: vec!["task_0".to_owned()],
        version: 1,
        status: "ready".to_owned(),
        delegation: None,
        evidence: vec![],
        exception: None,
        observed_at: Some("2026-01-01T00:00:00Z".to_owned()),
        waiting_for: vec!["task_0".to_owned()],
        lease: LeaseView::unknown(false),
    }))
    .expect("serialize task");
    assert_eq!(task["observedAt"], "2026-01-01T00:00:00Z");
    assert_eq!(task["dependsOn"], json!(["task_0"]));
    assert_eq!(task["waitingFor"], json!(["task_0"]));

    let history = serde_json::to_value(PaHistoryEntryDto::from(PaHistoryEntry {
        seq: 1,
        kind: "task".to_owned(),
        id: "task_1".to_owned(),
        at: "2026-01-02T00:00:00Z".to_owned(),
        action: "transfer".to_owned(),
        data: json!({"id": "task_1"}),
    }))
    .expect("serialize history");
    assert_eq!(history["at"], "2026-01-02T00:00:00Z");
    assert_eq!(history["action"], "transfer");

    let project = serde_json::to_value(PaProjectDto::from(PaProject {
        id: "proj_1".to_owned(),
        factory_id: "factory_main".to_owned(),
        risk_level: Some("green".to_owned()),
        base_sha: Some("abc123".to_owned()),
        checks: vec!["lint".to_owned()],
    }))
    .expect("serialize project");
    assert_eq!(project["id"], "proj_1");
    assert_eq!(project["factoryId"], "factory_main");
    assert_eq!(project["riskLevel"], "green");
    assert_eq!(project["baseSha"], "abc123");
}

#[test]
fn ad_hub_summary_dto_sanitizes_its_string_fields() {
    let raw = payload("token=synthetic-hub-summary");
    let clean = sanitize_text(&raw);
    let summary = serde_json::to_value(AdHubSummaryDto::from(AdHubProbeSummary {
        base_url: raw.clone(),
        endpoint_id: raw.clone(),
        schema_version: 1,
        token_present: true,
    }))
    .expect("serialize ad hub summary");
    assert_eq!(
        summary,
        Value::Object(
            [
                ("baseUrl".to_owned(), Value::String(clean.clone())),
                ("endpointId".to_owned(), Value::String(clean)),
                ("schemaVersion".to_owned(), json!(1)),
                ("tokenPresent".to_owned(), json!(true)),
            ]
            .into_iter()
            .collect()
        )
    );
}
