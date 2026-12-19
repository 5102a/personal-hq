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

const MAX_REDACTION_DEPTH: usize = 6;

struct Redactor {
    pem: Regex,
    file_uri: Regex,
    url_credentials: Regex,
    sensitive_field_exact: Regex,
    cli_flag_name_exact: Regex,
    digest_auth: Regex,
    secret_patterns: Vec<Regex>,
    email: Regex,
}

const SENSITIVE_FIELDS: &str = r"(?:proxy[-_]?)?authorization|(?:set[-_]?)?cookie|(?:[a-z0-9]+[-_])*(?:api[-_]?key|access[-_]?key|secret[-_]?key|private[-_]?key|account[-_]?key|encryption[-_]?key|master[-_]?key|shared[-_]?access[-_]?key|client[-_]?secret|webhook[-_]?secret|signing[-_]?secret|auth[-_]?token|access[-_]?token|refresh[-_]?token|session[-_]?token|id[-_]?token|bearer[-_]?token|token|secret|password|passwd|passphrase|credential|credentials|connection[-_]?string)";

const CLI_SENSITIVE_FLAGS: &str = r"api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|session[-_]?token|token|password|passwd|passphrase|secret|client[-_]?secret|authorization|bearer[-_]?token";

fn compile(pattern: &str) -> Result<Regex, RedactionInitError> {
    Regex::new(pattern).map_err(|_| RedactionInitError)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SensitiveKeyKind {
    None,
    Header,
    Field,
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
            url_credentials: compile(
                r#"(?i)\b([a-z][a-z0-9+.-]{1,15}://)(?:[^\s/?#"'<>\\,;){}]+|[^\s/?#"'<>\\,;){}:]*:[^\s/?#"'<>\\{\[\]]+)@"#,
            )?,
            sensitive_field_exact: compile(&format!(r"(?i)^(?:{SENSITIVE_FIELDS})$"))?,
            cli_flag_name_exact: compile(&format!(r"(?i)^(?:{CLI_SENSITIVE_FLAGS})$"))?,
            digest_auth: compile(
                r#"(?i)^(digest\s+)(?:[a-z0-9_-]+\s*=\s*(?:"(?:\\.|[^"\r\n])*"|[^\s,;\r\n}]+)\s*,\s*)*(?:response|cnonce|nonce)\s*=\s*(?:"(?:\\.|[^"\r\n])*"|[^\s,;\r\n}]+)(?:\s*,\s*[a-z0-9_-]+\s*=\s*(?:"(?:\\.|[^"\r\n])*"|[^\s,;\r\n}]+))*"#,
            )?,
            secret_patterns,
            email: compile(r"(?i)\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")?,
        })
    }

    fn redact(&self, input: &str) -> String {
        if input.is_empty() {
            return String::new();
        }
        self.redact_at_depth(input, 0)
    }

    fn redact_at_depth(&self, input: &str, depth: usize) -> String {
        if input.is_empty() {
            return String::new();
        }
        // Bare escaped-JSON layer (e.g. `{\"Authorization\":\"...\"}` after
        // unwrapping an outer JSON string): peel one escaping layer before
        // Phase 1 so standalone Bearer/Digest rules cannot consume backslashes
        // from closing escaped quotes.
        if depth < MAX_REDACTION_DEPTH && looks_like_bare_escaped_layer(input) {
            let decoded = decode_json_string_content(input, false);
            if decoded != input {
                let redacted = self.redact_at_depth(&decoded, depth + 1);
                if redacted != decoded {
                    let mut escaped = escape_json_string_content(&redacted, '"');
                    if contains_raw_backslash_path(&escaped) {
                        let raw_redacted = redact_absolute_and_tilde_paths(&escaped);
                        if raw_redacted != escaped {
                            escaped = raw_redacted;
                        }
                    }
                    return escaped;
                }
            }
        }
        // Phase 1: Quote-aware structured redaction (headers, sensitive
        // key-value assignments including Unicode-escaped keys, CLI flags, and
        // Bearer tokens). Non-key quoted literals (including unclosed truncated
        // ones while recursion depth remains) are skipped verbatim here so
        // escaped JSON inside them is never corrupted before decoding.
        let after_structured = self.redact_structured_constructs(input, depth);

        // Phase 2: Segment into quoted string literals vs plain-text gaps.
        // Quoted literals are recursively decoded/redacted/re-escaped up to
        // MAX_REDACTION_DEPTH; plain-text gaps handle bare escaped-JSON layers
        // and text-level rules (PEM, file URIs, URL userinfo, Digest, secrets,
        // absolute/UNC/tilde paths, and emails).
        self.redact_segments(&after_structured, depth)
    }

    fn classify_key(&self, decoded_key: &str) -> SensitiveKeyKind {
        let trimmed = decoded_key.trim();
        if trimmed.is_empty() {
            return SensitiveKeyKind::None;
        }
        if is_header_key(trimmed) {
            return SensitiveKeyKind::Header;
        }
        if self.sensitive_field_exact.is_match(trimmed) {
            return SensitiveKeyKind::Field;
        }
        SensitiveKeyKind::None
    }

    fn redact_structured_constructs(&self, input: &str, depth: usize) -> String {
        let characters: Vec<char> = input.chars().collect();
        let mut output = String::with_capacity(input.len());
        let mut index = 0;

        while index < characters.len() {
            let character = characters[index];

            // Quoted string: either a quoted key (`"api\u005fkey": ...`) or an
            // opaque literal skipped here for Phase 2 recursion.
            if is_opening_quote(&characters, index) {
                if let Some(closing) = find_closing_quote(&characters, index, character) {
                    if let Some((value_start, sep_char)) =
                        scan_assignment_separator(&characters, closing + 1)
                    {
                        let raw_key: String = characters[index + 1..closing].iter().collect();
                        let decoded_key = decode_json_string_content(&raw_key, character == '\'');
                        let kind = self.classify_key(&decoded_key);
                        if kind != SensitiveKeyKind::None {
                            output.extend(characters[index..value_start].iter());
                            index = self.redact_value_into(
                                &characters,
                                value_start,
                                kind,
                                true,
                                sep_char,
                                &mut output,
                            );
                            continue;
                        }
                    }
                    // Not a sensitive key: copy the entire quoted literal
                    // verbatim so Phase 2 can decode and redact it safely.
                    output.extend(characters[index..=closing].iter());
                    index = closing + 1;
                    continue;
                } else if depth < MAX_REDACTION_DEPTH {
                    // Unclosed quote (e.g. truncated escaped JSON): hand the
                    // tail verbatim to Phase 2 so escape decoding runs cleanly.
                    output.extend(characters[index..].iter());
                    break;
                }
            }

            // CLI flags (`--token=...`, `--api-key "..."`, `-password ...`).
            if character == '-' && is_cli_flag_boundary(&characters, index) {
                if let Some(value_start) = self.match_cli_flag_prefix(&characters, index) {
                    output.extend(characters[index..value_start].iter());
                    index = self.redact_value_into(
                        &characters,
                        value_start,
                        SensitiveKeyKind::Field,
                        false,
                        '=',
                        &mut output,
                    );
                    continue;
                }
            }

            // Standalone `Bearer <token>` outside quoted literals.
            if (character == 'b' || character == 'B') && is_word_boundary_before(&characters, index)
            {
                if let Some(value_start) = match_bearer_prefix(&characters, index) {
                    output.extend(characters[index..value_start].iter());
                    index = redact_bearer_value_into(&characters, value_start, &mut output);
                    continue;
                }
            }

            // Standalone HTTP `Digest ...` parameter lists outside quoted literals.
            if (character == 'd' || character == 'D') && is_word_boundary_before(&characters, index)
            {
                if let Some((prefix_len, total_len)) = self.match_digest_auth(&characters, index) {
                    output.extend(characters[index..index + prefix_len].iter());
                    output.push_str("[REDACTED]");
                    index += total_len;
                    continue;
                }
            }

            // Unquoted key (`Authorization: ...`, `api_key=...`, `Set-Cookie: ...`).
            if is_unquoted_key_start(&characters, index) {
                if let Some((key_end, decoded_key)) = scan_unquoted_key(&characters, index) {
                    let kind = self.classify_key(&decoded_key);
                    if kind != SensitiveKeyKind::None {
                        if let Some((value_start, sep_char)) =
                            scan_assignment_separator(&characters, key_end)
                        {
                            // Preserve URL userinfo (`scheme://token:pass@host`) for
                            // `url_credentials` so the host and path remain intact.
                            if !(sep_char == ':'
                                && is_inside_url_userinfo(&characters, index, value_start))
                            {
                                output.extend(characters[index..value_start].iter());
                                index = self.redact_value_into(
                                    &characters,
                                    value_start,
                                    kind,
                                    false,
                                    sep_char,
                                    &mut output,
                                );
                                continue;
                            }
                        }
                    }
                    output.extend(characters[index..key_end].iter());
                    index = key_end;
                    continue;
                }
            }

            output.push(character);
            index += 1;
        }

        output
    }

    fn match_digest_auth(&self, characters: &[char], start: usize) -> Option<(usize, usize)> {
        const DIGEST: [char; 6] = ['d', 'i', 'g', 'e', 's', 't'];
        if start + DIGEST.len() >= characters.len() {
            return None;
        }
        for (offset, expected) in DIGEST.iter().enumerate() {
            if characters[start + offset].to_ascii_lowercase() != *expected {
                return None;
            }
        }
        if !matches!(characters[start + DIGEST.len()], ' ' | '\t') {
            return None;
        }
        let mut line_end = start + DIGEST.len();
        while line_end < characters.len() && !matches!(characters[line_end], '\r' | '\n') {
            line_end += 1;
        }
        let line_slice: String = characters[start..line_end].iter().collect();
        let captures = self.digest_auth.captures(&line_slice)?;
        let full = captures.get(0)?;
        let prefix = captures.get(1)?;
        Some((
            prefix.as_str().chars().count(),
            full.as_str().chars().count(),
        ))
    }

    fn match_cli_flag_prefix(&self, characters: &[char], start: usize) -> Option<usize> {
        let mut cursor = start;
        if cursor >= characters.len() || characters[cursor] != '-' {
            return None;
        }
        cursor += 1;
        if cursor < characters.len() && characters[cursor] == '-' {
            cursor += 1;
        }
        let name_start = cursor;
        while cursor < characters.len()
            && (characters[cursor].is_ascii_alphanumeric()
                || matches!(characters[cursor], '-' | '_'))
        {
            cursor += 1;
        }
        if cursor == name_start {
            return None;
        }
        let name: String = characters[name_start..cursor].iter().collect();
        if !self.cli_flag_name_exact.is_match(&name) {
            return None;
        }
        if cursor >= characters.len() {
            return None;
        }
        if characters[cursor] == '=' {
            Some(cursor + 1)
        } else if characters[cursor] == ' ' || characters[cursor] == '\t' {
            while cursor < characters.len()
                && (characters[cursor] == ' ' || characters[cursor] == '\t')
            {
                cursor += 1;
            }
            if cursor < characters.len() && !matches!(characters[cursor], '\r' | '\n') {
                Some(cursor)
            } else {
                None
            }
        } else {
            None
        }
    }

    fn redact_value_into(
        &self,
        characters: &[char],
        value_start: usize,
        kind: SensitiveKeyKind,
        key_was_quoted: bool,
        sep_char: char,
        output: &mut String,
    ) -> usize {
        if value_start >= characters.len() {
            return value_start;
        }
        let first = characters[value_start];
        if first == '"' || first == '\'' {
            let closing = find_closing_quote(characters, value_start, first);
            if kind == SensitiveKeyKind::Header && !key_was_quoted && sep_char == ':' {
                if let Some(close_idx) = closing {
                    if unquoted_header_continues_after_quote(characters, close_idx + 1) {
                        let end = scan_unquoted_header_end(characters, value_start);
                        output.push_str("[REDACTED]");
                        return end;
                    }
                }
            }
            output.push(first);
            output.push_str("[REDACTED]");
            return match closing {
                Some(close_idx) => {
                    output.push(first);
                    close_idx + 1
                }
                None => characters.len(),
            };
        }

        if kind == SensitiveKeyKind::Header {
            let end = scan_unquoted_header_end(characters, value_start);
            if end == value_start {
                return value_start;
            }
            output.push_str("[REDACTED]");
            return end;
        }

        // Sensitive field with an unquoted value: preserve JSON object/array
        // openings so nested fields are redacted recursively without breaking
        // syntax, while still keeping `[REDACTED]` idempotent.
        if first == '{' {
            return value_start;
        }
        if first == '[' {
            const REDACTED_CHARS: [char; 10] = ['[', 'R', 'E', 'D', 'A', 'C', 'T', 'E', 'D', ']'];
            if characters[value_start..].starts_with(&REDACTED_CHARS) {
                let end = scan_unquoted_field_end(characters, value_start + REDACTED_CHARS.len());
                output.push_str("[REDACTED]");
                return end;
            }
            return value_start;
        }

        if let Some((_, total_len)) = self.match_digest_auth(characters, value_start) {
            output.push_str("[REDACTED]");
            return value_start + total_len;
        }
        if let Some(token_start) = match_auth_scheme_prefix(characters, value_start) {
            let mut discarded = String::new();
            let end = redact_bearer_value_into(characters, token_start, &mut discarded);
            if end > token_start {
                output.push_str("[REDACTED]");
                return end;
            }
        }

        let end = scan_unquoted_field_end(characters, value_start);
        if end == value_start {
            return value_start;
        }
        output.push_str("[REDACTED]");
        end
    }

    fn redact_segments(&self, input: &str, depth: usize) -> String {
        let characters: Vec<char> = input.chars().collect();
        let mut output = String::with_capacity(input.len());
        let mut plain_start = 0;
        let mut index = 0;

        while index < characters.len() {
            let quote = characters[index];
            if is_opening_quote(&characters, index) {
                if let Some(closing) = find_closing_quote(&characters, index, quote) {
                    if plain_start < index {
                        let plain: String = characters[plain_start..index].iter().collect();
                        output.push_str(&self.redact_plain_segment(&plain, depth));
                    }
                    let raw_inner: String = characters[index + 1..closing].iter().collect();
                    let rendered = self.redact_quoted_literal(&raw_inner, quote, depth);
                    output.push(quote);
                    output.push_str(&rendered);
                    output.push(quote);
                    index = closing + 1;
                    plain_start = index;
                    continue;
                }
                if plain_start < index {
                    let plain: String = characters[plain_start..index].iter().collect();
                    output.push_str(&self.redact_plain_segment(&plain, depth));
                }
                let raw_inner: String = characters[index + 1..].iter().collect();
                let rendered = self.redact_quoted_literal(&raw_inner, quote, depth);
                output.push(quote);
                output.push_str(&rendered);
                plain_start = characters.len();
                break;
            }
            index += 1;
        }

        if plain_start < characters.len() {
            let plain: String = characters[plain_start..].iter().collect();
            output.push_str(&self.redact_plain_segment(&plain, depth));
        }

        output
    }

    fn redact_quoted_literal(&self, raw_inner: &str, quote: char, depth: usize) -> String {
        if raw_inner.is_empty() || is_redaction_placeholder(raw_inner) {
            return raw_inner.to_string();
        }
        if depth >= MAX_REDACTION_DEPTH {
            return self.redact_text_rules(raw_inner);
        }

        let has_backslash = raw_inner.contains('\\');
        let has_raw_path = has_backslash && contains_raw_backslash_path(raw_inner);
        let has_escaped_quote = has_backslash
            && (contains_escaped_quote(raw_inner, '"')
                || (quote == '\'' && contains_escaped_quote(raw_inner, '\'')));
        let has_unicode = has_backslash && contains_unicode_escape(raw_inner);
        let has_escaped_url_slashes = has_backslash && raw_inner.contains(":\\/\\/");
        let should_decode_escapes = if !has_backslash {
            false
        } else if quote == '"' {
            has_escaped_quote
                || has_unicode
                || has_escaped_url_slashes
                || (!has_raw_path && is_valid_json_string_content(raw_inner))
        } else {
            has_escaped_quote || has_unicode || has_escaped_url_slashes
        };

        if should_decode_escapes {
            let decoded = decode_json_string_content(raw_inner, quote == '\'');
            let redacted = self.redact_at_depth(&decoded, depth + 1);
            let mut result = if redacted == decoded {
                raw_inner.to_string()
            } else {
                escape_json_string_content(&redacted, quote)
            };
            if contains_raw_backslash_path(&result) {
                let raw_redacted = redact_absolute_and_tilde_paths(&result);
                if raw_redacted != result {
                    result = raw_redacted;
                }
            }
            return result;
        }

        let redacted = self.redact_at_depth(raw_inner, depth + 1);
        if redacted == raw_inner {
            raw_inner.to_string()
        } else {
            redacted
        }
    }

    fn redact_plain_segment(&self, segment: &str, depth: usize) -> String {
        if segment.is_empty() {
            return String::new();
        }
        // Bare escaped-JSON layer (e.g. `{\"api_key\":\"double-secret\"}`
        // after unwrapping an outer JSON string): peel one layer of escaping,
        // redact recursively, and re-escape if modified.
        if depth < MAX_REDACTION_DEPTH && looks_like_bare_escaped_layer(segment) {
            let decoded = decode_json_string_content(segment, false);
            if decoded != segment {
                let redacted = self.redact_at_depth(&decoded, depth + 1);
                if redacted != decoded {
                    return escape_json_string_content(&redacted, '"');
                }
            }
        }
        self.redact_text_rules(segment)
    }

    fn redact_text_rules(&self, input: &str) -> String {
        let mut output = self
            .pem
            .replace_all(input, "<REDACTED_PEM_PRIVATE_KEY>")
            .into_owned();
        output = self.redact_file_uris(&output);
        output = self
            .url_credentials
            .replace_all(&output, "${1}[REDACTED]@")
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

fn is_header_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "authorization"
            | "proxy-authorization"
            | "proxy_authorization"
            | "cookie"
            | "set-cookie"
            | "set_cookie"
    )
}

fn is_redaction_placeholder(value: &str) -> bool {
    matches!(
        value,
        "[REDACTED]"
            | "[REDACTED_SECRET]"
            | "[REDACTED_EMAIL]"
            | "<HOME>"
            | "<WORKTREE>"
            | "<ABS_PATH>"
            | "<SENSITIVE_PATH>"
            | "<REDACTED_PEM_PRIVATE_KEY>"
    )
}

fn is_opening_quote(characters: &[char], index: usize) -> bool {
    let quote = characters[index];
    if (quote != '"' && quote != '\'') || is_escaped_at(characters, index) {
        return false;
    }
    if quote == '\'' && index > 0 && characters[index - 1].is_ascii_alphanumeric() {
        return false;
    }
    true
}

fn is_word_boundary_before(characters: &[char], index: usize) -> bool {
    index == 0 || !(characters[index - 1].is_ascii_alphanumeric() || characters[index - 1] == '_')
}

fn is_cli_flag_boundary(characters: &[char], index: usize) -> bool {
    index == 0
        || characters[index - 1].is_whitespace()
        || matches!(characters[index - 1], '(' | '[' | '{' | ',' | ':' | ';')
}

fn is_unquoted_key_start(characters: &[char], index: usize) -> bool {
    let character = characters[index];
    if !(character.is_ascii_alphabetic()
        || (character == '\\' && index + 5 < characters.len() && characters[index + 1] == 'u'))
    {
        return false;
    }
    index == 0
        || !(characters[index - 1].is_ascii_alphanumeric()
            || matches!(characters[index - 1], '_' | '-'))
}

fn scan_unquoted_key(characters: &[char], start: usize) -> Option<(usize, String)> {
    let mut cursor = start;
    let mut raw = String::new();
    while cursor < characters.len() {
        let character = characters[cursor];
        if character.is_ascii_alphanumeric() || matches!(character, '_' | '-') {
            raw.push(character);
            cursor += 1;
            continue;
        }
        if character == '\\'
            && cursor + 5 < characters.len()
            && characters[cursor + 1] == 'u'
            && characters[cursor + 2..cursor + 6]
                .iter()
                .all(|digit| digit.is_ascii_hexdigit())
        {
            raw.extend(characters[cursor..cursor + 6].iter());
            cursor += 6;
            continue;
        }
        break;
    }
    if cursor == start {
        return None;
    }
    let decoded = if raw.contains('\\') {
        decode_json_string_content(&raw, false)
    } else {
        raw
    };
    Some((cursor, decoded))
}

fn scan_assignment_separator(characters: &[char], start: usize) -> Option<(usize, char)> {
    let mut cursor = start;
    while cursor < characters.len() && (characters[cursor] == ' ' || characters[cursor] == '\t') {
        cursor += 1;
    }
    if cursor >= characters.len() {
        return None;
    }
    let sep = characters[cursor];
    if sep != ':' && sep != '=' {
        return None;
    }
    // Reject `://` so URL schemes like `secret://...` are not misread as assignments.
    if sep == ':'
        && cursor + 2 < characters.len()
        && characters[cursor + 1] == '/'
        && characters[cursor + 2] == '/'
    {
        return None;
    }
    cursor += 1;
    while cursor < characters.len() && (characters[cursor] == ' ' || characters[cursor] == '\t') {
        cursor += 1;
    }
    Some((cursor, sep))
}

fn is_inside_url_userinfo(characters: &[char], key_start: usize, value_start: usize) -> bool {
    if key_start < 3
        || characters[key_start - 3] != ':'
        || characters[key_start - 2] != '/'
        || characters[key_start - 1] != '/'
    {
        return false;
    }
    let mut cursor = value_start;
    while cursor < characters.len() {
        let character = characters[cursor];
        if character == '@' {
            return true;
        }
        if character.is_whitespace()
            || matches!(
                character,
                '/' | '?' | '#' | '"' | '\'' | '<' | '>' | '\\' | '{' | '[' | ']'
            )
        {
            return false;
        }
        cursor += 1;
    }
    false
}

fn match_bearer_prefix(characters: &[char], start: usize) -> Option<usize> {
    const BEARER: [char; 6] = ['b', 'e', 'a', 'r', 'e', 'r'];
    if start + BEARER.len() >= characters.len() {
        return None;
    }
    for (offset, expected) in BEARER.iter().enumerate() {
        if characters[start + offset].to_ascii_lowercase() != *expected {
            return None;
        }
    }
    let mut cursor = start + BEARER.len();
    if cursor >= characters.len() || !(characters[cursor] == ' ' || characters[cursor] == '\t') {
        return None;
    }
    while cursor < characters.len() && (characters[cursor] == ' ' || characters[cursor] == '\t') {
        cursor += 1;
    }
    if cursor >= characters.len() || matches!(characters[cursor], '\r' | '\n') {
        return None;
    }
    Some(cursor)
}

fn match_auth_scheme_prefix(characters: &[char], start: usize) -> Option<usize> {
    const SCHEMES: [&[char]; 2] = [&['b', 'e', 'a', 'r', 'e', 'r'], &['b', 'a', 's', 'i', 'c']];
    for scheme in SCHEMES {
        if start + scheme.len() >= characters.len() {
            continue;
        }
        if !scheme
            .iter()
            .enumerate()
            .all(|(offset, expected)| characters[start + offset].to_ascii_lowercase() == *expected)
        {
            continue;
        }
        let mut cursor = start + scheme.len();
        if cursor >= characters.len() || !(characters[cursor] == ' ' || characters[cursor] == '\t')
        {
            continue;
        }
        while cursor < characters.len() && (characters[cursor] == ' ' || characters[cursor] == '\t')
        {
            cursor += 1;
        }
        if cursor >= characters.len() || matches!(characters[cursor], '\r' | '\n') {
            return None;
        }
        // Do not swallow a subsequent `--flag` if no credential followed the scheme word.
        if cursor + 1 < characters.len()
            && characters[cursor] == '-'
            && characters[cursor + 1] == '-'
        {
            return None;
        }
        return Some(cursor);
    }
    None
}

fn redact_bearer_value_into(characters: &[char], value_start: usize, output: &mut String) -> usize {
    let first = characters[value_start];
    if first == '"' || first == '\'' {
        output.push(first);
        output.push_str("[REDACTED]");
        return match find_closing_quote(characters, value_start, first) {
            Some(close_idx) => {
                output.push(first);
                close_idx + 1
            }
            None => characters.len(),
        };
    }
    const REDACTED_CHARS: [char; 10] = ['[', 'R', 'E', 'D', 'A', 'C', 'T', 'E', 'D', ']'];
    if characters[value_start..].starts_with(&REDACTED_CHARS) {
        let mut end = value_start + REDACTED_CHARS.len();
        while end < characters.len()
            && !characters[end].is_whitespace()
            && !matches!(characters[end], '"' | '\'' | '[' | ']' | '{' | '}')
        {
            if characters[end] == '\\'
                && end + 1 < characters.len()
                && matches!(characters[end + 1], '"' | '\'')
            {
                break;
            }
            end += 1;
        }
        output.push_str("[REDACTED]");
        return end;
    }
    let mut end = value_start;
    while end < characters.len()
        && !characters[end].is_whitespace()
        && !matches!(characters[end], '"' | '\'' | '[' | ']' | '{' | '}')
    {
        if characters[end] == '\\'
            && end + 1 < characters.len()
            && matches!(characters[end + 1], '"' | '\'')
        {
            break;
        }
        end += 1;
    }
    if end == value_start {
        return value_start;
    }
    output.push_str("[REDACTED]");
    end
}

fn unquoted_header_continues_after_quote(characters: &[char], after_quote: usize) -> bool {
    let mut cursor = after_quote;
    while cursor < characters.len() && (characters[cursor] == ' ' || characters[cursor] == '\t') {
        cursor += 1;
    }
    if cursor >= characters.len() || matches!(characters[cursor], '\r' | '\n' | '}' | ']') {
        return false;
    }
    if characters[cursor] == ',' {
        let mut next = cursor + 1;
        while next < characters.len() && (characters[next] == ' ' || characters[next] == '\t') {
            next += 1;
        }
        // JSON/object sibling entry like `"Authorization": "x", "ok": 1` does
        // not belong to the header value.
        if next < characters.len() && (characters[next] == '"' || characters[next] == '\'') {
            return false;
        }
        return true;
    }
    true
}

fn scan_unquoted_header_end(characters: &[char], value_start: usize) -> usize {
    let mut index = value_start;
    let mut brace_depth = 0usize;
    while index < characters.len() {
        let character = characters[index];
        if character == '\r' || character == '\n' {
            break;
        }
        if character == '"' || character == '\'' {
            if let Some(closing) = find_closing_quote(characters, index, character) {
                index = closing + 1;
                continue;
            }
            index = characters.len();
            break;
        }
        if character == '{' || character == '[' {
            brace_depth += 1;
            index += 1;
            continue;
        }
        if character == '}' || character == ']' {
            if brace_depth == 0 {
                break;
            }
            brace_depth -= 1;
            index += 1;
            continue;
        }
        index += 1;
    }
    while index > value_start && matches!(characters[index - 1], ' ' | '\t') {
        index -= 1;
    }
    index
}

fn scan_unquoted_field_end(characters: &[char], value_start: usize) -> usize {
    let mut index = value_start;
    while index < characters.len()
        && !matches!(
            characters[index],
            '\r' | '\n' | ' ' | '\t' | ',' | ';' | '}' | ']' | '[' | '{' | '"' | '\''
        )
    {
        index += 1;
    }
    index
}

fn normalize_file_uri_target(target: &str) -> String {
    if target.starts_with('/') {
        return target.to_string();
    }
    format!("/{target}")
}

fn is_escaped_at(characters: &[char], index: usize) -> bool {
    let mut backslashes = 0usize;
    let mut cursor = index;
    while cursor > 0 && characters[cursor - 1] == '\\' {
        backslashes += 1;
        cursor -= 1;
    }
    backslashes % 2 == 1
}

fn find_closing_quote(characters: &[char], opening: usize, quote: char) -> Option<usize> {
    let mut index = opening + 1;
    while index < characters.len() {
        if characters[index] == quote && !is_escaped_at(characters, index) {
            return Some(index);
        }
        index += 1;
    }
    None
}

fn is_valid_json_string_content(input: &str) -> bool {
    let characters: Vec<char> = input.chars().collect();
    let mut index = 0;
    while index < characters.len() {
        if characters[index] != '\\' {
            index += 1;
            continue;
        }
        if index + 1 >= characters.len() {
            return false;
        }
        match characters[index + 1] {
            '"' | '\\' | '/' | 'b' | 'f' | 'n' | 'r' | 't' => {
                index += 2;
            }
            'u' => {
                if index + 5 >= characters.len()
                    || !characters[index + 2..index + 6]
                        .iter()
                        .all(|digit| digit.is_ascii_hexdigit())
                {
                    return false;
                }
                index += 6;
            }
            _ => return false,
        }
    }
    true
}

fn contains_escaped_quote(input: &str, quote: char) -> bool {
    let characters: Vec<char> = input.chars().collect();
    characters
        .iter()
        .enumerate()
        .any(|(index, &ch)| ch == quote && is_escaped_at(&characters, index))
}

fn contains_unicode_escape(input: &str) -> bool {
    let characters: Vec<char> = input.chars().collect();
    let mut index = 0;
    while index + 5 < characters.len() {
        if characters[index] == '\\'
            && characters[index + 1] == 'u'
            && characters[index + 2..index + 6]
                .iter()
                .all(|digit| digit.is_ascii_hexdigit())
        {
            return true;
        }
        index += 1;
    }
    false
}

fn looks_like_bare_escaped_layer(segment: &str) -> bool {
    if !segment.contains('\\') {
        return false;
    }
    let characters: Vec<char> = segment.chars().collect();
    let has_unescaped_double = characters
        .iter()
        .enumerate()
        .any(|(index, &ch)| ch == '"' && !is_escaped_at(&characters, index));
    if has_unescaped_double {
        return false;
    }
    contains_escaped_quote(segment, '"') || contains_unicode_escape(segment)
}

fn parse_hex4(characters: &[char], start: usize) -> Option<u16> {
    if start + 4 > characters.len() {
        return None;
    }
    let mut value: u16 = 0;
    for &digit in &characters[start..start + 4] {
        let nibble = digit.to_digit(16)? as u16;
        value = (value << 4) | nibble;
    }
    Some(value)
}

fn decode_json_string_content(input: &str, decode_single_quote: bool) -> String {
    if !input.contains('\\') {
        return input.to_string();
    }
    let characters: Vec<char> = input.chars().collect();
    let mut output = String::with_capacity(input.len());
    let mut index = 0;
    while index < characters.len() {
        if characters[index] != '\\' || index + 1 >= characters.len() {
            output.push(characters[index]);
            index += 1;
            continue;
        }
        let next = characters[index + 1];
        match next {
            '"' => {
                output.push('"');
                index += 2;
            }
            '\'' if decode_single_quote => {
                output.push('\'');
                index += 2;
            }
            '\\' => {
                output.push('\\');
                index += 2;
            }
            '/' => {
                output.push('/');
                index += 2;
            }
            'b' => {
                output.push('\u{0008}');
                index += 2;
            }
            'f' => {
                output.push('\u{000C}');
                index += 2;
            }
            'n' => {
                output.push('\n');
                index += 2;
            }
            'r' => {
                output.push('\r');
                index += 2;
            }
            't' => {
                output.push('\t');
                index += 2;
            }
            'u' => {
                if let Some(code_unit) = parse_hex4(&characters, index + 2) {
                    if (0xD800..=0xDBFF).contains(&code_unit)
                        && index + 11 < characters.len()
                        && characters[index + 6] == '\\'
                        && characters[index + 7] == 'u'
                    {
                        if let Some(low_unit) = parse_hex4(&characters, index + 8) {
                            if (0xDC00..=0xDFFF).contains(&low_unit) {
                                let scalar = 0x10000
                                    + (((code_unit as u32 - 0xD800) << 10)
                                        | (low_unit as u32 - 0xDC00));
                                if let Some(ch) = char::from_u32(scalar) {
                                    output.push(ch);
                                    index += 12;
                                    continue;
                                }
                            }
                        }
                    }
                    if let Some(ch) = char::from_u32(code_unit as u32) {
                        output.push(ch);
                        index += 6;
                        continue;
                    }
                }
                output.push('\\');
                output.push('u');
                index += 2;
            }
            _ => {
                output.push('\\');
                output.push(next);
                index += 2;
            }
        }
    }
    output
}

fn escape_json_string_content(input: &str, quote: char) -> String {
    let mut output = String::with_capacity(input.len());
    for character in input.chars() {
        match character {
            '\\' => output.push_str("\\\\"),
            '"' if quote == '"' => output.push_str("\\\""),
            '\'' if quote == '\'' => output.push_str("\\'"),
            '\n' => output.push_str("\\n"),
            '\r' => output.push_str("\\r"),
            '\t' => output.push_str("\\t"),
            '\u{0008}' => output.push_str("\\b"),
            '\u{000C}' => output.push_str("\\f"),
            ch if (ch as u32) < 0x20 => {
                output.push_str(&format!("\\u{:04x}", ch as u32));
            }
            ch => output.push(ch),
        }
    }
    output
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

fn is_path_boundary_before(characters: &[char], index: usize) -> bool {
    if index == 0 {
        return true;
    }
    let previous = characters[index - 1];
    if previous.is_whitespace()
        || matches!(previous, '=' | ':' | '(' | '[' | '{' | '`' | '"' | '\'')
    {
        return true;
    }
    index >= 2
        && characters[index - 2] == '\\'
        && matches!(previous, 'n' | 'r' | 't')
        && !is_escaped_at(characters, index - 2)
}

fn contains_raw_backslash_path(input: &str) -> bool {
    let characters: Vec<char> = input.chars().collect();
    let len = characters.len();
    for index in 0..len {
        if !is_path_boundary_before(&characters, index) {
            continue;
        }
        // Raw Windows drive path: `C:\<non-backslash>` (unlike JSON-escaped `C:\\...`).
        if index + 3 < len
            && characters[index].is_ascii_alphabetic()
            && characters[index + 1] == ':'
            && characters[index + 2] == '\\'
            && !matches!(
                characters[index + 3],
                '\\' | '"' | '\'' | ' ' | '\t' | '\r' | '\n'
            )
        {
            return true;
        }
        // Raw tilde backslash path: `~\<non-backslash>` (unlike JSON-escaped `~\\...`).
        if index + 2 < len
            && characters[index] == '~'
            && characters[index + 1] == '\\'
            && !matches!(
                characters[index + 2],
                '\\' | '"' | '\'' | ' ' | '\t' | '\r' | '\n'
            )
        {
            return true;
        }
        // Raw UNC path: `\\<host>\<share>` (exactly two leading backslashes and
        // a single share separator, unlike JSON-escaped `\\\\host\\share` or `\\n`).
        if index + 4 < len
            && characters[index] == '\\'
            && characters[index + 1] == '\\'
            && (index == 0 || characters[index - 1] != '\\')
            && !matches!(
                characters[index + 2],
                '\\' | '/' | '"' | '\'' | ' ' | '\t' | '\r' | '\n'
            )
        {
            let mut cursor = index + 2;
            while cursor < len
                && !is_path_delimiter(characters[cursor])
                && !characters[cursor].is_whitespace()
                && !matches!(characters[cursor], '\\' | '/')
            {
                cursor += 1;
            }
            if cursor + 1 < len
                && characters[cursor] == '\\'
                && !matches!(
                    characters[cursor + 1],
                    '\\' | '/' | '"' | '\'' | ' ' | '\t' | '\r' | '\n'
                )
            {
                return true;
            }
        }
    }
    false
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
            let mut bracket_depth = 0usize;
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
                if character == '[' {
                    bracket_depth += 1;
                    output.push(character);
                    index += 1;
                    continue;
                }
                if character == ']' && bracket_depth > 0 {
                    bracket_depth -= 1;
                    output.push(character);
                    index += 1;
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
        let starts_escaped_unc = characters[index] == '\\'
            && index + 4 < characters.len()
            && characters[index + 1] == '\\'
            && characters[index + 2] == '\\'
            && characters[index + 3] == '\\'
            && !matches!(
                characters[index + 4],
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
        let boundary_ok = is_path_boundary_before(&characters, index);
        if !(starts_unc
            || starts_escaped_unc
            || starts_windows_absolute
            || starts_posix_absolute
            || starts_tilde)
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
        } else if starts_unc || starts_escaped_unc {
            let normalized_unc = matched.replace('\\', "/");
            output.push_str(&classify_absolute_path(&normalized_unc));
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
        let parsed_nested: serde_json::Value =
            serde_json::from_str(&nested).expect("nested url remains valid json");
        assert_eq!(
            parsed_nested["outer"].as_str(),
            Some("GET https://example.com/api/v1/items?token=[REDACTED]")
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
        assert!(msg.contains("<HOME>"), "{msg}");
        assert!(msg.contains("<ABS_PATH>"), "{msg}");
        assert!(msg.contains("first"), "{msg}");
        let inner_json: serde_json::Value =
            serde_json::from_str(msg).expect("nested error remains valid json");
        assert_eq!(
            inner_json["error"].as_str(),
            Some("first\n<HOME>\n<ABS_PATH>")
        );
        let decoded = decode_json_string_layers(msg);
        assert!(!decoded.contains("sample"), "{decoded}");
        assert!(!decoded.contains("share"), "{decoded}");
        assert!(decoded.contains("<HOME>"), "{decoded}");
        assert!(decoded.contains("<ABS_PATH>"), "{decoded}");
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

    #[test]
    fn url_and_database_credentials_are_redacted_while_preserving_structure() {
        let cases = [
            (
                "DATABASE_URL=postgres://user:urlpass@host/db",
                "DATABASE_URL=postgres://[REDACTED]@host/db",
                "urlpass",
            ),
            (
                "postgres://user:urlpass@host/db",
                "postgres://[REDACTED]@host/db",
                "urlpass",
            ),
            (
                "postgresql://admin:db-secret@db.internal:5432/app?sslmode=require",
                "postgresql://[REDACTED]@db.internal:5432/app?sslmode=require",
                "db-secret",
            ),
            (
                "https://user:local-url-secret@localhost/api/v1/items",
                "https://[REDACTED]@localhost/api/v1/items",
                "local-url-secret",
            ),
            (
                "https://user:ip-url-secret@127.0.0.1/api/v1/items",
                "https://[REDACTED]@127.0.0.1/api/v1/items",
                "ip-url-secret",
            ),
            (
                "redis://:redis-url-secret@host:6379/0",
                "redis://[REDACTED]@host:6379/0",
                "redis-url-secret",
            ),
            (
                "https://alice:url-secret@example.com/api/v1/items",
                "https://[REDACTED]@example.com/api/v1/items",
                "url-secret",
            ),
            (
                "mongodb+srv://admin:p@ss@cluster0.example.net/prod",
                "mongodb+srv://[REDACTED]@cluster0.example.net/prod",
                "p@ss",
            ),
            (
                "amqp://guest:broker-pass@203.0.113.10:5672/vhost",
                "amqp://[REDACTED]@203.0.113.10:5672/vhost",
                "broker-pass",
            ),
            (
                "https://token:pw-secret@localhost/api?access_token=qs-secret",
                "https://[REDACTED]@localhost/api?access_token=[REDACTED]",
                "pw-secret",
            ),
        ];

        let sink = Arc::new(MemorySink::new());
        let logger = Logger::with_shared_sink(sink.clone());

        for (index, (input, expected, secret)) in cases.iter().enumerate() {
            let redacted = redact_sensitive(input);
            assert_eq!(redacted, *expected, "direct mismatch for {input}");
            assert!(!redacted.contains(secret), "{redacted}");
            assert_eq!(
                redact_sensitive(&redacted),
                redacted,
                "url redaction must be idempotent for {input}"
            );

            logger
                .emit(
                    LogLevel::Warn,
                    LogLayer::Proxy,
                    "proxy.url",
                    &format!("corr-url-{index}"),
                    input,
                )
                .expect("emit url");
            let lines = sink.lines().expect("lines");
            let line = lines.last().expect("last line");
            assert!(!line.contains(secret), "emitted line leaked secret: {line}");
            let parsed: serde_json::Value = serde_json::from_str(line).expect("valid jsonl");
            assert_eq!(parsed["msg"].as_str(), Some(*expected));
        }

        // Non-userinfo emails inside query/path must not swallow the URL host.
        assert_eq!(
            redact_sensitive("https://example.com/users/alice@example.com?email=bob@example.com"),
            "https://example.com/users/[REDACTED_EMAIL]?email=[REDACTED_EMAIL]"
        );

        // JSON-escaped slash URL credentials must also be redacted.
        let json_url = r#"{"dsn":"postgres:\/\/user:slash-secret@host\/db"}"#;
        let redacted_json_url = redact_sensitive(json_url);
        assert!(
            !redacted_json_url.contains("slash-secret"),
            "{redacted_json_url}"
        );
        let parsed: serde_json::Value =
            serde_json::from_str(&redacted_json_url).expect("valid json");
        assert_eq!(
            parsed["dsn"].as_str(),
            Some("postgres://[REDACTED]@host/db")
        );
    }

    #[test]
    fn double_escaped_and_backslash_json_secrets_are_redacted() {
        let cases = [
            (
                r#"{"outer":"{\\\"api_key\\\":\\\"double-escaped-secret\\\"}"}"#,
                "double-escaped-secret",
            ),
            (
                r#"{"outer":"{\\\"password\\\":\\\"double-pass-secret\\\",\\\"safe\\\":\\\"visible\\\"}"}"#,
                "double-pass-secret",
            ),
            (
                r#"{"outer":"{\"inner\":\"{\\\"api_key\\\":\\\"nested-double-secret\\\"}\"}"}"#,
                "nested-double-secret",
            ),
            (
                r#"{"outer":"{\"api_key\":\"abc\\def-secret\"}"}"#,
                "def-secret",
            ),
            (
                r#"{"outer":"{\"api_key\":\"abc\\\\def-secret\"}"}"#,
                "def-secret",
            ),
            (
                r#"{"outer":"{\"Authorization\":\"Bearer abc\\def-auth-secret\"}"}"#,
                "def-auth-secret",
            ),
            (
                r#"{"outer":"{\"api_key\":\"abc\\\"quoted-secret\",\"ok\":1}"}"#,
                "quoted-secret",
            ),
        ];

        let sink = Arc::new(MemorySink::new());
        let logger = Logger::with_shared_sink(sink.clone());

        for (index, (input, secret)) in cases.iter().enumerate() {
            let redacted = redact_sensitive(input);
            assert!(!redacted.contains(secret), "direct leak: {redacted}");
            assert!(redacted.contains("[REDACTED]"), "{redacted}");
            assert_eq!(
                redact_sensitive(&redacted),
                redacted,
                "escaped json redaction must be idempotent: {redacted}"
            );
            let parsed_direct: serde_json::Value =
                serde_json::from_str(&redacted).expect("redacted outer remains valid json");
            assert!(
                parsed_direct["outer"]
                    .as_str()
                    .is_some_and(|inner| !inner.contains(secret) && inner.contains("[REDACTED]")),
                "{redacted}"
            );

            logger
                .emit(
                    LogLevel::Warn,
                    LogLayer::Ipc,
                    "ipc.payload",
                    &format!("corr-esc-{index}"),
                    input,
                )
                .expect("emit escaped json");
            let lines = sink.lines().expect("lines");
            let line = lines.last().expect("last line");
            assert!(!line.contains(secret), "logger leak: {line}");
            let parsed_line: serde_json::Value = serde_json::from_str(line).expect("valid jsonl");
            let msg = parsed_line["msg"].as_str().expect("msg");
            assert!(!msg.contains(secret), "{msg}");
            let parsed_msg: serde_json::Value =
                serde_json::from_str(msg).expect("msg remains valid json");
            assert!(parsed_msg["outer"].is_string(), "{msg}");
        }

        // Verify Authorization with backslash preserves full JSON structure cleanly.
        let auth_bs =
            redact_sensitive(r#"{"outer":"{\"Authorization\":\"Bearer abc\\def-auth-secret\"}"}"#);
        let parsed: serde_json::Value = serde_json::from_str(&auth_bs).expect("valid outer json");
        let inner: serde_json::Value =
            serde_json::from_str(parsed["outer"].as_str().expect("outer str"))
                .expect("valid inner json");
        assert_eq!(inner["Authorization"].as_str(), Some("[REDACTED]"));
    }

    #[test]
    fn unicode_escaped_json_keys_and_values_are_redacted() {
        let cases = [
            (
                r#"{"outer":"{\"api\u005fkey\":\"unicode-escaped-secret\"}"}"#,
                "unicode-escaped-secret",
            ),
            (
                r#"{"outer":"{\"api\\u005fkey\":\"unicode-nested-secret\"}"}"#,
                "unicode-nested-secret",
            ),
            (
                r#"{"outer":"{\\\"api\\u005fkey\\\":\\\"unicode-double-secret\\\"}"}"#,
                "unicode-double-secret",
            ),
            (
                r#"{"api\u005fkey":"top-unicode-secret","safe":"ok"}"#,
                "top-unicode-secret",
            ),
            (
                r#"{"\u0041uthorization":"Bearer unicode-auth-secret","safe":"ok"}"#,
                "unicode-auth-secret",
            ),
            (
                r#"{"outer":"\u007b\"password\":\"unicode-brace-secret\"\u007d"}"#,
                "unicode-brace-secret",
            ),
            (
                r#"{"path":"\u005c\u005cserver\u005cshare\u005csecret.txt"}"#,
                "server",
            ),
        ];

        let sink = Arc::new(MemorySink::new());
        let logger = Logger::with_shared_sink(sink.clone());

        for (index, (input, secret)) in cases.iter().enumerate() {
            let redacted = redact_sensitive(input);
            assert!(!redacted.contains(secret), "direct leak: {redacted}");
            assert_eq!(
                redact_sensitive(&redacted),
                redacted,
                "unicode redaction must be idempotent: {redacted}"
            );
            let _: serde_json::Value =
                serde_json::from_str(&redacted).expect("redacted unicode json remains valid");

            logger
                .emit(
                    LogLevel::Warn,
                    LogLayer::Ipc,
                    "ipc.unicode",
                    &format!("corr-uni-{index}"),
                    input,
                )
                .expect("emit unicode json");
            let lines = sink.lines().expect("lines");
            let line = lines.last().expect("last line");
            assert!(!line.contains(secret), "logger leak: {line}");
            let parsed: serde_json::Value = serde_json::from_str(line).expect("valid jsonl");
            assert!(
                parsed["msg"]
                    .as_str()
                    .is_some_and(|msg| !msg.contains(secret)),
                "{line}"
            );
        }
    }

    #[test]
    fn json_escaped_unc_paths_are_redacted_in_direct_and_logger_calls() {
        let cases = [
            (r#"{"path":"\\\\server\\share\\secret.txt"}"#, "<ABS_PATH>"),
            (
                r#"{"path":"\\\\server\\share\\.ssh\\id_ed25519"}"#,
                "<SENSITIVE_PATH>",
            ),
            (
                r#"{"outer":"{\"path\":\"\\\\\\\\server\\\\share\\\\secret.txt\"}"}"#,
                "<ABS_PATH>",
            ),
            (
                r#"{"outer":"{\\\"path\\\":\\\"\\\\\\\\\\\\\\\\server\\\\\\\\share\\\\\\\\secret.txt\\\"}"}"#,
                "<ABS_PATH>",
            ),
            (
                r#"{"msg":"failed to read \\\\server\\share\\secret.txt on host"}"#,
                "<ABS_PATH>",
            ),
        ];

        let sink = Arc::new(MemorySink::new());
        let logger = Logger::with_shared_sink(sink.clone());

        for (index, (input, expected_tag)) in cases.iter().enumerate() {
            let redacted = redact_sensitive(input);
            assert!(!redacted.contains("server"), "direct leak: {redacted}");
            assert!(!redacted.contains("share"), "direct leak: {redacted}");
            assert!(!redacted.contains("secret.txt"), "direct leak: {redacted}");
            assert!(redacted.contains(expected_tag), "{redacted}");
            assert_eq!(
                redact_sensitive(&redacted),
                redacted,
                "json unc redaction must be idempotent: {redacted}"
            );
            let _: serde_json::Value =
                serde_json::from_str(&redacted).expect("redacted unc json remains valid");

            logger
                .emit(
                    LogLevel::Warn,
                    LogLayer::Proc,
                    "proc.unc",
                    &format!("corr-unc-{index}"),
                    input,
                )
                .expect("emit unc");
            let lines = sink.lines().expect("lines");
            let line = lines.last().expect("last line");
            assert!(!line.contains("server"), "logger leak: {line}");
            assert!(!line.contains("share"), "logger leak: {line}");
            let parsed: serde_json::Value = serde_json::from_str(line).expect("valid jsonl");
            assert!(
                parsed["msg"]
                    .as_str()
                    .is_some_and(|msg| msg.contains(expected_tag) && !msg.contains("server")),
                "{line}"
            );
        }

        // System paths inside JSON strings remain preserved across direct and logger calls.
        let sys_json = r#"{"exe":"C:\\Windows\\System32\\cmd.exe"}"#;
        assert_eq!(redact_sensitive(sys_json), sys_json);
    }

    #[test]
    fn authorization_comma_semicolon_digest_and_cookie_headers_are_redacted() {
        let direct_cases = [
            (
                "Authorization: Bearer abc,def-secret",
                "Authorization: [REDACTED]",
                "def-secret",
            ),
            (
                "Authorization: Bearer abc;def-secret",
                "Authorization: [REDACTED]",
                "def-secret",
            ),
            (
                r#"Authorization: Digest username="alice", response="secret-hash""#,
                "Authorization: [REDACTED]",
                "secret-hash",
            ),
            (
                r#"Authorization: Digest username="alice", realm="api", nonce="n1", response="secret-hash", opaque="op1""#,
                "Authorization: [REDACTED]",
                "secret-hash",
            ),
            (
                "Authorization: Basic dXNlcjpwYXNz, Bearer second-secret",
                "Authorization: [REDACTED]",
                "second-secret",
            ),
            (
                r#"Proxy-Authorization: Digest username="bob", response="proxy-secret""#,
                "Proxy-Authorization: [REDACTED]",
                "proxy-secret",
            ),
            (
                "Cookie: sid=abc; secret_cookie=xyz",
                "Cookie: [REDACTED]",
                "secret_cookie",
            ),
            (
                "Set-Cookie: sid=abc; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly",
                "Set-Cookie: [REDACTED]",
                "sid=abc",
            ),
            (
                r#"{Authorization: Digest username="alice", response="brace-secret"}"#,
                "{Authorization: [REDACTED]}",
                "brace-secret",
            ),
            (
                "Authorization: [REDACTED], leaked-tail",
                "Authorization: [REDACTED]",
                "leaked-tail",
            ),
            (
                "request failed: Bearer abc,def-secret returned 401",
                "request failed: Bearer [REDACTED] returned 401",
                "def-secret",
            ),
            (
                "request failed: Bearer abc;def-secret returned 401",
                "request failed: Bearer [REDACTED] returned 401",
                "def-secret",
            ),
            (
                r#"standalone Digest username="alice", response="bare-digest-secret""#,
                "standalone Digest [REDACTED]",
                "bare-digest-secret",
            ),
        ];

        let sink = Arc::new(MemorySink::new());
        let logger = Logger::with_shared_sink(sink.clone());

        for (index, (input, expected, secret)) in direct_cases.iter().enumerate() {
            let redacted = redact_sensitive(input);
            assert_eq!(redacted, *expected, "direct mismatch for {input}");
            assert!(!redacted.contains(secret), "{redacted}");
            assert_eq!(
                redact_sensitive(&redacted),
                redacted,
                "auth redaction must be idempotent for {input}"
            );

            logger
                .emit(
                    LogLevel::Warn,
                    LogLayer::Proxy,
                    "proxy.auth",
                    &format!("corr-auth-{index}"),
                    input,
                )
                .expect("emit auth");
            let lines = sink.lines().expect("lines");
            let line = lines.last().expect("last line");
            assert!(!line.contains(secret), "logger leak: {line}");
            let parsed: serde_json::Value = serde_json::from_str(line).expect("valid jsonl");
            assert_eq!(parsed["msg"].as_str(), Some(*expected));
        }

        // Multiline headers preserve subsequent non-sensitive headers.
        let multiline = concat!(
            "Authorization: Digest username=\"alice\", response=\"secret-hash\"\r\n",
            "X-Request-Id: req-123\r\n",
            "Cookie: sid=abc; token=def"
        );
        assert_eq!(
            redact_sensitive(multiline),
            "Authorization: [REDACTED]\r\nX-Request-Id: req-123\r\nCookie: [REDACTED]"
        );

        // JSON and escaped JSON Digest headers preserve sibling fields cleanly.
        let escaped_digest = r#"{"outer":"{\"Authorization\":\"Digest username=\\\"alice\\\", response=\\\"escaped-digest-secret\\\"\",\"ok\":1}"}"#;
        let redacted_digest = redact_sensitive(escaped_digest);
        assert!(
            !redacted_digest.contains("escaped-digest-secret"),
            "{redacted_digest}"
        );
        let parsed: serde_json::Value =
            serde_json::from_str(&redacted_digest).expect("valid outer json");
        let inner: serde_json::Value =
            serde_json::from_str(parsed["outer"].as_str().expect("outer str"))
                .expect("valid inner json");
        assert_eq!(inner["Authorization"].as_str(), Some("[REDACTED]"));
        assert_eq!(inner["ok"].as_i64(), Some(1));
    }

    #[test]
    fn quoted_raw_windows_unc_and_tilde_paths_are_redacted_in_direct_and_logger_calls() {
        let direct_cases = [
            (
                r#"open '\\server\share\secret.txt'"#,
                "open '<ABS_PATH>'",
                &["server", "share", "secret.txt"][..],
            ),
            (
                r#"open '\\server\share\.ssh\id_ed25519'"#,
                "open '<SENSITIVE_PATH>'",
                &["server", "share", "id_ed25519"][..],
            ),
            (
                r#"open '\\nas\backup\readme.txt'"#,
                "open '<ABS_PATH>'",
                &["nas", "backup", "readme.txt"][..],
            ),
            (
                r#"open "C:\temp\notes.txt""#,
                r#"open "<ABS_PATH>""#,
                &["temp", "notes.txt"][..],
            ),
            (
                r#"open "D:\backup\readme.txt""#,
                r#"open "<ABS_PATH>""#,
                &["backup", "readme.txt"][..],
            ),
            (
                r#"open "E:\foo\bar\notes.txt""#,
                r#"open "<ABS_PATH>""#,
                &["foo", "bar", "notes.txt"][..],
            ),
            (
                r#"open "C:\notes\readme.txt""#,
                r#"open "<ABS_PATH>""#,
                &["notes", "readme.txt"][..],
            ),
            (
                r#"open "C:\readme\temp.txt""#,
                r#"open "<ABS_PATH>""#,
                &["readme", "temp.txt"][..],
            ),
            (
                r#"open "C:\u0041\notes.txt""#,
                r#"open "<ABS_PATH>""#,
                &["u0041", "notes.txt"][..],
            ),
            (
                r#"msg="opened C:\temp\notes.txt with api_key=mysecret""#,
                r#"msg="opened <ABS_PATH> with api_key=[REDACTED]""#,
                &["temp", "notes.txt", "mysecret"][..],
            ),
            (
                r#"msg='opened \\server\share\secret.txt with api_key=mysecret'"#,
                "msg='opened <ABS_PATH> with api_key=[REDACTED]'",
                &["server", "share", "secret.txt", "mysecret"][..],
            ),
            (
                r#"open "~\notes.txt""#,
                r#"open "<HOME>""#,
                &["notes.txt"][..],
            ),
            (
                r#"open "~\temp\readme.txt""#,
                r#"open "<HOME>""#,
                &["temp", "readme.txt"][..],
            ),
            (r#"open '~\notes.txt'"#, "open '<HOME>'", &["notes.txt"][..]),
            (
                r#"open "\\nas\backup\readme.txt""#,
                r#"open "<ABS_PATH>""#,
                &["nas", "backup", "readme.txt"][..],
            ),
            (
                r#"open "\\files\team\notes.txt""#,
                r#"open "<ABS_PATH>""#,
                &["files", "team", "notes.txt"][..],
            ),
            (
                r#"{"path":"C:\\temp\\notes.txt"}"#,
                r#"{"path":"<ABS_PATH>"}"#,
                &["temp", "notes.txt"][..],
            ),
            (
                r#"{"path":"~\\notes.txt"}"#,
                r#"{"path":"<HOME>"}"#,
                &["notes.txt"][..],
            ),
            (
                r#"{"path":"\\\\files\\team\\notes.txt"}"#,
                r#"{"path":"<ABS_PATH>"}"#,
                &["files", "team", "notes.txt"][..],
            ),
        ];

        let sink = Arc::new(MemorySink::new());
        let logger = Logger::with_shared_sink(sink.clone());

        for (index, (input, expected, forbidden)) in direct_cases.iter().enumerate() {
            let redacted = redact_sensitive(input);
            assert_eq!(redacted, *expected, "direct mismatch for {input}");
            for token in *forbidden {
                assert!(
                    !redacted.contains(token),
                    "direct leak ({token}) in {redacted} for {input}"
                );
            }
            assert_eq!(
                redact_sensitive(&redacted),
                redacted,
                "quoted path redaction must be idempotent for {input}"
            );

            logger
                .emit(
                    LogLevel::Warn,
                    LogLayer::Proc,
                    "proc.quoted_path",
                    &format!("corr-qpath-{index}"),
                    input,
                )
                .expect("emit quoted path");
            let lines = sink.lines().expect("lines");
            let line = lines.last().expect("last line");
            for token in *forbidden {
                assert!(
                    !line.contains(token),
                    "logger leak ({token}) in {line} for {input}"
                );
            }
            let parsed: serde_json::Value = serde_json::from_str(line).expect("valid jsonl");
            assert_eq!(parsed["msg"].as_str(), Some(*expected));
        }

        // Direct sink write of JSON-serialized raw quoted paths must also redact.
        let direct_sink = MemorySink::new();
        direct_sink
            .write_line(
                r#"{"msg":"open \"C:\\temp\\notes.txt\" and '\\\\server\\share\\secret.txt'"}"#,
            )
            .expect("write direct sink");
        let direct_lines = direct_sink.lines().expect("direct lines");
        assert_eq!(direct_lines.len(), 1);
        assert!(!direct_lines[0].contains("temp"), "{}", direct_lines[0]);
        assert!(!direct_lines[0].contains("server"), "{}", direct_lines[0]);
        let parsed_direct: serde_json::Value =
            serde_json::from_str(&direct_lines[0]).expect("valid json");
        assert_eq!(
            parsed_direct["msg"].as_str(),
            Some(r#"open "<ABS_PATH>" and '<ABS_PATH>'"#)
        );

        // System paths and ordinary JSON escapes remain preserved.
        assert_eq!(
            redact_sensitive(r#"exec "C:\Windows\System32\cmd.exe""#),
            r#"exec "C:\Windows\System32\cmd.exe""#
        );
        assert_eq!(
            redact_sensitive(r#"{"exe":"C:\\Windows\\System32\\cmd.exe"}"#),
            r#"{"exe":"C:\\Windows\\System32\\cmd.exe"}"#
        );
        assert_eq!(
            redact_sensitive(r#"{"msg":"line1\nline2\tcol"}"#),
            r#"{"msg":"line1\nline2\tcol"}"#
        );
        assert_eq!(redact_sensitive(r#"{"sep":"\\n"}"#), r#"{"sep":"\\n"}"#);
    }

    #[test]
    fn truncated_unclosed_escaped_json_secrets_and_paths_are_redacted() {
        let cases = [
            (
                r#"{"outer":"{\"api_key\":\"truncated-secret"#,
                "truncated-secret",
                "[REDACTED]",
            ),
            (
                r#"{"outer":"{\"api_key\":\"truncated-secret\""#,
                "truncated-secret",
                "[REDACTED]",
            ),
            (
                r#"{"outer":"{\"api_key\":\"truncated-secret\"#,
                "truncated-secret",
                "[REDACTED]",
            ),
            (
                r#"{"outer":"{\\\"api_key\\\":\\\"double-truncated-secret"#,
                "double-truncated-secret",
                "[REDACTED]",
            ),
            (
                r#"{"outer":"{\\\"api_key\\\":\\\"double-truncated-secret\\\""#,
                "double-truncated-secret",
                "[REDACTED]",
            ),
            (
                r#"{"outer":"{\"inner\":\"{\\\"api_key\\\":\\\"triple-truncated-secret"#,
                "triple-truncated-secret",
                "[REDACTED]",
            ),
            (
                r#"{"outer":"{\"api\u005fkey\":\"unicode-truncated-secret"#,
                "unicode-truncated-secret",
                "[REDACTED]",
            ),
            (
                r#"{"outer":"{\"Authorization\":\"Bearer truncated-bearer-secret"#,
                "truncated-bearer-secret",
                "[REDACTED]",
            ),
            (
                r#"{"outer":"{\"Authorization\":\"Bearer truncated-bearer-secret\""#,
                "truncated-bearer-secret",
                "[REDACTED]",
            ),
            (
                r#"{"outer":"{\"Authorization\":\"Digest username=\\\"alice\\\", response=\\\"truncated-digest"#,
                "truncated-digest",
                "[REDACTED]",
            ),
            (
                r#"{"outer":"{\"path\":\"\\\\\\\\server\\\\share\\\\secret.tx"#,
                "server",
                "<ABS_PATH>",
            ),
            (
                r#"{"path":"\\\\server\\share\\secret.tx"#,
                "server",
                "<ABS_PATH>",
            ),
            (
                r#"{"ok":"yes","outer":"{\"safe\":\"visible\",\"api_key\":\"sibling-truncated-secret"#,
                "sibling-truncated-secret",
                "[REDACTED]",
            ),
            (
                r#"payload='{\"api_key\":\"single-truncated-secret"#,
                "single-truncated-secret",
                "[REDACTED]",
            ),
            (
                r#"open "C:\temp\truncated-notes.tx"#,
                "truncated-notes",
                "<ABS_PATH>",
            ),
            (
                r#"open '\\server\share\truncated-secret.tx"#,
                "truncated-secret",
                "<ABS_PATH>",
            ),
        ];

        let sink = Arc::new(MemorySink::new());
        let logger = Logger::with_shared_sink(sink.clone());

        for (index, (input, secret, expected_marker)) in cases.iter().enumerate() {
            let redacted = redact_sensitive(input);
            assert!(!redacted.contains(secret), "direct leak: {redacted}");
            assert!(
                redacted.contains(expected_marker),
                "missing marker {expected_marker}: {redacted}"
            );
            assert_eq!(
                redact_sensitive(&redacted),
                redacted,
                "truncated redaction must be idempotent: {redacted}"
            );

            logger
                .emit(
                    LogLevel::Warn,
                    LogLayer::Proc,
                    "proc.truncated",
                    &format!("corr-trunc-{index}"),
                    input,
                )
                .expect("emit truncated");
            let lines = sink.lines().expect("lines");
            let line = lines.last().expect("last line");
            assert!(!line.contains(secret), "logger leak: {line}");
            let parsed: serde_json::Value = serde_json::from_str(line).expect("valid jsonl");
            assert!(
                parsed["msg"]
                    .as_str()
                    .is_some_and(|msg| !msg.contains(secret) && msg.contains(expected_marker)),
                "{line}"
            );
        }
    }

    #[test]
    fn url_userinfo_subdelims_double_escaped_auth_and_cli_bearer_flags_are_redacted() {
        // P2-1: URL userinfo passwords containing `,`, `;`, `}`, `)` (including key-named user).
        let url_cases = [
            (
                "postgres://user:pass,secret@host/db",
                "postgres://[REDACTED]@host/db",
                "secret",
            ),
            (
                "postgres://user:pass;secret@host/db",
                "postgres://[REDACTED]@host/db",
                "secret",
            ),
            (
                "postgres://user:pass}secret@host/db",
                "postgres://[REDACTED]@host/db",
                "secret",
            ),
            (
                "https://token:pass,secret@localhost/api?access_token=qs-secret",
                "https://[REDACTED]@localhost/api?access_token=[REDACTED]",
                "secret",
            ),
        ];
        for (input, expected, secret) in url_cases {
            let redacted = redact_sensitive(input);
            assert_eq!(redacted, expected, "url mismatch for {input}");
            assert!(!redacted.contains(secret), "{redacted}");
            assert_eq!(redact_sensitive(&redacted), redacted);
        }

        // P2-2: Double-escaped JSON Authorization (Digest and Unicode-key Bearer) preserves valid JSON.
        let double_digest = r#"{"outer":"{\\\"Authorization\\\":\\\"Digest username=\\\\\\\"alice\\\\\\\", response=\\\\\\\"double-digest-secret\\\\\\\"\\\",\\\"ok\\\":1}"}"#;
        let redacted_digest = redact_sensitive(double_digest);
        assert!(
            !redacted_digest.contains("double-digest-secret"),
            "{redacted_digest}"
        );
        assert_eq!(redact_sensitive(&redacted_digest), redacted_digest);
        let outer_val: serde_json::Value =
            serde_json::from_str(&redacted_digest).expect("valid outer json");
        let layer1 = outer_val["outer"].as_str().expect("layer1 str");
        let layer2 = decode_json_string_layers(layer1);
        let inner_val: serde_json::Value =
            serde_json::from_str(&layer2).expect("valid double-escaped inner json");
        assert_eq!(inner_val["Authorization"].as_str(), Some("[REDACTED]"));
        assert_eq!(inner_val["ok"].as_i64(), Some(1));

        let double_unicode_bearer =
            r#"{"outer":"{\\\"\\u0041uthorization\\\":\\\"Bearer uni-auth-double\\\"}"}"#;
        let redacted_uni = redact_sensitive(double_unicode_bearer);
        assert!(!redacted_uni.contains("uni-auth-double"), "{redacted_uni}");
        assert_eq!(redact_sensitive(&redacted_uni), redacted_uni);
        let outer_uni: serde_json::Value =
            serde_json::from_str(&redacted_uni).expect("valid outer uni json");
        let layer1_uni = outer_uni["outer"].as_str().expect("layer1 uni str");
        let layer2_uni = decode_json_string_layers(layer1_uni);
        let inner_uni: serde_json::Value =
            serde_json::from_str(&layer2_uni).expect("valid inner uni json");
        assert_eq!(inner_uni["Authorization"].as_str(), Some("[REDACTED]"));

        // P2-3: CLI flags with space-separated auth scheme + credential.
        let cli_cases = [
            (
                "mycli --authorization=Bearer cli-bearer-secret",
                "mycli --authorization=[REDACTED]",
                "cli-bearer-secret",
            ),
            (
                "mycli --authorization=Bearer cli-bearer-secret --verbose",
                "mycli --authorization=[REDACTED] --verbose",
                "cli-bearer-secret",
            ),
            (
                "mycli --authorization Bearer cli-bearer-secret --verbose",
                "mycli --authorization [REDACTED] --verbose",
                "cli-bearer-secret",
            ),
            (
                "mycli --authorization=Basic dXNlcjpwYXNz --verbose",
                "mycli --authorization=[REDACTED] --verbose",
                "dXNlcjpwYXNz",
            ),
            (
                r#"mycli --authorization=Digest username="alice", response="cli-digest-secret" --verbose"#,
                "mycli --authorization=[REDACTED] --verbose",
                "cli-digest-secret",
            ),
            (
                "auth_token=Bearer inline-bearer-secret ok",
                "auth_token=[REDACTED] ok",
                "inline-bearer-secret",
            ),
        ];
        for (input, expected, secret) in cli_cases {
            let redacted = redact_sensitive(input);
            assert_eq!(redacted, expected, "cli mismatch for {input}");
            assert!(!redacted.contains(secret), "{redacted}");
            assert_eq!(redact_sensitive(&redacted), redacted);
        }
    }
}
