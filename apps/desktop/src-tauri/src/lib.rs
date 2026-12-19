//! Personal HQ PC Desktop thin host library (Tauri v2).
//!
//! Shared entry file pre-locked by M1-01:
//! - M1-02 implements `logging`, `env`, and `proc` without modifying this file.
//! - M1-03 implements `sf_client`, `stream_buffer`, and `sanitize` without modifying this file.
//! - M1-04 implements `pa_client`, `ad_probe`, and `desktop_db` without modifying this file.
//! - M1-04b serially registers IPC commands from those modules and tightens capabilities.

use serde::Serialize;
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
pub mod ad_probe;
pub mod desktop_db;
pub mod pa_client;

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
fn desktop_get_status(app: AppHandle) -> DesktopSkeletonStatus {
    runtime_status_dto(&app)
}

#[tauri::command]
fn desktop_window_hide(app: AppHandle) -> Result<(), String> {
    dispatch_tray_action(&app, TrayAction::Hide)
}

#[tauri::command]
fn desktop_app_quit(app: AppHandle, lifecycle: State<'_, AppLifecycle>) {
    dispatch_tray_quit(&app, &lifecycle);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAction {
    Show,
    Hide,
    Quit,
}

fn show_main_window(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        window.show().map_err(|err| err.to_string())?;
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    Ok(())
}

fn hide_main_window(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        window.hide().map_err(|err| err.to_string())?;
    }
    Ok(())
}

fn dispatch_tray_quit(app: &AppHandle, lifecycle: &AppLifecycle) {
    lifecycle.mark_exit_allowed();
    app.exit(0);
}

/// Single shared action path for tray menu/click, renderer IPC, and runtime smoke checks.
pub fn dispatch_tray_action(app: &AppHandle, action: TrayAction) -> Result<(), String> {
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

fn build_app() -> tauri::Builder<tauri::Wry> {
    tauri::Builder::default()
        .manage(AppLifecycle::default())
        .setup(|app| {
            setup_tray(app.handle())?;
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
        .invoke_handler(tauri::generate_handler![
            desktop_get_status,
            desktop_window_hide,
            desktop_app_quit,
            // M1-04b registration slot:
            // - M1-02: logging / env / proc commands
            // - M1-03: sf_client / stream_buffer / sanitize commands
            // - M1-04: pa_client / ad_probe / desktop_db commands
        ])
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
        assert_eq!(value["bundle"]["active"].as_bool(), Some(false));
    }
}
