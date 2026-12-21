//! Read-only Personal Agent (PA) CLI adapter (M1-04).
//!
//! Contract (`apps/personal-agent/src/cli.ts`):
//! - `node <cli.ts>` reads **one** UTF-8 JSON object from stdin (`<= 1 MiB`)
//!   and writes **one** JSON object to stdout; failures write
//!   `{"error":"<code>"}` to stderr and exit non-zero.
//! - Only `brief`, `history` and `projects` are read-only. Every other op
//!   mutates PA state, so this adapter cannot construct one.
//! - Lease data is **not** part of `brief`. It only appears on `history`
//!   `transfer` entries (`data.lease = { epoch, holder, expiresAt }`) and the
//!   `history` query is capped at 100 entries per page, so a truncated page can
//!   never prove a lease. Missing or truncated evidence is reported as
//!   [`LeaseState::Unknown`]; no default is ever invented.
//!
//! Safety properties:
//! - every child process is launched through the M1-02 [`SilentProcessManager`]
//!   (`CREATE_NO_WINDOW`, Job Object tree cleanup, bounded capture, timeout);
//! - the Node runtime gate returns `PA_RUNTIME_INCOMPATIBLE` for `node < 24.12`
//!   instead of degrading silently or panicking;
//! - the child environment is an explicit allowlist and never carries
//!   `PA_LEASE_*`, so the CLI can never be talked into a leased write op;
//! - errors and logs carry static codes only: no payload, no stdout, no
//!   filesystem path, and no credential ever reaches `Debug`, `Display`, or
//!   the redacted M1-02 logger.

use crate::env::discover_executable;
use crate::logging::{LogLayer, LogLevel, LogRecord, Logger};
use crate::proc::{CancellationToken, ProcError, ProcessSpec, SilentProcessManager, Termination};
use crate::sanitize::sanitize_json;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Minimum Node major version required by PA (`engines.node = ">=24.12"`).
pub const PA_MIN_NODE_MAJOR: u32 = 24;
/// Minimum Node minor version required by PA.
pub const PA_MIN_NODE_MINOR: u32 = 12;
/// Maximum stdin payload accepted by the PA CLI (`1 MiB`).
pub const PA_MAX_REQUEST_BYTES: usize = 1024 * 1024;
/// Default per-call timeout (architecture: strictly `<= 30s`).
pub const PA_DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// Default bounded stdout/stderr capture per call.
pub const PA_DEFAULT_MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
/// Server-side `history` page cap (`LIMIT 100` in `store.ts`).
pub const PA_HISTORY_PAGE_LIMIT: usize = 100;
/// The complete set of read-only/preview ops this adapter may send.
/// Anything else outside [`PA_GOAL_WRITE_OPS`] is rejected.
pub const PA_READ_ONLY_OPS: [&str; 13] = [
    "brief",
    "history",
    "projects",
    "goalWorkspace",
    "goalDraft",
    "goalProposalPreview",
    "operatingView",
    "adjustmentExecution",
    "deliveryAcceptance",
    "outcomeProgress",
    "acceptanceRework",
    "decisionInbox",
    "changeBriefing",
];

/// The only explicit PA confirmation writes this adapter may send. They are
/// never reachable through [`PaReadOnlyOp`]; each requires a typed request
/// carrying the preview's `confirmDigest` and an idempotency key.
pub const PA_GOAL_WRITE_OPS: [&str; 2] = ["goalReviseConfirm", "goalProposalConfirm"];

/// `cli.ts` error codes that may be passed through to the UI.
///
/// The list mirrors the `known` array in `apps/personal-agent/src/cli.ts`.
/// Any other stderr code (including the CLI's own `invalid_or_unavailable`
/// fallback) collapses into [`PaError::CliFailed`].
pub const PA_CLI_ERROR_WHITELIST: [&str; 35] = [
    "invalid_project",
    "unknown_project",
    "invalid_criteria",
    "project_conflict",
    "plan_unavailable",
    "plan_mismatch",
    "missing_evidence",
    "lease_invalid",
    "lease_expired",
    "lease_required",
    "connection_unavailable",
    "absolute_home_required",
    "unsupported_database",
    "unknown_task",
    "unknown_goal",
    "invalid_dependency",
    "observation_superseded",
    "dependency_pending",
    "already_bound",
    "invalid_target",
    "read_only",
    "not_delegated",
    "scope_mismatch",
    "id_conflict",
    "intent_conflict",
    "local_only",
    "missing_capability",
    "proposal_mismatch",
    "idempotency_conflict",
    "invalid_acceptance",
    "unknown_adjustment",
    "goal_mismatch",
    "unknown_deliverable",
    "invalid_decision",
    "unknown_decision",
];

/// Parent environment keys forwarded to the PA CLI child.
///
/// The child never inherits the whole environment: only these keys, the
/// caller-supplied extras, and `PA_HOME` when configured.
const PA_ENV_ALLOWLIST: [&str; 20] = [
    "PATH",
    "SystemRoot",
    "windir",
    "ComSpec",
    "PATHEXT",
    "SystemDrive",
    "TEMP",
    "TMP",
    "APPDATA",
    "LOCALAPPDATA",
    "USERPROFILE",
    "HOME",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "OS",
    "LANG",
    "TZ",
];

/// Environment keys that must never reach the child.
///
/// `cli.ts` switches to lease-scoped mode when any `PA_LEASE_*` variable is
/// present, which is exactly the write path this adapter must not enable.
const PA_ENV_DENYLIST: [&str; 3] = ["PA_LEASE_TASK", "PA_LEASE_EPOCH", "PA_LEASE_TOKEN"];

/// A whitelisted `cli.ts` error code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PaCliCode(&'static str);

impl PaCliCode {
    /// Returns the code when `raw` is one of the whitelisted `cli.ts` codes.
    pub fn from_whitelisted(raw: &str) -> Option<Self> {
        PA_CLI_ERROR_WHITELIST
            .iter()
            .find(|known| **known == raw)
            .map(|known| Self(known))
    }

    pub fn as_str(&self) -> &'static str {
        self.0
    }
}

impl fmt::Display for PaCliCode {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.0)
    }
}

/// Parsed `node --version` output.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NodeVersion {
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
    /// True for `v24.12.0-rc.1` style builds, which sort *below* the release.
    pub prerelease: bool,
}

impl NodeVersion {
    /// Parses `v<major>.<minor>.<patch>` with an optional `-prerelease` or
    /// `+build` suffix. Anything else is rejected so an unreadable banner can
    /// never be mistaken for a compatible runtime.
    pub fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        let rest = trimmed.strip_prefix('v')?;
        let (core, suffix) = match rest.find(['-', '+']) {
            Some(index) => (&rest[..index], Some(&rest[index..])),
            None => (rest, None),
        };
        let mut parts = core.split('.');
        let major = parts.next()?.parse::<u32>().ok()?;
        let minor = parts.next()?.parse::<u32>().ok()?;
        let patch = parts.next()?.parse::<u32>().ok()?;
        if parts.next().is_some() {
            return None;
        }
        Some(Self {
            major,
            minor,
            patch,
            prerelease: suffix.is_some_and(|value| value.starts_with('-')),
        })
    }

    /// True when this runtime satisfies PA's `>=24.12` requirement.
    pub fn satisfies_pa(&self) -> bool {
        !self.prerelease && (self.major, self.minor) >= (PA_MIN_NODE_MAJOR, PA_MIN_NODE_MINOR)
    }
}

impl fmt::Display for NodeVersion {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "v{}.{}.{}{}",
            self.major,
            self.minor,
            self.patch,
            if self.prerelease { "-prerelease" } else { "" }
        )
    }
}

/// Sanitized adapter failures. No payload, path, or CLI output is retained.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaError {
    /// The Node executable could not be discovered or spawned.
    NodeNotFound,
    /// `node --version` produced no parsable version banner.
    RuntimeVersionUnknown,
    /// Detected Node runtime is older than PA's `>=24.12` requirement.
    RuntimeIncompatible { detected: NodeVersion },
    /// The configured CLI entry script does not exist.
    CliScriptMissing,
    /// The serialized request exceeds the CLI stdin limit.
    RequestTooLarge,
    /// A typed request field failed host-side validation before spawn.
    RequestInvalid,
    /// The child process could not be spawned.
    SpawnFailed,
    /// The process manager failed for a reason other than spawn/timeout.
    ProcessFailed,
    /// The call exceeded the configured timeout and the tree was torn down.
    Timeout,
    /// The call was cancelled and the tree was torn down.
    Cancelled,
    /// Bounded capture truncated stdout, so the JSON document is incomplete.
    OutputTruncated,
    /// The CLI exited zero but wrote no stdout.
    OutputEmpty,
    /// stdout was not a single JSON object with the expected shape.
    OutputMalformed,
    /// The CLI rejected the request with a whitelisted code.
    CliRejected { code: PaCliCode },
    /// The CLI failed with a non-whitelisted or unreadable error.
    CliFailed,
}

impl PaError {
    /// Stable error code surfaced to the UI (`ARCHITECTURE.md` §3.8).
    pub fn code(&self) -> &'static str {
        match self {
            Self::NodeNotFound => "PA_NODE_NOT_FOUND",
            Self::RuntimeVersionUnknown => "PA_RUNTIME_VERSION_UNKNOWN",
            Self::RuntimeIncompatible { .. } => "PA_RUNTIME_INCOMPATIBLE",
            Self::CliScriptMissing => "PA_CLI_SCRIPT_MISSING",
            Self::RequestTooLarge => "PA_REQUEST_TOO_LARGE",
            Self::RequestInvalid => "PA_REQUEST_INVALID",
            Self::SpawnFailed => "PA_CLI_SPAWN_FAILED",
            Self::ProcessFailed => "PA_CLI_PROCESS_FAILED",
            Self::Timeout => "PA_CLI_TIMEOUT",
            Self::Cancelled => "PA_CLI_CANCELLED",
            Self::OutputTruncated => "PA_OUTPUT_TRUNCATED",
            Self::OutputEmpty => "PA_OUTPUT_EMPTY",
            Self::OutputMalformed => "PA_OUTPUT_MALFORMED",
            Self::CliRejected { .. } => "PA_CLI_REJECTED",
            Self::CliFailed => "PA_CLI_FAILED",
        }
    }

    /// Whitelisted `cli.ts` code when the CLI rejected the request.
    pub fn cli_code(&self) -> Option<&'static str> {
        match self {
            Self::CliRejected { code } => Some(code.as_str()),
            _ => None,
        }
    }
}

impl fmt::Display for PaError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::RuntimeIncompatible { detected } => write!(
                formatter,
                "{}: required node >= {}.{}, detected {}",
                self.code(),
                PA_MIN_NODE_MAJOR,
                PA_MIN_NODE_MINOR,
                detected
            ),
            Self::CliRejected { code } => write!(formatter, "{}: {}", self.code(), code),
            other => formatter.write_str(other.code()),
        }
    }
}

impl std::error::Error for PaError {}

/// The only requests this adapter can build.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaReadOnlyOp {
    /// `{"op":"brief"}` — goals, decisions and tasks with `waitingFor`.
    Brief,
    /// `{"op":"history","after":<seq>}` — at most 100 entries per page.
    History { after: u64 },
    /// `{"op":"projects"}` — the project catalog summary.
    Projects,
    /// `{"op":"goalWorkspace"}` — goals with append-only revisions/adjustments.
    GoalWorkspace,
    /// `{"op":"goalDraft"}` — read-only natural-language draft (never persists).
    GoalDraft,
    /// `{"op":"goalProposalPreview"}` — read-only direction adjustment preview.
    GoalProposalPreview,
    /// `{"op":"operatingView"}` — read-only B1 operating home + B2 goal tree.
    OperatingView,
    /// `{"op":"adjustmentExecution"}` — read-only C2 three-state verification.
    AdjustmentExecution,
    /// `{"op":"deliveryAcceptance"}` — read-only P1-E F1 delivery acceptance.
    DeliveryAcceptance,
    /// `{"op":"outcomeProgress"}` — read-only P1-F B3 outcome-based progress.
    OutcomeProgress,
    /// `{"op":"acceptanceRework"}` — read-only KR1.4 F2 rework/recurrence view.
    AcceptanceRework,
    /// `{"op":"decisionInbox"}` — read-only KR1.7 D1/D2 decision inbox + ledger.
    DecisionInbox,
    /// `{"op":"changeBriefing"}` — read-only KR1.7 D3 change-based briefing.
    ChangeBriefing,
}

impl PaReadOnlyOp {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Brief => "brief",
            Self::History { .. } => "history",
            Self::Projects => "projects",
            Self::GoalWorkspace => "goalWorkspace",
            Self::GoalDraft => "goalDraft",
            Self::GoalProposalPreview => "goalProposalPreview",
            Self::OperatingView => "operatingView",
            Self::AdjustmentExecution => "adjustmentExecution",
            Self::DeliveryAcceptance => "deliveryAcceptance",
            Self::OutcomeProgress => "outcomeProgress",
            Self::AcceptanceRework => "acceptanceRework",
            Self::DecisionInbox => "decisionInbox",
            Self::ChangeBriefing => "changeBriefing",
        }
    }

    /// Serializes the exact stdin document accepted by `cli.ts`.
    pub fn to_request_json(&self) -> String {
        match self {
            Self::Brief => json!({ "op": "brief" }).to_string(),
            Self::History { after } => json!({ "op": "history", "after": after }).to_string(),
            Self::Projects => json!({ "op": "projects" }).to_string(),
            Self::GoalWorkspace => json!({ "op": "goalWorkspace" }).to_string(),
            Self::GoalDraft => json!({ "op": "goalDraft" }).to_string(),
            Self::GoalProposalPreview => json!({ "op": "goalProposalPreview" }).to_string(),
            Self::OperatingView => json!({ "op": "operatingView" }).to_string(),
            Self::AdjustmentExecution => json!({ "op": "adjustmentExecution" }).to_string(),
            Self::DeliveryAcceptance => json!({ "op": "deliveryAcceptance" }).to_string(),
            Self::OutcomeProgress => json!({ "op": "outcomeProgress" }).to_string(),
            Self::AcceptanceRework => json!({ "op": "acceptanceRework" }).to_string(),
            Self::DecisionInbox => json!({ "op": "decisionInbox" }).to_string(),
            Self::ChangeBriefing => json!({ "op": "changeBriefing" }).to_string(),
        }
    }
}

fn validate_request_text(value: &str) -> Result<(), PaError> {
    if value.trim().is_empty() || value.encode_utf16().count() > 8192 {
        return Err(PaError::RequestInvalid);
    }
    Ok(())
}

fn validate_request_key(value: &str) -> Result<(), PaError> {
    if is_valid_key(value) {
        Ok(())
    } else {
        Err(PaError::RequestInvalid)
    }
}

fn validate_optional_key(value: &Option<String>) -> Result<(), PaError> {
    if let Some(value) = value {
        validate_request_key(value)?;
    }
    Ok(())
}

fn validate_optional_text(value: &Option<String>) -> Result<(), PaError> {
    if let Some(value) = value {
        validate_request_text(value)?;
    }
    Ok(())
}

fn validate_confirm_digest(value: &str) -> Result<(), PaError> {
    let valid = value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    if valid {
        Ok(())
    } else {
        Err(PaError::RequestInvalid)
    }
}

/// A1 draft request (`goalDraft`). Drafts are read-only: they never persist.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaGoalDraftRequest {
    pub text: String,
    pub decider: String,
    pub goal_id: Option<String>,
}

impl PaGoalDraftRequest {
    pub fn validate(&self) -> Result<(), PaError> {
        validate_request_text(&self.text)?;
        validate_request_key(&self.decider)?;
        validate_optional_key(&self.goal_id)
    }

    pub fn to_request_json(&self) -> String {
        json!({
            "op": "goalDraft",
            "text": self.text,
            "decider": self.decider,
            "goalId": self.goal_id,
        })
        .to_string()
    }
}

/// A1 explicit confirmation request (`goalReviseConfirm`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaGoalReviseConfirmRequest {
    pub goal_id: String,
    pub text: String,
    pub decider: String,
    pub idempotency_key: String,
    pub confirm_digest: String,
}

impl PaGoalReviseConfirmRequest {
    pub fn validate(&self) -> Result<(), PaError> {
        validate_request_key(&self.goal_id)?;
        validate_request_text(&self.text)?;
        validate_request_key(&self.decider)?;
        validate_request_key(&self.idempotency_key)?;
        validate_confirm_digest(&self.confirm_digest)
    }

    pub fn to_request_json(&self) -> String {
        json!({
            "op": "goalReviseConfirm",
            "goalId": self.goal_id,
            "text": self.text,
            "decider": self.decider,
            "idempotencyKey": self.idempotency_key,
            "confirmDigest": self.confirm_digest,
        })
        .to_string()
    }
}

/// C1 read-only direction adjustment preview request (`goalProposalPreview`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaGoalProposalPreviewRequest {
    pub goal_id: String,
    pub text: String,
    pub decider: String,
    pub proposal_id: Option<String>,
    pub acceptance_change: Option<String>,
}

impl PaGoalProposalPreviewRequest {
    pub fn validate(&self) -> Result<(), PaError> {
        validate_request_key(&self.goal_id)?;
        validate_request_text(&self.text)?;
        validate_request_key(&self.decider)?;
        validate_optional_key(&self.proposal_id)?;
        validate_optional_text(&self.acceptance_change)
    }

    pub fn to_request_json(&self) -> String {
        json!({
            "op": "goalProposalPreview",
            "goalId": self.goal_id,
            "text": self.text,
            "decider": self.decider,
            "proposalId": self.proposal_id,
            "acceptanceChange": self.acceptance_change,
        })
        .to_string()
    }
}

/// C1 explicit confirmation request (`goalProposalConfirm`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaGoalProposalConfirmRequest {
    pub goal_id: String,
    pub text: String,
    pub decider: String,
    pub idempotency_key: String,
    pub confirm_digest: String,
    pub proposal_id: Option<String>,
    pub acceptance_change: Option<String>,
}

impl PaGoalProposalConfirmRequest {
    pub fn validate(&self) -> Result<(), PaError> {
        validate_request_key(&self.goal_id)?;
        validate_request_text(&self.text)?;
        validate_request_key(&self.decider)?;
        validate_request_key(&self.idempotency_key)?;
        validate_confirm_digest(&self.confirm_digest)?;
        validate_optional_key(&self.proposal_id)?;
        validate_optional_text(&self.acceptance_change)
    }

    pub fn to_request_json(&self) -> String {
        json!({
            "op": "goalProposalConfirm",
            "goalId": self.goal_id,
            "text": self.text,
            "decider": self.decider,
            "idempotencyKey": self.idempotency_key,
            "confirmDigest": self.confirm_digest,
            "proposalId": self.proposal_id,
            "acceptanceChange": self.acceptance_change,
        })
        .to_string()
    }
}

/// Whether lease evidence was actually observed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeaseState {
    Known,
    /// No evidence, or the evidence page was truncated. Never a default value.
    Unknown,
}

impl LeaseState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Known => "known",
            Self::Unknown => "unknown",
        }
    }
}

/// Desensitized lease projection for one task.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeaseView {
    pub state: LeaseState,
    pub epoch: Option<u64>,
    pub holder: Option<String>,
    pub expires_at: Option<i64>,
    /// True when the source page hit the 100-entry cap.
    pub truncated: bool,
}

impl LeaseView {
    /// The only representation used when evidence is missing or truncated.
    pub fn unknown(truncated: bool) -> Self {
        Self {
            state: LeaseState::Unknown,
            epoch: None,
            holder: None,
            expires_at: None,
            truncated,
        }
    }

    pub fn is_known(&self) -> bool {
        self.state == LeaseState::Known
    }
}

/// One task's lease evidence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskLease {
    pub task_id: String,
    pub view: LeaseView,
}

/// Lease evidence projected from one `history` page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeaseProjection {
    /// False when the page hit the cap, so no lease in it can be trusted.
    pub complete: bool,
    pub leases: Vec<TaskLease>,
}

impl LeaseProjection {
    /// Projects `transfer` events into desensitized lease views.
    ///
    /// A truncated page yields `unknown` for every task: the newest transfer
    /// may simply not be on this page.
    pub fn from_history(page: &PaHistoryPage) -> Self {
        let truncated = page.page_limit_reached;
        let mut leases: Vec<TaskLease> = Vec::new();
        for entry in &page.entries {
            if entry.action != "transfer" {
                continue;
            }
            let Some(lease) = entry.data.get("lease").and_then(Value::as_object) else {
                continue;
            };
            let Some(epoch) = lease.get("epoch").and_then(Value::as_u64) else {
                continue;
            };
            let view = if truncated {
                LeaseView::unknown(true)
            } else {
                LeaseView {
                    state: LeaseState::Known,
                    epoch: Some(epoch),
                    holder: lease
                        .get("holder")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    expires_at: lease.get("expiresAt").and_then(Value::as_i64),
                    truncated: false,
                }
            };
            match leases.iter_mut().find(|item| item.task_id == entry.id) {
                Some(existing) => existing.view = view,
                None => leases.push(TaskLease {
                    task_id: entry.id.clone(),
                    view,
                }),
            }
        }
        leases.sort_by(|left, right| left.task_id.cmp(&right.task_id));
        Self {
            complete: !truncated,
            leases,
        }
    }

    /// Lease view for `task_id`; `unknown` when there is no evidence.
    pub fn lease_for(&self, task_id: &str) -> LeaseView {
        self.leases
            .iter()
            .find(|item| item.task_id == task_id)
            .map(|item| item.view.clone())
            .unwrap_or_else(|| LeaseView::unknown(!self.complete))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaGoal {
    pub id: String,
    pub title: String,
    pub acceptance: String,
    pub priority: i64,
    pub status: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaDecision {
    pub id: String,
    pub goal_id: String,
    pub source_ref: String,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PaTask {
    pub id: String,
    pub goal_id: Option<String>,
    pub title: String,
    pub owner: String,
    pub depends_on: Vec<String>,
    pub version: u64,
    pub status: String,
    pub delegation: Option<Value>,
    pub evidence: Vec<Value>,
    pub exception: Option<String>,
    pub observed_at: Option<String>,
    pub waiting_for: Vec<String>,
    /// `brief` never carries lease data, so this is always `unknown`.
    pub lease: LeaseView,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PaBrief {
    pub sequence: u64,
    pub goals: Vec<PaGoal>,
    pub decisions: Vec<PaDecision>,
    pub tasks: Vec<PaTask>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PaHistoryEntry {
    pub seq: u64,
    pub kind: String,
    pub id: String,
    pub at: String,
    pub action: String,
    /// Sanitized free-form payload (`sanitize_json`).
    pub data: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PaHistoryPage {
    pub entries: Vec<PaHistoryEntry>,
    /// True when the page returned the full 100-entry cap.
    pub page_limit_reached: bool,
    /// Cursor for the next page; `None` when this page was not full.
    pub next_after: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaProject {
    pub id: String,
    pub factory_id: String,
    pub risk_level: Option<String>,
    pub base_sha: Option<String>,
    pub checks: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaProjects {
    pub projects: Vec<PaProject>,
}

fn malformed() -> PaError {
    PaError::OutputMalformed
}

fn as_object(value: &Value) -> Result<&Map<String, Value>, PaError> {
    value.as_object().ok_or_else(malformed)
}

fn required<'a>(map: &'a Map<String, Value>, key: &str) -> Result<&'a Value, PaError> {
    map.get(key).ok_or_else(malformed)
}

fn required_str(map: &Map<String, Value>, key: &str) -> Result<String, PaError> {
    required(map, key)?
        .as_str()
        .map(str::to_owned)
        .ok_or_else(malformed)
}

fn required_u64(map: &Map<String, Value>, key: &str) -> Result<u64, PaError> {
    required(map, key)?.as_u64().ok_or_else(malformed)
}

fn required_i64(map: &Map<String, Value>, key: &str) -> Result<i64, PaError> {
    required(map, key)?.as_i64().ok_or_else(malformed)
}

fn required_array<'a>(map: &'a Map<String, Value>, key: &str) -> Result<&'a Vec<Value>, PaError> {
    required(map, key)?.as_array().ok_or_else(malformed)
}

fn optional_str(map: &Map<String, Value>, key: &str) -> Result<Option<String>, PaError> {
    match map.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_str()
            .map(|text| Some(text.to_owned()))
            .ok_or_else(malformed),
    }
}

fn string_array(map: &Map<String, Value>, key: &str) -> Result<Vec<String>, PaError> {
    required_array(map, key)?
        .iter()
        .map(|value| value.as_str().map(str::to_owned).ok_or_else(malformed))
        .collect()
}

/// The PA store `key()` contract (`apps/personal-agent/src/store.ts`):
/// `^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$`.
///
/// This is a defense-in-depth check on the fields PA itself validates with
/// `key()`. It never replaces the DTO-boundary [`crate::sanitize::sanitize_text`]
/// pass: a key-formatted value such as a 48-character hex daemon token is still
/// redacted before it leaves the host.
fn is_valid_key(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 || !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-'))
}

fn required_key(map: &Map<String, Value>, key: &str) -> Result<String, PaError> {
    let value = required_str(map, key)?;
    if !is_valid_key(&value) {
        return Err(malformed());
    }
    Ok(value)
}

fn key_array(map: &Map<String, Value>, key: &str) -> Result<Vec<String>, PaError> {
    let values = string_array(map, key)?;
    if values.iter().any(|value| !is_valid_key(value)) {
        return Err(malformed());
    }
    Ok(values)
}

fn parse_goal(value: &Value) -> Result<PaGoal, PaError> {
    let map = as_object(value)?;
    Ok(PaGoal {
        id: required_key(map, "id")?,
        title: required_str(map, "title")?,
        acceptance: required_str(map, "acceptance")?,
        priority: required_i64(map, "priority")?,
        status: optional_str(map, "status")?,
    })
}

fn parse_decision(value: &Value) -> Result<PaDecision, PaError> {
    let map = as_object(value)?;
    Ok(PaDecision {
        id: required_key(map, "id")?,
        goal_id: required_key(map, "goalId")?,
        source_ref: required_key(map, "sourceRef")?,
        summary: required_str(map, "summary")?,
    })
}

fn parse_task(value: &Value) -> Result<PaTask, PaError> {
    let map = as_object(value)?;
    Ok(PaTask {
        id: required_key(map, "id")?,
        goal_id: match required(map, "goalId")? {
            Value::Null => None,
            Value::String(value) if is_valid_key(value) => Some(value.clone()),
            _ => return Err(malformed()),
        },
        title: required_str(map, "title")?,
        owner: required_key(map, "owner")?,
        depends_on: key_array(map, "dependsOn")?,
        version: required_u64(map, "version")?,
        status: required_str(map, "status")?,
        delegation: map.get("delegation").map(sanitize_json),
        evidence: required_array(map, "evidence")?
            .iter()
            .map(sanitize_json)
            .collect(),
        exception: optional_str(map, "exception")?,
        observed_at: optional_str(map, "observedAt")?,
        waiting_for: key_array(map, "waitingFor")?,
        // `store.brief()` projects no lease column; see ARCHITECTURE.md §7.2.
        lease: LeaseView::unknown(false),
    })
}

fn parse_history_entry(value: &Value) -> Result<PaHistoryEntry, PaError> {
    let map = as_object(value)?;
    Ok(PaHistoryEntry {
        seq: required_u64(map, "seq")?,
        kind: required_str(map, "kind")?,
        id: required_key(map, "id")?,
        at: required_str(map, "at")?,
        action: required_str(map, "action")?,
        data: sanitize_json(required(map, "data")?),
    })
}

fn parse_project(value: &Value) -> Result<PaProject, PaError> {
    let map = as_object(value)?;
    Ok(PaProject {
        id: required_key(map, "id")?,
        factory_id: required_key(map, "factoryId")?,
        risk_level: optional_str(map, "riskLevel")?,
        base_sha: optional_str(map, "baseSha")?,
        checks: string_array(map, "checks")?,
    })
}

/// Parses a `brief` response document.
pub fn parse_brief(value: &Value) -> Result<PaBrief, PaError> {
    let map = as_object(value)?;
    Ok(PaBrief {
        sequence: required_u64(map, "sequence")?,
        goals: required_array(map, "goals")?
            .iter()
            .map(parse_goal)
            .collect::<Result<Vec<_>, _>>()?,
        decisions: required_array(map, "decisions")?
            .iter()
            .map(parse_decision)
            .collect::<Result<Vec<_>, _>>()?,
        tasks: required_array(map, "tasks")?
            .iter()
            .map(parse_task)
            .collect::<Result<Vec<_>, _>>()?,
    })
}

/// Parses a `history` response document.
pub fn parse_history(value: &Value) -> Result<PaHistoryPage, PaError> {
    let map = as_object(value)?;
    let entries = required_array(map, "entries")?
        .iter()
        .map(parse_history_entry)
        .collect::<Result<Vec<_>, _>>()?;
    let page_limit_reached = entries.len() >= PA_HISTORY_PAGE_LIMIT;
    let next_after = if page_limit_reached {
        entries.last().map(|entry| entry.seq)
    } else {
        None
    };
    Ok(PaHistoryPage {
        entries,
        page_limit_reached,
        next_after,
    })
}

/// Parses a `projects` response document.
pub fn parse_projects(value: &Value) -> Result<PaProjects, PaError> {
    let map = as_object(value)?;
    Ok(PaProjects {
        projects: required_array(map, "projects")?
            .iter()
            .map(parse_project)
            .collect::<Result<Vec<_>, _>>()?,
    })
}

fn required_bool(map: &Map<String, Value>, key: &str) -> Result<bool, PaError> {
    required(map, key)?.as_bool().ok_or_else(malformed)
}

fn validate_goal_fields(map: &Map<String, Value>, require_id: bool) -> Result<(), PaError> {
    if require_id {
        required_key(map, "id")?;
    }
    required_str(map, "title")?;
    required_str(map, "owner")?;
    required_str(map, "acceptance")?;
    required_i64(map, "priority")?;
    string_array(map, "constraints")?;
    Ok(())
}

fn validate_goal_revision(map: &Map<String, Value>) -> Result<(), PaError> {
    validate_goal_fields(map, true)?;
    required_u64(map, "revision")?;
    match required(map, "previousRevision")? {
        Value::Null => {}
        value if value.as_u64().is_some() => {}
        _ => return Err(malformed()),
    }
    required_str(map, "decider")?;
    required_str(map, "source")?;
    match required(map, "recordedAt")? {
        Value::Null | Value::String(_) => {}
        _ => return Err(malformed()),
    }
    Ok(())
}

fn validate_goal_text_diff(
    map: &Map<String, Value>,
    key: &str,
    allow_null: bool,
) -> Result<(), PaError> {
    let diff = as_object(required(map, key)?)?;
    for bound in ["before", "after"] {
        match required(diff, bound)? {
            Value::String(_) => {}
            Value::Null if allow_null => {}
            _ => return Err(malformed()),
        }
    }
    required_bool(diff, "changed")?;
    Ok(())
}

fn validate_goal_number_diff(map: &Map<String, Value>, key: &str) -> Result<(), PaError> {
    let diff = as_object(required(map, key)?)?;
    required_i64(diff, "before")?;
    required_i64(diff, "after")?;
    required_bool(diff, "changed")?;
    Ok(())
}

fn validate_goal_diff(map: &Map<String, Value>) -> Result<(), PaError> {
    string_array(map, "changedFields")?;
    string_array(map, "unchangedFields")?;
    string_array(map, "diffLines")?;
    validate_goal_text_diff(map, "title", false)?;
    validate_goal_text_diff(map, "owner", false)?;
    validate_goal_text_diff(map, "acceptance", false)?;
    validate_goal_number_diff(map, "priority")?;
    validate_goal_text_diff(map, "priorityNote", true)?;
    let constraints = as_object(required(map, "constraints")?)?;
    string_array(constraints, "before")?;
    string_array(constraints, "after")?;
    string_array(constraints, "added")?;
    string_array(constraints, "removed")?;
    required_bool(constraints, "changed")?;
    Ok(())
}

fn validate_acceptance(map: &Map<String, Value>) -> Result<(), PaError> {
    required_str(map, "original")?;
    required_str(map, "proposed")?;
    required_str(map, "originalRef")?;
    required_bool(map, "changed")?;
    Ok(())
}

fn validate_preserved(map: &Map<String, Value>) -> Result<(), PaError> {
    required_str(map, "core")?;
    string_array(map, "items")?;
    required_str(map, "originalAcceptance")?;
    required_str(map, "originalAcceptanceRef")?;
    validate_acceptance(as_object(required(map, "acceptance")?)?)
}

fn validate_affected(map: &Map<String, Value>) -> Result<(), PaError> {
    for item in required_array(map, "affected")? {
        let item = as_object(item)?;
        required_key(item, "objectId")?;
        required_str(item, "objectType")?;
        required_str(item, "effect")?;
        required_str(item, "impact")?;
    }
    Ok(())
}

fn validate_confirm_digest_field(map: &Map<String, Value>) -> Result<(), PaError> {
    let digest = required_str(map, "confirmDigest")?;
    validate_confirm_digest(&digest).map_err(|_| malformed())
}

fn validate_goal_draft_response(value: &Value) -> Result<(), PaError> {
    let map = as_object(value)?;
    match required_str(map, "kind")?.as_str() {
        "clarify" => {
            required_str(map, "question")?;
            required_str(map, "missing")?;
            Ok(())
        }
        "draft" => {
            required_key(map, "goalId")?;
            required_u64(map, "baseRevision")?;
            required_u64(map, "proposedRevision")?;
            required_bool(map, "noChange")?;
            let draft = as_object(required(map, "draft")?)?;
            validate_goal_fields(draft, true)?;
            required_str(draft, "decider")?;
            required_str(draft, "source")?;
            validate_goal_diff(as_object(required(map, "diff")?)?)?;
            string_array(map, "diffLines")?;
            validate_confirm_digest_field(map)
        }
        _ => Err(malformed()),
    }
}

fn validate_goal_revise_confirm_response(value: &Value) -> Result<(), PaError> {
    let map = as_object(value)?;
    match required_str(map, "kind")?.as_str() {
        "revised" => {
            required_key(map, "goalId")?;
            required_u64(map, "revision")?;
            required_u64(map, "previousRevision")?;
            required_key(map, "adjustmentId")?;
            required_str(map, "decider")?;
            required_str(map, "source")?;
            required_str(map, "recordedAt")?;
            required_bool(map, "replayed")?;
            validate_goal_revision(as_object(required(map, "revisionData")?)?)?;
            as_object(required(map, "draft")?)?;
            validate_goal_diff(as_object(required(map, "diff")?)?)?;
            string_array(map, "diffLines")?;
            Ok(())
        }
        "unchanged" => {
            required_key(map, "goalId")?;
            required_u64(map, "revision")?;
            required_u64(map, "previousRevision")?;
            required_key(map, "adjustmentId")?;
            required_str(map, "decider")?;
            required_str(map, "source")?;
            required_str(map, "recordedAt")?;
            required_bool(map, "replayed")?;
            validate_goal_diff(as_object(required(map, "diff")?)?)?;
            string_array(map, "diffLines")?;
            Ok(())
        }
        _ => Err(malformed()),
    }
}

fn validate_goal_proposal_preview_response(value: &Value) -> Result<(), PaError> {
    let map = as_object(value)?;
    match required_str(map, "kind")?.as_str() {
        "clarify" => {
            required_str(map, "question")?;
            required_str(map, "missing")?;
            Ok(())
        }
        "preview" => {
            required_key(map, "proposalId")?;
            required_key(map, "goalId")?;
            required_u64(map, "baseRevision")?;
            required_str(map, "decider")?;
            required_str(map, "text")?;
            string_array(map, "continue")?;
            string_array(map, "pause")?;
            string_array(map, "keepOriginalOrder")?;
            string_array(map, "resumeCondition")?;
            string_array(map, "unaffected")?;
            validate_preserved(as_object(required(map, "preserved")?)?)?;
            validate_affected(map)?;
            required_str(map, "onBack")?;
            match required(map, "acceptanceChange")? {
                Value::Null => {}
                other => validate_acceptance(as_object(other)?)?,
            }
            validate_goal_fields(as_object(required(map, "proposed")?)?, false)?;
            required_bool(map, "noChange")?;
            validate_confirm_digest_field(map)
        }
        _ => Err(malformed()),
    }
}

fn validate_goal_proposal_confirm_response(value: &Value) -> Result<(), PaError> {
    let map = as_object(value)?;
    match required_str(map, "kind")?.as_str() {
        "recorded" | "unchanged" => {
            required_key(map, "adjustmentId")?;
            required_key(map, "proposalId")?;
            required_key(map, "goalId")?;
            required_u64(map, "baseRevision")?;
            required_u64(map, "resultRevision")?;
            required_u64(map, "previousRevision")?;
            required_str(map, "decider")?;
            required_str(map, "decidedAt")?;
            string_array(map, "recorded")?;
            string_array(map, "unaffected")?;
            string_array(map, "continue")?;
            string_array(map, "pause")?;
            string_array(map, "keepOriginalOrder")?;
            string_array(map, "resumeCondition")?;
            validate_affected(map)?;
            validate_preserved(as_object(required(map, "preserved")?)?)?;
            required_str(map, "originalAcceptanceRef")?;
            required_str(map, "onBack")?;
            required_bool(map, "replayed")?;
            match required(map, "acceptanceChange")? {
                Value::Null => {}
                other => validate_acceptance(as_object(other)?)?,
            }
            validate_goal_revision(as_object(required(map, "revision")?)?)
        }
        _ => Err(malformed()),
    }
}

fn validate_goal_workspace_response(value: &Value) -> Result<(), PaError> {
    let map = as_object(value)?;
    for goal in required_array(map, "goals")? {
        let goal = as_object(goal)?;
        validate_goal_revision(goal)?;
        for revision in required_array(goal, "revisions")? {
            validate_goal_revision(as_object(revision)?)?;
        }
        for adjustment in required_array(goal, "adjustments")? {
            let adjustment = as_object(adjustment)?;
            required_str(adjustment, "kind")?;
            required_key(adjustment, "goalId")?;
            required_u64(adjustment, "baseRevision")?;
            required_u64(adjustment, "resultRevision")?;
            required_str(adjustment, "decider")?;
            required_str(adjustment, "createdAt")?;
            as_object(required(adjustment, "result")?)?;
        }
    }
    Ok(())
}

fn validate_operating_origin(map: &Map<String, Value>, key: &str) -> Result<(), PaError> {
    match required_str(map, key)?.as_str() {
        "synthetic" | "real" | "mixed" | "unknown" => Ok(()),
        _ => Err(malformed()),
    }
}

fn validate_nullable_str(map: &Map<String, Value>, key: &str) -> Result<(), PaError> {
    match required(map, key)? {
        Value::Null | Value::String(_) => Ok(()),
        _ => Err(malformed()),
    }
}

fn validate_nullable_bool(map: &Map<String, Value>, key: &str) -> Result<(), PaError> {
    match required(map, key)? {
        Value::Null | Value::Bool(_) => Ok(()),
        _ => Err(malformed()),
    }
}

fn validate_nullable_u64(map: &Map<String, Value>, key: &str) -> Result<(), PaError> {
    match required(map, key)? {
        Value::Null => Ok(()),
        value if value.as_u64().is_some() => Ok(()),
        _ => Err(malformed()),
    }
}

fn is_safe_locator(value: &str) -> bool {
    if value.is_empty() || value.encode_utf16().count() > 512 || value.trim() != value {
        return false;
    }
    if let Some(rest) = value.strip_prefix("https://") {
        return !rest.is_empty() && !rest.chars().any(char::is_whitespace);
    }
    if let Some(rest) = value.strip_prefix("http://") {
        return !rest.is_empty() && !rest.chars().any(char::is_whitespace);
    }
    let mut chars = value.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | '-'))
}

fn validate_operating_source_snapshot(value: &Value) -> Result<(), PaError> {
    let map = as_object(value)?;
    required_str(map, "id")?;
    required_bool(map, "found")?;
    validate_nullable_str(map, "label")?;
    validate_nullable_str(map, "kind")?;
    validate_nullable_str(map, "goalId")?;
    match required(map, "locator")? {
        Value::Null => {}
        Value::String(locator) if is_safe_locator(locator) => {}
        _ => return Err(malformed()),
    }
    match required_str(map, "state")?.as_str() {
        "fresh" | "stale" | "unreachable" | "unknown" => {}
        _ => return Err(malformed()),
    }
    validate_nullable_str(map, "lastCheckedAt")?;
    validate_nullable_bool(map, "synthetic")?;
    validate_operating_origin(map, "origin")
}

fn validate_operating_answer_base(map: &Map<String, Value>) -> Result<(), PaError> {
    match required_str(map, "status")?.as_str() {
        "known" | "stale" | "unknown" => {}
        _ => return Err(malformed()),
    }
    string_array(map, "sourceRefs")?;
    for snapshot in required_array(map, "sources")? {
        validate_operating_source_snapshot(snapshot)?;
    }
    Ok(())
}

fn validate_operating_home(value: &Value) -> Result<(), PaError> {
    let map = as_object(value)?;
    validate_operating_origin(map, "origin")?;

    let current_goal = as_object(required(map, "currentGoal")?)?;
    validate_operating_answer_base(current_goal)?;
    validate_nullable_str(current_goal, "goalId")?;
    validate_nullable_str(current_goal, "title")?;
    validate_nullable_str(current_goal, "owner")?;

    let focus_delivery = as_object(required(map, "focusDelivery")?)?;
    validate_operating_answer_base(focus_delivery)?;
    validate_nullable_str(focus_delivery, "focusId")?;
    validate_nullable_str(focus_delivery, "taskId")?;
    validate_nullable_str(focus_delivery, "title")?;
    validate_nullable_str(focus_delivery, "owner")?;

    let progress = as_object(required(map, "progressEvidence")?)?;
    validate_operating_answer_base(progress)?;
    string_array(progress, "items")?;

    let blocker = as_object(required(map, "blocker")?)?;
    validate_operating_answer_base(blocker)?;
    validate_nullable_str(blocker, "blockerId")?;
    validate_nullable_str(blocker, "title")?;
    validate_nullable_str(blocker, "blocks")?;
    validate_nullable_str(blocker, "owner")?;

    let next_step = as_object(required(map, "nextStep")?)?;
    validate_operating_answer_base(next_step)?;
    validate_nullable_str(next_step, "text")?;

    let owner = as_object(required(map, "owner")?)?;
    validate_operating_answer_base(owner)?;
    for entry in required_array(owner, "owners")? {
        let entry = as_object(entry)?;
        required_str(entry, "owner")?;
        string_array(entry, "roles")?;
        string_array(entry, "sourceRefs")?;
    }

    let decision = as_object(required(map, "pendingDecision")?)?;
    validate_operating_answer_base(decision)?;
    validate_nullable_str(decision, "decisionId")?;
    validate_nullable_str(decision, "title")?;
    validate_nullable_str(decision, "sourceRef")?;

    for stale in required_array(map, "staleSources")? {
        validate_operating_source_snapshot(stale)?;
    }
    Ok(())
}

fn validate_operating_task(value: &Value) -> Result<(), PaError> {
    let map = as_object(value)?;
    required_str(map, "identity")?;
    required_str(map, "id")?;
    required_str(map, "title")?;
    required_str(map, "owner")?;
    required_str(map, "status")?;
    validate_nullable_str(map, "goalId")?;
    validate_nullable_str(map, "projectId")?;
    validate_nullable_str(map, "keyResultId")?;
    string_array(map, "dependsOn")?;
    string_array(map, "artifactRefs")?;
    for artifact in required_array(map, "artifacts")? {
        let artifact = as_object(artifact)?;
        required_str(artifact, "id")?;
        required_str(artifact, "kind")?;
        required_str(artifact, "identity")?;
        required_bool(artifact, "synthetic")?;
    }
    required_bool(map, "synthetic")?;
    Ok(())
}

fn validate_operating_tree(value: &Value) -> Result<(), PaError> {
    let map = as_object(value)?;
    validate_operating_origin(map, "origin")?;
    for goal in required_array(map, "goals")? {
        let goal = as_object(goal)?;
        required_str(goal, "id")?;
        required_str(goal, "title")?;
        required_str(goal, "owner")?;
        required_i64(goal, "priority")?;
        required_u64(goal, "revision")?;
        for project in required_array(goal, "projects")? {
            let project = as_object(project)?;
            required_str(project, "identity")?;
            required_str(project, "id")?;
            required_str(project, "goalId")?;
            required_str(project, "title")?;
            required_str(project, "owner")?;
            required_bool(project, "synthetic")?;
            for key_result in required_array(project, "keyResults")? {
                let key_result = as_object(key_result)?;
                required_str(key_result, "id")?;
                required_str(key_result, "title")?;
                required_str(key_result, "projectId")?;
                required_bool(key_result, "synthetic")?;
                let acceptance = as_object(required(key_result, "acceptance")?)?;
                required_str(acceptance, "id")?;
                required_str(acceptance, "title")?;
                required_str(acceptance, "keyResultId")?;
                for task in required_array(acceptance, "tasks")? {
                    validate_operating_task(task)?;
                }
            }
            for task in required_array(project, "unlinkedTasks")? {
                validate_operating_task(task)?;
            }
        }
        for task in required_array(goal, "unlinkedTasks")? {
            validate_operating_task(task)?;
        }
    }
    for task in required_array(map, "unassignedTasks")? {
        validate_operating_task(task)?;
        let task = as_object(task)?;
        if required_str(task, "reason")? != "unassigned_goal" {
            return Err(malformed());
        }
    }
    let associations = as_object(required(map, "associations")?)?;
    if required_str(associations, "strategy")? != "project_scoped_stable_id" {
        return Err(malformed());
    }
    for association in required_array(associations, "unique")? {
        let association = as_object(association)?;
        required_str(association, "identity")?;
        validate_nullable_str(association, "projectId")?;
        required_str(association, "taskId")?;
        required_str(association, "artifactId")?;
        required_u64(association, "occurrences")?;
    }
    required_u64(associations, "duplicateReferences")?;
    for exception in required_array(map, "exceptions")? {
        let exception = as_object(exception)?;
        if !matches!(
            required_str(exception, "kind")?.as_str(),
            "unassigned_task"
                | "duplicate_reference"
                | "cross_project_same_title"
                | "missing_artifact"
                | "missing_task"
                | "task_unknown_goal"
                | "task_unknown_project"
                | "task_unknown_key_result"
                | "task_project_mismatch"
                | "project_unknown_goal"
                | "key_result_unknown_project"
        ) {
            return Err(malformed());
        }
        required_str(exception, "identity")?;
        required_str(exception, "message")?;
        validate_nullable_str(exception, "taskId")?;
        validate_nullable_str(exception, "artifactId")?;
        validate_nullable_str(exception, "projectId")?;
        validate_nullable_str(exception, "title")?;
        validate_nullable_u64(exception, "occurrences")?;
        string_array(exception, "identities")?;
    }
    let counts = as_object(required(map, "counts")?)?;
    for key in [
        "goals",
        "projects",
        "keyResults",
        "acceptanceItems",
        "tasks",
        "artifacts",
        "unassigned",
        "uniqueAssociations",
        "duplicateReferences",
    ] {
        required_u64(counts, key)?;
    }
    Ok(())
}

fn validate_operating_view_response(value: &Value) -> Result<(), PaError> {
    let map = as_object(value)?;
    if required_str(map, "schema")? != "pa-operating-view/v1" {
        return Err(malformed());
    }
    validate_operating_origin(map, "origin")?;
    validate_operating_home(required(map, "home")?)?;
    validate_operating_tree(required(map, "tree")?)?;
    Ok(())
}

fn days_in_calendar_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Strict RFC3339 timestamp parser returning UTC epoch milliseconds.
///
/// Rejects invalid calendar dates (e.g. `2026-02-30`) and offsets outside
/// `±23:59`; this is stricter than [`is_valid_timestamp`] and mirrors the PA
/// `parseStrictTimestampMillis` contract used by the decision inbox.
fn parse_strict_timestamp_millis(value: &str) -> Option<i64> {
    if !value.is_ascii() {
        return None;
    }
    let bytes = value.as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    for range in [0..4, 5..7, 8..10, 11..13, 14..16, 17..19] {
        if !bytes[range].iter().all(u8::is_ascii_digit) {
            return None;
        }
    }
    let year = value[0..4].parse::<i64>().ok()?;
    let month = value[5..7].parse::<i64>().ok()?;
    let day = value[8..10].parse::<i64>().ok()?;
    let hour = value[11..13].parse::<i64>().ok()?;
    let minute = value[14..16].parse::<i64>().ok()?;
    let second = value[17..19].parse::<i64>().ok()?;
    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_calendar_month(year, month)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let mut rest = &value[19..];
    let mut millis = 0i64;
    if let Some(fraction) = rest.strip_prefix('.') {
        let digits = fraction.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 || digits > 3 {
            return None;
        }
        let parsed = fraction[..digits].parse::<i64>().ok()?;
        millis = parsed * 10i64.pow(3 - digits as u32);
        rest = &fraction[digits..];
    }
    let offset_ms = if rest == "Z" {
        0i64
    } else {
        if rest.len() != 6 {
            return None;
        }
        let offset = rest.as_bytes();
        if (offset[0] != b'+' && offset[0] != b'-') || offset[3] != b':' {
            return None;
        }
        if !offset[1].is_ascii_digit()
            || !offset[2].is_ascii_digit()
            || !offset[4].is_ascii_digit()
            || !offset[5].is_ascii_digit()
        {
            return None;
        }
        let hours = rest[1..3].parse::<i64>().ok()?;
        let minutes = rest[4..6].parse::<i64>().ok()?;
        if hours > 23 || minutes > 59 {
            return None;
        }
        let sign = if offset[0] == b'+' { 1 } else { -1 };
        sign * (hours * 60 + minutes) * 60_000
    };
    let days = days_from_civil(year, month, day);
    let seconds = days * 86_400 + hour * 3_600 + minute * 60 + second;
    Some(seconds * 1_000 + millis - offset_ms)
}

/// Strict RFC3339 timestamp check (UTC `Z` or `±HH:MM`, 1-3 fractional digits).
fn is_valid_timestamp(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() < 20 {
        return false;
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return false;
    }
    for range in [0..4, 5..7, 8..10, 11..13, 14..16, 17..19] {
        if !bytes[range].iter().all(u8::is_ascii_digit) {
            return false;
        }
    }
    let number = |range: std::ops::Range<usize>| -> u32 {
        value[range]
            .parse::<u32>()
            .expect("ascii digits checked above")
    };
    let month = number(5..7);
    let day = number(8..10);
    let hour = number(11..13);
    let minute = number(14..16);
    let second = number(17..19);
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return false;
    }
    let mut rest = &value[19..];
    if let Some(fraction) = rest.strip_prefix('.') {
        let digits = fraction.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 || digits > 3 {
            return false;
        }
        rest = &fraction[digits..];
    }
    if rest == "Z" {
        return true;
    }
    if rest.len() != 6 {
        return false;
    }
    let offset = rest.as_bytes();
    if (offset[0] != b'+' && offset[0] != b'-') || offset[3] != b':' {
        return false;
    }
    if !offset[1].is_ascii_digit()
        || !offset[2].is_ascii_digit()
        || !offset[4].is_ascii_digit()
        || !offset[5].is_ascii_digit()
    {
        return false;
    }
    let hours = rest[1..3].parse::<u32>().unwrap_or(99);
    let minutes = rest[4..6].parse::<u32>().unwrap_or(99);
    hours <= 23 && minutes <= 59
}

fn validate_timestamp_field(map: &Map<String, Value>, key: &str) -> Result<(), PaError> {
    if !is_valid_timestamp(&required_str(map, key)?) {
        return Err(malformed());
    }
    Ok(())
}

fn validate_nullable_timestamp_field(map: &Map<String, Value>, key: &str) -> Result<(), PaError> {
    match required(map, key)? {
        Value::Null => Ok(()),
        Value::String(text) if is_valid_timestamp(text) => Ok(()),
        _ => Err(malformed()),
    }
}

fn nullable_positive_u64(map: &Map<String, Value>, key: &str) -> Result<Option<u64>, PaError> {
    match required(map, key)? {
        Value::Null => Ok(None),
        value => match value.as_u64() {
            Some(number) if number >= 1 => Ok(Some(number)),
            _ => Err(malformed()),
        },
    }
}

fn validate_positive_u64(map: &Map<String, Value>, key: &str) -> Result<u64, PaError> {
    match required_u64(map, key)? {
        number if number >= 1 => Ok(number),
        _ => Err(malformed()),
    }
}

fn validate_adjustment_origin(map: &Map<String, Value>, key: &str) -> Result<(), PaError> {
    match required_str(map, key)?.as_str() {
        "synthetic" | "real" | "unknown" => Ok(()),
        _ => Err(malformed()),
    }
}

fn validate_adjustment_goal_fields(value: &Value) -> Result<(), PaError> {
    let map = as_object(value)?;
    if !["title", "owner", "acceptance", "priority", "constraints"]
        .iter()
        .all(|key| map.contains_key(*key))
    {
        return Err(malformed());
    }
    for key in map.keys() {
        if ![
            "title",
            "owner",
            "acceptance",
            "priority",
            "constraints",
            "priorityNote",
        ]
        .contains(&key.as_str())
        {
            return Err(malformed());
        }
    }
    required_str(map, "title")?;
    required_key(map, "owner")?;
    required_str(map, "acceptance")?;
    required_i64(map, "priority")?;
    string_array(map, "constraints")?;
    match map.get("priorityNote") {
        None | Some(Value::Null) | Some(Value::String(_)) => {}
        _ => return Err(malformed()),
    }
    Ok(())
}

fn validate_adjustment_delivery_receipt(value: &Value) -> Result<(), PaError> {
    let map = as_object(value)?;
    required_key(map, "id")?;
    required_key(map, "recipient")?;
    validate_timestamp_field(map, "deliveredAt")?;
    required_key(map, "sourceRef")?;
    validate_adjustment_origin(map, "origin")?;
    Ok(())
}

struct AdjustmentOrderUpdate {
    changed_fields: Vec<String>,
    before_revision: Option<u64>,
    after_revision: Option<u64>,
}

fn adjustment_order_update_changed_fields(
    before: &Map<String, Value>,
    after: &Map<String, Value>,
) -> Vec<String> {
    let constraints = |map: &Map<String, Value>| -> Vec<String> {
        map.get("constraints")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default()
    };
    let mut changed = Vec::new();
    let before_constraints = constraints(before);
    let after_constraints = constraints(after);
    let constraints_changed = after_constraints
        .iter()
        .any(|item| !before_constraints.contains(item))
        || before_constraints
            .iter()
            .any(|item| !after_constraints.contains(item));
    if constraints_changed {
        changed.push("constraints".to_owned());
    }
    let note = |map: &Map<String, Value>| -> Option<String> {
        match map.get("priorityNote") {
            Some(Value::String(text)) => Some(text.clone()),
            _ => None,
        }
    };
    if note(before) != note(after) {
        changed.push("priorityNote".to_owned());
    }
    for key in ["title", "owner", "acceptance"] {
        if before.get(key).and_then(Value::as_str) != after.get(key).and_then(Value::as_str) {
            changed.push(key.to_owned());
        }
    }
    if before.get("priority").and_then(Value::as_i64)
        != after.get("priority").and_then(Value::as_i64)
    {
        changed.push("priority".to_owned());
    }
    changed
}

fn validate_adjustment_order_update(value: &Value) -> Result<AdjustmentOrderUpdate, PaError> {
    let map = as_object(value)?;
    required_key(map, "id")?;
    let before_value = required(map, "before")?;
    validate_adjustment_goal_fields(before_value)?;
    let before = as_object(before_value)?;
    let after_value = required(map, "after")?;
    validate_adjustment_goal_fields(after_value)?;
    let after = as_object(after_value)?;
    let changed = string_array(map, "changedFields")?;
    // `changedFields` is the PA's derived diff, not a free-form claim: it must
    // equal the recomputed diff in the same canonical field order.
    if changed != adjustment_order_update_changed_fields(before, after) {
        return Err(malformed());
    }
    validate_timestamp_field(map, "updatedAt")?;
    required_key(map, "decider")?;
    required_key(map, "sourceRef")?;
    let before_revision = nullable_positive_u64(map, "beforeRevision")?;
    let after_revision = nullable_positive_u64(map, "afterRevision")?;
    validate_adjustment_origin(map, "origin")?;
    Ok(AdjustmentOrderUpdate {
        changed_fields: changed,
        before_revision,
        after_revision,
    })
}

fn validate_adjustment_execution_receipt(value: &Value) -> Result<String, PaError> {
    let map = as_object(value)?;
    required_key(map, "id")?;
    required_key(map, "taskId")?;
    validate_nullable_str(map, "taskTitle")?;
    required_key(map, "owner")?;
    required_str(map, "plan")?;
    let status = required_str(map, "status")?;
    if !matches!(status.as_str(), "assigned" | "accepted" | "started") {
        return Err(malformed());
    }
    match required(map, "acceptedAt")? {
        Value::Null => {
            if status != "assigned" {
                return Err(malformed());
            }
        }
        Value::String(text) => {
            if status == "assigned" || !is_valid_timestamp(text) {
                return Err(malformed());
            }
        }
        _ => return Err(malformed()),
    }
    required_key(map, "sourceRef")?;
    validate_adjustment_origin(map, "origin")?;
    Ok(status)
}

fn adjustment_stage_allows_reason(stage: &str, state: &str, reason: &str) -> bool {
    match state {
        "pending_sync" => match stage {
            "delivery" => matches!(
                reason,
                "write_interface_unavailable"
                    | "write_interface_unknown"
                    | "delivery_receipt_missing"
            ),
            "order_update" => matches!(
                reason,
                "write_interface_unavailable"
                    | "write_interface_unknown"
                    | "order_update_receipt_missing"
            ),
            "execution" => matches!(
                reason,
                "write_interface_unavailable"
                    | "write_interface_unknown"
                    | "execution_receipt_missing"
                    | "execution_acceptance_missing"
            ),
            _ => false,
        },
        "error" => match stage {
            "delivery" => matches!(reason, "recipient_not_owner" | "goal_mismatch"),
            "order_update" => matches!(
                reason,
                "goal_mismatch" | "order_update_no_change" | "order_update_revision_mismatch"
            ),
            "execution" => matches!(
                reason,
                "goal_mismatch"
                    | "task_not_found"
                    | "task_owner_mismatch"
                    | "task_goal_mismatch"
                    | "execution_receipt_invalid"
            ),
            _ => false,
        },
        _ => false,
    }
}

fn missing_receipt_reason(stage: &str) -> &'static str {
    match stage {
        "delivery" => "delivery_receipt_missing",
        "order_update" => "order_update_receipt_missing",
        _ => "execution_receipt_missing",
    }
}

/// Validates one stage and returns `(state, reason, has_evidence)`.
fn validate_adjustment_stage(
    value: &Value,
    stage: &str,
    interface_state: &str,
    revisions: Option<(&str, u64, u64)>,
) -> Result<(String, Option<String>, bool), PaError> {
    let map = as_object(value)?;
    let state = required_str(map, "state")?;
    if !matches!(
        state.as_str(),
        "verified" | "pending_sync" | "unknown" | "error"
    ) {
        return Err(malformed());
    }
    let verified = required_bool(map, "verified")?;
    if verified != (state == "verified") {
        return Err(malformed());
    }
    let reason = match required(map, "reason")? {
        Value::Null => None,
        Value::String(text) => Some(text.clone()),
        _ => return Err(malformed()),
    };
    let evidence_key = if stage == "order_update" {
        "update"
    } else {
        "receipt"
    };
    let evidence = required(map, evidence_key)?;
    let has_evidence = !evidence.is_null();
    match state.as_str() {
        "verified" => {
            if reason.is_some() || !has_evidence {
                return Err(malformed());
            }
        }
        "pending_sync" => {
            let pending_reason = reason.as_deref().ok_or_else(malformed)?;
            if !adjustment_stage_allows_reason(stage, "pending_sync", pending_reason) {
                return Err(malformed());
            }
            let acceptance_pending =
                stage == "execution" && pending_reason == "execution_acceptance_missing";
            if has_evidence != acceptance_pending {
                return Err(malformed());
            }
            if !has_evidence {
                let expected = match interface_state {
                    "unavailable" => "write_interface_unavailable",
                    "unknown" => "write_interface_unknown",
                    "available" => missing_receipt_reason(stage),
                    _ => return Err(malformed()),
                };
                if pending_reason != expected {
                    return Err(malformed());
                }
            }
        }
        "error" => {
            let error_reason = reason.as_deref().ok_or_else(malformed)?;
            if !adjustment_stage_allows_reason(stage, "error", error_reason) || !has_evidence {
                return Err(malformed());
            }
        }
        "unknown" => {
            if reason.is_some() || has_evidence {
                return Err(malformed());
            }
        }
        _ => unreachable!(),
    }
    if has_evidence {
        let evidence_map = as_object(evidence)?;
        match stage {
            "delivery" => validate_adjustment_delivery_receipt(evidence)?,
            "order_update" => {
                let update = validate_adjustment_order_update(evidence)?;
                if state == "verified" {
                    let (confirmation_kind, base_revision, result_revision) =
                        revisions.ok_or_else(malformed)?;
                    let revisions_match = match (update.before_revision, update.after_revision) {
                        (Some(before), Some(after)) => {
                            before < after && before == base_revision && after == result_revision
                        }
                        _ => false,
                    };
                    if update.changed_fields.is_empty()
                        || confirmation_kind != "recorded"
                        || !revisions_match
                    {
                        return Err(malformed());
                    }
                }
                if reason.as_deref() == Some("order_update_no_change") {
                    let (confirmation_kind, _, _) = revisions.ok_or_else(malformed)?;
                    if confirmation_kind == "recorded" && !update.changed_fields.is_empty() {
                        return Err(malformed());
                    }
                }
            }
            "execution" => {
                let status = validate_adjustment_execution_receipt(evidence)?;
                if state == "verified" && status == "assigned" {
                    return Err(malformed());
                }
                if reason.as_deref() == Some("execution_acceptance_missing") && status != "assigned"
                {
                    return Err(malformed());
                }
            }
            _ => return Err(malformed()),
        }
        if required_str(evidence_map, "origin")?.is_empty() {
            return Err(malformed());
        }
    }
    Ok((state, reason, has_evidence))
}

fn validate_adjustment_write_interface(value: &Value) -> Result<(String, String), PaError> {
    let map = as_object(value)?;
    let channel = required_str(map, "channel")?;
    if !matches!(channel.as_str(), "delivery" | "order_update" | "execution") {
        return Err(malformed());
    }
    let state = required_str(map, "state")?;
    if !matches!(state.as_str(), "available" | "unavailable" | "unknown") {
        return Err(malformed());
    }
    match required(map, "available")? {
        Value::Null => {
            if state != "unknown" {
                return Err(malformed());
            }
        }
        Value::Bool(flag) => {
            let flag = *flag;
            if (state == "available" && !flag)
                || (state == "unavailable" && flag)
                || state == "unknown"
            {
                return Err(malformed());
            }
        }
        _ => return Err(malformed()),
    }
    validate_nullable_str(map, "reason")?;
    validate_nullable_timestamp_field(map, "checkedAt")?;
    match required(map, "sourceRef")? {
        Value::Null => {
            if state != "unknown" {
                return Err(malformed());
            }
        }
        Value::String(text) => {
            if !is_valid_key(text) || state == "unknown" {
                return Err(malformed());
            }
        }
        _ => return Err(malformed()),
    }
    let origin = required_str(map, "origin")?;
    if state == "unknown" {
        if origin != "unknown" {
            return Err(malformed());
        }
        if !matches!(required(map, "reason")?, Value::Null)
            || !matches!(required(map, "checkedAt")?, Value::Null)
            || !matches!(required(map, "sourceRef")?, Value::Null)
        {
            return Err(malformed());
        }
    } else {
        if !matches!(origin.as_str(), "synthetic" | "real") {
            return Err(malformed());
        }
        if !matches!(required(map, "checkedAt")?, Value::String(_))
            || !matches!(required(map, "sourceRef")?, Value::String(_))
        {
            return Err(malformed());
        }
    }
    Ok((channel, state))
}

fn validate_adjustment_execution_response(value: &Value) -> Result<(), PaError> {
    let map = as_object(value)?;
    if required_str(map, "schema")? != "pa-adjustment-execution/v1" {
        return Err(malformed());
    }
    validate_operating_origin(map, "origin")?;

    let write_interfaces = required_array(map, "writeInterface")?;
    if write_interfaces.len() != 3 {
        return Err(malformed());
    }
    let mut interface_states = Vec::new();
    for entry in write_interfaces {
        let (channel, state) = validate_adjustment_write_interface(entry)?;
        if interface_states
            .iter()
            .any(|(existing, _)| existing == &channel)
        {
            return Err(malformed());
        }
        interface_states.push((channel, state));
    }
    let interface_state = |channel: &str| -> Result<String, PaError> {
        interface_states
            .iter()
            .find(|(name, _)| name == channel)
            .map(|(_, state)| state.clone())
            .ok_or_else(malformed)
    };

    let items = required_array(map, "items")?;
    let mut delivered_count = 0u64;
    let mut updated_count = 0u64;
    let mut execution_count = 0u64;
    let mut pending_count = 0u64;
    for item in items {
        let item_map = as_object(item)?;
        required_key(item_map, "adjustmentId")?;
        required_key(item_map, "goalId")?;
        validate_nullable_str(item_map, "goalTitle")?;
        required_key(item_map, "decider")?;
        validate_timestamp_field(item_map, "decidedAt")?;
        let confirmation_kind = required_str(item_map, "confirmationKind")?;
        if !matches!(confirmation_kind.as_str(), "recorded" | "unchanged") {
            return Err(malformed());
        }
        let base_revision = validate_positive_u64(item_map, "baseRevision")?;
        let result_revision = validate_positive_u64(item_map, "resultRevision")?;
        if confirmation_kind == "unchanged" {
            if result_revision != base_revision {
                return Err(malformed());
            }
        } else if result_revision <= base_revision {
            return Err(malformed());
        }
        validate_operating_origin(item_map, "origin")?;

        let item_revisions = Some((confirmation_kind.as_str(), base_revision, result_revision));
        let delivered = validate_adjustment_stage(
            required(item_map, "delivered")?,
            "delivery",
            &interface_state("delivery")?,
            item_revisions,
        )?;
        let order_updated = validate_adjustment_stage(
            required(item_map, "orderUpdated")?,
            "order_update",
            &interface_state("order_update")?,
            item_revisions,
        )?;
        let execution = validate_adjustment_stage(
            required(item_map, "execution")?,
            "execution",
            &interface_state("execution")?,
            item_revisions,
        )?;

        let pending_sync = as_object(required(item_map, "pendingSync")?)?;
        let pending = required_bool(pending_sync, "pending")?;
        let reasons = string_array(pending_sync, "reasons")?;
        let mut expected_reasons: Vec<String> = Vec::new();
        for (state, reason, _) in [&delivered, &order_updated, &execution] {
            if state == "pending_sync" {
                let reason = reason.as_ref().ok_or_else(malformed)?.clone();
                if !expected_reasons.contains(&reason) {
                    expected_reasons.push(reason);
                }
            }
        }
        if pending != !expected_reasons.is_empty() || reasons != expected_reasons {
            return Err(malformed());
        }
        if reasons.iter().any(|reason| {
            !matches!(
                reason.as_str(),
                "write_interface_unavailable"
                    | "write_interface_unknown"
                    | "delivery_receipt_missing"
                    | "order_update_receipt_missing"
                    | "execution_receipt_missing"
                    | "execution_acceptance_missing"
            )
        }) {
            return Err(malformed());
        }

        if delivered.0 == "verified" {
            delivered_count += 1;
        }
        if order_updated.0 == "verified" {
            updated_count += 1;
        }
        if execution.0 == "verified" {
            execution_count += 1;
        }
        if pending {
            pending_count += 1;
        }
    }

    let counts = as_object(required(map, "counts")?)?;
    if required_u64(counts, "adjustments")? != items.len() as u64
        || required_u64(counts, "delivered")? != delivered_count
        || required_u64(counts, "orderUpdated")? != updated_count
        || required_u64(counts, "executionVerified")? != execution_count
        || required_u64(counts, "pendingSync")? != pending_count
    {
        return Err(malformed());
    }

    for exception in required_array(map, "exceptions")? {
        let exception = as_object(exception)?;
        if !matches!(
            required_str(exception, "kind")?.as_str(),
            "unknown_adjustment"
                | "recipient_not_owner"
                | "goal_mismatch"
                | "order_update_no_change"
                | "order_update_revision_mismatch"
                | "task_not_found"
                | "task_owner_mismatch"
                | "task_goal_mismatch"
                | "execution_receipt_invalid"
        ) {
            return Err(malformed());
        }
        if required_str(exception, "identity")?.is_empty()
            || required_str(exception, "message")?.is_empty()
        {
            return Err(malformed());
        }
        validate_nullable_str(exception, "adjustmentId")?;
        validate_nullable_str(exception, "receiptId")?;
    }
    Ok(())
}

fn require_keys_exact(map: &Map<String, Value>, expected: &[&str]) -> Result<(), PaError> {
    if map.len() != expected.len() || !expected.iter().all(|key| map.contains_key(*key)) {
        return Err(malformed());
    }
    Ok(())
}

fn is_hex64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn is_safe_artifact_locator(value: &str) -> bool {
    if value.is_empty() || value.encode_utf16().count() > 512 {
        return false;
    }
    if let Some(rest) = value.strip_prefix("synthetic://") {
        if rest.is_empty() || rest.contains("..") {
            return false;
        }
        let mut chars = rest.chars();
        match chars.next() {
            Some(first) if first.is_ascii_alphanumeric() => {}
            _ => return false,
        }
        return chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | '-'));
    }
    if value.contains('\\') || value.starts_with('/') || value.contains(':') {
        return false;
    }
    if value.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    if value
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return false;
    }
    let mut chars = value.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | '-'))
}

fn validate_acceptance_origin(map: &Map<String, Value>, key: &str) -> Result<(), PaError> {
    match required_str(map, key)?.as_str() {
        "synthetic" | "real" | "unknown" => Ok(()),
        _ => Err(malformed()),
    }
}

fn validate_delivery_artifact(value: &Value) -> Result<bool, PaError> {
    let map = as_object(value)?;
    require_keys_exact(
        map,
        &[
            "ref", "kind", "summary", "openable", "openMode", "reason", "readOnly",
        ],
    )?;
    let artifact_ref = required_str(map, "ref")?;
    let kind = required_str(map, "kind")?;
    let summary = required_str(map, "summary")?;
    let openable = required_bool(map, "openable")?;
    let mode = required_str(map, "openMode")?;
    let reason = required(map, "reason")?;
    if !required_bool(map, "readOnly")? {
        return Err(malformed());
    }
    let safe = is_safe_artifact_locator(&artifact_ref);
    let is_synthetic = artifact_ref.starts_with("synthetic://");
    let has_metadata = !kind.trim().is_empty() && !summary.trim().is_empty();
    if openable {
        // Only a relative locator verified inside the fixed allowlisted root
        // (`<PA_HOME>/deliveries`) may be openable. Synthetic locators are not
        // materialized files and can never masquerade as reachable.
        if !safe
            || is_synthetic
            || !has_metadata
            || mode != "read_only_locator"
            || !reason.is_null()
        {
            return Err(malformed());
        }
        return Ok(true);
    }
    let reason_text = match reason {
        Value::String(text) => text.as_str(),
        _ => return Err(malformed()),
    };
    match reason_text {
        "unsafe_artifact_locator" => {
            if mode != "unavailable" || safe {
                return Err(malformed());
            }
        }
        "missing_artifact_metadata" => {
            if mode != "unavailable" || !safe || has_metadata {
                return Err(malformed());
            }
        }
        "synthetic_artifact_not_materialized" => {
            if mode != "synthetic_preview" || !safe || !is_synthetic || !has_metadata {
                return Err(malformed());
            }
        }
        "artifact_out_of_root" | "artifact_unreachable" => {
            if mode != "unavailable" || !safe || is_synthetic || !has_metadata {
                return Err(malformed());
            }
        }
        _ => return Err(malformed()),
    }
    Ok(false)
}

/// Mirrors the PA evidence-item derivation for the three mandatory evidence
/// items so forged responses cannot disagree with their `evidence` fields.
fn expected_evidence_result(status: &str, kind: &str, only_screenshot: bool) -> &'static str {
    if kind == "real_device" && only_screenshot {
        return "pending_verification";
    }
    match status {
        "passed" => "passed",
        "failed" if kind == "dev_complete" => "pending_verification",
        "failed" => "failed",
        _ => "pending_verification",
    }
}

struct DeliveryItemCheck {
    id: String,
    result: String,
    evidence_kind: String,
    source: String,
}

fn validate_delivery_item(value: &Value) -> Result<DeliveryItemCheck, PaError> {
    let map = as_object(value)?;
    require_keys_exact(
        map,
        &[
            "id",
            "title",
            "result",
            "label",
            "evidenceKind",
            "evidenceOrigin",
            "detail",
            "reason",
            "source",
        ],
    )?;
    let id = required_key(map, "id")?;
    let title = required_str(map, "title")?;
    if title.trim().is_empty() {
        return Err(malformed());
    }
    let result = required_str(map, "result")?;
    let label = required_str(map, "label")?;
    let expected_label = match result.as_str() {
        "passed" => "通过",
        "failed" => "未通过",
        "pending_verification" => "待验证",
        "pending_user" => "待用户",
        "platform_limited_justified" => "有依据的平台受限",
        _ => return Err(malformed()),
    };
    if label != expected_label {
        return Err(malformed());
    }
    let kind = required_str(map, "evidenceKind")?;
    if !matches!(
        kind.as_str(),
        "dev_complete"
            | "offline_test"
            | "real_device"
            | "screenshot"
            | "manual"
            | "platform_limit"
            | "none"
    ) {
        return Err(malformed());
    }
    validate_acceptance_origin(map, "evidenceOrigin")?;
    validate_nullable_str(map, "detail")?;
    match required(map, "reason")? {
        Value::Null => {}
        Value::String(reason)
            if matches!(
                reason.as_str(),
                "screenshot_not_real_run"
                    | "manual_requires_user"
                    | "evidence_missing"
                    | "platform_limit_unjustified"
                    | "criterion_missing"
            ) => {}
        _ => return Err(malformed()),
    }
    let source = required_str(map, "source")?;
    if !matches!(source.as_str(), "evidence" | "criterion") {
        return Err(malformed());
    }
    // Fail-closed invariants: non-machine evidence can never be `passed`.
    if result == "passed"
        && matches!(
            kind.as_str(),
            "screenshot" | "manual" | "none" | "platform_limit"
        )
    {
        return Err(malformed());
    }
    if result == "platform_limited_justified" {
        let justified = matches!(
            map.get("detail"),
            Some(Value::String(text)) if !text.trim().is_empty()
        );
        if !justified {
            return Err(malformed());
        }
    }
    Ok(DeliveryItemCheck {
        id,
        result,
        evidence_kind: kind,
        source,
    })
}

fn validate_delivery_tool_evidence(value: &Value) -> Result<(u64, u64, u64), PaError> {
    let map = as_object(value)?;
    require_keys_exact(
        map,
        &["role", "countedAsProductAcceptance", "note", "receipts"],
    )?;
    if required_str(map, "role")? != "tool_evidence" {
        return Err(malformed());
    }
    if required_bool(map, "countedAsProductAcceptance")? {
        return Err(malformed());
    }
    if required_str(map, "note")?.trim().is_empty() {
        return Err(malformed());
    }
    let receipts = required_array(map, "receipts")?;
    let mut valid_count = 0u64;
    let mut invalid_count = 0u64;
    for receipt in receipts {
        let receipt = as_object(receipt)?;
        require_keys_exact(
            receipt,
            &[
                "id",
                "receiptId",
                "isolation",
                "trials",
                "valid",
                "errors",
                "summary",
                "graderIndependent",
                "manifestSha256",
                "countedAsProductAcceptance",
                "recordedAt",
            ],
        )?;
        required_key(receipt, "id")?;
        validate_nullable_str(receipt, "receiptId")?;
        match required_str(receipt, "isolation")?.as_str() {
            "synthetic" | "real" | "unknown" => {}
            _ => return Err(malformed()),
        }
        nullable_positive_u64(receipt, "trials")?;
        let valid = required_bool(receipt, "valid")?;
        let errors = string_array(receipt, "errors")?;
        if valid && !errors.is_empty() {
            return Err(malformed());
        }
        if !valid && errors.is_empty() {
            return Err(malformed());
        }
        if valid {
            valid_count += 1;
        } else {
            invalid_count += 1;
        }
        match required(receipt, "summary")? {
            Value::Null => {}
            Value::Object(summary) => {
                require_keys_exact(
                    summary,
                    &[
                        "total",
                        "passed",
                        "failed",
                        "timeout",
                        "rollback",
                        "error",
                        "denominator",
                    ],
                )?;
                let total = required_u64(summary, "total")?;
                let counted = required_u64(summary, "passed")?
                    + required_u64(summary, "failed")?
                    + required_u64(summary, "timeout")?
                    + required_u64(summary, "rollback")?
                    + required_u64(summary, "error")?;
                required_u64(summary, "denominator")?;
                if total != counted {
                    return Err(malformed());
                }
            }
            _ => return Err(malformed()),
        }
        validate_nullable_bool(receipt, "graderIndependent")?;
        match required(receipt, "manifestSha256")? {
            Value::Null => {}
            Value::String(digest) if is_hex64(digest) => {}
            _ => return Err(malformed()),
        }
        if required_bool(receipt, "countedAsProductAcceptance")? {
            return Err(malformed());
        }
        validate_timestamp_field(receipt, "recordedAt")?;
    }
    Ok((receipts.len() as u64, valid_count, invalid_count))
}

fn validate_delivery_acceptance_response(value: &Value) -> Result<(), PaError> {
    let map = as_object(value)?;
    require_keys_exact(
        map,
        &[
            "schema",
            "origin",
            "deliverables",
            "counts",
            "toolEvidence",
            "exceptions",
        ],
    )?;
    if required_str(map, "schema")? != "pa-delivery-acceptance/v1" {
        return Err(malformed());
    }
    validate_operating_origin(map, "origin")?;
    let deliverables = required_array(map, "deliverables")?;

    let mut passed_deliverables = 0u64;
    let mut rejected_deliverables = 0u64;
    let mut pending_deliverables = 0u64;
    let mut total_items = 0u64;
    let mut passed_items = 0u64;
    let mut failed_items = 0u64;
    let mut pending_verification_items = 0u64;
    let mut pending_user_items = 0u64;
    let mut platform_limited_items = 0u64;

    for deliverable in deliverables {
        let item = as_object(deliverable)?;
        require_keys_exact(
            item,
            &[
                "id",
                "title",
                "owner",
                "goalId",
                "origin",
                "artifact",
                "verdict",
                "verdictLabel",
                "missingItems",
                "items",
                "technical",
                "aesthetic",
                "evidence",
                "recordedAt",
            ],
        )?;
        required_key(item, "id")?;
        if required_str(item, "title")?.trim().is_empty() {
            return Err(malformed());
        }
        required_key(item, "owner")?;
        validate_nullable_str(item, "goalId")?;
        validate_acceptance_origin(item, "origin")?;
        validate_timestamp_field(item, "recordedAt")?;
        let artifact_openable = validate_delivery_artifact(required(item, "artifact")?)?;

        let verdict = required_str(item, "verdict")?;
        let verdict_label = required_str(item, "verdictLabel")?;
        let expected_verdict_label = match verdict.as_str() {
            "passed" => "通过",
            "rejected" => "退回缺项（未通过）",
            "pending_verification" => "待验证",
            _ => return Err(malformed()),
        };
        if verdict_label != expected_verdict_label {
            return Err(malformed());
        }

        let evidence = as_object(required(item, "evidence")?)?;
        require_keys_exact(
            evidence,
            &[
                "devComplete",
                "offlineTests",
                "realDeviceVerification",
                "onlyScreenshot",
            ],
        )?;
        let mut statuses: [String; 3] = [String::new(), String::new(), String::new()];
        for (slot, key) in
            statuses
                .iter_mut()
                .zip(["devComplete", "offlineTests", "realDeviceVerification"])
        {
            let status = required_str(evidence, key)?;
            if !matches!(status.as_str(), "passed" | "failed" | "unknown") {
                return Err(malformed());
            }
            *slot = status;
        }
        let only_screenshot = required_bool(evidence, "onlyScreenshot")?;
        if only_screenshot && verdict == "passed" {
            return Err(malformed());
        }

        let items = required_array(item, "items")?;
        if items.is_empty() {
            return Err(malformed());
        }
        let mut failed_item_ids: Vec<String> = Vec::new();
        let mut pending_item_count = 0u64;
        // Cross-checked evidence items keyed by id: (result, evidenceKind).
        let mut evidence_items: HashMap<String, (String, String)> = HashMap::new();
        for entry in items {
            let checked = validate_delivery_item(entry)?;
            total_items += 1;
            match checked.result.as_str() {
                "passed" => passed_items += 1,
                "failed" => {
                    failed_items += 1;
                    failed_item_ids.push(checked.id.clone());
                }
                "pending_verification" => {
                    pending_verification_items += 1;
                    pending_item_count += 1;
                }
                "pending_user" => {
                    pending_user_items += 1;
                    pending_item_count += 1;
                }
                "platform_limited_justified" => platform_limited_items += 1,
                _ => return Err(malformed()),
            }
            if checked.source == "evidence"
                && matches!(
                    checked.id.as_str(),
                    "dev_complete" | "offline_test" | "real_device"
                )
                && evidence_items
                    .insert(
                        checked.id.clone(),
                        (checked.result.clone(), checked.evidence_kind.clone()),
                    )
                    .is_some()
            {
                return Err(malformed());
            }
        }
        // P2-1(c): the three mandatory evidence items must be present.
        let (dev_result, dev_kind) = evidence_items.get("dev_complete").ok_or_else(malformed)?;
        let (offline_result, offline_kind) =
            evidence_items.get("offline_test").ok_or_else(malformed)?;
        let (real_result, real_kind) = evidence_items.get("real_device").ok_or_else(malformed)?;
        // P2-1(b): evidence fields must match the corresponding evidence items.
        if *dev_result != expected_evidence_result(&statuses[0], "dev_complete", only_screenshot)
            || dev_kind.as_str() != "dev_complete"
            || *offline_result
                != expected_evidence_result(&statuses[1], "offline_test", only_screenshot)
            || offline_kind.as_str() != "offline_test"
            || *real_result
                != expected_evidence_result(&statuses[2], "real_device", only_screenshot)
            || real_kind.as_str()
                != if only_screenshot {
                    "screenshot"
                } else {
                    "real_device"
                }
        {
            return Err(malformed());
        }
        // P2-1(a): screenshot-only evidence can never mark real_device passed.
        if only_screenshot && real_result.as_str() == "passed" {
            return Err(malformed());
        }

        let missing = required_array(item, "missingItems")?;
        if missing.len() != failed_item_ids.len() {
            return Err(malformed());
        }
        for (entry, expected_id) in missing.iter().zip(failed_item_ids.iter()) {
            let entry = as_object(entry)?;
            require_keys_exact(entry, &["itemId", "title", "detail"])?;
            if required_key(entry, "itemId")? != *expected_id {
                return Err(malformed());
            }
            if required_str(entry, "title")?.trim().is_empty() {
                return Err(malformed());
            }
            validate_nullable_str(entry, "detail")?;
        }

        match verdict.as_str() {
            "rejected" => {
                if failed_item_ids.is_empty() || missing.is_empty() {
                    return Err(malformed());
                }
                rejected_deliverables += 1;
            }
            "passed" => {
                if !failed_item_ids.is_empty()
                    || pending_item_count != 0
                    || !missing.is_empty()
                    || !artifact_openable
                {
                    return Err(malformed());
                }
                passed_deliverables += 1;
            }
            "pending_verification" => {
                if !failed_item_ids.is_empty()
                    || !missing.is_empty()
                    || (pending_item_count == 0 && artifact_openable)
                {
                    return Err(malformed());
                }
                pending_deliverables += 1;
            }
            _ => return Err(malformed()),
        }

        let technical = as_object(required(item, "technical")?)?;
        require_keys_exact(technical, &["verdict", "verdictLabel", "note"])?;
        if required_str(technical, "verdict")? != verdict
            || required_str(technical, "verdictLabel")? != verdict_label
            || required_str(technical, "note")?.trim().is_empty()
        {
            return Err(malformed());
        }
        let aesthetic = as_object(required(item, "aesthetic")?)?;
        require_keys_exact(aesthetic, &["state", "label", "decidedBy", "note"])?;
        if required_str(aesthetic, "state")? != "pending_user"
            || required_str(aesthetic, "label")? != "待用户判断"
            || !required(aesthetic, "decidedBy")?.is_null()
            || required_str(aesthetic, "note")?.trim().is_empty()
        {
            return Err(malformed());
        }
    }

    let counts = as_object(required(map, "counts")?)?;
    require_keys_exact(
        counts,
        &[
            "deliverables",
            "passed",
            "rejected",
            "pendingVerification",
            "items",
            "itemsPassed",
            "itemsFailed",
            "itemsPendingVerification",
            "itemsPendingUser",
            "itemsPlatformLimited",
            "toolReceipts",
            "toolReceiptsValid",
            "toolReceiptsInvalid",
        ],
    )?;
    if required_u64(counts, "deliverables")? != deliverables.len() as u64
        || required_u64(counts, "passed")? != passed_deliverables
        || required_u64(counts, "rejected")? != rejected_deliverables
        || required_u64(counts, "pendingVerification")? != pending_deliverables
        || required_u64(counts, "items")? != total_items
        || required_u64(counts, "itemsPassed")? != passed_items
        || required_u64(counts, "itemsFailed")? != failed_items
        || required_u64(counts, "itemsPendingVerification")? != pending_verification_items
        || required_u64(counts, "itemsPendingUser")? != pending_user_items
        || required_u64(counts, "itemsPlatformLimited")? != platform_limited_items
    {
        return Err(malformed());
    }

    let (tool_receipts, tool_valid, tool_invalid) =
        validate_delivery_tool_evidence(required(map, "toolEvidence")?)?;
    if required_u64(counts, "toolReceipts")? != tool_receipts
        || required_u64(counts, "toolReceiptsValid")? != tool_valid
        || required_u64(counts, "toolReceiptsInvalid")? != tool_invalid
    {
        return Err(malformed());
    }

    for exception in required_array(map, "exceptions")? {
        let exception = as_object(exception)?;
        require_keys_exact(exception, &["kind", "identity", "message"])?;
        if !matches!(
            required_str(exception, "kind")?.as_str(),
            "unknown_deliverable" | "invalid_tool_receipt"
        ) {
            return Err(malformed());
        }
        if required_str(exception, "identity")?.is_empty()
            || required_str(exception, "message")?.is_empty()
        {
            return Err(malformed());
        }
    }
    Ok(())
}

fn is_non_empty_inbox_text(value: &str) -> bool {
    !value.trim().is_empty() && value.encode_utf16().count() <= 8192
}

fn validate_decision_key_array(
    map: &Map<String, Value>,
    key: &str,
    allow_empty: bool,
) -> Result<Vec<String>, PaError> {
    let values = required_array(map, key)?;
    if values.len() > 64 || (!allow_empty && values.is_empty()) {
        return Err(malformed());
    }
    let mut parsed: Vec<String> = Vec::with_capacity(values.len());
    for value in values {
        let text = value.as_str().ok_or_else(malformed)?;
        if !is_valid_key(text) || parsed.iter().any(|existing| existing.as_str() == text) {
            return Err(malformed());
        }
        parsed.push(text.to_owned());
    }
    Ok(parsed)
}

#[derive(Debug, Clone)]
struct DecisionInboxDecisionView {
    id: String,
    project_id: String,
    source: String,
    source_key: String,
    object: String,
    purpose: String,
    scope: Vec<String>,
    environment: String,
    permissions: Vec<String>,
    risk: String,
    expires_ms: Option<i64>,
    conditions: Vec<String>,
    status: String,
    approval_state: String,
    blocked: bool,
}

#[derive(Debug, Clone)]
struct DecisionInboxRequestContext {
    object: String,
    purpose: String,
    scope: Vec<String>,
    environment: String,
    permissions: Vec<String>,
    risk: String,
    conditions_satisfied: Vec<String>,
    requested_ms: i64,
}

fn parse_decision_inbox_decision(value: &Value) -> Result<DecisionInboxDecisionView, PaError> {
    let map = as_object(value)?;
    require_keys_exact(
        map,
        &[
            "id",
            "projectId",
            "source",
            "sourceKey",
            "object",
            "purpose",
            "scope",
            "environment",
            "permissions",
            "risk",
            "expiresAt",
            "conditions",
            "oneTime",
            "status",
            "approvalState",
            "acceptanceState",
            "createdAt",
            "updatedAt",
            "revokedAt",
            "consumedAt",
            "reason",
            "blocked",
            "synthetic",
        ],
    )?;
    let id = required_key(map, "id")?;
    let project_id = required_key(map, "projectId")?;
    let source = required_str(map, "source")?;
    if !matches!(
        source.as_str(),
        "user_explicit" | "long_term_authorization" | "supervisor_delegation" | "rejection"
    ) {
        return Err(malformed());
    }
    let source_key = required_key(map, "sourceKey")?;
    let object = required_key(map, "object")?;
    let purpose = required_key(map, "purpose")?;
    let scope = validate_decision_key_array(map, "scope", false)?;
    let environment = required_str(map, "environment")?;
    if !matches!(environment.as_str(), "local" | "production") {
        return Err(malformed());
    }
    let permissions = validate_decision_key_array(map, "permissions", false)?;
    let risk = required_str(map, "risk")?;
    if !matches!(risk.as_str(), "low" | "medium" | "high") {
        return Err(malformed());
    }
    let expires_ms = match required(map, "expiresAt")? {
        Value::Null => None,
        Value::String(text) => Some(parse_strict_timestamp_millis(text).ok_or_else(malformed)?),
        _ => return Err(malformed()),
    };
    let conditions = validate_decision_key_array(map, "conditions", true)?;
    let one_time = required_bool(map, "oneTime")?;
    let status = required_str(map, "status")?;
    if !matches!(
        status.as_str(),
        "active" | "revoked" | "expired" | "rejected" | "consumed"
    ) {
        return Err(malformed());
    }
    let approval_state = required_str(map, "approvalState")?;
    if !matches!(approval_state.as_str(), "pending" | "approved" | "rejected") {
        return Err(malformed());
    }
    let acceptance_state = required_str(map, "acceptanceState")?;
    if !matches!(
        acceptance_state.as_str(),
        "pending" | "accepted" | "rejected"
    ) {
        return Err(malformed());
    }
    let created_ms =
        parse_strict_timestamp_millis(&required_str(map, "createdAt")?).ok_or_else(malformed)?;
    let updated_ms =
        parse_strict_timestamp_millis(&required_str(map, "updatedAt")?).ok_or_else(malformed)?;
    if updated_ms < created_ms {
        return Err(malformed());
    }
    let revoked_ms = match required(map, "revokedAt")? {
        Value::Null => None,
        Value::String(text) => Some(parse_strict_timestamp_millis(text).ok_or_else(malformed)?),
        _ => return Err(malformed()),
    };
    let consumed_ms = match required(map, "consumedAt")? {
        Value::Null => None,
        Value::String(text) => Some(parse_strict_timestamp_millis(text).ok_or_else(malformed)?),
        _ => return Err(malformed()),
    };
    let reason_present = match required(map, "reason")? {
        Value::Null => false,
        Value::String(text) if is_non_empty_inbox_text(text) => true,
        _ => return Err(malformed()),
    };
    let blocked = required_bool(map, "blocked")?;
    let _synthetic = required_bool(map, "synthetic")?;

    if (source == "rejection") != (status == "rejected") {
        return Err(malformed());
    }
    if (approval_state == "rejected") != (status == "rejected") {
        return Err(malformed());
    }
    if acceptance_state != "pending" && approval_state != "approved" {
        return Err(malformed());
    }
    match status.as_str() {
        "rejected" => {
            if acceptance_state != "pending"
                || revoked_ms.is_some()
                || consumed_ms.is_some()
                || !reason_present
            {
                return Err(malformed());
            }
        }
        "revoked" => {
            let revoked = revoked_ms.ok_or_else(malformed)?;
            if revoked < created_ms
                || revoked > updated_ms
                || consumed_ms.is_some()
                || !reason_present
            {
                return Err(malformed());
            }
        }
        "consumed" => {
            if !one_time || approval_state != "approved" {
                return Err(malformed());
            }
            let consumed = consumed_ms.ok_or_else(malformed)?;
            if consumed < created_ms || consumed > updated_ms || revoked_ms.is_some() {
                return Err(malformed());
            }
        }
        "expired" => {
            let expires = expires_ms.ok_or_else(malformed)?;
            if updated_ms < expires || revoked_ms.is_some() || consumed_ms.is_some() {
                return Err(malformed());
            }
        }
        "active" => {
            if revoked_ms.is_some() || consumed_ms.is_some() {
                return Err(malformed());
            }
            if let Some(expires) = expires_ms {
                if updated_ms >= expires {
                    return Err(malformed());
                }
            }
        }
        _ => return Err(malformed()),
    }
    if status != "revoked" && revoked_ms.is_some() {
        return Err(malformed());
    }
    if status != "consumed" && consumed_ms.is_some() {
        return Err(malformed());
    }
    Ok(DecisionInboxDecisionView {
        id,
        project_id,
        source,
        source_key,
        object,
        purpose,
        scope,
        environment,
        permissions,
        risk,
        expires_ms,
        conditions,
        status,
        approval_state,
        blocked,
    })
}

fn parse_decision_inbox_request(value: &Value) -> Result<DecisionInboxRequestContext, PaError> {
    let map = as_object(value)?;
    require_keys_exact(
        map,
        &[
            "object",
            "purpose",
            "scope",
            "environment",
            "permissions",
            "risk",
            "conditionsSatisfied",
            "requestedAt",
        ],
    )?;
    let object = required_key(map, "object")?;
    let purpose = required_key(map, "purpose")?;
    let scope = validate_decision_key_array(map, "scope", false)?;
    let environment = required_str(map, "environment")?;
    if !matches!(environment.as_str(), "local" | "production") {
        return Err(malformed());
    }
    let permissions = validate_decision_key_array(map, "permissions", false)?;
    let risk = required_str(map, "risk")?;
    if !matches!(risk.as_str(), "low" | "medium" | "high") {
        return Err(malformed());
    }
    let conditions_satisfied = validate_decision_key_array(map, "conditionsSatisfied", true)?;
    let requested_ms =
        parse_strict_timestamp_millis(&required_str(map, "requestedAt")?).ok_or_else(malformed)?;
    Ok(DecisionInboxRequestContext {
        object,
        purpose,
        scope,
        environment,
        permissions,
        risk,
        conditions_satisfied,
        requested_ms,
    })
}

fn expected_decision_match_outcome(
    decision: &DecisionInboxDecisionView,
    request: &DecisionInboxRequestContext,
) -> &'static str {
    fn risk_rank(risk: &str) -> u8 {
        match risk {
            "low" => 1,
            "medium" => 2,
            "high" => 3,
            _ => 0,
        }
    }
    if decision.blocked {
        return "unknown";
    }
    if decision.source == "rejection" || decision.status == "rejected" {
        return "rejected";
    }
    if decision.status == "revoked" {
        return "revoked";
    }
    if decision.status == "consumed" {
        return "one_time_consumed";
    }
    if decision.status == "expired" {
        return "expired";
    }
    if let Some(expires_ms) = decision.expires_ms {
        if request.requested_ms >= expires_ms {
            return "expired";
        }
    }
    if decision.approval_state != "approved" {
        return "not_approved";
    }
    if decision.object != request.object {
        return "object_mismatch";
    }
    if decision.purpose != request.purpose {
        return "purpose_mismatch";
    }
    if decision.environment != request.environment {
        return "environment_mismatch";
    }
    if request
        .scope
        .iter()
        .any(|item| !decision.scope.iter().any(|granted| granted == item))
    {
        return "scope_expanded";
    }
    if request
        .permissions
        .iter()
        .any(|item| !decision.permissions.iter().any(|granted| granted == item))
    {
        return "permission_mismatch";
    }
    if risk_rank(&request.risk) > risk_rank(&decision.risk) {
        return "risk_exceeded";
    }
    if decision.conditions.iter().any(|condition| {
        !request
            .conditions_satisfied
            .iter()
            .any(|given| given == condition)
    }) {
        return "condition_unmet";
    }
    "reuse"
}

fn validate_decision_inbox_response(value: &Value) -> Result<(), PaError> {
    fn bucket_for_kind(kind: &str) -> Option<&'static str> {
        match kind {
            "approval_request" | "blocker" => Some("must_user_decide"),
            "confirmation_request" => Some("await_user_confirmation"),
            "routine_request" => Some("autonomous"),
            _ => None,
        }
    }
    fn state_for_reachability(reachability: &str) -> Option<&'static str> {
        match reachability {
            "reachable" => Some("pending"),
            "unknown" => Some("unknown"),
            "missing" => Some("missing"),
            "unreachable" => Some("unreachable"),
            _ => None,
        }
    }
    let map = as_object(value)?;
    require_keys_exact(
        map,
        &[
            "schema",
            "origin",
            "scopeProjectId",
            "items",
            "decisions",
            "matches",
            "counts",
            "exceptions",
        ],
    )?;
    if required_str(map, "schema")? != "pa-decision-inbox/v1" {
        return Err(malformed());
    }
    validate_operating_origin(map, "origin")?;
    let origin = required_str(map, "origin")?;
    let scope_project_id = match required(map, "scopeProjectId")? {
        Value::Null => None,
        Value::String(text) if is_valid_key(text) => Some(text.clone()),
        _ => return Err(malformed()),
    };

    let mut decisions: std::collections::HashMap<String, DecisionInboxDecisionView> =
        std::collections::HashMap::new();
    let mut decision_source_keys: std::collections::HashSet<(String, String)> =
        std::collections::HashSet::new();
    let mut status_counts: std::collections::HashMap<String, u64> =
        std::collections::HashMap::new();
    for decision_value in required_array(map, "decisions")? {
        let decision = parse_decision_inbox_decision(decision_value)?;
        if decisions.contains_key(&decision.id) {
            return Err(malformed());
        }
        if let Some(scope) = scope_project_id.as_deref() {
            if decision.project_id != scope {
                return Err(malformed());
            }
        }
        let source_key = (decision.source.clone(), decision.source_key.clone());
        if !decision_source_keys.insert(source_key) {
            return Err(malformed());
        }
        *status_counts.entry(decision.status.clone()).or_insert(0) += 1;
        decisions.insert(decision.id.clone(), decision);
    }

    let mut item_count = 0u64;
    let mut must_user_decide = 0u64;
    let mut await_user_confirmation = 0u64;
    let mut autonomous = 0u64;
    let mut blocking_count = 0u64;
    let mut blocked_count = 0u64;
    let mut pending_count = 0u64;
    let mut unknown_count = 0u64;
    let mut missing_count = 0u64;
    let mut unreachable_count = 0u64;
    let mut high_count = 0u64;
    let mut medium_count = 0u64;
    let mut low_count = 0u64;
    let mut seen_item_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    for item_value in required_array(map, "items")? {
        let item = as_object(item_value)?;
        require_keys_exact(
            item,
            &[
                "id",
                "projectId",
                "source",
                "kind",
                "bucket",
                "title",
                "owner",
                "object",
                "purpose",
                "scope",
                "expiresAt",
                "conditions",
                "blocking",
                "blocked",
                "priority",
                "locator",
                "basis",
                "decisionId",
                "decisionStatus",
                "reachability",
                "state",
                "recordedAt",
                "changedAt",
                "synthetic",
            ],
        )?;
        let id = required_key(item, "id")?;
        if !seen_item_ids.insert(id.clone()) {
            return Err(malformed());
        }
        let project_id = required_key(item, "projectId")?;
        if let Some(scope) = scope_project_id.as_deref() {
            if project_id != scope {
                return Err(malformed());
            }
        }
        let source = required_str(item, "source")?;
        if !matches!(
            source.as_str(),
            "orca" | "personal_agent" | "software_factory"
        ) {
            return Err(malformed());
        }
        let kind = required_str(item, "kind")?;
        let expected_bucket = bucket_for_kind(&kind).ok_or_else(malformed)?;
        let bucket = required_str(item, "bucket")?;
        if bucket != expected_bucket {
            return Err(malformed());
        }
        if !is_non_empty_inbox_text(&required_str(item, "title")?) {
            return Err(malformed());
        }
        let _owner = required_key(item, "owner")?;
        let _object = required_key(item, "object")?;
        let _purpose = required_key(item, "purpose")?;
        let _scope = validate_decision_key_array(item, "scope", false)?;
        match required(item, "expiresAt")? {
            Value::Null => {}
            Value::String(text) if parse_strict_timestamp_millis(text).is_some() => {}
            _ => return Err(malformed()),
        }
        let _conditions = validate_decision_key_array(item, "conditions", true)?;
        let blocking = required_bool(item, "blocking")?;
        let blocked = required_bool(item, "blocked")?;
        let priority = required_str(item, "priority")?;
        if !matches!(priority.as_str(), "high" | "medium" | "low") {
            return Err(malformed());
        }
        let locator = required_str(item, "locator")?;
        if !is_safe_artifact_locator(&locator) {
            return Err(malformed());
        }
        match required(item, "basis")? {
            Value::Null => {}
            Value::String(text) if is_non_empty_inbox_text(text) => {}
            _ => return Err(malformed()),
        }
        let decision_id = match required(item, "decisionId")? {
            Value::Null => None,
            Value::String(text) if is_valid_key(text) => Some(text.clone()),
            _ => return Err(malformed()),
        };
        let decision_status = match required(item, "decisionStatus")? {
            Value::Null => None,
            Value::String(text)
                if matches!(
                    text.as_str(),
                    "active" | "revoked" | "expired" | "rejected" | "consumed" | "unknown"
                ) =>
            {
                Some(text.clone())
            }
            _ => return Err(malformed()),
        };
        let reachability = required_str(item, "reachability")?;
        let expected_state = state_for_reachability(&reachability).ok_or_else(malformed)?;
        let state = required_str(item, "state")?;
        if state != expected_state {
            return Err(malformed());
        }
        let recorded_ms = parse_strict_timestamp_millis(&required_str(item, "recordedAt")?)
            .ok_or_else(malformed)?;
        let changed_ms = parse_strict_timestamp_millis(&required_str(item, "changedAt")?)
            .ok_or_else(malformed)?;
        if changed_ms < recorded_ms {
            return Err(malformed());
        }
        let _synthetic = required_bool(item, "synthetic")?;

        match (&decision_id, &decision_status) {
            (None, None) => {}
            (Some(decision_id), Some(decision_status)) => match decisions.get(decision_id) {
                Some(decision) if decision.project_id == project_id && !decision.blocked => {
                    if decision_status != &decision.status {
                        return Err(malformed());
                    }
                }
                _ => {
                    if decision_status != "unknown" {
                        return Err(malformed());
                    }
                }
            },
            _ => return Err(malformed()),
        }
        let expected_blocked = blocking
            || state != "pending"
            || (decision_id.is_some() && decision_status.as_deref() != Some("active"));
        if blocked != expected_blocked {
            return Err(malformed());
        }

        item_count += 1;
        match bucket.as_str() {
            "must_user_decide" => must_user_decide += 1,
            "await_user_confirmation" => await_user_confirmation += 1,
            "autonomous" => autonomous += 1,
            _ => return Err(malformed()),
        }
        if blocking {
            blocking_count += 1;
        }
        if blocked {
            blocked_count += 1;
        }
        match state.as_str() {
            "pending" => pending_count += 1,
            "unknown" => unknown_count += 1,
            "missing" => missing_count += 1,
            "unreachable" => unreachable_count += 1,
            _ => return Err(malformed()),
        }
        match priority.as_str() {
            "high" => high_count += 1,
            "medium" => medium_count += 1,
            "low" => low_count += 1,
            _ => return Err(malformed()),
        }
    }

    let mut match_count = 0u64;
    let mut reusable_matches = 0u64;
    let mut ask_user_matches = 0u64;
    let mut blocked_matches = 0u64;
    let mut seen_request_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    for match_value in required_array(map, "matches")? {
        let entry = as_object(match_value)?;
        require_keys_exact(
            entry,
            &[
                "requestId",
                "decisionId",
                "outcome",
                "reusable",
                "action",
                "reason",
                "request",
            ],
        )?;
        let request_id = required_key(entry, "requestId")?;
        if !seen_request_ids.insert(request_id) {
            return Err(malformed());
        }
        let decision_id = required_key(entry, "decisionId")?;
        let outcome = required_str(entry, "outcome")?;
        let reusable = required_bool(entry, "reusable")?;
        let action = required_str(entry, "action")?;
        if !is_non_empty_inbox_text(&required_str(entry, "reason")?) {
            return Err(malformed());
        }
        let request = parse_decision_inbox_request(required(entry, "request")?)?;
        let decision = decisions.get(&decision_id).ok_or_else(malformed)?;
        let expected_outcome = expected_decision_match_outcome(decision, &request);
        if outcome != expected_outcome {
            return Err(malformed());
        }
        if reusable != (outcome == "reuse") {
            return Err(malformed());
        }
        let expected_action = if outcome == "reuse" {
            "reuse"
        } else if outcome == "unknown" {
            "block"
        } else {
            "ask_user"
        };
        if action != expected_action {
            return Err(malformed());
        }
        if !matches!(
            outcome.as_str(),
            "reuse"
                | "object_mismatch"
                | "purpose_mismatch"
                | "environment_mismatch"
                | "scope_expanded"
                | "permission_mismatch"
                | "risk_exceeded"
                | "condition_unmet"
                | "not_approved"
                | "revoked"
                | "expired"
                | "one_time_consumed"
                | "rejected"
                | "unknown"
        ) {
            return Err(malformed());
        }
        if !matches!(action.as_str(), "reuse" | "ask_user" | "block") {
            return Err(malformed());
        }
        match_count += 1;
        if reusable {
            reusable_matches += 1;
        }
        match action.as_str() {
            "ask_user" => ask_user_matches += 1,
            "block" => blocked_matches += 1,
            _ => {}
        }
    }

    let counts = as_object(required(map, "counts")?)?;
    require_keys_exact(
        counts,
        &[
            "items",
            "mustUserDecide",
            "awaitUserConfirmation",
            "autonomous",
            "blocking",
            "blocked",
            "pending",
            "unknown",
            "missing",
            "unreachable",
            "high",
            "medium",
            "low",
            "decisions",
            "activeDecisions",
            "revokedDecisions",
            "expiredDecisions",
            "rejectedDecisions",
            "consumedDecisions",
            "matches",
            "reusableMatches",
            "askUserMatches",
            "blockedMatches",
        ],
    )?;
    let decision_count = decisions.len() as u64;
    let expected_counts: [(&str, u64); 23] = [
        ("items", item_count),
        ("mustUserDecide", must_user_decide),
        ("awaitUserConfirmation", await_user_confirmation),
        ("autonomous", autonomous),
        ("blocking", blocking_count),
        ("blocked", blocked_count),
        ("pending", pending_count),
        ("unknown", unknown_count),
        ("missing", missing_count),
        ("unreachable", unreachable_count),
        ("high", high_count),
        ("medium", medium_count),
        ("low", low_count),
        ("decisions", decision_count),
        (
            "activeDecisions",
            *status_counts.get("active").unwrap_or(&0),
        ),
        (
            "revokedDecisions",
            *status_counts.get("revoked").unwrap_or(&0),
        ),
        (
            "expiredDecisions",
            *status_counts.get("expired").unwrap_or(&0),
        ),
        (
            "rejectedDecisions",
            *status_counts.get("rejected").unwrap_or(&0),
        ),
        (
            "consumedDecisions",
            *status_counts.get("consumed").unwrap_or(&0),
        ),
        ("matches", match_count),
        ("reusableMatches", reusable_matches),
        ("askUserMatches", ask_user_matches),
        ("blockedMatches", blocked_matches),
    ];
    for (key, expected) in expected_counts {
        if required_u64(counts, key)? != expected {
            return Err(malformed());
        }
    }

    for exception_value in required_array(map, "exceptions")? {
        let exception = as_object(exception_value)?;
        require_keys_exact(exception, &["kind", "identity", "message"])?;
        let kind = required_str(exception, "kind")?;
        if !matches!(
            kind.as_str(),
            "invalid_record"
                | "duplicate_id"
                | "duplicate_decision"
                | "orphan_reference"
                | "project_mismatch"
                | "cross_project_record"
                | "contradictory_record"
        ) {
            return Err(malformed());
        }
        if !is_non_empty_inbox_text(&required_str(exception, "identity")?)
            || !is_non_empty_inbox_text(&required_str(exception, "message")?)
        {
            return Err(malformed());
        }
    }

    let has_origin_data = item_count > 0 || decision_count > 0 || match_count > 0;
    if has_origin_data == (origin == "unknown") {
        return Err(malformed());
    }
    Ok(())
}

fn validate_outcome_progress_response(value: &Value) -> Result<(), PaError> {
    fn evidence_label(status: &str) -> Option<&'static str> {
        match status {
            "valid" => Some("有效"),
            "missing" => Some("缺失"),
            "expired" => Some("已失效"),
            "untested" => Some("未测"),
            "failed" => Some("未通过"),
            "unreachable" => Some("不可达"),
            "unknown" => Some("未知"),
            _ => None,
        }
    }
    fn evidence_index(status: &str) -> Option<usize> {
        match status {
            "valid" => Some(0),
            "missing" => Some(1),
            "untested" => Some(2),
            "expired" => Some(3),
            "failed" => Some(4),
            "unreachable" => Some(5),
            "unknown" => Some(6),
            _ => None,
        }
    }
    fn acceptance_label(state: &str) -> Option<&'static str> {
        match state {
            "pending" => Some("待验收"),
            "passed" => Some("通过"),
            "reopened" => Some("已重新打开（待复验）"),
            _ => None,
        }
    }
    fn final_label(verdict: &str) -> Option<&'static str> {
        match verdict {
            "passed" => Some("通过"),
            "pending" => Some("进行中（未全部验收通过）"),
            "reopened" => Some("已重新打开（复验失败待处理）"),
            "unknown" => Some("未知（数据不可信，不判通过）"),
            _ => None,
        }
    }
    fn require_evidence_pair(
        map: &Map<String, Value>,
        status_key: &str,
        label_key: &str,
    ) -> Result<String, PaError> {
        let status = required_str(map, status_key)?;
        let label = required_str(map, label_key)?;
        if evidence_label(&status) != Some(label.as_str()) {
            return Err(malformed());
        }
        Ok(status)
    }
    fn expected_worst(counts: &[u64; 7], force_unknown: bool) -> &'static str {
        const STATUSES: [&str; 7] = [
            "valid",
            "missing",
            "untested",
            "expired",
            "failed",
            "unreachable",
            "unknown",
        ];
        if force_unknown {
            return "unknown";
        }
        for index in (0..7).rev() {
            if counts[index] > 0 {
                return STATUSES[index];
            }
        }
        "unknown"
    }

    let map = as_object(value)?;
    require_keys_exact(
        map,
        &[
            "schema",
            "origin",
            "scopeProjectId",
            "stages",
            "finalResult",
            "items",
            "reopenHistory",
            "counts",
            "exceptions",
        ],
    )?;
    if required_str(map, "schema")? != "pa-outcome-progress/v1" {
        return Err(malformed());
    }
    validate_operating_origin(map, "origin")?;
    match required(map, "scopeProjectId")? {
        Value::Null => {}
        Value::String(text) if !text.is_empty() => {}
        _ => return Err(malformed()),
    }

    let items = required_array(map, "items")?;
    let denominator = items.len() as u64;
    let stages = required_array(map, "stages")?;
    if stages.len() != 4 {
        return Err(malformed());
    }
    let expected_stages = [
        ("accepted", "已接手"),
        ("development", "开发进度"),
        ("acceptance", "验收进度"),
        ("final", "最终结果"),
    ];
    let mut stage_numerators = [0u64; 4];
    let mut stage_denominators = [0u64; 4];
    let mut stage_evidence_statuses: Vec<String> = Vec::with_capacity(4);
    let mut stage_evidence_counts: Vec<[u64; 7]> = Vec::with_capacity(4);
    let mut final_stage_verdict = String::new();
    let mut final_stage_label = String::new();
    let mut final_stage_changed_at = Value::Null;
    for (index, stage_value) in stages.iter().enumerate() {
        let stage = as_object(stage_value)?;
        require_keys_exact(
            stage,
            &[
                "id",
                "label",
                "numerator",
                "denominator",
                "evidenceStatus",
                "evidenceLabel",
                "evidenceCounts",
                "changedAt",
                "verdict",
                "verdictLabel",
            ],
        )?;
        if required_str(stage, "id")? != expected_stages[index].0
            || required_str(stage, "label")? != expected_stages[index].1
        {
            return Err(malformed());
        }
        let numerator = required_u64(stage, "numerator")?;
        let stage_denominator = required_u64(stage, "denominator")?;
        if numerator > stage_denominator || stage_denominator != denominator {
            return Err(malformed());
        }
        let status = require_evidence_pair(stage, "evidenceStatus", "evidenceLabel")?;
        if evidence_index(&status).is_none() {
            return Err(malformed());
        }
        let counts_map = as_object(required(stage, "evidenceCounts")?)?;
        require_keys_exact(
            counts_map,
            &[
                "valid",
                "missing",
                "expired",
                "untested",
                "failed",
                "unreachable",
                "unknown",
            ],
        )?;
        let mut counts = [0u64; 7];
        let keys_by_index = [
            "valid",
            "missing",
            "untested",
            "expired",
            "failed",
            "unreachable",
            "unknown",
        ];
        let mut sum = 0u64;
        for (count_index, key) in keys_by_index.iter().enumerate() {
            let count = required_u64(counts_map, key)?;
            counts[count_index] = count;
            sum = sum.checked_add(count).ok_or_else(malformed)?;
        }
        if sum != stage_denominator {
            return Err(malformed());
        }
        validate_nullable_timestamp_field(stage, "changedAt")?;
        let changed_at = required(stage, "changedAt")?;
        if denominator == 0 && !changed_at.is_null() {
            return Err(malformed());
        }
        if index < 3 {
            if !required(stage, "verdict")?.is_null() || !required(stage, "verdictLabel")?.is_null()
            {
                return Err(malformed());
            }
        } else {
            let verdict = required_str(stage, "verdict")?;
            let verdict_label = required_str(stage, "verdictLabel")?;
            if final_label(&verdict) != Some(verdict_label.as_str()) {
                return Err(malformed());
            }
            final_stage_verdict = verdict;
            final_stage_label = verdict_label;
            final_stage_changed_at = changed_at.clone();
        }
        if !changed_at.is_null() && !changed_at.is_string() {
            return Err(malformed());
        }
        stage_numerators[index] = numerator;
        stage_denominators[index] = stage_denominator;
        stage_evidence_statuses.push(status);
        stage_evidence_counts.push(counts);
    }

    let mut expected_counts = [[0u64; 7]; 4];
    let mut accepted_count = 0u64;
    let mut development_done = 0u64;
    let mut acceptance_passed = 0u64;
    let mut reopened_count = 0u64;
    let mut any_item_blocked = false;
    let mut seen_item_ids: std::collections::HashMap<String, ()> = std::collections::HashMap::new();
    let mut item_reopens: std::collections::HashMap<String, Vec<u64>> =
        std::collections::HashMap::new();

    for item_value in items {
        let item = as_object(item_value)?;
        require_keys_exact(
            item,
            &[
                "id",
                "workOrderId",
                "projectId",
                "title",
                "owner",
                "origin",
                "accepted",
                "acceptedAt",
                "developmentStatus",
                "developmentCounted",
                "acceptanceState",
                "acceptanceLabel",
                "evidenceStatus",
                "evidenceLabel",
                "blocked",
                "evidenceChangedAt",
                "changedAt",
                "latestAttempt",
                "reopenCount",
                "lastReopenedAt",
                "reopens",
            ],
        )?;
        let id = required_key(item, "id")?;
        if seen_item_ids.insert(id.clone(), ()).is_some() {
            return Err(malformed());
        }
        required_key(item, "workOrderId")?;
        required_key(item, "projectId")?;
        if required_str(item, "title")?.trim().is_empty() {
            return Err(malformed());
        }
        validate_nullable_str(item, "owner")?;
        let owner = match required(item, "owner")? {
            Value::Null => None,
            Value::String(text) if !text.is_empty() && is_valid_key(text) => Some(text.clone()),
            _ => return Err(malformed()),
        };
        validate_operating_origin(item, "origin")?;
        let accepted = required_bool(item, "accepted")?;
        validate_nullable_timestamp_field(item, "acceptedAt")?;
        let accepted_at_present = !required(item, "acceptedAt")?.is_null();
        if accepted != (owner.is_some() && accepted_at_present) {
            return Err(malformed());
        }
        let development_status = required_str(item, "developmentStatus")?;
        if !matches!(development_status.as_str(), "open" | "closed" | "unknown") {
            return Err(malformed());
        }
        let development_counted = required_bool(item, "developmentCounted")?;
        if development_counted != (development_status == "closed") {
            return Err(malformed());
        }
        if development_status == "unknown" && (accepted || owner.is_some() || accepted_at_present) {
            return Err(malformed());
        }
        let acceptance_state = required_str(item, "acceptanceState")?;
        let acceptance_label_text = required_str(item, "acceptanceLabel")?;
        if acceptance_label(&acceptance_state) != Some(acceptance_label_text.as_str()) {
            return Err(malformed());
        }
        let evidence_status = require_evidence_pair(item, "evidenceStatus", "evidenceLabel")?;
        if evidence_index(&evidence_status).is_none() {
            return Err(malformed());
        }
        let blocked = required_bool(item, "blocked")?;
        if blocked && acceptance_state != "pending" {
            return Err(malformed());
        }
        if acceptance_state == "passed" && (blocked || evidence_status != "valid") {
            return Err(malformed());
        }
        validate_nullable_timestamp_field(item, "evidenceChangedAt")?;
        validate_timestamp_field(item, "changedAt")?;
        let latest_attempt = match required(item, "latestAttempt")? {
            Value::Null => None,
            Value::Number(_) => {
                let attempt = required_u64(item, "latestAttempt")?;
                if attempt == 0 {
                    return Err(malformed());
                }
                Some(attempt)
            }
            _ => return Err(malformed()),
        };
        let reopen_count = required_u64(item, "reopenCount")?;
        validate_nullable_timestamp_field(item, "lastReopenedAt")?;
        let last_reopened = match required(item, "lastReopenedAt")? {
            Value::Null => None,
            Value::String(text) => Some(text.clone()),
            _ => return Err(malformed()),
        };
        let mut reopens_count = 0u64;
        let mut previous_attempt = 0u64;
        let mut reopen_attempts: Vec<u64> = Vec::new();
        let mut last_reopen: Option<(u64, String)> = None;
        for reopen_value in required_array(item, "reopens")? {
            let reopen = as_object(reopen_value)?;
            require_keys_exact(reopen, &["attempt", "verifiedAt"])?;
            let attempt = required_u64(reopen, "attempt")?;
            if attempt == 0 || attempt <= previous_attempt {
                return Err(malformed());
            }
            previous_attempt = attempt;
            validate_timestamp_field(reopen, "verifiedAt")?;
            let verified_at = required_str(reopen, "verifiedAt")?;
            reopen_attempts.push(attempt);
            last_reopen = Some((attempt, verified_at));
            reopens_count += 1;
        }
        if reopens_count != reopen_count {
            return Err(malformed());
        }
        if reopen_count == 0 {
            if last_reopened.is_some() {
                return Err(malformed());
            }
        } else {
            let Some((last_attempt, last_verified_at)) = last_reopen else {
                return Err(malformed());
            };
            if last_reopened.as_deref() != Some(last_verified_at.as_str()) {
                return Err(malformed());
            }
            let Some(latest) = latest_attempt else {
                return Err(malformed());
            };
            if latest < last_attempt {
                return Err(malformed());
            }
            if acceptance_state == "reopened" && latest != last_attempt {
                return Err(malformed());
            }
            if acceptance_state == "passed" && latest <= last_attempt {
                return Err(malformed());
            }
        }
        if acceptance_state == "reopened" && reopen_count == 0 {
            return Err(malformed());
        }
        if acceptance_state == "passed" && latest_attempt.is_none() {
            return Err(malformed());
        }
        item_reopens.insert(id.clone(), reopen_attempts);

        if accepted {
            accepted_count += 1;
        }
        if development_counted {
            development_done += 1;
        }
        if acceptance_state == "passed" {
            acceptance_passed += 1;
        }
        if acceptance_state == "reopened" {
            reopened_count += 1;
        }
        if blocked {
            any_item_blocked = true;
        }

        let accepted_status = if development_status == "unknown" {
            "unknown"
        } else if accepted {
            "valid"
        } else {
            "missing"
        };
        let development_status_evidence = if development_status == "unknown" {
            "unknown"
        } else if development_counted {
            "valid"
        } else {
            "missing"
        };
        let final_item_status = if acceptance_state == "passed" {
            "valid"
        } else if blocked {
            "unknown"
        } else {
            evidence_status.as_str()
        };
        let stage_statuses = [
            accepted_status,
            development_status_evidence,
            evidence_status.as_str(),
            final_item_status,
        ];
        for (stage_index, status) in stage_statuses.iter().enumerate() {
            let Some(status_index) = evidence_index(status) else {
                return Err(malformed());
            };
            expected_counts[stage_index][status_index] += 1;
        }
    }

    if accepted_count != stage_numerators[0]
        || development_done != stage_numerators[1]
        || acceptance_passed != stage_numerators[2]
        || acceptance_passed != stage_numerators[3]
    {
        return Err(malformed());
    }
    for index in 0..4 {
        if stage_denominators[index] != denominator
            || stage_evidence_counts[index] != expected_counts[index]
        {
            return Err(malformed());
        }
        let force_unknown =
            index == 3 && (any_item_blocked || !required_array(map, "exceptions")?.is_empty());
        let expected_status = expected_worst(&expected_counts[index], force_unknown);
        if stage_evidence_statuses[index] != expected_status {
            return Err(malformed());
        }
    }

    let final_result = as_object(required(map, "finalResult")?)?;
    require_keys_exact(
        final_result,
        &[
            "verdict",
            "verdictLabel",
            "numerator",
            "denominator",
            "blocked",
            "reopenedCount",
            "changedAt",
        ],
    )?;
    let final_verdict = required_str(final_result, "verdict")?;
    let final_verdict_label = required_str(final_result, "verdictLabel")?;
    if final_label(&final_verdict) != Some(final_verdict_label.as_str()) {
        return Err(malformed());
    }
    if final_verdict != final_stage_verdict || final_verdict_label != final_stage_label {
        return Err(malformed());
    }
    let final_numerator = required_u64(final_result, "numerator")?;
    let final_denominator = required_u64(final_result, "denominator")?;
    let blocked = required_bool(final_result, "blocked")?;
    let final_reopened_count = required_u64(final_result, "reopenedCount")?;
    validate_nullable_timestamp_field(final_result, "changedAt")?;
    if required(final_result, "changedAt")? != &final_stage_changed_at {
        return Err(malformed());
    }
    if final_numerator != acceptance_passed
        || final_numerator != stage_numerators[3]
        || final_denominator != denominator
        || final_reopened_count != reopened_count
        || final_reopened_count > final_denominator
    {
        return Err(malformed());
    }
    if denominator == 0 && !required(final_result, "changedAt")?.is_null() {
        return Err(malformed());
    }

    let counts = as_object(required(map, "counts")?)?;
    require_keys_exact(
        counts,
        &[
            "items",
            "accepted",
            "developmentDone",
            "acceptancePassed",
            "reopened",
        ],
    )?;
    if required_u64(counts, "items")? != denominator
        || required_u64(counts, "accepted")? != accepted_count
        || required_u64(counts, "developmentDone")? != development_done
        || required_u64(counts, "acceptancePassed")? != acceptance_passed
        || required_u64(counts, "reopened")? != reopened_count
    {
        return Err(malformed());
    }

    let reopen_history = required_array(map, "reopenHistory")?;
    let mut history_tally: std::collections::HashMap<String, u64> =
        std::collections::HashMap::new();
    let mut seen_history_entries: std::collections::HashSet<(String, u64)> =
        std::collections::HashSet::new();
    for entry_value in reopen_history {
        let entry = as_object(entry_value)?;
        require_keys_exact(entry, &["itemId", "attempt", "verifiedAt"])?;
        let item_id = required_key(entry, "itemId")?;
        let attempt = required_u64(entry, "attempt")?;
        if attempt == 0 {
            return Err(malformed());
        }
        validate_timestamp_field(entry, "verifiedAt")?;
        let Some(expected_attempts) = item_reopens.get(&item_id) else {
            return Err(malformed());
        };
        if !expected_attempts.contains(&attempt)
            || !seen_history_entries.insert((item_id.clone(), attempt))
        {
            return Err(malformed());
        }
        *history_tally.entry(item_id).or_insert(0) += 1;
    }
    let total_reopens: u64 = item_reopens
        .values()
        .map(|attempts| attempts.len() as u64)
        .sum();
    if reopen_history.len() as u64 != total_reopens
        || item_reopens.iter().any(|(item_id, attempts)| {
            history_tally.get(item_id).copied().unwrap_or(0) != attempts.len() as u64
        })
    {
        return Err(malformed());
    }

    let exceptions = required_array(map, "exceptions")?;
    for exception_value in exceptions {
        let exception = as_object(exception_value)?;
        require_keys_exact(exception, &["kind", "identity", "message"])?;
        if !matches!(
            required_str(exception, "kind")?.as_str(),
            "invalid_record"
                | "duplicate_id"
                | "orphan_reference"
                | "project_mismatch"
                | "cross_project_record"
                | "duplicate_attempt"
                | "unreachable_evidence"
        ) {
            return Err(malformed());
        }
        if required_str(exception, "identity")?.is_empty()
            || required_str(exception, "message")?.is_empty()
        {
            return Err(malformed());
        }
    }

    let computed_blocked = !exceptions.is_empty() || items.is_empty() || any_item_blocked;
    if blocked != computed_blocked {
        return Err(malformed());
    }
    if blocked {
        if final_verdict != "unknown" || stage_evidence_statuses[3] != "unknown" {
            return Err(malformed());
        }
    } else {
        if denominator == 0 {
            return Err(malformed());
        }
        let stages_complete = stage_numerators
            .iter()
            .all(|numerator| *numerator == denominator);
        if final_verdict == "passed" {
            if !stages_complete
                || acceptance_passed != denominator
                || final_reopened_count != 0
                || final_numerator != denominator
            {
                return Err(malformed());
            }
        } else if final_verdict == "reopened" {
            if stages_complete || reopened_count == 0 {
                return Err(malformed());
            }
        } else if final_verdict == "pending" {
            if stages_complete || reopened_count != 0 {
                return Err(malformed());
            }
        } else {
            return Err(malformed());
        }
    }

    Ok(())
}

/// How the adapter reaches the PA CLI.
#[derive(Debug, Clone)]
pub struct PaClientConfig {
    node_program: PathBuf,
    cli_script: PathBuf,
    pa_home: Option<PathBuf>,
    extra_env: Vec<(String, String)>,
    timeout: Duration,
    max_output_bytes: usize,
}

impl PaClientConfig {
    pub fn new(node_program: impl Into<PathBuf>, cli_script: impl Into<PathBuf>) -> Self {
        Self {
            node_program: node_program.into(),
            cli_script: cli_script.into(),
            pa_home: None,
            extra_env: Vec::new(),
            timeout: PA_DEFAULT_TIMEOUT,
            max_output_bytes: PA_DEFAULT_MAX_OUTPUT_BYTES,
        }
    }

    /// Overrides `PA_HOME` for the child (used for isolated fixtures).
    pub fn pa_home(mut self, home: impl Into<PathBuf>) -> Self {
        self.pa_home = Some(home.into());
        self
    }

    /// Adds one explicit child environment pair. `PA_LEASE_*` is dropped.
    pub fn env(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.extra_env.push((key.into(), value.into()));
        self
    }

    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub fn max_output_bytes(mut self, limit: usize) -> Self {
        self.max_output_bytes = limit;
        self
    }

    pub fn cli_script(&self) -> &Path {
        &self.cli_script
    }
}

fn env_key_matches(key: &str, candidate: &str) -> bool {
    if cfg!(windows) {
        key.eq_ignore_ascii_case(candidate)
    } else {
        key == candidate
    }
}

fn is_denied_env_key(key: &str) -> bool {
    PA_ENV_DENYLIST
        .iter()
        .any(|denied| env_key_matches(key, denied))
        || key.to_ascii_uppercase().starts_with("PA_LEASE_")
}

/// Read-only PA CLI adapter.
pub struct PaClient {
    config: PaClientConfig,
    logger: Option<Arc<Logger>>,
}

impl PaClient {
    pub fn new(config: PaClientConfig) -> Self {
        Self {
            config,
            logger: None,
        }
    }

    /// Attaches the M1-02 redacted logger. Only static codes are emitted.
    pub fn with_logger(config: PaClientConfig, logger: Arc<Logger>) -> Self {
        Self {
            config,
            logger: Some(logger),
        }
    }

    /// Child environment: allowlisted parent keys plus explicit extras.
    ///
    /// `PA_LEASE_*` is always removed so the CLI cannot enter lease-scoped
    /// (write) mode.
    pub fn child_env(&self) -> Vec<(String, String)> {
        let mut vars: Vec<(String, String)> = Vec::new();
        for (key, value) in std::env::vars() {
            if is_denied_env_key(&key) {
                continue;
            }
            if PA_ENV_ALLOWLIST
                .iter()
                .any(|allowed| env_key_matches(&key, allowed))
            {
                vars.push((key, value));
            }
        }
        for (key, value) in &self.config.extra_env {
            if is_denied_env_key(key) {
                continue;
            }
            vars.retain(|(existing, _)| !env_key_matches(existing, key));
            vars.push((key.clone(), value.clone()));
        }
        if let Some(home) = &self.config.pa_home {
            vars.retain(|(existing, _)| !env_key_matches(existing, "PA_HOME"));
            vars.push(("PA_HOME".to_owned(), home.to_string_lossy().into_owned()));
        }
        vars
    }

    fn resolve_node(&self) -> Result<PathBuf, PaError> {
        let raw = self.config.node_program.to_string_lossy();
        if raw.contains('/') || raw.contains('\\') {
            return Ok(self.config.node_program.clone());
        }
        discover_executable(&raw).ok_or(PaError::NodeNotFound)
    }

    fn log(&self, level: LogLevel, op: &str, correlation_id: &str, code: Option<&str>, ms: u64) {
        let Some(logger) = self.logger.as_ref() else {
            return;
        };
        let message = if code.is_some() {
            "pa cli call failed"
        } else {
            "pa cli call completed"
        };
        let mut record = LogRecord::new(level, LogLayer::Proxy, op, correlation_id, message)
            .with_duration_ms(ms);
        if let Some(code) = code {
            record = record.with_code(code);
        }
        let _ = logger.write(&record);
    }

    async fn run_node(
        &self,
        node: &Path,
        args: &[&str],
        stdin: Option<Vec<u8>>,
    ) -> Result<crate::proc::ProcessOutcome, PaError> {
        let mut spec = ProcessSpec::new(node)
            .args(args.iter().copied())
            .envs(self.child_env())
            .timeout(self.config.timeout)
            .max_output_bytes(self.config.max_output_bytes);
        if let Some(payload) = stdin {
            spec = spec.stdin_bytes(payload);
        }
        SilentProcessManager::new()
            .run(spec, None::<&CancellationToken>)
            .await
            .map_err(|error| match error {
                ProcError::SpawnFailed | ProcError::EmptyProgram => PaError::SpawnFailed,
                ProcError::Cancelled => PaError::Cancelled,
                _ => PaError::ProcessFailed,
            })
    }

    /// Reads `node --version` through the silent process manager.
    pub async fn detect_node_version(&self) -> Result<NodeVersion, PaError> {
        let node = self.resolve_node()?;
        let outcome = self.run_node(&node, &["--version"], None).await?;
        if outcome.termination == Termination::TimedOut {
            return Err(PaError::Timeout);
        }
        if outcome.termination == Termination::Cancelled {
            return Err(PaError::Cancelled);
        }
        if outcome.exit_code != Some(0) {
            return Err(PaError::RuntimeVersionUnknown);
        }
        let banner = String::from_utf8_lossy(&outcome.stdout);
        let first_line = banner.lines().next().unwrap_or_default();
        NodeVersion::parse(first_line).ok_or(PaError::RuntimeVersionUnknown)
    }

    /// Enforces the `node >= 24.12` gate before any CLI call.
    pub async fn ensure_runtime(&self) -> Result<NodeVersion, PaError> {
        let detected = self.detect_node_version().await?;
        if detected.satisfies_pa() {
            Ok(detected)
        } else {
            Err(PaError::RuntimeIncompatible { detected })
        }
    }

    async fn run_logged(&self, op: &'static str, request: String) -> Result<Value, PaError> {
        let correlation_id = uuid::Uuid::new_v4().to_string();
        let started = Instant::now();
        let result = self.run_cli_request(op, request).await;
        let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        match &result {
            Ok(_) => self.log(LogLevel::Info, op, &correlation_id, None, elapsed),
            Err(error) => self.log(
                LogLevel::Error,
                op,
                &correlation_id,
                Some(error.code()),
                elapsed,
            ),
        }
        result
    }

    async fn run_readonly(&self, op: PaReadOnlyOp) -> Result<Value, PaError> {
        self.run_logged(op.as_str(), op.to_request_json()).await
    }

    async fn run_goal_op(&self, op: &'static str, request: String) -> Result<Value, PaError> {
        debug_assert!(
            PA_READ_ONLY_OPS.contains(&op) || PA_GOAL_WRITE_OPS.contains(&op),
            "unregistered PA goal op {op}"
        );
        self.run_logged(op, request).await
    }

    async fn run_cli_request(&self, op: &'static str, request: String) -> Result<Value, PaError> {
        if !PA_READ_ONLY_OPS.contains(&op) && !PA_GOAL_WRITE_OPS.contains(&op) {
            return Err(PaError::RequestInvalid);
        }
        self.ensure_runtime().await?;
        if !self.config.cli_script.is_file() {
            return Err(PaError::CliScriptMissing);
        }
        if request.len() > PA_MAX_REQUEST_BYTES {
            return Err(PaError::RequestTooLarge);
        }
        let node = self.resolve_node()?;
        let script = self.config.cli_script.to_string_lossy().into_owned();
        let outcome = self
            .run_node(&node, &[script.as_str()], Some(request.into_bytes()))
            .await?;
        match outcome.termination {
            Termination::TimedOut => return Err(PaError::Timeout),
            Termination::Cancelled => return Err(PaError::Cancelled),
            Termination::Exited => {}
        }
        if outcome.exit_code != Some(0) {
            return Err(parse_cli_error(&outcome.stderr));
        }
        if outcome.stdout_truncated {
            return Err(PaError::OutputTruncated);
        }
        if outcome.stdout.iter().all(u8::is_ascii_whitespace) {
            return Err(PaError::OutputEmpty);
        }
        let text = std::str::from_utf8(&outcome.stdout).map_err(|_| malformed())?;
        let value: Value = serde_json::from_str(text.trim()).map_err(|_| malformed())?;
        if !value.is_object() {
            return Err(malformed());
        }
        Ok(value)
    }

    /// Read-only `brief`.
    pub async fn brief(&self) -> Result<PaBrief, PaError> {
        let value = self.run_readonly(PaReadOnlyOp::Brief).await?;
        parse_brief(&value)
    }

    /// Read-only `history` page starting after `after`.
    pub async fn history(&self, after: u64) -> Result<PaHistoryPage, PaError> {
        let value = self.run_readonly(PaReadOnlyOp::History { after }).await?;
        parse_history(&value)
    }

    /// Read-only `projects`.
    pub async fn projects(&self) -> Result<PaProjects, PaError> {
        let value = self.run_readonly(PaReadOnlyOp::Projects).await?;
        parse_projects(&value)
    }

    /// Read-only `goalWorkspace`: goals with append-only revisions and adjustments.
    pub async fn goal_workspace(&self) -> Result<Value, PaError> {
        let value = self.run_readonly(PaReadOnlyOp::GoalWorkspace).await?;
        validate_goal_workspace_response(&value)?;
        Ok(sanitize_json(&value))
    }

    /// Read-only `operatingView`: B1 operating home and B2 goal tree.
    pub async fn operating_view(&self) -> Result<Value, PaError> {
        let value = self.run_readonly(PaReadOnlyOp::OperatingView).await?;
        validate_operating_view_response(&value)?;
        Ok(sanitize_json(&value))
    }

    /// Read-only `adjustmentExecution`: C2 three-state adjustment verification.
    pub async fn adjustment_execution(&self) -> Result<Value, PaError> {
        let value = self.run_readonly(PaReadOnlyOp::AdjustmentExecution).await?;
        validate_adjustment_execution_response(&value)?;
        Ok(sanitize_json(&value))
    }

    /// Read-only `deliveryAcceptance`: P1-E F1 delivery acceptance page data.
    pub async fn delivery_acceptance(&self) -> Result<Value, PaError> {
        let value = self.run_readonly(PaReadOnlyOp::DeliveryAcceptance).await?;
        validate_delivery_acceptance_response(&value)?;
        Ok(sanitize_json(&value))
    }

    /// Read-only `outcomeProgress`: P1-F B3 outcome-based progress view.
    pub async fn outcome_progress(&self) -> Result<Value, PaError> {
        let value = self.run_readonly(PaReadOnlyOp::OutcomeProgress).await?;
        validate_outcome_progress_response(&value)?;
        Ok(sanitize_json(&value))
    }

    /// Read-only `acceptanceRework`: KR1.4 F2 rework/recurrence tracking.
    pub async fn acceptance_rework(&self) -> Result<Value, PaError> {
        let value = self.run_readonly(PaReadOnlyOp::AcceptanceRework).await?;
        crate::acceptance_rework::validate_rework_tracking_response(&value)
            .map_err(|_| malformed())?;
        Ok(sanitize_json(&value))
    }

    /// Read-only `decisionInbox`: KR1.7 D1/D2 decision inbox + traceable ledger.
    pub async fn decision_inbox(&self) -> Result<Value, PaError> {
        let value = self.run_readonly(PaReadOnlyOp::DecisionInbox).await?;
        validate_decision_inbox_response(&value)?;
        Ok(sanitize_json(&value))
    }

    /// Read-only `changeBriefing`: KR1.7 D3 change-based briefing view.
    pub async fn change_briefing(&self) -> Result<Value, PaError> {
        let value = self.run_readonly(PaReadOnlyOp::ChangeBriefing).await?;
        crate::change_briefing::validate_change_briefing_response(&value)
            .map_err(|_| malformed())?;
        Ok(sanitize_json(&value))
    }

    /// Read-only A1 draft. Never persists; only `goalReviseConfirm` writes.
    pub async fn goal_draft(&self, request: &PaGoalDraftRequest) -> Result<Value, PaError> {
        request.validate()?;
        let value = self
            .run_goal_op("goalDraft", request.to_request_json())
            .await?;
        validate_goal_draft_response(&value)?;
        Ok(sanitize_json(&value))
    }

    /// Explicit A1 confirmation write (`goalReviseConfirm`).
    pub async fn goal_revise_confirm(
        &self,
        request: &PaGoalReviseConfirmRequest,
    ) -> Result<Value, PaError> {
        request.validate()?;
        let value = self
            .run_goal_op("goalReviseConfirm", request.to_request_json())
            .await?;
        validate_goal_revise_confirm_response(&value)?;
        Ok(sanitize_json(&value))
    }

    /// Read-only C1 preview. Never persists; only `goalProposalConfirm` writes.
    pub async fn goal_proposal_preview(
        &self,
        request: &PaGoalProposalPreviewRequest,
    ) -> Result<Value, PaError> {
        request.validate()?;
        let value = self
            .run_goal_op("goalProposalPreview", request.to_request_json())
            .await?;
        validate_goal_proposal_preview_response(&value)?;
        Ok(sanitize_json(&value))
    }

    /// Explicit C1 confirmation write (`goalProposalConfirm`).
    pub async fn goal_proposal_confirm(
        &self,
        request: &PaGoalProposalConfirmRequest,
    ) -> Result<Value, PaError> {
        request.validate()?;
        let value = self
            .run_goal_op("goalProposalConfirm", request.to_request_json())
            .await?;
        validate_goal_proposal_confirm_response(&value)?;
        Ok(sanitize_json(&value))
    }
}

fn parse_cli_error(stderr: &[u8]) -> PaError {
    let text = String::from_utf8_lossy(stderr);
    let trimmed = text.trim();
    let parsed = serde_json::from_str::<Value>(trimmed).ok().or_else(|| {
        trimmed
            .lines()
            .rev()
            .find_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
    });
    let code = parsed
        .as_ref()
        .and_then(Value::as_object)
        .and_then(|map| map.get("error"))
        .and_then(Value::as_str);
    match code.and_then(PaCliCode::from_whitelisted) {
        Some(code) => PaError::CliRejected { code },
        None => PaError::CliFailed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_version_gate_accepts_and_rejects_the_documented_boundary() {
        assert!(NodeVersion::parse("v24.12.0")
            .expect("parse")
            .satisfies_pa());
        assert!(NodeVersion::parse("v24.19.0")
            .expect("parse")
            .satisfies_pa());
        assert!(NodeVersion::parse("v25.0.0").expect("parse").satisfies_pa());
        assert!(!NodeVersion::parse("v24.11.9")
            .expect("parse")
            .satisfies_pa());
        assert!(!NodeVersion::parse("v24.0.0").expect("parse").satisfies_pa());
        assert!(!NodeVersion::parse("v23.11.1")
            .expect("parse")
            .satisfies_pa());
        assert!(!NodeVersion::parse("v22.20.0")
            .expect("parse")
            .satisfies_pa());
    }

    #[test]
    fn node_version_parse_rejects_unreadable_banners() {
        for raw in [
            "",
            "24.12.0",
            "v24.12",
            "v24.12.0.1",
            "vX.Y.Z",
            "node v24.12.0",
            "v24.12.0 ",
        ] {
            if raw == "v24.12.0 " {
                // Trailing whitespace is trimmed before parsing.
                assert!(NodeVersion::parse(raw).is_some());
                continue;
            }
            assert!(NodeVersion::parse(raw).is_none(), "must reject {raw:?}");
        }
    }

    #[test]
    fn prerelease_runtime_is_not_accepted_as_compatible() {
        let version = NodeVersion::parse("v24.12.0-rc.1").expect("parse");
        assert!(version.prerelease);
        assert!(!version.satisfies_pa());
    }

    #[test]
    fn read_only_requests_only_ever_contain_whitelisted_ops() {
        let requests = [
            (PaReadOnlyOp::Brief.to_request_json(), &["op"][..]),
            (
                PaReadOnlyOp::History { after: 7 }.to_request_json(),
                &["op", "after"][..],
            ),
            (PaReadOnlyOp::Projects.to_request_json(), &["op"][..]),
            (PaReadOnlyOp::GoalWorkspace.to_request_json(), &["op"][..]),
            (PaReadOnlyOp::OperatingView.to_request_json(), &["op"][..]),
            (
                PaReadOnlyOp::AdjustmentExecution.to_request_json(),
                &["op"][..],
            ),
            (
                PaReadOnlyOp::DeliveryAcceptance.to_request_json(),
                &["op"][..],
            ),
            (PaReadOnlyOp::OutcomeProgress.to_request_json(), &["op"][..]),
            (
                PaReadOnlyOp::AcceptanceRework.to_request_json(),
                &["op"][..],
            ),
            (PaReadOnlyOp::DecisionInbox.to_request_json(), &["op"][..]),
            (PaReadOnlyOp::ChangeBriefing.to_request_json(), &["op"][..]),
            (
                PaGoalDraftRequest {
                    text: "再加一条限制：不要中断已经在制的任务".to_owned(),
                    decider: "user-synthetic".to_owned(),
                    goal_id: Some("goal-1".to_owned()),
                }
                .to_request_json(),
                &["op", "text", "decider", "goalId"][..],
            ),
            (
                PaGoalProposalPreviewRequest {
                    goal_id: "goal-1".to_owned(),
                    text: "本地影音优先，AD 串流等待新版 AD".to_owned(),
                    decider: "user-synthetic".to_owned(),
                    proposal_id: None,
                    acceptance_change: None,
                }
                .to_request_json(),
                &[
                    "op",
                    "goalId",
                    "text",
                    "decider",
                    "proposalId",
                    "acceptanceChange",
                ][..],
            ),
        ];
        for (request, allowed) in requests {
            let value: Value = serde_json::from_str(&request).expect("json");
            let map = value.as_object().expect("object");
            let op = map.get("op").and_then(Value::as_str).expect("op");
            assert!(
                PA_READ_ONLY_OPS.contains(&op),
                "unexpected read-only op {op}"
            );
            assert!(!PA_GOAL_WRITE_OPS.contains(&op));
            for key in map.keys() {
                assert!(
                    allowed.contains(&key.as_str()),
                    "unexpected request field {key} for {op}"
                );
            }
        }
        assert_eq!(
            PaReadOnlyOp::History { after: 7 }.to_request_json(),
            "{\"after\":7,\"op\":\"history\"}"
        );
        for op in PA_GOAL_WRITE_OPS {
            assert!(!PA_READ_ONLY_OPS.contains(&op));
        }
    }

    #[test]
    fn goal_write_requests_are_typed_and_carry_confirm_digest() {
        let digest = "a".repeat(64);
        let request = PaGoalReviseConfirmRequest {
            goal_id: "goal-1".to_owned(),
            text: "再加一条限制：不要中断已经在制的任务".to_owned(),
            decider: "user-synthetic".to_owned(),
            idempotency_key: "rev-1".to_owned(),
            confirm_digest: digest.clone(),
        };
        request.validate().expect("valid request");
        let value: Value = serde_json::from_str(&request.to_request_json()).expect("json");
        assert_eq!(value["op"], "goalReviseConfirm");
        assert_eq!(value["confirmDigest"], digest);
        assert!(value.get("confirmToken").is_none());
        assert!(PA_GOAL_WRITE_OPS.contains(&"goalReviseConfirm"));

        let proposal = PaGoalProposalConfirmRequest {
            goal_id: "goal-1".to_owned(),
            text: "本地影音优先，AD 串流等待新版 AD".to_owned(),
            decider: "user-synthetic".to_owned(),
            idempotency_key: "dir-1".to_owned(),
            confirm_digest: digest.clone(),
            proposal_id: Some("prop-1".to_owned()),
            acceptance_change: Some("新验收".to_owned()),
        };
        proposal.validate().expect("valid proposal");
        let value: Value = serde_json::from_str(&proposal.to_request_json()).expect("json");
        assert_eq!(value["op"], "goalProposalConfirm");
        assert_eq!(value["confirmDigest"], digest);
        assert_eq!(value["proposalId"], "prop-1");
        assert_eq!(value["acceptanceChange"], "新验收");

        let bad_key = PaGoalDraftRequest {
            text: "x".to_owned(),
            decider: "bad decider".to_owned(),
            goal_id: None,
        };
        assert_eq!(bad_key.validate(), Err(PaError::RequestInvalid));
        let empty_text = PaGoalDraftRequest {
            text: "   ".to_owned(),
            decider: "user-synthetic".to_owned(),
            goal_id: None,
        };
        assert_eq!(empty_text.validate(), Err(PaError::RequestInvalid));
        let bad_digest = PaGoalReviseConfirmRequest {
            confirm_digest: "not-a-digest".to_owned(),
            ..request
        };
        assert_eq!(bad_digest.validate(), Err(PaError::RequestInvalid));
    }

    #[test]
    fn goal_response_validators_fail_closed_and_sanitize_output() {
        let digest = "b".repeat(64);
        let draft = json!({
            "kind": "draft",
            "goalId": "goal-1",
            "baseRevision": 1,
            "proposedRevision": 2,
            "noChange": false,
            "draft": {
                "id": "goal-1",
                "title": "Synthetic goal",
                "owner": "owner-a",
                "acceptance": "Acceptance",
                "priority": 1,
                "constraints": ["c1"],
                "decider": "user-synthetic",
                "source": "natural_language_draft"
            },
            "diff": {
                "changedFields": ["constraints"],
                "unchangedFields": ["priorityNote", "title", "owner", "acceptance", "priority"],
                "diffLines": ["constraints +1"],
                "title": { "before": "Synthetic goal", "after": "Synthetic goal", "changed": false },
                "owner": { "before": "owner-a", "after": "owner-a", "changed": false },
                "acceptance": { "before": "Acceptance", "after": "Acceptance", "changed": false },
                "priority": { "before": 1, "after": 1, "changed": false },
                "priorityNote": { "before": null, "after": null, "changed": false },
                "constraints": {
                    "before": [],
                    "after": ["c1"],
                    "added": ["c1"],
                    "removed": [],
                    "changed": true
                }
            },
            "diffLines": ["constraints +1"],
            "confirmDigest": digest
        });
        validate_goal_draft_response(&draft).expect("valid draft");
        let sanitized = sanitize_json(&draft);
        assert_eq!(sanitized["confirmDigest"], digest);
        assert!(validate_goal_draft_response(&sanitized).is_ok());

        let mut redacted = draft.clone();
        redacted["draft"]["auth_token"] = json!("synthetic-secret-token");
        let sanitized = sanitize_json(&redacted);
        assert_eq!(sanitized["draft"]["auth_token"], "REDACTED");
        assert!(!sanitized.to_string().contains("synthetic-secret-token"));

        let mut missing_digest = draft.clone();
        missing_digest
            .as_object_mut()
            .expect("obj")
            .remove("confirmDigest");
        assert_eq!(
            validate_goal_draft_response(&missing_digest),
            Err(PaError::OutputMalformed)
        );
        let mut bad_digest = draft.clone();
        bad_digest["confirmDigest"] = json!("a".repeat(64).to_uppercase());
        assert_eq!(
            validate_goal_draft_response(&bad_digest),
            Err(PaError::OutputMalformed)
        );
        assert_eq!(
            validate_goal_workspace_response(&json!({ "goals": [{ "id": "goal-1" }] })),
            Err(PaError::OutputMalformed)
        );
        let mut bad_changed_fields = draft.clone();
        bad_changed_fields["diff"]["changedFields"] = json!(1);
        assert_eq!(
            validate_goal_draft_response(&bad_changed_fields),
            Err(PaError::OutputMalformed)
        );
        let mut bad_unchanged_fields = draft.clone();
        bad_unchanged_fields["diff"]["unchangedFields"] = json!("title");
        assert_eq!(
            validate_goal_draft_response(&bad_unchanged_fields),
            Err(PaError::OutputMalformed)
        );
        let mut missing_field_diff = draft.clone();
        missing_field_diff["diff"]
            .as_object_mut()
            .expect("diff")
            .remove("title");
        assert_eq!(
            validate_goal_draft_response(&missing_field_diff),
            Err(PaError::OutputMalformed)
        );
        let mut bad_priority_diff = draft.clone();
        bad_priority_diff["diff"]["priority"]["after"] = json!("high");
        assert_eq!(
            validate_goal_draft_response(&bad_priority_diff),
            Err(PaError::OutputMalformed)
        );
        let mut bad_priority_note = draft.clone();
        bad_priority_note["diff"]["priorityNote"]["before"] = json!(1);
        assert_eq!(
            validate_goal_draft_response(&bad_priority_note),
            Err(PaError::OutputMalformed)
        );
        let mut bad_changed_flag = draft.clone();
        bad_changed_flag["diff"]["owner"]["changed"] = json!("no");
        assert_eq!(
            validate_goal_draft_response(&bad_changed_flag),
            Err(PaError::OutputMalformed)
        );
        assert_eq!(
            validate_goal_proposal_preview_response(&json!({ "kind": "clarify" })),
            Err(PaError::OutputMalformed)
        );
        assert_eq!(
            validate_goal_proposal_confirm_response(&json!({ "kind": "recorded" })),
            Err(PaError::OutputMalformed)
        );
    }

    #[test]
    fn error_codes_are_stable() {
        assert_eq!(PaError::NodeNotFound.code(), "PA_NODE_NOT_FOUND");
        assert_eq!(
            PaError::RuntimeVersionUnknown.code(),
            "PA_RUNTIME_VERSION_UNKNOWN"
        );
        assert_eq!(
            PaError::RuntimeIncompatible {
                detected: NodeVersion::parse("v22.20.0").expect("parse")
            }
            .code(),
            "PA_RUNTIME_INCOMPATIBLE"
        );
        assert_eq!(PaError::CliScriptMissing.code(), "PA_CLI_SCRIPT_MISSING");
        assert_eq!(PaError::RequestTooLarge.code(), "PA_REQUEST_TOO_LARGE");
        assert_eq!(PaError::RequestInvalid.code(), "PA_REQUEST_INVALID");
        assert_eq!(PaError::SpawnFailed.code(), "PA_CLI_SPAWN_FAILED");
        assert_eq!(PaError::ProcessFailed.code(), "PA_CLI_PROCESS_FAILED");
        assert_eq!(PaError::Timeout.code(), "PA_CLI_TIMEOUT");
        assert_eq!(PaError::Cancelled.code(), "PA_CLI_CANCELLED");
        assert_eq!(PaError::OutputTruncated.code(), "PA_OUTPUT_TRUNCATED");
        assert_eq!(PaError::OutputEmpty.code(), "PA_OUTPUT_EMPTY");
        assert_eq!(PaError::OutputMalformed.code(), "PA_OUTPUT_MALFORMED");
        assert_eq!(PaError::CliFailed.code(), "PA_CLI_FAILED");
        let rejected = PaError::CliRejected {
            code: PaCliCode::from_whitelisted("read_only").expect("whitelisted"),
        };
        assert_eq!(rejected.code(), "PA_CLI_REJECTED");
        assert_eq!(rejected.cli_code(), Some("read_only"));
        assert_eq!(PaError::CliFailed.cli_code(), None);
    }

    #[test]
    fn incompatible_runtime_display_names_required_and_detected_versions() {
        let error = PaError::RuntimeIncompatible {
            detected: NodeVersion::parse("v22.20.0").expect("parse"),
        };
        let rendered = error.to_string();
        assert!(rendered.contains("PA_RUNTIME_INCOMPATIBLE"));
        assert!(rendered.contains("24.12"));
        assert!(rendered.contains("v22.20.0"));
    }

    #[test]
    fn only_whitelisted_cli_codes_pass_through() {
        assert_eq!(
            PaCliCode::from_whitelisted("unsupported_database").map(|code| code.as_str()),
            Some("unsupported_database")
        );
        assert!(PaCliCode::from_whitelisted("invalid_or_unavailable").is_none());
        assert!(PaCliCode::from_whitelisted("").is_none());
        assert!(PaCliCode::from_whitelisted("rm -rf").is_none());
        for code in [
            "proposal_mismatch",
            "idempotency_conflict",
            "invalid_acceptance",
            "unknown_adjustment",
            "goal_mismatch",
        ] {
            assert_eq!(
                PaCliCode::from_whitelisted(code).map(|code| code.as_str()),
                Some(code)
            );
        }
    }

    #[test]
    fn cli_error_parsing_maps_whitelisted_and_unknown_codes() {
        assert_eq!(
            parse_cli_error(b"{\"error\":\"read_only\"}\n"),
            PaError::CliRejected {
                code: PaCliCode::from_whitelisted("read_only").expect("whitelisted")
            }
        );
        assert_eq!(
            parse_cli_error(b"{\"error\":\"invalid_or_unavailable\"}\n"),
            PaError::CliFailed
        );
        assert_eq!(parse_cli_error(b"not json at all"), PaError::CliFailed);
        assert_eq!(parse_cli_error(b""), PaError::CliFailed);
        assert_eq!(
            parse_cli_error(b"warning line\n{\"error\":\"unknown_task\"}\n"),
            PaError::CliRejected {
                code: PaCliCode::from_whitelisted("unknown_task").expect("whitelisted")
            }
        );
    }

    #[test]
    fn lease_env_keys_are_denied_case_insensitively() {
        assert!(is_denied_env_key("PA_LEASE_TOKEN"));
        assert!(is_denied_env_key("pa_lease_token"));
        assert!(is_denied_env_key("PA_LEASE_TASK"));
        assert!(is_denied_env_key("PA_LEASE_EPOCH"));
        assert!(is_denied_env_key("PA_LEASE_ANYTHING"));
        assert!(!is_denied_env_key("PA_HOME"));
        assert!(!is_denied_env_key("PATH"));
    }

    #[test]
    fn child_env_drops_lease_variables_and_keeps_allowlisted_keys() {
        let config = PaClientConfig::new("node", "cli.ts")
            .env("PA_LEASE_TOKEN", "synthetic-lease-token")
            .env("PA_LEASE_TASK", "task_1")
            .env("PA_PROJECTS_FILE", "synthetic-projects.json");
        let client = PaClient::new(config);
        let vars = client.child_env();
        assert!(vars
            .iter()
            .all(|(key, _)| !key.to_ascii_uppercase().starts_with("PA_LEASE_")));
        assert!(vars
            .iter()
            .any(|(key, value)| key == "PA_PROJECTS_FILE" && value == "synthetic-projects.json"));
    }

    #[test]
    fn brief_parsing_requires_every_documented_field() {
        let document = json!({
            "sequence": 12,
            "goals": [{ "id": "g1", "title": "t", "acceptance": "a", "priority": 3, "status": "open" }],
            "decisions": [{ "id": "d1", "goalId": "g1", "sourceRef": "s", "summary": "m" }],
            "tasks": [{
                "id": "t1", "goalId": "g1", "title": "tt", "owner": "hq",
                "dependsOn": ["t0"], "version": 2, "status": "ready",
                "evidence": [], "waitingFor": ["t0"]
            }]
        });
        let brief = parse_brief(&document).expect("parse");
        assert_eq!(brief.sequence, 12);
        assert_eq!(brief.goals.len(), 1);
        assert_eq!(brief.goals[0].status.as_deref(), Some("open"));
        assert_eq!(brief.decisions[0].goal_id, "g1");
        assert_eq!(brief.tasks[0].waiting_for, vec!["t0".to_owned()]);
        assert_eq!(brief.tasks[0].lease.state, LeaseState::Unknown);
        assert!(!brief.tasks[0].lease.is_known());

        for missing in ["sequence", "goals", "decisions", "tasks"] {
            let mut broken = document.clone();
            broken.as_object_mut().expect("object").remove(missing);
            assert_eq!(parse_brief(&broken), Err(PaError::OutputMalformed));
        }
    }

    #[test]
    fn brief_parsing_rejects_wrong_types_and_non_objects() {
        assert_eq!(parse_brief(&json!([])), Err(PaError::OutputMalformed));
        assert_eq!(parse_brief(&json!("brief")), Err(PaError::OutputMalformed));
        assert_eq!(
            parse_brief(&json!({ "sequence": "12", "goals": [], "decisions": [], "tasks": [] })),
            Err(PaError::OutputMalformed)
        );
        assert_eq!(
            parse_brief(&json!({ "sequence": 1, "goals": {}, "decisions": [], "tasks": [] })),
            Err(PaError::OutputMalformed)
        );
    }

    #[test]
    fn history_page_marks_the_hundred_entry_cap() {
        let entries: Vec<Value> = (1..=PA_HISTORY_PAGE_LIMIT as u64)
            .map(|seq| {
                json!({ "seq": seq, "kind": "task", "id": "t1", "at": "2026-01-01T00:00:00Z", "action": "created", "data": {} })
            })
            .collect();
        let page = parse_history(&json!({ "entries": entries })).expect("parse");
        assert_eq!(page.entries.len(), PA_HISTORY_PAGE_LIMIT);
        assert!(page.page_limit_reached);
        assert_eq!(page.next_after, Some(100));

        let short = parse_history(&json!({ "entries": [] })).expect("parse");
        assert!(!short.page_limit_reached);
        assert_eq!(short.next_after, None);
    }

    #[test]
    fn history_parsing_rejects_missing_entry_fields() {
        assert_eq!(
            parse_history(&json!({ "entries": [{ "seq": 1 }] })),
            Err(PaError::OutputMalformed)
        );
        assert_eq!(parse_history(&json!({})), Err(PaError::OutputMalformed));
    }

    #[test]
    fn lease_projection_is_unknown_without_transfer_evidence() {
        let page = parse_history(&json!({
            "entries": [
                { "seq": 1, "kind": "task", "id": "t1", "at": "2026-01-01T00:00:00Z", "action": "created", "data": {} }
            ]
        }))
        .expect("parse");
        let projection = LeaseProjection::from_history(&page);
        assert!(projection.complete);
        assert!(projection.leases.is_empty());
        let view = projection.lease_for("t1");
        assert_eq!(view.state, LeaseState::Unknown);
        assert_eq!(view.epoch, None);
        assert!(!view.truncated);
    }

    #[test]
    fn lease_projection_reads_transfer_events_without_tokens() {
        let page = parse_history(&json!({
            "entries": [
                {
                    "seq": 4, "kind": "task", "id": "t1", "at": "2026-01-01T00:00:00Z", "action": "transfer",
                    "data": { "id": "t1", "lease": { "epoch": 3, "holder": "hq", "expiresAt": 1_767_225_600_000i64 } }
                }
            ]
        }))
        .expect("parse");
        let projection = LeaseProjection::from_history(&page);
        assert!(projection.complete);
        let view = projection.lease_for("t1");
        assert_eq!(view.state, LeaseState::Known);
        assert_eq!(view.epoch, Some(3));
        assert_eq!(view.holder.as_deref(), Some("hq"));
        assert_eq!(view.expires_at, Some(1_767_225_600_000));
        assert!(!view.truncated);
    }

    #[test]
    fn lease_projection_is_unknown_when_the_page_is_truncated() {
        let mut entries: Vec<Value> = (1..=PA_HISTORY_PAGE_LIMIT as u64)
            .map(|seq| {
                json!({ "seq": seq, "kind": "task", "id": "t1", "at": "2026-01-01T00:00:00Z", "action": "created", "data": {} })
            })
            .collect();
        entries[0] = json!({
            "seq": 1, "kind": "task", "id": "t1", "at": "2026-01-01T00:00:00Z", "action": "transfer",
            "data": { "id": "t1", "lease": { "epoch": 9, "holder": "hq", "expiresAt": 1 } }
        });
        let page = parse_history(&json!({ "entries": entries })).expect("parse");
        assert!(page.page_limit_reached);
        let projection = LeaseProjection::from_history(&page);
        assert!(!projection.complete);
        let view = projection.lease_for("t1");
        assert_eq!(view.state, LeaseState::Unknown);
        assert_eq!(view.epoch, None);
        assert!(view.truncated);
    }

    #[test]
    fn transfer_entry_without_lease_payload_stays_unknown() {
        let page = parse_history(&json!({
            "entries": [
                { "seq": 1, "kind": "task", "id": "t1", "at": "2026-01-01T00:00:00Z", "action": "transfer", "data": { "id": "t1" } }
            ]
        }))
        .expect("parse");
        let projection = LeaseProjection::from_history(&page);
        assert!(projection.leases.is_empty());
        assert_eq!(projection.lease_for("t1").state, LeaseState::Unknown);
    }

    #[test]
    fn history_data_is_sanitized_before_it_leaves_the_adapter() {
        let page = parse_history(&json!({
            "entries": [{
                "seq": 1, "kind": "task", "id": "t1", "at": "2026-01-01T00:00:00Z", "action": "created",
                "data": { "auth_token": "synthetic-token-value", "note": "keep" }
            }]
        }))
        .expect("parse");
        let rendered = page.entries[0].data.to_string();
        assert!(!rendered.contains("synthetic-token-value"));
        assert!(rendered.contains("keep"));
    }

    #[test]
    fn projects_parsing_keeps_optional_fields_absent() {
        let projects = parse_projects(&json!({
            "projects": [
                { "id": "p1", "factoryId": "f1", "checks": ["lint"] },
                { "id": "p2", "factoryId": "f2", "riskLevel": "high", "baseSha": "abc123", "checks": [] }
            ]
        }))
        .expect("parse");
        assert_eq!(projects.projects[0].risk_level, None);
        assert_eq!(projects.projects[0].base_sha, None);
        assert_eq!(projects.projects[1].risk_level.as_deref(), Some("high"));
        assert_eq!(projects.projects[1].checks, Vec::<String>::new());
        assert_eq!(
            parse_projects(&json!({ "projects": [{ "id": "p1" }] })),
            Err(PaError::OutputMalformed)
        );
    }

    #[test]
    fn key_fields_fail_closed_on_malformed_pa_identifiers() {
        let windows_path = ["C:", "Users", "alice", "secret.txt"].join("\\");
        for malformed in [
            "token=synthetic-key-token".to_owned(),
            "alice@example.org".to_owned(),
            windows_path,
            ".leading-dot".to_owned(),
            "has space".to_owned(),
            "x".repeat(129),
            String::new(),
        ] {
            assert_eq!(
                parse_brief(&json!({
                    "sequence": 1,
                    "goals": [{ "id": malformed, "title": "t", "acceptance": "a", "priority": 0 }],
                    "decisions": [],
                    "tasks": []
                })),
                Err(PaError::OutputMalformed),
                "goal id {malformed:?} must fail closed"
            );
            assert_eq!(
                parse_brief(&json!({
                    "sequence": 1,
                    "goals": [],
                    "decisions": [{ "id": "d1", "goalId": "g1", "sourceRef": malformed, "summary": "s" }],
                    "tasks": []
                })),
                Err(PaError::OutputMalformed),
                "decision sourceRef {malformed:?} must fail closed"
            );
            assert_eq!(
                parse_brief(&json!({
                    "sequence": 1,
                    "goals": [],
                    "decisions": [],
                    "tasks": [{
                        "id": "t1", "goalId": "g1", "title": "t", "owner": malformed,
                        "dependsOn": [malformed], "version": 1, "status": "ready",
                        "evidence": [], "waitingFor": [malformed]
                    }]
                })),
                Err(PaError::OutputMalformed),
                "task owner/dependsOn/waitingFor {malformed:?} must fail closed"
            );
            assert_eq!(
                parse_history(&json!({
                    "entries": [{ "seq": 1, "kind": "task", "id": malformed, "at": "2026-01-01T00:00:00Z", "action": "created", "data": {} }]
                })),
                Err(PaError::OutputMalformed),
                "history id {malformed:?} must fail closed"
            );
            assert_eq!(
                parse_projects(&json!({
                    "projects": [{ "id": malformed, "factoryId": malformed, "checks": [] }]
                })),
                Err(PaError::OutputMalformed),
                "project id/factoryId {malformed:?} must fail closed"
            );
        }

        // Key-formatted values stay accepted; a 48-character hex token is
        // redacted at the DTO boundary instead of the parser.
        let hex_token = "0123456789abcdef0123456789abcdef0123456789abcdef";
        let brief = parse_brief(&json!({
            "sequence": 1,
            "goals": [{ "id": "g1", "title": "t", "acceptance": "a", "priority": 0 }],
            "decisions": [{ "id": "d1", "goalId": "g1", "sourceRef": hex_token, "summary": "s" }],
            "tasks": [{
                "id": "t1", "goalId": "g1", "title": "t", "owner": hex_token,
                "dependsOn": [hex_token], "version": 1, "status": "ready",
                "evidence": [], "waitingFor": [hex_token]
            }]
        }))
        .expect("key-formatted values must parse");
        assert_eq!(brief.decisions[0].source_ref, hex_token);
        assert!(is_valid_key("g1"));
        assert!(is_valid_key("2026-01-02T00:00:00Z"));
        assert!(is_valid_key("t0_1.2-3:4"));
        assert!(!is_valid_key("_leading"));
        assert!(!is_valid_key("has/slash"));
    }

    #[test]
    fn request_text_limit_counts_utf16_code_units_like_the_pa_cli() {
        assert!(validate_request_text(&"中".repeat(8192)).is_ok());
        assert_eq!(
            validate_request_text(&"中".repeat(8193)),
            Err(PaError::RequestInvalid)
        );
        assert!(validate_request_text(&"😀".repeat(4096)).is_ok());
        assert_eq!(
            validate_request_text(&"😀".repeat(4097)),
            Err(PaError::RequestInvalid)
        );
    }

    #[tokio::test]
    async fn run_cli_request_rejects_unregistered_ops_before_spawning_cli() {
        let client = PaClient::new(PaClientConfig::new(
            "missing-node-binary",
            "missing-cli.mjs",
        ));
        assert_eq!(
            client
                .run_cli_request("unregisteredOp", "{}".to_owned())
                .await,
            Err(PaError::RequestInvalid)
        );
    }

    #[test]
    fn task_goal_id_may_be_null_for_unassigned_tasks() {
        let task = |goal_id: Value| {
            json!({
                "id": "t1", "goalId": goal_id, "title": "无归属任务", "owner": "hq",
                "dependsOn": [], "version": 1, "status": "ready",
                "evidence": [], "waitingFor": []
            })
        };
        let unassigned = parse_task(&task(Value::Null)).expect("null goalId is allowed");
        assert_eq!(unassigned.goal_id, None);
        let assigned = parse_task(&task(json!("g1"))).expect("string goalId is allowed");
        assert_eq!(assigned.goal_id.as_deref(), Some("g1"));
        for malformed in [json!("_bad"), json!(7), json!([]), json!({})] {
            assert_eq!(
                parse_task(&task(malformed.clone())),
                Err(PaError::OutputMalformed),
                "goalId {malformed:?} must fail closed"
            );
        }
        let mut missing = task(json!("g1"));
        missing.as_object_mut().expect("object").remove("goalId");
        assert_eq!(parse_task(&missing), Err(PaError::OutputMalformed));
    }

    fn operating_view_fixture() -> Value {
        let empty_answer = |extra: Value| {
            let mut answer = json!({
                "status": "unknown",
                "sourceRefs": [],
                "sources": []
            });
            for (key, value) in extra.as_object().expect("object") {
                answer
                    .as_object_mut()
                    .expect("object")
                    .insert(key.clone(), value.clone());
            }
            answer
        };
        json!({
            "schema": "pa-operating-view/v1",
            "origin": "synthetic",
            "home": {
                "origin": "unknown",
                "currentGoal": empty_answer(json!({ "goalId": null, "title": null, "owner": null })),
                "focusDelivery": empty_answer(json!({ "focusId": null, "taskId": null, "title": null, "owner": null })),
                "progressEvidence": empty_answer(json!({ "items": [] })),
                "blocker": empty_answer(json!({ "blockerId": null, "title": null, "blocks": null, "owner": null })),
                "nextStep": empty_answer(json!({ "text": null })),
                "owner": empty_answer(json!({ "owners": [] })),
                "pendingDecision": empty_answer(json!({ "decisionId": null, "title": null, "sourceRef": null })),
                "staleSources": [{
                    "id": "synthetic-device-farm", "found": true, "label": "设备农场",
                    "kind": "device_farm_synthetic", "goalId": null, "locator": null, "state": "stale",
                    "lastCheckedAt": "2026-12-20T08:00:00Z", "synthetic": true, "origin": "synthetic"
                }]
            },
            "tree": {
                "origin": "synthetic",
                "goals": [],
                "unassignedTasks": [{
                    "identity": "unassigned:none:task:t1", "id": "t1", "title": "任务",
                    "owner": "hq", "status": "ready", "goalId": null, "projectId": null,
                    "keyResultId": null, "dependsOn": [], "artifactRefs": [],
                    "artifacts": [], "synthetic": true, "reason": "unassigned_goal"
                }],
                "associations": {
                    "strategy": "project_scoped_stable_id",
                    "unique": [{
                        "identity": "association:project:p:t:artifact:a",
                        "projectId": "p", "taskId": "t", "artifactId": "a", "occurrences": 2
                    }],
                    "duplicateReferences": 1
                },
                "exceptions": [{
                    "kind": "duplicate_reference", "identity": "duplicate-reference:p:t:a",
                    "message": "重复引用", "taskId": "t", "artifactId": "a",
                    "projectId": "p", "title": null, "occurrences": 2, "identities": []
                }],
                "counts": {
                    "goals": 0, "projects": 0, "keyResults": 0, "acceptanceItems": 0,
                    "tasks": 1, "artifacts": 1, "unassigned": 1,
                    "uniqueAssociations": 1, "duplicateReferences": 1
                }
            }
        })
    }

    #[test]
    fn operating_view_validator_accepts_documented_shape_and_fails_closed() {
        let valid = operating_view_fixture();
        validate_operating_view_response(&valid).expect("valid operating view");
        let sanitized = sanitize_json(&valid);
        validate_operating_view_response(&sanitized).expect("sanitized operating view");

        for (path, mutate) in [
            ("schema", "schema"),
            ("origin", "origin"),
            ("home", "home"),
            ("tree", "tree"),
        ] {
            let mut broken = valid.clone();
            let map = broken.as_object_mut().expect("object");
            match path {
                "schema" => {
                    map.insert("schema".to_owned(), json!("pa-operating-view/v2"));
                }
                "origin" => {
                    map.insert("origin".to_owned(), json!("unknown-origin"));
                }
                "home" => {
                    map.insert("home".to_owned(), json!([]));
                }
                _ => {
                    map.insert("tree".to_owned(), json!({}));
                }
            }
            assert_eq!(
                validate_operating_view_response(&broken),
                Err(PaError::OutputMalformed),
                "mutated {mutate} must fail closed"
            );
        }

        for locator in [
            json!("https://example.invalid/device-farm"),
            json!("receipts/device-farm"),
        ] {
            let mut with_locator = valid.clone();
            with_locator["home"]["staleSources"][0]["locator"] = locator;
            validate_operating_view_response(&with_locator).expect("safe locator accepted");
        }

        for (label, pointer, replacement) in [
            ("home origin", "/home/origin", json!("invalid")),
            (
                "answer status",
                "/home/currentGoal/status",
                json!("unknownish"),
            ),
            ("source shape", "/home/staleSources/0/found", json!("yes")),
            (
                "source locator type",
                "/home/staleSources/0/locator",
                json!(3),
            ),
            (
                "source locator scheme",
                "/home/staleSources/0/locator",
                json!("javascript:alert(1)"),
            ),
            (
                "source locator whitespace",
                "/home/staleSources/0/locator",
                json!("https://example.invalid/a b"),
            ),
            ("focus delivery shape", "/home/focusDelivery", json!([])),
            (
                "focus delivery title",
                "/home/focusDelivery/title",
                json!(7),
            ),
            ("nullable goalId", "/home/currentGoal/goalId", json!(3)),
            (
                "progress items",
                "/home/progressEvidence/items",
                json!("item"),
            ),
            ("owner entries", "/home/owner/owners", json!({})),
            (
                "unassigned reason",
                "/tree/unassignedTasks/0/reason",
                json!("other"),
            ),
            (
                "unassigned task status",
                "/tree/unassignedTasks/0/status",
                json!(null),
            ),
            (
                "association type",
                "/tree/associations/unique/0/occurrences",
                json!("2"),
            ),
            (
                "association strategy",
                "/tree/associations/strategy",
                json!("other"),
            ),
            (
                "exception kind enum",
                "/tree/exceptions/0/kind",
                json!("other"),
            ),
            (
                "exception identity",
                "/tree/exceptions/0/identities",
                json!("t"),
            ),
            ("counts value", "/tree/counts/tasks", json!("1")),
            (
                "counts missing",
                "/tree/counts/duplicateReferences",
                Value::Null,
            ),
        ] {
            let mut broken = valid.clone();
            let target = broken
                .pointer_mut(pointer)
                .unwrap_or_else(|| panic!("pointer {pointer} exists"));
            *target = replacement;
            if label == "counts missing" {
                broken
                    .pointer_mut("/tree/counts")
                    .expect("counts")
                    .as_object_mut()
                    .expect("counts object")
                    .remove("duplicateReferences");
            }
            assert_eq!(
                validate_operating_view_response(&broken),
                Err(PaError::OutputMalformed),
                "mutated {label} must fail closed"
            );
        }
    }

    fn adjustment_execution_fixture() -> Value {
        let receipt = |name: &str| {
            json!({
                "id": format!("{name}-receipt"),
                "recipient": "owner-synthetic",
                "deliveredAt": "2026-12-21T00:01:00Z",
                "sourceRef": format!("source-{name}-synthetic"),
                "origin": "synthetic"
            })
        };
        let update = json!({
            "id": "update-receipt",
            "before": {
                "title": "目标",
                "owner": "owner-synthetic",
                "acceptance": "验收",
                "priority": 10,
                "constraints": ["c1"]
            },
            "after": {
                "title": "目标",
                "owner": "owner-synthetic",
                "acceptance": "验收",
                "priority": 10,
                "constraints": ["c1", "c2"],
                "priorityNote": "优先"
            },
            "changedFields": ["constraints", "priorityNote"],
            "updatedAt": "2026-12-21T00:02:00Z",
            "decider": "user-synthetic",
            "sourceRef": "source-update-synthetic",
            "beforeRevision": 1,
            "afterRevision": 2,
            "origin": "synthetic"
        });
        let execution = json!({
            "id": "exec-receipt",
            "taskId": "task-synthetic",
            "taskTitle": "任务",
            "owner": "worker-synthetic",
            "plan": "计划",
            "status": "accepted",
            "acceptedAt": "2026-12-21T00:03:00Z",
            "sourceRef": "source-exec-synthetic",
            "origin": "synthetic"
        });
        let interface = |channel: &str, state: &str, available: Value| {
            json!({
                "channel": channel,
                "state": state,
                "available": available,
                "reason": null,
                "checkedAt": "2026-12-21T00:00:00Z",
                "sourceRef": "source-interface-synthetic",
                "origin": "synthetic"
            })
        };
        json!({
            "schema": "pa-adjustment-execution/v1",
            "origin": "synthetic",
            "writeInterface": [
                interface("delivery", "available", json!(true)),
                interface("order_update", "available", json!(true)),
                interface("execution", "available", json!(true))
            ],
            "items": [
                {
                    "adjustmentId": "adj-synthetic",
                    "goalId": "goal-1",
                    "goalTitle": "目标",
                    "decider": "user-synthetic",
                    "decidedAt": "2026-12-21T00:00:00Z",
                    "confirmationKind": "recorded",
                    "baseRevision": 1,
                    "resultRevision": 2,
                    "origin": "synthetic",
                    "delivered": {
                        "state": "verified",
                        "verified": true,
                        "receipt": receipt("delivery"),
                        "reason": null
                    },
                    "orderUpdated": {
                        "state": "verified",
                        "verified": true,
                        "update": update,
                        "reason": null
                    },
                    "execution": {
                        "state": "verified",
                        "verified": true,
                        "receipt": execution,
                        "reason": null
                    },
                    "pendingSync": { "pending": false, "reasons": [] }
                },
                {
                    "adjustmentId": "adj-pending",
                    "goalId": "goal-1",
                    "goalTitle": "目标",
                    "decider": "user-synthetic",
                    "decidedAt": "2026-12-21T00:00:00Z",
                    "confirmationKind": "recorded",
                    "baseRevision": 1,
                    "resultRevision": 2,
                    "origin": "unknown",
                    "delivered": {
                        "state": "pending_sync",
                        "verified": false,
                        "receipt": null,
                        "reason": "delivery_receipt_missing"
                    },
                    "orderUpdated": {
                        "state": "pending_sync",
                        "verified": false,
                        "update": null,
                        "reason": "order_update_receipt_missing"
                    },
                    "execution": {
                        "state": "pending_sync",
                        "verified": false,
                        "receipt": null,
                        "reason": "execution_receipt_missing"
                    },
                    "pendingSync": {
                        "pending": true,
                        "reasons": [
                            "delivery_receipt_missing",
                            "order_update_receipt_missing",
                            "execution_receipt_missing"
                        ]
                    }
                }
            ],
            "counts": {
                "adjustments": 2,
                "delivered": 1,
                "orderUpdated": 1,
                "executionVerified": 1,
                "pendingSync": 1
            },
            "exceptions": [{
                "kind": "unknown_adjustment",
                "identity": "deliveryReceipt:orphan-synthetic",
                "message": "证据引用了未确认的调整",
                "adjustmentId": "adj-missing",
                "receiptId": "orphan-synthetic"
            }]
        })
    }

    #[test]
    fn adjustment_execution_validator_accepts_documented_shape_and_mutations() {
        let valid = adjustment_execution_fixture();
        validate_adjustment_execution_response(&valid).expect("valid adjustment execution");
        let sanitized = sanitize_json(&valid);
        validate_adjustment_execution_response(&sanitized).expect("sanitized execution view");

        // Pending stage that already carries an assigned receipt is valid.
        let mut assigned_pending = valid.clone();
        assigned_pending["items"][1]["execution"] = json!({
            "state": "pending_sync",
            "verified": false,
            "receipt": {
                "id": "exec-assigned",
                "taskId": "task-synthetic",
                "taskTitle": "任务",
                "owner": "worker-synthetic",
                "plan": "计划",
                "status": "assigned",
                "acceptedAt": null,
                "sourceRef": "source-exec-synthetic",
                "origin": "synthetic"
            },
            "reason": "execution_acceptance_missing"
        });
        assigned_pending["items"][1]["pendingSync"]["reasons"] = json!([
            "delivery_receipt_missing",
            "order_update_receipt_missing",
            "execution_acceptance_missing"
        ]);
        validate_adjustment_execution_response(&assigned_pending)
            .expect("assigned execution receipt pending acceptance is valid");

        // Unchanged adjustments never accept a verified order update; a
        // supplied update is surfaced as an order_update_no_change error.
        let mut unchanged_error = valid.clone();
        unchanged_error["items"][0]["confirmationKind"] = json!("unchanged");
        unchanged_error["items"][0]["resultRevision"] = json!(1);
        unchanged_error["items"][0]["orderUpdated"]["state"] = json!("error");
        unchanged_error["items"][0]["orderUpdated"]["verified"] = json!(false);
        unchanged_error["items"][0]["orderUpdated"]["reason"] = json!("order_update_no_change");
        unchanged_error["counts"]["orderUpdated"] = json!(0);
        validate_adjustment_execution_response(&unchanged_error)
            .expect("unchanged adjustment with an order update error is valid");

        let mutations: Vec<(&str, Value, Box<dyn Fn(&mut Value)>)> = vec![
            (
                "schema",
                valid.clone(),
                Box::new(|doc| doc["schema"] = json!("pa-adjustment-execution/v2")),
            ),
            (
                "origin enum",
                valid.clone(),
                Box::new(|doc| doc["origin"] = json!("local")),
            ),
            (
                "write interface count",
                valid.clone(),
                Box::new(|doc| {
                    doc["writeInterface"].as_array_mut().unwrap().pop();
                }),
            ),
            (
                "write interface duplicate channel",
                valid.clone(),
                Box::new(|doc| doc["writeInterface"][1]["channel"] = json!("delivery")),
            ),
            (
                "write interface state/available mismatch",
                valid.clone(),
                Box::new(|doc| doc["writeInterface"][0]["available"] = json!(false)),
            ),
            (
                "write interface unknown origin",
                valid.clone(),
                Box::new(|doc| doc["writeInterface"][0]["origin"] = json!("unknown")),
            ),
            (
                "write interface missing timestamp",
                valid.clone(),
                Box::new(|doc| doc["writeInterface"][0]["checkedAt"] = json!("not-a-timestamp")),
            ),
            (
                "item timestamp",
                valid.clone(),
                Box::new(|doc| doc["items"][0]["decidedAt"] = json!("2026-13-40T99:00:00Z")),
            ),
            (
                "item confirmation kind",
                valid.clone(),
                Box::new(|doc| doc["items"][0]["confirmationKind"] = json!("accepted")),
            ),
            (
                "item revision consistency",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["confirmationKind"] = json!("unchanged");
                }),
            ),
            (
                "item origin enum",
                valid.clone(),
                Box::new(|doc| doc["items"][0]["origin"] = json!("local")),
            ),
            (
                "stage verified bool mismatch",
                valid.clone(),
                Box::new(|doc| doc["items"][0]["delivered"]["verified"] = json!(false)),
            ),
            (
                "verified stage with reason",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["delivered"]["reason"] = json!("delivery_receipt_missing");
                }),
            ),
            (
                "verified stage missing receipt",
                valid.clone(),
                Box::new(|doc| doc["items"][0]["execution"]["receipt"] = Value::Null),
            ),
            (
                "pending reason disagrees with interface",
                valid.clone(),
                Box::new(|doc| {
                    doc["writeInterface"][0]["state"] = json!("unavailable");
                    doc["writeInterface"][0]["available"] = json!(false);
                }),
            ),
            (
                "error stage missing evidence",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["delivered"]["state"] = json!("error");
                    doc["items"][0]["delivered"]["verified"] = json!(false);
                    doc["items"][0]["delivered"]["reason"] = json!("recipient_not_owner");
                    doc["items"][0]["delivered"]["receipt"] = Value::Null;
                }),
            ),
            (
                "error stage wrong reason family",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["delivered"]["state"] = json!("error");
                    doc["items"][0]["delivered"]["verified"] = json!(false);
                    doc["items"][0]["delivered"]["reason"] = json!("task_not_found");
                }),
            ),
            (
                "pendingSync pending mismatch",
                valid.clone(),
                Box::new(|doc| doc["items"][1]["pendingSync"]["pending"] = json!(false)),
            ),
            (
                "pendingSync reasons mismatch",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][1]["pendingSync"]["reasons"] =
                        json!(["delivery_receipt_missing", "order_update_receipt_missing"]);
                }),
            ),
            (
                "pendingSync unknown reason",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][1]["pendingSync"]["reasons"] = json!(["other_reason"]);
                }),
            ),
            (
                "counts delivered mismatch",
                valid.clone(),
                Box::new(|doc| doc["counts"]["delivered"] = json!(2)),
            ),
            (
                "counts missing",
                valid.clone(),
                Box::new(|doc| {
                    doc["counts"].as_object_mut().unwrap().remove("pendingSync");
                }),
            ),
            (
                "exception kind",
                valid.clone(),
                Box::new(|doc| doc["exceptions"][0]["kind"] = json!("other")),
            ),
            (
                "exception empty identity",
                valid.clone(),
                Box::new(|doc| doc["exceptions"][0]["identity"] = json!("")),
            ),
            (
                "delivery receipt timestamp",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["delivered"]["receipt"]["deliveredAt"] =
                        json!("2026-12-21 00:01:00");
                }),
            ),
            (
                "delivery receipt recipient key",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["delivered"]["receipt"]["recipient"] = json!("bad recipient");
                }),
            ),
            (
                "delivery receipt origin enum",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["delivered"]["receipt"]["origin"] = json!("mixed");
                }),
            ),
            (
                "update before missing field",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["orderUpdated"]["update"]["before"]
                        .as_object_mut()
                        .unwrap()
                        .remove("acceptance");
                }),
            ),
            (
                "update changedFields invalid",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["orderUpdated"]["update"]["changedFields"] =
                        json!(["unknownField"]);
                }),
            ),
            (
                "verified update empty changedFields",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["orderUpdated"]["update"]["changedFields"] = json!([]);
                }),
            ),
            (
                "verified update after equals before",
                valid.clone(),
                Box::new(|doc| {
                    let before = doc["items"][0]["orderUpdated"]["update"]["before"].clone();
                    doc["items"][0]["orderUpdated"]["update"]["after"] = before;
                }),
            ),
            (
                "verified update changedFields wrong field",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["orderUpdated"]["update"]["changedFields"] = json!(["title"]);
                }),
            ),
            (
                "verified update changedFields missing diff",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["orderUpdated"]["update"]["changedFields"] =
                        json!(["constraints"]);
                }),
            ),
            (
                "verified update changedFields order mismatch",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["orderUpdated"]["update"]["changedFields"] =
                        json!(["priorityNote", "constraints"]);
                }),
            ),
            (
                "verified update changedFields extra unchanged",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["orderUpdated"]["update"]["changedFields"] =
                        json!(["constraints", "priorityNote", "title"]);
                }),
            ),
            (
                "verified update beforeRevision mismatch",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["orderUpdated"]["update"]["beforeRevision"] = json!(2);
                    doc["items"][0]["orderUpdated"]["update"]["afterRevision"] = json!(3);
                }),
            ),
            (
                "verified update afterRevision mismatch",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["orderUpdated"]["update"]["afterRevision"] = json!(3);
                }),
            ),
            (
                "verified update beforeRevision null",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["orderUpdated"]["update"]["beforeRevision"] = Value::Null;
                }),
            ),
            (
                "verified update on unchanged item",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["confirmationKind"] = json!("unchanged");
                    doc["items"][0]["resultRevision"] = json!(1);
                    doc["items"][0]["orderUpdated"]["update"]["beforeRevision"] = json!(1);
                    doc["items"][0]["orderUpdated"]["update"]["afterRevision"] = json!(1);
                }),
            ),
            (
                "error no_change with actual changes",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["orderUpdated"]["state"] = json!("error");
                    doc["items"][0]["orderUpdated"]["verified"] = json!(false);
                    doc["items"][0]["orderUpdated"]["reason"] = json!("order_update_no_change");
                }),
            ),
            (
                "update beforeRevision zero",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["orderUpdated"]["update"]["beforeRevision"] = json!(0);
                }),
            ),
            (
                "execution receipt status accepted null acceptedAt",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["execution"]["receipt"]["acceptedAt"] = Value::Null;
                }),
            ),
            (
                "execution receipt assigned with acceptedAt",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["execution"]["receipt"]["status"] = json!("assigned");
                }),
            ),
            (
                "verified execution assigned",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["execution"]["receipt"]["status"] = json!("assigned");
                    doc["items"][0]["execution"]["receipt"]["acceptedAt"] = Value::Null;
                }),
            ),
            (
                "execution taskId key",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["execution"]["receipt"]["taskId"] = json!("bad task");
                }),
            ),
            (
                "execution taskTitle type",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["execution"]["receipt"]["taskTitle"] = json!(3);
                }),
            ),
            (
                "execution origin enum",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["execution"]["receipt"]["origin"] = json!("mixed");
                }),
            ),
            (
                "execution pending acceptance missing receipt",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][1]["execution"]["reason"] = json!("execution_acceptance_missing");
                    doc["items"][1]["pendingSync"]["reasons"] = json!([
                        "delivery_receipt_missing",
                        "order_update_receipt_missing",
                        "execution_acceptance_missing"
                    ]);
                }),
            ),
            (
                "item goalTitle type",
                valid.clone(),
                Box::new(|doc| doc["items"][0]["goalTitle"] = json!(7)),
            ),
            (
                "item adjustmentId key",
                valid.clone(),
                Box::new(|doc| doc["items"][0]["adjustmentId"] = json!("bad id")),
            ),
            (
                "item missing execution stage",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0].as_object_mut().unwrap().remove("execution");
                }),
            ),
            (
                "item missing pendingSync",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]
                        .as_object_mut()
                        .unwrap()
                        .remove("pendingSync");
                }),
            ),
            (
                "delivery receipt missing sourceRef",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["delivered"]["receipt"]
                        .as_object_mut()
                        .unwrap()
                        .remove("sourceRef");
                }),
            ),
            (
                "update after extra key",
                valid.clone(),
                Box::new(|doc| {
                    doc["items"][0]["orderUpdated"]["update"]["after"]["unexpected"] = json!("x");
                }),
            ),
            (
                "write interface reason type",
                valid.clone(),
                Box::new(|doc| doc["writeInterface"][0]["reason"] = json!(3)),
            ),
            (
                "exception receiptId type",
                valid.clone(),
                Box::new(|doc| doc["exceptions"][0]["receiptId"] = json!(9)),
            ),
        ];
        for (label, mut document, mutate) in mutations {
            mutate(&mut document);
            assert_eq!(
                validate_adjustment_execution_response(&document),
                Err(PaError::OutputMalformed),
                "mutated {label} must fail closed"
            );
        }
    }

    fn delivery_acceptance_fixture() -> Value {
        let item = |id: &str,
                    title: &str,
                    result: &str,
                    label: &str,
                    kind: &str,
                    reason: Value,
                    detail: Value| {
            json!({
                "id": id,
                "title": title,
                "result": result,
                "label": label,
                "evidenceKind": kind,
                "evidenceOrigin": "synthetic",
                "detail": detail,
                "reason": reason,
                "source": "evidence"
            })
        };
        let deliverable = |id: &str,
                           verdict: &str,
                           verdict_label: &str,
                           artifact: Value,
                           items: Vec<Value>,
                           missing: Vec<Value>,
                           evidence: Value| {
            json!({
                "id": id,
                "title": format!("交付物 {id}"),
                "owner": "worker-synthetic",
                "goalId": null,
                "origin": "synthetic",
                "artifact": artifact,
                "verdict": verdict,
                "verdictLabel": verdict_label,
                "missingItems": missing,
                "items": items,
                "technical": {
                    "verdict": verdict,
                    "verdictLabel": verdict_label,
                    "note": "技术结论由交付证据与逐条判定派生，不包含本人审美判断。"
                },
                "aesthetic": {
                    "state": "pending_user",
                    "label": "待用户判断",
                    "decidedBy": null,
                    "note": "审美判断由本人给出；技术结论不替代本人审美判断。"
                },
                "evidence": evidence,
                "recordedAt": "2026-12-21T00:00:00Z"
            })
        };
        let open_artifact = json!({
            "ref": "pico-local-av-v1/manifest.json",
            "kind": "app_build",
            "summary": "合成交付物",
            "openable": true,
            "openMode": "read_only_locator",
            "reason": null,
            "readOnly": true
        });
        let synthetic_artifact = json!({
            "ref": "synthetic://artifacts/pico-local-av-v1-screenshot",
            "kind": "app_build",
            "summary": "合成交付物（未落盘）",
            "openable": false,
            "openMode": "synthetic_preview",
            "reason": "synthetic_artifact_not_materialized",
            "readOnly": true
        });
        let qualified = deliverable(
            "qualified-delivery",
            "passed",
            "通过",
            open_artifact.clone(),
            vec![
                item(
                    "dev_complete",
                    "开发完成",
                    "passed",
                    "通过",
                    "dev_complete",
                    json!(null),
                    json!(null),
                ),
                item(
                    "offline_test",
                    "离线测试",
                    "passed",
                    "通过",
                    "offline_test",
                    json!(null),
                    json!(null),
                ),
                item(
                    "real_device",
                    "真实设备验证",
                    "passed",
                    "通过",
                    "real_device",
                    json!(null),
                    json!(null),
                ),
            ],
            vec![],
            json!({
                "devComplete": "passed", "offlineTests": "passed",
                "realDeviceVerification": "passed", "onlyScreenshot": false
            }),
        );
        let half_fixed = deliverable(
            "half-fixed-checks-pass",
            "rejected",
            "退回缺项（未通过）",
            open_artifact.clone(),
            vec![
                item(
                    "dev_complete",
                    "开发完成",
                    "passed",
                    "通过",
                    "dev_complete",
                    json!(null),
                    json!(null),
                ),
                item(
                    "offline_test",
                    "离线测试",
                    "passed",
                    "通过",
                    "offline_test",
                    json!(null),
                    json!(null),
                ),
                item(
                    "real_device",
                    "真实设备验证",
                    "pending_verification",
                    "待验证",
                    "real_device",
                    json!(null),
                    json!(null),
                ),
                item(
                    "crit-stream",
                    "串流等待新版 SDK 条件可见",
                    "failed",
                    "未通过",
                    "real_device",
                    json!(null),
                    json!("缺项：恢复条件未记录"),
                ),
            ],
            vec![json!({
                "itemId": "crit-stream",
                "title": "串流等待新版 SDK 条件可见",
                "detail": "缺项：恢复条件未记录"
            })],
            json!({
                "devComplete": "passed", "offlineTests": "passed",
                "realDeviceVerification": "unknown", "onlyScreenshot": false
            }),
        );
        let screenshot_only = deliverable(
            "screenshot-only",
            "pending_verification",
            "待验证",
            synthetic_artifact,
            vec![
                item(
                    "dev_complete",
                    "开发完成",
                    "pending_verification",
                    "待验证",
                    "dev_complete",
                    json!(null),
                    json!("开发尚未完成，待补齐后再验收"),
                ),
                item(
                    "offline_test",
                    "离线测试",
                    "pending_verification",
                    "待验证",
                    "offline_test",
                    json!(null),
                    json!("证据状态未知，保持待验证"),
                ),
                item(
                    "real_device",
                    "真实设备验证",
                    "pending_verification",
                    "待验证",
                    "screenshot",
                    json!("screenshot_not_real_run"),
                    json!("仅有截图，不能替代真实运行验证"),
                ),
            ],
            vec![],
            json!({
                "devComplete": "failed", "offlineTests": "unknown",
                "realDeviceVerification": "unknown", "onlyScreenshot": true
            }),
        );
        json!({
            "schema": "pa-delivery-acceptance/v1",
            "origin": "synthetic",
            "deliverables": [qualified, half_fixed, screenshot_only],
            "counts": {
                "deliverables": 3,
                "passed": 1,
                "rejected": 1,
                "pendingVerification": 1,
                "items": 10,
                "itemsPassed": 5,
                "itemsFailed": 1,
                "itemsPendingVerification": 4,
                "itemsPendingUser": 0,
                "itemsPlatformLimited": 0,
                "toolReceipts": 1,
                "toolReceiptsValid": 1,
                "toolReceiptsInvalid": 0
            },
            "toolEvidence": {
                "role": "tool_evidence",
                "countedAsProductAcceptance": false,
                "note": "工具证据不计入产品验收页。",
                "receipts": [{
                    "id": "tool-receipt-1",
                    "receiptId": "receipt-synthetic-001",
                    "isolation": "synthetic",
                    "trials": 2,
                    "valid": true,
                    "errors": [],
                    "summary": {
                        "total": 2, "passed": 2, "failed": 0, "timeout": 0,
                        "rollback": 0, "error": 0, "denominator": 2
                    },
                    "graderIndependent": true,
                    "manifestSha256": "e".repeat(64),
                    "countedAsProductAcceptance": false,
                    "recordedAt": "2026-12-21T00:00:00Z"
                }]
            },
            "exceptions": []
        })
    }

    #[test]
    fn delivery_acceptance_validator_accepts_documented_shape_and_fails_closed() {
        let valid = delivery_acceptance_fixture();
        validate_delivery_acceptance_response(&valid).expect("valid delivery acceptance");
        let sanitized = sanitize_json(&valid);
        validate_delivery_acceptance_response(&sanitized).expect("sanitized delivery acceptance");

        let mutations: Vec<(&str, Box<dyn Fn(&mut Value)>)> = vec![
            (
                "schema",
                Box::new(|doc| doc["schema"] = json!("pa-delivery-acceptance/v2")),
            ),
            ("origin", Box::new(|doc| doc["origin"] = json!("invalid"))),
            ("extra root key", Box::new(|doc| doc["extra"] = json!(true))),
            (
                "counts mismatch",
                Box::new(|doc| doc["counts"]["passed"] = json!(2)),
            ),
            (
                "rejected without missing items",
                Box::new(|doc| doc["deliverables"][1]["missingItems"] = json!([])),
            ),
            (
                "passed with pending item",
                Box::new(|doc| {
                    doc["deliverables"][0]["items"][2]["result"] = json!("pending_verification");
                    doc["deliverables"][0]["items"][2]["label"] = json!("待验证");
                }),
            ),
            (
                "screenshot evidence passed",
                Box::new(|doc| {
                    doc["deliverables"][2]["items"][2]["result"] = json!("passed");
                    doc["deliverables"][2]["items"][2]["label"] = json!("通过");
                    doc["deliverables"][2]["items"][2]["reason"] = json!(null);
                }),
            ),
            (
                "manual evidence passed",
                Box::new(|doc| {
                    doc["deliverables"][0]["items"][0]["evidenceKind"] = json!("manual");
                }),
            ),
            (
                "platform limitation without justification",
                Box::new(|doc| {
                    doc["deliverables"][0]["items"][0]["result"] =
                        json!("platform_limited_justified");
                    doc["deliverables"][0]["items"][0]["label"] = json!("有依据的平台受限");
                    doc["deliverables"][0]["items"][0]["evidenceKind"] = json!("platform_limit");
                    doc["deliverables"][0]["items"][0]["detail"] = json!(null);
                }),
            ),
            (
                "aesthetic auto-decided",
                Box::new(|doc| {
                    doc["deliverables"][0]["aesthetic"]["state"] = json!("passed");
                }),
            ),
            (
                "technical verdict mismatch",
                Box::new(|doc| {
                    doc["deliverables"][0]["technical"]["verdict"] = json!("rejected");
                }),
            ),
            (
                "artifact unsafe locator marked openable",
                Box::new(|doc| {
                    doc["deliverables"][0]["artifact"]["ref"] = json!("../escape");
                }),
            ),
            (
                "artifact unopenable but open mode set",
                Box::new(|doc| {
                    doc["deliverables"][0]["artifact"]["openable"] = json!(false);
                    doc["deliverables"][0]["artifact"]["reason"] = json!("unsafe_artifact_locator");
                }),
            ),
            (
                "screenshot-only marked passed",
                Box::new(|doc| {
                    doc["deliverables"][2]["evidence"]["onlyScreenshot"] = json!(true);
                    doc["deliverables"][2]["verdict"] = json!("passed");
                    doc["deliverables"][2]["verdictLabel"] = json!("通过");
                    doc["deliverables"][2]["technical"]["verdict"] = json!("passed");
                    doc["deliverables"][2]["technical"]["verdictLabel"] = json!("通过");
                }),
            ),
            (
                "synthetic locator marked openable",
                Box::new(|doc| {
                    doc["deliverables"][2]["artifact"]["openable"] = json!(true);
                    doc["deliverables"][2]["artifact"]["reason"] = json!(null);
                }),
            ),
            (
                "safe relative artifact labeled unsafe",
                Box::new(|doc| {
                    doc["deliverables"][0]["artifact"] = json!({
                        "ref": "pico-local-av-v1/manifest.json",
                        "kind": "app_build",
                        "summary": "合成交付物",
                        "openable": false,
                        "openMode": "unavailable",
                        "reason": "unsafe_artifact_locator",
                        "readOnly": true
                    });
                    doc["deliverables"][0]["verdict"] = json!("pending_verification");
                    doc["deliverables"][0]["verdictLabel"] = json!("待验证");
                    doc["deliverables"][0]["technical"]["verdict"] = json!("pending_verification");
                    doc["deliverables"][0]["technical"]["verdictLabel"] = json!("待验证");
                    doc["counts"]["passed"] = json!(0);
                    doc["counts"]["pendingVerification"] = json!(2);
                }),
            ),
            (
                "screenshot-only real_device item passed with matching counts",
                Box::new(|doc| {
                    doc["deliverables"][2]["items"][2]["result"] = json!("passed");
                    doc["deliverables"][2]["items"][2]["label"] = json!("通过");
                    doc["deliverables"][2]["items"][2]["reason"] = json!(null);
                    doc["counts"]["itemsPassed"] = json!(6);
                    doc["counts"]["itemsPendingVerification"] = json!(3);
                }),
            ),
            (
                "screenshot-only real_device item kind mismatch",
                Box::new(|doc| {
                    doc["deliverables"][2]["items"][2]["evidenceKind"] = json!("real_device");
                }),
            ),
            (
                "evidence real device status disagrees with item",
                Box::new(|doc| {
                    doc["deliverables"][0]["evidence"]["realDeviceVerification"] = json!("unknown");
                }),
            ),
            (
                "evidence offline tests status disagrees with item",
                Box::new(|doc| {
                    doc["deliverables"][0]["evidence"]["offlineTests"] = json!("failed");
                }),
            ),
            (
                "evidence dev complete status disagrees with item",
                Box::new(|doc| {
                    doc["deliverables"][0]["evidence"]["devComplete"] = json!("failed");
                }),
            ),
            (
                "missing mandatory evidence item",
                Box::new(|doc| {
                    doc["deliverables"][0]["items"]
                        .as_array_mut()
                        .unwrap()
                        .remove(1);
                    doc["counts"]["items"] = json!(9);
                    doc["counts"]["itemsPassed"] = json!(4);
                }),
            ),
            (
                "tool evidence counted as product acceptance",
                Box::new(|doc| {
                    doc["toolEvidence"]["countedAsProductAcceptance"] = json!(true);
                }),
            ),
            (
                "tool receipt counted as product acceptance",
                Box::new(|doc| {
                    doc["toolEvidence"]["receipts"][0]["countedAsProductAcceptance"] = json!(true);
                }),
            ),
            (
                "tool receipt valid with errors",
                Box::new(|doc| {
                    doc["toolEvidence"]["receipts"][0]["errors"] = json!(["unexpected"]);
                }),
            ),
            (
                "tool receipt invalid without errors",
                Box::new(|doc| {
                    doc["toolEvidence"]["receipts"][0]["valid"] = json!(false);
                }),
            ),
            (
                "tool receipt summary inconsistent",
                Box::new(|doc| {
                    doc["toolEvidence"]["receipts"][0]["summary"]["passed"] = json!(1);
                }),
            ),
            (
                "exception unknown kind",
                Box::new(|doc| {
                    doc["exceptions"] = json!([{
                        "kind": "other", "identity": "x", "message": "y"
                    }]);
                }),
            ),
            (
                "request JSON",
                Box::new(|doc| {
                    assert_eq!(
                        PaReadOnlyOp::DeliveryAcceptance.to_request_json(),
                        "{\"op\":\"deliveryAcceptance\"}"
                    );
                    assert!(PA_READ_ONLY_OPS.contains(&"deliveryAcceptance"));
                    assert_eq!(
                        PaReadOnlyOp::DeliveryAcceptance.as_str(),
                        "deliveryAcceptance"
                    );
                    doc["schema"] = json!("broken");
                }),
            ),
        ];
        for (label, mutate) in mutations {
            let mut document = valid.clone();
            mutate(&mut document);
            assert_eq!(
                validate_delivery_acceptance_response(&document),
                Err(PaError::OutputMalformed),
                "mutated {label} must fail closed"
            );
        }

        // Pending verdict with no pending items and an openable artifact is invalid.
        let mut inconsistent_pending = valid.clone();
        inconsistent_pending["deliverables"][0]["verdict"] = json!("pending_verification");
        inconsistent_pending["deliverables"][0]["verdictLabel"] = json!("待验证");
        inconsistent_pending["deliverables"][0]["technical"]["verdict"] =
            json!("pending_verification");
        inconsistent_pending["deliverables"][0]["technical"]["verdictLabel"] = json!("待验证");
        assert_eq!(
            validate_delivery_acceptance_response(&inconsistent_pending),
            Err(PaError::OutputMalformed)
        );

        // Pending verdict is valid when the artifact is not openable.
        let mut unopenable = valid.clone();
        unopenable["deliverables"][0]["artifact"] = json!({
            "ref": "../escape", "kind": "app_build", "summary": "合成交付物",
            "openable": false, "openMode": "unavailable",
            "reason": "unsafe_artifact_locator", "readOnly": true
        });
        unopenable["deliverables"][0]["verdict"] = json!("pending_verification");
        unopenable["deliverables"][0]["verdictLabel"] = json!("待验证");
        unopenable["deliverables"][0]["technical"]["verdict"] = json!("pending_verification");
        unopenable["deliverables"][0]["technical"]["verdictLabel"] = json!("待验证");
        unopenable["counts"]["passed"] = json!(0);
        unopenable["counts"]["pendingVerification"] = json!(2);
        validate_delivery_acceptance_response(&unopenable).expect("unopenable stays pending");

        // Pending verdict is also valid for a missing/unreachable relative artifact.
        let mut unreachable = valid.clone();
        unreachable["deliverables"][0]["artifact"] = json!({
            "ref": "pico-local-av-v1/missing.json", "kind": "app_build",
            "summary": "合成交付物", "openable": false,
            "openMode": "unavailable", "reason": "artifact_unreachable", "readOnly": true
        });
        unreachable["deliverables"][0]["verdict"] = json!("pending_verification");
        unreachable["deliverables"][0]["verdictLabel"] = json!("待验证");
        unreachable["deliverables"][0]["technical"]["verdict"] = json!("pending_verification");
        unreachable["deliverables"][0]["technical"]["verdictLabel"] = json!("待验证");
        unreachable["counts"]["passed"] = json!(0);
        unreachable["counts"]["pendingVerification"] = json!(2);
        validate_delivery_acceptance_response(&unreachable)
            .expect("unreachable artifact stays pending");
        let mut unreachable_removed = unreachable.clone();
        unreachable_removed["deliverables"][0]["verdict"] = json!("passed");
        unreachable_removed["deliverables"][0]["verdictLabel"] = json!("通过");
        unreachable_removed["deliverables"][0]["technical"]["verdict"] = json!("passed");
        unreachable_removed["deliverables"][0]["technical"]["verdictLabel"] = json!("通过");
        unreachable_removed["counts"]["passed"] = json!(1);
        unreachable_removed["counts"]["pendingVerification"] = json!(1);
        assert_eq!(
            validate_delivery_acceptance_response(&unreachable_removed),
            Err(PaError::OutputMalformed)
        );
    }

    #[test]
    fn outcome_progress_validator_accepts_documented_shape_and_fails_closed() {
        fn valid_outcome_progress() -> Value {
            let counts = json!({
                "valid": 1, "missing": 0, "expired": 0, "untested": 0,
                "failed": 0, "unreachable": 0, "unknown": 0
            });
            json!({
                "schema": "pa-outcome-progress/v1",
                "origin": "synthetic",
                "scopeProjectId": null,
                "stages": [
                    {
                        "id": "accepted", "label": "已接手", "numerator": 1,
                        "denominator": 1, "evidenceStatus": "valid",
                        "evidenceLabel": "有效", "evidenceCounts": counts,
                        "changedAt": "2026-12-21T02:00:00Z",
                        "verdict": null, "verdictLabel": null
                    },
                    {
                        "id": "development", "label": "开发进度", "numerator": 1,
                        "denominator": 1, "evidenceStatus": "valid",
                        "evidenceLabel": "有效", "evidenceCounts": counts,
                        "changedAt": "2026-12-21T02:00:00Z",
                        "verdict": null, "verdictLabel": null
                    },
                    {
                        "id": "acceptance", "label": "验收进度", "numerator": 1,
                        "denominator": 1, "evidenceStatus": "valid",
                        "evidenceLabel": "有效", "evidenceCounts": counts,
                        "changedAt": "2026-12-21T04:00:00Z",
                        "verdict": null, "verdictLabel": null
                    },
                    {
                        "id": "final", "label": "最终结果", "numerator": 1,
                        "denominator": 1, "evidenceStatus": "valid",
                        "evidenceLabel": "有效", "evidenceCounts": counts,
                        "changedAt": "2026-12-21T04:00:00Z",
                        "verdict": "passed", "verdictLabel": "通过"
                    }
                ],
                "finalResult": {
                    "verdict": "passed", "verdictLabel": "通过", "numerator": 1,
                    "denominator": 1, "blocked": false, "reopenedCount": 0,
                    "changedAt": "2026-12-21T04:00:00Z"
                },
                "items": [{
                    "id": "item-a", "workOrderId": "wo-a", "projectId": "project-hq",
                    "title": "验收项", "owner": "owner-synthetic", "origin": "synthetic",
                    "accepted": true, "acceptedAt": "2026-12-21T01:00:00Z",
                    "developmentStatus": "closed", "developmentCounted": true,
                    "acceptanceState": "passed", "acceptanceLabel": "通过",
                    "evidenceStatus": "valid", "evidenceLabel": "有效", "blocked": false,
                    "evidenceChangedAt": "2026-12-21T03:00:00Z",
                    "changedAt": "2026-12-21T04:00:00Z",
                    "latestAttempt": 1, "reopenCount": 0, "lastReopenedAt": null,
                    "reopens": []
                }],
                "reopenHistory": [],
                "counts": {
                    "items": 1, "accepted": 1, "developmentDone": 1,
                    "acceptancePassed": 1, "reopened": 0
                },
                "exceptions": []
            })
        }

        let valid = valid_outcome_progress();
        validate_outcome_progress_response(&valid).expect("valid outcome progress");
        assert_eq!(
            PaReadOnlyOp::OutcomeProgress.to_request_json(),
            "{\"op\":\"outcomeProgress\"}"
        );
        assert!(PA_READ_ONLY_OPS.contains(&"outcomeProgress"));

        let mutations: Vec<(&str, Box<dyn Fn(&mut Value)>)> = vec![
            (
                "schema",
                Box::new(|doc| doc["schema"] = json!("pa-outcome-progress/v2")),
            ),
            ("origin", Box::new(|doc| doc["origin"] = json!("bogus"))),
            (
                "scope project type",
                Box::new(|doc| doc["scopeProjectId"] = json!(3)),
            ),
            (
                "stage label",
                Box::new(|doc| doc["stages"][0]["label"] = json!("接手")),
            ),
            (
                "stage order",
                Box::new(|doc| {
                    doc["stages"][0]["id"] = json!("development");
                    doc["stages"][0]["label"] = json!("开发进度");
                }),
            ),
            (
                "numerator over denominator",
                Box::new(|doc| doc["stages"][2]["numerator"] = json!(2)),
            ),
            (
                "evidence count sum",
                Box::new(|doc| doc["stages"][0]["evidenceCounts"]["missing"] = json!(1)),
            ),
            (
                "evidence label mismatch",
                Box::new(|doc| doc["stages"][0]["evidenceLabel"] = json!("未知")),
            ),
            (
                "non-final verdict present",
                Box::new(|doc| doc["stages"][0]["verdict"] = json!("passed")),
            ),
            (
                "final stage verdict mismatch",
                Box::new(|doc| doc["stages"][3]["verdict"] = json!("pending")),
            ),
            (
                "passed with expired evidence",
                Box::new(|doc| {
                    doc["items"][0]["evidenceStatus"] = json!("expired");
                    doc["items"][0]["evidenceLabel"] = json!("已失效");
                    doc["stages"][2]["evidenceStatus"] = json!("expired");
                    doc["stages"][2]["evidenceLabel"] = json!("已失效");
                    doc["stages"][2]["evidenceCounts"] = json!({
                        "valid": 0, "missing": 0, "expired": 1, "untested": 0,
                        "failed": 0, "unreachable": 0, "unknown": 0
                    });
                    doc["stages"][3]["evidenceStatus"] = json!("expired");
                    doc["stages"][3]["evidenceLabel"] = json!("已失效");
                    doc["stages"][3]["evidenceCounts"] = json!({
                        "valid": 0, "missing": 0, "expired": 1, "untested": 0,
                        "failed": 0, "unreachable": 0, "unknown": 0
                    });
                }),
            ),
            (
                "closed work order forged as passed without verification",
                Box::new(|doc| {
                    doc["items"][0]["latestAttempt"] = Value::Null;
                }),
            ),
            (
                "reopen count mismatch",
                Box::new(|doc| doc["items"][0]["reopenCount"] = json!(1)),
            ),
            (
                "passed with latest attempt in reopen history",
                Box::new(|doc| {
                    doc["items"][0]["reopenCount"] = json!(1);
                    doc["items"][0]["lastReopenedAt"] = json!("2026-12-21T05:00:00Z");
                    doc["items"][0]["reopens"] = json!([{
                        "attempt": 1, "verifiedAt": "2026-12-21T05:00:00Z"
                    }]);
                    doc["reopenHistory"] = json!([{
                        "itemId": "item-a", "attempt": 1, "verifiedAt": "2026-12-21T05:00:00Z"
                    }]);
                }),
            ),
            (
                "reopen history orphan",
                Box::new(|doc| {
                    doc["reopenHistory"] = json!([{
                        "itemId": "item-a", "attempt": 1, "verifiedAt": "2026-12-21T05:00:00Z"
                    }]);
                }),
            ),
            (
                "item closed mismatch",
                Box::new(|doc| doc["items"][0]["developmentCounted"] = json!(false)),
            ),
            (
                "item accepted without owner",
                Box::new(|doc| doc["items"][0]["owner"] = Value::Null),
            ),
            (
                "counts tamper",
                Box::new(|doc| doc["counts"]["accepted"] = json!(0)),
            ),
            (
                "final result blocked tamper",
                Box::new(|doc| doc["finalResult"]["blocked"] = json!(true)),
            ),
            (
                "exception unknown kind",
                Box::new(|doc| {
                    doc["exceptions"] = json!([{
                        "kind": "other", "identity": "x", "message": "y"
                    }]);
                }),
            ),
            (
                "blocked verdict must be unknown",
                Box::new(|doc| {
                    doc["items"][0]["blocked"] = json!(true);
                    doc["items"][0]["acceptanceState"] = json!("pending");
                    doc["items"][0]["acceptanceLabel"] = json!("待验收");
                }),
            ),
        ];
        for (label, mutate) in mutations {
            let mut document = valid.clone();
            mutate(&mut document);
            assert_eq!(
                validate_outcome_progress_response(&document),
                Err(PaError::OutputMalformed),
                "mutated {label} must fail closed"
            );
        }

        let mut recovered = valid_outcome_progress();
        recovered["items"][0]["reopenCount"] = json!(1);
        recovered["items"][0]["lastReopenedAt"] = json!("2026-12-21T05:00:00Z");
        recovered["items"][0]["reopens"] = json!([{
            "attempt": 1, "verifiedAt": "2026-12-21T05:00:00Z"
        }]);
        recovered["items"][0]["latestAttempt"] = json!(2);
        recovered["reopenHistory"] = json!([{
            "itemId": "item-a", "attempt": 1, "verifiedAt": "2026-12-21T05:00:00Z"
        }]);
        validate_outcome_progress_response(&recovered)
            .expect("later passing attempt after reopen stays valid");

        let empty_counts = json!({
            "valid": 0, "missing": 0, "expired": 0, "untested": 0,
            "failed": 0, "unreachable": 0, "unknown": 0
        });
        let empty_stage = |id: &str, label: &str| {
            json!({
                "id": id, "label": label, "numerator": 0, "denominator": 0,
                "evidenceStatus": "unknown", "evidenceLabel": "未知",
                "evidenceCounts": empty_counts, "changedAt": null,
                "verdict": null, "verdictLabel": null
            })
        };
        let empty = json!({
            "schema": "pa-outcome-progress/v1",
            "origin": "unknown",
            "scopeProjectId": null,
            "stages": [
                empty_stage("accepted", "已接手"),
                empty_stage("development", "开发进度"),
                empty_stage("acceptance", "验收进度"),
                {
                    "id": "final", "label": "最终结果", "numerator": 0, "denominator": 0,
                    "evidenceStatus": "unknown", "evidenceLabel": "未知",
                    "evidenceCounts": empty_counts, "changedAt": null,
                    "verdict": "unknown", "verdictLabel": "未知（数据不可信，不判通过）"
                }
            ],
            "finalResult": {
                "verdict": "unknown", "verdictLabel": "未知（数据不可信，不判通过）",
                "numerator": 0, "denominator": 0, "blocked": true,
                "reopenedCount": 0, "changedAt": null
            },
            "items": [],
            "reopenHistory": [],
            "counts": {
                "items": 0, "accepted": 0, "developmentDone": 0,
                "acceptancePassed": 0, "reopened": 0
            },
            "exceptions": []
        });
        validate_outcome_progress_response(&empty).expect("empty input fails closed as unknown");
    }

    #[test]
    fn decision_inbox_validator_accepts_documented_shape_and_fails_closed() {
        fn valid_decision_inbox() -> Value {
            json!({
                "schema": "pa-decision-inbox/v1",
                "origin": "synthetic",
                "scopeProjectId": "project-hq",
                "items": [
                    {
                        "id": "item-approval", "projectId": "project-hq",
                        "source": "orca", "kind": "approval_request",
                        "bucket": "must_user_decide", "title": "待本人决定",
                        "owner": "owner-synthetic", "object": "release.publish",
                        "purpose": "release", "scope": ["project-hq"],
                        "expiresAt": "2026-12-22T00:00:00Z",
                        "conditions": ["manual-confirm"], "blocking": true,
                        "blocked": true, "priority": "high",
                        "locator": "synthetic://inbox/item-approval",
                        "basis": "合成依据",
                        "decisionId": "dec-active", "decisionStatus": "active",
                        "reachability": "reachable", "state": "pending",
                        "recordedAt": "2026-12-21T01:00:00Z",
                        "changedAt": "2026-12-21T01:30:00Z", "synthetic": true
                    },
                    {
                        "id": "item-routine", "projectId": "project-hq",
                        "source": "software_factory", "kind": "routine_request",
                        "bucket": "autonomous", "title": "常规重试",
                        "owner": "owner-synthetic", "object": "build.retry",
                        "purpose": "maintenance", "scope": ["project-hq"],
                        "expiresAt": null, "conditions": [], "blocking": false,
                        "blocked": false, "priority": "low",
                        "locator": "synthetic://inbox/item-routine",
                        "basis": null, "decisionId": null, "decisionStatus": null,
                        "reachability": "reachable", "state": "pending",
                        "recordedAt": "2026-12-21T01:00:00Z",
                        "changedAt": "2026-12-21T01:00:00Z", "synthetic": true
                    },
                    {
                        "id": "item-missing", "projectId": "project-hq",
                        "source": "orca", "kind": "confirmation_request",
                        "bucket": "await_user_confirmation", "title": "待确认",
                        "owner": "owner-synthetic", "object": "release.publish",
                        "purpose": "release", "scope": ["project-hq"],
                        "expiresAt": null, "conditions": [], "blocking": false,
                        "blocked": true, "priority": "medium",
                        "locator": "synthetic://inbox/item-missing",
                        "basis": null, "decisionId": null, "decisionStatus": null,
                        "reachability": "missing", "state": "missing",
                        "recordedAt": "2026-12-21T01:00:00Z",
                        "changedAt": "2026-12-21T01:00:00Z", "synthetic": true
                    }
                ],
                "decisions": [
                    {
                        "id": "dec-active", "projectId": "project-hq",
                        "source": "user_explicit", "sourceKey": "source-active",
                        "object": "release.publish", "purpose": "release",
                        "scope": ["project-hq"], "environment": "local",
                        "permissions": ["publish"], "risk": "medium",
                        "expiresAt": "2026-12-22T00:00:00Z", "conditions": [],
                        "oneTime": false, "status": "active",
                        "approvalState": "approved", "acceptanceState": "pending",
                        "createdAt": "2026-12-21T01:00:00Z",
                        "updatedAt": "2026-12-21T01:00:00Z",
                        "revokedAt": null, "consumedAt": null, "reason": null,
                        "blocked": false, "synthetic": true
                    },
                    {
                        "id": "dec-revoked", "projectId": "project-hq",
                        "source": "user_explicit", "sourceKey": "source-revoked",
                        "object": "release.publish", "purpose": "release",
                        "scope": ["project-hq"], "environment": "local",
                        "permissions": ["publish"], "risk": "medium",
                        "expiresAt": null, "conditions": [],
                        "oneTime": false, "status": "revoked",
                        "approvalState": "approved", "acceptanceState": "pending",
                        "createdAt": "2026-12-21T01:00:00Z",
                        "updatedAt": "2026-12-21T01:30:00Z",
                        "revokedAt": "2026-12-21T01:30:00Z",
                        "consumedAt": null, "reason": "用户撤回",
                        "blocked": false, "synthetic": true
                    },
                    {
                        "id": "dec-consumed", "projectId": "project-hq",
                        "source": "long_term_authorization", "sourceKey": "source-consumed",
                        "object": "release.publish", "purpose": "release",
                        "scope": ["project-hq"], "environment": "local",
                        "permissions": ["publish"], "risk": "medium",
                        "expiresAt": null, "conditions": [],
                        "oneTime": true, "status": "consumed",
                        "approvalState": "approved", "acceptanceState": "pending",
                        "createdAt": "2026-12-21T01:00:00Z",
                        "updatedAt": "2026-12-21T01:30:00Z",
                        "revokedAt": null,
                        "consumedAt": "2026-12-21T01:30:00Z", "reason": null,
                        "blocked": false, "synthetic": true
                    }
                ],
                "matches": [{
                    "requestId": "req-reuse", "decisionId": "dec-active",
                    "outcome": "reuse", "reusable": true, "action": "reuse",
                    "reason": "命中：授权范围内且条件已满足",
                    "request": {
                        "object": "release.publish", "purpose": "release",
                        "scope": ["project-hq"], "environment": "local",
                        "permissions": ["publish"], "risk": "medium",
                        "conditionsSatisfied": [],
                        "requestedAt": "2026-12-21T02:00:00Z"
                    }
                }],
                "counts": {
                    "items": 3, "mustUserDecide": 1,
                    "awaitUserConfirmation": 1, "autonomous": 1,
                    "blocking": 1, "blocked": 2, "pending": 2, "unknown": 0,
                    "missing": 1, "unreachable": 0, "high": 1, "medium": 1,
                    "low": 1, "decisions": 3, "activeDecisions": 1,
                    "revokedDecisions": 1, "expiredDecisions": 0,
                    "rejectedDecisions": 0, "consumedDecisions": 1,
                    "matches": 1, "reusableMatches": 1,
                    "askUserMatches": 0, "blockedMatches": 0
                },
                "exceptions": [{
                    "kind": "orphan_reference", "identity": "item-ghost",
                    "message": "合成异常"
                }]
            })
        }

        let valid = valid_decision_inbox();
        validate_decision_inbox_response(&valid).expect("valid decision inbox");
        assert_eq!(
            PaReadOnlyOp::DecisionInbox.to_request_json(),
            "{\"op\":\"decisionInbox\"}"
        );
        assert!(PA_READ_ONLY_OPS.contains(&"decisionInbox"));

        let mutations: Vec<(&str, Box<dyn Fn(&mut Value)>)> = vec![
            (
                "schema",
                Box::new(|doc| doc["schema"] = json!("pa-decision-inbox/v2")),
            ),
            (
                "origin unknown while data exists",
                Box::new(|doc| doc["origin"] = json!("unknown")),
            ),
            (
                "origin bogus",
                Box::new(|doc| doc["origin"] = json!("fake")),
            ),
            (
                "scope mismatch",
                Box::new(|doc| doc["scopeProjectId"] = json!("project-other")),
            ),
            (
                "bucket mismatch",
                Box::new(|doc| doc["items"][0]["bucket"] = json!("await_user_confirmation")),
            ),
            (
                "state mismatch",
                Box::new(|doc| doc["items"][2]["state"] = json!("unknown")),
            ),
            (
                "blocked invariant",
                Box::new(|doc| doc["items"][0]["blocked"] = json!(false)),
            ),
            (
                "unsafe locator",
                Box::new(|doc| doc["items"][0]["locator"] = json!("https://example.invalid/x")),
            ),
            (
                "item decision status unknown on active link",
                Box::new(|doc| doc["items"][0]["decisionStatus"] = json!("unknown")),
            ),
            (
                "item status mismatch with linked decision",
                Box::new(|doc| doc["items"][0]["decisionStatus"] = json!("revoked")),
            ),
            (
                "item link blocked invariant",
                Box::new(|doc| {
                    doc["items"][1]["decisionId"] = json!("dec-revoked");
                    doc["items"][1]["decisionStatus"] = json!("revoked");
                }),
            ),
            (
                "item null decision id with status",
                Box::new(|doc| doc["items"][1]["decisionStatus"] = json!("unknown")),
            ),
            (
                "decision active with revokedAt",
                Box::new(|doc| doc["decisions"][0]["revokedAt"] = json!("2026-12-21T01:30:00Z")),
            ),
            (
                "decision active expired",
                Box::new(|doc| doc["decisions"][0]["updatedAt"] = json!("2026-12-22T00:00:00Z")),
            ),
            (
                "decision revoked without reason",
                Box::new(|doc| doc["decisions"][1]["reason"] = Value::Null),
            ),
            (
                "accepted without approval",
                Box::new(|doc| {
                    doc["decisions"][0]["approvalState"] = json!("pending");
                    doc["decisions"][0]["acceptanceState"] = json!("accepted");
                }),
            ),
            (
                "rejection source mismatch",
                Box::new(|doc| doc["decisions"][0]["source"] = json!("rejection")),
            ),
            (
                "consumed not one time",
                Box::new(|doc| doc["decisions"][2]["oneTime"] = json!(false)),
            ),
            (
                "duplicate decision id",
                Box::new(|doc| {
                    let clone = doc["decisions"][0].clone();
                    doc["decisions"].as_array_mut().unwrap().push(clone);
                }),
            ),
            (
                "duplicate decision source key",
                Box::new(|doc| doc["decisions"][1]["sourceKey"] = json!("source-active")),
            ),
            (
                "invalid calendar timestamp",
                Box::new(|doc| doc["decisions"][0]["createdAt"] = json!("2026-02-30T00:00:00Z")),
            ),
            (
                "out of range offset",
                Box::new(|doc| {
                    doc["decisions"][0]["updatedAt"] = json!("2026-12-21T01:00:00+24:00")
                }),
            ),
            (
                "scope expansion tampered as reuse",
                Box::new(|doc| {
                    doc["matches"][0]["request"]["scope"] = json!(["project-hq", "workspace-wide"]);
                }),
            ),
            (
                "reuse with mismatched action",
                Box::new(|doc| doc["matches"][0]["action"] = json!("ask_user")),
            ),
            (
                "unknown outcome must block",
                Box::new(|doc| {
                    doc["matches"][0]["outcome"] = json!("unknown");
                    doc["matches"][0]["reusable"] = json!(false);
                    doc["matches"][0]["action"] = json!("ask_user");
                    doc["counts"]["reusableMatches"] = json!(0);
                    doc["counts"]["askUserMatches"] = json!(1);
                }),
            ),
            (
                "reuse with wrong reusable flag",
                Box::new(|doc| doc["matches"][0]["reusable"] = json!(false)),
            ),
            (
                "match references missing decision",
                Box::new(|doc| doc["matches"][0]["decisionId"] = json!("dec-missing")),
            ),
            (
                "requested after expiry",
                Box::new(|doc| {
                    doc["matches"][0]["request"]["requestedAt"] = json!("2026-12-25T00:00:00Z");
                }),
            ),
            (
                "counts tamper",
                Box::new(|doc| doc["counts"]["blocked"] = json!(0)),
            ),
            (
                "exception unknown kind",
                Box::new(|doc| {
                    doc["exceptions"] = json!([{
                        "kind": "other", "identity": "x", "message": "y"
                    }]);
                }),
            ),
            (
                "extra top level key",
                Box::new(|doc| doc["extra"] = json!(true)),
            ),
        ];
        for (label, mutate) in mutations {
            let mut document = valid.clone();
            mutate(&mut document);
            assert_eq!(
                validate_decision_inbox_response(&document),
                Err(PaError::OutputMalformed),
                "mutated {label} must fail closed"
            );
        }

        let empty = json!({
            "schema": "pa-decision-inbox/v1",
            "origin": "unknown",
            "scopeProjectId": null,
            "items": [],
            "decisions": [],
            "matches": [],
            "counts": {
                "items": 0, "mustUserDecide": 0, "awaitUserConfirmation": 0,
                "autonomous": 0, "blocking": 0, "blocked": 0, "pending": 0,
                "unknown": 0, "missing": 0, "unreachable": 0, "high": 0,
                "medium": 0, "low": 0, "decisions": 0, "activeDecisions": 0,
                "revokedDecisions": 0, "expiredDecisions": 0,
                "rejectedDecisions": 0, "consumedDecisions": 0,
                "matches": 0, "reusableMatches": 0, "askUserMatches": 0,
                "blockedMatches": 0
            },
            "exceptions": []
        });
        validate_decision_inbox_response(&empty).expect("empty inbox stays explicit unknown");

        let mut mixed_origin = valid_decision_inbox();
        mixed_origin["origin"] = json!("mixed");
        validate_decision_inbox_response(&mixed_origin).expect("mixed origin allowed");
    }

    #[test]
    fn rework_validator_accepts_valid_view_and_fails_closed() {
        let valid = crate::acceptance_rework::test_fixture::valid_view("返工项");
        crate::acceptance_rework::validate_rework_tracking_response(&valid)
            .expect("valid rework view");
        assert_eq!(
            PaReadOnlyOp::AcceptanceRework.to_request_json(),
            "{\"op\":\"acceptanceRework\"}"
        );
        assert!(PA_READ_ONLY_OPS.contains(&"acceptanceRework"));

        let mut skip_counterexample = valid.clone();
        skip_counterexample["items"][0]["retests"][0]["counterexampleResult"] = json!("failed");
        assert!(
            crate::acceptance_rework::validate_rework_tracking_response(&skip_counterexample)
                .is_err()
        );

        let mut stale_evidence = valid.clone();
        stale_evidence["items"][0]["retests"][0]["evidenceStatus"] = json!("missing");
        assert!(
            crate::acceptance_rework::validate_rework_tracking_response(&stale_evidence).is_err()
        );

        let mut rewritten_standard = valid.clone();
        rewritten_standard["standards"][0]["acceptance"] = json!("新要求改写原标准");
        assert!(
            crate::acceptance_rework::validate_rework_tracking_response(&rewritten_standard)
                .is_err()
        );

        let mut broken_chain = valid.clone();
        broken_chain["items"][0]["versions"]
            .as_array_mut()
            .expect("versions")
            .push(json!({
                "id": "version-2",
                "versionNumber": 2,
                "previousVersionId": null,
                "owner": "owner-1",
                "artifactRef": "synthetic://artifacts/version-2.zip",
                "evidenceRefs": ["synthetic://evidence/version-2.log"],
                "submittedAt": "2026-12-21T04:00:00Z"
            }));
        broken_chain["items"][0]["versionCount"] = json!(2);
        broken_chain["items"][0]["latestVersionId"] = json!("version-2");
        broken_chain["items"][0]["latestVersionNumber"] = json!(2);
        broken_chain["counts"]["versions"] = json!(2);
        assert!(
            crate::acceptance_rework::validate_rework_tracking_response(&broken_chain).is_err()
        );
    }

    #[test]
    fn change_briefing_validator_accepts_valid_view_and_fails_closed() {
        let valid = crate::change_briefing::test_fixture::valid_view();
        crate::change_briefing::validate_change_briefing_response(&valid)
            .expect("valid change briefing view");
        assert_eq!(
            PaReadOnlyOp::ChangeBriefing.to_request_json(),
            "{\"op\":\"changeBriefing\"}"
        );
        assert!(PA_READ_ONLY_OPS.contains(&"changeBriefing"));

        let blocked = crate::change_briefing::test_fixture::blocked_view("合成阻断");
        crate::change_briefing::validate_change_briefing_response(&blocked)
            .expect("blocked view with exceptions");

        let mut bad_hash = valid.clone();
        bad_hash["briefings"][1]["entries"][0]["sourceSha256"] = json!("0".repeat(64));
        assert!(crate::change_briefing::validate_change_briefing_response(&bad_hash).is_err());

        let mut bad_first_seen = valid.clone();
        bad_first_seen["briefings"][1]["entries"][2]["firstSeenAt"] = json!("2026-12-21T00:30:00Z");
        assert!(
            crate::change_briefing::validate_change_briefing_response(&bad_first_seen).is_err()
        );

        let mut bad_duration = valid.clone();
        bad_duration["briefings"][1]["entries"][2]["durationMs"] = json!(1);
        assert!(crate::change_briefing::validate_change_briefing_response(&bad_duration).is_err());

        let mut bad_summary = valid.clone();
        bad_summary["briefings"][1]["summary"]["unchangedCount"] = json!(3);
        assert!(crate::change_briefing::validate_change_briefing_response(&bad_summary).is_err());

        let mut bad_counts = valid.clone();
        bad_counts["counts"]["duplicateEvents"] = json!(0);
        assert!(crate::change_briefing::validate_change_briefing_response(&bad_counts).is_err());

        let mut bad_blocked = valid.clone();
        bad_blocked["blocked"] = json!(true);
        assert!(crate::change_briefing::validate_change_briefing_response(&bad_blocked).is_err());

        let mut empty_blocked = blocked.clone();
        empty_blocked["exceptions"] = json!([]);
        assert!(crate::change_briefing::validate_change_briefing_response(&empty_blocked).is_err());

        let mut sent = valid.clone();
        sent["externalSend"]["sent"] = json!(true);
        assert!(crate::change_briefing::validate_change_briefing_response(&sent).is_err());

        let mut extra = valid.clone();
        extra["extra"] = json!(true);
        assert!(crate::change_briefing::validate_change_briefing_response(&extra).is_err());

        let mut bad_condition = valid.clone();
        bad_condition["briefings"][1]["conditionKey"] = json!("f".repeat(64));
        assert!(crate::change_briefing::validate_change_briefing_response(&bad_condition).is_err());

        let mut bad_event = valid.clone();
        bad_event["events"][0]["summary"] = json!("被改写的摘要");
        assert!(crate::change_briefing::validate_change_briefing_response(&bad_event).is_err());

        let mut bad_dedupe = valid.clone();
        bad_dedupe["dedupe"][3]["duplicateCount"] = json!(0);
        assert!(crate::change_briefing::validate_change_briefing_response(&bad_dedupe).is_err());

        let mut missing_source = valid.clone();
        missing_source["briefings"][1]["entries"][1]["sourceId"] = json!("ghost-source");
        assert!(
            crate::change_briefing::validate_change_briefing_response(&missing_source).is_err()
        );

        let mut contradictory = valid.clone();
        contradictory["briefings"][1]["entries"][0]["entryType"] = json!("changed");
        contradictory["briefings"][1]["entries"][0]["changeKinds"] = json!(["status_changed"]);
        assert!(crate::change_briefing::validate_change_briefing_response(&contradictory).is_err());

        // P2-4: new/changed blockers never claim an ongoing duration.
        let mut bad_new_duration = valid.clone();
        bad_new_duration["briefings"][1]["entries"][1]["durationMs"] = json!(5_400_000);
        assert!(
            crate::change_briefing::validate_change_briefing_response(&bad_new_duration).is_err()
        );

        // P2-1: origin must be proven by originEvidence counts.
        let mut bad_origin = valid.clone();
        bad_origin["origin"] = json!("real");
        assert!(crate::change_briefing::validate_change_briefing_response(&bad_origin).is_err());

        let mut bad_origin_evidence = valid.clone();
        bad_origin_evidence["originEvidence"]["syntheticRecords"] = json!(0);
        assert!(
            crate::change_briefing::validate_change_briefing_response(&bad_origin_evidence)
                .is_err()
        );

        let mut bad_origin_recount = valid.clone();
        bad_origin_recount["originEvidence"]["syntheticRecords"] = json!(10);
        assert!(
            crate::change_briefing::validate_change_briefing_response(&bad_origin_recount).is_err()
        );

        let mut blocked_bad_origin = blocked.clone();
        blocked_bad_origin["origin"] = json!("real");
        assert!(
            crate::change_briefing::validate_change_briefing_response(&blocked_bad_origin).is_err()
        );

        // P2-2: unblocked records require a non-null scope equal to the sole project;
        // empty unblocked views require scopeProjectId=null.
        let mut bad_scope = valid.clone();
        bad_scope["scopeProjectId"] = json!(null);
        assert!(crate::change_briefing::validate_change_briefing_response(&bad_scope).is_err());

        let mut empty_view = json!({
            "schema": "pa-change-briefing/v1",
            "origin": "unknown",
            "originEvidence": { "syntheticRecords": 0, "realRecords": 0 },
            "scopeProjectId": null,
            "blocked": false,
            "briefings": [],
            "sources": [],
            "events": [],
            "dedupe": [],
            "externalSend": {
                "status": "not_requested",
                "sent": false,
                "localViewIsNotAuthorization": true,
                "approvalIsNotAcceptance": true,
                "requestId": null,
                "briefingId": null,
                "request": null,
                "decisionId": null,
                "decisionSource": null,
                "decisionStatus": null,
                "approvalState": null,
                "acceptanceState": null,
                "matchOutcome": null,
                "matchAction": null
            },
            "counts": {
                "briefings": 0,
                "sources": 0,
                "rawEvents": 0,
                "uniqueEvents": 0,
                "duplicateEvents": 0,
                "dedupeKeys": 0,
                "coveredDedupeKeys": 0,
                "newEntries": 0,
                "changedEntries": 0,
                "persistentBlockerEntries": 0,
                "exceptions": 0
            },
            "exceptions": []
        });
        crate::change_briefing::validate_change_briefing_response(&empty_view)
            .expect("empty unblocked view with null scope");
        empty_view["scopeProjectId"] = json!("project-hq");
        assert!(crate::change_briefing::validate_change_briefing_response(&empty_view).is_err());

        let with_send = |patch: Value| -> Value {
            let mut view = valid.clone();
            let mut send = json!({
                "status": "awaiting_separate_authorization",
                "sent": false,
                "localViewIsNotAuthorization": true,
                "approvalIsNotAcceptance": true,
                "requestId": "send-1",
                "briefingId": "brief-2",
                "request": {
                    "object": "change_briefing.external_send",
                    "purpose": "external_share",
                    "scope": ["project-hq"],
                    "environment": "production",
                    "permissions": ["external_send"],
                    "risk": "medium",
                    "conditionsSatisfied": ["local-review"],
                    "requestedAt": "2026-12-21T04:30:00Z"
                },
                "decisionId": null,
                "decisionSource": null,
                "decisionStatus": null,
                "approvalState": null,
                "acceptanceState": null,
                "matchOutcome": null,
                "matchAction": "ask_user"
            });
            for (key, value) in patch.as_object().expect("patch object") {
                send[key] = value.clone();
            }
            view["externalSend"] = send;
            view
        };
        crate::change_briefing::validate_change_briefing_response(&with_send(json!({})))
            .expect("awaiting send without decision");
        crate::change_briefing::validate_change_briefing_response(&with_send(json!({
            "decisionId": "dec-1",
            "decisionSource": "user_explicit",
            "decisionStatus": "active",
            "approvalState": "approved",
            "acceptanceState": "pending",
            "matchOutcome": "reuse",
            "matchAction": "reuse",
            "status": "awaiting_separate_authorization"
        })))
        .expect("matching decision stays awaiting, never authorized_not_sent");

        // P1-1 / P2-5: fabricated authorization, accepted-while-unsent, missing requestId
        // and inconsistent rejection states fail closed.
        for forged in [
            with_send(json!({
                "decisionId": "dec-1",
                "decisionSource": "user_explicit",
                "decisionStatus": "active",
                "approvalState": "approved",
                "acceptanceState": "pending",
                "matchOutcome": "reuse",
                "matchAction": "reuse",
                "status": "authorized_not_sent"
            })),
            with_send(json!({
                "decisionId": "dec-1",
                "decisionSource": "user_explicit",
                "decisionStatus": "active",
                "approvalState": "approved",
                "acceptanceState": "accepted",
                "matchOutcome": "reuse",
                "matchAction": "reuse",
                "status": "awaiting_separate_authorization"
            })),
            with_send(json!({ "requestId": null })),
            with_send(json!({
                "decisionId": "dec-rej",
                "decisionSource": "rejection",
                "decisionStatus": "rejected",
                "approvalState": "rejected",
                "acceptanceState": "pending",
                "matchOutcome": "rejected",
                "matchAction": "ask_user",
                "status": "awaiting_separate_authorization"
            })),
            with_send(json!({
                "decisionId": "dec-rej",
                "decisionSource": "rejection",
                "decisionStatus": "active",
                "approvalState": "approved",
                "acceptanceState": "pending",
                "matchOutcome": "rejected",
                "matchAction": "ask_user",
                "status": "rejected"
            })),
        ] {
            assert!(crate::change_briefing::validate_change_briefing_response(&forged).is_err());
        }
        crate::change_briefing::validate_change_briefing_response(&with_send(json!({
            "decisionId": "dec-rej",
            "decisionSource": "rejection",
            "decisionStatus": "rejected",
            "approvalState": "rejected",
            "acceptanceState": "pending",
            "matchOutcome": "rejected",
            "matchAction": "ask_user",
            "status": "rejected"
        })))
        .expect("rejection decision maps to rejected");
    }
}
