// Prevents spawning a console window on Windows in both debug and release GUI runs.
#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

fn main() {
    personal_hq_desktop_lib::run();
}
