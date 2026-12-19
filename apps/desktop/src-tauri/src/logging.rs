//! Structured JSONL logger with mandatory secret and path redaction.
//!
//! Security properties:
//! - every string field is redacted before a [`LogRecord`] is constructed, so
//!   `Debug`, `Display`-free errors, and serialization cannot expose secrets;
//! - errors carry only static operation names and `ErrorKind` values, never raw
//!   paths, messages, or sensitive values;
//! - file rotation enforces both per-file and total byte limits;
//! - redaction is deterministic and idempotent, and fails closed to
//!   `[redaction_unavailable]` if regex compilation ever fails.

use chrono::{SecondsFormat, Utc};
use regex::{Captures, Regex};
use serde::Serialize;
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

/// Default per-file size limit (10 MiB).
pub const DEFAULT_MAX_FILE_BYTES: u64 = 10 * 1024 * 1024;
/// Default maximum number of files, including the active file (5).
pub const DEFAULT_MAX_FILES: usize = 5;
/// Default aggregate size ceiling across active and rotated files (50 MiB).
pub const DEFAULT_MAX_TOTAL_BYTES: u64 = 50 * 1024 * 1024;

const ACTIVE_FILE_NAME: &str = "desktop.log";
const REDACTED_UNAVAILABLE: &str = "[redaction_unavailable]";

/// Static error categories returned by logging and redaction APIs.
#[derive(Debug)]
pub enum LogError {
    /// A sink limit was zero, or total limit was smaller than file limit.
    InvalidLimits,
    /// One encoded record exceeds the configured per-file limit.
    RecordTooLarge,
    /// A mutex or channel was poisoned/unavailable.
    Unavailable,
    /// JSON serialization failed.
    Serialization,
    /// Filesystem operation failed; only a static operation name and `ErrorKind`
    /// are retained so paths and raw system messages cannot leak.
    Io {
        operation: &'static str,
        kind: io::ErrorKind,
    },
}

impl LogError {
    fn io(operation: &'static str, error: &io::Error) -> Self {
        Self::Io {
            operation,
            kind: error.kind(),
        }
    }
}

impl fmt::Display for LogError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidLimits => formatter.write_str("invalid logging limits"),
            Self::RecordTooLarge => formatter.write_str("log record exceeds file limit"),
            Self::Unavailable => formatter.write_str("log sink unavailable"),
            Self::Serialization => formatter.write_str("log record serialization failed"),
            Self::Io { operation, kind } => {
                write!(formatter, "logging io failed during {operation}: {kind:?}")
            }
        }
    }
}

impl std::error::Error for LogError {}

/// Error returned only when redaction regexes cannot be constructed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RedactionInitError;

impl fmt::Display for RedactionInitError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("redaction rules unavailable")
    }
}

impl std::error::Error for RedactionInitError {}

/// Structured log levels. Serialized in lowercase.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Debug,
    Info,
    Warn,
    Error,
}

/// Logical layer that emitted the event. Serialized in lowercase.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLayer {
    Ui,
    Ipc,
    Proxy,
    Proc,
}

/// Destination for single-line JSONL records.
///
/// The built-in sinks redact every line again immediately before storing it,
/// so direct callers cannot bypass the logger's redaction boundary.
pub trait LogSink: Send + Sync {
    fn write_line(&self, line: &str) -> Result<(), LogError>;
}

impl<T: LogSink + ?Sized> LogSink for Arc<T> {
    fn write_line(&self, line: &str) -> Result<(), LogError> {
        (**self).write_line(line)
    }
}

/// In-memory sink useful for deterministic unit tests.
#[derive(Default)]
pub struct MemorySink {
    lines: Mutex<Vec<String>>,
}

impl MemorySink {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn lines(&self) -> Result<Vec<String>, LogError> {
        let guard = self.lines.lock().map_err(|_| LogError::Unavailable)?;
        Ok(guard.clone())
    }

    pub fn clear(&self) -> Result<(), LogError> {
        let mut guard = self.lines.lock().map_err(|_| LogError::Unavailable)?;
        guard.clear();
        Ok(())
    }
}

impl LogSink for MemorySink {
    fn write_line(&self, line: &str) -> Result<(), LogError> {
        let line = sanitize_sink_line(line)?;
        let mut guard = self.lines.lock().map_err(|_| LogError::Unavailable)?;
        guard.push(line);
        Ok(())
    }
}

fn sanitize_sink_line(line: &str) -> Result<String, LogError> {
    let redacted = redact_sensitive(line);
    if redacted.contains('\n') || redacted.contains('\r') {
        return Err(LogError::Serialization);
    }
    Ok(redacted)
}

struct FileSinkState {
    directory: PathBuf,
    current_size: u64,
}

impl fmt::Debug for FileSinkState {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("FileSinkState")
            .field("current_size", &self.current_size)
            .finish_non_exhaustive()
    }
}

/// Rotating JSONL file sink.
///
/// The active file is `desktop.log`; rotated files are `desktop.1.log` up to
/// `desktop.{max_files - 1}.log`. `max_files` includes the active file.
pub struct JsonlFileSink {
    state: Mutex<FileSinkState>,
    max_file_bytes: u64,
    max_files: usize,
    max_total_bytes: u64,
}

impl fmt::Debug for JsonlFileSink {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("JsonlFileSink")
            .field("max_file_bytes", &self.max_file_bytes)
            .field("max_files", &self.max_files)
            .field("max_total_bytes", &self.max_total_bytes)
            .finish_non_exhaustive()
    }
}

impl JsonlFileSink {
    /// Create a sink in `directory` using the architecture defaults.
    pub fn new(directory: impl AsRef<Path>) -> Result<Self, LogError> {
        Self::with_limits(
            directory,
            DEFAULT_MAX_FILE_BYTES,
            DEFAULT_MAX_FILES,
            DEFAULT_MAX_TOTAL_BYTES,
        )
    }

    /// Create a sink with explicit limits. All limits must be positive and the
    /// aggregate ceiling must be at least one file's ceiling.
    pub fn with_limits(
        directory: impl AsRef<Path>,
        max_file_bytes: u64,
        max_files: usize,
        max_total_bytes: u64,
    ) -> Result<Self, LogError> {
        if max_file_bytes == 0
            || max_files == 0
            || max_total_bytes == 0
            || max_total_bytes < max_file_bytes
        {
            return Err(LogError::InvalidLimits);
        }
        let directory = directory.as_ref().to_path_buf();
        fs::create_dir_all(&directory).map_err(|error| LogError::io("create_dir", &error))?;
        let active_path = directory.join(ACTIVE_FILE_NAME);
        let current_size = match fs::metadata(&active_path) {
            Ok(metadata) => metadata.len(),
            Err(error) if error.kind() == io::ErrorKind::NotFound => 0,
            Err(error) => return Err(LogError::io("metadata", &error)),
        };
        Ok(Self {
            state: Mutex::new(FileSinkState {
                directory,
                current_size,
            }),
            max_file_bytes,
            max_files,
            max_total_bytes,
        })
    }

    pub fn max_file_bytes(&self) -> u64 {
        self.max_file_bytes
    }

    pub fn max_files(&self) -> usize {
        self.max_files
    }

    pub fn max_total_bytes(&self) -> u64 {
        self.max_total_bytes
    }

    fn archive_path(directory: &Path, index: usize) -> PathBuf {
        directory.join(format!("desktop.{index}.log"))
    }

    fn remove_if_exists(path: &Path) -> Result<(), LogError> {
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(LogError::io("remove", &error)),
        }
    }

    fn rename_if_exists(from: &Path, to: &Path) -> Result<(), LogError> {
        match fs::rename(from, to) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(LogError::io("rename", &error)),
        }
    }

    fn rotate(state: &mut FileSinkState, max_files: usize) -> Result<(), LogError> {
        let directory = state.directory.clone();
        if max_files <= 1 {
            Self::remove_if_exists(&directory.join(ACTIVE_FILE_NAME))?;
            state.current_size = 0;
            return Ok(());
        }

        let oldest = Self::archive_path(&directory, max_files - 1);
        Self::remove_if_exists(&oldest)?;
        for index in (1..max_files - 1).rev() {
            let from = Self::archive_path(&directory, index);
            let to = Self::archive_path(&directory, index + 1);
            Self::rename_if_exists(&from, &to)?;
        }
        Self::rename_if_exists(
            &directory.join(ACTIVE_FILE_NAME),
            &Self::archive_path(&directory, 1),
        )?;
        state.current_size = 0;
        Ok(())
    }

    fn prune_total(
        state: &FileSinkState,
        max_files: usize,
        max_total_bytes: u64,
    ) -> Result<(), LogError> {
        let active = state.directory.join(ACTIVE_FILE_NAME);
        let mut total = match fs::metadata(&active) {
            Ok(metadata) => metadata.len(),
            Err(error) if error.kind() == io::ErrorKind::NotFound => 0,
            Err(error) => return Err(LogError::io("metadata", &error)),
        };
        if max_files > 1 {
            for index in 1..max_files {
                let path = Self::archive_path(&state.directory, index);
                match fs::metadata(&path) {
                    Ok(metadata) => total = total.saturating_add(metadata.len()),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(LogError::io("metadata", &error)),
                }
            }
        }
        if total <= max_total_bytes {
            return Ok(());
        }
        if max_files > 1 {
            for index in (1..max_files).rev() {
                let path = Self::archive_path(&state.directory, index);
                match fs::metadata(&path) {
                    Ok(metadata) => {
                        total = total.saturating_sub(metadata.len());
                        Self::remove_if_exists(&path)?;
                        if total <= max_total_bytes {
                            break;
                        }
                    }
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(LogError::io("metadata", &error)),
                }
            }
        }
        Ok(())
    }
}

impl LogSink for JsonlFileSink {
    fn write_line(&self, line: &str) -> Result<(), LogError> {
        let line = sanitize_sink_line(line)?;
        let mut bytes = Vec::with_capacity(line.len() + 1);
        bytes.extend_from_slice(line.as_bytes());
        bytes.push(b'\n');
        let record_len = bytes.len() as u64;
        if record_len > self.max_file_bytes {
            return Err(LogError::RecordTooLarge);
        }

        let mut state = self.state.lock().map_err(|_| LogError::Unavailable)?;
        let active_path = state.directory.join(ACTIVE_FILE_NAME);
        state.current_size = match fs::metadata(&active_path) {
            Ok(metadata) => metadata.len(),
            Err(error) if error.kind() == io::ErrorKind::NotFound => 0,
            Err(error) => return Err(LogError::io("metadata", &error)),
        };
        if state.current_size.saturating_add(record_len) > self.max_file_bytes {
            Self::rotate(&mut state, self.max_files)?;
        }

        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&active_path)
            .map_err(|error| LogError::io("open", &error))?;
        file.write_all(&bytes)
            .map_err(|error| LogError::io("write", &error))?;
        file.flush()
            .map_err(|error| LogError::io("flush", &error))?;
        state.current_size = state.current_size.saturating_add(record_len);
        drop(file);
        Self::prune_total(&state, self.max_files, self.max_total_bytes)?;
        Ok(())
    }
}

/// Injectable clock used by [`Logger`].
pub trait Clock: Send + Sync {
    fn now_rfc3339(&self) -> String;
}

/// UTC wall clock in millisecond RFC 3339 format.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_rfc3339(&self) -> String {
        Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
    }
}

/// One redacted, structured log record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogRecord {
    ts: String,
    level: LogLevel,
    layer: LogLayer,
    op: String,
    correlation_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    factory_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<String>,
    msg: String,
}

impl LogRecord {
    /// Construct a record, redacting every string field immediately.
    pub fn new(
        level: LogLevel,
        layer: LogLayer,
        op: &str,
        correlation_id: &str,
        msg: &str,
    ) -> Self {
        Self::at(
            SystemClock.now_rfc3339(),
            level,
            layer,
            op,
            correlation_id,
            msg,
        )
    }

    /// Construct a record with an explicit timestamp for deterministic tests.
    pub fn at(
        timestamp: impl Into<String>,
        level: LogLevel,
        layer: LogLayer,
        op: &str,
        correlation_id: &str,
        msg: &str,
    ) -> Self {
        Self {
            ts: redact_sensitive(&timestamp.into()),
            level,
            layer,
            op: redact_sensitive(op),
            correlation_id: redact_sensitive(correlation_id),
            factory_id: None,
            project_id: None,
            run_id: None,
            duration_ms: None,
            code: None,
            msg: redact_sensitive(msg),
        }
    }

    pub fn with_factory_id(mut self, value: &str) -> Self {
        self.factory_id = Some(redact_sensitive(value));
        self
    }

    pub fn with_project_id(mut self, value: &str) -> Self {
        self.project_id = Some(redact_sensitive(value));
        self
    }

    pub fn with_run_id(mut self, value: &str) -> Self {
        self.run_id = Some(redact_sensitive(value));
        self
    }

    pub fn with_duration_ms(mut self, value: u64) -> Self {
        self.duration_ms = Some(value);
        self
    }

    pub fn with_code(mut self, value: &str) -> Self {
        self.code = Some(redact_sensitive(value));
        self
    }

    pub fn timestamp(&self) -> &str {
        &self.ts
    }

    pub fn message(&self) -> &str {
        &self.msg
    }
}

/// Structured logger that serializes one redacted JSON object per line.
pub struct Logger {
    sink: Arc<dyn LogSink>,
    clock: Arc<dyn Clock>,
}

impl Logger {
    pub fn new<S>(sink: S) -> Self
    where
        S: LogSink + 'static,
    {
        Self {
            sink: Arc::new(sink),
            clock: Arc::new(SystemClock),
        }
    }

    pub fn with_shared_sink(sink: Arc<dyn LogSink>) -> Self {
        Self {
            sink,
            clock: Arc::new(SystemClock),
        }
    }

    pub fn with_clock<S>(sink: S, clock: Arc<dyn Clock>) -> Self
    where
        S: LogSink + 'static,
    {
        Self {
            sink: Arc::new(sink),
            clock,
        }
    }

    /// Build and emit a redacted record using the logger's clock.
    pub fn emit(
        &self,
        level: LogLevel,
        layer: LogLayer,
        op: &str,
        correlation_id: &str,
        msg: &str,
    ) -> Result<(), LogError> {
        let record = LogRecord::at(
            self.clock.now_rfc3339(),
            level,
            layer,
            op,
            correlation_id,
            msg,
        );
        self.write(&record)
    }

    /// Serialize and write an already-redacted record as one JSONL line.
    pub fn write(&self, record: &LogRecord) -> Result<(), LogError> {
        let mut line = serde_json::to_string(record).map_err(|_| LogError::Serialization)?;
        if line.contains('\n') || line.contains('\r') {
            return Err(LogError::Serialization);
        }
        self.sink.write_line(&line)?;
        line.clear();
        Ok(())
    }
}

struct Redactor {
    pem: Regex,
    file_uri: Regex,
    authorization: Regex,
    authorization_escaped: Regex,
    cookie: Regex,
    assignment_escaped: Regex,
    assignment_double: Regex,
    assignment_single: Regex,
    assignment_bare: Regex,
    cli_flag: Regex,
    bearer: Regex,
    secret_patterns: Vec<Regex>,
    email: Regex,
}

const SENSITIVE_FIELDS: &str = r"(?:proxy[-_]?)?authorization|(?:set[-_]?)?cookie|(?:[a-z0-9]+[-_])*(?:api[-_]?key|access[-_]?key|secret[-_]?key|private[-_]?key|account[-_]?key|encryption[-_]?key|master[-_]?key|shared[-_]?access[-_]?key|client[-_]?secret|webhook[-_]?secret|signing[-_]?secret|auth[-_]?token|access[-_]?token|refresh[-_]?token|session[-_]?token|id[-_]?token|bearer[-_]?token|token|secret|password|passwd|passphrase|credential|credentials|connection[-_]?string)";

fn compile(pattern: &str) -> Result<Regex, RedactionInitError> {
    Regex::new(pattern).map_err(|_| RedactionInitError)
}

impl Redactor {
    fn try_new() -> Result<Self, RedactionInitError> {
        let mut secret_patterns = Vec::new();
        for pattern in [
            r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b",
            r"\bsk-[A-Za-z0-9_-]{20,}\b",
            r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b",
            r"\bgithub_pat_[A-Za-z0-9_]{20,}\b",
            r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b",
            r"\bAIza[0-9A-Za-z_-]{35}\b",
            r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b",
            r"\bnpm_[A-Za-z0-9]{20,}\b",
            r"\bpypi-[A-Za-z0-9_-]{20,}\b",
            r"\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}\b",
            r"\bglpat-[A-Za-z0-9_-]{16,}\b",
        ] {
            secret_patterns.push(compile(pattern)?);
        }

        Ok(Self {
            pem: compile(
                r"(?is)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)",
            )?,
            file_uri: compile(r#"(?i)(file://)([^\s"'<>|,;)\]}]+)"#)?,
            authorization: compile(
                r#"(?i)(\b(?:proxy[-_]?)?authorization\b["']?\s*[:=]\s*["']?)([^\r\n,;}"']+)"#,
            )?,
            authorization_escaped: compile(
                r#"(?i)(\\?["'](?:proxy[-_]?)?authorization\\?["']\s*[:=]\s*\\?["'])((?:\\?["']|[^\\"'\r\n])*?)(\\?["'])(\s*(?:[,}}\]]|$))"#,
            )?,
            cookie: compile(r#"(?i)(\b(?:set[-_]?)?cookie\b["']?\s*[:=]\s*["']?)([^\r\n}"']+)"#)?,
            assignment_escaped: compile(&format!(
                r#"(?i)(\\?["'](?:{SENSITIVE_FIELDS})\\?["']\s*[:=]\s*\\?["'])((?:\\?["']|[^\\"'\r\n])*?)(\\?["'])(\s*(?:[,}}\]]|$))"#
            ))?,
            assignment_double: compile(&format!(
                r#"(?i)(\b(?:{SENSITIVE_FIELDS})\b["']?\s*[:=]\s*")([^"\r\n]*)"#
            ))?,
            assignment_single: compile(&format!(
                r#"(?i)(\b(?:{SENSITIVE_FIELDS})\b["']?\s*[:=]\s*')([^'\r\n]*)"#
            ))?,
            assignment_bare: compile(&format!(
                r#"(?i)(\b(?:{SENSITIVE_FIELDS})\b["']?\s*[:=]\s*)([^\s,;}}\]\[{{"']+)"#
            ))?,
            cli_flag: compile(
                r#"(?i)(--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|session[-_]?token|token|password|passwd|passphrase|secret|client[-_]?secret|authorization|bearer[-_]?token)(?:=|\s+)"?)([^\s"',;}\]]+)"#,
            )?,
            bearer: compile(r#"(?i)(\bbearer\s+["']?)([^\s"',;\[\]{}]+)"#)?,
            secret_patterns,
            email: compile(r"(?i)\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")?,
        })
    }

    fn redact(&self, input: &str) -> String {
        if input.is_empty() {
            return String::new();
        }
        let mut output = self
            .pem
            .replace_all(input, "<REDACTED_PEM_PRIVATE_KEY>")
            .into_owned();
        output = self.redact_file_uris(&output);
        output = self
            .authorization
            .replace_all(&output, "${1}[REDACTED]")
            .into_owned();
        output = self
            .authorization_escaped
            .replace_all(&output, "${1}[REDACTED]${3}${4}")
            .into_owned();
        output = self
            .cookie
            .replace_all(&output, "${1}[REDACTED]")
            .into_owned();
        output = self
            .assignment_escaped
            .replace_all(&output, "${1}[REDACTED]${3}${4}")
            .into_owned();
        output = self
            .assignment_double
            .replace_all(&output, "${1}[REDACTED]")
            .into_owned();
        output = self
            .assignment_single
            .replace_all(&output, "${1}[REDACTED]")
            .into_owned();
        output = self
            .assignment_bare
            .replace_all(&output, "${1}[REDACTED]")
            .into_owned();
        output = self
            .cli_flag
            .replace_all(&output, "${1}[REDACTED]")
            .into_owned();
        output = self
            .bearer
            .replace_all(&output, "${1}[REDACTED]")
            .into_owned();
        for pattern in &self.secret_patterns {
            output = pattern
                .replace_all(&output, "[REDACTED_SECRET]")
                .into_owned();
        }
        output = redact_absolute_and_tilde_paths(&output);
        self.email
            .replace_all(&output, "[REDACTED_EMAIL]")
            .into_owned()
    }

    fn redact_file_uris(&self, input: &str) -> String {
        self.file_uri
            .replace_all(input, |captures: &Captures<'_>| {
                let prefix = captures
                    .get(1)
                    .map(|value| value.as_str())
                    .unwrap_or("file://");
                let target = captures.get(2).map(|value| value.as_str()).unwrap_or("");
                let target = normalize_file_uri_target(target);
                let classified = if target_is_tilde_or_unc(&target) {
                    "<HOME>".to_string()
                } else {
                    classify_absolute_path(&target)
                };
                format!("{prefix}{classified}")
            })
            .into_owned()
    }
}

fn normalize_file_uri_target(target: &str) -> String {
    if target.starts_with('/') {
        return target.to_string();
    }
    format!("/{target}")
}

fn target_is_tilde_or_unc(target: &str) -> bool {
    target.starts_with('~') || (target.starts_with("//") && !target.starts_with("///"))
}

fn is_path_delimiter(character: char) -> bool {
    matches!(
        character,
        '\r' | '\n' | '"' | '\'' | '<' | '>' | '|' | ',' | ';' | ')' | ']' | '}'
    )
}

fn redact_absolute_and_tilde_paths(input: &str) -> String {
    let characters: Vec<char> = input.chars().collect();
    let mut output = String::with_capacity(input.len());
    let mut index = 0;
    while index < characters.len() {
        let escaped_quote = characters[index] == '\\'
            && index + 1 < characters.len()
            && matches!(characters[index + 1], '"' | '\'');
        if escaped_quote {
            output.push(characters[index]);
            output.push(characters[index + 1]);
            index += 2;
            continue;
        }
        let start = index;
        let is_url_prefix = characters[index] == ':'
            && index + 2 < characters.len()
            && characters[index + 1] == '/'
            && characters[index + 2] == '/';
        if is_url_prefix {
            output.push(characters[index]);
            output.push(characters[index + 1]);
            output.push(characters[index + 2]);
            index += 3;
            while index < characters.len() {
                let character = characters[index];
                if character == '\\'
                    && index + 1 < characters.len()
                    && matches!(characters[index + 1], '"' | '\'')
                {
                    output.push(character);
                    output.push(characters[index + 1]);
                    index += 2;
                    continue;
                }
                if character.is_whitespace()
                    || matches!(
                        character,
                        '"' | '\'' | '<' | '>' | '|' | ',' | ';' | ')' | ']' | '}'
                    )
                {
                    break;
                }
                output.push(character);
                index += 1;
            }
            continue;
        }
        let starts_unc = characters[index] == '\\'
            && index + 1 < characters.len()
            && characters[index + 1] == '\\'
            && index + 2 < characters.len()
            && !matches!(
                characters[index + 2],
                '\\' | '/' | '"' | '\'' | ' ' | '\t' | '\r' | '\n'
            );
        let starts_windows_absolute = index + 2 < characters.len()
            && characters[index].is_ascii_alphabetic()
            && characters[index + 1] == ':'
            && matches!(characters[index + 2], '\\' | '/');
        let starts_posix_absolute = characters[index] == '/'
            && index + 1 < characters.len()
            && !matches!(
                characters[index + 1],
                '\r' | '\n'
                    | '"'
                    | '\''
                    | '<'
                    | '>'
                    | '|'
                    | ','
                    | ';'
                    | ')'
                    | ']'
                    | '}'
                    | ' '
                    | '\t'
            );
        let starts_tilde = characters[index] == '~'
            && index + 1 < characters.len()
            && matches!(characters[index + 1], '/' | '\\');
        let boundary_ok = index == 0
            || characters
                .get(index - 1)
                .map(|previous| {
                    previous.is_whitespace()
                        || matches!(*previous, '=' | ':' | '(' | '[' | '{' | '`' | '"' | '\'')
                })
                .unwrap_or(true);
        if !(starts_unc || starts_windows_absolute || starts_posix_absolute || starts_tilde)
            || !boundary_ok
        {
            output.push(characters[index]);
            index += 1;
            continue;
        }

        let mut end = index;
        while end < characters.len()
            && !is_path_delimiter(characters[end])
            && characters[end] != '\t'
        {
            if characters[end] == '\\'
                && end + 1 < characters.len()
                && matches!(characters[end + 1], '"' | '\'')
            {
                break;
            }
            if characters[end] == ' ' {
                let mut lookahead = end + 1;
                let mut has_separator = false;
                while lookahead < characters.len()
                    && characters[lookahead] != ' '
                    && !is_path_delimiter(characters[lookahead])
                    && characters[lookahead] != '\t'
                {
                    if matches!(characters[lookahead], '\\' | '/') {
                        has_separator = true;
                    }
                    lookahead += 1;
                }
                if !has_separator {
                    break;
                }
            }
            end += 1;
        }

        let matched: String = characters[start..end].iter().collect();
        if starts_tilde {
            output.push_str("<HOME>");
        } else if starts_unc {
            output.push_str(&classify_absolute_path(&format!("/{matched}")));
        } else {
            output.push_str(&classify_absolute_path(&matched));
        }
        index = end;
    }
    output
}

fn is_sensitive_segment(segment: &str) -> bool {
    matches!(
        segment,
        ".ssh"
            | ".aws"
            | ".kube"
            | ".gnupg"
            | ".azure"
            | ".docker"
            | ".npmrc"
            | ".pypirc"
            | ".netrc"
            | ".git-credentials"
            | "id_rsa"
            | "id_dsa"
            | "id_ecdsa"
            | "id_ed25519"
            | "credentials"
            | "secrets"
            | "tokens"
            | "keychain"
            | "login data"
    ) || segment == ".env"
        || segment.starts_with(".env.")
}

fn classify_absolute_path(raw: &str) -> String {
    let raw = raw.trim();
    if raw.is_empty() {
        return "<ABS_PATH>".to_string();
    }

    let looks_windows_drive =
        raw.len() >= 2 && raw.as_bytes()[0].is_ascii_alphabetic() && raw.as_bytes()[1] == b':';

    if looks_windows_drive {
        let normalized = raw.replace('/', "\\").to_ascii_lowercase();
        let segments: Vec<&str> = normalized
            .split('\\')
            .filter(|segment| !segment.is_empty())
            .collect();
        if segments.iter().any(|segment| is_sensitive_segment(segment))
            || normalized.contains("\\windows\\system32\\config\\")
            || normalized.contains("\\windows\\system32\\wbem\\")
        {
            return "<SENSITIVE_PATH>".to_string();
        }
        if segments
            .iter()
            .any(|segment| matches!(*segment, "worktree" | "worktrees" | "workspaces"))
        {
            return "<WORKTREE>".to_string();
        }
        if segments.len() >= 2 && segments[1] == "users" {
            return "<HOME>".to_string();
        }
        if segments.len() >= 2 && segments[1] == "windows" {
            return raw.to_string();
        }
        return "<ABS_PATH>".to_string();
    }

    let normalized = raw.to_ascii_lowercase();
    if normalized.starts_with('/') {
        let segments: Vec<&str> = normalized
            .split('/')
            .filter(|segment| !segment.is_empty())
            .collect();
        if segments
            .iter()
            .any(|segment| matches!(*segment, "worktree" | "worktrees" | "workspaces"))
        {
            return "<WORKTREE>".to_string();
        }
        if segments.iter().any(|segment| is_sensitive_segment(segment))
            || normalized == "/etc/shadow"
            || normalized == "/etc/gshadow"
            || normalized.starts_with("/proc/") && normalized.ends_with("/environ")
        {
            return "<SENSITIVE_PATH>".to_string();
        }
        if normalized.starts_with("/home/")
            || normalized.starts_with("/users/")
            || normalized == "/root"
            || normalized.starts_with("/root/")
            || normalized.starts_with("/var/home/")
        {
            return "<HOME>".to_string();
        }
        let allowed_system = [
            "/usr/bin/",
            "/bin/",
            "/usr/local/bin/",
            "/opt/homebrew/bin/",
            "/usr/sbin/",
            "/sbin/",
        ];
        if allowed_system
            .iter()
            .any(|prefix| normalized.starts_with(prefix))
        {
            return raw.to_string();
        }
    }

    "<ABS_PATH>".to_string()
}

static REDACTOR: OnceLock<Option<Redactor>> = OnceLock::new();

/// Deterministically redact secrets, credentials, and local absolute paths.
///
/// The function never returns the input unredacted: if the built-in rules
/// somehow fail to initialize, it returns `[redaction_unavailable]`.
pub fn redact_sensitive(input: &str) -> String {
    match REDACTOR.get_or_init(|| Redactor::try_new().ok()) {
        Some(redactor) => redactor.redact(input),
        None => REDACTED_UNAVAILABLE.to_string(),
    }
}

/// Build a redactor directly. Primarily useful for startup validation and
/// deterministic tests.
pub fn build_redactor() -> Result<impl Fn(&str) -> String, RedactionInitError> {
    let redactor = Redactor::try_new()?;
    Ok(move |input: &str| redactor.redact(input))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::tempdir;

    fn decode_json_string_layers(input: &str) -> String {
        let mut current = input.to_string();
        for _ in 0..4 {
            let Ok(decoded) = serde_json::from_str::<String>(&format!("\"{current}\"")) else {
                break;
            };
            if decoded == current {
                break;
            }
            current = decoded;
        }
        current
    }

    struct FixedClock;
    impl Clock for FixedClock {
        fn now_rfc3339(&self) -> String {
            "2026-12-19T00:00:00.000Z".into()
        }
    }

    struct FailingSink(AtomicUsize);
    impl LogSink for FailingSink {
        fn write_line(&self, _line: &str) -> Result<(), LogError> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Err(LogError::Unavailable)
        }
    }

    fn sample_pem() -> String {
        [
            "-----BEGIN ",
            "RSA ",
            "PRIVATE KEY-----\n",
            "c2FtcGxlLXNlY3JldC1ib2R5\n",
            "-----END ",
            "RSA ",
            "PRIVATE KEY-----",
        ]
        .concat()
    }

    fn sample_openai_key() -> String {
        ["sk", "-", "proj-", "0123456789abcdefghijklmnop"].concat()
    }

    #[test]
    fn authorization_bearer_and_api_key_are_redacted() {
        let openai = sample_openai_key();
        let input = format!(
            "Authorization: Bearer opaque-secret-123\napi_key={openai}\nurl?access_token=query-secret"
        );
        let redacted = redact_sensitive(&input);
        assert!(redacted.contains("Authorization: [REDACTED]"));
        assert!(!redacted.contains("opaque-secret-123"));
        assert!(!redacted.contains(&openai));
        assert!(redacted.contains("api_key=[REDACTED]"));
        assert!(!redacted.contains("query-secret"));
        assert!(redacted.contains("access_token=[REDACTED]"));
    }

    #[test]
    fn json_like_assignment_preserves_quotes_and_redacts_value() {
        let input =
            r#"{"apiKey": "super-secret-value", "clientSecret": 'another', "safe": "visible"}"#;
        let redacted = redact_sensitive(input);
        assert_eq!(
            redacted,
            r#"{"apiKey": "[REDACTED]", "clientSecret": '[REDACTED]', "safe": "visible"}"#
        );
    }

    #[test]
    fn escaped_json_sensitive_fields_are_redacted_in_direct_and_logger_calls() {
        let input = r#"{"outer":"{\"api_key\":\"escaped-secret\",\"safe\":\"visible\"}"}"#;
        let redacted = redact_sensitive(input);
        assert!(!redacted.contains("escaped-secret"), "{redacted}");
        assert!(redacted.contains("[REDACTED]"), "{redacted}");
        assert!(redacted.contains("visible"), "{redacted}");
        assert!(redacted.contains(r#"\"api_key\":"#), "{redacted}");
        assert!(redacted.contains(r#"\"safe\":\"visible\""#), "{redacted}");

        let sink = Arc::new(MemorySink::new());
        let logger = Logger::with_shared_sink(sink.clone());
        logger
            .emit(
                LogLevel::Warn,
                LogLayer::Ipc,
                "ipc.request",
                "corr-escaped",
                input,
            )
            .expect("emit escaped json");
        let lines = sink.lines().expect("lines");
        assert_eq!(lines.len(), 1);
        assert!(!lines[0].contains("escaped-secret"));
        let parsed: serde_json::Value = serde_json::from_str(&lines[0]).expect("valid jsonl");
        assert!(parsed["msg"]
            .as_str()
            .is_some_and(|msg| msg.contains("[REDACTED]") && msg.contains("visible")));

        let single =
            r#"{"outer":"{\"password\":\"single-secret\",\"client_secret\":\"other-secret\"}"}"#;
        let redacted_single = redact_sensitive(single);
        assert!(
            !redacted_single.contains("single-secret"),
            "{redacted_single}"
        );
        assert!(
            !redacted_single.contains("other-secret"),
            "{redacted_single}"
        );

        let auth = r#"{"outer":"{\"Authorization\":\"Bearer escaped-auth-secret\",\"ok\":1}"}"#;
        let redacted_auth = redact_sensitive(auth);
        assert!(
            !redacted_auth.contains("escaped-auth-secret"),
            "{redacted_auth}"
        );
        assert!(redacted_auth.contains(r#"\"Authorization\":\"[REDACTED]\""#));
        assert!(redacted_auth.contains(r#"\"ok\":1"#));
    }

    #[test]
    fn bearer_inside_authorization_or_plain_text_is_redacted() {
        let redacted = redact_sensitive("request failed: Bearer abc.def.ghi-123 returned 401");
        assert!(redacted.contains("Bearer [REDACTED]"));
        assert!(!redacted.contains("abc.def.ghi-123"));
    }

    #[test]
    fn common_secret_formats_are_redacted() {
        let fixtures = [
            [
                "eyJ",
                "hbGciOiJIUzI1NiJ9",
                ".",
                "eyJzdWIiOiJzYW1wbGUifQ",
                ".",
                "c2lnbmF0dXJlMTIzNDU",
            ]
            .concat(),
            ["gh", "p_", "0123456789abcdefghijklmnop"].concat(),
            ["github_", "pat_", "01ABCDEFGHIJKLMNOPQRSTUV"].concat(),
            ["AK", "IA", "0123456789ABCDEF"].concat(),
            ["AI", "za", "0123456789abcdefghijklmnopqrstuvwxy"].concat(),
            ["xox", "b-", "1234567890-abcdefghij"].concat(),
            ["npm", "_", "0123456789abcdefghijklmnop"].concat(),
            ["pypi", "-", "0123456789abcdefghijklmnop"].concat(),
            ["sk", "_", "live_", "0123456789abcdefghij"].concat(),
            ["gl", "pat-", "0123456789abcdefghij"].concat(),
        ];
        for secret in fixtures {
            let input = format!("detected credential {secret} in payload");
            let redacted = redact_sensitive(&input);
            assert!(
                !redacted.contains(&secret),
                "secret format survived redaction: {redacted}"
            );
            assert!(redacted.contains("[REDACTED_SECRET]"));
        }
    }

    #[test]
    fn complete_and_unterminated_pem_blocks_are_redacted() {
        let complete = sample_pem();
        let text = format!("before\n{complete}\nafter");
        let redacted = redact_sensitive(&text);
        assert!(redacted.contains("<REDACTED_PEM_PRIVATE_KEY>"));
        assert!(!redacted.contains("c2FtcGxlLXNlY3JldC1ib2R5"));
        assert!(!redacted.contains("PRIVATE KEY"));

        let truncated = [
            "prefix ",
            "-----BEGIN ",
            "OPENSSH ",
            "PRIVATE KEY-----\n",
            "unterminated-secret-body",
        ]
        .concat();
        let redacted_truncated = redact_sensitive(&truncated);
        assert!(redacted_truncated.contains("<REDACTED_PEM_PRIVATE_KEY>"));
        assert!(!redacted_truncated.contains("unterminated-secret-body"));
    }

    #[test]
    fn home_worktree_and_sensitive_paths_are_classified() {
        let home = ["C:", "\\", "Users", "\\", "sample", "\\", "project.txt"].concat();
        let worktree = [
            "/home/",
            "sample",
            "/orca/workspaces/",
            "sample/task/src/lib.rs",
        ]
        .concat();
        let ssh = ["/home/", "sample", "/.ssh/", "id_ed25519"].concat();
        let alt_home = ["D:", "/", "Users", "/", "sample", "/", "notes.md"].concat();
        let sensitive_system = [
            "C:", "\\", "Windows", "\\", "System32", "\\", "config", "\\", "SAM",
        ]
        .concat();

        assert_eq!(redact_sensitive(&format!("open {home}")), "open <HOME>");
        assert_eq!(
            redact_sensitive(&format!("open {worktree}")),
            "open <WORKTREE>"
        );
        assert_eq!(
            redact_sensitive(&format!("key {ssh}")),
            "key <SENSITIVE_PATH>"
        );
        assert_eq!(redact_sensitive(&format!("open {alt_home}")), "open <HOME>");
        assert_eq!(
            redact_sensitive(&format!("db {sensitive_system}")),
            "db <SENSITIVE_PATH>"
        );
        assert_eq!(
            redact_sensitive("read ~/Documents/private.txt"),
            "read <HOME>"
        );
    }

    #[test]
    fn multiline_unc_and_backslash_tilde_paths_are_redacted_and_urls_preserved() {
        let input = concat!(
            "first\nC:\\Users\\sample\\secret.txt\r\n",
            "second \\\\server\\share\\private.txt\n",
            "third ~\\Documents\\private.txt\n",
            "GET https://example.com/api/v1/items"
        );
        let redacted = redact_sensitive(input);
        assert!(!redacted.contains("C:\\Users\\sample"), "{redacted}");
        assert!(!redacted.contains("\\\\server\\share"), "{redacted}");
        assert!(!redacted.contains("Documents\\private.txt"), "{redacted}");
        assert!(redacted.contains("first\n<HOME>\r\n"), "{redacted}");
        assert!(redacted.contains("second <ABS_PATH>\n"), "{redacted}");
        assert!(redacted.contains("third <HOME>\n"), "{redacted}");
        assert!(
            redacted.contains("GET https://example.com/api/v1/items"),
            "{redacted}"
        );

        let nested_url = r#"{"outer":"GET https://example.com/api/v1/items?token=secret-value"}"#;
        let nested = redact_sensitive(nested_url);
        assert!(
            nested.contains("https://example.com/api/v1/items"),
            "{nested}"
        );
        assert!(!nested.contains("secret-value"), "{nested}");
    }

    #[test]
    fn logger_emit_redacts_multiline_paths_and_unc() {
        let sink = Arc::new(MemorySink::new());
        let logger = Logger::with_shared_sink(sink.clone());
        let message = "line1\nC:\\Users\\sample\\private.txt\r\nnext \\\\server\\share\\secret.txt\nhome ~/private.txt";
        logger
            .emit(
                LogLevel::Info,
                LogLayer::Proc,
                "proc.run",
                "corr-path",
                message,
            )
            .expect("emit multiline");
        let lines = sink.lines().expect("lines");
        assert_eq!(lines.len(), 1);
        assert!(!lines[0].contains("C:\\\\Users\\\\sample"));
        assert!(!lines[0].contains("\\\\\\\\server\\\\share"));
        assert!(!lines[0].contains("private.txt"));
        assert!(lines[0].contains("<HOME>"));
        assert!(lines[0].contains("<ABS_PATH>"));
        let parsed: serde_json::Value = serde_json::from_str(&lines[0]).expect("valid jsonl");
        assert_eq!(
            parsed["msg"].as_str(),
            Some("line1\n<HOME>\r\nnext <ABS_PATH>\nhome <HOME>")
        );

        let nested_logger = Logger::with_shared_sink(sink.clone());
        let nested_message =
            r#"{"error":"first\nC:\\Users\\sample\\secret.txt\n\\\\server\\share\\private.txt"}"#;
        nested_logger
            .emit(
                LogLevel::Warn,
                LogLayer::Proc,
                "proc.escaped",
                "corr-escaped-path",
                nested_message,
            )
            .expect("emit escaped paths");
        let lines = sink.lines().expect("lines");
        assert_eq!(lines.len(), 2);
        assert!(!lines[1].contains("Users"), "{lines:?}");
        assert!(!lines[1].contains("server"), "{lines:?}");
        let parsed: serde_json::Value = serde_json::from_str(&lines[1]).expect("valid jsonl");
        let msg = parsed["msg"].as_str().expect("msg");
        assert!(!msg.contains("Users"), "{msg}");
        assert!(!msg.contains("server"), "{msg}");
        assert!(
            msg.contains("<HOME>") || msg.contains("<ABS_PATH>"),
            "{msg}"
        );
        assert!(msg.contains("first"), "{msg}");
        let decoded = decode_json_string_layers(msg);
        assert!(!decoded.contains("sample"), "{decoded}");
        assert!(!decoded.contains("share"), "{decoded}");
        assert!(
            decoded.contains("<HOME>") || decoded.contains("<ABS_PATH>"),
            "{decoded}"
        );
    }

    #[test]
    fn direct_sink_calls_redact_and_reject_multiline_input() {
        let memory = MemorySink::new();
        memory
            .write_line(
                r#"{"api_key":"direct-memory-secret","url":"https://example.com/api/v1/items"}"#,
            )
            .expect("write memory");
        let lines = memory.lines().expect("lines");
        assert_eq!(lines.len(), 1);
        assert!(!lines[0].contains("direct-memory-secret"));
        assert!(lines[0].contains("[REDACTED]"));
        assert!(lines[0].contains("https://example.com/api/v1/items"));
        assert!(matches!(
            memory.write_line("one\ntwo"),
            Err(LogError::Serialization)
        ));

        let directory = tempdir().expect("tempdir");
        let sink = JsonlFileSink::new(directory.path()).expect("sink");
        sink.write_line(r#"{"client_secret":"direct-file-secret"}"#)
            .expect("write file");
        let content = fs::read_to_string(directory.path().join("desktop.log")).expect("read");
        assert!(!content.contains("direct-file-secret"));
        assert!(content.contains("[REDACTED]"));
        assert!(matches!(
            sink.write_line("one\ntwo"),
            Err(LogError::Serialization)
        ));
    }

    #[test]
    fn system_paths_are_preserved_while_other_absolute_paths_are_masked() {
        let system = ["C:", "\\", "Windows", "\\", "System32", "\\", "cmd.exe"].concat();
        assert_eq!(
            redact_sensitive(&format!("exec {system}")),
            format!("exec {system}")
        );
        let posix_system = ["/usr/", "bin", "/node"].concat();
        assert_eq!(
            redact_sensitive(&format!("exec {posix_system}")),
            format!("exec {posix_system}")
        );
        let tmp = ["/tmp/", "custom-build/", "artifact.bin"].concat();
        assert_eq!(redact_sensitive(&format!("read {tmp}")), "read <ABS_PATH>");
        let other_drive = ["E:", "\\", "private-build", "\\", "out.bin"].concat();
        assert_eq!(
            redact_sensitive(&format!("read {other_drive}")),
            "read <ABS_PATH>"
        );
        let spaced_home = ["C:", "\\", "Users", "\\", "sample user", "\\", "notes.txt"].concat();
        assert_eq!(
            redact_sensitive(&format!("open {spaced_home} then continue")),
            "open <HOME> then continue"
        );
        let spaced_worktree = [
            "/home/",
            "sample/",
            "orca/",
            "worktrees/",
            "my task/",
            "src/lib.rs",
        ]
        .concat();
        assert_eq!(
            redact_sensitive(&format!("open {spaced_worktree} completed")),
            "open <WORKTREE> completed"
        );
        let quoted_spaced = ["D:", "\\", "Users", "\\", "sample user", "\\", "vault"].concat();
        assert_eq!(
            redact_sensitive(&format!("path=\"{quoted_spaced}\"")),
            "path=\"<HOME>\""
        );
        assert_eq!(
            redact_sensitive("exec /usr/bin/node --version"),
            "exec /usr/bin/node --version"
        );
    }

    #[test]
    fn emails_are_redacted_and_non_sensitive_prose_is_preserved() {
        let redacted = redact_sensitive("notify alice@example.invalid about token_count=5");
        assert_eq!(redacted, "notify [REDACTED_EMAIL] about token_count=5");
        assert_eq!(
            redact_sensitive("tokenization complete; secret_name=public; max_tokens=1024"),
            "tokenization complete; secret_name=public; max_tokens=1024"
        );
    }

    #[test]
    fn redaction_is_deterministic_and_idempotent() {
        let input = format!(
            "Authorization: Bearer secret-value api_key={} open /home/sample/worktrees/task/file",
            sample_openai_key()
        );
        let first = redact_sensitive(&input);
        let second = redact_sensitive(&input);
        let third = redact_sensitive(&first);
        assert_eq!(first, second);
        assert_eq!(first, third);
    }

    #[test]
    fn record_redacts_every_string_field_and_debug_is_safe() {
        let secret = "super-secret-field-value";
        let record = LogRecord::at(
            "2026-12-19T00:00:00.000Z",
            LogLevel::Info,
            LogLayer::Proc,
            &format!("op?token={secret}"),
            "corr-1",
            &format!("failed Authorization: Bearer {secret}"),
        )
        .with_factory_id(&format!("factory api_key={secret}"))
        .with_project_id(&format!("project password={secret}"))
        .with_run_id(&format!("run secret={secret}"))
        .with_code(&format!("code token={secret}"))
        .with_duration_ms(42);

        let json = serde_json::to_string(&record).expect("serialize redacted record");
        let debug = format!("{record:?}");
        assert!(!json.contains(secret));
        assert!(!debug.contains(secret));
        assert!(json.contains("[REDACTED]"));
    }

    #[test]
    fn logger_emits_structured_jsonl_with_injected_clock() {
        let sink = Arc::new(MemorySink::new());
        let logger = Logger::with_shared_sink(sink.clone());
        assert!(logger
            .emit(
                LogLevel::Info,
                LogLayer::Proxy,
                "proxy.request",
                "corr-1",
                "Authorization: Bearer raw-secret"
            )
            .is_ok());
        let lines = sink.lines().expect("read lines");
        assert_eq!(lines.len(), 1);
        assert!(!lines[0].contains("raw-secret"));
        let value: serde_json::Value = serde_json::from_str(&lines[0]).expect("valid json");
        assert_eq!(value["level"], "info");
        assert_eq!(value["layer"], "proxy");
        assert_eq!(value["op"], "proxy.request");
        assert_eq!(value["correlationId"], "corr-1");
        assert_eq!(value["msg"], "Authorization: [REDACTED]");
        assert!(value["ts"].as_str().is_some_and(|ts| ts.ends_with('Z')));
    }

    #[test]
    fn fixed_clock_logger_emits_exact_timestamp() {
        let sink = Arc::new(MemorySink::new());
        let clock_logger = Logger::with_clock(sink.clone(), Arc::new(FixedClock));
        clock_logger
            .emit(LogLevel::Debug, LogLayer::Ui, "paint", "c-2", "ok")
            .expect("emit");
        let line = &sink.lines().expect("lines")[0];
        let value: serde_json::Value = serde_json::from_str(line).expect("json");
        assert_eq!(value["ts"], "2026-12-19T00:00:00.000Z");
    }

    #[test]
    fn file_sink_rotates_respects_file_limit_and_reports_safe_error() {
        let directory = tempdir().expect("tempdir");
        let sink = JsonlFileSink::with_limits(directory.path(), 90, 3, 270).expect("sink");
        let records = [
            r#"{"msg":"first-record-0000000000000000000000000000000000000000000000"}"#,
            r#"{"msg":"second-record-000000000000000000000000000000000000000000000"}"#,
            r#"{"msg":"third-record-0000000000000000000000000000000000000000000000"}"#,
            r#"{"msg":"fourth-record-000000000000000000000000000000000000000000000"}"#,
        ];
        for record in records {
            sink.write_line(record).expect("write record");
        }
        assert!(directory.path().join("desktop.log").is_file());
        assert!(directory.path().join("desktop.1.log").is_file());
        assert!(directory.path().join("desktop.2.log").is_file());
        assert!(!directory.path().join("desktop.3.log").exists());
        let smallest = JsonlFileSink::with_limits(directory.path(), 10, 1, 10).expect("small");
        let secret = "raw-secret-value";
        let error = smallest
            .write_line(&format!("{{\"msg\":\"Authorization: Bearer {secret}\"}}"))
            .expect_err("too large");
        assert!(matches!(error, LogError::RecordTooLarge));
        let rendered = format!("{error:?} {error}");
        assert!(!rendered.contains(secret));
        assert!(!rendered.contains(&directory.path().display().to_string()));
    }

    #[test]
    fn file_sink_rejects_zero_limits() {
        let directory = tempdir().expect("tempdir");
        assert!(matches!(
            JsonlFileSink::with_limits(directory.path(), 0, 1, 10),
            Err(LogError::InvalidLimits)
        ));
        assert!(matches!(
            JsonlFileSink::with_limits(directory.path(), 10, 0, 10),
            Err(LogError::InvalidLimits)
        ));
        assert!(matches!(
            JsonlFileSink::with_limits(directory.path(), 10, 1, 9),
            Err(LogError::InvalidLimits)
        ));
    }

    #[test]
    fn failing_sink_error_never_contains_secret_or_path() {
        let sink = FailingSink(AtomicUsize::new(0));
        let logger = Logger::new(sink);
        let secret = "never-log-this-secret";
        let error = logger
            .emit(
                LogLevel::Error,
                LogLayer::Proc,
                "spawn",
                "c-9",
                &format!("Authorization: Bearer {secret} path /home/sample/private"),
            )
            .expect_err("sink fails");
        let rendered = format!("{error:?} {error}");
        assert!(!rendered.contains(secret));
        assert!(!rendered.contains("/home/sample"));
        assert!(!rendered.contains("private"));
    }

    #[test]
    fn max_total_limit_prunes_oldest_archives() {
        let directory = tempdir().expect("tempdir");
        let sink = JsonlFileSink::with_limits(directory.path(), 80, 4, 160).expect("sink");
        for index in 0..5 {
            let line =
                format!(r#"{{"msg":"record-{index}-000000000000000000000000000000000000000000"}}"#);
            sink.write_line(&line).expect("write");
        }
        let files: Vec<_> = fs::read_dir(directory.path())
            .expect("read dir")
            .filter_map(Result::ok)
            .filter_map(|entry| entry.metadata().ok().map(|meta| meta.len()))
            .collect();
        assert!(files.iter().sum::<u64>() <= 160);
        assert!(!directory.path().join("desktop.3.log").exists());
    }
}
