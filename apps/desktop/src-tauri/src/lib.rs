//! Personal HQ PC Desktop thin host library (Tauri v2).
//!
//! Shared entry file pre-locked by M1-01:
//! - M1-02 implements `logging`, `env`, and `proc` without modifying this file.
//! - M1-03 implements `sf_client`, `stream_buffer`, and `sanitize` without modifying this file.
//! - M1-04 implements `pa_client`, `ad_probe`, and `desktop_db` without modifying this file.
//! - M1-04b serially registers the read-only IPC commands for those modules and
//!   tightens the capability allow-list. The registered surface is limited to
//!   PA `brief`/`history`/`projects`, the AD Hub descriptor probe, and a
//!   read-only `desktop.sqlite` status read; no write/mutation command exists.
//! - M1-04 P2 hardening: PA free-text DTO fields pass through
//!   [`sanitize::sanitize_text`] at the IPC boundary, and every registered IPC
//!   command shares [`MainWindowGuard`], including the three M1-01 skeleton
//!   commands.
//! - M2-01 registers the controlled SF write surface (`sf_write_preflight` /
//!   `sf_write_confirm`) behind [`MainWindowGuard`]; see `write_ops.rs`.

use crate::sanitize::{sanitize_json, sanitize_text};
use serde::Serialize;
use serde_json::Value;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::utils::config::Csp;
#[cfg(all(target_os = "windows", feature = "tray-smoke"))]
use tauri::RunEvent;
use tauri::{AppHandle, Manager, State, WindowEvent};

// M1-02 module stubs (do not modify lib.rs in parallel tasks)
pub mod env;
pub mod logging;
pub mod proc;

// M1-03 module stubs (do not modify lib.rs in parallel tasks)
pub mod sanitize;
pub mod sf_client;
pub mod stream_buffer;

// M1-04 module stubs (do not modify lib.rs in parallel tasks)
pub mod acceptance_rework;
pub mod ad_probe;
pub mod bot_config;
pub mod change_briefing;
pub mod desktop_db;
pub mod pa_client;

// M2-01 controlled write operations
pub mod write_ops;

// M2-02 read-only Software Factory composition/Trace projection surface.
pub mod sf_readonly;

// M2-04 read-only PA sync / reconciliation projection (brief + one history window).
pub mod pa_sync;

/// Strict Content Security Policy matching ARCHITECTURE.md section 3.6.
pub const STRICT_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src ipc: http://ipc.localhost; frame-src 'none'; object-src 'none'";

const MAIN_WINDOW_LABEL: &str = "main";
const TRAY_ID: &str = "personal-hq-tray";
const MENU_SHOW_ID: &str = "tray_show";
const MENU_HIDE_ID: &str = "tray_hide";
const MENU_QUIT_ID: &str = "tray_quit";

#[derive(Default)]
pub struct AppLifecycle {
    allow_exit: AtomicBool,
}

impl AppLifecycle {
    pub fn mark_exit_allowed(&self) {
        self.allow_exit.store(true, Ordering::SeqCst);
    }

    pub fn is_exit_allowed(&self) -> bool {
        self.allow_exit.load(Ordering::SeqCst)
    }
}

/// Safe, redacted status DTO exposed to the renderer process (zero secrets or absolute paths).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSkeletonStatus {
    pub app_name: &'static str,
    pub version: &'static str,
    pub stage: &'static str,
    pub transport_mode: &'static str,
    pub sf_status: &'static str,
    pub pa_status: &'static str,
    pub ad_hub_status: &'static str,
    pub routing_observer_status: &'static str,
    /// Whether the Tauri runtime reports a registered tray resource.
    pub tray_configured: bool,
    /// Whether the runtime config contains the exact strict CSP policy.
    pub csp_configured: bool,
}

/// Derive the DTO from runtime configuration/registration evidence, never from constants.
pub fn build_status_dto(tray_configured: bool, csp_configured: bool) -> DesktopSkeletonStatus {
    DesktopSkeletonStatus {
        app_name: "Personal HQ",
        version: env!("CARGO_PKG_VERSION"),
        stage: "m1-01-skeleton",
        transport_mode: "unknown",
        sf_status: "unavailable",
        pa_status: "unavailable",
        ad_hub_status: "unavailable",
        routing_observer_status: "unavailable",
        tray_configured,
        csp_configured,
    }
}

/// Returns true only when the actual Tauri config carries the exact strict CSP string.
pub fn csp_matches_strict(config_csp: Option<&Csp>) -> bool {
    matches!(config_csp, Some(Csp::Policy(policy)) if policy == STRICT_CSP)
}

pub fn runtime_status_dto<R: tauri::Runtime>(app: &AppHandle<R>) -> DesktopSkeletonStatus {
    build_status_dto(
        app.tray_by_id(TRAY_ID).is_some(),
        csp_matches_strict(app.config().app.security.csp.as_ref()),
    )
}

#[tauri::command]
fn desktop_get_status<R: tauri::Runtime>(
    _guard: MainWindowGuard,
    app: AppHandle<R>,
) -> DesktopSkeletonStatus {
    runtime_status_dto(&app)
}

#[tauri::command]
fn desktop_window_hide<R: tauri::Runtime>(
    _guard: MainWindowGuard,
    app: AppHandle<R>,
) -> Result<(), String> {
    dispatch_tray_action(&app, TrayAction::Hide)
}

#[tauri::command]
fn desktop_app_quit<R: tauri::Runtime>(
    _guard: MainWindowGuard,
    app: AppHandle<R>,
    lifecycle: State<'_, AppLifecycle>,
) {
    dispatch_tray_quit(&app, &lifecycle);
}

// ---------------------------------------------------------------------------
// M1-04b: read-only IPC surface (PA CLI, AD Hub probe, desktop.sqlite status)
// ---------------------------------------------------------------------------

/// Environment override for the PA CLI entry script (packaging/E2E isolation).
pub const PA_CLI_SCRIPT_ENV: &str = "PERSONAL_HQ_PA_CLI_SCRIPT";
/// Isolated PA home directory forwarded to the CLI when set.
pub const PA_HOME_ENV: &str = "PA_HOME";
/// Isolated desktop data directory override (`ARCHITECTURE.md` §3.4).
pub const DESKTOP_HOME_ENV: &str = "DESKTOP_HOME";

const PA_CLIENT_NODE_PROGRAM: &str = "node";

fn non_empty_env_path(key: &str) -> Option<PathBuf> {
    let value = std::env::var_os(key)?;
    if value.to_string_lossy().trim().is_empty() {
        return None;
    }
    Some(PathBuf::from(value))
}

/// Resolves the PA CLI entry script without trusting the renderer.
///
/// Order: explicit override, then the repository dev layout relative to the
/// built binary (`<repo>/apps/desktop/src-tauri/target/<profile>/exe` maps to
/// `<repo>/apps/personal-agent/src/cli.ts`), then the repository-relative
/// default. A missing file surfaces as `PA_CLI_SCRIPT_MISSING` when invoked.
pub fn resolve_pa_cli_script(override_value: Option<&OsStr>, exe_path: Option<&Path>) -> PathBuf {
    if let Some(value) = override_value {
        if !value.to_string_lossy().trim().is_empty() {
            return PathBuf::from(value);
        }
    }
    if let Some(apps_dir) = exe_path
        .and_then(Path::parent)
        .and_then(|dir| dir.ancestors().nth(4))
    {
        let candidate = apps_dir.join("personal-agent").join("src").join("cli.ts");
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from("apps")
        .join("personal-agent")
        .join("src")
        .join("cli.ts")
}

/// Host-resolved paths for the read-only IPC adapters.
///
/// Resolved once from the process environment and the Tauri app data directory;
/// the renderer never supplies a program, script, or path. `Debug` is redacted
/// because these paths are user-local.
#[derive(Clone)]
pub struct HostPaths {
    node_program: PathBuf,
    pa_cli_script: PathBuf,
    pa_home: Option<PathBuf>,
    ad_descriptor_path: PathBuf,
    desktop_data_dir: Option<PathBuf>,
    sf_descriptor_path: PathBuf,
}

impl std::fmt::Debug for HostPaths {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("HostPaths")
            .field("node_program", &"<redacted>")
            .field("pa_cli_script", &"<redacted>")
            .field("pa_home", &self.pa_home.as_ref().map(|_| "<redacted>"))
            .field("ad_descriptor_path", &"<redacted>")
            .field(
                "desktop_data_dir",
                &self.desktop_data_dir.as_ref().map(|_| "<redacted>"),
            )
            .field("sf_descriptor_path", &"<redacted>")
            .finish()
    }
}

impl HostPaths {
    fn resolve<R: tauri::Runtime>(app: &AppHandle<R>) -> Self {
        let node_program = env::discover_executable(PA_CLIENT_NODE_PROGRAM)
            .unwrap_or_else(|| PathBuf::from(PA_CLIENT_NODE_PROGRAM));
        let exe_path = std::env::current_exe().ok();
        let pa_cli_script = resolve_pa_cli_script(
            std::env::var_os(PA_CLI_SCRIPT_ENV).as_deref(),
            exe_path.as_deref(),
        );
        let pa_home = non_empty_env_path(PA_HOME_ENV);
        let ad_descriptor_path = ad_probe::descriptor_path_from_process_env();
        let desktop_data_dir =
            non_empty_env_path(DESKTOP_HOME_ENV).or_else(|| app.path().app_data_dir().ok());
        let sf_descriptor_path = sf_client::DaemonDescriptorCredentialSource::discover()
            .descriptor_path()
            .to_path_buf();
        Self {
            node_program,
            pa_cli_script,
            pa_home,
            ad_descriptor_path,
            desktop_data_dir,
            sf_descriptor_path,
        }
    }

    fn pa_client(&self) -> pa_client::PaClient {
        let mut config = pa_client::PaClientConfig::new(&self.node_program, &self.pa_cli_script);
        if let Some(home) = &self.pa_home {
            config = config.pa_home(home);
        }
        pa_client::PaClient::new(config)
    }

    /// SF client resolved from the host's `daemon.json` descriptor path. The
    /// descriptor is re-read on every request so rotated tokens are picked up
    /// (reads retry once on 401; writes never replay).
    fn sf_client(&self) -> sf_client::SfClient {
        let mut config = sf_client::SfClientConfig::from_daemon_descriptor();
        config.credential_source = std::sync::Arc::new(
            sf_client::DaemonDescriptorCredentialSource::from_path(self.sf_descriptor_path.clone()),
        );
        sf_client::SfClient::new(config)
    }
}

/// Renderer-safe IPC error: a stable static code plus optional non-sensitive
/// detail (whitelisted PA CLI code, detected Node banner, or schema versions).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcCommandError {
    pub code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_code: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detected_node: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub found_version: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supported_version: Option<i64>,
}

impl IpcCommandError {
    fn from_code(code: &'static str) -> Self {
        Self {
            code,
            cli_code: None,
            detected_node: None,
            found_version: None,
            supported_version: None,
        }
    }

    fn from_pa(error: pa_client::PaError) -> Self {
        let detected_node = match error {
            pa_client::PaError::RuntimeIncompatible { detected } => {
                Some(sanitize_text(&detected.to_string()))
            }
            _ => None,
        };
        Self {
            code: error.code(),
            cli_code: error.cli_code(),
            detected_node,
            found_version: None,
            supported_version: None,
        }
    }

    fn from_write_ops(error: write_ops::WriteOpsError) -> Self {
        Self::from_code(error.code())
    }

    fn from_bot_config(error: bot_config::BotConfigError) -> Self {
        Self::from_code(error.code())
    }

    fn from_desktop_db(error: desktop_db::DesktopDbError) -> Self {
        match error {
            desktop_db::DesktopDbError::VersionTooNew { found, supported } => Self {
                code: error.code(),
                cli_code: None,
                detected_node: None,
                found_version: Some(found),
                supported_version: Some(supported),
            },
            other => Self::from_code(other.code()),
        }
    }

    fn from_sf_view(error: sf_readonly::SfViewError) -> Self {
        Self::from_code(error.code())
    }
}

/// Command argument guard restricting the read-only IPC surface to the `main`
/// webview declared by the `default` capability.
///
/// Tauri v2 allows local-origin app commands without an application ACL
/// manifest; this guard keeps the surface scoped to that single window.
pub struct MainWindowGuard;

impl<'de, R: tauri::Runtime> tauri::ipc::CommandArg<'de, R> for MainWindowGuard {
    fn from_command(
        command: tauri::ipc::CommandItem<'de, R>,
    ) -> Result<Self, tauri::ipc::InvokeError> {
        if command.message.webview_ref().label() == MAIN_WINDOW_LABEL {
            Ok(Self)
        } else {
            Err(tauri::ipc::InvokeError::from(IpcCommandError::from_code(
                "IPC_WINDOW_NOT_ALLOWED",
            )))
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaLeaseViewDto {
    pub state: &'static str,
    pub epoch: Option<u64>,
    pub holder: Option<String>,
    pub expires_at: Option<i64>,
    pub truncated: bool,
}

impl From<pa_client::LeaseView> for PaLeaseViewDto {
    fn from(view: pa_client::LeaseView) -> Self {
        Self {
            state: view.state.as_str(),
            epoch: view.epoch,
            holder: sanitize_optional_text(view.holder),
            expires_at: view.expires_at,
            truncated: view.truncated,
        }
    }
}

/// Applies [`sanitize_text`] to an outward-facing optional string field.
fn sanitize_optional_text(value: Option<String>) -> Option<String> {
    value.map(|text| sanitize_text(&text))
}

/// Applies [`sanitize_text`] to every item of an outward-facing string array.
fn sanitize_string_list(values: Vec<String>) -> Vec<String> {
    values
        .into_iter()
        .map(|value| sanitize_text(&value))
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaGoalDto {
    pub id: String,
    pub title: String,
    pub acceptance: String,
    pub priority: i64,
    pub status: Option<String>,
}

impl From<pa_client::PaGoal> for PaGoalDto {
    fn from(goal: pa_client::PaGoal) -> Self {
        Self {
            id: sanitize_text(&goal.id),
            title: sanitize_text(&goal.title),
            acceptance: sanitize_text(&goal.acceptance),
            priority: goal.priority,
            status: sanitize_optional_text(goal.status),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaDecisionDto {
    pub id: String,
    pub goal_id: String,
    pub source_ref: String,
    pub summary: String,
}

impl From<pa_client::PaDecision> for PaDecisionDto {
    fn from(decision: pa_client::PaDecision) -> Self {
        Self {
            id: sanitize_text(&decision.id),
            goal_id: sanitize_text(&decision.goal_id),
            source_ref: sanitize_text(&decision.source_ref),
            summary: sanitize_text(&decision.summary),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaTaskDto {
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
    pub lease: PaLeaseViewDto,
}

impl From<pa_client::PaTask> for PaTaskDto {
    fn from(task: pa_client::PaTask) -> Self {
        Self {
            id: sanitize_text(&task.id),
            goal_id: sanitize_optional_text(task.goal_id),
            title: sanitize_text(&task.title),
            owner: sanitize_text(&task.owner),
            depends_on: sanitize_string_list(task.depends_on),
            version: task.version,
            status: sanitize_text(&task.status),
            delegation: task.delegation.as_ref().map(sanitize_json),
            evidence: task.evidence.iter().map(sanitize_json).collect(),
            exception: sanitize_optional_text(task.exception),
            observed_at: sanitize_optional_text(task.observed_at),
            waiting_for: sanitize_string_list(task.waiting_for),
            lease: task.lease.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaBriefDto {
    pub sequence: u64,
    pub goals: Vec<PaGoalDto>,
    pub decisions: Vec<PaDecisionDto>,
    pub tasks: Vec<PaTaskDto>,
}

impl From<pa_client::PaBrief> for PaBriefDto {
    fn from(brief: pa_client::PaBrief) -> Self {
        Self {
            sequence: brief.sequence,
            goals: brief.goals.into_iter().map(PaGoalDto::from).collect(),
            decisions: brief
                .decisions
                .into_iter()
                .map(PaDecisionDto::from)
                .collect(),
            tasks: brief.tasks.into_iter().map(PaTaskDto::from).collect(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaHistoryEntryDto {
    pub seq: u64,
    pub kind: String,
    pub id: String,
    pub at: String,
    pub action: String,
    pub data: Value,
}

impl From<pa_client::PaHistoryEntry> for PaHistoryEntryDto {
    fn from(entry: pa_client::PaHistoryEntry) -> Self {
        Self {
            seq: entry.seq,
            kind: sanitize_text(&entry.kind),
            id: sanitize_text(&entry.id),
            at: sanitize_text(&entry.at),
            action: sanitize_text(&entry.action),
            data: sanitize_json(&entry.data),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaHistoryPageDto {
    pub entries: Vec<PaHistoryEntryDto>,
    pub page_limit_reached: bool,
    pub next_after: Option<u64>,
}

impl From<pa_client::PaHistoryPage> for PaHistoryPageDto {
    fn from(page: pa_client::PaHistoryPage) -> Self {
        Self {
            entries: page
                .entries
                .into_iter()
                .map(PaHistoryEntryDto::from)
                .collect(),
            page_limit_reached: page.page_limit_reached,
            next_after: page.next_after,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaProjectDto {
    pub id: String,
    pub factory_id: String,
    pub risk_level: Option<String>,
    pub base_sha: Option<String>,
    pub checks: Vec<String>,
}

impl From<pa_client::PaProject> for PaProjectDto {
    fn from(project: pa_client::PaProject) -> Self {
        Self {
            id: sanitize_text(&project.id),
            factory_id: sanitize_text(&project.factory_id),
            risk_level: sanitize_optional_text(project.risk_level),
            base_sha: sanitize_optional_text(project.base_sha),
            checks: sanitize_string_list(project.checks),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaProjectsDto {
    pub projects: Vec<PaProjectDto>,
}

impl From<pa_client::PaProjects> for PaProjectsDto {
    fn from(projects: pa_client::PaProjects) -> Self {
        Self {
            projects: projects
                .projects
                .into_iter()
                .map(PaProjectDto::from)
                .collect(),
        }
    }
}

/// Renderer-safe AD Hub summary; never carries the descriptor token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdHubSummaryDto {
    pub base_url: String,
    pub endpoint_id: String,
    pub schema_version: u64,
    pub token_present: bool,
}

impl From<ad_probe::AdHubProbeSummary> for AdHubSummaryDto {
    fn from(summary: ad_probe::AdHubProbeSummary) -> Self {
        Self {
            base_url: sanitize_text(&summary.base_url),
            endpoint_id: sanitize_text(&summary.endpoint_id),
            schema_version: summary.schema_version,
            token_present: summary.token_present,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopDbStatus {
    pub user_version: i64,
    pub supported_schema_version: i64,
}

/// Opens `desktop.sqlite` read-only under `data_dir`. Never creates, never
/// migrates; a newer `user_version` stays fail-closed. A WAL-mode store fails
/// with `DESKTOP_DB_WAL_UNSUPPORTED`: converting it back to rollback-journal
/// mode is a write operation and is outside this read-only surface.
pub fn desktop_db_status_at(data_dir: &Path) -> Result<DesktopDbStatus, IpcCommandError> {
    let path = desktop_db::default_db_path(data_dir);
    let db = desktop_db::open_readonly(&path).map_err(IpcCommandError::from_desktop_db)?;
    Ok(DesktopDbStatus {
        user_version: db.user_version(),
        supported_schema_version: desktop_db::DESKTOP_DB_SCHEMA_VERSION,
    })
}

#[tauri::command]
async fn pa_get_brief(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
) -> Result<PaBriefDto, IpcCommandError> {
    let client = host.pa_client();
    client
        .brief()
        .await
        .map(PaBriefDto::from)
        .map_err(IpcCommandError::from_pa)
}

#[tauri::command]
async fn pa_get_history(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
    after: u64,
) -> Result<PaHistoryPageDto, IpcCommandError> {
    let client = host.pa_client();
    client
        .history(after)
        .await
        .map(PaHistoryPageDto::from)
        .map_err(IpcCommandError::from_pa)
}

#[tauri::command]
async fn pa_get_projects(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
) -> Result<PaProjectsDto, IpcCommandError> {
    let client = host.pa_client();
    client
        .projects()
        .await
        .map(PaProjectsDto::from)
        .map_err(IpcCommandError::from_pa)
}

#[tauri::command]
async fn pa_goal_workspace(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
) -> Result<Value, IpcCommandError> {
    let client = host.pa_client();
    client
        .goal_workspace()
        .await
        .map_err(IpcCommandError::from_pa)
}

#[tauri::command]
async fn pa_get_operating_view(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
) -> Result<Value, IpcCommandError> {
    let client = host.pa_client();
    client
        .operating_view()
        .await
        .map_err(IpcCommandError::from_pa)
}

#[tauri::command]
async fn pa_adjustment_execution(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
) -> Result<Value, IpcCommandError> {
    let client = host.pa_client();
    client
        .adjustment_execution()
        .await
        .map_err(IpcCommandError::from_pa)
}

#[tauri::command]
async fn pa_delivery_acceptance(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
) -> Result<Value, IpcCommandError> {
    let client = host.pa_client();
    client
        .delivery_acceptance()
        .await
        .map_err(IpcCommandError::from_pa)
}

#[tauri::command]
async fn pa_outcome_progress(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
) -> Result<Value, IpcCommandError> {
    let client = host.pa_client();
    client
        .outcome_progress()
        .await
        .map_err(IpcCommandError::from_pa)
}

#[tauri::command]
async fn pa_acceptance_rework(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
) -> Result<Value, IpcCommandError> {
    let client = host.pa_client();
    client
        .acceptance_rework()
        .await
        .map_err(IpcCommandError::from_pa)
}

#[tauri::command]
async fn pa_decision_inbox(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
) -> Result<Value, IpcCommandError> {
    let client = host.pa_client();
    client
        .decision_inbox()
        .await
        .map_err(IpcCommandError::from_pa)
}

#[tauri::command]
async fn pa_change_briefing(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
) -> Result<Value, IpcCommandError> {
    let client = host.pa_client();
    client
        .change_briefing()
        .await
        .map_err(IpcCommandError::from_pa)
}

#[tauri::command]
async fn pa_goal_draft(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
    text: String,
    decider: String,
    goal_id: Option<String>,
) -> Result<Value, IpcCommandError> {
    let client = host.pa_client();
    client
        .goal_draft(&pa_client::PaGoalDraftRequest {
            text,
            decider,
            goal_id,
        })
        .await
        .map_err(IpcCommandError::from_pa)
}

#[tauri::command]
async fn pa_goal_revise_confirm(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
    goal_id: String,
    text: String,
    decider: String,
    idempotency_key: String,
    confirm_digest: String,
) -> Result<Value, IpcCommandError> {
    let client = host.pa_client();
    client
        .goal_revise_confirm(&pa_client::PaGoalReviseConfirmRequest {
            goal_id,
            text,
            decider,
            idempotency_key,
            confirm_digest,
        })
        .await
        .map_err(IpcCommandError::from_pa)
}

#[tauri::command]
async fn pa_goal_proposal_preview(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
    goal_id: String,
    text: String,
    decider: String,
    proposal_id: Option<String>,
    acceptance_change: Option<String>,
) -> Result<Value, IpcCommandError> {
    let client = host.pa_client();
    client
        .goal_proposal_preview(&pa_client::PaGoalProposalPreviewRequest {
            goal_id,
            text,
            decider,
            proposal_id,
            acceptance_change,
        })
        .await
        .map_err(IpcCommandError::from_pa)
}

#[tauri::command]
async fn pa_goal_proposal_confirm(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
    goal_id: String,
    text: String,
    decider: String,
    idempotency_key: String,
    confirm_digest: String,
    proposal_id: Option<String>,
    acceptance_change: Option<String>,
) -> Result<Value, IpcCommandError> {
    let client = host.pa_client();
    client
        .goal_proposal_confirm(&pa_client::PaGoalProposalConfirmRequest {
            goal_id,
            text,
            decider,
            idempotency_key,
            confirm_digest,
            proposal_id,
            acceptance_change,
        })
        .await
        .map_err(IpcCommandError::from_pa)
}

/// M2-04 read-only reconciliation snapshot derived from PA `brief` plus one
/// bounded `history` window. No write op, daemon start or HTTP call is issued.
#[tauri::command]
async fn pa_get_sync_status(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
) -> Result<pa_sync::PaSyncStatusDto, IpcCommandError> {
    let client = host.pa_client();
    pa_sync::sync_status(&client)
        .await
        .map_err(IpcCommandError::from_pa)
}

#[tauri::command]
fn ad_probe_hub(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
) -> Result<AdHubSummaryDto, IpcCommandError> {
    ad_probe::probe_descriptor(&host.ad_descriptor_path)
        .map(|descriptor| AdHubSummaryDto::from(descriptor.summary()))
        .map_err(|error| IpcCommandError::from_code(error.code()))
}

// ---------------------------------------------------------------------------
// M2-02: read-only SF composition pipeline and Trace replay surface
// ---------------------------------------------------------------------------

fn sf_readonly_client() -> sf_client::SfClient {
    sf_client::SfClient::new(sf_client::SfClientConfig::from_daemon_descriptor())
}

#[tauri::command]
async fn sf_list_flows(
    _guard: MainWindowGuard,
    factory_id: String,
    project_id: String,
) -> Result<sf_readonly::FlowsResponseDto, IpcCommandError> {
    let client = sf_readonly_client();
    sf_readonly::list_flows(&client, &factory_id, &project_id)
        .await
        .map_err(IpcCommandError::from_sf_view)
}

#[tauri::command]
async fn sf_list_flow_runs(
    _guard: MainWindowGuard,
    factory_id: String,
    project_id: String,
) -> Result<sf_readonly::FlowRunsResponseDto, IpcCommandError> {
    let client = sf_readonly_client();
    sf_readonly::list_flow_runs(&client, &factory_id, &project_id)
        .await
        .map_err(IpcCommandError::from_sf_view)
}

#[tauri::command]
async fn sf_list_checkpoints(
    _guard: MainWindowGuard,
    factory_id: String,
    project_id: String,
) -> Result<sf_readonly::CheckpointsResponseDto, IpcCommandError> {
    let client = sf_readonly_client();
    sf_readonly::list_checkpoints(&client, &factory_id, &project_id)
        .await
        .map_err(IpcCommandError::from_sf_view)
}

#[tauri::command]
async fn sf_list_traces(
    _guard: MainWindowGuard,
    factory_id: String,
    project_id: String,
) -> Result<sf_readonly::TracesResponseDto, IpcCommandError> {
    let client = sf_readonly_client();
    sf_readonly::list_traces(&client, &factory_id, &project_id)
        .await
        .map_err(IpcCommandError::from_sf_view)
}

#[tauri::command]
async fn sf_get_trace_timeline(
    _guard: MainWindowGuard,
    factory_id: String,
    project_id: String,
    run_id: String,
    after_seq: Option<u64>,
    at_seq: Option<u64>,
    mode: String,
) -> Result<sf_readonly::TraceTimelineDto, IpcCommandError> {
    let client = sf_readonly_client();
    sf_readonly::get_trace_timeline(
        &client,
        &factory_id,
        &project_id,
        &run_id,
        after_seq,
        at_seq,
        &mode,
    )
    .await
    .map_err(IpcCommandError::from_sf_view)
}

#[tauri::command]
async fn sf_resume_trace_stream(
    _guard: MainWindowGuard,
    factory_id: String,
    project_id: String,
    run_id: String,
    after_seq: u64,
    max_events: Option<u32>,
    idle_ms: Option<u64>,
) -> Result<sf_readonly::TraceStreamBatchDto, IpcCommandError> {
    let client = sf_readonly_client();
    sf_readonly::resume_trace_stream(
        &client,
        &factory_id,
        &project_id,
        &run_id,
        after_seq,
        max_events,
        idle_ms,
    )
    .await
    .map_err(IpcCommandError::from_sf_view)
}

#[tauri::command]
fn desktop_get_db_status(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
) -> Result<DesktopDbStatus, IpcCommandError> {
    let data_dir = host
        .desktop_data_dir
        .as_deref()
        .ok_or_else(|| IpcCommandError::from_code("DESKTOP_DB_DATA_DIR_UNAVAILABLE"))?;
    desktop_db_status_at(data_dir)
}

/// M2-01 read-only preflight for a controlled SF session write. Reads the
/// session snapshot, builds the confirmation digest/revision and runs local
/// guard checks; the only POST it can issue is SF's read-only reconcile dry-run.
#[tauri::command]
async fn sf_write_preflight(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
    session_id: String,
    action: String,
    factory_id: Option<String>,
    project_id: Option<String>,
) -> Result<write_ops::WritePreflightDto, IpcCommandError> {
    let service = write_ops::WriteOpsService::new(host.sf_client());
    service
        .preflight(write_ops::WritePreflightRequest {
            session_id,
            action,
            factory_id,
            project_id,
        })
        .await
        .map_err(IpcCommandError::from_write_ops)
}

/// M2-03 read-only Bot configuration catalog. Reads fixed loopback SF GET
/// paths and returns a desensitized projection; never writes or compiles.
#[tauri::command]
async fn sf_bot_catalog(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
    factory_id: Option<String>,
) -> Result<bot_config::BotCatalogDto, IpcCommandError> {
    let service = bot_config::BotConfigService::new(host.sf_client());
    service
        .catalog(factory_id)
        .await
        .map_err(IpcCommandError::from_bot_config)
}

/// M2-01 controlled SF session write confirm. Revalidates the preflight
/// snapshot, enforces local guards and sends at most one write POST (never
/// replayed after 401/5xx).
#[tauri::command]
async fn sf_write_confirm(
    _guard: MainWindowGuard,
    host: State<'_, HostPaths>,
    session_id: String,
    action: String,
    factory_id: Option<String>,
    project_id: Option<String>,
    confirm_digest: String,
    expected_revision: u64,
    basis: Option<String>,
    grant_ref: Option<String>,
    expected_snapshot: Option<String>,
) -> Result<write_ops::WriteConfirmDto, IpcCommandError> {
    let service = write_ops::WriteOpsService::new(host.sf_client());
    service
        .confirm(write_ops::WriteConfirmRequest {
            session_id,
            action,
            factory_id,
            project_id,
            confirm_digest,
            expected_revision,
            basis,
            grant_ref,
            expected_snapshot,
        })
        .await
        .map_err(IpcCommandError::from_write_ops)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAction {
    Show,
    Hide,
    Quit,
}

fn show_main_window<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        window
            .show()
            .map_err(|err| sanitize_text(&err.to_string()))?;
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    Ok(())
}

fn hide_main_window<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        window
            .hide()
            .map_err(|err| sanitize_text(&err.to_string()))?;
    }
    Ok(())
}

fn dispatch_tray_quit<R: tauri::Runtime>(app: &AppHandle<R>, lifecycle: &AppLifecycle) {
    lifecycle.mark_exit_allowed();
    app.exit(0);
}

/// Single shared action path for tray menu/click, renderer IPC, and runtime smoke checks.
pub fn dispatch_tray_action<R: tauri::Runtime>(
    app: &AppHandle<R>,
    action: TrayAction,
) -> Result<(), String> {
    match action {
        TrayAction::Show => show_main_window(app),
        TrayAction::Hide => hide_main_window(app),
        TrayAction::Quit => {
            let lifecycle = app.state::<AppLifecycle>();
            dispatch_tray_quit(app, &lifecycle);
            Ok(())
        }
    }
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, MENU_SHOW_ID, "Show Personal HQ", true, None::<&str>)?;
    let hide_item = MenuItem::with_id(app, MENU_HIDE_ID, "Hide to Tray", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT_ID, "Quit Personal HQ", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &hide_item, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Personal HQ")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_SHOW_ID => {
                let _ = dispatch_tray_action(app, TrayAction::Show);
            }
            MENU_HIDE_ID => {
                let _ = dispatch_tray_action(app, TrayAction::Hide);
            }
            MENU_QUIT_ID => {
                let _ = dispatch_tray_action(app, TrayAction::Quit);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let _ = dispatch_tray_action(tray.app_handle(), TrayAction::Show);
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    let _tray = builder.build(app)?;
    Ok(())
}

/// Single source of truth for the IPC command registry, shared by the real app
/// and the mock-runtime tests so the negative assertions exercise the same set.
macro_rules! registered_ipc_handler {
    () => {
        tauri::generate_handler![
            desktop_get_status,
            desktop_window_hide,
            desktop_app_quit,
            // M1-04b read-only surface: PA brief/history/projects, AD Hub probe,
            // desktop.sqlite status.
            pa_get_brief,
            pa_get_history,
            pa_get_projects,
            // KR1.5 read-only operating home + goal tree (B1/B2).
            pa_get_operating_view,
            // KR1.6 read-only C2 three-state adjustment verification.
            pa_adjustment_execution,
            // KR1.4 F1 read-only delivery acceptance page data.
            pa_delivery_acceptance,
            // KR1.5 B3 read-only outcome-based progress view.
            pa_outcome_progress,
            // KR1.4 F2 read-only rework/recurrence tracking view.
            pa_acceptance_rework,
            // KR1.7 D1/D2 read-only decision inbox + revocable decision ledger.
            pa_decision_inbox,
            // KR1.7 D3 read-only change-based briefing (KR1.7 D3).
            pa_change_briefing,
            // M2-04 read-only PA sync reconciliation snapshot.
            pa_get_sync_status,
            // A1/C1 goal revisions + direction adjustment: draft/preview/workspace
            // are read-only; confirm commands are explicit, digest-gated writes.
            pa_goal_workspace,
            pa_goal_draft,
            pa_goal_revise_confirm,
            pa_goal_proposal_preview,
            pa_goal_proposal_confirm,
            ad_probe_hub,
            desktop_get_db_status,
            // M2-01 controlled write surface: two-step preflight + confirm.
            sf_write_preflight,
            sf_write_confirm,
            // M2-02 read-only SF composition pipeline and Trace replay surface.
            sf_list_flows,
            sf_list_flow_runs,
            sf_list_checkpoints,
            sf_list_traces,
            sf_get_trace_timeline,
            sf_resume_trace_stream,
            // M2-03 read-only Bot configuration catalog.
            sf_bot_catalog,
        ]
    };
}

/// Webview navigation allow-list (ARCHITECTURE.md §3.6).
///
/// Only Tauri application origins (`tauri://localhost`, `http(s)://tauri.localhost`)
/// and the local dev server declared by `build.devUrl` in `tauri.conf.json`
/// may be loaded. Every remote URL, `file:`/`data:`/`javascript:` URL, and
/// loopback origin on another port is refused.
fn is_allowed_navigation_url(url: &url::Url) -> bool {
    const DEV_SERVER_PORT: u16 = 1420;
    match url.scheme() {
        "tauri" => matches!(url.host_str(), Some("localhost") | Some("tauri.localhost")),
        "https" => url.host_str() == Some("tauri.localhost"),
        "http" => match url.host_str() {
            Some("tauri.localhost") => true,
            Some("127.0.0.1") | Some("localhost") => url.port() == Some(DEV_SERVER_PORT),
            _ => false,
        },
        _ => false,
    }
}

/// Navigation guard applied to every webview of the app.
fn navigation_guard_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("navigation-guard")
        .on_navigation(|_webview, url| is_allowed_navigation_url(url))
        .build()
}

fn build_app() -> tauri::Builder<tauri::Wry> {
    tauri::Builder::default()
        .plugin(navigation_guard_plugin())
        .manage(AppLifecycle::default())
        .setup(|app| {
            setup_tray(app.handle())?;
            let host_paths = HostPaths::resolve(app.handle());
            app.manage(host_paths);
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == MAIN_WINDOW_LABEL {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let lifecycle = window.app_handle().state::<AppLifecycle>();
                    if !lifecycle.is_exit_allowed() {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .invoke_handler(registered_ipc_handler!())
}

/// Environment-variable entry point for the explicit `tray-smoke` feature.
/// It is compiled only on Windows with that feature enabled; default release
/// builds contain neither this constant nor the driver below.
#[cfg(all(target_os = "windows", feature = "tray-smoke"))]
const TRAY_SMOKE_ENV: &str = "PERSONAL_HQ_M1_01_TRAY_SMOKE_REPORT";

/// Explicitly enabled runtime smoke path for Windows tray evidence.
///
/// This path starts the real Tauri event loop and exercises the same tray
/// action dispatcher, `CloseRequested` guard, hidden state, restore, and exit code.
/// It is absent from the default release binary.
#[cfg(all(target_os = "windows", feature = "tray-smoke"))]
fn run_tray_smoke(report_path: &str) -> i32 {
    use std::fs;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    #[derive(Clone, Copy)]
    enum SmokeAction {
        None,
        Hide,
        CloseWindow,
        Quit,
    }

    #[derive(Clone, Default)]
    struct SmokeState {
        phases: Vec<String>,
        error: Option<String>,
        /// 0 = starting, 1 = hidden and marker ready, 2 = restored and close
        /// requested, 3 = close guard verified and quit requested, 4 = exit seen.
        step: u8,
        tray_registered: bool,
        tray_configured: bool,
        csp_configured: bool,
        initial_visible: Option<bool>,
        hidden_after_hide: Option<bool>,
        restored_by_tray_click: Option<bool>,
        close_requested_observed: bool,
        hidden_while_close_blocked: Option<bool>,
        exit_blocked: Option<bool>,
        quit_dispatched: bool,
        exit_event: bool,
        requested_close: bool,
    }

    let ready_marker = format!("{report_path}.ready");
    let context = tauri::generate_context!();
    let state = Arc::new(Mutex::new(SmokeState::default()));
    let plugin_state = Arc::clone(&state);
    let plugin_marker = ready_marker.clone();
    let plugin = tauri::plugin::Builder::<tauri::Wry>::new("m1-tray-smoke")
        .on_event(move |app, event| {
            // Never hold the state lock while calling window operations that may
            // synchronously emit another event (window.close in particular).
            let action = {
                let Ok(mut state) = plugin_state.lock() else {
                    return;
                };
                let mut action = SmokeAction::None;
                match event {
                    RunEvent::Ready if state.step == 0 && state.error.is_none() => {
                        let tray_registered = app.tray_by_id(TRAY_ID).is_some();
                        let status = runtime_status_dto(app);
                        let initial_visible = app
                            .get_webview_window(MAIN_WINDOW_LABEL)
                            .and_then(|window| window.is_visible().ok());
                        state.tray_registered = tray_registered;
                        state.tray_configured = status.tray_configured;
                        state.csp_configured = status.csp_configured;
                        state.initial_visible = initial_visible;
                        state.phases.push(format!(
                            "ready:tray_registered={tray_registered}:tray_configured={}:csp_configured={}:initial_visible={initial_visible:?}",
                            status.tray_configured, status.csp_configured
                        ));
                        if !tray_registered || !status.tray_configured {
                            state.error =
                                Some("tray resource not reported by runtime status at Ready".into());
                            action = SmokeAction::Quit;
                        } else if !status.csp_configured {
                            state.error =
                                Some("runtime config does not contain the exact strict CSP".into());
                            action = SmokeAction::Quit;
                        } else if initial_visible != Some(true) {
                            state.error = Some(format!(
                                "main window expected visible at Ready, got {initial_visible:?}"
                            ));
                            action = SmokeAction::Quit;
                        } else {
                            action = SmokeAction::Hide;
                        }
                    }
                    RunEvent::MainEventsCleared
                        if state.step == 1 && state.error.is_none() && !state.requested_close =>
                    {
                        // After the real Shell tray left-click triggers the shared
                        // Show dispatcher, the next main-loop tick sees the window
                        // restored. Then request a close so the production
                        // CloseRequested guard is exercised.
                        let restored = app
                            .get_webview_window(MAIN_WINDOW_LABEL)
                            .and_then(|window| window.is_visible().ok())
                            == Some(true);
                        if restored {
                            state.restored_by_tray_click = Some(true);
                            state.requested_close = true;
                            state.step = 2;
                            state.phases.push("restored_by_tray_click:true".into());
                            action = SmokeAction::CloseWindow;
                        }
                    }
                    RunEvent::WindowEvent { label, event, .. }
                        if label == MAIN_WINDOW_LABEL
                            && matches!(event, WindowEvent::CloseRequested { .. })
                            && state.requested_close =>
                    {
                        state.close_requested_observed = true;
                        state.phases.push("close_requested_observed:true".into());
                    }
                    RunEvent::MainEventsCleared
                        if state.step == 2
                            && state.close_requested_observed
                            && state.error.is_none() =>
                    {
                        let window_exists = app.get_webview_window(MAIN_WINDOW_LABEL).is_some();
                        let hidden = app
                            .get_webview_window(MAIN_WINDOW_LABEL)
                            .and_then(|window| window.is_visible().ok());
                        let exit_blocked = !app.state::<AppLifecycle>().is_exit_allowed();
                        state.hidden_while_close_blocked = hidden;
                        state.exit_blocked = Some(exit_blocked);
                        state.phases.push(format!(
                            "close_guard:window_exists={window_exists}:hidden={hidden:?}:exit_blocked={exit_blocked}"
                        ));
                        if !window_exists || hidden != Some(false) || !exit_blocked {
                            state.error =
                                Some("CloseRequested guard did not hide and block exit".into());
                            action = SmokeAction::Quit;
                        } else {
                            state.step = 3;
                            state.quit_dispatched = true;
                            state.phases.push("close_guard_verified:true".into());
                            action = SmokeAction::Quit;
                        }
                    }
                    RunEvent::Exit => {
                        state.exit_event = true;
                        state.step = 4;
                        state.phases.push("exit_event:true".into());
                    }
                    _ => {}
                }
                action
            };

            match action {
                SmokeAction::Hide => {
                    let result = dispatch_tray_action(app, TrayAction::Hide);
                    let hidden = app
                        .get_webview_window(MAIN_WINDOW_LABEL)
                        .and_then(|window| window.is_visible().ok());
                    let mut error = None;
                    if let Ok(mut state) = plugin_state.lock() {
                        state.hidden_after_hide = hidden;
                        state.phases.push(format!(
                            "hide_action:ok={}:hidden={hidden:?}",
                            result.is_ok()
                        ));
                        if result.is_err() || hidden != Some(false) {
                            error = Some(format!(
                                "shared Hide action did not hide main window: {result:?}, visible={hidden:?}"
                            ));
                            state.error = error.clone();
                        } else {
                            state.step = 1;
                        }
                    }
                    if error.is_none() {
                        let marker_result = fs::write(&plugin_marker, b"ready-for-tray-click");
                        if let Ok(mut state) = plugin_state.lock() {
                            match marker_result {
                                Ok(()) => state.phases.push("ready_marker_written:true".into()),
                                Err(err) => {
                                    state.error =
                                        Some(format!("failed to write ready marker: {err}"));
                                }
                            }
                        }
                    }
                    if plugin_state
                        .lock()
                        .map(|state| state.error.is_some())
                        .unwrap_or(true)
                    {
                        let _ = dispatch_tray_action(app, TrayAction::Quit);
                    }
                }
                SmokeAction::CloseWindow => {
                    let close_error = app
                        .get_webview_window(MAIN_WINDOW_LABEL)
                        .ok_or_else(|| "main window missing before close".to_string())
                        .and_then(|window| window.close().map_err(|err| err.to_string()));
                    if let Err(err) = close_error {
                        if let Ok(mut state) = plugin_state.lock() {
                            state.error = Some(format!("window.close failed: {err}"));
                        }
                        let _ = dispatch_tray_action(app, TrayAction::Quit);
                    }
                }
                SmokeAction::Quit => {
                    let _ = dispatch_tray_action(app, TrayAction::Quit);
                }
                SmokeAction::None => {}
            }
        })
        .build();
    let app = match build_app().plugin(plugin).build(context) {
        Ok(value) => value,
        Err(err) => {
            let report = serde_json::json!({
                "ok": false,
                "exitCode": null,
                "error": format!("build app failed: {err}"),
            });
            let _ = fs::write(
                report_path,
                serde_json::to_vec_pretty(&report).unwrap_or_else(|_| b"{}".to_vec()),
            );
            return 4;
        }
    };

    // Watchdog for all phases, including a quit that was dispatched but never
    // exited. It only runs code on the main thread after releasing its lock.
    let watcher_state = Arc::clone(&state);
    let watcher_app = app.handle().clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(20));
        if let Ok(mut guard) = watcher_state.lock() {
            if !guard.exit_event && guard.error.is_none() {
                guard.error = Some("tray smoke timed out".into());
            }
        }
        let quit_app = watcher_app.clone();
        let _ = watcher_app.run_on_main_thread(move || {
            let _ = dispatch_tray_action(&quit_app, TrayAction::Quit);
        });
    });

    let exit_code = app.run_return(|_, _| {});
    let final_state = state.lock().map(|guard| guard.clone()).unwrap_or_default();
    let ok = exit_code == 0
        && final_state.error.is_none()
        && final_state.tray_registered
        && final_state.tray_configured
        && final_state.csp_configured
        && final_state.initial_visible == Some(true)
        && final_state.hidden_after_hide == Some(false)
        && final_state.restored_by_tray_click == Some(true)
        && final_state.close_requested_observed
        && final_state.hidden_while_close_blocked == Some(false)
        && final_state.exit_blocked == Some(true)
        && final_state.quit_dispatched
        && final_state.exit_event;
    let report = serde_json::json!({
        "ok": ok,
        "exitCode": exit_code,
        "phases": final_state.phases,
        "evidence": {
            "trayRegistered": final_state.tray_registered,
            "trayConfigured": final_state.tray_configured,
            "cspConfigured": final_state.csp_configured,
            "initialVisible": final_state.initial_visible,
            "hiddenAfterHide": final_state.hidden_after_hide,
            "restoredByTrayClick": final_state.restored_by_tray_click,
            "closeRequestedObserved": final_state.close_requested_observed,
            "hiddenWhileCloseBlocked": final_state.hidden_while_close_blocked,
            "exitBlockedBeforeQuit": final_state.exit_blocked,
            "quitDispatched": final_state.quit_dispatched,
            "exitEvent": final_state.exit_event,
        },
        "error": final_state.error,
    });
    let _ = fs::write(
        report_path,
        serde_json::to_vec_pretty(&report).unwrap_or_else(|_| b"{}".to_vec()),
    );
    if ok {
        0
    } else {
        1
    }
}

pub fn run() {
    #[cfg(all(target_os = "windows", feature = "tray-smoke"))]
    if let Ok(report_path) = std::env::var(TRAY_SMOKE_ENV) {
        std::process::exit(run_tray_smoke(&report_path));
    }

    build_app()
        .run(tauri::generate_context!())
        .expect("error while running Personal HQ desktop host");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_dto_carries_inputs_verbatim_and_is_secret_free() {
        let dto = build_status_dto(true, false);
        let json = serde_json::to_string(&dto).expect("serialize status dto");
        let lower = json.to_ascii_lowercase();

        assert_eq!(dto.sf_status, "unavailable");
        assert_eq!(dto.pa_status, "unavailable");
        assert_eq!(dto.ad_hub_status, "unavailable");
        assert_eq!(dto.routing_observer_status, "unavailable");
        assert_eq!(dto.transport_mode, "unknown");
        assert!(dto.tray_configured);
        assert!(!dto.csp_configured);

        for forbidden in [
            "token",
            "authorization",
            "bearer",
            "apikey",
            "password",
            "secret",
        ] {
            assert!(
                !lower.contains(forbidden),
                "status DTO must not expose sensitive field/value: {forbidden}"
            );
        }
    }

    #[test]
    fn csp_status_reads_actual_config_and_rejects_missing_or_weak_policy() {
        let context = tauri::test::mock_context(tauri::test::noop_assets());
        let app = tauri::test::mock_builder()
            .build(context)
            .expect("build empty mock app");
        let dto = runtime_status_dto(app.handle());
        assert!(!dto.tray_configured, "no tray was registered in empty app");
        assert!(!dto.csp_configured, "empty config has no CSP");

        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().app.security.csp = Some(Csp::Policy(STRICT_CSP.to_string()));
        let app = tauri::test::mock_builder()
            .build(context)
            .expect("build strict-config mock app");
        let dto = runtime_status_dto(app.handle());
        assert!(!dto.tray_configured);
        assert!(dto.csp_configured);

        let mut weak_context = tauri::test::mock_context(tauri::test::noop_assets());
        weak_context.config_mut().app.security.csp = Some(Csp::Policy("default-src *".into()));
        let weak_app = tauri::test::mock_builder()
            .build(weak_context)
            .expect("build weak-config mock app");
        assert!(!runtime_status_dto(weak_app.handle()).csp_configured);
    }

    #[test]
    fn generated_context_carries_strict_csp_config() {
        let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        assert!(csp_matches_strict(
            context.config().app.security.csp.as_ref()
        ));
    }

    #[test]
    fn navigation_guard_allows_only_tauri_and_local_dev_origins() {
        for allowed in [
            "tauri://localhost/",
            "tauri://localhost/index.html",
            "http://tauri.localhost/",
            "https://tauri.localhost/index.html",
            "http://127.0.0.1:1420/",
            "http://localhost:1420/index.html",
        ] {
            let url = allowed.parse::<url::Url>().expect("parse allowed url");
            assert!(is_allowed_navigation_url(&url), "must allow {allowed}");
        }
        for denied in [
            "https://example.invalid/",
            "http://example.invalid/",
            "http://127.0.0.1:9999/",
            "http://localhost:1421/",
            "https://127.0.0.1:1420/",
            "http://tauri.localhost.invalid/",
            "file:///etc/passwd",
            "data:text/html,synthetic",
            "javascript:alert(1)",
        ] {
            let url = denied.parse::<url::Url>().expect("parse denied url");
            assert!(!is_allowed_navigation_url(&url), "must deny {denied}");
        }
    }

    #[test]
    fn generated_context_denies_new_windows_explicitly() {
        let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        assert_eq!(
            context.config().app.windows[0].on_new_window,
            tauri::utils::config::OnNewWindow::Deny
        );
    }

    #[test]
    fn strict_csp_blocks_external_origins_and_frames() {
        assert!(STRICT_CSP.contains("default-src 'self'"));
        assert!(STRICT_CSP.contains("script-src 'self'"));
        assert!(STRICT_CSP.contains("connect-src ipc: http://ipc.localhost"));
        assert!(STRICT_CSP.contains("frame-src 'none'"));
        assert!(STRICT_CSP.contains("object-src 'none'"));
        assert!(!STRICT_CSP.contains("unsafe-eval"));
        assert!(!STRICT_CSP.contains("https://"));
    }

    #[test]
    fn lifecycle_exit_flag_defaults_false_and_transitions_once() {
        let lifecycle = AppLifecycle::default();
        assert!(!lifecycle.is_exit_allowed());
        lifecycle.mark_exit_allowed();
        assert!(lifecycle.is_exit_allowed());
    }

    #[test]
    fn tauri_conf_csp_matches_strict_csp_constant() {
        let raw = include_str!("../tauri.conf.json");
        let value: serde_json::Value = serde_json::from_str(raw).expect("parse tauri.conf.json");
        let csp = value["app"]["security"]["csp"]
            .as_str()
            .expect("app.security.csp must be a string");
        assert_eq!(csp, STRICT_CSP);
        // M2-06 enables only the unsigned-dev Windows NSIS user-level bundle.
        assert_eq!(value["bundle"]["active"].as_bool(), Some(true));
        assert_eq!(value["bundle"]["targets"], serde_json::json!(["nsis"]));
        assert_eq!(
            value["bundle"]["windows"]["nsis"]["installMode"].as_str(),
            Some("currentUser")
        );
        assert_eq!(
            value["bundle"]["createUpdaterArtifacts"].as_bool(),
            Some(false)
        );
        assert!(value["bundle"]["signCommand"].is_null());
        assert!(value["bundle"]["windows"]["certificateThumbprint"].is_null());
    }

    fn host_paths_fixture(root: &Path) -> HostPaths {
        HostPaths {
            node_program: root.join("fake-node.cmd"),
            pa_cli_script: root.join("cli.ts"),
            pa_home: None,
            ad_descriptor_path: root.join("agent-hub.json"),
            desktop_data_dir: Some(root.to_path_buf()),
            sf_descriptor_path: root.join("daemon.json"),
        }
    }

    fn mock_ipc_app(host: HostPaths) -> tauri::App<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .manage(host)
            .manage(AppLifecycle::default())
            .invoke_handler(registered_ipc_handler!())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build mock app")
    }

    fn mock_window(
        app: &tauri::App<tauri::test::MockRuntime>,
        label: &str,
    ) -> tauri::WebviewWindow<tauri::test::MockRuntime> {
        tauri::WebviewWindowBuilder::new(app, label, Default::default())
            .build()
            .expect("build mock window")
    }

    fn invoke_ipc(
        window: &tauri::WebviewWindow<tauri::test::MockRuntime>,
        command: &str,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, serde_json::Value> {
        let url = if cfg!(any(windows, target_os = "android")) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        };
        let request = tauri::webview::InvokeRequest {
            cmd: command.into(),
            callback: tauri::ipc::CallbackFn(0),
            error: tauri::ipc::CallbackFn(1),
            url: url.parse().expect("invoke url"),
            body: tauri::ipc::InvokeBody::Json(payload),
            headers: Default::default(),
            invoke_key: tauri::test::INVOKE_KEY.to_string(),
        };
        tauri::test::get_ipc_response(window, request).map(|body| {
            body.deserialize::<serde_json::Value>()
                .expect("deserialize")
        })
    }

    #[test]
    fn pa_cli_script_resolution_prefers_override_then_dev_layout() {
        assert_eq!(
            resolve_pa_cli_script(Some(OsStr::new("synthetic/cli.ts")), None),
            PathBuf::from("synthetic/cli.ts")
        );
        assert_eq!(
            resolve_pa_cli_script(Some(OsStr::new("   ")), None),
            PathBuf::from("apps")
                .join("personal-agent")
                .join("src")
                .join("cli.ts")
        );

        let directory = tempfile::tempdir().expect("tempdir");
        let exe = directory
            .path()
            .join("apps")
            .join("desktop")
            .join("src-tauri")
            .join("target")
            .join("debug")
            .join("personal-hq-desktop.exe");
        let script = directory
            .path()
            .join("apps")
            .join("personal-agent")
            .join("src")
            .join("cli.ts");
        std::fs::create_dir_all(script.parent().expect("parent")).expect("mkdir");
        std::fs::write(&script, "// synthetic").expect("write script");

        assert_eq!(resolve_pa_cli_script(None, Some(&exe)), script);
    }

    #[test]
    fn host_paths_debug_redacts_user_paths() {
        let directory = tempfile::tempdir().expect("tempdir");
        let host = host_paths_fixture(directory.path());
        let rendered = format!("{host:?}");
        assert!(rendered.contains("<redacted>"));
        assert!(!rendered.contains(&directory.path().to_string_lossy().into_owned()));
    }

    #[test]
    fn pa_dtos_sanitize_free_text_fields_including_control_and_html_samples() {
        use serde_json::json;

        let win_path = ["C:", "Users", "alice", "secret.txt"].join("\\");
        let html = "<script>alert('dto')</script>";
        let control = "\u{0007}\u{001b}[31m";
        let goal_title = format!("{html}{control} Fix login token=synthetic-goal-token {win_path}");
        let goal_acceptance =
            "Accept\n\rAccept <img src=x onerror=alert(1)> Authorization: Bearer synthetic-dto-bearer-12345"
                .to_owned();
        let decision_summary = format!(
            "Summary {html} contact dev.ops+alert@example.org fallback=https://alice:pw@example.invalid/x"
        );
        let task_title = format!("Task{control} title {html} token=synthetic-task-token");
        let task_exception =
            format!("Exception <svg onload=alert(1)> token=synthetic-exception-token {win_path}");
        let holder = format!("holder token=synthetic-holder-token {html}");
        let project_check = "lint token=synthetic-check-token".to_owned();
        let history_note = format!("history {html}{control} token=synthetic-history-token");

        let brief = pa_client::parse_brief(&json!({
            "sequence": 9,
            "goals": [{
                "id": "g1",
                "title": goal_title,
                "acceptance": goal_acceptance,
                "priority": 1,
                "status": "open"
            }],
            "decisions": [{
                "id": "d1",
                "goalId": "g1",
                "sourceRef": "ref",
                "summary": decision_summary
            }],
            "tasks": [{
                "id": "t1",
                "goalId": "g1",
                "title": task_title,
                "owner": "hq",
                "dependsOn": [],
                "version": 1,
                "status": "ready",
                "evidence": [{"note": format!("evidence {html} token=synthetic-evidence-token")}],
                "exception": task_exception,
                "observedAt": "2026-01-01T00:00:00Z",
                "waitingFor": []
            }]
        }))
        .expect("parse brief");
        let brief = serde_json::to_value(PaBriefDto::from(brief)).expect("brief value");

        assert_eq!(
            brief["goals"][0]["title"],
            sanitize::sanitize_text(&goal_title)
        );
        assert_eq!(
            brief["goals"][0]["acceptance"],
            sanitize::sanitize_text(&goal_acceptance)
        );
        assert_eq!(
            brief["decisions"][0]["summary"],
            sanitize::sanitize_text(&decision_summary)
        );
        assert_eq!(
            brief["tasks"][0]["title"],
            sanitize::sanitize_text(&task_title)
        );
        assert_eq!(
            brief["tasks"][0]["exception"],
            sanitize::sanitize_text(&task_exception)
        );
        assert_eq!(
            brief["tasks"][0]["evidence"][0]["note"],
            sanitize::sanitize_text(&format!("evidence {html} token=synthetic-evidence-token"))
        );

        let rendered = brief.to_string();
        for secret in [
            "synthetic-goal-token",
            "synthetic-dto-bearer-12345",
            "synthetic-task-token",
            "synthetic-exception-token",
            "synthetic-evidence-token",
            "alice",
            "dev.ops+alert@example.org",
            "pw@example.invalid",
        ] {
            assert!(
                !rendered.contains(secret),
                "leaked {secret:?} in {rendered}"
            );
        }
        assert!(rendered.contains("REDACTED"));
        assert!(rendered.contains("<HOME>"));
        // `sanitize_text` redacts secrets/paths only; HTML fragments and control
        // characters remain literal text (the renderer treats DTO strings as
        // text: React text nodes, no dangerouslySetInnerHTML, strict CSP) and
        // must not bypass redaction.
        let goal_title_out = brief["goals"][0]["title"].as_str().expect("title string");
        assert!(goal_title_out.contains(html), "out={goal_title_out:?}");
        assert!(goal_title_out.contains(control), "out={goal_title_out:?}");

        let lease = PaLeaseViewDto::from(pa_client::LeaseView {
            state: pa_client::LeaseState::Known,
            epoch: Some(4),
            holder: Some(holder.clone()),
            expires_at: Some(1_767_225_600_000),
            truncated: false,
        });
        let lease = serde_json::to_value(&lease).expect("lease value");
        assert_eq!(lease["holder"], sanitize::sanitize_text(&holder));
        assert!(!lease.to_string().contains("synthetic-holder-token"));

        let projects = pa_client::parse_projects(&json!({
            "projects": [{
                "id": "p1",
                "factoryId": "f1",
                "riskLevel": "high",
                "baseSha": "abc123",
                "checks": ["lint", project_check]
            }]
        }))
        .expect("parse projects");
        let projects = serde_json::to_value(PaProjectsDto::from(projects)).expect("projects value");
        assert_eq!(projects["projects"][0]["checks"][0], "lint");
        assert_eq!(
            projects["projects"][0]["checks"][1],
            sanitize::sanitize_text(&project_check)
        );
        assert!(!projects.to_string().contains("synthetic-check-token"));

        let history = pa_client::parse_history(&json!({
            "entries": [{
                "seq": 1,
                "kind": "task",
                "id": "t1",
                "at": "2026-01-02T00:00:00Z",
                "action": "transfer",
                "data": {"note": history_note}
            }]
        }))
        .expect("parse history");
        let history = serde_json::to_value(PaHistoryPageDto::from(history)).expect("history value");
        assert_eq!(
            history["entries"][0]["data"]["note"],
            sanitize::sanitize_text(&history_note)
        );
        assert!(!history.to_string().contains("synthetic-history-token"));
    }

    #[test]
    fn pa_dtos_use_camel_case_keep_unknown_leases_and_strip_evidence_secrets() {
        use serde_json::json;

        let brief = pa_client::parse_brief(&json!({
            "sequence": 7,
            "goals": [{"id": "g1", "title": "goal", "acceptance": "acc", "priority": 2}],
            "decisions": [{"id": "d1", "goalId": "g1", "sourceRef": "ref", "summary": "sum"}],
            "tasks": [{
                "id": "t1",
                "goalId": "g1",
                "title": "task",
                "owner": "hq",
                "dependsOn": ["t0"],
                "version": 1,
                "status": "ready",
                "evidence": [{"note": "kept", "token": "synthetic-secret-value"}],
                "observedAt": "2026-01-01T00:00:00Z",
                "waitingFor": []
            }]
        }))
        .expect("parse brief");
        let rendered = serde_json::to_string(&PaBriefDto::from(brief)).expect("serialize brief");
        assert!(!rendered.contains("synthetic-secret-value"));
        let value: serde_json::Value = serde_json::from_str(&rendered).expect("value");
        assert_eq!(value["tasks"][0]["goalId"], "g1");
        assert_eq!(value["tasks"][0]["dependsOn"], json!(["t0"]));
        assert_eq!(value["tasks"][0]["observedAt"], "2026-01-01T00:00:00Z");
        assert_eq!(value["tasks"][0]["lease"]["state"], "unknown");
        assert_eq!(value["tasks"][0]["lease"]["truncated"], false);
        assert!(value["tasks"][0]["lease"]["epoch"].is_null());

        let history = pa_client::parse_history(&json!({
            "entries": [{
                "seq": 3,
                "kind": "task",
                "id": "t1",
                "at": "2026-01-02T00:00:00Z",
                "action": "transfer",
                "data": {"token": "synthetic-history-secret"}
            }]
        }))
        .expect("parse history");
        let rendered =
            serde_json::to_string(&PaHistoryPageDto::from(history)).expect("serialize history");
        assert!(!rendered.contains("synthetic-history-secret"));
        let value: serde_json::Value = serde_json::from_str(&rendered).expect("value");
        assert_eq!(value["pageLimitReached"], false);
        assert!(value["nextAfter"].is_null());

        let projects = pa_client::parse_projects(&json!({
            "projects": [{
                "id": "p1",
                "factoryId": "f1",
                "riskLevel": "high",
                "baseSha": "abc123",
                "checks": ["lint"]
            }]
        }))
        .expect("parse projects");
        let value =
            serde_json::to_value(PaProjectsDto::from(projects)).expect("serialize projects");
        assert_eq!(value["projects"][0]["factoryId"], "f1");
        assert_eq!(value["projects"][0]["riskLevel"], "high");
    }

    #[test]
    fn ad_probe_ipc_returns_only_a_secret_free_summary_and_stays_fail_closed() {
        use serde_json::json;

        const TOKEN: &str = "synthetic-hub-token-value";
        const ENDPOINT: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

        let directory = tempfile::tempdir().expect("tempdir");
        let host = host_paths_fixture(directory.path());
        let descriptor_path = host.ad_descriptor_path.clone();
        let app = mock_ipc_app(host);
        let window = mock_window(&app, "main");

        std::fs::write(
            &descriptor_path,
            format!(
                "{{\"base_url\":\"http://127.0.0.1:41234\",\"auth_token\":\"{TOKEN}\",\"endpoint_id\":\"{ENDPOINT}\"}}"
            ),
        )
        .expect("write descriptor");
        let summary = invoke_ipc(&window, "ad_probe_hub", json!({})).expect("summary");
        assert_eq!(
            summary,
            json!({
                "baseUrl": "http://127.0.0.1:41234",
                "endpointId": ENDPOINT,
                "schemaVersion": 1,
                "tokenPresent": true
            })
        );
        assert!(!summary.to_string().contains(TOKEN));

        std::fs::write(
            &descriptor_path,
            format!(
                "{{\"base_url\":\"http://127.0.0.1:41234\",\"auth_token\":\"{TOKEN}\",\"endpoint_id\":\"{ENDPOINT}\",\"schema_version\":2}}"
            ),
        )
        .expect("write unsupported descriptor");
        assert_eq!(
            invoke_ipc(&window, "ad_probe_hub", json!({})),
            Err(json!({"code": "AD_HUB_SCHEMA_UNSUPPORTED"}))
        );

        std::fs::write(
            &descriptor_path,
            format!(
                "{{\"base_url\":\"http://127.0.0.1:41234\",\"auth_token\":\"{TOKEN}\",\"endpoint_id\":\"{ENDPOINT}\",\"unexpected\":true}}"
            ),
        )
        .expect("write unknown-field descriptor");
        assert_eq!(
            invoke_ipc(&window, "ad_probe_hub", json!({})),
            Err(json!({"code": "AD_HUB_DESCRIPTOR_UNKNOWN_FIELD"}))
        );
    }

    #[test]
    fn desktop_db_ipc_is_read_only_and_rejects_newer_schemas() {
        use serde_json::json;

        let directory = tempfile::tempdir().expect("tempdir");
        let host = host_paths_fixture(directory.path());
        let data_dir = host
            .desktop_data_dir
            .clone()
            .expect("desktop data dir fixture");
        let app = mock_ipc_app(host);
        let window = mock_window(&app, "main");
        let db_path = data_dir.join(desktop_db::DESKTOP_DB_FILE_NAME);

        assert_eq!(
            invoke_ipc(&window, "desktop_get_db_status", json!({})),
            Err(json!({"code": "DESKTOP_DB_MISSING"}))
        );
        assert!(
            !db_path.exists(),
            "read-only open must never create the file"
        );

        let connection = rusqlite::Connection::open(&db_path).expect("seed db");
        connection
            .execute_batch(
                "CREATE TABLE ui_preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 PRAGMA user_version = 2;",
            )
            .expect("seed v2");
        drop(connection);
        assert_eq!(
            invoke_ipc(&window, "desktop_get_db_status", json!({})),
            Ok(json!({"userVersion": 2, "supportedSchemaVersion": 2}))
        );

        let connection = rusqlite::Connection::open(&db_path).expect("reopen db");
        connection
            .execute_batch("PRAGMA user_version = 3;")
            .expect("seed newer version");
        drop(connection);
        let before = std::fs::read(&db_path).expect("read db bytes");
        let error = invoke_ipc(&window, "desktop_get_db_status", json!({}))
            .expect_err("newer schema must fail closed");
        assert_eq!(
            error,
            json!({
                "code": "DESKTOP_DB_VERSION_TOO_NEW",
                "foundVersion": 3,
                "supportedVersion": 2
            })
        );
        assert_eq!(std::fs::read(&db_path).expect("read db bytes"), before);
    }

    #[test]
    fn all_registered_ipc_commands_reject_non_main_windows() {
        use serde_json::json;

        let directory = tempfile::tempdir().expect("tempdir");
        let host = host_paths_fixture(directory.path());
        let app = mock_ipc_app(host);
        let other = mock_window(&app, "other");
        let commands: [(&str, serde_json::Value); 30] = [
            ("desktop_get_status", json!({})),
            ("desktop_window_hide", json!({})),
            ("desktop_app_quit", json!({})),
            ("pa_get_brief", json!({})),
            ("pa_get_history", json!({"after": 0})),
            ("pa_get_projects", json!({})),
            ("pa_get_operating_view", json!({})),
            ("pa_adjustment_execution", json!({})),
            ("pa_delivery_acceptance", json!({})),
            ("pa_outcome_progress", json!({})),
            ("pa_acceptance_rework", json!({})),
            ("pa_decision_inbox", json!({})),
            ("pa_change_briefing", json!({})),
            ("pa_get_sync_status", json!({})),
            ("pa_goal_workspace", json!({})),
            (
                "pa_goal_draft",
                json!({"text": "x", "decider": "user-synthetic", "goalId": null}),
            ),
            (
                "pa_goal_revise_confirm",
                json!({
                    "goalId": "g1",
                    "text": "x",
                    "decider": "user-synthetic",
                    "idempotencyKey": "rev-1",
                    "confirmDigest": "a".repeat(64)
                }),
            ),
            (
                "pa_goal_proposal_preview",
                json!({
                    "goalId": "g1",
                    "text": "x",
                    "decider": "user-synthetic",
                    "proposalId": null,
                    "acceptanceChange": null
                }),
            ),
            (
                "pa_goal_proposal_confirm",
                json!({
                    "goalId": "g1",
                    "text": "x",
                    "decider": "user-synthetic",
                    "idempotencyKey": "dir-1",
                    "confirmDigest": "a".repeat(64),
                    "proposalId": null,
                    "acceptanceChange": null
                }),
            ),
            ("ad_probe_hub", json!({})),
            ("desktop_get_db_status", json!({})),
            (
                "sf_list_flows",
                json!({"factoryId": "factory-a", "projectId": "proj-a"}),
            ),
            (
                "sf_list_flow_runs",
                json!({"factoryId": "factory-a", "projectId": "proj-a"}),
            ),
            (
                "sf_list_checkpoints",
                json!({"factoryId": "factory-a", "projectId": "proj-a"}),
            ),
            (
                "sf_list_traces",
                json!({"factoryId": "factory-a", "projectId": "proj-a"}),
            ),
            (
                "sf_get_trace_timeline",
                json!({
                    "factoryId": "factory-a",
                    "projectId": "proj-a",
                    "runId": "run-1",
                    "afterSeq": null,
                    "atSeq": null,
                    "mode": "first_anomaly"
                }),
            ),
            (
                "sf_resume_trace_stream",
                json!({
                    "factoryId": "factory-a",
                    "projectId": "proj-a",
                    "runId": "run-1",
                    "afterSeq": 0,
                    "maxEvents": 10,
                    "idleMs": 100
                }),
            ),
            (
                "sf_write_preflight",
                json!({
                    "sessionId": "sess-1",
                    "action": "approve",
                    "factoryId": "factory-1",
                    "projectId": null
                }),
            ),
            (
                "sf_write_confirm",
                json!({
                    "sessionId": "sess-1",
                    "action": "approve",
                    "factoryId": "factory-1",
                    "projectId": null,
                    "confirmDigest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    "expectedRevision": 1,
                    "basis": "synthetic basis",
                    "grantRef": null,
                    "expectedSnapshot": null
                }),
            ),
            ("sf_bot_catalog", json!({"factoryId": null})),
        ];
        for (command, payload) in commands {
            assert_eq!(
                invoke_ipc(&other, command, payload),
                Err(json!({"code": "IPC_WINDOW_NOT_ALLOWED"})),
                "non-main window must be rejected for {command}"
            );
        }
    }

    #[test]
    fn skeleton_commands_are_guarded_and_available_to_the_main_window() {
        use serde_json::json;

        let directory = tempfile::tempdir().expect("tempdir");
        let host = host_paths_fixture(directory.path());
        let app = mock_ipc_app(host);
        let main = mock_window(&app, "main");

        let status = invoke_ipc(&main, "desktop_get_status", json!({})).expect("status");
        assert_eq!(status["stage"], "m1-01-skeleton");
        assert_eq!(status["trayConfigured"], json!(false));
        assert_eq!(status["cspConfigured"], json!(false));
        invoke_ipc(&main, "desktop_window_hide", json!({})).expect("hide");
        // `desktop_app_quit` is only invoked on non-main windows in tests because
        // the mock runtime implements `request_exit` with `unimplemented!()`.
    }

    #[test]
    fn unregistered_write_commands_are_not_reachable_from_the_renderer() {
        use serde_json::json;

        let directory = tempfile::tempdir().expect("tempdir");
        let host = host_paths_fixture(directory.path());
        let app = mock_ipc_app(host);
        let main = mock_window(&app, "main");
        for forbidden in [
            "pa_goal",
            "pa_task",
            "pa_decision",
            "pa_submit",
            "pa_sync",
            "pa_cancel",
            "pa_track_ad",
            "desktop_db_migrate",
            "desktop_db_write_preference",
            "desktop_db_backup",
            "desktop_window_show",
        ] {
            assert_eq!(
                invoke_ipc(&main, forbidden, json!({})),
                Err(json!(format!("Command {forbidden} not found"))),
                "write/mutation command {forbidden} must not be registered"
            );
        }
    }

    #[test]
    fn sf_write_ipc_requires_main_window_and_rejects_blank_basis_locally() {
        use serde_json::json;

        let directory = tempfile::tempdir().expect("tempdir");
        let host = host_paths_fixture(directory.path());
        let app = mock_ipc_app(host);
        let main = mock_window(&app, "main");

        let digest = "a".repeat(64);
        let error = invoke_ipc(
            &main,
            "sf_write_confirm",
            json!({
                "sessionId": "sess-1",
                "action": "approve",
                "factoryId": "factory-1",
                "projectId": null,
                "confirmDigest": digest,
                "expectedRevision": 1,
                "basis": "  \n ",
                "grantRef": null,
                "expectedSnapshot": null
            }),
        )
        .expect_err("blank basis must fail locally");
        assert_eq!(error, json!({"code": "WRITE_OPS_APPROVAL_BASIS_REQUIRED"}));

        let error = invoke_ipc(
            &main,
            "sf_write_preflight",
            json!({
                "sessionId": "../escape",
                "action": "approve",
                "factoryId": "factory-1",
                "projectId": null
            }),
        )
        .expect_err("traversal id must fail locally");
        assert_eq!(error, json!({"code": "WRITE_OPS_INVALID_REQUEST"}));
    }

    #[test]
    fn sf_write_ipc_round_trip_uses_daemon_descriptor_and_two_step_flow() {
        use serde_json::json;
        use std::io::{Read, Write};

        fn spawn_http_responses(
            responses: Vec<(&'static str, String)>,
        ) -> (String, std::thread::JoinHandle<()>) {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
            let addr = listener.local_addr().expect("addr");
            let handle = std::thread::spawn(move || {
                for (status, body) in responses {
                    let Ok((mut stream, _)) = listener.accept() else {
                        break;
                    };
                    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    let header_end = loop {
                        let Ok(n) = stream.read(&mut chunk) else {
                            break None;
                        };
                        if n == 0 {
                            break None;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                        if let Some(idx) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break Some(idx + 4);
                        }
                    };
                    let Some(header_end) = header_end else {
                        continue;
                    };
                    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
                    let content_length = head
                        .lines()
                        .find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse::<usize>().ok())
                                .flatten()
                        })
                        .unwrap_or(0);
                    while buf.len() < header_end + content_length {
                        let Ok(n) = stream.read(&mut chunk) else {
                            break;
                        };
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                    }
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes());
                    let _ = stream.flush();
                }
            });
            (format!("http://{addr}"), handle)
        }

        let directory = tempfile::tempdir().expect("tempdir");
        let host = host_paths_fixture(directory.path());
        let digest = "a".repeat(64);
        let detail = json!({
            "summary": {
                "sessionId": "sess-1",
                "factoryId": "factory-1",
                "projectId": "project-1",
                "specId": "spec-1",
                "status": "paused_for_approval",
                "currentStage": "approval",
                "approved": false,
                "updatedAt": "2026-12-20T00:00:00Z",
                "wait": {
                    "approvalId": "approval-1",
                    "reason": "yellow_gate_approval",
                    "since": "2026-12-20T00:00:00Z",
                    "gaps": []
                },
                "actions": {
                    "kind": "approval",
                    "nextAction": "Approve or reject",
                    "receiptDigest": digest
                }
            },
            "state": {"approvalProvenance": "audit"},
            "events": [{"seq": 4}]
        });
        let (base_url, server) = spawn_http_responses(vec![
            ("200 OK", detail.to_string()),
            ("200 OK", detail.to_string()),
            (
                "202 Accepted",
                json!({"sessionId": "sess-1", "factoryId": "factory-1", "status": "running"})
                    .to_string(),
            ),
        ]);
        std::fs::write(
            &host.sf_descriptor_path,
            serde_json::to_vec(&json!({
                "url": base_url,
                "token": "synthetic-daemon-token",
                "homeDir": "C:\\Users\\user\\.software-factory"
            }))
            .expect("descriptor json"),
        )
        .expect("write daemon.json");

        let app = mock_ipc_app(host);
        let main = mock_window(&app, "main");
        let preflight = invoke_ipc(
            &main,
            "sf_write_preflight",
            json!({
                "sessionId": "sess-1",
                "action": "approve",
                "factoryId": "factory-1",
                "projectId": "project-1"
            }),
        )
        .expect("preflight");
        assert_eq!(preflight["blocked"], json!(false));
        assert_eq!(preflight["snapshot"]["approvalId"], json!("approval-1"));
        assert_eq!(preflight["snapshot"]["receiptDigest"], json!(digest));
        assert_eq!(
            preflight["snapshot"]["nextAction"],
            json!("Approve or reject")
        );
        assert_eq!(preflight["snapshot"]["lastSeq"], Value::Null);
        assert_eq!(preflight["expectedRevision"], json!(4));
        let confirm_digest = preflight["confirmDigest"]
            .as_str()
            .expect("confirm digest")
            .to_string();
        let expected_revision = preflight["expectedRevision"].as_u64().expect("revision");

        let receipt = invoke_ipc(
            &main,
            "sf_write_confirm",
            json!({
                "sessionId": "sess-1",
                "action": "approve",
                "factoryId": "factory-1",
                "projectId": "project-1",
                "confirmDigest": confirm_digest,
                "expectedRevision": expected_revision,
                "basis": "synthetic approval basis",
                "grantRef": null,
                "expectedSnapshot": null
            }),
        )
        .expect("confirm");
        assert_eq!(receipt["outcome"], json!("approved"));
        assert_eq!(receipt["applied"], json!(true));
        assert_eq!(receipt["status"], json!("running"));
        server.join().expect("server thread");
    }

    #[cfg(windows)]
    mod pa_ipc {
        use super::*;
        use serde_json::json;

        /// Fake Node: `--version` prints `version.txt`, every other call records
        /// stdin to `stdin.txt` and echoes `stdout.txt`.
        const FAKE_NODE_SCRIPT: &str = "@echo off\r\n\
setlocal enabledelayedexpansion\r\n\
if \"%~1\"==\"--version\" (\r\n\
  type \"%~dp0version.txt\"\r\n\
  exit /b 0\r\n\
)\r\n\
more > \"%~dp0stdin.txt\"\r\n\
if exist \"%~dp0exitcode.txt\" set /p PHQ_EXIT_CODE=<\"%~dp0exitcode.txt\"\r\n\
if not defined PHQ_EXIT_CODE set PHQ_EXIT_CODE=0\r\n\
if exist \"%~dp0history.txt\" (\r\n\
  findstr /c:\"history\" \"%~dp0stdin.txt\" >nul\r\n\
  if not errorlevel 1 (\r\n\
    type \"%~dp0history.txt\"\r\n\
    exit /b !PHQ_EXIT_CODE!\r\n\
  )\r\n\
)\r\n\
if exist \"%~dp0stdout.txt\" type \"%~dp0stdout.txt\"\r\n\
exit /b !PHQ_EXIT_CODE!\r\n";

        const BRIEF_DOC: &str = r#"{
          "sequence": 42,
          "goals": [{"id":"g1","title":"goal","acceptance":"acc","priority":2,"status":"open"}],
          "decisions": [{"id":"d1","goalId":"g1","sourceRef":"ref","summary":"sum"}],
          "tasks": [{
            "id":"t1","goalId":"g1","title":"task","owner":"hq","dependsOn":["t0"],
            "version":3,"status":"ready","evidence":[{"note":"kept","token":"synthetic-secret"}],
            "waitingFor":["t0"]
          }]
        }"#;

        const HISTORY_DOC: &str = r#"{
          "entries": [
            {"seq":1,"kind":"task","id":"t1","at":"2026-01-01T00:00:00Z","action":"created","data":{"id":"t1"}},
            {"seq":2,"kind":"task","id":"t1","at":"2026-01-02T00:00:00Z","action":"transfer",
             "data":{"id":"t1","lease":{"epoch":4,"holder":"hq","expiresAt":1767225600000}}}
          ]
        }"#;

        const PROJECTS_DOC: &str = r#"{"projects":[{"id":"p1","factoryId":"f1","riskLevel":"high","baseSha":"abc123","checks":["lint","test"]}]}"#;

        fn fixture() -> (tempfile::TempDir, HostPaths) {
            let directory = tempfile::tempdir().expect("tempdir");
            let root = directory.path();
            let host = host_paths_fixture(root);
            std::fs::write(&host.node_program, FAKE_NODE_SCRIPT).expect("write fake node");
            std::fs::write(&host.pa_cli_script, "// synthetic PA CLI").expect("write cli");
            (directory, host)
        }

        #[test]
        fn pa_ipc_commands_round_trip_only_brief_history_and_projects() {
            let (directory, host) = fixture();
            let root = directory.path();
            let app = mock_ipc_app(host);
            let window = mock_window(&app, "main");
            std::fs::write(root.join("version.txt"), "v24.12.0\r\n").expect("version");

            std::fs::write(root.join("stdout.txt"), BRIEF_DOC).expect("brief stdout");
            let brief = invoke_ipc(&window, "pa_get_brief", json!({})).expect("brief");
            assert_eq!(brief["sequence"], 42);
            assert_eq!(brief["tasks"][0]["waitingFor"], json!(["t0"]));
            assert_eq!(brief["tasks"][0]["lease"]["state"], "unknown");
            assert_eq!(
                std::fs::read_to_string(root.join("stdin.txt"))
                    .expect("stdin")
                    .trim(),
                pa_client::PaReadOnlyOp::Brief.to_request_json()
            );
            assert!(!brief.to_string().contains("synthetic-secret"));

            std::fs::write(root.join("stdout.txt"), HISTORY_DOC).expect("history stdout");
            let history =
                invoke_ipc(&window, "pa_get_history", json!({"after": 0})).expect("history");
            assert_eq!(history["entries"].as_array().map(Vec::len), Some(2));
            assert_eq!(history["pageLimitReached"], false);
            assert_eq!(
                std::fs::read_to_string(root.join("stdin.txt"))
                    .expect("stdin")
                    .trim(),
                pa_client::PaReadOnlyOp::History { after: 0 }.to_request_json()
            );

            std::fs::write(root.join("stdout.txt"), PROJECTS_DOC).expect("projects stdout");
            let projects = invoke_ipc(&window, "pa_get_projects", json!({})).expect("projects");
            assert_eq!(projects["projects"][0]["factoryId"], "f1");
            assert_eq!(
                std::fs::read_to_string(root.join("stdin.txt"))
                    .expect("stdin")
                    .trim(),
                pa_client::PaReadOnlyOp::Projects.to_request_json()
            );

            std::fs::write(root.join("version.txt"), "v24.11.0\r\n").expect("old version");
            assert_eq!(
                invoke_ipc(&window, "pa_get_brief", json!({})),
                Err(json!({
                    "code": "PA_RUNTIME_INCOMPATIBLE",
                    "detectedNode": "v24.11.0"
                }))
            );
        }

        #[test]
        fn pa_goal_ipc_commands_round_trip_draft_preview_and_confirm() {
            let (directory, host) = fixture();
            let root = directory.path();
            let app = mock_ipc_app(host);
            let window = mock_window(&app, "main");
            std::fs::write(root.join("version.txt"), "v24.12.0\r\n").expect("version");

            let revision_doc = |revision: u64, previous: Option<u64>, title: &str, source: &str| {
                json!({
                    "id": "goal-1",
                    "revision": revision,
                    "previousRevision": previous,
                    "title": title,
                    "owner": "owner-a",
                    "acceptance": "Original acceptance",
                    "priority": 1,
                    "constraints": ["c1"],
                    "decider": "user-synthetic",
                    "source": source,
                    "recordedAt": "2026-01-01T00:00:00Z"
                })
            };
            let rev1 = revision_doc(1, None, "Synthetic goal", "goal_record");
            let rev2 = revision_doc(2, Some(1), "Synthetic goal", "natural_language_draft");
            let workspace = json!({
                "goals": [{
                    "id": "goal-1",
                    "revision": 1,
                    "previousRevision": null,
                    "title": "Synthetic goal",
                    "owner": "owner-a",
                    "acceptance": "Original acceptance",
                    "priority": 1,
                    "constraints": ["c1"],
                    "decider": "hq",
                    "source": "goal_record",
                    "recordedAt": "2026-01-01T00:00:00Z",
                    "revisions": [rev1],
                    "adjustments": []
                }]
            });
            std::fs::write(root.join("stdout.txt"), workspace.to_string()).expect("workspace");
            let workspace = invoke_ipc(&window, "pa_goal_workspace", json!({})).expect("workspace");
            assert_eq!(workspace["goals"][0]["revision"], 1);
            assert_eq!(
                workspace["goals"][0]["revisions"].as_array().map(Vec::len),
                Some(1)
            );
            assert_eq!(
                std::fs::read_to_string(root.join("stdin.txt"))
                    .expect("stdin")
                    .trim(),
                "{\"op\":\"goalWorkspace\"}"
            );

            let answer = |extra: Value| {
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
            let operating = json!({
                "schema": "pa-operating-view/v1",
                "origin": "unknown",
                "home": {
                    "origin": "unknown",
                    "currentGoal": answer(json!({
                        "goalId": null,
                        "title": "Bearer synthetic-operating-secret",
                        "owner": null
                    })),
                    "focusDelivery": answer(json!({
                        "focusId": null, "taskId": null, "title": null, "owner": null
                    })),
                    "progressEvidence": answer(json!({ "items": [] })),
                    "blocker": answer(json!({
                        "blockerId": null, "title": null, "blocks": null, "owner": null
                    })),
                    "nextStep": answer(json!({ "text": null })),
                    "owner": answer(json!({ "owners": [] })),
                    "pendingDecision": answer(json!({
                        "decisionId": null, "title": null, "sourceRef": null
                    })),
                    "staleSources": []
                },
                "tree": {
                    "origin": "unknown",
                    "goals": [],
                    "unassignedTasks": [],
                    "associations": {
                        "strategy": "project_scoped_stable_id",
                        "unique": [],
                        "duplicateReferences": 0
                    },
                    "exceptions": [],
                    "counts": {
                        "goals": 0, "projects": 0, "keyResults": 0, "acceptanceItems": 0,
                        "tasks": 0, "artifacts": 0, "unassigned": 0,
                        "uniqueAssociations": 0, "duplicateReferences": 0
                    }
                }
            });
            std::fs::write(root.join("stdout.txt"), operating.to_string()).expect("operating view");
            let operating_view =
                invoke_ipc(&window, "pa_get_operating_view", json!({})).expect("operating view");
            assert_eq!(operating_view["schema"], "pa-operating-view/v1");
            assert!(
                !operating_view
                    .to_string()
                    .contains("synthetic-operating-secret"),
                "operating view secrets must be redacted at the IPC boundary"
            );
            assert_eq!(
                std::fs::read_to_string(root.join("stdin.txt"))
                    .expect("stdin")
                    .trim(),
                "{\"op\":\"operatingView\"}"
            );

            let execution = json!({
                "schema": "pa-adjustment-execution/v1",
                "origin": "synthetic",
                "writeInterface": [{
                    "channel": "delivery", "state": "available", "available": true,
                    "reason": null, "checkedAt": "2026-12-21T00:00:00Z",
                    "sourceRef": "source-interface-synthetic", "origin": "synthetic"
                }, {
                    "channel": "order_update", "state": "available", "available": true,
                    "reason": null, "checkedAt": "2026-12-21T00:00:00Z",
                    "sourceRef": "source-interface-synthetic", "origin": "synthetic"
                }, {
                    "channel": "execution", "state": "available", "available": true,
                    "reason": null, "checkedAt": "2026-12-21T00:00:00Z",
                    "sourceRef": "source-interface-synthetic", "origin": "synthetic"
                }],
                "items": [{
                    "adjustmentId": "adj-synthetic", "goalId": "goal-1",
                    "goalTitle": "Bearer synthetic-adjustment-secret",
                    "decider": "user-synthetic", "decidedAt": "2026-12-21T00:00:00Z",
                    "confirmationKind": "recorded", "baseRevision": 1, "resultRevision": 2,
                    "origin": "synthetic",
                    "delivered": {
                        "state": "verified", "verified": true,
                        "receipt": {
                            "id": "delivery-receipt", "recipient": "owner-synthetic",
                            "deliveredAt": "2026-12-21T00:01:00Z",
                            "sourceRef": "source-delivery-synthetic", "origin": "synthetic"
                        },
                        "reason": null
                    },
                    "orderUpdated": {
                        "state": "verified", "verified": true,
                        "update": {
                            "id": "update-receipt",
                            "before": {
                                "title": "目标", "owner": "owner-synthetic", "acceptance": "验收",
                                "priority": 10, "constraints": ["c1"]
                            },
                            "after": {
                                "title": "目标", "owner": "owner-synthetic", "acceptance": "验收",
                                "priority": 10, "constraints": ["c1", "c2"], "priorityNote": "优先"
                            },
                            "changedFields": ["constraints", "priorityNote"],
                            "updatedAt": "2026-12-21T00:02:00Z", "decider": "user-synthetic",
                            "sourceRef": "source-update-synthetic",
                            "beforeRevision": 1, "afterRevision": 2, "origin": "synthetic"
                        },
                        "reason": null
                    },
                    "execution": {
                        "state": "verified", "verified": true,
                        "receipt": {
                            "id": "exec-receipt", "taskId": "task-synthetic", "taskTitle": "任务",
                            "owner": "worker-synthetic", "plan": "计划", "status": "accepted",
                            "acceptedAt": "2026-12-21T00:03:00Z",
                            "sourceRef": "source-exec-synthetic", "origin": "synthetic"
                        },
                        "reason": null
                    },
                    "pendingSync": { "pending": false, "reasons": [] }
                }],
                "counts": {
                    "adjustments": 1, "delivered": 1, "orderUpdated": 1,
                    "executionVerified": 1, "pendingSync": 0
                },
                "exceptions": []
            });
            std::fs::write(root.join("stdout.txt"), execution.to_string()).expect("execution");
            let execution =
                invoke_ipc(&window, "pa_adjustment_execution", json!({})).expect("execution view");
            assert_eq!(execution["schema"], "pa-adjustment-execution/v1");
            assert_eq!(execution["counts"]["executionVerified"], 1);
            assert_eq!(execution["items"][0]["delivered"]["verified"], json!(true));
            assert!(
                !execution
                    .to_string()
                    .contains("synthetic-adjustment-secret"),
                "adjustment execution secrets must be redacted at the IPC boundary"
            );
            assert_eq!(
                std::fs::read_to_string(root.join("stdin.txt"))
                    .expect("stdin")
                    .trim(),
                "{\"op\":\"adjustmentExecution\"}"
            );

            let acceptance_item = |id: &str, title: &str, result: &str, label: &str, kind: &str| {
                json!({
                    "id": id, "title": title, "result": result, "label": label,
                    "evidenceKind": kind, "evidenceOrigin": "synthetic",
                    "detail": null, "reason": null, "source": "evidence"
                })
            };
            let delivery = json!({
                "schema": "pa-delivery-acceptance/v1",
                "origin": "synthetic",
                "deliverables": [{
                    "id": "qualified-delivery",
                    "title": "交付物 Bearer synthetic-delivery-secret",
                    "owner": "worker-synthetic",
                    "goalId": null,
                    "origin": "synthetic",
                    "artifact": {
                        "ref": "pico-local-av-v1/manifest.json",
                        "kind": "app_build",
                        "summary": "合成交付物",
                        "openable": true,
                        "openMode": "read_only_locator",
                        "reason": null,
                        "readOnly": true
                    },
                    "verdict": "passed",
                    "verdictLabel": "通过",
                    "missingItems": [],
                    "items": [
                        acceptance_item("dev_complete", "开发完成", "passed", "通过", "dev_complete"),
                        acceptance_item("offline_test", "离线测试", "passed", "通过", "offline_test"),
                        acceptance_item("real_device", "真实设备验证", "passed", "通过", "real_device")
                    ],
                    "technical": {
                        "verdict": "passed", "verdictLabel": "通过",
                        "note": "技术结论由交付证据与逐条判定派生，不包含本人审美判断。"
                    },
                    "aesthetic": {
                        "state": "pending_user", "label": "待用户判断", "decidedBy": null,
                        "note": "审美判断由本人给出；技术结论不替代本人审美判断。"
                    },
                    "evidence": {
                        "devComplete": "passed", "offlineTests": "passed",
                        "realDeviceVerification": "passed", "onlyScreenshot": false
                    },
                    "recordedAt": "2026-12-21T00:00:00Z"
                }],
                "counts": {
                    "deliverables": 1, "passed": 1, "rejected": 0, "pendingVerification": 0,
                    "items": 3, "itemsPassed": 3, "itemsFailed": 0,
                    "itemsPendingVerification": 0, "itemsPendingUser": 0,
                    "itemsPlatformLimited": 0, "toolReceipts": 0,
                    "toolReceiptsValid": 0, "toolReceiptsInvalid": 0
                },
                "toolEvidence": {
                    "role": "tool_evidence",
                    "countedAsProductAcceptance": false,
                    "note": "工具证据不计入产品验收页。",
                    "receipts": []
                },
                "exceptions": []
            });
            std::fs::write(root.join("stdout.txt"), delivery.to_string()).expect("delivery");
            let delivery =
                invoke_ipc(&window, "pa_delivery_acceptance", json!({})).expect("delivery view");
            assert_eq!(delivery["schema"], "pa-delivery-acceptance/v1");
            assert_eq!(delivery["counts"]["passed"], 1);
            assert_eq!(delivery["deliverables"][0]["items"][0]["label"], "通过");
            assert_eq!(
                delivery["deliverables"][0]["aesthetic"]["state"],
                "pending_user"
            );
            assert!(
                !delivery.to_string().contains("synthetic-delivery-secret"),
                "delivery acceptance secrets must be redacted at the IPC boundary"
            );
            assert_eq!(
                std::fs::read_to_string(root.join("stdin.txt"))
                    .expect("stdin")
                    .trim(),
                "{\"op\":\"deliveryAcceptance\"}"
            );

            let valid_counts = |valid: u64| {
                json!({
                    "valid": valid, "missing": 0, "expired": 0, "untested": 0,
                    "failed": 0, "unreachable": 0, "unknown": 0
                })
            };
            let stage = |id: &str, label: &str, counts: &Value, changed_at: &str| {
                json!({
                    "id": id, "label": label, "numerator": 1, "denominator": 1,
                    "evidenceStatus": "valid", "evidenceLabel": "有效",
                    "evidenceCounts": counts, "changedAt": changed_at,
                    "verdict": null, "verdictLabel": null
                })
            };
            let final_stage = json!({
                "id": "final", "label": "最终结果", "numerator": 1, "denominator": 1,
                "evidenceStatus": "valid", "evidenceLabel": "有效",
                "evidenceCounts": valid_counts(1), "changedAt": "2026-12-21T04:00:00Z",
                "verdict": "passed", "verdictLabel": "通过"
            });
            let outcome = json!({
                "schema": "pa-outcome-progress/v1",
                "origin": "synthetic",
                "scopeProjectId": null,
                "stages": [
                    stage("accepted", "已接手", &valid_counts(1), "2026-12-21T02:00:00Z"),
                    stage("development", "开发进度", &valid_counts(1), "2026-12-21T02:00:00Z"),
                    stage("acceptance", "验收进度", &valid_counts(1), "2026-12-21T04:00:00Z"),
                    final_stage
                ],
                "finalResult": {
                    "verdict": "passed", "verdictLabel": "通过", "numerator": 1,
                    "denominator": 1, "blocked": false, "reopenedCount": 0,
                    "changedAt": "2026-12-21T04:00:00Z"
                },
                "items": [{
                    "id": "item-a", "workOrderId": "wo-a", "projectId": "project-hq",
                    "title": "验收项 Bearer synthetic-outcome-secret",
                    "owner": "owner-synthetic", "origin": "synthetic",
                    "accepted": true, "acceptedAt": "2026-12-21T01:00:00Z",
                    "developmentStatus": "closed", "developmentCounted": true,
                    "acceptanceState": "passed", "acceptanceLabel": "通过",
                    "evidenceStatus": "valid", "evidenceLabel": "有效", "blocked": false,
                    "evidenceChangedAt": "2026-12-21T03:00:00Z",
                    "changedAt": "2026-12-21T04:00:00Z",
                    "latestAttempt": 1, "reopenCount": 0, "lastReopenedAt": null, "reopens": []
                }],
                "reopenHistory": [],
                "counts": {
                    "items": 1, "accepted": 1, "developmentDone": 1,
                    "acceptancePassed": 1, "reopened": 0
                },
                "exceptions": []
            });
            std::fs::write(root.join("stdout.txt"), outcome.to_string()).expect("outcome");
            let outcome =
                invoke_ipc(&window, "pa_outcome_progress", json!({})).expect("outcome progress");
            assert_eq!(outcome["schema"], "pa-outcome-progress/v1");
            assert_eq!(outcome["stages"][3]["label"], "最终结果");
            assert_eq!(outcome["finalResult"]["verdict"], "passed");
            assert!(
                !outcome.to_string().contains("synthetic-outcome-secret"),
                "outcome progress secrets must be redacted at the IPC boundary"
            );
            assert_eq!(
                std::fs::read_to_string(root.join("stdin.txt"))
                    .expect("stdin")
                    .trim(),
                "{\"op\":\"outcomeProgress\"}"
            );

            let rework = crate::acceptance_rework::test_fixture::valid_view(
                "返工项 Bearer synthetic-rework-secret",
            );
            std::fs::write(root.join("stdout.txt"), rework.to_string()).expect("rework");
            let rework =
                invoke_ipc(&window, "pa_acceptance_rework", json!({})).expect("acceptance rework");
            assert_eq!(rework["schema"], "pa-rework-tracking/v1");
            assert_eq!(rework["items"][0]["status"], "passed");
            assert_eq!(rework["finalResult"]["verdict"], "passed");
            assert!(
                !rework.to_string().contains("synthetic-rework-secret"),
                "rework secrets must be redacted at the IPC boundary"
            );
            assert_eq!(
                std::fs::read_to_string(root.join("stdin.txt"))
                    .expect("stdin")
                    .trim(),
                "{\"op\":\"acceptanceRework\"}"
            );

            let decision_inbox = json!({
                "schema": "pa-decision-inbox/v1",
                "origin": "synthetic",
                "scopeProjectId": "project-hq",
                "items": [{
                    "id": "item-approval", "projectId": "project-hq",
                    "source": "orca", "kind": "approval_request",
                    "bucket": "must_user_decide",
                    "title": "待本人决定 Bearer synthetic-decision-secret",
                    "owner": "owner-synthetic", "object": "release.publish",
                    "purpose": "release", "scope": ["project-hq"],
                    "expiresAt": "2026-12-22T00:00:00Z",
                    "conditions": ["manual-confirm"], "blocking": true,
                    "blocked": true, "priority": "high",
                    "locator": "synthetic://inbox/item-approval",
                    "basis": "合成依据", "decisionId": "dec-active",
                    "decisionStatus": "active", "reachability": "reachable",
                    "state": "pending", "recordedAt": "2026-12-21T01:00:00Z",
                    "changedAt": "2026-12-21T01:30:00Z", "synthetic": true
                }],
                "decisions": [{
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
                }],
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
                    "items": 1, "mustUserDecide": 1,
                    "awaitUserConfirmation": 0, "autonomous": 0,
                    "blocking": 1, "blocked": 1, "pending": 1, "unknown": 0,
                    "missing": 0, "unreachable": 0, "high": 1, "medium": 0,
                    "low": 0, "decisions": 1, "activeDecisions": 1,
                    "revokedDecisions": 0, "expiredDecisions": 0,
                    "rejectedDecisions": 0, "consumedDecisions": 0,
                    "matches": 1, "reusableMatches": 1,
                    "askUserMatches": 0, "blockedMatches": 0
                },
                "exceptions": []
            });
            std::fs::write(root.join("stdout.txt"), decision_inbox.to_string())
                .expect("decision inbox");
            let decided =
                invoke_ipc(&window, "pa_decision_inbox", json!({})).expect("decision inbox");
            assert_eq!(decided["schema"], "pa-decision-inbox/v1");
            assert_eq!(decided["items"][0]["bucket"], "must_user_decide");
            assert_eq!(decided["decisions"][0]["status"], "active");
            assert_eq!(decided["matches"][0]["outcome"], "reuse");
            assert!(
                !decided.to_string().contains("synthetic-decision-secret"),
                "decision inbox secrets must be redacted at the IPC boundary"
            );
            assert_eq!(
                std::fs::read_to_string(root.join("stdin.txt"))
                    .expect("stdin")
                    .trim(),
                "{\"op\":\"decisionInbox\"}"
            );

            let change_briefing = crate::change_briefing::test_fixture::valid_view();
            std::fs::write(root.join("stdout.txt"), change_briefing.to_string())
                .expect("change briefing");
            let briefing =
                invoke_ipc(&window, "pa_change_briefing", json!({})).expect("change briefing");
            assert_eq!(briefing["schema"], "pa-change-briefing/v1");
            assert_eq!(briefing["blocked"], false);
            assert_eq!(briefing["briefings"][1]["summary"]["newCount"], 2);
            assert_eq!(
                briefing["briefings"][1]["entries"][2]["entryType"],
                "persistent_blocker"
            );
            assert_eq!(briefing["externalSend"]["sent"], false);
            assert_eq!(briefing["externalSend"]["status"], "not_requested");
            assert_eq!(
                std::fs::read_to_string(root.join("stdin.txt"))
                    .expect("stdin")
                    .trim(),
                "{\"op\":\"changeBriefing\"}"
            );

            let blocked = crate::change_briefing::test_fixture::blocked_view(
                "Bearer synthetic-briefing-secret 合成阻断",
            );
            std::fs::write(root.join("stdout.txt"), blocked.to_string()).expect("blocked");
            let blocked_view = invoke_ipc(&window, "pa_change_briefing", json!({}))
                .expect("blocked change briefing");
            assert_eq!(blocked_view["blocked"], true);
            assert!(
                !blocked_view
                    .to_string()
                    .contains("synthetic-briefing-secret"),
                "change briefing secrets must be redacted at the IPC boundary"
            );
            assert_eq!(
                std::fs::read_to_string(root.join("stdin.txt"))
                    .expect("stdin")
                    .trim(),
                "{\"op\":\"changeBriefing\"}"
            );

            let digest = "a".repeat(64);
            let diff = json!({
                "changedFields": ["constraints"],
                "unchangedFields": ["priorityNote", "title", "owner", "acceptance", "priority"],
                "diffLines": ["constraints +1"],
                "title": { "before": "Goal One", "after": "Goal One", "changed": false },
                "owner": { "before": "owner-a", "after": "owner-a", "changed": false },
                "acceptance": { "before": "Acceptance", "after": "Acceptance", "changed": false },
                "priority": { "before": 1, "after": 1, "changed": false },
                "priorityNote": { "before": null, "after": null, "changed": false },
                "constraints": {
                    "before": ["c1"],
                    "after": ["c1", "c2"],
                    "added": ["c2"],
                    "removed": [],
                    "changed": true
                }
            });
            let draft_doc = json!({
                "kind": "draft",
                "goalId": "goal-1",
                "baseRevision": 1,
                "proposedRevision": 2,
                "noChange": false,
                "draft": {
                    "id": "goal-1",
                    "title": "Bearer synthetic-draft-secret",
                    "owner": "owner-a",
                    "acceptance": "Original acceptance",
                    "priority": 1,
                    "constraints": ["c1", "c2"],
                    "decider": "user-synthetic",
                    "source": "natural_language_draft"
                },
                "diff": diff,
                "diffLines": ["constraints +1"],
                "confirmDigest": digest
            });
            std::fs::write(root.join("stdout.txt"), draft_doc.to_string()).expect("draft");
            let draft = invoke_ipc(
                &window,
                "pa_goal_draft",
                json!({
                    "text": "Add constraint: do not interrupt in-flight tasks",
                    "decider": "user-synthetic",
                    "goalId": "goal-1"
                }),
            )
            .expect("draft");
            assert_eq!(draft["kind"], "draft");
            assert_eq!(draft["confirmDigest"], digest);
            assert!(!draft.to_string().contains("synthetic-draft-secret"));
            let draft_stdin: Value = serde_json::from_str(
                &std::fs::read_to_string(root.join("stdin.txt")).expect("stdin"),
            )
            .expect("stdin json");
            assert_eq!(draft_stdin["op"], "goalDraft");
            assert_eq!(draft_stdin["goalId"], "goal-1");
            assert!(draft_stdin.get("confirmDigest").is_none());

            let revised_doc = json!({
                "kind": "revised",
                "goalId": "goal-1",
                "revision": 2,
                "previousRevision": 1,
                "adjustmentId": "adj-1",
                "decider": "user-synthetic",
                "source": "natural_language_draft",
                "recordedAt": "2026-01-01T00:00:01Z",
                "replayed": false,
                "revisionData": rev2,
                "draft": draft_doc["draft"],
                "diff": diff,
                "diffLines": ["constraints +1"]
            });
            std::fs::write(root.join("stdout.txt"), revised_doc.to_string()).expect("revised");
            let revised = invoke_ipc(
                &window,
                "pa_goal_revise_confirm",
                json!({
                    "goalId": "goal-1",
                    "text": "Add constraint: do not interrupt in-flight tasks",
                    "decider": "user-synthetic",
                    "idempotencyKey": "rev-1",
                    "confirmDigest": digest
                }),
            )
            .expect("revise confirm");
            assert_eq!(revised["kind"], "revised");
            assert_eq!(revised["revision"], 2);
            let revised_stdin: Value = serde_json::from_str(
                &std::fs::read_to_string(root.join("stdin.txt")).expect("stdin"),
            )
            .expect("stdin json");
            assert_eq!(revised_stdin["op"], "goalReviseConfirm");
            assert_eq!(revised_stdin["confirmDigest"], digest);
            assert_eq!(revised_stdin["idempotencyKey"], "rev-1");

            let preserved = json!({
                "core": "core: local AV + later AD stream",
                "items": ["core: local AV + later AD stream", "original acceptance kept"],
                "originalAcceptance": "Original acceptance",
                "originalAcceptanceRef": "goal-1@1",
                "acceptance": {
                    "original": "Original acceptance",
                    "proposed": "Original acceptance",
                    "originalRef": "goal-1@1",
                    "changed": false
                }
            });
            let affected = json!([{
                "objectId": "goal-1",
                "objectType": "goal",
                "effect": "adjust",
                "impact": "continue local AV first"
            }]);
            let preview_digest = "b".repeat(64);
            let preview_doc = json!({
                "kind": "preview",
                "proposalId": "prop-1",
                "goalId": "goal-1",
                "baseRevision": 1,
                "decider": "user-synthetic",
                "text": "Local AV first, defer AD stream",
                "continue": ["pico-local-av"],
                "pause": ["ad-stream-wait-new-sdk"],
                "keepOriginalOrder": ["pico-local-av keep order"],
                "resumeCondition": ["new AD SDK ready"],
                "preserved": preserved,
                "affected": affected,
                "unaffected": ["pico-local-av completed", "original acceptance"],
                "onBack": "plan unchanged",
                "acceptanceChange": null,
                "proposed": {
                    "title": "Synthetic goal",
                    "owner": "owner-a",
                    "acceptance": "Original acceptance",
                    "priority": 1,
                    "constraints": ["c1", "c2"]
                },
                "noChange": false,
                "confirmDigest": preview_digest
            });
            std::fs::write(root.join("stdout.txt"), preview_doc.to_string()).expect("preview");
            let preview = invoke_ipc(
                &window,
                "pa_goal_proposal_preview",
                json!({
                    "goalId": "goal-1",
                    "text": "Local AV first, defer AD stream",
                    "decider": "user-synthetic",
                    "proposalId": null,
                    "acceptanceChange": null
                }),
            )
            .expect("preview");
            assert_eq!(preview["kind"], "preview");
            assert_eq!(preview["continue"], json!(["pico-local-av"]));
            assert_eq!(preview["confirmDigest"], preview_digest);
            let preview_stdin: Value = serde_json::from_str(
                &std::fs::read_to_string(root.join("stdin.txt")).expect("stdin"),
            )
            .expect("stdin json");
            assert_eq!(preview_stdin["op"], "goalProposalPreview");
            assert!(preview_stdin.get("confirmDigest").is_none());

            let revision = revision_doc(2, Some(1), "Synthetic goal", "direction_adjustment");
            let recorded_doc = json!({
                "kind": "recorded",
                "adjustmentId": "adj-2",
                "proposalId": "prop-1",
                "goalId": "goal-1",
                "baseRevision": 1,
                "resultRevision": 2,
                "previousRevision": 1,
                "decider": "user-synthetic",
                "decidedAt": "2026-01-01T00:00:02Z",
                "recorded": ["impact", "decider user-synthetic", "decided at"],
                "affected": affected,
                "unaffected": ["pico-local-av completed", "original acceptance"],
                "continue": ["pico-local-av"],
                "pause": ["ad-stream-wait-new-sdk"],
                "keepOriginalOrder": ["pico-local-av keep order"],
                "resumeCondition": ["new AD SDK ready"],
                "preserved": preserved,
                "acceptanceChange": null,
                "originalAcceptanceRef": "goal-1@1",
                "onBack": "plan unchanged",
                "replayed": false,
                "revision": revision
            });
            std::fs::write(root.join("stdout.txt"), recorded_doc.to_string()).expect("recorded");
            let recorded = invoke_ipc(
                &window,
                "pa_goal_proposal_confirm",
                json!({
                    "goalId": "goal-1",
                    "text": "Local AV first, defer AD stream",
                    "decider": "user-synthetic",
                    "idempotencyKey": "dir-1",
                    "confirmDigest": preview_digest,
                    "proposalId": "prop-1",
                    "acceptanceChange": null
                }),
            )
            .expect("proposal confirm");
            assert_eq!(recorded["kind"], "recorded");
            assert_eq!(recorded["resultRevision"], 2);
            let recorded_stdin: Value = serde_json::from_str(
                &std::fs::read_to_string(root.join("stdin.txt")).expect("stdin"),
            )
            .expect("stdin json");
            assert_eq!(recorded_stdin["op"], "goalProposalConfirm");
            assert_eq!(recorded_stdin["confirmDigest"], preview_digest);
            assert_eq!(recorded_stdin["proposalId"], "prop-1");

            let error = invoke_ipc(
                &window,
                "pa_goal_draft",
                json!({
                    "text": "x",
                    "decider": "bad decider",
                    "goalId": null
                }),
            )
            .expect_err("invalid request must fail before spawn");
            assert_eq!(error, json!({"code": "PA_REQUEST_INVALID"}));
        }

        /// End-to-end IPC boundary proof: the mock Tauri runtime, the fake Node
        /// PA CLI, and the real registered handlers must never return an
        /// unsanitized string to the renderer.
        #[test]
        fn pa_ipc_boundary_redacts_every_field_and_rejects_malformed_keys() {
            let (directory, host) = fixture();
            let root = directory.path();
            let app = mock_ipc_app(host);
            let window = mock_window(&app, "main");
            std::fs::write(root.join("version.txt"), "v24.12.0\r\n").expect("version");

            let hex_token = "0123456789abcdef0123456789abcdef0123456789abcdef";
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
            let email = "alice@example.org";

            let brief_document = json!({
                "sequence": 1,
                "goals": [{
                    "id": hex_token,
                    "title": format!("goal token=synthetic-goal-token {windows_path}"),
                    "acceptance": format!("accept {email} Bearer synthetic-bearer-secret"),
                    "priority": 1,
                    "status": "open token=synthetic-goal-status"
                }],
                "decisions": [{
                    "id": hex_token,
                    "goalId": hex_token,
                    "sourceRef": hex_token,
                    "summary": format!("summary {pem}")
                }],
                "tasks": [{
                    "id": hex_token,
                    "goalId": hex_token,
                    "title": format!("task {macos_path}"),
                    "owner": hex_token,
                    "dependsOn": [hex_token],
                    "version": 2,
                    "status": "ready",
                    "delegation": {"token": "synthetic-delegation-token"},
                    "evidence": [{"note": format!("evidence token=synthetic-evidence-token {email}")}],
                    "exception": "Bearer synthetic-exception-secret",
                    "observedAt": email,
                    "waitingFor": [hex_token]
                }]
            });
            std::fs::write(root.join("stdout.txt"), brief_document.to_string())
                .expect("brief stdout");
            let brief = invoke_ipc(&window, "pa_get_brief", json!({})).expect("brief");
            for secret in [
                hex_token,
                "synthetic-goal-token",
                "synthetic-goal-status",
                "synthetic-bearer-secret",
                "synthetic-key-material",
                "synthetic-delegation-token",
                "synthetic-evidence-token",
                "synthetic-exception-secret",
                "alice",
                "bob",
                email,
            ] {
                assert!(
                    !brief.to_string().contains(secret),
                    "leaked {secret:?} in {brief}"
                );
            }
            assert_eq!(brief["goals"][0]["id"], "REDACTED");
            assert_eq!(
                brief["goals"][0]["status"],
                sanitize::sanitize_text("open token=synthetic-goal-status")
            );
            assert_eq!(brief["decisions"][0]["goalId"], "REDACTED");
            assert_eq!(brief["decisions"][0]["sourceRef"], "REDACTED");
            assert_eq!(brief["tasks"][0]["owner"], "REDACTED");
            assert_eq!(brief["tasks"][0]["dependsOn"], json!(["REDACTED"]));
            assert_eq!(brief["tasks"][0]["waitingFor"], json!(["REDACTED"]));
            assert_eq!(brief["tasks"][0]["observedAt"], "REDACTED");
            assert_eq!(brief["tasks"][0]["lease"]["state"], "unknown");

            let history_document = json!({
                "entries": [{
                    "seq": 1,
                    "kind": "task token=synthetic-history-kind",
                    "id": hex_token,
                    "at": email,
                    "action": "Bearer synthetic-history-action",
                    "data": {
                        "note": format!("note {windows_path}"),
                        "token": "synthetic-history-data-token"
                    }
                }]
            });
            std::fs::write(root.join("stdout.txt"), history_document.to_string())
                .expect("history stdout");
            let history =
                invoke_ipc(&window, "pa_get_history", json!({"after": 0})).expect("history");
            for secret in [
                hex_token,
                "synthetic-history-kind",
                "synthetic-history-action",
                "synthetic-history-data-token",
                "alice",
                email,
            ] {
                assert!(
                    !history.to_string().contains(secret),
                    "leaked {secret:?} in {history}"
                );
            }
            assert_eq!(history["entries"][0]["id"], "REDACTED");

            // M2-04: the reconciliation command reads only brief + history,
            // joins the latest window cursor, and sanitizes every field.
            let sync_brief = json!({
                "sequence": 5,
                "goals": [],
                "decisions": [],
                "tasks": [{
                    "id": "sync-task",
                    "goalId": "g1",
                    "title": format!("sync task {windows_path}"),
                    "owner": hex_token,
                    "dependsOn": [],
                    "version": 2,
                    "status": "completed",
                    "delegation": {
                        "system": "sf",
                        "scope": {"factoryId": "factory-a", "projectId": "proj-a"},
                        "token": "synthetic-sync-delegation-token"
                    },
                    "evidence": [{"note": "proof"}],
                    "observedAt": email,
                    "waitingFor": []
                }]
            });
            let sync_history = json!({
                "entries": [
                    {"seq": 4, "kind": "task", "id": "sync-task", "at": email, "action": "transfer",
                     "data": {"lease": {"epoch": 3, "holder": format!("holder {email}"), "expiresAt": 99}}},
                    {"seq": 5, "kind": "task", "id": "sync-task", "at": email, "action": "sync",
                     "data": {"token": "synthetic-sync-history-token"}}
                ]
            });
            std::fs::write(root.join("stdout.txt"), sync_brief.to_string())
                .expect("sync brief stdout");
            std::fs::write(root.join("history.txt"), sync_history.to_string())
                .expect("sync history stdout");
            let sync = invoke_ipc(&window, "pa_get_sync_status", json!({})).expect("sync status");
            for secret in [
                hex_token,
                "synthetic-sync-delegation-token",
                "synthetic-sync-history-token",
                "alice",
                email,
            ] {
                assert!(
                    !sync.to_string().contains(secret),
                    "leaked {secret:?} in {sync}"
                );
            }
            assert_eq!(sync["sequence"], 5);
            assert_eq!(sync["historyAfterSeq"], 0);
            assert_eq!(sync["historyWindowComplete"], true);
            assert_eq!(sync["counts"]["reconciled"], 1);
            assert_eq!(sync["tasks"][0]["leaseState"], "known");
            assert_eq!(sync["tasks"][0]["leaseEpoch"], 3);
            assert_eq!(sync["tasks"][0]["reconciliation"], "reconciled");
            assert_eq!(sync["tasks"][0]["delegationFactoryId"], "factory-a");
            assert_eq!(
                std::fs::read_to_string(root.join("stdin.txt"))
                    .expect("stdin")
                    .trim(),
                pa_client::PaReadOnlyOp::History { after: 0 }.to_request_json()
            );
            std::fs::remove_file(root.join("history.txt")).expect("remove history fixture");

            let projects_document = json!({
                "projects": [{
                    "id": hex_token,
                    "factoryId": hex_token,
                    "riskLevel": "high token=synthetic-risk-token",
                    "baseSha": hex_token,
                    "checks": [format!("check {macos_path}"), email]
                }]
            });
            std::fs::write(root.join("stdout.txt"), projects_document.to_string())
                .expect("projects stdout");
            let projects = invoke_ipc(&window, "pa_get_projects", json!({})).expect("projects");
            for secret in [hex_token, "synthetic-risk-token", "bob", email] {
                assert!(
                    !projects.to_string().contains(secret),
                    "leaked {secret:?} in {projects}"
                );
            }
            assert_eq!(projects["projects"][0]["id"], "REDACTED");
            assert_eq!(projects["projects"][0]["factoryId"], "REDACTED");
            assert_eq!(projects["projects"][0]["baseSha"], "REDACTED");
            assert_eq!(projects["projects"][0]["checks"][1], "REDACTED");

            // M2-04: the new command is read-only and rejects malformed PA
            // output with the existing PA error contract (no new error code).
            let malformed_brief = json!({
                "sequence": 1,
                "goals": [],
                "decisions": [],
                "tasks": [{
                    "id": "bad key with space",
                    "goalId": "g1",
                    "title": "t",
                    "owner": "hq",
                    "dependsOn": [],
                    "version": 1,
                    "status": "ready",
                    "evidence": [],
                    "waitingFor": []
                }]
            });
            std::fs::write(root.join("stdout.txt"), malformed_brief.to_string())
                .expect("malformed sync stdout");
            let sync_error = invoke_ipc(&window, "pa_get_sync_status", json!({}))
                .expect_err("malformed brief must fail closed");
            assert_eq!(sync_error, json!({"code": "PA_OUTPUT_MALFORMED"}));

            // Defense in depth: a key field outside the PA `key()` contract is
            // rejected before any DTO is built.
            let malformed = json!({
                "sequence": 1,
                "goals": [],
                "decisions": [{
                    "id": "d1",
                    "goalId": "g1",
                    "sourceRef": "token=synthetic-malformed-source",
                    "summary": "s"
                }],
                "tasks": []
            });
            std::fs::write(root.join("stdout.txt"), malformed.to_string())
                .expect("malformed stdout");
            let error = invoke_ipc(&window, "pa_get_brief", json!({}))
                .expect_err("malformed key fields must fail closed");
            assert_eq!(error, json!({"code": "PA_OUTPUT_MALFORMED"}));
            assert!(!error.to_string().contains("synthetic-malformed-source"));
        }
    }
}
