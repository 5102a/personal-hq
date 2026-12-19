//! Windows/cross-platform environment normalization (`PATHEXT`, `ComSpec`, `System32`)
//! and runtime executable discovery (Node / Pythonw).
//!
//! Normalization is deliberately deterministic and non-destructive:
//! - existing non-empty user values are preserved verbatim;
//! - Windows variable names are matched case-insensitively;
//! - only missing required entries are appended.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// Windows default `PATHEXT` value used when the variable is absent or blank.
pub const WINDOWS_DEFAULT_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";

/// Shell/executable extensions that must remain discoverable even when a user
/// supplied a partial `PATHEXT`.
pub const WINDOWS_REQUIRED_PATHEXT: [&str; 4] = [".COM", ".EXE", ".BAT", ".CMD"];

const DEFAULT_WINDOWS_ROOT: &str = "C:\\Windows";

fn is_blank(value: &str) -> bool {
    value.trim().is_empty()
}

fn keys_equal(left: &str, right: &str, windows: bool) -> bool {
    if windows {
        left.eq_ignore_ascii_case(right)
    } else {
        left == right
    }
}

fn find_value<'a>(vars: &'a [(String, String)], key: &str, windows: bool) -> Option<&'a str> {
    vars.iter()
        .rev()
        .find(|(candidate, value)| keys_equal(candidate, key, windows) && !is_blank(value))
        .map(|(_, value)| value.as_str())
}

fn set_or_insert(vars: &mut Vec<(String, String)>, key: &str, value: String, windows: bool) {
    if let Some((_, existing)) = vars
        .iter_mut()
        .find(|(candidate, _)| keys_equal(candidate, key, windows))
    {
        *existing = value;
    } else {
        vars.push((key.to_string(), value));
    }
}

fn trim_trailing_separators(value: &str) -> &str {
    value.trim_end_matches(['\\', '/'])
}

fn is_self_reference(value: &str, key: &str) -> bool {
    let trimmed = value.trim().trim_matches('"');
    let lower = trimmed.to_ascii_lowercase();
    let key = key.to_ascii_lowercase();
    lower.contains(&format!("%{key}%")) || lower.contains(&format!("${{{key}}}"))
}

fn resolve_system_root(vars: &[(String, String)], windows: bool) -> String {
    if let Some(root) = find_value(vars, "SystemRoot", windows) {
        let root = trim_trailing_separators(root);
        if !root.is_empty()
            && !is_self_reference(root, "SystemRoot")
            && !is_self_reference(root, "WINDIR")
            && !is_self_reference(root, "SystemDrive")
        {
            return root.to_string();
        }
    }
    if let Some(root) = find_value(vars, "WINDIR", windows) {
        let root = trim_trailing_separators(root);
        if !root.is_empty()
            && !is_self_reference(root, "WINDIR")
            && !is_self_reference(root, "SystemRoot")
            && !is_self_reference(root, "SystemDrive")
        {
            return root.to_string();
        }
    }
    if let Some(drive) = find_value(vars, "SystemDrive", windows) {
        let drive = drive.trim_matches('"').trim_end_matches(['\\', '/']);
        let looks_like_drive = drive.len() == 2
            && drive.as_bytes()[0].is_ascii_alphabetic()
            && drive.as_bytes()[1] == b':';
        if looks_like_drive
            && !is_self_reference(drive, "SystemDrive")
            && !is_self_reference(drive, "SystemRoot")
            && !is_self_reference(drive, "WINDIR")
        {
            return format!("{drive}\\Windows");
        }
    }
    DEFAULT_WINDOWS_ROOT.to_string()
}

fn system32_path(root: &str) -> String {
    format!("{}\\System32", trim_trailing_separators(root))
}

fn split_path_entries(value: &str, separator: char) -> impl Iterator<Item = &str> {
    value
        .split(separator)
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
}

fn normalize_path_entry_for_compare(entry: &str, root: &str, system_drive: Option<&str>) -> String {
    let mut normalized = entry.trim().trim_matches('"').replace('/', "\\");
    let replacements = [
        ("%SystemRoot%", root.to_string()),
        ("%WINDIR%", root.to_string()),
    ];
    // Bounded expansion: malformed/self-referential values stop after a few
    // passes instead of looping forever.
    const MAX_EXPANSION_PASSES: usize = 4;
    for _ in 0..MAX_EXPANSION_PASSES {
        let before = normalized.clone();
        for (needle, replacement) in &replacements {
            replace_ascii_case_insensitive(&mut normalized, needle, replacement);
        }
        if let Some(drive) = system_drive {
            replace_ascii_case_insensitive(&mut normalized, "%SystemDrive%", drive);
        }
        if normalized == before {
            break;
        }
    }
    while normalized.ends_with('\\') {
        normalized.pop();
    }
    normalized.to_ascii_lowercase()
}

fn replace_ascii_case_insensitive(haystack: &mut String, needle: &str, replacement: &str) {
    if needle.is_empty() {
        return;
    }
    let mut search_from = 0;
    loop {
        let lower_haystack = haystack[search_from..].to_ascii_lowercase();
        let lower_needle = needle.to_ascii_lowercase();
        let Some(relative) = lower_haystack.find(&lower_needle) else {
            break;
        };
        let start = search_from + relative;
        let end = start + needle.len();
        haystack.replace_range(start..end, replacement);
        search_from = start + replacement.len();
        if search_from >= haystack.len() {
            break;
        }
    }
}

fn path_contains_system32(entries: &str, root: &str, system_drive: Option<&str>) -> bool {
    let expected = normalize_path_entry_for_compare(&system32_path(root), root, system_drive);
    split_path_entries(entries, ';')
        .any(|entry| normalize_path_entry_for_compare(entry, root, system_drive) == expected)
}

fn pathext_contains_required(entries: &str) -> bool {
    let present = canonical_pathext_entries(entries);
    WINDOWS_REQUIRED_PATHEXT
        .iter()
        .all(|required| present.iter().any(|entry| entry == required))
}

fn canonical_pathext_entries(entries: &str) -> Vec<String> {
    split_path_entries(entries, ';')
        .map(|entry| {
            let trimmed = entry.trim();
            if trimmed.starts_with('.') {
                trimmed.to_ascii_uppercase()
            } else {
                format!(".{}", trimmed.to_ascii_uppercase())
            }
        })
        .collect()
}

fn append_entries(existing: &str, missing: &[&str], separator: char) -> String {
    if missing.is_empty() {
        return existing.to_string();
    }
    let mut result = existing.to_string();
    if !result.ends_with(separator) {
        result.push(separator);
    }
    result.push_str(&missing.join(&separator.to_string()));
    result
}

/// Normalize a vector of environment pairs for child processes.
///
/// When `windows` is true:
/// - variable names are matched and de-duplicated case-insensitively while
///   keeping the first spelling and the last effective non-empty value;
/// - `SystemRoot`, `ComSpec`, `PATHEXT`, and the `System32` entry in `PATH`
///   are supplied when absent;
/// - existing non-empty values are never replaced, only appended to when a
///   required Windows entry is missing.
///
/// On non-Windows platforms the input is returned without alteration.
pub fn normalize_env_vars(vars: &[(String, String)], windows: bool) -> Vec<(String, String)> {
    if !windows {
        return vars.to_vec();
    }

    let mut normalized: Vec<(String, String)> = Vec::with_capacity(vars.len() + 4);
    for (key, value) in vars {
        if let Some(index) = normalized
            .iter()
            .position(|(existing, _)| keys_equal(existing, key, true))
        {
            // Preserve the first key spelling and a previously valid value if
            // the duplicate later carries an empty value.
            if !is_blank(value) {
                normalized[index].1 = value.clone();
            }
        } else {
            normalized.push((key.clone(), value.clone()));
        }
    }

    let root = resolve_system_root(&normalized, true);

    let system_root_is_usable = find_value(&normalized, "SystemRoot", true)
        .map(|value| {
            let value = trim_trailing_separators(value);
            !is_self_reference(value, "SystemRoot")
                && !is_self_reference(value, "WINDIR")
                && !is_self_reference(value, "SystemDrive")
        })
        .unwrap_or(false);
    if !system_root_is_usable {
        set_or_insert(&mut normalized, "SystemRoot", root.clone(), true);
    }

    let windir_is_usable = find_value(&normalized, "WINDIR", true)
        .map(|value| {
            let value = trim_trailing_separators(value);
            !is_self_reference(value, "WINDIR")
                && !is_self_reference(value, "SystemRoot")
                && !is_self_reference(value, "SystemDrive")
        })
        .unwrap_or(false);
    if !windir_is_usable {
        set_or_insert(&mut normalized, "WINDIR", root.clone(), true);
    }

    if find_value(&normalized, "ComSpec", true).is_none() {
        let comspec = format!("{}\\cmd.exe", system32_path(&root));
        set_or_insert(&mut normalized, "ComSpec", comspec, true);
    }

    match find_value(&normalized, "PATHEXT", true).map(str::to_string) {
        None => set_or_insert(
            &mut normalized,
            "PATHEXT",
            WINDOWS_DEFAULT_PATHEXT.to_string(),
            true,
        ),
        Some(existing) if !pathext_contains_required(&existing) => {
            let present = canonical_pathext_entries(&existing);
            let missing: Vec<&str> = WINDOWS_REQUIRED_PATHEXT
                .iter()
                .copied()
                .filter(|required| !present.iter().any(|entry| entry == required))
                .collect();
            let appended = append_entries(&existing, &missing, ';');
            set_or_insert(&mut normalized, "PATHEXT", appended, true);
        }
        Some(_) => {}
    }

    let system_drive = find_value(&normalized, "SystemDrive", true);
    match find_value(&normalized, "PATH", true).map(str::to_string) {
        None => set_or_insert(&mut normalized, "PATH", system32_path(&root), true),
        Some(existing) if !path_contains_system32(&existing, &root, system_drive) => {
            let appended = append_entries(&existing, &[system32_path(&root).as_str()], ';');
            set_or_insert(&mut normalized, "PATH", appended, true);
        }
        Some(_) => {}
    }

    normalized
}

/// Returns the current process environment normalized for the host platform.
///
/// Values that cannot be represented as UTF-8 are skipped on non-Windows hosts;
/// Windows environment variables are UTF-16 and normally valid Unicode.
pub fn normalized_process_env() -> Vec<(String, String)> {
    let vars: Vec<(String, String)> = std::env::vars_os()
        .filter_map(
            |(key, value)| match (key.into_string(), value.into_string()) {
                (Ok(key), Ok(value)) => Some((key, value)),
                _ => None,
            },
        )
        .collect();
    normalize_env_vars(&vars, cfg!(windows))
}

fn has_path_separator(program: &str) -> bool {
    program.contains('/') || program.contains('\\')
}

fn has_windows_extension(program: &str) -> bool {
    Path::new(program)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some()
        && !program.ends_with('.')
}

fn windows_path_entries(raw_path: &str) -> Vec<PathBuf> {
    split_path_entries(raw_path, ';')
        .map(|entry| PathBuf::from(entry.trim_matches('"')))
        .collect()
}

fn pathext_extensions(raw_pathext: &str) -> Vec<String> {
    let source = if is_blank(raw_pathext) {
        WINDOWS_DEFAULT_PATHEXT
    } else {
        raw_pathext
    };
    let mut extensions = Vec::new();
    for entry in split_path_entries(source, ';') {
        let cleaned = entry.trim();
        if cleaned.is_empty() {
            continue;
        }
        let extension = if cleaned.starts_with('.') {
            cleaned.to_ascii_lowercase()
        } else {
            format!(".{}", cleaned.to_ascii_lowercase())
        };
        if !extensions.iter().any(|existing| existing == &extension) {
            extensions.push(extension);
        }
    }
    if extensions.is_empty() {
        for extension in WINDOWS_REQUIRED_PATHEXT {
            extensions.push(extension.to_ascii_lowercase());
        }
    }
    extensions
}

/// Resolve an executable using an explicit environment snapshot and an injected
/// file-existence predicate. This keeps discovery deterministic in tests.
pub fn discover_executable_with<I, F>(
    program: &str,
    env_vars: I,
    windows: bool,
    mut is_file: F,
) -> Option<PathBuf>
where
    I: IntoIterator<Item = (String, String)>,
    F: FnMut(&Path) -> bool,
{
    let program = program.trim().trim_matches('"');
    if program.is_empty() {
        return None;
    }

    let vars: Vec<(String, String)> = env_vars.into_iter().collect();
    let vars = normalize_env_vars(&vars, windows);

    if has_path_separator(program) {
        let exact = PathBuf::from(program);
        if is_file(&exact) {
            return Some(exact);
        }
        if windows && !has_windows_extension(program) {
            let pathext = find_value(&vars, "PATHEXT", true).unwrap_or(WINDOWS_DEFAULT_PATHEXT);
            for extension in pathext_extensions(pathext) {
                let candidate = PathBuf::from(format!("{program}{extension}"));
                if is_file(&candidate) {
                    return Some(candidate);
                }
            }
        }
        return None;
    }

    if windows {
        let path = find_value(&vars, "PATH", true).unwrap_or("");
        let pathext = find_value(&vars, "PATHEXT", true).unwrap_or(WINDOWS_DEFAULT_PATHEXT);
        let extensions = if has_windows_extension(program) {
            vec![String::new()]
        } else {
            pathext_extensions(pathext)
        };
        for directory in windows_path_entries(path) {
            for extension in &extensions {
                let candidate = directory.join(format!("{program}{extension}"));
                if is_file(&candidate) {
                    return Some(candidate);
                }
            }
        }
        return None;
    }

    let path = find_value(&vars, "PATH", false).unwrap_or("");
    for directory in path.split(':') {
        let base = if directory.is_empty() {
            PathBuf::from(".")
        } else {
            PathBuf::from(directory)
        };
        let candidate = base.join(program);
        if is_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

/// Discover an executable in the current process's normalized environment.
pub fn discover_executable(program: &str) -> Option<PathBuf> {
    discover_executable_with(program, normalized_process_env(), cfg!(windows), |path| {
        path.is_file()
    })
}

/// Build an `OsString` command value from a normalized pair list. Useful for
/// callers constructing platform-specific process APIs.
pub fn env_pairs_to_os_strings(vars: &[(String, String)]) -> Vec<(OsString, OsString)> {
    vars.iter()
        .map(|(key, value)| (OsString::from(key), OsString::from(value)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn map(vars: &[(String, String)]) -> HashMap<String, String> {
        vars.iter().cloned().collect()
    }

    fn lower_map(vars: &[(String, String)]) -> HashMap<String, String> {
        vars.iter()
            .map(|(key, value)| (key.to_ascii_lowercase(), value.clone()))
            .collect()
    }

    #[test]
    fn windows_empty_environment_is_filled_with_safe_defaults() {
        let vars = normalize_env_vars(&[], true);
        let normalized = lower_map(&vars);
        assert_eq!(
            normalized.get("systemroot").map(String::as_str),
            Some("C:\\Windows")
        );
        assert_eq!(
            normalized.get("comspec").map(String::as_str),
            Some("C:\\Windows\\System32\\cmd.exe")
        );
        assert_eq!(
            normalized.get("pathext").map(String::as_str),
            Some(WINDOWS_DEFAULT_PATHEXT)
        );
        assert_eq!(
            normalized.get("path").map(String::as_str),
            Some("C:\\Windows\\System32")
        );
    }

    #[test]
    fn windows_existing_user_values_are_not_overwritten() {
        let input = vec![
            ("SystemRoot".into(), "D:\\WinRoot".into()),
            ("ComSpec".into(), "D:\\Tools\\custom-shell.exe".into()),
            ("PATHEXT".into(), ".CMD;.EXE;.BAT;.COM;.PY".into()),
            (
                "PATH".into(),
                "D:\\WinRoot\\System32;D:\\Tools;D:\\WinRoot\\System32\\".into(),
            ),
            ("Path".into(), "D:\\WinRoot\\System32;D:\\Tools".into()),
        ];
        let normalized = normalize_env_vars(&input, true);
        let values = lower_map(&normalized);
        assert_eq!(
            values.get("systemroot").map(String::as_str),
            Some("D:\\WinRoot")
        );
        assert_eq!(
            values.get("comspec").map(String::as_str),
            Some("D:\\Tools\\custom-shell.exe")
        );
        assert_eq!(
            values.get("pathext").map(String::as_str),
            Some(".CMD;.EXE;.BAT;.COM;.PY")
        );
        assert_eq!(
            values.get("path").map(String::as_str),
            Some("D:\\WinRoot\\System32;D:\\Tools")
        );
        assert_eq!(
            normalized
                .iter()
                .filter(|(key, _)| key.eq_ignore_ascii_case("Path"))
                .count(),
            1
        );
    }

    #[test]
    fn windows_missing_required_entries_are_appended_not_replaced() {
        let input = vec![
            ("SystemRoot".into(), "D:\\WinRoot".into()),
            ("PATHEXT".into(), ".PY".into()),
            ("PATH".into(), "D:\\Tools".into()),
        ];
        let normalized = normalize_env_vars(&input, true);
        let values = map(&normalized);
        assert_eq!(
            values.get("PATHEXT").map(String::as_str),
            Some(".PY;.COM;.EXE;.BAT;.CMD")
        );
        assert_eq!(
            values.get("PATH").map(String::as_str),
            Some("D:\\Tools;D:\\WinRoot\\System32")
        );
        assert_eq!(
            values.get("ComSpec").map(String::as_str),
            Some("D:\\WinRoot\\System32\\cmd.exe")
        );
    }

    #[test]
    fn windows_system32_detection_handles_expansion_case_and_quotes() {
        let root = "D:\\WinRoot";
        let drive = Some("D:");
        for entry in [
            "%SystemRoot%\\System32",
            "%windir%/system32/",
            "\"D:\\WinRoot\\System32\"",
            "D:\\WinRoot\\System32\\",
            "%SystemDrive%\\WinRoot\\System32",
        ] {
            assert!(
                path_contains_system32(entry, root, drive),
                "entry should match: {entry}"
            );
        }
        assert!(!path_contains_system32(
            "D:\\Tools;D:\\WinRoot",
            root,
            drive
        ));
    }

    #[test]
    fn windows_system_root_falls_back_to_windir_or_system_drive() {
        let windir = normalize_env_vars(
            &[
                ("WINDIR".into(), "E:\\OtherRoot".into()),
                ("SystemDrive".into(), "C:".into()),
            ],
            true,
        );
        let windir_map = lower_map(&windir);
        assert_eq!(
            windir_map.get("systemroot").map(String::as_str),
            Some("E:\\OtherRoot")
        );
        assert_eq!(
            windir_map.get("comspec").map(String::as_str),
            Some("E:\\OtherRoot\\System32\\cmd.exe")
        );

        let drive = normalize_env_vars(&[("SystemDrive".into(), "F:".into())], true);
        let drive_map = lower_map(&drive);
        assert_eq!(
            drive_map.get("systemroot").map(String::as_str),
            Some("F:\\Windows")
        );
        assert_eq!(
            drive_map.get("comspec").map(String::as_str),
            Some("F:\\Windows\\System32\\cmd.exe")
        );
    }

    #[test]
    fn windows_blank_duplicate_does_not_erase_a_valid_value() {
        let input = vec![
            ("Path".into(), "D:\\Keep".into()),
            ("PATH".into(), "   ".into()),
            ("ComSpec".into(), "D:\\Keep\\cmd.exe".into()),
            ("comspec".into(), "".into()),
        ];
        let normalized = normalize_env_vars(&input, true);
        let values = lower_map(&normalized);
        assert!(values
            .get("path")
            .is_some_and(|value| value.starts_with("D:\\Keep")));
        assert_eq!(
            values.get("comspec").map(String::as_str),
            Some("D:\\Keep\\cmd.exe")
        );
    }

    #[test]
    fn non_windows_environment_is_returned_unchanged() {
        let input = vec![
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("pathext".into(), ".custom".into()),
        ];
        assert_eq!(normalize_env_vars(&input, false), input);
    }

    #[test]
    fn self_referential_windows_roots_do_not_loop() {
        for value in [
            "%SystemRoot%",
            "%SystemRoot%\\Windows",
            "%SystemRoot% %SystemRoot%",
            "${SystemRoot}",
            "%WINDIR%",
            "${WINDIR}",
            "%SystemDrive%",
            "${SystemDrive}",
        ] {
            let input = vec![
                ("SystemRoot".into(), value.into()),
                ("PATH".into(), format!("%SystemDrive%\\System32;{value}")),
            ];
            let started = std::time::Instant::now();
            let normalized = normalize_env_vars(&input, true);
            assert!(started.elapsed() < std::time::Duration::from_secs(1));
            let values = lower_map(&normalized);
            assert_eq!(
                values.get("systemroot").map(String::as_str),
                Some("C:\\Windows"),
                "self-referential root must fall back safely: {value}"
            );
            assert_eq!(
                values.get("comspec").map(String::as_str),
                Some("C:\\Windows\\System32\\cmd.exe"),
                "ComSpec must be derived from the safe fallback: {value}"
            );
            assert!(
                values
                    .get("path")
                    .is_some_and(|path| path.contains("C:\\Windows\\System32")),
                "PATH must include the fallback System32 for {value}"
            );
        }
    }

    #[test]
    fn discover_executable_windows_prefers_path_order_and_pathext_order() {
        let vars = vec![
            ("PATH".into(), "C:\\first;C:\\second".into()),
            ("PATHEXT".into(), ".CMD;.EXE".into()),
        ];
        let present = ["C:\\second\\tool.exe", "C:\\second\\tool.cmd"];
        let found = discover_executable_with("tool", vars, true, |path| {
            present.iter().any(|item| Path::new(item) == path)
        });
        assert_eq!(found, Some(PathBuf::from("C:\\second\\tool.cmd")));
    }

    #[test]
    fn discover_executable_windows_handles_explicit_path_and_missing_program() {
        let vars = vec![
            ("PATH".into(), "C:\\tools".into()),
            ("PATHEXT".into(), ".EXE;.CMD".into()),
        ];
        let present = ["C:\\custom\\runner.cmd"];
        let found = discover_executable_with("C:\\custom\\runner", vars.clone(), true, |path| {
            present.iter().any(|item| Path::new(item) == path)
        });
        assert_eq!(found, Some(PathBuf::from("C:\\custom\\runner.cmd")));
        let missing = discover_executable_with("absent", vars, true, |_| false);
        assert!(missing.is_none());
    }

    #[test]
    fn discover_executable_posix_uses_colon_path_without_windows_rules() {
        let vars = vec![("PATH".into(), "/opt/tools:/usr/bin:".into())];
        let present = [
            PathBuf::from("./local-tool"),
            PathBuf::from("/usr/bin/tool"),
        ];
        let found = discover_executable_with("tool", vars, false, |path| {
            present.iter().any(|item| item == path)
        });
        assert_eq!(found, Some(PathBuf::from("/usr/bin/tool")));
        let local = discover_executable_with(
            "local-tool",
            vec![("PATH".into(), "/opt/tools:".into())],
            false,
            |path| path == Path::new("./local-tool"),
        );
        assert_eq!(local, Some(PathBuf::from("./local-tool")));
    }
}
