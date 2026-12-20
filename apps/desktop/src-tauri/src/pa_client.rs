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
pub const PA_READ_ONLY_OPS: [&str; 7] = [
    "brief",
    "history",
    "projects",
    "goalWorkspace",
    "goalDraft",
    "goalProposalPreview",
    "operatingView",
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
pub const PA_CLI_ERROR_WHITELIST: [&str; 30] = [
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

fn validate_operating_source_snapshot(value: &Value) -> Result<(), PaError> {
    let map = as_object(value)?;
    required_str(map, "id")?;
    required_bool(map, "found")?;
    validate_nullable_str(map, "label")?;
    validate_nullable_str(map, "kind")?;
    validate_nullable_str(map, "goalId")?;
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
    required_str(associations, "strategy")?;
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
        required_str(exception, "kind")?;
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
                "progressEvidence": empty_answer(json!({ "items": [] })),
                "blocker": empty_answer(json!({ "blockerId": null, "title": null, "blocks": null, "owner": null })),
                "nextStep": empty_answer(json!({ "text": null })),
                "owner": empty_answer(json!({ "owners": [] })),
                "pendingDecision": empty_answer(json!({ "decisionId": null, "title": null, "sourceRef": null })),
                "staleSources": [{
                    "id": "synthetic-device-farm", "found": true, "label": "设备农场",
                    "kind": "device_farm_synthetic", "goalId": null, "state": "stale",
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

        for (label, pointer, replacement) in [
            ("home origin", "/home/origin", json!("invalid")),
            (
                "answer status",
                "/home/currentGoal/status",
                json!("unknownish"),
            ),
            ("source shape", "/home/staleSources/0/found", json!("yes")),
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
}
