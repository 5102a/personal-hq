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
    pub tray_enabled: bool,
    pub csp_enforced: bool,
}

pub fn build_status_dto() -> DesktopSkeletonStatus {
    DesktopSkeletonStatus {
        app_name: "Personal HQ",
        version: env!("CARGO_PKG_VERSION"),
        stage: "m1-01-skeleton",
        transport_mode: "unknown",
        sf_status: "unavailable",
        pa_status: "unavailable",
        ad_hub_status: "unavailable",
        routing_observer_status: "unavailable",
        tray_enabled: true,
        csp_enforced: true,
    }
}

#[tauri::command]
fn desktop_get_status() -> DesktopSkeletonStatus {
    build_status_dto()
}

#[tauri::command]
fn desktop_window_hide(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        window.hide().map_err(|err| err.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn desktop_app_quit(app: AppHandle, lifecycle: State<'_, AppLifecycle>) {
    lifecycle.mark_exit_allowed();
    app.exit(0);
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn hide_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.hide();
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
            MENU_SHOW_ID => show_main_window(app),
            MENU_HIDE_ID => hide_main_window(app),
            MENU_QUIT_ID => {
                app.state::<AppLifecycle>().mark_exit_allowed();
                app.exit(0);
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
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    let _tray = builder.build(app)?;
    Ok(())
}

pub fn run() {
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
        .run(tauri::generate_context!())
        .expect("error while running Personal HQ desktop host");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_dto_is_honest_and_secret_free() {
        let dto = build_status_dto();
        let json = serde_json::to_string(&dto).expect("serialize status dto");
        let lower = json.to_ascii_lowercase();

        assert_eq!(dto.sf_status, "unavailable");
        assert_eq!(dto.pa_status, "unavailable");
        assert_eq!(dto.ad_hub_status, "unavailable");
        assert_eq!(dto.routing_observer_status, "unavailable");
        assert_eq!(dto.transport_mode, "unknown");
        assert!(dto.tray_enabled);
        assert!(dto.csp_enforced);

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
