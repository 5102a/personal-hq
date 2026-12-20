//! M2-01 controlled desktop write operations for Software Factory sessions.
//!
//! Every write is a two-step flow:
//! 1. `preflight` reads `GET /api/v1/sessions/{sessionId}` through the loopback
//!    `SfClient`, builds a sanitized snapshot and returns the canonical
//!    `confirmDigest` plus `expectedRevision` the renderer must echo. For
//!    `reconcile` it also performs the SF dry-run (`dryRun: true`) and returns
//!    the SF `snapshotDigest` as `expectedSnapshot`.
//! 2. `confirm` re-reads the same snapshot, fails closed when the digest or
//!    revision drifted (without sending any write POST), enforces local guards
//!    (approval basis, strict `grantRef`, needs_reconciliation, actionable
//!    state) and then sends exactly one write POST. Write requests are never
//!    replayed, including after a 401 or a 5xx response.

use crate::sanitize::sanitize_text;
use crate::sf_client::{AuthMode, SfClient, SfError, SfErrorCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::fmt::Write as _;

/// Maximum approval basis length accepted from the renderer.
pub const MAX_BASIS_CHARS: usize = 4000;
const DIGEST_LEN: usize = 64;
const MAX_IDENTIFIER_LEN: usize = 128;

/// Action accepted by the controlled write surface.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteAction {
    Approve,
    Reject,
    Resume,
    Cancel,
    Reconcile,
}

impl WriteAction {
    pub fn parse(raw: &str) -> Result<Self, WriteOpsError> {
        match raw.trim() {
            "approve" => Ok(Self::Approve),
            "reject" => Ok(Self::Reject),
            "resume" => Ok(Self::Resume),
            "cancel" => Ok(Self::Cancel),
            "reconcile" => Ok(Self::Reconcile),
            _ => Err(WriteOpsError::invalid_request("unknown write action")),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Approve => "approve",
            Self::Reject => "reject",
            Self::Resume => "resume",
            Self::Cancel => "cancel",
            Self::Reconcile => "reconcile",
        }
    }

    pub fn is_decision(self) -> bool {
        matches!(self, Self::Approve | Self::Reject)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteOpsErrorKind {
    InvalidRequest,
    ApprovalBasisRequired,
    GrantRefRequired,
    NotActionable,
    Conflict,
    Blocked,
    Forbidden,
    NotFound,
    RateLimited,
    Upstream,
    Unavailable,
    AuthStale,
    ReconcileRequired,
}

/// Host-side write error. Only the stable code crosses the IPC boundary; the
/// detail is sanitized and kept for diagnostics/tests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteOpsError {
    kind: WriteOpsErrorKind,
    detail: String,
}

impl WriteOpsError {
    fn new(kind: WriteOpsErrorKind, detail: impl Into<String>) -> Self {
        Self {
            kind,
            detail: sanitize_text(&detail.into()),
        }
    }

    pub fn invalid_request(detail: impl Into<String>) -> Self {
        Self::new(WriteOpsErrorKind::InvalidRequest, detail)
    }

    pub fn approval_basis_required() -> Self {
        Self::new(
            WriteOpsErrorKind::ApprovalBasisRequired,
            "approval/rejection requires a non-blank basis",
        )
    }

    pub fn grant_ref_required(detail: impl Into<String>) -> Self {
        Self::new(WriteOpsErrorKind::GrantRefRequired, detail)
    }

    pub fn not_actionable(detail: impl Into<String>) -> Self {
        Self::new(WriteOpsErrorKind::NotActionable, detail)
    }

    pub fn conflict(detail: impl Into<String>) -> Self {
        Self::new(WriteOpsErrorKind::Conflict, detail)
    }

    pub fn reconcile_required(detail: impl Into<String>) -> Self {
        Self::new(WriteOpsErrorKind::ReconcileRequired, detail)
    }

    pub fn upstream(detail: impl Into<String>) -> Self {
        Self::new(WriteOpsErrorKind::Upstream, detail)
    }

    /// Stable host error code. The string literals are extracted by
    /// `errors.hostContract.test.ts`, so only codes may appear here.
    pub fn code(&self) -> &'static str {
        match self.kind {
            WriteOpsErrorKind::InvalidRequest => "WRITE_OPS_INVALID_REQUEST",
            WriteOpsErrorKind::ApprovalBasisRequired => "WRITE_OPS_APPROVAL_BASIS_REQUIRED",
            WriteOpsErrorKind::GrantRefRequired => "WRITE_OPS_GRANT_REF_REQUIRED",
            WriteOpsErrorKind::NotActionable => "WRITE_OPS_NOT_ACTIONABLE",
            WriteOpsErrorKind::Conflict => "WRITE_OPS_CONFLICT",
            WriteOpsErrorKind::Blocked => "WRITE_OPS_BLOCKED",
            WriteOpsErrorKind::Forbidden => "WRITE_OPS_FORBIDDEN",
            WriteOpsErrorKind::NotFound => "WRITE_OPS_NOT_FOUND",
            WriteOpsErrorKind::RateLimited => "WRITE_OPS_RATE_LIMITED",
            WriteOpsErrorKind::Upstream => "WRITE_OPS_UPSTREAM",
            WriteOpsErrorKind::Unavailable => "SF_UNAVAILABLE",
            WriteOpsErrorKind::AuthStale => "SF_AUTH_STALE",
            WriteOpsErrorKind::ReconcileRequired => "RECONCILE_REQUIRED",
        }
    }

    pub fn detail(&self) -> &str {
        &self.detail
    }
}

/// Input of `sf_write_preflight`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WritePreflightRequest {
    pub session_id: String,
    pub action: String,
    pub factory_id: Option<String>,
    pub project_id: Option<String>,
}

/// Input of `sf_write_confirm`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteConfirmRequest {
    pub session_id: String,
    pub action: String,
    pub factory_id: Option<String>,
    pub project_id: Option<String>,
    pub confirm_digest: String,
    pub expected_revision: u64,
    pub basis: Option<String>,
    pub grant_ref: Option<String>,
    pub expected_snapshot: Option<String>,
}

/// Sanitized read-only session snapshot shown before a write.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteSnapshotDto {
    pub session_id: String,
    pub factory_id: String,
    pub project_id: Option<String>,
    pub spec_id: Option<String>,
    pub status: String,
    pub current_stage: Option<String>,
    pub approved: Option<bool>,
    pub updated_at: Option<String>,
    pub health_status: Option<String>,
    pub health_reason: Option<String>,
    pub last_seq: Option<u64>,
    /// `strict`, `audit`, or `unknown` when SF omitted the field.
    pub approval_provenance: String,
    pub wait_reason: Option<String>,
    pub approval_id: Option<String>,
    pub actions_kind: Option<String>,
    pub next_action: Option<String>,
    pub receipt_digest: Option<String>,
    pub related_run_id: Option<String>,
    pub error: Option<String>,
}

/// Result of the reconcile dry-run shown with the preflight snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcilePreflightDto {
    pub classification: Option<String>,
    pub can_apply: bool,
    pub applied: bool,
    pub holds: Vec<String>,
    pub reason: Option<String>,
    pub previous_status: Option<String>,
    pub new_status: Option<String>,
    pub proposed_status: Option<String>,
    pub snapshot_digest: Option<String>,
    pub last_seq: Option<u64>,
    pub mode: Option<String>,
}

/// Output of `sf_write_preflight`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WritePreflightDto {
    pub session_id: String,
    pub action: String,
    pub factory_id: String,
    pub project_id: Option<String>,
    pub confirm_digest: String,
    pub expected_revision: u64,
    pub blocked: bool,
    pub block_reason_code: Option<String>,
    pub block_reason: Option<String>,
    pub needs_reconciliation: bool,
    pub requires_grant_ref: bool,
    pub snapshot: WriteSnapshotDto,
    pub reconcile: Option<ReconcilePreflightDto>,
}

/// Output of `sf_write_confirm`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteConfirmDto {
    pub action: String,
    pub session_id: String,
    pub factory_id: String,
    pub http_status: u16,
    pub outcome: String,
    pub applied: bool,
    pub status: Option<String>,
    pub reason: Option<String>,
    pub classification: Option<String>,
    pub holds: Option<Vec<String>>,
    pub new_status: Option<String>,
}

#[derive(Debug, Clone)]
struct ParsedSnapshot {
    snapshot: WriteSnapshotDto,
    revision: u64,
    requires_grant_ref: bool,
    needs_reconciliation: bool,
}

impl ParsedSnapshot {
    /// Snapshot digest bound to the requested action, so a digest minted by an
    /// `approve` preflight can never be replayed to confirm a `cancel`.
    fn digest_for(&self, action: WriteAction) -> String {
        snapshot_digest(&self.snapshot, self.revision, action)
    }
}

#[derive(Debug, Clone)]
struct PreparedConfirm {
    action: WriteAction,
    session_id: String,
    factory_id: String,
    project_id: Option<String>,
    confirm_digest: String,
    expected_revision: u64,
    basis: Option<String>,
    grant_ref: Option<String>,
    expected_snapshot: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PreflightBlock {
    ReconcileRequired(String),
    NotActionable(String),
}

impl PreflightBlock {
    fn code(&self) -> &'static str {
        match self {
            Self::ReconcileRequired(_) => "RECONCILE_REQUIRED",
            Self::NotActionable(_) => "WRITE_OPS_NOT_ACTIONABLE",
        }
    }

    fn reason(&self) -> &str {
        match self {
            Self::ReconcileRequired(reason) | Self::NotActionable(reason) => reason,
        }
    }

    fn into_error(self) -> WriteOpsError {
        match self {
            Self::ReconcileRequired(reason) => WriteOpsError::reconcile_required(reason),
            Self::NotActionable(reason) => WriteOpsError::not_actionable(reason),
        }
    }
}

fn is_hex_digest(value: &str) -> bool {
    value.len() == DIGEST_LEN
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn validate_identifier(field: &str, raw: &str) -> Result<String, WriteOpsError> {
    let value = raw.trim();
    if value.is_empty() || value.len() > MAX_IDENTIFIER_LEN {
        return Err(WriteOpsError::invalid_request(format!(
            "{field} must be 1-{MAX_IDENTIFIER_LEN} characters"
        )));
    }
    let bytes = value.as_bytes();
    let first_ok = bytes[0].is_ascii_alphanumeric();
    let rest_ok = bytes[1..]
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'));
    if !first_ok || !rest_ok {
        return Err(WriteOpsError::invalid_request(format!(
            "{field} contains unsupported characters"
        )));
    }
    Ok(value.to_string())
}

fn normalize_basis(raw: Option<&str>) -> Result<String, WriteOpsError> {
    let basis = raw.unwrap_or("").trim();
    if basis.is_empty() {
        return Err(WriteOpsError::approval_basis_required());
    }
    if basis.chars().count() > MAX_BASIS_CHARS {
        return Err(WriteOpsError::invalid_request(format!(
            "approval basis exceeds {MAX_BASIS_CHARS} characters"
        )));
    }
    if basis
        .chars()
        .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t'))
    {
        return Err(WriteOpsError::invalid_request(
            "approval basis contains unsupported control characters",
        ));
    }
    Ok(basis.to_string())
}

fn normalize_grant_ref(raw: Option<&str>) -> Result<Option<String>, WriteOpsError> {
    let value = raw.unwrap_or("").trim();
    if value.is_empty() {
        return Ok(None);
    }
    if !is_hex_digest(value) {
        return Err(WriteOpsError::invalid_request(
            "grantRef must be 64 lowercase hex characters",
        ));
    }
    Ok(Some(value.to_string()))
}

fn text_field(obj: Option<&Map<String, Value>>, key: &str) -> Option<String> {
    obj.and_then(|map| map.get(key))
        .and_then(Value::as_str)
        .map(sanitize_text)
}

fn bool_field(obj: Option<&Map<String, Value>>, key: &str) -> Option<bool> {
    obj.and_then(|map| map.get(key)).and_then(Value::as_bool)
}

fn u64_field(obj: Option<&Map<String, Value>>, key: &str) -> Option<u64> {
    obj.and_then(|map| map.get(key)).and_then(Value::as_u64)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn snapshot_digest(snapshot: &WriteSnapshotDto, revision: u64, action: WriteAction) -> String {
    let canonical = json!({
        "action": action.as_str(),
        "sessionId": &snapshot.session_id,
        "factoryId": &snapshot.factory_id,
        "projectId": &snapshot.project_id,
        "specId": &snapshot.spec_id,
        "status": &snapshot.status,
        "currentStage": &snapshot.current_stage,
        "approved": &snapshot.approved,
        "updatedAt": &snapshot.updated_at,
        "healthStatus": &snapshot.health_status,
        "healthReason": &snapshot.health_reason,
        "lastSeq": &snapshot.last_seq,
        "approvalProvenance": &snapshot.approval_provenance,
        "waitReason": &snapshot.wait_reason,
        "approvalId": &snapshot.approval_id,
        "actionsKind": &snapshot.actions_kind,
        "nextAction": &snapshot.next_action,
        "receiptDigest": &snapshot.receipt_digest,
        "relatedRunId": &snapshot.related_run_id,
        "error": &snapshot.error,
        "revision": revision,
    });
    let bytes = serde_json::to_vec(&canonical).unwrap_or_default();
    sha256_hex(&bytes)
}

fn parse_detail(
    body: &Value,
    expected_session_id: &str,
    expected_factory_id: &str,
) -> Result<ParsedSnapshot, WriteOpsError> {
    let summary = body
        .get("summary")
        .and_then(Value::as_object)
        .ok_or_else(|| WriteOpsError::upstream("SF session detail response is missing summary"))?;
    let state = body.get("state").and_then(Value::as_object);
    let raw_session_id = summary
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let raw_factory_id = summary
        .get("factoryId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if raw_session_id.is_empty() || raw_factory_id.is_empty() {
        return Err(WriteOpsError::upstream(
            "SF session detail response is missing session identity",
        ));
    }
    if raw_session_id != expected_session_id || raw_factory_id != expected_factory_id {
        return Err(WriteOpsError::conflict(
            "session identity does not match the requested scope",
        ));
    }
    let status = summary
        .get("status")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| WriteOpsError::upstream("SF session detail response is missing status"))?;
    let wait = summary.get("wait").and_then(Value::as_object).or_else(|| {
        state
            .and_then(|map| map.get("wait"))
            .and_then(Value::as_object)
    });
    let actions = summary.get("actions").and_then(Value::as_object);
    let health = summary.get("health").and_then(Value::as_object);
    let approval_provenance = state
        .and_then(|map| map.get("approvalProvenance"))
        .and_then(Value::as_str)
        .map(sanitize_text)
        .filter(|value| !value.is_empty());
    let health_last_seq = u64_field(health, "lastSeq");
    let max_event_seq = body
        .get("events")
        .and_then(Value::as_array)
        .and_then(|events| {
            events
                .iter()
                .filter_map(|event| event.get("seq").and_then(Value::as_u64))
                .max()
        });
    let revision = max_event_seq.unwrap_or(0).max(health_last_seq.unwrap_or(0));
    let snapshot = WriteSnapshotDto {
        session_id: sanitize_text(raw_session_id),
        factory_id: sanitize_text(raw_factory_id),
        project_id: text_field(Some(summary), "projectId").filter(|value| !value.is_empty()),
        spec_id: text_field(Some(summary), "specId").filter(|value| !value.is_empty()),
        status: sanitize_text(status),
        current_stage: text_field(Some(summary), "currentStage"),
        approved: bool_field(Some(summary), "approved"),
        updated_at: text_field(Some(summary), "updatedAt")
            .or_else(|| text_field(state, "updatedAt")),
        health_status: text_field(health, "status"),
        health_reason: text_field(health, "reason"),
        last_seq: health_last_seq,
        approval_provenance: approval_provenance
            .clone()
            .unwrap_or_else(|| "unknown".to_string()),
        wait_reason: text_field(wait, "reason"),
        approval_id: text_field(wait, "approvalId"),
        actions_kind: text_field(actions, "kind"),
        next_action: text_field(actions, "nextAction"),
        receipt_digest: text_field(actions, "receiptDigest"),
        related_run_id: text_field(actions, "relatedRunId"),
        error: text_field(Some(summary), "error"),
    };
    let requires_grant_ref = approval_provenance.as_deref() == Some("strict");
    let needs_reconciliation = matches!(
        snapshot.health_status.as_deref(),
        Some("needs_reconciliation") | Some("unconfirmed")
    );
    Ok(ParsedSnapshot {
        snapshot,
        revision,
        requires_grant_ref,
        needs_reconciliation,
    })
}

fn parse_reconcile_result(body: &Value) -> Result<ReconcilePreflightDto, WriteOpsError> {
    let obj = body
        .as_object()
        .ok_or_else(|| WriteOpsError::upstream("SF reconcile response is not a JSON object"))?;
    let holds = obj
        .get("holds")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(sanitize_text)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Ok(ReconcilePreflightDto {
        classification: text_field(Some(obj), "classification").filter(|value| !value.is_empty()),
        can_apply: bool_field(Some(obj), "canApply").unwrap_or(false),
        applied: bool_field(Some(obj), "applied").unwrap_or(false),
        holds,
        reason: text_field(Some(obj), "reason"),
        previous_status: text_field(Some(obj), "previousStatus"),
        new_status: text_field(Some(obj), "newStatus"),
        proposed_status: text_field(Some(obj), "proposedStatus"),
        snapshot_digest: text_field(Some(obj), "snapshotDigest").filter(|value| !value.is_empty()),
        last_seq: u64_field(Some(obj), "lastSeq"),
        mode: text_field(Some(obj), "mode"),
    })
}

fn evaluate_block(action: WriteAction, parsed: &ParsedSnapshot) -> Option<PreflightBlock> {
    if action != WriteAction::Reconcile && parsed.needs_reconciliation {
        return Some(PreflightBlock::ReconcileRequired(
            "健康状态为 needs_reconciliation/unconfirmed，本地阻断非对账写操作，需先对账"
                .to_string(),
        ));
    }
    let snapshot = &parsed.snapshot;
    match action {
        WriteAction::Approve | WriteAction::Reject => {
            if snapshot.status != "paused_for_approval" {
                return Some(PreflightBlock::NotActionable(format!(
                    "会话状态为 {}，不在等待审批状态",
                    snapshot.status
                )));
            }
            if snapshot.actions_kind.as_deref() != Some("approval") {
                return Some(PreflightBlock::NotActionable(format!(
                    "当前可用动作为 {}，不可审批",
                    snapshot
                        .actions_kind
                        .clone()
                        .unwrap_or_else(|| "unknown".to_string())
                )));
            }
            if snapshot
                .receipt_digest
                .as_deref()
                .map_or(true, str::is_empty)
            {
                return Some(PreflightBlock::NotActionable(
                    "缺少审批回执摘要".to_string(),
                ));
            }
            if snapshot.approval_id.as_deref().map_or(true, str::is_empty) {
                return Some(PreflightBlock::NotActionable("缺少审批 ID".to_string()));
            }
            None
        }
        WriteAction::Resume => {
            if snapshot.status != "waiting_inputs" {
                return Some(PreflightBlock::NotActionable(format!(
                    "会话状态为 {}，不在可恢复的 waiting_inputs 状态",
                    snapshot.status
                )));
            }
            if snapshot.wait_reason.as_deref() == Some("builder_input") {
                return Some(PreflightBlock::NotActionable(
                    "builder_input 等待原因不可恢复，需要重新规划".to_string(),
                ));
            }
            None
        }
        WriteAction::Cancel => {
            if snapshot.actions_kind.as_deref() == Some("superseded") {
                return Some(PreflightBlock::NotActionable(
                    "计划已被替代，会话只读".to_string(),
                ));
            }
            if !matches!(
                snapshot.status.as_str(),
                "running" | "paused_for_approval" | "waiting_inputs"
            ) {
                return Some(PreflightBlock::NotActionable(format!(
                    "会话状态为 {}，不可取消",
                    snapshot.status
                )));
            }
            None
        }
        WriteAction::Reconcile => {
            if snapshot.status != "running" {
                return Some(PreflightBlock::NotActionable(format!(
                    "会话状态为 {}，仅 running 会话可对账",
                    snapshot.status
                )));
            }
            None
        }
    }
}

fn map_sf_error(error: SfError) -> WriteOpsError {
    let lower = error.message.to_ascii_lowercase();
    let kind = match error.code {
        SfErrorCode::Unauthorized => WriteOpsErrorKind::AuthStale,
        SfErrorCode::Forbidden => WriteOpsErrorKind::Forbidden,
        SfErrorCode::NotFound => WriteOpsErrorKind::NotFound,
        SfErrorCode::Conflict => WriteOpsErrorKind::Conflict,
        SfErrorCode::RateLimited => WriteOpsErrorKind::RateLimited,
        SfErrorCode::CredentialUnavailable
        | SfErrorCode::CredentialFormat
        | SfErrorCode::InvalidCredential => WriteOpsErrorKind::AuthStale,
        SfErrorCode::Timeout
        | SfErrorCode::ConnectFailed
        | SfErrorCode::ConnectionClosed
        | SfErrorCode::DnsResolutionFailed
        | SfErrorCode::NonLoopbackResolved
        | SfErrorCode::MixedLoopbackResolved => WriteOpsErrorKind::Unavailable,
        SfErrorCode::InvalidUrl
        | SfErrorCode::LoopbackRequired
        | SfErrorCode::RedirectBlocked
        | SfErrorCode::InvalidPath => WriteOpsErrorKind::Blocked,
        SfErrorCode::UpstreamServer | SfErrorCode::HttpFailure => {
            if lower.contains("stale")
                || lower.contains("superseded")
                || lower.contains("compare newer run")
                || lower.contains("run state changed")
            {
                WriteOpsErrorKind::Conflict
            } else if lower.contains("not waiting")
                || lower.contains("cannot be approved")
                || lower.contains("cannot be rejected")
                || lower.contains("explicit approval required")
                || lower.contains("required reconciliation")
                || lower.contains("plan preview")
                || lower.contains("builder_input")
            {
                WriteOpsErrorKind::NotActionable
            } else if lower.contains("missing")
                || lower.contains("invalid")
                || lower.contains("required")
                || lower.contains("read-only")
            {
                WriteOpsErrorKind::InvalidRequest
            } else {
                WriteOpsErrorKind::Upstream
            }
        }
        SfErrorCode::Protocol | SfErrorCode::BufferRejected | SfErrorCode::Cancelled => {
            WriteOpsErrorKind::Upstream
        }
    };
    WriteOpsError::new(kind, error.message)
}

fn prepare_confirm(request: WriteConfirmRequest) -> Result<PreparedConfirm, WriteOpsError> {
    let action = WriteAction::parse(&request.action)?;
    let session_id = validate_identifier("sessionId", &request.session_id)?;
    let factory_id = validate_identifier(
        "factoryId",
        request
            .factory_id
            .as_deref()
            .ok_or_else(|| WriteOpsError::invalid_request("factoryId is required"))?,
    )?;
    let project_id = match request.project_id.as_deref().map(str::trim) {
        Some(value) if !value.is_empty() => Some(validate_identifier("projectId", value)?),
        _ => None,
    };
    let confirm_digest = request.confirm_digest.trim().to_string();
    if !is_hex_digest(&confirm_digest) {
        return Err(WriteOpsError::invalid_request(
            "confirmDigest must be 64 lowercase hex characters",
        ));
    }
    let basis = if action.is_decision() {
        Some(normalize_basis(request.basis.as_deref())?)
    } else {
        if request.basis.is_some() {
            return Err(WriteOpsError::invalid_request(
                "basis is only valid for approve/reject",
            ));
        }
        None
    };
    let grant_ref = normalize_grant_ref(request.grant_ref.as_deref())?;
    if grant_ref.is_some() && !action.is_decision() {
        return Err(WriteOpsError::invalid_request(
            "grantRef is only valid for approve/reject",
        ));
    }
    let expected_snapshot = request
        .expected_snapshot
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if action == WriteAction::Reconcile {
        let snapshot = expected_snapshot.ok_or_else(|| {
            WriteOpsError::invalid_request("expectedSnapshot is required for reconcile")
        })?;
        if !is_hex_digest(&snapshot) {
            return Err(WriteOpsError::invalid_request(
                "expectedSnapshot must be 64 lowercase hex characters",
            ));
        }
        return Ok(PreparedConfirm {
            action,
            session_id,
            factory_id,
            project_id,
            confirm_digest,
            expected_revision: request.expected_revision,
            basis: None,
            grant_ref: None,
            expected_snapshot: Some(snapshot),
        });
    }
    if expected_snapshot.is_some() {
        return Err(WriteOpsError::invalid_request(
            "expectedSnapshot is only valid for reconcile",
        ));
    }
    Ok(PreparedConfirm {
        action,
        session_id,
        factory_id,
        project_id,
        confirm_digest,
        expected_revision: request.expected_revision,
        basis,
        grant_ref,
        expected_snapshot: None,
    })
}

/// Controlled write service shared by the IPC commands and contract tests.
pub struct WriteOpsService {
    client: SfClient,
}

impl WriteOpsService {
    pub fn new(client: SfClient) -> Self {
        Self { client }
    }

    fn session_path(session_id: &str, factory_id: &str) -> String {
        format!("/api/v1/sessions/{session_id}?factoryId={factory_id}")
    }

    async fn fetch_snapshot(
        &self,
        session_id: &str,
        factory_id: &str,
        project_id: Option<&str>,
    ) -> Result<ParsedSnapshot, WriteOpsError> {
        let path = Self::session_path(session_id, factory_id);
        let response = self
            .client
            .get_json(&path, AuthMode::RequiredBearer)
            .await
            .map_err(map_sf_error)?;
        let parsed = parse_detail(&response.body, session_id, factory_id)?;
        if let Some(expected_project) = project_id {
            if parsed.snapshot.project_id.as_deref() != Some(expected_project) {
                return Err(WriteOpsError::conflict(
                    "session project scope does not match the requested project",
                ));
            }
        }
        Ok(parsed)
    }

    async fn reconcile_dry_run(
        &self,
        session_id: &str,
        factory_id: &str,
    ) -> Result<ReconcilePreflightDto, WriteOpsError> {
        let path = format!("/api/v1/sessions/{session_id}/reconcile");
        let body = json!({ "factoryId": factory_id, "dryRun": true });
        let response = self
            .client
            .post_json(&path, &body)
            .await
            .map_err(map_sf_error)?;
        parse_reconcile_result(&response.body)
    }

    /// Read-only preflight: never sends a mutating POST except the SF reconcile
    /// dry-run, which SF defines as a read-only inspection.
    pub async fn preflight(
        &self,
        request: WritePreflightRequest,
    ) -> Result<WritePreflightDto, WriteOpsError> {
        let action = WriteAction::parse(&request.action)?;
        let session_id = validate_identifier("sessionId", &request.session_id)?;
        let factory_id = validate_identifier(
            "factoryId",
            request
                .factory_id
                .as_deref()
                .ok_or_else(|| WriteOpsError::invalid_request("factoryId is required"))?,
        )?;
        let project_id = match request.project_id.as_deref().map(str::trim) {
            Some(value) if !value.is_empty() => Some(validate_identifier("projectId", value)?),
            _ => None,
        };
        let parsed = self
            .fetch_snapshot(&session_id, &factory_id, project_id.as_deref())
            .await?;
        let block = evaluate_block(action, &parsed);
        let mut blocked = block.is_some();
        let mut block_reason_code = block.as_ref().map(|item| item.code().to_string());
        let mut block_reason = block.as_ref().map(|item| sanitize_text(item.reason()));
        let mut reconcile = None;
        if action == WriteAction::Reconcile && !blocked {
            let dry_run = self.reconcile_dry_run(&session_id, &factory_id).await?;
            let digest_ok = dry_run
                .snapshot_digest
                .as_deref()
                .is_some_and(is_hex_digest);
            if !dry_run.can_apply || !digest_ok {
                blocked = true;
                block_reason_code = Some("WRITE_OPS_NOT_ACTIONABLE".to_string());
                let mut reason = if !dry_run.can_apply {
                    "对账预检不可应用（SF dry-run canApply=false）".to_string()
                } else {
                    "对账预检缺少有效快照摘要".to_string()
                };
                if let Some(detail) = &dry_run.reason {
                    reason.push_str("：");
                    reason.push_str(detail);
                }
                block_reason = Some(sanitize_text(&reason));
            }
            reconcile = Some(dry_run);
        }
        Ok(WritePreflightDto {
            session_id: sanitize_text(&session_id),
            action: action.as_str().to_string(),
            factory_id: sanitize_text(&factory_id),
            project_id: parsed.snapshot.project_id.clone(),
            confirm_digest: parsed.digest_for(action),
            expected_revision: parsed.revision,
            blocked,
            block_reason_code,
            block_reason,
            needs_reconciliation: parsed.needs_reconciliation,
            requires_grant_ref: parsed.requires_grant_ref,
            snapshot: parsed.snapshot.clone(),
            reconcile,
        })
    }

    /// Confirm a write: revalidate the snapshot, enforce local gates, then send
    /// at most one write POST. Never retries a write.
    pub async fn confirm(
        &self,
        request: WriteConfirmRequest,
    ) -> Result<WriteConfirmDto, WriteOpsError> {
        let prepared = prepare_confirm(request)?;
        let parsed = self
            .fetch_snapshot(
                &prepared.session_id,
                &prepared.factory_id,
                prepared.project_id.as_deref(),
            )
            .await?;
        if parsed.digest_for(prepared.action) != prepared.confirm_digest
            || parsed.revision != prepared.expected_revision
        {
            return Err(WriteOpsError::conflict(
                "preflight snapshot is stale; run preflight again before confirming",
            ));
        }
        if let Some(block) = evaluate_block(prepared.action, &parsed) {
            return Err(block.into_error());
        }
        match prepared.action {
            WriteAction::Approve | WriteAction::Reject => {
                self.confirm_approval(&prepared, &parsed).await
            }
            WriteAction::Resume => self.confirm_resume(&prepared, &parsed).await,
            WriteAction::Cancel => self.confirm_cancel(&prepared).await,
            WriteAction::Reconcile => self.confirm_reconcile(&prepared).await,
        }
    }

    async fn confirm_approval(
        &self,
        prepared: &PreparedConfirm,
        parsed: &ParsedSnapshot,
    ) -> Result<WriteConfirmDto, WriteOpsError> {
        let decision = if prepared.action == WriteAction::Approve {
            "approve"
        } else {
            "reject"
        };
        let approval_id = parsed
            .snapshot
            .approval_id
            .clone()
            .filter(|value| !value.is_empty())
            .ok_or_else(|| WriteOpsError::not_actionable("session has no pending approval id"))?;
        let receipt_digest = parsed
            .snapshot
            .receipt_digest
            .clone()
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                WriteOpsError::not_actionable("session has no waiting receipt digest")
            })?;
        let basis = prepared.basis.clone().unwrap_or_default();
        let mut body = json!({
            "factoryId": &prepared.factory_id,
            "approvalId": approval_id,
            "decision": decision,
            "expectedReceiptDigest": receipt_digest,
            "comment": basis,
            "wait": false,
        });
        if parsed.requires_grant_ref {
            match &prepared.grant_ref {
                Some(grant_ref) => {
                    body["grantRef"] = json!(grant_ref);
                }
                None => {
                    return Err(WriteOpsError::grant_ref_required(
                        "strict approval mode requires a 64-hex grantRef",
                    ));
                }
            }
        }
        let path = format!("/api/v1/sessions/{}/approve", prepared.session_id);
        let response = self
            .client
            .post_json(&path, &body)
            .await
            .map_err(map_sf_error)?;
        Ok(WriteConfirmDto {
            action: prepared.action.as_str().to_string(),
            session_id: sanitize_text(&prepared.session_id),
            factory_id: sanitize_text(&prepared.factory_id),
            http_status: response.status,
            outcome: if prepared.action == WriteAction::Approve {
                "approved".to_string()
            } else {
                "rejected".to_string()
            },
            applied: true,
            status: text_field(response.body.as_object(), "status"),
            reason: None,
            classification: None,
            holds: None,
            new_status: None,
        })
    }

    async fn confirm_resume(
        &self,
        prepared: &PreparedConfirm,
        parsed: &ParsedSnapshot,
    ) -> Result<WriteConfirmDto, WriteOpsError> {
        let mut body = json!({
            "factoryId": &prepared.factory_id,
            "approve": false,
            "continuePlan": false,
            "wait": false,
        });
        if let Some(approval_id) = &parsed.snapshot.approval_id {
            body["approvalId"] = json!(approval_id);
        }
        let path = format!("/api/v1/sessions/{}/resume", prepared.session_id);
        let response = self
            .client
            .post_json(&path, &body)
            .await
            .map_err(map_sf_error)?;
        Ok(WriteConfirmDto {
            action: "resume".to_string(),
            session_id: sanitize_text(&prepared.session_id),
            factory_id: sanitize_text(&prepared.factory_id),
            http_status: response.status,
            outcome: "resumed".to_string(),
            applied: true,
            status: text_field(response.body.as_object(), "status"),
            reason: None,
            classification: None,
            holds: None,
            new_status: None,
        })
    }

    async fn confirm_cancel(
        &self,
        prepared: &PreparedConfirm,
    ) -> Result<WriteConfirmDto, WriteOpsError> {
        let path = format!("/api/v1/sessions/{}/cancel", prepared.session_id);
        let body = json!({ "factoryId": &prepared.factory_id });
        let response = self
            .client
            .post_json(&path, &body)
            .await
            .map_err(map_sf_error)?;
        let cancelled = bool_field(response.body.as_object(), "cancelled").unwrap_or(false);
        let reason = text_field(response.body.as_object(), "reason");
        let outcome = if cancelled {
            "cancelled"
        } else if reason.as_deref() == Some("owner_unconfirmed") {
            "cancel_unconfirmed"
        } else {
            "cancel_not_applied"
        };
        Ok(WriteConfirmDto {
            action: "cancel".to_string(),
            session_id: sanitize_text(&prepared.session_id),
            factory_id: sanitize_text(&prepared.factory_id),
            http_status: response.status,
            outcome: outcome.to_string(),
            applied: cancelled,
            status: None,
            reason,
            classification: None,
            holds: None,
            new_status: None,
        })
    }

    async fn confirm_reconcile(
        &self,
        prepared: &PreparedConfirm,
    ) -> Result<WriteConfirmDto, WriteOpsError> {
        let expected_snapshot = prepared.expected_snapshot.clone().ok_or_else(|| {
            WriteOpsError::invalid_request("expectedSnapshot is required for reconcile")
        })?;
        let path = format!("/api/v1/sessions/{}/reconcile", prepared.session_id);
        let body = json!({
            "factoryId": &prepared.factory_id,
            "dryRun": false,
            "expectedSnapshot": expected_snapshot,
        });
        let response = self
            .client
            .post_json(&path, &body)
            .await
            .map_err(map_sf_error)?;
        let result = parse_reconcile_result(&response.body)?;
        let outcome = if result.applied {
            "reconciled"
        } else {
            "reconcile_not_applied"
        };
        Ok(WriteConfirmDto {
            action: "reconcile".to_string(),
            session_id: sanitize_text(&prepared.session_id),
            factory_id: sanitize_text(&prepared.factory_id),
            http_status: response.status,
            outcome: outcome.to_string(),
            applied: result.applied,
            status: result.new_status.clone(),
            reason: result.reason,
            classification: result.classification,
            holds: Some(result.holds),
            new_status: result.new_status,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DIGEST_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const DIGEST_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    fn detail(status: &str, provenance: &str) -> Value {
        json!({
            "summary": {
                "sessionId": "sess-1",
                "factoryId": "factory-1",
                "projectId": "project-1",
                "specId": "spec-1",
                "status": status,
                "currentStage": "approval",
                "approved": false,
                "updatedAt": "2026-12-20T00:00:00Z",
                "health": {"status": "active", "reason": "ok", "lastSeq": 4},
                "wait": {"approvalId": "approval-1", "reason": "yellow_gate_approval", "since": "2026-12-20T00:00:00Z", "gaps": []},
                "actions": {
                    "kind": "approval",
                    "nextAction": "Approve or reject",
                    "receiptDigest": DIGEST_A
                }
            },
            "state": {"approvalProvenance": provenance},
            "events": [{"seq": 3}, {"seq": 7}]
        })
    }

    fn confirm_request(action: &str) -> WriteConfirmRequest {
        WriteConfirmRequest {
            session_id: "sess-1".to_string(),
            action: action.to_string(),
            factory_id: Some("factory-1".to_string()),
            project_id: Some("project-1".to_string()),
            confirm_digest: DIGEST_A.to_string(),
            expected_revision: 7,
            basis: None,
            grant_ref: None,
            expected_snapshot: None,
        }
    }

    fn sf_error(code: SfErrorCode, message: &str, status: Option<u16>) -> SfError {
        SfError {
            code,
            message: sanitize_text(message),
            retryable: false,
            status,
            retried_after_refresh: false,
        }
    }

    #[test]
    fn identifiers_reject_traversal_and_accept_sf_run_ids() {
        for good in ["sess-1", "run_01.a", "Factory-9"] {
            assert!(validate_identifier("sessionId", good).is_ok(), "{good}");
        }
        for bad in [
            "", "   ", "..", "a/b", "a b", "a?b", "a#b", "a\\b", "-leading",
        ] {
            let error = validate_identifier("sessionId", bad).unwrap_err();
            assert_eq!(error.code(), "WRITE_OPS_INVALID_REQUEST", "{bad:?}");
        }
        let too_long = "x".repeat(129);
        assert_eq!(
            validate_identifier("sessionId", &too_long)
                .unwrap_err()
                .code(),
            "WRITE_OPS_INVALID_REQUEST"
        );
    }

    #[test]
    fn action_parser_is_closed() {
        assert_eq!(WriteAction::parse("approve").unwrap(), WriteAction::Approve);
        assert_eq!(WriteAction::parse(" reject ").unwrap(), WriteAction::Reject);
        assert_eq!(WriteAction::parse("resume").unwrap(), WriteAction::Resume);
        assert_eq!(WriteAction::parse("cancel").unwrap(), WriteAction::Cancel);
        assert_eq!(
            WriteAction::parse("reconcile").unwrap(),
            WriteAction::Reconcile
        );
        assert_eq!(
            WriteAction::parse("clean").unwrap_err().code(),
            "WRITE_OPS_INVALID_REQUEST"
        );
    }

    #[test]
    fn prepare_confirm_requires_basis_for_decisions_only() {
        let mut request = confirm_request("approve");
        request.basis = Some("   \n\t ".to_string());
        assert_eq!(
            prepare_confirm(request).unwrap_err().code(),
            "WRITE_OPS_APPROVAL_BASIS_REQUIRED"
        );

        let mut request = confirm_request("reject");
        request.basis = None;
        assert_eq!(
            prepare_confirm(request).unwrap_err().code(),
            "WRITE_OPS_APPROVAL_BASIS_REQUIRED"
        );

        let mut request = confirm_request("approve");
        request.basis = Some("  approve because checks pass  ".to_string());
        let prepared = prepare_confirm(request).unwrap();
        assert_eq!(
            prepared.basis.as_deref(),
            Some("approve because checks pass")
        );

        let mut request = confirm_request("resume");
        request.basis = Some("not allowed".to_string());
        assert_eq!(
            prepare_confirm(request).unwrap_err().code(),
            "WRITE_OPS_INVALID_REQUEST"
        );

        let mut request = confirm_request("resume");
        request.basis = Some("   \n\t ".to_string());
        assert_eq!(
            prepare_confirm(request).unwrap_err().code(),
            "WRITE_OPS_INVALID_REQUEST"
        );

        let mut request = confirm_request("resume");
        request.basis = Some(String::new());
        assert_eq!(
            prepare_confirm(request).unwrap_err().code(),
            "WRITE_OPS_INVALID_REQUEST"
        );

        let request = confirm_request("resume");
        assert!(prepare_confirm(request).unwrap().basis.is_none());
    }

    #[test]
    fn prepare_confirm_validates_digest_and_grant_ref_shape() {
        let mut request = confirm_request("approve");
        request.basis = Some("ok".to_string());
        request.confirm_digest = "XYZ".to_string();
        assert_eq!(
            prepare_confirm(request).unwrap_err().code(),
            "WRITE_OPS_INVALID_REQUEST"
        );

        let mut request = confirm_request("approve");
        request.basis = Some("ok".to_string());
        request.grant_ref = Some("A".repeat(64));
        assert_eq!(
            prepare_confirm(request).unwrap_err().code(),
            "WRITE_OPS_INVALID_REQUEST"
        );

        let mut request = confirm_request("approve");
        request.basis = Some("ok".to_string());
        request.grant_ref = Some(DIGEST_A.to_string());
        let prepared = prepare_confirm(request).unwrap();
        assert_eq!(prepared.grant_ref.as_deref(), Some(DIGEST_A));

        let mut request = confirm_request("cancel");
        request.grant_ref = Some(DIGEST_A.to_string());
        assert_eq!(
            prepare_confirm(request).unwrap_err().code(),
            "WRITE_OPS_INVALID_REQUEST"
        );
    }

    #[test]
    fn prepare_confirm_requires_expected_snapshot_only_for_reconcile() {
        let mut request = confirm_request("reconcile");
        request.expected_snapshot = None;
        assert_eq!(
            prepare_confirm(request).unwrap_err().code(),
            "WRITE_OPS_INVALID_REQUEST"
        );

        let mut request = confirm_request("reconcile");
        request.expected_snapshot = Some("not-hex".to_string());
        assert_eq!(
            prepare_confirm(request).unwrap_err().code(),
            "WRITE_OPS_INVALID_REQUEST"
        );

        let mut request = confirm_request("reconcile");
        request.expected_snapshot = Some(DIGEST_B.to_string());
        assert_eq!(
            prepare_confirm(request)
                .unwrap()
                .expected_snapshot
                .as_deref(),
            Some(DIGEST_B)
        );

        let mut request = confirm_request("cancel");
        request.expected_snapshot = Some(DIGEST_B.to_string());
        assert_eq!(
            prepare_confirm(request).unwrap_err().code(),
            "WRITE_OPS_INVALID_REQUEST"
        );
    }

    #[test]
    fn snapshot_digest_is_deterministic_and_tracks_state_changes() {
        let parsed = parse_detail(
            &detail("paused_for_approval", "audit"),
            "sess-1",
            "factory-1",
        )
        .unwrap();
        assert_eq!(parsed.revision, 7);
        assert!(!parsed.requires_grant_ref);
        assert!(!parsed.needs_reconciliation);
        let approve_digest = parsed.digest_for(WriteAction::Approve);
        assert!(is_hex_digest(&approve_digest));
        let again = parse_detail(
            &detail("paused_for_approval", "audit"),
            "sess-1",
            "factory-1",
        )
        .unwrap();
        assert_eq!(approve_digest, again.digest_for(WriteAction::Approve));
        assert_ne!(approve_digest, parsed.digest_for(WriteAction::Reject));
        assert_ne!(approve_digest, parsed.digest_for(WriteAction::Cancel));

        let changed = parse_detail(&detail("running", "audit"), "sess-1", "factory-1").unwrap();
        assert_ne!(approve_digest, changed.digest_for(WriteAction::Approve));

        let strict = parse_detail(
            &detail("paused_for_approval", "strict"),
            "sess-1",
            "factory-1",
        )
        .unwrap();
        assert!(strict.requires_grant_ref);
        assert_eq!(strict.snapshot.approval_provenance, "strict");

        let missing_provenance = json!({
            "summary": {"sessionId": "sess-1", "factoryId": "factory-1", "status": "waiting_inputs"},
            "state": {}
        });
        let parsed = parse_detail(&missing_provenance, "sess-1", "factory-1").unwrap();
        assert_eq!(parsed.snapshot.approval_provenance, "unknown");
        assert!(!parsed.requires_grant_ref);
        assert_eq!(parsed.revision, 0);
    }

    #[test]
    fn parse_detail_rejects_scope_mismatch_and_missing_summary() {
        assert_eq!(
            parse_detail(
                &detail("paused_for_approval", "audit"),
                "other",
                "factory-1"
            )
            .unwrap_err()
            .code(),
            "WRITE_OPS_CONFLICT"
        );
        assert_eq!(
            parse_detail(&json!({}), "sess-1", "factory-1")
                .unwrap_err()
                .code(),
            "WRITE_OPS_UPSTREAM"
        );
    }

    #[test]
    fn needs_reconciliation_and_unconfirmed_are_local_blocks() {
        let mut body = detail("paused_for_approval", "audit");
        body["summary"]["health"] =
            json!({"status": "needs_reconciliation", "reason": "owner dead", "lastSeq": 9});
        let parsed = parse_detail(&body, "sess-1", "factory-1").unwrap();
        assert!(parsed.needs_reconciliation);
        for action in [
            WriteAction::Approve,
            WriteAction::Reject,
            WriteAction::Resume,
            WriteAction::Cancel,
        ] {
            assert_eq!(
                evaluate_block(action, &parsed).unwrap().code(),
                "RECONCILE_REQUIRED",
                "{action:?}"
            );
        }
        assert_eq!(
            evaluate_block(WriteAction::Reconcile, &parsed)
                .unwrap()
                .code(),
            "WRITE_OPS_NOT_ACTIONABLE"
        );

        let mut running = detail("running", "audit");
        running["summary"]["health"] =
            json!({"status": "needs_reconciliation", "reason": "owner dead", "lastSeq": 9});
        running["summary"]["actions"] = json!({"kind": "unavailable"});
        let running = parse_detail(&running, "sess-1", "factory-1").unwrap();
        assert!(evaluate_block(WriteAction::Reconcile, &running).is_none());

        let mut body = detail("waiting_inputs", "audit");
        body["summary"]["health"] =
            json!({"status": "unconfirmed", "reason": "owner unknown", "lastSeq": 2});
        let parsed = parse_detail(&body, "sess-1", "factory-1").unwrap();
        for action in [
            WriteAction::Approve,
            WriteAction::Reject,
            WriteAction::Resume,
            WriteAction::Cancel,
        ] {
            assert_eq!(
                evaluate_block(action, &parsed).unwrap().code(),
                "RECONCILE_REQUIRED",
                "{action:?}"
            );
        }
    }

    #[test]
    fn evaluate_block_covers_each_action() {
        let parsed = parse_detail(
            &detail("paused_for_approval", "audit"),
            "sess-1",
            "factory-1",
        )
        .unwrap();
        assert!(evaluate_block(WriteAction::Approve, &parsed).is_none());
        assert!(evaluate_block(WriteAction::Reject, &parsed).is_none());
        assert_eq!(
            evaluate_block(WriteAction::Resume, &parsed).unwrap().code(),
            "WRITE_OPS_NOT_ACTIONABLE"
        );
        assert!(evaluate_block(WriteAction::Cancel, &parsed).is_none());
        assert_eq!(
            evaluate_block(WriteAction::Reconcile, &parsed)
                .unwrap()
                .code(),
            "WRITE_OPS_NOT_ACTIONABLE"
        );

        let mut preview = detail("paused_for_approval", "audit");
        preview["summary"]["actions"]["kind"] = json!("preview");
        let parsed = parse_detail(&preview, "sess-1", "factory-1").unwrap();
        assert_eq!(
            evaluate_block(WriteAction::Approve, &parsed)
                .unwrap()
                .code(),
            "WRITE_OPS_NOT_ACTIONABLE"
        );

        for (pointer, value) in [
            ("/summary/wait/approvalId", json!("")),
            ("/summary/actions/receiptDigest", json!("")),
        ] {
            let mut empty = detail("paused_for_approval", "audit");
            *empty.pointer_mut(pointer).unwrap() = value;
            let parsed = parse_detail(&empty, "sess-1", "factory-1").unwrap();
            assert_eq!(
                evaluate_block(WriteAction::Approve, &parsed)
                    .unwrap()
                    .code(),
                "WRITE_OPS_NOT_ACTIONABLE",
                "{pointer}"
            );
        }

        let waiting =
            parse_detail(&detail("waiting_inputs", "strict"), "sess-1", "factory-1").unwrap();
        assert!(evaluate_block(WriteAction::Resume, &waiting).is_none());

        let mut builder_input = detail("waiting_inputs", "audit");
        builder_input["summary"]["wait"]["reason"] = json!("builder_input");
        let parsed = parse_detail(&builder_input, "sess-1", "factory-1").unwrap();
        assert_eq!(
            evaluate_block(WriteAction::Resume, &parsed).unwrap().code(),
            "WRITE_OPS_NOT_ACTIONABLE"
        );

        let running = parse_detail(&detail("running", "audit"), "sess-1", "factory-1").unwrap();
        assert!(evaluate_block(WriteAction::Cancel, &running).is_none());
        assert!(evaluate_block(WriteAction::Reconcile, &running).is_none());

        let mut superseded = detail("running", "audit");
        superseded["summary"]["actions"]["kind"] = json!("superseded");
        let parsed = parse_detail(&superseded, "sess-1", "factory-1").unwrap();
        assert_eq!(
            evaluate_block(WriteAction::Cancel, &parsed).unwrap().code(),
            "WRITE_OPS_NOT_ACTIONABLE"
        );
    }

    #[test]
    fn sf_errors_map_to_stable_write_codes() {
        assert_eq!(
            map_sf_error(sf_error(SfErrorCode::Unauthorized, "HTTP 401", Some(401))).code(),
            "SF_AUTH_STALE"
        );
        assert_eq!(
            map_sf_error(sf_error(SfErrorCode::Forbidden, "HTTP 403", Some(403))).code(),
            "WRITE_OPS_FORBIDDEN"
        );
        assert_eq!(
            map_sf_error(sf_error(SfErrorCode::NotFound, "HTTP 404", Some(404))).code(),
            "WRITE_OPS_NOT_FOUND"
        );
        assert_eq!(
            map_sf_error(sf_error(SfErrorCode::Conflict, "HTTP 409", Some(409))).code(),
            "WRITE_OPS_CONFLICT"
        );
        assert_eq!(
            map_sf_error(sf_error(SfErrorCode::RateLimited, "HTTP 429", Some(429))).code(),
            "WRITE_OPS_RATE_LIMITED"
        );
        assert_eq!(
            map_sf_error(sf_error(SfErrorCode::Timeout, "timed out", None)).code(),
            "SF_UNAVAILABLE"
        );
        assert_eq!(
            map_sf_error(sf_error(SfErrorCode::UpstreamServer, "HTTP 500", Some(500))).code(),
            "WRITE_OPS_UPSTREAM"
        );
        assert_eq!(
            map_sf_error(sf_error(
                SfErrorCode::HttpFailure,
                "HTTP 400: {\"error\":\"Stale waiting receipt\"}",
                Some(400)
            ))
            .code(),
            "WRITE_OPS_CONFLICT"
        );
        assert_eq!(
            map_sf_error(sf_error(
                SfErrorCode::HttpFailure,
                "HTTP 400: {\"error\":\"Missing or stale approval id\"}",
                Some(400)
            ))
            .code(),
            "WRITE_OPS_CONFLICT"
        );
        assert_eq!(
            map_sf_error(sf_error(
                SfErrorCode::HttpFailure,
                "HTTP 400: {\"error\":\"Explicit approval required\"}",
                Some(400)
            ))
            .code(),
            "WRITE_OPS_NOT_ACTIONABLE"
        );
        assert_eq!(
            map_sf_error(sf_error(
                SfErrorCode::HttpFailure,
                "HTTP 400: {\"error\":\"Missing factory id\"}",
                Some(400)
            ))
            .code(),
            "WRITE_OPS_INVALID_REQUEST"
        );
        assert_eq!(
            map_sf_error(sf_error(
                SfErrorCode::LoopbackRequired,
                "non-loopback",
                None
            ))
            .code(),
            "WRITE_OPS_BLOCKED"
        );
    }

    #[test]
    fn error_codes_are_all_registered_host_codes() {
        let codes = [
            WriteOpsError::invalid_request("x").code(),
            WriteOpsError::approval_basis_required().code(),
            WriteOpsError::grant_ref_required("x").code(),
            WriteOpsError::not_actionable("x").code(),
            WriteOpsError::conflict("x").code(),
            WriteOpsError::reconcile_required("x").code(),
            WriteOpsError::upstream("x").code(),
            map_sf_error(sf_error(SfErrorCode::Forbidden, "x", Some(403))).code(),
            map_sf_error(sf_error(SfErrorCode::NotFound, "x", Some(404))).code(),
            map_sf_error(sf_error(SfErrorCode::RateLimited, "x", Some(429))).code(),
            map_sf_error(sf_error(SfErrorCode::LoopbackRequired, "x", None)).code(),
            map_sf_error(sf_error(SfErrorCode::Timeout, "x", None)).code(),
        ];
        for code in codes {
            assert!(
                code.starts_with("WRITE_OPS_")
                    || code.starts_with("SF_")
                    || code == "RECONCILE_REQUIRED"
            );
        }
        assert_eq!(codes.len(), 12);
    }

    const CONTRACT_FIXTURE: &str = include_str!("../../src/ipc/writeOpsContract.json");

    #[test]
    fn serialized_dtos_match_cross_language_contract_fixture() {
        let fixture: Value = serde_json::from_str(CONTRACT_FIXTURE).expect("contract fixture json");
        for key in ["preflight", "preflightMinimal", "reconcilePreflight"] {
            let preflight: WritePreflightDto = serde_json::from_value(fixture[key].clone())
                .unwrap_or_else(|error| panic!("{key} fixture: {error}"));
            assert_eq!(
                serde_json::to_value(&preflight).expect("serialize preflight"),
                fixture[key],
                "{key}"
            );
        }
        for key in ["confirm", "confirmReconcile"] {
            let confirm: WriteConfirmDto = serde_json::from_value(fixture[key].clone())
                .unwrap_or_else(|error| panic!("{key} fixture: {error}"));
            assert_eq!(
                serde_json::to_value(&confirm).expect("serialize confirm"),
                fixture[key],
                "{key}"
            );
        }

        let mut snapshot_keys = fixture["preflight"]["snapshot"]
            .as_object()
            .expect("snapshot object")
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>();
        snapshot_keys.sort_unstable();
        assert_eq!(
            snapshot_keys,
            vec![
                "actionsKind",
                "approvalId",
                "approvalProvenance",
                "approved",
                "currentStage",
                "error",
                "factoryId",
                "healthReason",
                "healthStatus",
                "lastSeq",
                "nextAction",
                "projectId",
                "receiptDigest",
                "relatedRunId",
                "sessionId",
                "specId",
                "status",
                "updatedAt",
                "waitReason",
            ]
        );
    }
}
