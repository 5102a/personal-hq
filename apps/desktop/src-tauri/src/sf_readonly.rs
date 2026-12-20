//! Read-only SF composition-pipeline and Trace projections (M2-02).
//!
//! Every function here performs fixed-path `GET` requests through
//! [`crate::sf_client::SfClient`] (never renderer-supplied URLs) and projects
//! the JSON response into explicit, sanitized DTOs. Missing fields stay `None`
//! so the renderer displays `unknown` instead of inventing values.
//!
//! Trace replay semantics:
//! - `first_anomaly` mode locates the earliest failure/unknown/cancelled event
//!   and truncates every event after it at the host boundary, so later retry
//!   attempts never reach the renderer. Reassignment markers after that point
//!   are reduced to `(atSeq, kind)` with all attempt details redacted.
//! - `live` mode returns the requested slice without truncation and marks
//!   retries, provider/model switches and attempt increments.
//! - SSE resume uses `afterSeq` + `Last-Event-ID` through the existing
//!   [`crate::sf_client::SfClient::open_trace_stream_scoped`] cursor/buffer,
//!   preserving explicit [`StreamGap`] markers instead of silently skipping.

use crate::sanitize::sanitize_text;
use crate::sf_client::{AuthMode, SfClient, SfError, SfErrorCode, SseStreamItem};
use crate::stream_buffer::StreamGap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::time::Duration;

/// Maximum accepted identifier length (factory/project/run identifiers).
pub const MAX_ID_BYTES: usize = 128;
/// Maximum number of Traces returned by the read-only list endpoint.
pub const TRACE_LIST_LIMIT: u64 = 100;
/// Default number of events returned by one SSE resume batch.
pub const STREAM_BATCH_DEFAULT: u32 = 500;
/// Hard cap for one SSE resume batch.
pub const STREAM_BATCH_CAP: u32 = 2_000;
/// No JS safe integer may be used as a cursor.
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// Host IPC error codes emitted by the M2-02 read-only SF adapters.
///
/// The literal codes live in [`SfIpcCode::code`] so the renderer contract test
/// (`errors.hostContract.test.ts`) can derive them straight from the Rust
/// source and verify they are registered in `src/ipc/errors.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SfIpcCode {
    Unavailable,
    AuthStale,
    Blocked,
    NotFound,
    Upstream,
    Protocol,
    StreamGap,
}

impl SfIpcCode {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Unavailable => "SF_UNAVAILABLE",
            Self::AuthStale => "SF_AUTH_STALE",
            Self::Blocked => "SF_BLOCKED",
            Self::NotFound => "SF_NOT_FOUND",
            Self::Upstream => "SF_UPSTREAM",
            Self::Protocol => "SF_PROTOCOL",
            Self::StreamGap => "STREAM_GAP",
        }
    }
}

/// Errors produced by the M2-02 read-only adapters before IPC mapping.
#[derive(Debug, Clone, PartialEq)]
pub enum SfViewError {
    InvalidInput(&'static str),
    Protocol(&'static str),
    Sf(SfError),
}

impl SfViewError {
    pub fn code(&self) -> &'static str {
        self.ipc_code().code()
    }

    pub fn ipc_code(&self) -> SfIpcCode {
        match self {
            Self::InvalidInput(_) => SfIpcCode::Blocked,
            Self::Protocol(_) => SfIpcCode::Protocol,
            Self::Sf(error) => ipc_code_for_sf_error(error.code),
        }
    }
}

impl From<SfError> for SfViewError {
    fn from(error: SfError) -> Self {
        Self::Sf(error)
    }
}

/// Deterministic mapping from [`SfErrorCode`] to the renderer error contract.
pub fn ipc_code_for_sf_error(code: SfErrorCode) -> SfIpcCode {
    match code {
        SfErrorCode::Unauthorized
        | SfErrorCode::CredentialUnavailable
        | SfErrorCode::CredentialFormat
        | SfErrorCode::InvalidCredential => SfIpcCode::AuthStale,
        SfErrorCode::Forbidden | SfErrorCode::Conflict => SfIpcCode::Blocked,
        SfErrorCode::NotFound => SfIpcCode::NotFound,
        SfErrorCode::Protocol | SfErrorCode::BufferRejected => SfIpcCode::Protocol,
        SfErrorCode::RateLimited | SfErrorCode::UpstreamServer | SfErrorCode::HttpFailure => {
            SfIpcCode::Upstream
        }
        SfErrorCode::Timeout
        | SfErrorCode::ConnectFailed
        | SfErrorCode::ConnectionClosed
        | SfErrorCode::Cancelled
        | SfErrorCode::DnsResolutionFailed => SfIpcCode::Unavailable,
        SfErrorCode::InvalidUrl
        | SfErrorCode::LoopbackRequired
        | SfErrorCode::NonLoopbackResolved
        | SfErrorCode::MixedLoopbackResolved
        | SfErrorCode::RedirectBlocked
        | SfErrorCode::InvalidPath => SfIpcCode::Blocked,
    }
}

// ---------------------------------------------------------------------------
// Identifier / cursor validation
// ---------------------------------------------------------------------------

/// Validates an SF identifier used as a single URL path segment.
///
/// Matches SF's `validId` shape (`^[a-zA-Z0-9][a-zA-Z0-9_.-]*$`, no trailing
/// dot, no `..`) and additionally rejects overly long values, so separators,
/// traversal segments, query delimiters and control characters cannot reach
/// the URL builder.
pub fn validate_id(field: &'static str, value: &str) -> Result<String, SfViewError> {
    if value.is_empty()
        || value.len() > MAX_ID_BYTES
        || value.ends_with('.')
        || value.contains("..")
    {
        return Err(SfViewError::InvalidInput(field));
    }
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return Err(SfViewError::InvalidInput(field));
    };
    if !first.is_ascii_alphanumeric() {
        return Err(SfViewError::InvalidInput(field));
    }
    if !chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.')) {
        return Err(SfViewError::InvalidInput(field));
    }
    Ok(value.to_owned())
}

fn validate_cursor(field: &'static str, value: Option<u64>) -> Result<Option<u64>, SfViewError> {
    if value.is_some_and(|cursor| cursor > MAX_SAFE_INTEGER) {
        return Err(SfViewError::InvalidInput(field));
    }
    Ok(value)
}

fn validated_scope(factory_id: &str, project_id: &str) -> Result<(String, String), SfViewError> {
    Ok((
        validate_id("factoryId", factory_id)?,
        validate_id("projectId", project_id)?,
    ))
}

// ---------------------------------------------------------------------------
// DTOs: flows / flow-runs / checkpoints
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowSummaryDto {
    pub ref_id: Option<String>,
    pub digest: Option<String>,
    pub api_version: Option<String>,
    pub kind: Option<String>,
    pub id: Option<String>,
    pub revision: Option<u64>,
    pub level: Option<String>,
    pub node_count: Option<u64>,
    pub referenced_by: Vec<String>,
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowsResponseDto {
    pub flows: Vec<FlowSummaryDto>,
    pub retried_after_refresh: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowGapDto {
    pub code: Option<String>,
    pub owner: Option<String>,
    pub next_action: Option<String>,
    pub node_path: Option<String>,
    pub input: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowIssueDto {
    pub code: Option<String>,
    pub owner: Option<String>,
    pub next_action: Option<String>,
    pub observed: Option<String>,
    pub expected: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowNodeSummaryDto {
    pub node_path: Option<String>,
    pub status: Option<String>,
    pub attempt_count: u64,
    pub last_attempt_status: Option<String>,
    pub last_attempt_at: Option<String>,
    pub issue: Option<FlowIssueDto>,
    pub blocked_by: Vec<String>,
    pub root_cause_ids: Vec<String>,
    pub validity: Option<String>,
    pub skip_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowOutcomesDto {
    pub local: Option<String>,
    pub delivery: Option<String>,
    pub live: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowRunSummaryDto {
    pub factory_id: Option<String>,
    pub project_id: Option<String>,
    pub root_run_id: Option<String>,
    pub status: Option<String>,
    pub revision: Option<u64>,
    pub previous_run_id: Option<String>,
    pub goal: Option<String>,
    pub requirement_id: Option<String>,
    pub spec_id: Option<String>,
    pub plan_digest: Option<String>,
    pub risk_level: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub active_ms: Option<u64>,
    pub max_active_ms: Option<u64>,
    pub deadline_at: Option<String>,
    pub cancel_requested: Option<bool>,
    pub intervention_count: Option<u64>,
    pub outcomes: FlowOutcomesDto,
    pub nodes: Vec<FlowNodeSummaryDto>,
    pub plan_gaps: Vec<FlowGapDto>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowRunsResponseDto {
    pub runs: Vec<FlowRunSummaryDto>,
    pub retried_after_refresh: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointStageViewDto {
    pub stage: Option<String>,
    pub request_id: Option<String>,
    pub subject_digest: Option<String>,
    pub status: Option<String>,
    pub summary: Option<String>,
    pub requested_at: Option<String>,
    pub expires_at: Option<String>,
    pub decided_at: Option<String>,
    pub completed_at: Option<String>,
    pub invalidated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointStagesDto {
    pub development: Option<CheckpointStageViewDto>,
    pub merge: Option<CheckpointStageViewDto>,
    pub release: Option<CheckpointStageViewDto>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointExceptionDto {
    pub reason: Option<String>,
    pub nodes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointSummaryDto {
    pub factory_id: Option<String>,
    pub project_id: Option<String>,
    pub requirement_id: Option<String>,
    pub cycle_id: Option<String>,
    pub revision: Option<u64>,
    pub intervention_count: Option<u64>,
    pub additional_interventions: Option<u64>,
    pub stages: CheckpointStagesDto,
    pub exceptions: Vec<CheckpointExceptionDto>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointsResponseDto {
    pub checkpoints: Vec<CheckpointSummaryDto>,
    pub retried_after_refresh: bool,
}

// ---------------------------------------------------------------------------
// DTOs: traces / replay / SSE resume
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceSeqRangeDto {
    pub from: u64,
    pub to: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceCoverageDto {
    pub legacy: bool,
    pub gaps: Vec<TraceSeqRangeDto>,
    pub issues: Vec<String>,
    pub pending: u64,
    pub last_seq: u64,
    pub complete: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceSummaryDto {
    pub run_id: Option<String>,
    pub trace_id: Option<String>,
    pub factory_id: Option<String>,
    pub project_id: Option<String>,
    pub spec_id: Option<String>,
    pub requirement_id: Option<String>,
    pub pipeline_id: Option<String>,
    pub workflow_version: Option<String>,
    pub previous_run_id: Option<String>,
    pub started_at: Option<String>,
    pub updated_at: Option<String>,
    pub status: Option<String>,
    pub local: Option<String>,
    pub delivery: Option<String>,
    pub live: Option<String>,
    pub stop_reason: Option<String>,
    pub coverage: Option<TraceCoverageDto>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceEventDto {
    pub seq: u64,
    pub event_id: Option<String>,
    pub trace_id: Option<String>,
    pub run_id: Option<String>,
    pub ts: Option<String>,
    pub occurred_at: Option<String>,
    pub source: Option<String>,
    pub kind: Option<String>,
    #[serde(rename = "type")]
    pub event_type: Option<String>,
    pub status: Option<String>,
    pub span_id: Option<String>,
    pub parent_span_id: Option<String>,
    pub previous_span_id: Option<String>,
    pub node_id: Option<String>,
    pub stage: Option<String>,
    pub role: Option<String>,
    pub attempt: Option<u64>,
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub tool: Option<String>,
    pub task_id: Option<String>,
    pub reason: Option<String>,
    pub links: Vec<String>,
    pub evidence_refs: Vec<String>,
    pub duration_ms: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceAnomalyDto {
    pub seq: u64,
    pub origin: String,
    pub kind: Option<String>,
    #[serde(rename = "type")]
    pub event_type: Option<String>,
    pub status: Option<String>,
    pub span_id: Option<String>,
    pub node_id: Option<String>,
    pub stage: Option<String>,
    pub role: Option<String>,
    pub attempt: Option<u64>,
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub tool: Option<String>,
    pub task_id: Option<String>,
    pub reason: Option<String>,
    pub source: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceReassignmentDto {
    pub at_seq: u64,
    pub kind: String,
    pub redacted: bool,
    pub span_id: Option<String>,
    pub previous_span_id: Option<String>,
    pub from_provider_id: Option<String>,
    pub to_provider_id: Option<String>,
    pub from_model: Option<String>,
    pub to_model: Option<String>,
    pub from_attempt: Option<u64>,
    pub to_attempt: Option<u64>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceReplayDto {
    pub mode: String,
    pub first_anomaly: Option<TraceAnomalyDto>,
    pub reassignments: Vec<TraceReassignmentDto>,
    pub truncated: bool,
    pub truncated_after_seq: Option<u64>,
    pub truncated_event_count: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceTimelineDto {
    pub summary: TraceSummaryDto,
    pub coverage: TraceCoverageDto,
    pub events: Vec<TraceEventDto>,
    pub replay: TraceReplayDto,
    pub retried_after_refresh: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TracesResponseDto {
    pub traces: Vec<TraceSummaryDto>,
    pub retried_after_refresh: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceStreamBatchDto {
    pub events: Vec<TraceEventDto>,
    pub gaps: Vec<StreamGap>,
    pub coverage: Option<TraceCoverageDto>,
    pub next_after_seq: u64,
    pub closed: bool,
    pub truncated: bool,
    pub retried_after_refresh: bool,
}

// ---------------------------------------------------------------------------
// JSON projection helpers
// ---------------------------------------------------------------------------

fn obj<'a>(
    value: &'a Value,
    field: &'static str,
) -> Result<&'a serde_json::Map<String, Value>, SfViewError> {
    value.as_object().ok_or(SfViewError::Protocol(field))
}

fn array<'a>(value: &'a Value, field: &'static str) -> Result<&'a Vec<Value>, SfViewError> {
    value
        .get(field)
        .and_then(Value::as_array)
        .ok_or(SfViewError::Protocol(field))
}

fn opt_text(value: &Value, field: &str) -> Option<String> {
    value
        .get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(sanitize_text)
}

fn opt_u64(value: &Value, field: &str) -> Option<u64> {
    value.get(field).and_then(Value::as_u64)
}

fn opt_f64(value: &Value, field: &str) -> Option<f64> {
    value
        .get(field)
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite() && *number >= 0.0)
}

fn opt_bool(value: &Value, field: &str) -> Option<bool> {
    value.get(field).and_then(Value::as_bool)
}

fn text_array(value: &Value, field: &str) -> Vec<String> {
    value
        .get(field)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(sanitize_text)
                .collect()
        })
        .unwrap_or_default()
}

fn nested<'a>(value: &'a Value, field: &str) -> Option<&'a Value> {
    value.get(field).filter(|item| item.is_object())
}

fn parse_coverage(value: Option<&Value>) -> TraceCoverageDto {
    let Some(value) = value.filter(|item| item.is_object()) else {
        // Fail closed: absent coverage is reported as incomplete, never complete.
        return TraceCoverageDto {
            legacy: false,
            gaps: Vec::new(),
            issues: vec!["coverage_missing".to_string()],
            pending: 0,
            last_seq: 0,
            complete: false,
        };
    };
    let gaps = value
        .get("gaps")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let from = item.get("from").and_then(Value::as_u64)?;
                    let to = item.get("to").and_then(Value::as_u64)?;
                    Some(TraceSeqRangeDto { from, to })
                })
                .collect()
        })
        .unwrap_or_default();
    let issues = value
        .get("issues")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(sanitize_text)
                .collect()
        })
        .unwrap_or_default();
    TraceCoverageDto {
        legacy: opt_bool(value, "legacy").unwrap_or(false),
        gaps,
        issues,
        pending: opt_u64(value, "pending").unwrap_or(0),
        last_seq: opt_u64(value, "lastSeq").unwrap_or(0),
        complete: opt_bool(value, "complete").unwrap_or(false),
    }
}

fn parse_trace_summary(value: &Value) -> Result<TraceSummaryDto, SfViewError> {
    obj(value, "trace summary")?;
    Ok(TraceSummaryDto {
        run_id: opt_text(value, "runId"),
        trace_id: opt_text(value, "traceId"),
        factory_id: opt_text(value, "factoryId"),
        project_id: opt_text(value, "projectId"),
        spec_id: opt_text(value, "specId"),
        requirement_id: opt_text(value, "requirementId"),
        pipeline_id: opt_text(value, "pipelineId"),
        workflow_version: opt_text(value, "workflowVersion"),
        previous_run_id: opt_text(value, "previousRunId"),
        started_at: opt_text(value, "startedAt"),
        updated_at: opt_text(value, "updatedAt"),
        status: opt_text(value, "status"),
        local: opt_text(value, "local"),
        delivery: opt_text(value, "delivery"),
        live: opt_text(value, "live"),
        stop_reason: opt_text(value, "stopReason"),
        coverage: nested(value, "coverage").map(|cov| parse_coverage(Some(cov))),
    })
}

fn parse_trace_event(value: &Value) -> Result<TraceEventDto, SfViewError> {
    let seq = value
        .get("seq")
        .and_then(Value::as_u64)
        .filter(|seq| *seq <= MAX_SAFE_INTEGER)
        .ok_or(SfViewError::Protocol("trace event seq"))?;
    if !value.is_object() {
        return Err(SfViewError::Protocol("trace event"));
    }
    Ok(TraceEventDto {
        seq,
        event_id: opt_text(value, "eventId"),
        trace_id: opt_text(value, "traceId"),
        run_id: opt_text(value, "runId"),
        ts: opt_text(value, "ts"),
        occurred_at: opt_text(value, "occurredAt"),
        source: opt_text(value, "source"),
        kind: opt_text(value, "kind"),
        event_type: opt_text(value, "type"),
        status: opt_text(value, "status"),
        span_id: opt_text(value, "spanId"),
        parent_span_id: opt_text(value, "parentSpanId"),
        previous_span_id: opt_text(value, "previousSpanId"),
        node_id: opt_text(value, "nodeId"),
        stage: opt_text(value, "stage"),
        role: opt_text(value, "role"),
        attempt: opt_u64(value, "attempt"),
        provider_id: opt_text(value, "providerId"),
        model: opt_text(value, "model"),
        tool: opt_text(value, "tool"),
        task_id: opt_text(value, "taskId"),
        reason: opt_text(value, "reason"),
        links: text_array(value, "links"),
        evidence_refs: text_array(value, "evidenceRefs"),
        duration_ms: opt_f64(value, "durationMs"),
    })
}

fn event_status_is_failure(status: Option<&str>) -> bool {
    matches!(
        status,
        Some("failed" | "blocked" | "rejected" | "stale" | "unknown")
    )
}

fn container_rank(kind: Option<&str>) -> u8 {
    match kind {
        Some("run") => 2,
        Some("stage") => 1,
        _ => 0,
    }
}

fn anomaly_from_event(event: &TraceEventDto, origin: &str) -> TraceAnomalyDto {
    TraceAnomalyDto {
        seq: event.seq,
        origin: origin.to_string(),
        kind: event.kind.clone(),
        event_type: event.event_type.clone(),
        status: event.status.clone(),
        span_id: event.span_id.clone(),
        node_id: event.node_id.clone(),
        stage: event.stage.clone(),
        role: event.role.clone(),
        attempt: event.attempt,
        provider_id: event.provider_id.clone(),
        model: event.model.clone(),
        tool: event.tool.clone(),
        task_id: event.task_id.clone(),
        reason: event.reason.clone(),
        source: event.source.clone(),
    }
}

/// Locates the earliest anomaly in `events` (which must already be ordered and
/// unique by `seq`).
pub fn locate_first_anomaly(
    events: &[TraceEventDto],
    run_status: Option<&str>,
) -> Option<TraceAnomalyDto> {
    let mut terminal: Vec<&TraceEventDto> = events
        .iter()
        .filter(|event| event_status_is_failure(event.status.as_deref()))
        .collect();
    terminal.sort_by_key(|event| (event.seq, container_rank(event.kind.as_deref())));
    if let Some(first) = terminal.first() {
        return Some(anomaly_from_event(first, "terminal_failure"));
    }

    let mut cancelled: Vec<&TraceEventDto> = events
        .iter()
        .filter(|event| event.status.as_deref() == Some("cancelled"))
        .collect();
    cancelled.sort_by_key(|event| (event.seq, container_rank(event.kind.as_deref())));
    if let Some(first) = cancelled.first() {
        return Some(anomaly_from_event(first, "cancelled"));
    }

    let run_failed = matches!(
        run_status,
        Some("failed" | "blocked" | "rejected" | "stale" | "unknown" | "cancelled")
    );
    if run_failed {
        let mut open: Vec<&TraceEventDto> = events
            .iter()
            .filter(|event| {
                matches!(
                    event.status.as_deref(),
                    Some("running" | "waiting" | "queued")
                ) && container_rank(event.kind.as_deref()) == 0
            })
            .collect();
        if open.is_empty() {
            open = events
                .iter()
                .filter(|event| {
                    matches!(
                        event.status.as_deref(),
                        Some("running" | "waiting" | "queued")
                    )
                })
                .collect();
        }
        open.sort_by_key(|event| event.seq);
        if let Some(first) = open.first() {
            return Some(anomaly_from_event(first, "open_span"));
        }
    }
    None
}

fn push_provider_model(
    markers: &mut Vec<TraceReassignmentDto>,
    event: &TraceEventDto,
    last_provider: &mut Option<String>,
    last_model: &mut Option<String>,
) {
    let provider = event.provider_id.clone();
    let model = event.model.clone();
    if provider.is_none() && model.is_none() {
        return;
    }
    let previous_provider = last_provider.clone();
    let previous_model = last_model.clone();
    if let (Some(previous), Some(current)) = (previous_provider.as_ref(), provider.as_ref()) {
        if previous != current {
            markers.push(TraceReassignmentDto {
                at_seq: event.seq,
                kind: "provider_switch".to_string(),
                redacted: false,
                span_id: event.span_id.clone(),
                previous_span_id: event.previous_span_id.clone(),
                from_provider_id: Some(previous.clone()),
                to_provider_id: Some(current.clone()),
                from_model: previous_model.clone(),
                to_model: model.clone(),
                from_attempt: None,
                to_attempt: event.attempt,
                reason: event.reason.clone(),
            });
        } else if let (Some(previous_model), Some(current_model)) =
            (previous_model.as_ref(), model.as_ref())
        {
            if previous_model != current_model {
                markers.push(TraceReassignmentDto {
                    at_seq: event.seq,
                    kind: "model_switch".to_string(),
                    redacted: false,
                    span_id: event.span_id.clone(),
                    previous_span_id: event.previous_span_id.clone(),
                    from_provider_id: Some(previous.clone()),
                    to_provider_id: Some(current.clone()),
                    from_model: Some(previous_model.clone()),
                    to_model: Some(current_model.clone()),
                    from_attempt: None,
                    to_attempt: event.attempt,
                    reason: event.reason.clone(),
                });
            }
        }
    }
    if provider.is_some() {
        *last_provider = provider;
    }
    if model.is_some() {
        *last_model = model;
    }
}

/// Scans ordered events for retry decisions, `previousSpanId` hand-offs,
/// provider/model switches and attempt increments.
pub fn locate_reassignments(events: &[TraceEventDto]) -> Vec<TraceReassignmentDto> {
    let mut markers = Vec::new();
    let mut last_provider: Option<String> = None;
    let mut last_model: Option<String> = None;
    let mut last_attempt: Option<u64> = None;
    let mut retry_previous: Vec<String> = Vec::new();

    for event in events {
        let is_retry_decision = event.kind.as_deref() == Some("decision")
            && event.event_type.as_deref() == Some("dispatch.retry");
        if is_retry_decision {
            for link in &event.links {
                if link != event.span_id.as_deref().unwrap_or_default()
                    && !retry_previous.contains(link)
                {
                    retry_previous.push(link.clone());
                }
            }
            markers.push(TraceReassignmentDto {
                at_seq: event.seq,
                kind: "retry".to_string(),
                redacted: false,
                span_id: event.span_id.clone(),
                previous_span_id: event.links.first().cloned(),
                from_provider_id: None,
                to_provider_id: None,
                from_model: None,
                to_model: None,
                from_attempt: None,
                to_attempt: None,
                reason: event.reason.clone(),
            });
        } else if let Some(previous) = event.previous_span_id.as_ref() {
            if !retry_previous.contains(previous) {
                retry_previous.push(previous.clone());
                markers.push(TraceReassignmentDto {
                    at_seq: event.seq,
                    kind: "retry".to_string(),
                    redacted: false,
                    span_id: event.span_id.clone(),
                    previous_span_id: Some(previous.clone()),
                    from_provider_id: None,
                    to_provider_id: event.provider_id.clone(),
                    from_model: None,
                    to_model: event.model.clone(),
                    from_attempt: None,
                    to_attempt: event.attempt,
                    reason: event.reason.clone(),
                });
            }
        }

        push_provider_model(&mut markers, event, &mut last_provider, &mut last_model);

        if let Some(attempt) = event.attempt {
            if let Some(previous) = last_attempt {
                if attempt > previous {
                    markers.push(TraceReassignmentDto {
                        at_seq: event.seq,
                        kind: "attempt_increment".to_string(),
                        redacted: false,
                        span_id: event.span_id.clone(),
                        previous_span_id: event.previous_span_id.clone(),
                        from_provider_id: None,
                        to_provider_id: event.provider_id.clone(),
                        from_model: None,
                        to_model: event.model.clone(),
                        from_attempt: Some(previous),
                        to_attempt: Some(attempt),
                        reason: event.reason.clone(),
                    });
                }
            }
            last_attempt = Some(last_attempt.map_or(attempt, |previous| previous.max(attempt)));
        }
    }
    markers
}

/// Sorts events ascending by `seq`, keeping the first occurrence of a
/// duplicate sequence (never double-counting replayed events).
pub fn dedupe_events(events: impl IntoIterator<Item = TraceEventDto>) -> Vec<TraceEventDto> {
    let mut unique: BTreeMap<u64, TraceEventDto> = BTreeMap::new();
    for event in events {
        unique.entry(event.seq).or_insert(event);
    }
    unique.into_values().collect()
}

/// Builds the replay metadata and returns the events that may be rendered.
pub fn build_replay(
    raw_events: Vec<TraceEventDto>,
    run_status: Option<&str>,
    mode: &str,
) -> (Vec<TraceEventDto>, TraceReplayDto) {
    let events = dedupe_events(raw_events);
    let first_anomaly = locate_first_anomaly(&events, run_status);
    let all_markers = locate_reassignments(&events);
    let truncate = mode == "first_anomaly";

    if !truncate {
        return (
            events,
            TraceReplayDto {
                mode: "live".to_string(),
                first_anomaly,
                reassignments: all_markers,
                truncated: false,
                truncated_after_seq: None,
                truncated_event_count: 0,
            },
        );
    }

    let cutoff = first_anomaly.as_ref().map(|anomaly| anomaly.seq);
    let (visible, hidden): (Vec<TraceEventDto>, Vec<TraceEventDto>) = match cutoff {
        Some(seq) => events.into_iter().partition(|event| event.seq <= seq),
        None => (events, Vec::new()),
    };
    let hidden_count = hidden.len() as u64;
    let reassignments = all_markers
        .into_iter()
        .map(|mut marker| {
            if cutoff.is_some_and(|seq| marker.at_seq > seq) {
                marker.redacted = true;
                marker.span_id = None;
                marker.previous_span_id = None;
                marker.from_provider_id = None;
                marker.to_provider_id = None;
                marker.from_model = None;
                marker.to_model = None;
                marker.from_attempt = None;
                marker.to_attempt = None;
                marker.reason = None;
            }
            marker
        })
        .collect();
    (
        visible,
        TraceReplayDto {
            mode: "first_anomaly".to_string(),
            first_anomaly,
            reassignments,
            truncated: cutoff.is_some(),
            truncated_after_seq: cutoff,
            truncated_event_count: hidden_count,
        },
    )
}

// ---------------------------------------------------------------------------
// REST projections
// ---------------------------------------------------------------------------

fn parse_flows(body: &Value, retried_after_refresh: bool) -> Result<FlowsResponseDto, SfViewError> {
    let flows = array(body, "flows")?
        .iter()
        .map(|item| {
            let definition = nested(item, "definition");
            FlowSummaryDto {
                ref_id: opt_text(item, "ref"),
                digest: opt_text(item, "digest"),
                api_version: definition.and_then(|def| opt_text(def, "apiVersion")),
                kind: definition.and_then(|def| opt_text(def, "kind")),
                id: definition.and_then(|def| opt_text(def, "id")),
                revision: definition.and_then(|def| opt_u64(def, "revision")),
                level: definition.and_then(|def| opt_text(def, "level")),
                node_count: definition.and_then(|def| {
                    def.get("nodes")
                        .and_then(Value::as_array)
                        .map(|nodes| nodes.len() as u64)
                }),
                referenced_by: text_array(item, "referencedBy"),
                expires_at: definition.and_then(|def| opt_text(def, "expiresAt")),
            }
        })
        .collect::<Vec<_>>();
    Ok(FlowsResponseDto {
        flows,
        retried_after_refresh,
    })
}

fn parse_issue(value: Option<&Value>) -> Option<FlowIssueDto> {
    let value = value.filter(|item| item.is_object())?;
    Some(FlowIssueDto {
        code: opt_text(value, "code"),
        owner: opt_text(value, "owner"),
        next_action: opt_text(value, "nextAction"),
        observed: opt_text(value, "observed"),
        expected: opt_text(value, "expected"),
    })
}

fn parse_flow_gaps(value: Option<&Value>) -> Vec<FlowGapDto> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| item.is_object())
                .map(|item| FlowGapDto {
                    code: opt_text(item, "code"),
                    owner: opt_text(item, "owner"),
                    next_action: opt_text(item, "nextAction"),
                    node_path: opt_text(item, "nodePath"),
                    input: opt_text(item, "input"),
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_flow_nodes(value: Option<&Value>) -> Vec<FlowNodeSummaryDto> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| item.is_object())
                .map(|item| {
                    let attempts = item
                        .get("attempts")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let last = attempts.last();
                    FlowNodeSummaryDto {
                        node_path: opt_text(item, "nodePath"),
                        status: opt_text(item, "status"),
                        attempt_count: attempts.len() as u64,
                        last_attempt_status: last.and_then(|attempt| opt_text(attempt, "status")),
                        last_attempt_at: last.and_then(|attempt| opt_text(attempt, "startedAt")),
                        issue: parse_issue(item.get("issue")),
                        blocked_by: text_array(item, "blockedBy"),
                        root_cause_ids: text_array(item, "rootCauseIds"),
                        validity: opt_text(item, "validity"),
                        skip_reason: opt_text(item, "skipReason"),
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_flow_run(value: &Value) -> Result<FlowRunSummaryDto, SfViewError> {
    if !value.is_object() {
        return Err(SfViewError::Protocol("flow run"));
    }
    let plan = nested(value, "plan");
    let request = plan.and_then(|plan| nested(plan, "request"));
    let outcomes = nested(value, "outcomes");
    Ok(FlowRunSummaryDto {
        factory_id: opt_text(value, "factoryId"),
        project_id: opt_text(value, "projectId"),
        root_run_id: opt_text(value, "rootRunId"),
        status: opt_text(value, "status"),
        revision: opt_u64(value, "revision"),
        previous_run_id: opt_text(value, "previousRunId"),
        goal: request.and_then(|request| opt_text(request, "goal")),
        requirement_id: request.and_then(|request| opt_text(request, "requirementId")),
        spec_id: request.and_then(|request| opt_text(request, "specId")),
        plan_digest: plan.and_then(|plan| opt_text(plan, "planDigest")),
        risk_level: plan.and_then(|plan| opt_text(plan, "riskLevel")),
        created_at: opt_text(value, "createdAt"),
        updated_at: opt_text(value, "updatedAt"),
        active_ms: opt_u64(value, "activeMs"),
        max_active_ms: opt_u64(value, "maxActiveMs"),
        deadline_at: opt_text(value, "deadlineAt"),
        cancel_requested: opt_bool(value, "cancelRequested"),
        intervention_count: opt_u64(value, "interventionCount"),
        outcomes: FlowOutcomesDto {
            local: outcomes.and_then(|outcomes| opt_text(outcomes, "local")),
            delivery: outcomes.and_then(|outcomes| opt_text(outcomes, "delivery")),
            live: outcomes.and_then(|outcomes| opt_text(outcomes, "live")),
        },
        nodes: parse_flow_nodes(value.get("nodes")),
        plan_gaps: parse_flow_gaps(plan.and_then(|plan| plan.get("gaps"))),
    })
}

fn parse_flow_runs(
    body: &Value,
    retried_after_refresh: bool,
) -> Result<FlowRunsResponseDto, SfViewError> {
    let runs = array(body, "runs")?
        .iter()
        .map(parse_flow_run)
        .collect::<Result<Vec<_>, SfViewError>>()?;
    Ok(FlowRunsResponseDto {
        runs,
        retried_after_refresh,
    })
}

fn parse_checkpoint_stage(value: Option<&Value>) -> Option<CheckpointStageViewDto> {
    let value = value.filter(|item| item.is_object())?;
    Some(CheckpointStageViewDto {
        stage: opt_text(value, "stage"),
        request_id: opt_text(value, "requestId"),
        subject_digest: opt_text(value, "subjectDigest"),
        status: opt_text(value, "status"),
        summary: opt_text(value, "summary"),
        requested_at: opt_text(value, "requestedAt"),
        expires_at: opt_text(value, "expiresAt"),
        decided_at: opt_text(value, "decidedAt"),
        completed_at: opt_text(value, "completedAt"),
        invalidated_at: opt_text(value, "invalidatedAt"),
    })
}

fn parse_checkpoints(
    body: &Value,
    retried_after_refresh: bool,
) -> Result<CheckpointsResponseDto, SfViewError> {
    let checkpoints = array(body, "checkpoints")?
        .iter()
        .map(|item| {
            if !item.is_object() {
                return Err(SfViewError::Protocol("checkpoint"));
            }
            let current = nested(item, "current");
            let exceptions = item
                .get("exceptions")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter(|entry| entry.is_object())
                        .map(|entry| CheckpointExceptionDto {
                            reason: opt_text(entry, "reason"),
                            nodes: text_array(entry, "nodes"),
                        })
                        .collect()
                })
                .unwrap_or_default();
            Ok(CheckpointSummaryDto {
                factory_id: opt_text(item, "factoryId"),
                project_id: opt_text(item, "projectId"),
                requirement_id: opt_text(item, "requirementId"),
                cycle_id: opt_text(item, "cycleId"),
                revision: opt_u64(item, "revision"),
                intervention_count: opt_u64(item, "interventionCount"),
                additional_interventions: opt_u64(item, "additionalInterventions"),
                stages: CheckpointStagesDto {
                    development: parse_checkpoint_stage(
                        current.and_then(|cur| cur.get("development")),
                    ),
                    merge: parse_checkpoint_stage(current.and_then(|cur| cur.get("merge"))),
                    release: parse_checkpoint_stage(current.and_then(|cur| cur.get("release"))),
                },
                exceptions,
            })
        })
        .collect::<Result<Vec<_>, SfViewError>>()?;
    Ok(CheckpointsResponseDto {
        checkpoints,
        retried_after_refresh,
    })
}

fn parse_trace_timeline(
    body: &Value,
    mode: &str,
    retried_after_refresh: bool,
) -> Result<TraceTimelineDto, SfViewError> {
    let summary_value = body
        .get("summary")
        .filter(|value| value.is_object())
        .ok_or(SfViewError::Protocol("trace summary"))?;
    let summary = parse_trace_summary(summary_value)?;
    // Coverage is authoritative from the top-level field; fall back to summary.
    let coverage = parse_coverage(
        body.get("coverage")
            .or_else(|| summary_value.get("coverage")),
    );
    let raw_events = array(body, "events")?
        .iter()
        .map(parse_trace_event)
        .collect::<Result<Vec<_>, SfViewError>>()?;
    let (events, replay) = build_replay(raw_events, summary.status.as_deref(), mode);
    Ok(TraceTimelineDto {
        summary,
        coverage,
        events,
        replay,
        retried_after_refresh,
    })
}

fn parse_trace_list(
    body: &Value,
    retried_after_refresh: bool,
) -> Result<TracesResponseDto, SfViewError> {
    let traces = array(body, "traces")?
        .iter()
        .map(parse_trace_summary)
        .collect::<Result<Vec<_>, SfViewError>>()?;
    Ok(TracesResponseDto {
        traces,
        retried_after_refresh,
    })
}

// ---------------------------------------------------------------------------
// SF read-only calls
// ---------------------------------------------------------------------------

fn flows_path(factory_id: &str, project_id: &str) -> Result<String, SfViewError> {
    let (factory, project) = validated_scope(factory_id, project_id)?;
    Ok(format!(
        "/api/v2/factories/{factory}/projects/{project}/flows"
    ))
}

fn flow_runs_path(factory_id: &str, project_id: &str) -> Result<String, SfViewError> {
    let (factory, project) = validated_scope(factory_id, project_id)?;
    Ok(format!(
        "/api/v2/factories/{factory}/projects/{project}/flow-runs"
    ))
}

fn checkpoints_path(factory_id: &str, project_id: &str) -> Result<String, SfViewError> {
    let (factory, project) = validated_scope(factory_id, project_id)?;
    Ok(format!(
        "/api/v2/factories/{factory}/projects/{project}/checkpoints"
    ))
}

fn trace_list_path(factory_id: &str, project_id: &str) -> Result<String, SfViewError> {
    let (factory, project) = validated_scope(factory_id, project_id)?;
    Ok(format!(
        "/api/v1/factories/{factory}/traces?projectId={project}&limit={TRACE_LIST_LIMIT}"
    ))
}

fn trace_timeline_path(
    factory_id: &str,
    project_id: &str,
    run_id: &str,
    after_seq: Option<u64>,
    at_seq: Option<u64>,
) -> Result<String, SfViewError> {
    let (factory, project) = validated_scope(factory_id, project_id)?;
    let run = validate_id("runId", run_id)?;
    let after = validate_cursor("afterSeq", after_seq)?;
    let at = validate_cursor("atSeq", at_seq)?;
    let mut path = if at.is_some() {
        format!("/api/v1/factories/{factory}/traces/{run}/replay?projectId={project}")
    } else {
        format!("/api/v1/factories/{factory}/traces/{run}?projectId={project}")
    };
    if let Some(at) = at {
        path.push_str(&format!("&atSeq={at}"));
    }
    if let Some(after) = after {
        path.push_str(&format!("&afterSeq={after}"));
    }
    Ok(path)
}

/// `GET /api/v2/factories/:f/projects/:p/flows` — read-only flow catalog.
pub async fn list_flows(
    client: &SfClient,
    factory_id: &str,
    project_id: &str,
) -> Result<FlowsResponseDto, SfViewError> {
    let path = flows_path(factory_id, project_id)?;
    let response = client.get_json(&path, AuthMode::RequiredBearer).await?;
    parse_flows(&response.body, response.retried_after_refresh)
}

/// `GET /api/v2/factories/:f/projects/:p/flow-runs` — read-only run summaries.
pub async fn list_flow_runs(
    client: &SfClient,
    factory_id: &str,
    project_id: &str,
) -> Result<FlowRunsResponseDto, SfViewError> {
    let path = flow_runs_path(factory_id, project_id)?;
    let response = client.get_json(&path, AuthMode::RequiredBearer).await?;
    parse_flow_runs(&response.body, response.retried_after_refresh)
}

/// `GET /api/v2/factories/:f/projects/:p/checkpoints` — read-only checkpoints.
pub async fn list_checkpoints(
    client: &SfClient,
    factory_id: &str,
    project_id: &str,
) -> Result<CheckpointsResponseDto, SfViewError> {
    let path = checkpoints_path(factory_id, project_id)?;
    let response = client.get_json(&path, AuthMode::RequiredBearer).await?;
    parse_checkpoints(&response.body, response.retried_after_refresh)
}

/// `GET /api/v1/factories/:f/traces?projectId=:p` — scoped trace summaries.
pub async fn list_traces(
    client: &SfClient,
    factory_id: &str,
    project_id: &str,
) -> Result<TracesResponseDto, SfViewError> {
    let path = trace_list_path(factory_id, project_id)?;
    let response = client.get_json(&path, AuthMode::RequiredBearer).await?;
    parse_trace_list(&response.body, response.retried_after_refresh)
}

/// `GET /api/v1/factories/:f/traces/:run` (or `/replay?atSeq=`) — read-only
/// trace detail projected for timeline replay.
///
/// In `first_anomaly` mode the response is truncated at the first failure, so
/// later attempts cannot be observed by the renderer.
pub async fn get_trace_timeline(
    client: &SfClient,
    factory_id: &str,
    project_id: &str,
    run_id: &str,
    after_seq: Option<u64>,
    at_seq: Option<u64>,
    mode: &str,
) -> Result<TraceTimelineDto, SfViewError> {
    if mode != "first_anomaly" && mode != "live" {
        return Err(SfViewError::InvalidInput("mode"));
    }
    let path = trace_timeline_path(factory_id, project_id, run_id, after_seq, at_seq)?;
    let response = client.get_json(&path, AuthMode::RequiredBearer).await?;
    parse_trace_timeline(&response.body, mode, response.retried_after_refresh)
}

fn parse_sse_trace_event(
    event: &crate::stream_buffer::SseEvent,
) -> Result<TraceEventDto, SfViewError> {
    let value: Value = serde_json::from_str(&event.data)
        .map_err(|_| SfViewError::Protocol("trace stream event is not JSON"))?;
    parse_trace_event(&value)
}

/// Reconnect to the Trace SSE stream using `afterSeq` + `Last-Event-ID`
/// (managed by [`SfClient::open_trace_stream_scoped`]) and pull one bounded
/// batch of sanitized events, explicit gaps and coverage metadata.
///
/// The stream is closed locally once `max_events` is reached or the upstream
/// closes. `next_after_seq` always reflects the highest sequence actually
/// observed, so a caller can reconnect without duplicates or silent holes.
pub async fn resume_trace_stream(
    client: &SfClient,
    factory_id: &str,
    project_id: &str,
    run_id: &str,
    after_seq: u64,
    max_events: Option<u32>,
    idle_ms: Option<u64>,
) -> Result<TraceStreamBatchDto, SfViewError> {
    let (factory, project) = validated_scope(factory_id, project_id)?;
    let run = validate_id("runId", run_id)?;
    let after = validate_cursor("afterSeq", Some(after_seq))?.unwrap_or(0);
    let limit = max_events
        .unwrap_or(STREAM_BATCH_DEFAULT)
        .clamp(1, STREAM_BATCH_CAP) as usize;
    let idle = Duration::from_millis(idle_ms.unwrap_or(750).clamp(50, 5_000));

    let mut session = client
        .open_trace_stream_scoped(&factory, &run, Some(&project), after)
        .await?;
    let retried_after_refresh = session.retried_after_refresh();
    let mut events: Vec<TraceEventDto> = Vec::new();
    let mut gaps: Vec<StreamGap> = Vec::new();
    let mut coverage: Option<TraceCoverageDto> = None;
    let mut next_after_seq = after;
    let mut closed = false;
    let mut truncated = false;

    loop {
        if events.len() >= limit {
            truncated = true;
            break;
        }
        let item = match session.next_item(idle).await {
            Ok(item) => item,
            Err(error) if error.code == SfErrorCode::Timeout => break,
            Err(error) => return Err(SfViewError::Sf(error)),
        };
        match item {
            SseStreamItem::Event(raw) => {
                if raw.event == "trace" {
                    let event = parse_sse_trace_event(&raw)?;
                    if event.seq > next_after_seq {
                        next_after_seq = event.seq;
                        events.push(event);
                    }
                } else if raw.event == "coverage" {
                    if let Ok(value) = serde_json::from_str::<Value>(&raw.data) {
                        coverage = Some(parse_coverage(value.get("coverage").or(Some(&value))));
                    }
                }
            }
            SseStreamItem::Gap(gap) => {
                // Keep the cursor at the last delivered event so a jump gap is
                // reported before the next event still advances the batch
                // without dropping that event. Rejected events remain covered
                // by the explicit gap marker and its resume_after_seq.
                gaps.push(gap);
            }
            SseStreamItem::Closed(_) => {
                closed = true;
                break;
            }
        }
    }

    Ok(TraceStreamBatchDto {
        events,
        gaps,
        coverage,
        next_after_seq,
        closed,
        truncated,
        retried_after_refresh,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn event(seq: u64, kind: &str, event_type: &str, status: &str) -> TraceEventDto {
        TraceEventDto {
            seq,
            event_id: Some(format!("evt-{seq}")),
            trace_id: Some("trace-1".into()),
            run_id: Some("run-1".into()),
            ts: None,
            occurred_at: None,
            source: Some("test".into()),
            kind: Some(kind.into()),
            event_type: Some(event_type.into()),
            status: Some(status.into()),
            span_id: Some(format!("span-{seq}")),
            parent_span_id: None,
            previous_span_id: None,
            node_id: None,
            stage: None,
            role: None,
            attempt: None,
            provider_id: None,
            model: None,
            tool: None,
            task_id: None,
            reason: None,
            links: Vec::new(),
            evidence_refs: Vec::new(),
            duration_ms: None,
        }
    }

    #[test]
    fn identifier_validation_rejects_path_and_query_declarations() {
        for value in [
            "",
            ".",
            "..",
            "a/b",
            "a\\b",
            "a?b",
            "a&b=1",
            "a b",
            "a%2F",
            "a\u{0000}b",
            "a\nb",
            "a..b",
            "abc.",
            ".abc",
            &"a".repeat(MAX_ID_BYTES + 1),
        ] {
            assert!(
                validate_id("projectId", value).is_err(),
                "must reject {value:?}"
            );
        }
        for valid in ["factory-a", "proj_1", "run.2026", "A1"] {
            assert_eq!(validate_id("projectId", valid).unwrap(), valid);
        }
    }

    #[test]
    fn cursor_validation_rejects_unsafe_integers() {
        assert!(validate_cursor("afterSeq", Some(MAX_SAFE_INTEGER)).is_ok());
        assert!(validate_cursor("afterSeq", Some(MAX_SAFE_INTEGER + 1)).is_err());
    }

    #[test]
    fn fixed_paths_never_accept_traversal_or_renderer_urls() {
        assert_eq!(
            flows_path("factory-a", "proj-1").unwrap(),
            "/api/v2/factories/factory-a/projects/proj-1/flows"
        );
        assert_eq!(
            flow_runs_path("factory-a", "proj-1").unwrap(),
            "/api/v2/factories/factory-a/projects/proj-1/flow-runs"
        );
        assert_eq!(
            checkpoints_path("factory-a", "proj-1").unwrap(),
            "/api/v2/factories/factory-a/projects/proj-1/checkpoints"
        );
        assert!(flows_path("factory-a/../evil", "proj-1").is_err());
        assert!(flows_path("factory-a", "http://evil.invalid").is_err());
        assert_eq!(
            trace_timeline_path("f", "p", "run-1", None, Some(7)).unwrap(),
            "/api/v1/factories/f/traces/run-1/replay?projectId=p&atSeq=7"
        );
        assert_eq!(
            trace_timeline_path("f", "p", "run-1", Some(2), Some(7)).unwrap(),
            "/api/v1/factories/f/traces/run-1/replay?projectId=p&atSeq=7&afterSeq=2"
        );
        assert!(trace_timeline_path("f", "p", "run/1", None, None).is_err());
    }

    #[test]
    fn parse_flows_sanitizes_text_and_counts_nodes() {
        let secret_path = ["C:", "Users", "alice", "flow.yaml"].join("\\");
        let body = json!({
            "flows": [{
                "ref": "project/flow@1",
                "digest": "sha256:abc",
                "referencedBy": ["project/other@1"],
                "definition": {
                    "apiVersion": "software-factory/v2",
                    "kind": "PipelineDefinition",
                    "id": format!("flow token=synthetic-flow-token {secret_path}"),
                    "revision": 3,
                    "level": "entry",
                    "nodes": [{"id": "a"}, {"id": "b"}]
                }
            }]
        });
        let parsed = parse_flows(&body, true).unwrap();
        assert!(parsed.retried_after_refresh);
        assert_eq!(parsed.flows.len(), 1);
        let flow = &parsed.flows[0];
        assert_eq!(flow.ref_id.as_deref(), Some("project/flow@1"));
        assert_eq!(flow.revision, Some(3));
        assert_eq!(flow.node_count, Some(2));
        let id = flow.id.as_deref().unwrap();
        assert!(!id.contains("synthetic-flow-token"));
        assert!(id.contains("REDACTED"));
        assert!(id.contains("<HOME>"));
        assert!(parse_flows(&json!({}), false).is_err());
    }

    #[test]
    fn parse_flow_runs_keeps_unknown_fields_null_and_sanitizes_issues() {
        let body = json!({
            "runs": [{
                "factoryId": "f",
                "projectId": "p",
                "rootRunId": "run-1",
                "status": "waiting_approval",
                "revision": 2,
                "plan": {
                    "request": {"goal": "delivery", "requirementId": "req-1"},
                    "planDigest": "sha256:plan",
                    "riskLevel": "yellow",
                    "gaps": [{"code": "WAIT", "owner": "maintainer", "nextAction": "approve"}],
                    "nodes": []
                },
                "nodes": [{
                    "nodePath": "delivery/merge",
                    "status": "failed",
                    "attempts": [{"status": "failed", "startedAt": "2026-12-20T00:00:00Z"}],
                    "issue": {"code": "X", "owner": "maintainer", "nextAction": "retry token=synthetic-run-token"},
                    "blockedBy": ["a"],
                    "rootCauseIds": ["b"],
                    "validity": "stale"
                }],
                "outcomes": {"local": "verified", "delivery": "unknown"},
                "interventionCount": 1
            }]
        });
        let parsed = parse_flow_runs(&body, false).unwrap();
        let run = &parsed.runs[0];
        assert_eq!(run.goal.as_deref(), Some("delivery"));
        assert_eq!(run.spec_id, None);
        assert_eq!(run.outcomes.delivery.as_deref(), Some("unknown"));
        assert_eq!(run.outcomes.live, None);
        assert_eq!(run.nodes[0].attempt_count, 1);
        let issue = run.nodes[0].issue.as_ref().unwrap();
        assert!(!issue
            .next_action
            .as_deref()
            .unwrap()
            .contains("synthetic-run-token"));
        assert_eq!(run.plan_gaps[0].code.as_deref(), Some("WAIT"));
    }

    #[test]
    fn parse_checkpoints_preserves_missing_stages_as_none() {
        let body = json!({
            "checkpoints": [{
                "factoryId": "f",
                "projectId": "p",
                "requirementId": "req-1",
                "cycleId": "cycle-1",
                "revision": 4,
                "interventionCount": 2,
                "additionalInterventions": 1,
                "current": {
                    "development": {
                        "stage": "development",
                        "requestId": "req-cp-1",
                        "subjectDigest": "sha256:x",
                        "status": "pending",
                        "summary": "token=synthetic-checkpoint-token",
                        "requestedAt": "2026-12-20T00:00:00Z"
                    }
                },
                "exceptions": [{"reason": "ADR_1", "nodes": ["development/plan"]}]
            }]
        });
        let parsed = parse_checkpoints(&body, false).unwrap();
        let cp = &parsed.checkpoints[0];
        assert_eq!(
            cp.stages.development.as_ref().unwrap().status.as_deref(),
            Some("pending")
        );
        assert!(cp.stages.merge.is_none());
        assert!(cp.stages.release.is_none());
        assert!(!cp
            .stages
            .development
            .as_ref()
            .unwrap()
            .summary
            .as_deref()
            .unwrap()
            .contains("synthetic-checkpoint-token"));
        assert_eq!(cp.exceptions[0].nodes, vec!["development/plan"]);
    }

    #[test]
    fn first_anomaly_truncates_later_attempts_and_redacts_their_markers() {
        let mut events = vec![
            event(1, "run", "run.created", "running"),
            event(2, "agent", "agent.started", "running"),
            event(3, "check", "check.failed", "failed"),
            event(4, "decision", "dispatch.retry", "confirmed"),
            event(5, "agent", "agent.started", "running"),
            event(6, "check", "check.passed", "passed"),
        ];
        events[1].attempt = Some(1);
        events[1].provider_id = Some("provider-a".into());
        events[1].model = Some("model-a".into());
        events[3].span_id = Some("decision:span-2".into());
        events[3].links = vec!["span-2".into()];
        events[4].attempt = Some(2);
        events[4].provider_id = Some("provider-b".into());
        events[4].model = Some("model-b".into());
        events[4].previous_span_id = Some("span-2".into());
        events[4].reason = Some("provider retry token=synthetic-retry-token".into());

        let (visible, replay) = build_replay(events, Some("running"), "first_anomaly");
        assert_eq!(
            visible.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        assert_eq!(replay.first_anomaly.as_ref().unwrap().seq, 3);
        assert!(replay.truncated);
        assert_eq!(replay.truncated_after_seq, Some(3));
        assert_eq!(replay.truncated_event_count, 3);

        let hidden_markers: Vec<_> = replay
            .reassignments
            .iter()
            .filter(|marker| marker.at_seq > 3)
            .collect();
        assert!(!hidden_markers.is_empty());
        for marker in hidden_markers {
            assert!(marker.redacted);
            assert!(marker.span_id.is_none());
            assert!(marker.previous_span_id.is_none());
            assert!(marker.to_provider_id.is_none());
            assert!(marker.from_provider_id.is_none());
            assert!(marker.to_model.is_none());
            assert!(marker.reason.is_none());
        }
    }

    #[test]
    fn live_mode_marks_retry_provider_model_and_attempt_changes() {
        let mut events = vec![
            event(1, "dispatch", "dispatch.selected", "confirmed"),
            event(2, "agent", "agent.started", "running"),
            event(3, "check", "check.failed", "failed"),
            event(4, "decision", "dispatch.retry", "confirmed"),
            event(5, "dispatch", "dispatch.selected", "confirmed"),
            event(6, "agent", "agent.started", "running"),
        ];
        events[0].provider_id = Some("p1".into());
        events[0].model = Some("m1".into());
        events[1].attempt = Some(1);
        events[1].provider_id = Some("p1".into());
        events[1].model = Some("m1".into());
        events[3].span_id = Some("decision:span-2".into());
        events[3].links = vec!["span-2".into()];
        events[4].attempt = Some(2);
        events[4].provider_id = Some("p2".into());
        events[4].model = Some("m2".into());
        events[5].attempt = Some(2);
        events[5].provider_id = Some("p2".into());
        events[5].model = Some("m2".into());
        events[5].previous_span_id = Some("span-2".into());

        let (visible, replay) = build_replay(events, Some("passed"), "live");
        assert_eq!(visible.len(), 6);
        assert!(!replay.truncated);
        assert_eq!(replay.first_anomaly.as_ref().unwrap().seq, 3);
        let kinds: Vec<_> = replay
            .reassignments
            .iter()
            .map(|m| m.kind.as_str())
            .collect();
        assert!(kinds.contains(&"retry"));
        assert!(kinds.contains(&"provider_switch") || kinds.contains(&"model_switch"));
        assert!(kinds.contains(&"attempt_increment"));
        assert!(replay.reassignments.iter().all(|m| !m.redacted));
    }

    #[test]
    fn dedupe_keeps_first_event_per_sequence_and_orders_ascending() {
        let events = vec![
            event(3, "check", "check.failed", "failed"),
            event(1, "run", "run.created", "running"),
            event(3, "check", "check.failed", "passed"),
            event(2, "agent", "agent.started", "running"),
        ];
        let deduped = dedupe_events(events);
        assert_eq!(
            deduped.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        assert_eq!(deduped[2].status.as_deref(), Some("failed"));
    }

    #[test]
    fn parse_trace_timeline_fails_closed_on_missing_sections() {
        assert!(parse_trace_timeline(&json!({}), "live", false).is_err());
        assert!(
            parse_trace_timeline(&json!({"summary": {}, "coverage": {}}), "live", false).is_err()
        );
        assert!(parse_trace_timeline(&json!({"events": []}), "live", false).is_err());
        let body = json!({
            "summary": {"runId": "run-1", "status": "failed", "coverage": {"legacy": false, "gaps": [], "issues": [], "pending": 0, "lastSeq": 2, "complete": true}},
            "events": [
                {"seq": 1, "kind": "run", "type": "run.created", "status": "running"},
                {"seq": 2, "kind": "check", "type": "check.failed", "status": "failed", "reason": "C:\\Users\\alice\\secret.txt"}
            ]
        });
        let timeline = parse_trace_timeline(&body, "first_anomaly", false).unwrap();
        assert_eq!(timeline.events.len(), 2);
        assert!(!timeline.events[1]
            .reason
            .as_deref()
            .unwrap()
            .contains("alice"));
        assert_eq!(timeline.replay.first_anomaly.unwrap().seq, 2);
    }

    #[test]
    fn ipc_error_mapping_covers_every_sf_error_code() {
        let all = [
            SfErrorCode::InvalidUrl,
            SfErrorCode::LoopbackRequired,
            SfErrorCode::DnsResolutionFailed,
            SfErrorCode::NonLoopbackResolved,
            SfErrorCode::MixedLoopbackResolved,
            SfErrorCode::RedirectBlocked,
            SfErrorCode::InvalidPath,
            SfErrorCode::CredentialUnavailable,
            SfErrorCode::CredentialFormat,
            SfErrorCode::InvalidCredential,
            SfErrorCode::Unauthorized,
            SfErrorCode::Forbidden,
            SfErrorCode::NotFound,
            SfErrorCode::Conflict,
            SfErrorCode::RateLimited,
            SfErrorCode::UpstreamServer,
            SfErrorCode::HttpFailure,
            SfErrorCode::Timeout,
            SfErrorCode::ConnectFailed,
            SfErrorCode::ConnectionClosed,
            SfErrorCode::Protocol,
            SfErrorCode::Cancelled,
            SfErrorCode::BufferRejected,
        ];
        let expected = [
            "SF_BLOCKED",
            "SF_BLOCKED",
            "SF_UNAVAILABLE",
            "SF_BLOCKED",
            "SF_BLOCKED",
            "SF_BLOCKED",
            "SF_BLOCKED",
            "SF_AUTH_STALE",
            "SF_AUTH_STALE",
            "SF_AUTH_STALE",
            "SF_AUTH_STALE",
            "SF_BLOCKED",
            "SF_NOT_FOUND",
            "SF_BLOCKED",
            "SF_UPSTREAM",
            "SF_UPSTREAM",
            "SF_UPSTREAM",
            "SF_UNAVAILABLE",
            "SF_UNAVAILABLE",
            "SF_UNAVAILABLE",
            "SF_PROTOCOL",
            "SF_UNAVAILABLE",
            "SF_PROTOCOL",
        ];
        for (code, expected_code) in all.into_iter().zip(expected) {
            assert_eq!(
                ipc_code_for_sf_error(code).code(),
                expected_code,
                "{code:?}"
            );
        }
    }
}
