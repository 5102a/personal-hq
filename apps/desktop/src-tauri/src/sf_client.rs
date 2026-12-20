//! Loopback-only Software Factory v1/v2 REST, WebSocket and SSE client.
//!
//! Security properties:
//! - Only `127.0.0.1`, `::1` and `localhost` (when every resolved address is
//!   loopback) are accepted. LAN, unspecified, public, non-HTTP(S) and
//!   credential-bearing URLs are rejected before any socket is opened.
//! - DNS answers are resolved and pinned; the HTTP client connects to a pinned
//!   loopback address with automatic redirects and environment proxies disabled.
//! - Tokens are read on demand from `SF_HOME/daemon.json` (or
//!   `<user home>/.software-factory/daemon.json`) and only stored in memory.
//! - A `401` on a read request re-reads the credential source and retries at
//!   most once. Write requests are never replayed automatically.
//! - All outward errors and decoded JSON values pass through `sanitize`.

use crate::sanitize::{sanitize_json, sanitize_text};
use crate::stream_buffer::{
    decode_event_data, parse_sequence, resume_query_pairs, BoundedStreamBuffer, BufferConfig,
    BufferedEvent, PushOutcome, SeqCursor, SseEvent, SseKind, SseParseError, SseParser, StreamGap,
};
use futures_util::{SinkExt, StreamExt};
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use reqwest::{redirect::Policy, Client as ReqwestClient, Method, StatusCode};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;
use std::fs;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use thiserror::Error;
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderValue, Request};
use tokio_tungstenite::tungstenite::Message;
use url::Url;

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_WS_IDLE_TIMEOUT: Duration = Duration::from_secs(30);

/// Maximum error body retained for diagnostics after sanitization.
const MAX_ERROR_BODY_BYTES: usize = 8 * 1024;
/// Maximum REST JSON response body accepted in memory.
const MAX_REST_BODY_BYTES: usize = 16 * 1024 * 1024;
/// Maximum size accepted for `daemon.json`.
const MAX_DAEMON_DESCRIPTOR_BYTES: u64 = 64 * 1024;

/// Normalized, externally safe error code for SF operations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SfErrorCode {
    InvalidUrl,
    LoopbackRequired,
    DnsResolutionFailed,
    NonLoopbackResolved,
    MixedLoopbackResolved,
    RedirectBlocked,
    InvalidPath,
    CredentialUnavailable,
    CredentialFormat,
    InvalidCredential,
    Unauthorized,
    Forbidden,
    NotFound,
    Conflict,
    RateLimited,
    UpstreamServer,
    HttpFailure,
    Timeout,
    ConnectFailed,
    ConnectionClosed,
    Protocol,
    Cancelled,
    BufferRejected,
}

/// Public error DTO. `message` never contains credentials or raw user paths.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SfError {
    pub code: SfErrorCode,
    pub message: String,
    pub retryable: bool,
    pub status: Option<u16>,
    pub retried_after_refresh: bool,
}

impl SfError {
    fn new(code: SfErrorCode, message: impl Into<String>, retryable: bool) -> Self {
        Self {
            code,
            message: sanitize_text(&message.into()),
            retryable,
            status: None,
            retried_after_refresh: false,
        }
    }

    fn with_status(mut self, status: u16) -> Self {
        self.status = Some(status);
        self
    }

    fn after_refresh(mut self) -> Self {
        self.retried_after_refresh = true;
        self
    }
}

impl fmt::Display for SfError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for SfError {}

/// Errors from URL classification. Internal helper type that converts to
/// [`SfError`] at the public boundary.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
enum GuardError {
    #[error("invalid URL: {0}")]
    InvalidUrl(String),
    #[error("only loopback hosts are allowed: {0}")]
    LoopbackRequired(String),
    #[error("DNS resolution failed: {0}")]
    DnsResolutionFailed(String),
    #[error("host resolved to a non-loopback address: {0}")]
    NonLoopbackResolved(String),
    #[error("host resolved to both loopback and non-loopback addresses")]
    MixedLoopbackResolved,
    #[error("invalid SF API path: {0}")]
    InvalidPath(String),
}

impl From<GuardError> for SfError {
    fn from(err: GuardError) -> Self {
        match err {
            GuardError::InvalidUrl(msg) => SfError::new(SfErrorCode::InvalidUrl, msg, false),
            GuardError::LoopbackRequired(msg) => {
                SfError::new(SfErrorCode::LoopbackRequired, msg, false)
            }
            GuardError::DnsResolutionFailed(msg) => {
                SfError::new(SfErrorCode::DnsResolutionFailed, msg, true)
            }
            GuardError::NonLoopbackResolved(msg) => {
                SfError::new(SfErrorCode::NonLoopbackResolved, msg, false)
            }
            GuardError::MixedLoopbackResolved => SfError::new(
                SfErrorCode::MixedLoopbackResolved,
                "hostname resolved to both loopback and non-loopback addresses",
                false,
            ),
            GuardError::InvalidPath(msg) => SfError::new(SfErrorCode::InvalidPath, msg, false),
        }
    }
}

/// A loopback URL whose DNS (if any) has been resolved and pinned.
#[derive(Debug, Clone)]
struct VerifiedTarget {
    url: Url,
    host: String,
    port: u16,
    resolved: Vec<SocketAddr>,
}

fn strip_ipv6_brackets(host: &str) -> &str {
    host.strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(host)
}

fn ip_is_loopback(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4 == Ipv4Addr::LOCALHOST,
        IpAddr::V6(v6) => v6 == Ipv6Addr::LOCALHOST,
    }
}

fn host_is_allowed_name(host: &str) -> Result<(), GuardError> {
    // A trailing dot is a different DNS name and must never be normalized
    // into the allowlisted `localhost` spelling.
    let normalized = host.to_ascii_lowercase();
    if normalized == "localhost" {
        return Ok(());
    }
    let unbracketed = strip_ipv6_brackets(&normalized);
    if let Ok(ip) = unbracketed.parse::<IpAddr>() {
        if ip_is_loopback(ip) {
            return Ok(());
        }
        return Err(GuardError::LoopbackRequired(
            "literal address is not loopback".to_string(),
        ));
    }
    Err(GuardError::LoopbackRequired(
        "only 127.0.0.1, ::1 and localhost are allowed".to_string(),
    ))
}

fn validate_url_syntax(url: &Url) -> Result<(), GuardError> {
    let scheme = url.scheme().to_ascii_lowercase();
    if !matches!(scheme.as_str(), "http" | "https") {
        return Err(GuardError::LoopbackRequired(
            "only http(s) URLs are allowed".to_string(),
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(GuardError::InvalidUrl(
            "URL credentials are not allowed".to_string(),
        ));
    }
    if url.fragment().is_some() {
        return Err(GuardError::InvalidUrl(
            "URL fragments are not allowed".to_string(),
        ));
    }
    if url.query().is_some() {
        return Err(GuardError::InvalidUrl(
            "base URL must not contain a query string".to_string(),
        ));
    }
    let Some(host) = url.host_str() else {
        return Err(GuardError::InvalidUrl("URL host is missing".to_string()));
    };
    host_is_allowed_name(host)?;
    let port = url
        .port_or_known_default()
        .ok_or_else(|| GuardError::InvalidUrl("URL port is invalid".to_string()))?;
    if port == 0 {
        return Err(GuardError::InvalidUrl(
            "URL port must be non-zero".to_string(),
        ));
    }
    Ok(())
}

fn validate_base_url(value: &str) -> Result<Url, GuardError> {
    let url = Url::parse(value)
        .map_err(|_| GuardError::InvalidUrl("base URL must be a valid absolute URL".to_string()))?;
    validate_url_syntax(&url)?;
    if url.path() != "/" && !url.path().is_empty() {
        return Err(GuardError::InvalidUrl(
            "SF base URL must not contain a path".to_string(),
        ));
    }
    Ok(url)
}

async fn resolve_loopback(host: &str, port: u16) -> Result<Vec<SocketAddr>, GuardError> {
    host_is_allowed_name(host)?;
    let unbracketed = strip_ipv6_brackets(host);
    if let Ok(ip) = unbracketed.parse::<IpAddr>() {
        if !ip_is_loopback(ip) {
            return Err(GuardError::LoopbackRequired(
                "literal address is not loopback".to_string(),
            ));
        }
        return Ok(vec![SocketAddr::new(ip, port)]);
    }
    if host.eq_ignore_ascii_case("localhost") {
        let addrs = tokio::net::lookup_host(("localhost", port))
            .await
            .map_err(|_| GuardError::DnsResolutionFailed("localhost lookup failed".to_string()))?;
        return validate_resolved_addrs(addrs.collect(), port);
    }
    // `host_is_allowed_name` already rejected non-loopback names before the
    // localhost branch. This arm is defensive for odd spellings.
    Err(GuardError::LoopbackRequired(
        "only 127.0.0.1, ::1 and localhost are allowed".to_string(),
    ))
}

fn validate_resolved_addrs(
    resolved: Vec<SocketAddr>,
    port: u16,
) -> Result<Vec<SocketAddr>, GuardError> {
    if resolved.is_empty() {
        return Err(GuardError::DnsResolutionFailed(
            "hostname resolved to no addresses".to_string(),
        ));
    }
    let loopback_count = resolved
        .iter()
        .filter(|addr| ip_is_loopback(addr.ip()))
        .count();
    if loopback_count != resolved.len() {
        return Err(if loopback_count == 0 {
            GuardError::NonLoopbackResolved(
                "hostname resolved to a non-loopback address".to_string(),
            )
        } else {
            GuardError::MixedLoopbackResolved
        });
    }
    // Keep the validated addresses pinned to the exact target port.
    Ok(resolved
        .into_iter()
        .map(|addr| SocketAddr::new(addr.ip(), port))
        .collect())
}

async fn verify_target(url: &Url) -> Result<VerifiedTarget, GuardError> {
    validate_url_syntax(url)?;
    let host = url
        .host_str()
        .ok_or_else(|| GuardError::InvalidUrl("URL host is missing".to_string()))?
        .to_string();
    let port = url
        .port_or_known_default()
        .ok_or_else(|| GuardError::InvalidUrl("URL port is invalid".to_string()))?;
    let resolved = resolve_loopback(&host, port).await?;
    Ok(VerifiedTarget {
        url: url.clone(),
        host,
        port,
        resolved,
    })
}

#[cfg(test)]
fn is_loopback_http_origin(origin: &str, expected_port: u16) -> bool {
    let Ok(url) = Url::parse(origin) else {
        return false;
    };
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    if host_is_allowed_name(host).is_err() {
        return false;
    }
    url.port_or_known_default() == Some(expected_port)
}

fn decode_hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn validate_percent_encoding(input: &str, for_path: bool) -> Result<(), GuardError> {
    let bytes = input.as_bytes();
    let mut idx = 0usize;
    while idx < bytes.len() {
        if bytes[idx] == b'%' {
            if idx + 2 >= bytes.len() {
                return Err(GuardError::InvalidPath(
                    "incomplete percent-encoding in API path".to_string(),
                ));
            }
            let (Some(hi), Some(lo)) = (
                decode_hex_nibble(bytes[idx + 1]),
                decode_hex_nibble(bytes[idx + 2]),
            ) else {
                return Err(GuardError::InvalidPath(
                    "malformed percent-encoding in API path".to_string(),
                ));
            };
            let decoded = (hi << 4) | lo;
            if decoded < 0x20 || decoded == 0x7f {
                return Err(GuardError::InvalidPath(
                    "encoded control characters are not allowed".to_string(),
                ));
            }
            if for_path && matches!(decoded, b'.' | b'/' | b'\\' | b'?' | b'#' | b'%') {
                return Err(GuardError::InvalidPath(
                    "encoded path traversal or delimiter segments are not allowed".to_string(),
                ));
            }
            idx += 3;
        } else {
            idx += 1;
        }
    }
    Ok(())
}

/// Validate an SF API path. Only `/api/v1/*` and `/api/v2/*` are allowed.
/// Absolute URLs, path traversal, fragments/control characters/backslashes are
/// rejected so the base origin can never be escaped. Query strings permit
/// standard ISO timestamps (`:`) and valid percent-encoding while blocking
/// control characters (`%00`/`%0a`/`%0d`).
pub fn validate_api_path(path: &str) -> Result<String, SfError> {
    fn inner(path: &str) -> Result<(), GuardError> {
        if path.is_empty() || !path.starts_with('/') || path.starts_with("//") {
            return Err(GuardError::InvalidPath(
                "path must start with a single '/'".to_string(),
            ));
        }
        if path.contains('\\')
            || path
                .chars()
                .any(|ch| ch.is_control() || ch == ' ' || ch == '\t')
        {
            return Err(GuardError::InvalidPath(
                "path contains forbidden characters".to_string(),
            ));
        }
        if path.contains('#') {
            return Err(GuardError::InvalidPath(
                "path fragments are not allowed".to_string(),
            ));
        }
        let (path_part, query_part) = match path.split_once('?') {
            Some((p, q)) => (p, Some(q)),
            None => (path, None),
        };
        if path_part.contains("://") || path_part.contains("//") {
            return Err(GuardError::InvalidPath(
                "absolute or double-slash paths are not allowed".to_string(),
            ));
        }
        let first_segment = path_part[1..].split('/').next().unwrap_or("");
        if first_segment.contains(':') {
            return Err(GuardError::InvalidPath(
                "scheme-like path prefix is not allowed".to_string(),
            ));
        }
        if path_part
            .split('/')
            .any(|segment| segment == ".." || segment == ".")
        {
            return Err(GuardError::InvalidPath(
                "path traversal segments are not allowed".to_string(),
            ));
        }
        validate_percent_encoding(path_part, true)?;
        if let Some(query) = query_part {
            validate_percent_encoding(query, false)?;
        }
        if !(path_part.starts_with("/api/v1/") || path_part.starts_with("/api/v2/")) {
            return Err(GuardError::InvalidPath(
                "only /api/v1/* and /api/v2/* paths are allowed".to_string(),
            ));
        }
        Ok(())
    }
    inner(path)?;
    Ok(path.to_string())
}

/// Credential source abstraction so tests can inject deterministic tokens.
pub trait CredentialSource: Send + Sync {
    fn load(&self) -> Result<String, SfError>;

    /// Optional dynamic base URL discovered alongside credentials (e.g. `daemon.json`).
    fn load_base_url(&self) -> Result<Option<String>, SfError> {
        Ok(None)
    }

    /// Load token and optional dynamic base URL atomically from a single read
    /// when backed by a descriptor file.
    fn load_descriptor(&self) -> Result<(String, Option<String>), SfError> {
        let token = self.load()?;
        let base_url = self.load_base_url()?;
        Ok((token, base_url))
    }

    /// Describe the storage location for diagnostics without returning secrets.
    fn location_hint(&self) -> String {
        "injected credential source".to_string()
    }
}

/// Dynamic credentials discovered from SF's daemon descriptor on each call.
#[derive(Clone)]
pub struct DaemonDescriptorCredentialSource {
    descriptor_path: PathBuf,
}

impl fmt::Debug for DaemonDescriptorCredentialSource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DaemonDescriptorCredentialSource")
            .field("descriptor", &"daemon.json (path redacted)")
            .finish()
    }
}

impl DaemonDescriptorCredentialSource {
    /// Resolve the path using SF's `SF_HOME` / default home rule.
    pub fn discover() -> Self {
        Self::from_env(
            std::env::var_os("SF_HOME"),
            std::env::var_os("HOME"),
            std::env::var_os("USERPROFILE"),
        )
    }

    pub fn from_home(home: &Path) -> Self {
        Self {
            descriptor_path: home.join("daemon.json"),
        }
    }

    pub fn from_path(descriptor_path: PathBuf) -> Self {
        Self { descriptor_path }
    }

    fn from_env(
        sf_home: Option<std::ffi::OsString>,
        home: Option<std::ffi::OsString>,
        userprofile: Option<std::ffi::OsString>,
    ) -> Self {
        fn nonblank(value: std::ffi::OsString) -> Option<PathBuf> {
            let text = value.to_string_lossy();
            let trimmed = text.trim();
            (!trimmed.is_empty()).then(|| PathBuf::from(trimmed))
        }
        let base = sf_home
            .and_then(nonblank)
            .or_else(|| {
                // Mirror Node's `os.homedir()` environment precedence:
                // USERPROFILE first on Windows, HOME first elsewhere.
                #[cfg(windows)]
                let selected = userprofile
                    .and_then(nonblank)
                    .or_else(|| home.and_then(nonblank));
                #[cfg(not(windows))]
                let selected = home
                    .and_then(nonblank)
                    .or_else(|| userprofile.and_then(nonblank));
                selected.map(|home| home.join(".software-factory"))
            })
            .unwrap_or_else(|| PathBuf::from(".software-factory"));
        Self {
            descriptor_path: base.join("daemon.json"),
        }
    }

    pub fn descriptor_path(&self) -> &Path {
        &self.descriptor_path
    }
}

#[derive(Deserialize)]
struct DaemonDescriptorFile {
    token: Option<String>,
    url: Option<String>,
}

/// True when `path` is a symlink or any other reparse-point link.
///
/// Shared with [`crate::ad_probe`] so every descriptor reader applies the
/// same link rejection.
pub(crate) fn is_symlink_or_reparse_link(path: &Path, meta: &fs::Metadata) -> bool {
    meta.file_type().is_symlink() || fs::read_link(path).is_ok()
}

#[cfg(windows)]
pub(crate) fn verify_file_owned_by_current_user(file: &fs::File) -> Result<(), SfError> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_INSUFFICIENT_BUFFER, HANDLE};
    use windows_sys::Win32::Security::{
        EqualSid, GetKernelObjectSecurity, GetSecurityDescriptorOwner, GetTokenInformation,
        TokenOwner, TokenUser, OWNER_SECURITY_INFORMATION, PSID, TOKEN_OWNER, TOKEN_QUERY,
        TOKEN_USER,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    let raw_handle = file.as_raw_handle() as HANDLE;

    let mut needed: u32 = 0;
    unsafe {
        GetKernelObjectSecurity(
            raw_handle,
            OWNER_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            0,
            &mut needed,
        );
    }
    if needed == 0 {
        return Err(SfError::new(
            SfErrorCode::InvalidCredential,
            "unable to query SF daemon descriptor owner",
            false,
        ));
    }
    let mut sd_buf = vec![0u8; needed as usize];
    let ok = unsafe {
        GetKernelObjectSecurity(
            raw_handle,
            OWNER_SECURITY_INFORMATION,
            sd_buf.as_mut_ptr().cast(),
            needed,
            &mut needed,
        )
    };
    if ok == 0 {
        return Err(SfError::new(
            SfErrorCode::InvalidCredential,
            "unable to read SF daemon descriptor owner",
            false,
        ));
    }
    let mut file_owner_sid: PSID = std::ptr::null_mut();
    let mut defaulted: i32 = 0;
    let ok = unsafe {
        GetSecurityDescriptorOwner(
            sd_buf.as_mut_ptr().cast(),
            &mut file_owner_sid,
            &mut defaulted,
        )
    };
    if ok == 0 || file_owner_sid.is_null() {
        return Err(SfError::new(
            SfErrorCode::InvalidCredential,
            "SF daemon descriptor has no valid owner SID",
            false,
        ));
    }

    let mut token: HANDLE = std::ptr::null_mut();
    let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) };
    if ok == 0 || token.is_null() {
        return Err(SfError::new(
            SfErrorCode::InvalidCredential,
            "unable to inspect current process user token",
            false,
        ));
    }

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
    let _token_guard = HandleGuard(token);

    let query_token_buf = |info_class| -> Result<Vec<u8>, SfError> {
        let mut len: u32 = 0;
        let first =
            unsafe { GetTokenInformation(token, info_class, std::ptr::null_mut(), 0, &mut len) };
        if first != 0 || len == 0 {
            let last_err = std::io::Error::last_os_error().raw_os_error();
            if last_err != Some(ERROR_INSUFFICIENT_BUFFER as i32) || len == 0 {
                return Err(SfError::new(
                    SfErrorCode::InvalidCredential,
                    "unable to size current process user token info",
                    false,
                ));
            }
        }
        let mut buf = vec![0u8; len as usize];
        let second = unsafe {
            GetTokenInformation(token, info_class, buf.as_mut_ptr().cast(), len, &mut len)
        };
        if second == 0 {
            return Err(SfError::new(
                SfErrorCode::InvalidCredential,
                "unable to read current process user token info",
                false,
            ));
        }
        Ok(buf)
    };

    let user_buf = query_token_buf(TokenUser)?;
    let token_user = unsafe { &*(user_buf.as_ptr().cast::<TOKEN_USER>()) };
    if !token_user.User.Sid.is_null()
        && unsafe { EqualSid(file_owner_sid, token_user.User.Sid) != 0 }
    {
        return Ok(());
    }

    let owner_buf = query_token_buf(TokenOwner)?;
    let token_owner = unsafe { &*(owner_buf.as_ptr().cast::<TOKEN_OWNER>()) };
    if !token_owner.Owner.is_null() && unsafe { EqualSid(file_owner_sid, token_owner.Owner) != 0 } {
        return Ok(());
    }

    Err(SfError::new(
        SfErrorCode::InvalidCredential,
        "SF daemon descriptor is not owned by the current user",
        false,
    ))
}

#[cfg(unix)]
pub(crate) fn verify_file_owned_by_current_user(file: &fs::File) -> Result<(), SfError> {
    use std::os::unix::fs::MetadataExt;
    extern "C" {
        fn geteuid() -> u32;
    }
    let meta = file.metadata().map_err(|err| {
        SfError::new(
            SfErrorCode::CredentialUnavailable,
            format!("unable to stat SF daemon descriptor: {}", err.kind()),
            true,
        )
    })?;
    let current_uid = unsafe { geteuid() };
    if meta.uid() != current_uid {
        return Err(SfError::new(
            SfErrorCode::InvalidCredential,
            "SF daemon descriptor is not owned by the current user",
            false,
        ));
    }
    Ok(())
}

#[cfg(not(any(windows, unix)))]
pub(crate) fn verify_file_owned_by_current_user(_file: &fs::File) -> Result<(), SfError> {
    Ok(())
}

fn read_daemon_descriptor_raw(path: &Path) -> Result<String, SfError> {
    use std::io::Read;

    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err(SfError::new(
            SfErrorCode::InvalidCredential,
            "SF daemon descriptor path must not contain parent traversal",
            false,
        ));
    }

    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        let parent_meta = fs::symlink_metadata(parent).map_err(|err| {
            SfError::new(
                SfErrorCode::CredentialUnavailable,
                format!("unable to inspect SF daemon directory: {}", err.kind()),
                true,
            )
        })?;
        if is_symlink_or_reparse_link(parent, &parent_meta) {
            return Err(SfError::new(
                SfErrorCode::InvalidCredential,
                "SF daemon descriptor directory must not be a symlink",
                false,
            ));
        }
        if !parent_meta.is_dir() {
            return Err(SfError::new(
                SfErrorCode::InvalidCredential,
                "SF daemon descriptor parent is not a directory",
                false,
            ));
        }
    }

    let meta = fs::symlink_metadata(path).map_err(|err| {
        SfError::new(
            SfErrorCode::CredentialUnavailable,
            format!("unable to read SF daemon descriptor: {}", err.kind()),
            true,
        )
    })?;
    if is_symlink_or_reparse_link(path, &meta) {
        return Err(SfError::new(
            SfErrorCode::InvalidCredential,
            "SF daemon descriptor must not be a symlink",
            false,
        ));
    }
    if !meta.is_file() {
        return Err(SfError::new(
            SfErrorCode::InvalidCredential,
            "SF daemon descriptor must be a regular file",
            false,
        ));
    }
    if meta.len() > MAX_DAEMON_DESCRIPTOR_BYTES {
        return Err(SfError::new(
            SfErrorCode::CredentialFormat,
            "SF daemon descriptor exceeds maximum allowed size",
            false,
        ));
    }

    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        let canon_parent = fs::canonicalize(parent).map_err(|err| {
            SfError::new(
                SfErrorCode::CredentialUnavailable,
                format!("unable to resolve SF daemon directory: {}", err.kind()),
                true,
            )
        })?;
        let canon_file = fs::canonicalize(path).map_err(|err| {
            SfError::new(
                SfErrorCode::CredentialUnavailable,
                format!("unable to resolve SF daemon descriptor: {}", err.kind()),
                true,
            )
        })?;
        if canon_file.parent() != Some(canon_parent.as_path()) {
            return Err(SfError::new(
                SfErrorCode::InvalidCredential,
                "SF daemon descriptor escaped its parent directory",
                false,
            ));
        }
    }

    let file = fs::File::open(path).map_err(|err| {
        SfError::new(
            SfErrorCode::CredentialUnavailable,
            format!("unable to read SF daemon descriptor: {}", err.kind()),
            true,
        )
    })?;
    let open_meta = file.metadata().map_err(|err| {
        SfError::new(
            SfErrorCode::CredentialUnavailable,
            format!("unable to inspect SF daemon descriptor: {}", err.kind()),
            true,
        )
    })?;
    if !open_meta.is_file() {
        return Err(SfError::new(
            SfErrorCode::InvalidCredential,
            "SF daemon descriptor must be a regular file",
            false,
        ));
    }
    if open_meta.len() > MAX_DAEMON_DESCRIPTOR_BYTES {
        return Err(SfError::new(
            SfErrorCode::CredentialFormat,
            "SF daemon descriptor exceeds maximum allowed size",
            false,
        ));
    }
    verify_file_owned_by_current_user(&file)?;

    let mut raw = Vec::new();
    file.take(MAX_DAEMON_DESCRIPTOR_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|err| {
            SfError::new(
                SfErrorCode::CredentialUnavailable,
                format!("unable to read SF daemon descriptor: {}", err.kind()),
                true,
            )
        })?;
    if raw.len() as u64 > MAX_DAEMON_DESCRIPTOR_BYTES {
        return Err(SfError::new(
            SfErrorCode::CredentialFormat,
            "SF daemon descriptor exceeds maximum allowed size",
            false,
        ));
    }
    String::from_utf8(raw).map_err(|_| {
        SfError::new(
            SfErrorCode::CredentialFormat,
            "SF daemon descriptor is not valid UTF-8",
            false,
        )
    })
}

impl DaemonDescriptorCredentialSource {
    fn read_descriptor(&self) -> Result<DaemonDescriptorFile, SfError> {
        let raw = read_daemon_descriptor_raw(&self.descriptor_path)?;
        serde_json::from_str(&raw).map_err(|_| {
            SfError::new(
                SfErrorCode::CredentialFormat,
                "SF daemon descriptor has invalid JSON shape",
                false,
            )
        })
    }
}

impl CredentialSource for DaemonDescriptorCredentialSource {
    fn load(&self) -> Result<String, SfError> {
        let descriptor = self.read_descriptor()?;
        let token = descriptor.token.unwrap_or_default().trim().to_string();
        if token.is_empty() {
            return Err(SfError::new(
                SfErrorCode::InvalidCredential,
                "SF daemon descriptor does not contain a usable token",
                false,
            ));
        }
        Ok(token)
    }

    fn load_base_url(&self) -> Result<Option<String>, SfError> {
        let descriptor = self.read_descriptor()?;
        let url = descriptor
            .url
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                SfError::new(
                    SfErrorCode::CredentialFormat,
                    "SF daemon descriptor has no url",
                    false,
                )
            })?;
        Ok(Some(url.to_string()))
    }

    fn load_descriptor(&self) -> Result<(String, Option<String>), SfError> {
        let descriptor = self.read_descriptor()?;
        let token = descriptor.token.unwrap_or_default().trim().to_string();
        if token.is_empty() {
            return Err(SfError::new(
                SfErrorCode::InvalidCredential,
                "SF daemon descriptor does not contain a usable token",
                false,
            ));
        }
        let url = descriptor
            .url
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                SfError::new(
                    SfErrorCode::CredentialFormat,
                    "SF daemon descriptor has no url",
                    false,
                )
            })?;
        Ok((token, Some(url.to_string())))
    }

    fn location_hint(&self) -> String {
        "SF_HOME/daemon.json or ~/.software-factory/daemon.json".to_string()
    }
}

/// Credential source backed by a fixed in-memory value. Intended for tests and
/// explicitly injected callers; never serializes the token.
pub struct StaticCredentialSource {
    token: String,
}

impl StaticCredentialSource {
    pub fn new(token: impl Into<String>) -> Self {
        Self {
            token: token.into(),
        }
    }
}

impl fmt::Debug for StaticCredentialSource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StaticCredentialSource")
            .field("token", &"REDACTED")
            .finish()
    }
}

impl CredentialSource for StaticCredentialSource {
    fn load(&self) -> Result<String, SfError> {
        if self.token.trim().is_empty() {
            return Err(SfError::new(
                SfErrorCode::InvalidCredential,
                "credential source is empty",
                false,
            ));
        }
        Ok(self.token.clone())
    }
}

/// Credential source that rotates between values on each read. Used to prove
/// that a 401 on a read refreshes and retries exactly once.
pub struct RotatingCredentialSource {
    tokens: Vec<String>,
    reads: std::sync::atomic::AtomicUsize,
}

impl RotatingCredentialSource {
    pub fn new(tokens: impl IntoIterator<Item = impl Into<String>>) -> Self {
        Self {
            tokens: tokens.into_iter().map(Into::into).collect(),
            reads: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    pub fn reads(&self) -> usize {
        self.reads.load(std::sync::atomic::Ordering::SeqCst)
    }
}

impl fmt::Debug for RotatingCredentialSource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RotatingCredentialSource")
            .field("token_count", &self.tokens.len())
            .field("reads", &self.reads())
            .finish()
    }
}

impl CredentialSource for RotatingCredentialSource {
    fn load(&self) -> Result<String, SfError> {
        if self.tokens.is_empty() {
            return Err(SfError::new(
                SfErrorCode::InvalidCredential,
                "credential rotation source is empty",
                false,
            ));
        }
        let index = self
            .reads
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            .min(self.tokens.len() - 1);
        Ok(self.tokens[index].clone())
    }
}

/// How a token should be attached to an outgoing request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthMode {
    None,
    /// Oxidized `Authorization: Bearer` (read-only endpoints).
    BearerIfAvailable,
    /// Required bearer for writes, traces and all `/api/v2/*`.
    RequiredBearer,
}

/// Configuration for [`SfClient`].
#[derive(Clone)]
pub struct SfClientConfig {
    /// Optional mock/override base URL (must still be loopback).
    pub base_url: Option<String>,
    pub credential_source: Arc<dyn CredentialSource>,
    pub timeout: Duration,
    pub ws_idle_timeout: Duration,
    pub buffer: BufferConfig,
}

impl fmt::Debug for SfClientConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SfClientConfig")
            .field("base_url", &"redacted")
            .field("credential_source", &self.credential_source.location_hint())
            .field("timeout", &self.timeout)
            .field("ws_idle_timeout", &self.ws_idle_timeout)
            .field("buffer", &self.buffer)
            .finish()
    }
}

impl SfClientConfig {
    pub fn with_static_base(base_url: impl Into<String>, token: impl Into<String>) -> Self {
        Self {
            base_url: Some(base_url.into()),
            credential_source: Arc::new(StaticCredentialSource::new(token)),
            timeout: DEFAULT_TIMEOUT,
            ws_idle_timeout: DEFAULT_WS_IDLE_TIMEOUT,
            buffer: BufferConfig::default(),
        }
    }

    pub fn from_daemon_descriptor() -> Self {
        Self {
            base_url: None,
            credential_source: Arc::new(DaemonDescriptorCredentialSource::discover()),
            timeout: DEFAULT_TIMEOUT,
            ws_idle_timeout: DEFAULT_WS_IDLE_TIMEOUT,
            buffer: BufferConfig::default(),
        }
    }
}

/// Response of a REST call. The JSON value is already sanitized.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestResponse {
    pub status: u16,
    pub body: Value,
    pub retried_after_refresh: bool,
}

/// Loopback SF API client.
#[derive(Clone)]
pub struct SfClient {
    config: SfClientConfig,
}

impl fmt::Debug for SfClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SfClient")
            .field("config", &self.config)
            .finish()
    }
}

impl SfClient {
    pub fn new(config: SfClientConfig) -> Self {
        Self { config }
    }

    pub fn config(&self) -> &SfClientConfig {
        &self.config
    }

    fn resolve_dynamic_base_url(&self) -> Result<String, SfError> {
        if let Some(url) = self.config.credential_source.load_base_url()? {
            return Ok(url);
        }
        DaemonDescriptorCredentialSource::discover()
            .load_base_url()?
            .ok_or_else(|| {
                SfError::new(
                    SfErrorCode::CredentialFormat,
                    "SF daemon descriptor has no url",
                    false,
                )
            })
    }

    async fn resolve_target_and_token(
        &self,
        auth_mode: AuthMode,
    ) -> Result<(VerifiedTarget, Option<String>), SfError> {
        let (candidate_url, token) = match (&self.config.base_url, auth_mode) {
            (Some(url), AuthMode::None) => (url.clone(), None),
            (Some(url), AuthMode::BearerIfAvailable) => (url.clone(), self.load_token().ok()),
            (Some(url), AuthMode::RequiredBearer) => (url.clone(), Some(self.load_token()?)),
            (None, AuthMode::None) => (self.resolve_dynamic_base_url()?, None),
            (None, AuthMode::BearerIfAvailable) => {
                match self.config.credential_source.load_descriptor() {
                    Ok((raw_token, Some(url))) => (url, sanitize_loaded_token(&raw_token).ok()),
                    Ok((raw_token, None)) => (
                        self.resolve_dynamic_base_url()?,
                        sanitize_loaded_token(&raw_token).ok(),
                    ),
                    Err(_) => (self.resolve_dynamic_base_url()?, None),
                }
            }
            (None, AuthMode::RequiredBearer) => {
                let (raw_token, maybe_url) = self.config.credential_source.load_descriptor()?;
                let token = sanitize_loaded_token(&raw_token)?;
                let url = match maybe_url {
                    Some(url) => url,
                    None => self.resolve_dynamic_base_url()?,
                };
                (url, Some(token))
            }
        };
        let url = validate_base_url(&candidate_url)?;
        let target = verify_target(&url).await?;
        Ok((target, token))
    }

    fn load_token(&self) -> Result<String, SfError> {
        let token = self.config.credential_source.load()?;
        sanitize_loaded_token(&token)
    }

    fn build_http_client_inner(
        &self,
        target: &VerifiedTarget,
        total_timeout: Option<Duration>,
    ) -> Result<ReqwestClient, SfError> {
        let mut builder = ReqwestClient::builder()
            .redirect(Policy::none())
            .no_proxy()
            .connect_timeout(self.config.timeout.min(Duration::from_secs(5)));
        if let Some(timeout_duration) = total_timeout {
            builder = builder.timeout(timeout_duration);
        }
        // Pin the connection to the already-verified loopback result. This
        // prevents DNS rebinding between validation and connect. The Host
        // header still carries the original hostname/port.
        if target.host.eq_ignore_ascii_case("localhost") {
            builder = builder.resolve_to_addrs("localhost", &target.resolved);
        }
        builder.build().map_err(|_| {
            SfError::new(
                SfErrorCode::ConnectFailed,
                "failed to construct loopback HTTP client",
                true,
            )
        })
    }

    fn build_http_client(&self, target: &VerifiedTarget) -> Result<ReqwestClient, SfError> {
        self.build_http_client_inner(target, Some(self.config.timeout))
    }

    fn build_sse_http_client(&self, target: &VerifiedTarget) -> Result<ReqwestClient, SfError> {
        // SSE streams are long-lived; do not attach a global total-request
        // timeout. Handshake timeout is enforced around `.send()` and read
        // idle timeout is enforced per chunk in `SseSession::next_item`.
        self.build_http_client_inner(target, None)
    }

    fn request_url(target: &VerifiedTarget, path: &str) -> Result<Url, SfError> {
        let validated = validate_api_path(path)?;
        let url = target.url.join(&validated).map_err(|_| {
            SfError::new(
                SfErrorCode::InvalidUrl,
                "failed to build request URL",
                false,
            )
        })?;
        if let Some(host) = url.host_str() {
            if host_is_allowed_name(host).is_err() {
                return Err(SfError::new(
                    SfErrorCode::LoopbackRequired,
                    "request URL escaped the loopback host",
                    false,
                ));
            }
        }
        if url.port_or_known_default() != Some(target.port) {
            return Err(SfError::new(
                SfErrorCode::InvalidUrl,
                "request URL changed the validated port",
                false,
            ));
        }
        Ok(url)
    }

    fn bearer_header(token: &str) -> Result<HeaderValue, SfError> {
        let mut value = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| {
            SfError::new(
                SfErrorCode::InvalidCredential,
                "credential contains characters not valid in an HTTP header",
                false,
            )
        })?;
        value.set_sensitive(true);
        Ok(value)
    }

    /// Execute a JSON REST request.
    ///
    /// `auth_mode` controls which calls send credentials. A write request
    /// (`POST`/`PUT`/`PATCH`/`DELETE`) always uses [`AuthMode::RequiredBearer`]
    /// and is never retried after a 401.
    pub async fn request_json(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        auth_mode: AuthMode,
    ) -> Result<RestResponse, SfError> {
        validate_api_path(path)?;
        let is_write = !matches!(method, Method::GET | Method::HEAD);
        if is_write && auth_mode != AuthMode::RequiredBearer {
            // Do not permit a caller to configure an unauthenticated write.
            return Err(SfError::new(
                SfErrorCode::InvalidPath,
                "write requests require RequiredBearer authentication",
                false,
            ));
        }
        // SF enforces write authentication on every /api/v2/* route, including
        // reads. Upgrade v2 GET/HEAD requests so they never omit credentials.
        let effective_auth = if path.starts_with("/api/v2/") {
            AuthMode::RequiredBearer
        } else {
            auth_mode
        };

        let mut attempt = 0u8;
        let mut refreshed = false;
        loop {
            let (target, token) = self.resolve_target_and_token(effective_auth).await?;
            let url = Self::request_url(&target, path)?;
            let client = self.build_http_client(&target)?;

            let mut builder = client.request(method.clone(), url);
            if let Some(token) = token.as_deref() {
                builder = builder.header(AUTHORIZATION, Self::bearer_header(token)?);
            }
            if let Some(body) = body {
                builder = builder.header(CONTENT_TYPE, "application/json").json(body);
            }
            let result = timeout(self.config.timeout, builder.send()).await;
            let response = match result {
                Ok(Ok(response)) => response,
                Ok(Err(err)) => return Err(classify_reqwest_error(&err)),
                Err(_) => {
                    return Err(SfError::new(
                        SfErrorCode::Timeout,
                        "SF request timed out",
                        true,
                    ))
                }
            };

            if response.status().is_redirection() {
                return Err(SfError::new(
                    SfErrorCode::RedirectBlocked,
                    "SF redirects are blocked for loopback safety",
                    false,
                )
                .with_status(response.status().as_u16()));
            }

            if response.status() == StatusCode::UNAUTHORIZED {
                if !is_write && attempt == 0 && effective_auth != AuthMode::None {
                    attempt = 1;
                    refreshed = true;
                    continue;
                }
                let err = map_status(response.status());
                return Err(if refreshed { err.after_refresh() } else { err });
            }

            let status = response.status();
            if !status.is_success() {
                let sanitized_body = match read_bounded_body(
                    response,
                    MAX_ERROR_BODY_BYTES,
                    self.config.timeout,
                    true,
                )
                .await
                {
                    Ok(bytes) => sanitize_body_prefix(&bytes),
                    Err(_) => String::new(),
                };
                let mut err = map_status(status);
                if !sanitized_body.is_empty() && effective_auth != AuthMode::None {
                    err.message = sanitize_text(&format!("{}: {}", err.message, sanitized_body));
                }
                if refreshed {
                    err = err.after_refresh();
                }
                return Err(err);
            }
            let bytes =
                read_bounded_body(response, MAX_REST_BODY_BYTES, self.config.timeout, false)
                    .await?;

            let body = if bytes.is_empty() {
                Value::Null
            } else {
                match serde_json::from_slice::<Value>(&bytes) {
                    Ok(value) => sanitize_json(&value),
                    Err(_) => {
                        return Err(SfError::new(
                            SfErrorCode::Protocol,
                            "SF returned a non-JSON response",
                            false,
                        )
                        .with_status(status.as_u16()))
                    }
                }
            };
            return Ok(RestResponse {
                status: status.as_u16(),
                body,
                retried_after_refresh: refreshed,
            });
        }
    }

    pub async fn get_json(&self, path: &str, auth_mode: AuthMode) -> Result<RestResponse, SfError> {
        self.request_json(Method::GET, path, None, auth_mode).await
    }

    pub async fn post_json(&self, path: &str, body: &Value) -> Result<RestResponse, SfError> {
        self.request_json(Method::POST, path, Some(body), AuthMode::RequiredBearer)
            .await
    }

    pub async fn put_json(&self, path: &str, body: &Value) -> Result<RestResponse, SfError> {
        self.request_json(Method::PUT, path, Some(body), AuthMode::RequiredBearer)
            .await
    }

    pub async fn delete_json(&self, path: &str) -> Result<RestResponse, SfError> {
        self.request_json(Method::DELETE, path, None, AuthMode::RequiredBearer)
            .await
    }

    /// Typed helper that deserializes and sanitizes a JSON response.
    pub async fn get_typed<T: DeserializeOwned>(
        &self,
        path: &str,
        auth_mode: AuthMode,
    ) -> Result<T, SfError> {
        let response = self.get_json(path, auth_mode).await?;
        deserialize_sanitized(&response.body)
    }

    /// Discover the current SF daemon descriptor and return its sanitized
    /// connection metadata (without token).
    pub fn discover_descriptor() -> Result<DaemonSummary, SfError> {
        let source = DaemonDescriptorCredentialSource::discover();
        Self::discover_descriptor_from(&source)
    }

    /// Discover sanitized daemon connection metadata from an explicit
    /// descriptor source using the same symlink/owner/size validation rules.
    pub fn discover_descriptor_from(
        source: &DaemonDescriptorCredentialSource,
    ) -> Result<DaemonSummary, SfError> {
        let descriptor = source.read_descriptor()?;
        let url = descriptor
            .url
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                SfError::new(
                    SfErrorCode::CredentialFormat,
                    "SF daemon descriptor has no url",
                    false,
                )
            })?;
        let validated = validate_base_url(url)?;
        Ok(DaemonSummary {
            url: sanitized_url(&validated),
            host: strip_ipv6_brackets(validated.host_str().unwrap_or_default()).to_string(),
            port: validated.port_or_known_default().unwrap_or_default(),
            has_token: descriptor
                .token
                .as_deref()
                .is_some_and(|token| !token.trim().is_empty()),
        })
    }
}

fn sanitize_loaded_token(raw: &str) -> Result<String, SfError> {
    let token = raw.trim().to_string();
    if token.is_empty() || token.chars().any(|ch| ch.is_control()) {
        return Err(SfError::new(
            SfErrorCode::InvalidCredential,
            "credential source returned an empty or invalid token",
            false,
        ));
    }
    Ok(token)
}

async fn read_bounded_body(
    mut response: reqwest::Response,
    max_bytes: usize,
    total_timeout: Duration,
    truncate_on_limit: bool,
) -> Result<Vec<u8>, SfError> {
    let deadline = tokio::time::Instant::now() + total_timeout;
    let mut out = Vec::new();
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(SfError::new(
                SfErrorCode::Timeout,
                "SF response body timed out",
                true,
            ));
        }
        let chunk = match timeout(remaining, response.chunk()).await {
            Ok(Ok(Some(chunk))) => chunk,
            Ok(Ok(None)) => break,
            Ok(Err(err)) => return Err(classify_reqwest_error(&err)),
            Err(_) => {
                return Err(SfError::new(
                    SfErrorCode::Timeout,
                    "SF response body timed out",
                    true,
                ))
            }
        };
        if out.len().saturating_add(chunk.len()) > max_bytes {
            if truncate_on_limit {
                let take = max_bytes.saturating_sub(out.len());
                out.extend_from_slice(&chunk[..take]);
                break;
            }
            return Err(SfError::new(
                SfErrorCode::BufferRejected,
                "SF response body exceeded maximum allowed size",
                false,
            ));
        }
        out.extend_from_slice(&chunk);
        if truncate_on_limit && out.len() >= max_bytes {
            break;
        }
    }
    Ok(out)
}

/// Safe daemon summary for diagnostics (no token or user path).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonSummary {
    pub url: String,
    pub host: String,
    pub port: u16,
    pub has_token: bool,
}

fn sanitized_url(url: &Url) -> String {
    let mut copy = url.clone();
    copy.set_username("").ok();
    copy.set_password(None).ok();
    sanitize_text(copy.as_str())
}

fn sanitize_body_prefix(bytes: &[u8]) -> String {
    let slice = &bytes[..bytes.len().min(MAX_ERROR_BODY_BYTES)];
    sanitize_text(&String::from_utf8_lossy(slice))
}

fn last_event_id_header(seq: u64) -> Result<HeaderValue, SfError> {
    HeaderValue::from_str(&seq.to_string())
        .map_err(|_| SfError::new(SfErrorCode::Protocol, "invalid Last-Event-ID cursor", false))
}

fn map_status(status: StatusCode) -> SfError {
    let code = match status {
        StatusCode::UNAUTHORIZED => SfErrorCode::Unauthorized,
        StatusCode::FORBIDDEN => SfErrorCode::Forbidden,
        StatusCode::NOT_FOUND => SfErrorCode::NotFound,
        StatusCode::CONFLICT => SfErrorCode::Conflict,
        StatusCode::TOO_MANY_REQUESTS => SfErrorCode::RateLimited,
        s if s.is_server_error() => SfErrorCode::UpstreamServer,
        _ => SfErrorCode::HttpFailure,
    };
    let retryable = matches!(code, SfErrorCode::RateLimited | SfErrorCode::UpstreamServer);
    SfError::new(
        code,
        format!("SF request failed with HTTP {}", status.as_u16()),
        retryable,
    )
    .with_status(status.as_u16())
}

fn classify_reqwest_error(err: &reqwest::Error) -> SfError {
    if err.is_timeout() {
        return SfError::new(SfErrorCode::Timeout, "SF request timed out", true);
    }
    if err.is_redirect() {
        return SfError::new(
            SfErrorCode::RedirectBlocked,
            "SF redirects are blocked for loopback safety",
            false,
        );
    }
    if err.is_connect() {
        return SfError::new(
            SfErrorCode::ConnectFailed,
            "unable to connect to the loopback SF daemon",
            true,
        );
    }
    if err.is_body() || err.is_decode() {
        return SfError::new(
            SfErrorCode::Protocol,
            "SF response could not be decoded",
            false,
        );
    }
    SfError::new(SfErrorCode::HttpFailure, "SF request failed", true)
}

fn deserialize_sanitized<T: DeserializeOwned>(value: &Value) -> Result<T, SfError> {
    serde_json::from_value(value.clone()).map_err(|_| {
        SfError::new(
            SfErrorCode::Protocol,
            "SF response did not match the expected contract",
            false,
        )
    })
}

/// Expose URL validation for downstream IPC policy checks.
pub fn validate_loopback_base_url(value: &str) -> Result<String, SfError> {
    let url = validate_base_url(value)?;
    Ok(sanitized_url(&url))
}

/// Asynchronous loopback validation helper (performs DNS checks for localhost).
pub async fn validate_loopback_base_url_async(value: &str) -> Result<String, SfError> {
    let url = validate_base_url(value)?;
    verify_target(&url).await?;
    Ok(sanitized_url(&url))
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------

/// A connected SF WebSocket with sanitized sends/receives.
pub struct SfWsConnection {
    stream: tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    retried_after_refresh: bool,
}

impl fmt::Debug for SfWsConnection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SfWsConnection")
            .field("retried_after_refresh", &self.retried_after_refresh)
            .finish()
    }
}

impl SfClient {
    /// Build the WS URL from the validated base target and enforce the exact SF
    /// `/api/v1/ws` path. Tokens are never placed in the URL.
    fn websocket_target(target: &VerifiedTarget) -> Result<(Url, String), SfError> {
        let mut ws = target.url.clone();
        let scheme = match ws.scheme() {
            "http" => "ws",
            // The pinned loopback transport is plain TCP; refusing https here
            // avoids downgrading an explicitly TLS-protected base URL.
            "https" => {
                return Err(SfError::new(
                    SfErrorCode::InvalidUrl,
                    "loopback WebSocket transport requires an http base URL",
                    false,
                ))
            }
            _ => {
                return Err(SfError::new(
                    SfErrorCode::LoopbackRequired,
                    "WebSocket requires an http(s) base URL",
                    false,
                ))
            }
        };
        ws.set_scheme(scheme).map_err(|_| {
            SfError::new(SfErrorCode::InvalidUrl, "failed to derive WS scheme", false)
        })?;
        ws.set_path("/api/v1/ws");
        ws.set_query(None);
        let wire_host = match ws.host_str() {
            Some(host) => {
                let unbracketed = strip_ipv6_brackets(host);
                if unbracketed.contains(':') {
                    format!("[{unbracketed}]:{}", target.port)
                } else {
                    format!("{unbracketed}:{}", target.port)
                }
            }
            None => {
                return Err(SfError::new(
                    SfErrorCode::InvalidUrl,
                    "WS host is missing",
                    false,
                ))
            }
        };
        Ok((ws, wire_host))
    }

    async fn connect_ws_once(
        ws_url: &Url,
        wire_authority: &str,
        pinned: SocketAddr,
        token: &str,
        idle_timeout: Duration,
    ) -> Result<
        (
            tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
            u16,
        ),
        SfError,
    > {
        let tcp = timeout(idle_timeout, TcpStream::connect(pinned))
            .await
            .map_err(|_| SfError::new(SfErrorCode::Timeout, "WebSocket connect timed out", true))?
            .map_err(|_| {
                SfError::new(
                    SfErrorCode::ConnectFailed,
                    "WebSocket loopback connection failed",
                    true,
                )
            })?;
        let mut request: Request<()> = ws_url.to_string().into_client_request().map_err(|_| {
            SfError::new(
                SfErrorCode::InvalidUrl,
                "failed to construct WebSocket request",
                false,
            )
        })?;
        request.headers_mut().insert(
            "host",
            HeaderValue::from_str(wire_authority).map_err(|_| {
                SfError::new(SfErrorCode::InvalidUrl, "invalid WS Host header", false)
            })?,
        );
        request.headers_mut().insert(
            "origin",
            HeaderValue::from_str(&format!("http://{wire_authority}")).map_err(|_| {
                SfError::new(SfErrorCode::InvalidUrl, "invalid WS Origin header", false)
            })?,
        );
        request
            .headers_mut()
            .insert("authorization", SfClient::bearer_header(token)?);
        request
            .headers_mut()
            .insert("sec-websocket-protocol", HeaderValue::from_static("sf-ws"));
        let (stream, response) =
            timeout(idle_timeout, tokio_tungstenite::client_async(request, tcp))
                .await
                .map_err(|_| {
                    SfError::new(SfErrorCode::Timeout, "WebSocket handshake timed out", true)
                })?
                .map_err(|err| match err {
                    tokio_tungstenite::tungstenite::Error::Http(response) => {
                        if response.status().is_redirection() {
                            SfError::new(
                                SfErrorCode::RedirectBlocked,
                                "WebSocket redirects are blocked for loopback safety",
                                false,
                            )
                            .with_status(response.status().as_u16())
                        } else {
                            map_status(response.status())
                        }
                    }
                    tokio_tungstenite::tungstenite::Error::Io(_)
                    | tokio_tungstenite::tungstenite::Error::ConnectionClosed
                    | tokio_tungstenite::tungstenite::Error::AlreadyClosed => SfError::new(
                        SfErrorCode::ConnectionClosed,
                        "WebSocket handshake connection closed",
                        true,
                    ),
                    _ => SfError::new(SfErrorCode::Protocol, "WebSocket handshake failed", false),
                })?;
        let status = response.status().as_u16();
        Ok((stream, status))
    }

    /// Connect to `/api/v1/ws` with an Authorization header.
    ///
    /// A 401 rejects the connection and triggers exactly one credential reload
    /// (including dynamic target URL/port refresh) and reconnect attempt (WS
    /// subscriptions are read-only). Tokens are never appended to the URL or
    /// logged.
    pub async fn connect_ws(&self) -> Result<SfWsConnection, SfError> {
        let mut attempt = 0u8;
        let mut refreshed = false;
        loop {
            let (target, token) = self
                .resolve_target_and_token(AuthMode::RequiredBearer)
                .await?;
            let token = token.ok_or_else(|| {
                SfError::new(
                    SfErrorCode::InvalidCredential,
                    "credential source returned no token",
                    false,
                )
            })?;
            let (ws_url, wire_authority) = Self::websocket_target(&target)?;
            if target.resolved.is_empty() {
                return Err(SfError::new(
                    SfErrorCode::NonLoopbackResolved,
                    "no loopback address available for WebSocket",
                    false,
                ));
            }
            let mut outcome = None;
            for pinned in &target.resolved {
                match Self::connect_ws_once(
                    &ws_url,
                    &wire_authority,
                    *pinned,
                    &token,
                    self.config.ws_idle_timeout,
                )
                .await
                {
                    Ok(stream) => {
                        outcome = Some(Ok(stream));
                        break;
                    }
                    Err(err) => {
                        let retryable = err.code == SfErrorCode::ConnectFailed;
                        outcome = Some(Err(err));
                        if !retryable {
                            break;
                        }
                    }
                }
            }
            match outcome.expect("resolved list is non-empty") {
                Ok((stream, _)) => {
                    return Ok(SfWsConnection {
                        stream,
                        retried_after_refresh: refreshed,
                    })
                }
                Err(err) if err.status == Some(401) && attempt == 0 => {
                    attempt = 1;
                    refreshed = true;
                    continue;
                }
                Err(mut err) => {
                    if refreshed {
                        err = err.after_refresh();
                    }
                    return Err(err);
                }
            }
        }
    }
}

impl SfWsConnection {
    pub fn retried_after_refresh(&self) -> bool {
        self.retried_after_refresh
    }

    /// Send a sanitized JSON control frame (e.g. `subscribe` or `ping`).
    pub async fn send_json(&mut self, message: &Value) -> Result<(), SfError> {
        let safe = sanitize_json(message).to_string();
        timeout(
            Duration::from_secs(5),
            self.stream.send(Message::Text(safe.into())),
        )
        .await
        .map_err(|_| SfError::new(SfErrorCode::Timeout, "WebSocket send timed out", true))?
        .map_err(|_| SfError::new(SfErrorCode::ConnectionClosed, "WebSocket send failed", true))
    }

    /// Read the next non-control text frame, with a bounded idle timeout.
    pub async fn recv_json(&mut self, idle_timeout: Duration) -> Result<Value, SfError> {
        loop {
            let next = timeout(idle_timeout, self.stream.next())
                .await
                .map_err(|_| SfError::new(SfErrorCode::Timeout, "WebSocket idle timeout", true))?;
            let Some(frame) = next else {
                return Err(SfError::new(
                    SfErrorCode::ConnectionClosed,
                    "WebSocket closed by peer",
                    true,
                ));
            };
            match frame {
                Ok(Message::Text(text)) => {
                    let value: Value = serde_json::from_str(text.as_str()).map_err(|_| {
                        SfError::new(
                            SfErrorCode::Protocol,
                            "WebSocket text frame is not valid JSON",
                            false,
                        )
                    })?;
                    return Ok(sanitize_json(&value));
                }
                Ok(Message::Binary(_)) => {
                    return Err(SfError::new(
                        SfErrorCode::Protocol,
                        "unexpected binary WebSocket frame",
                        false,
                    ))
                }
                Ok(Message::Ping(payload)) => {
                    let _ = timeout(
                        Duration::from_secs(2),
                        self.stream.send(Message::Pong(payload)),
                    )
                    .await;
                }
                Ok(Message::Pong(_)) | Ok(Message::Frame(_)) => continue,
                Ok(Message::Close(_)) => {
                    return Err(SfError::new(
                        SfErrorCode::ConnectionClosed,
                        "WebSocket closed by peer",
                        true,
                    ))
                }
                Err(_) => {
                    return Err(SfError::new(
                        SfErrorCode::ConnectionClosed,
                        "WebSocket transport closed",
                        true,
                    ))
                }
            }
        }
    }

    /// Send a close frame and drop the underlying TCP stream.
    pub async fn close(mut self) {
        let _ = timeout(Duration::from_secs(2), self.stream.close(None)).await;
    }
}

/// Reconnect helper for WS consumers: reconnects and submits the desired
/// subscription after a transport close, with a bounded number of attempts.
#[derive(Debug, Clone)]
pub struct WsReconnectPolicy {
    pub max_attempts: u32,
    pub backoff: Duration,
}

impl Default for WsReconnectPolicy {
    fn default() -> Self {
        Self {
            max_attempts: 3,
            backoff: Duration::from_millis(50),
        }
    }
}

impl SfClient {
    pub async fn connect_ws_with_reconnect(
        &self,
        policy: WsReconnectPolicy,
        subscription: Option<&Value>,
    ) -> Result<SfWsConnection, SfError> {
        if policy.max_attempts == 0 {
            return Err(SfError::new(
                SfErrorCode::ConnectionClosed,
                "WebSocket reconnect policy allows zero attempts",
                true,
            ));
        }
        let attempts = policy.max_attempts;
        let mut last_error = None;
        for attempt in 0..attempts {
            match self.connect_ws().await {
                Ok(mut ws) => {
                    if let Some(subscription) = subscription {
                        if let Err(err) = ws.send_json(subscription).await {
                            if !err.retryable {
                                return Err(err);
                            }
                            last_error = Some(err);
                        } else {
                            return Ok(ws);
                        }
                    } else {
                        return Ok(ws);
                    }
                }
                Err(err) => {
                    if !err.retryable {
                        return Err(err);
                    }
                    last_error = Some(err);
                }
            }
            if attempt + 1 < attempts {
                tokio::time::sleep(policy.backoff).await;
            }
        }
        Err(last_error.unwrap_or_else(|| {
            SfError::new(
                SfErrorCode::ConnectionClosed,
                "WebSocket reconnect attempts exhausted",
                true,
            )
        }))
    }
}

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------

/// A running SSE session with a bounded buffer and explicit gap marker.
///
/// The response is pulled lazily by [`SseSession::next_item`]; there is no
/// background task. Dropping `SseSession` drops the HTTP response and closes
/// the underlying connection.
pub struct SseSession {
    response: reqwest::Response,
    parser: SseParser,
    chunk_buf: Vec<u8>,
    queued: std::collections::VecDeque<SseStreamItem>,
    kind: SseKind,
    cursor: SeqCursor,
    buffer: BoundedStreamBuffer,
    retried_after_refresh: bool,
    done: bool,
}

impl fmt::Debug for SseSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SseSession")
            .field("kind", &self.kind)
            .field("last_seq", &self.cursor.last_seq())
            .field("buffered", &self.buffer.len())
            .field("done", &self.done)
            .finish()
    }
}

/// Items yielded by an SSE session. Gaps are never converted into silent drops.
#[derive(Debug, Clone, PartialEq)]
pub enum SseStreamItem {
    Event(SseEvent),
    Gap(StreamGap),
    Closed(SseKind),
}

impl SseSession {
    pub fn kind(&self) -> SseKind {
        self.kind
    }

    pub fn last_seq(&self) -> Option<u64> {
        self.cursor.last_seq()
    }

    pub fn buffer(&self) -> &BoundedStreamBuffer {
        &self.buffer
    }

    pub fn take_gap(&mut self) -> Option<StreamGap> {
        self.buffer.take_gap()
    }

    pub fn retried_after_refresh(&self) -> bool {
        self.retried_after_refresh
    }

    /// Receive the next event/gap/close notification with an idle timeout.
    pub async fn next_item(&mut self, idle_timeout: Duration) -> Result<SseStreamItem, SfError> {
        if let Some(item) = self.queued.pop_front() {
            return Ok(item);
        }
        if self.done {
            return Ok(SseStreamItem::Closed(self.kind));
        }
        loop {
            if !self.chunk_buf.is_empty() {
                let chunk = std::mem::take(&mut self.chunk_buf);
                let mut events = Vec::new();
                match self.parser.feed_bytes(&chunk, &mut events) {
                    Ok(()) => {}
                    Err(err) => return Err(Self::map_parse_error(err)),
                }
                self.enqueue_parsed(events);
                if let Some(item) = self.queued.pop_front() {
                    return Ok(item);
                }
                continue;
            }
            let next = timeout(idle_timeout, self.response.chunk())
                .await
                .map_err(|_| SfError::new(SfErrorCode::Timeout, "SSE idle timeout", true))?;
            match next {
                Ok(Some(chunk)) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    self.chunk_buf.extend_from_slice(&chunk);
                }
                Ok(None) => {
                    let mut events = Vec::new();
                    if let Err(err) = self.parser.finish_checked(&mut events) {
                        return Err(Self::map_parse_error(err));
                    }
                    self.enqueue_parsed(events);
                    self.done = true;
                    if let Some(item) = self.queued.pop_front() {
                        return Ok(item);
                    }
                    return Ok(SseStreamItem::Closed(self.kind));
                }
                Err(_) => {
                    return Err(SfError::new(
                        SfErrorCode::ConnectionClosed,
                        "SSE transport stream failed",
                        true,
                    ))
                }
            }
        }
    }

    fn map_parse_error(err: SseParseError) -> SfError {
        match err {
            SseParseError::TooLarge => SfError::new(
                SfErrorCode::BufferRejected,
                "SSE line or event exceeded the bounded parser limit",
                false,
            ),
            SseParseError::InvalidUtf8 => SfError::new(
                SfErrorCode::Protocol,
                "SSE stream carried invalid UTF-8",
                false,
            ),
        }
    }

    fn enqueue_parsed(&mut self, events: Vec<SseEvent>) {
        for raw_event in events {
            let parsed_data = decode_event_data(&raw_event.data);
            let event = SseEvent {
                id: raw_event.id.map(|id| sanitize_text(&id)),
                event: sanitize_text(&raw_event.event),
                data: if parsed_data.is_string() {
                    parsed_data.as_str().unwrap_or_default().to_string()
                } else {
                    parsed_data.to_string()
                },
            };
            let maybe_seq = parse_sequence(event.id.as_deref(), &parsed_data);
            if let Some(seq) = maybe_seq {
                if !self.cursor.accept(seq) {
                    // Replayed/duplicate events (Session SSE does not honor
                    // Last-Event-ID) are dropped at the cursor boundary.
                    continue;
                }
                let buffered = BufferedEvent::new(seq, event.event.clone(), parsed_data);
                match self.buffer.push(buffered) {
                    PushOutcome::Accepted => {}
                    PushOutcome::Gap(gap) => {
                        self.queued.push_back(SseStreamItem::Gap(gap));
                    }
                    PushOutcome::Rejected(gap) => {
                        self.queued.push_back(SseStreamItem::Gap(gap));
                        continue;
                    }
                }
            }
            self.queued.push_back(SseStreamItem::Event(event));
        }
    }
}

impl SfClient {
    fn trace_stream_path(
        factory_id: &str,
        run_id: &str,
        project_id: Option<&str>,
        after_seq: u64,
    ) -> Result<String, SfError> {
        validate_identifier("factoryId", factory_id)?;
        validate_identifier("runId", run_id)?;
        let pairs = resume_query_pairs(SseKind::Trace, after_seq);
        let mut path = format!(
            "/api/v1/factories/{factory_id}/traces/{run_id}/stream?{}={}",
            pairs[0].0, pairs[0].1
        );
        if let Some(project_id) = project_id {
            validate_identifier("projectId", project_id)?;
            path.push_str("&projectId=");
            path.push_str(project_id);
        }
        Ok(path)
    }

    fn session_stream_path(session_id: &str, after_seq: u64) -> Result<String, SfError> {
        validate_identifier("sessionId", session_id)?;
        let pairs = resume_query_pairs(SseKind::Session, after_seq);
        Ok(format!(
            "/api/v1/sessions/{session_id}/stream?{}={}",
            pairs[0].0, pairs[0].1
        ))
    }

    /// Open a Trace SSE stream. The request always carries both `afterSeq` and
    /// `Last-Event-ID` so SF can resume from the larger cursor.
    pub async fn open_trace_stream(
        &self,
        factory_id: &str,
        run_id: &str,
        after_seq: u64,
    ) -> Result<SseSession, SfError> {
        self.open_trace_stream_scoped(factory_id, run_id, None, after_seq)
            .await
    }

    /// Open a Trace SSE stream scoped to an optional `projectId`.
    pub async fn open_trace_stream_scoped(
        &self,
        factory_id: &str,
        run_id: &str,
        project_id: Option<&str>,
        after_seq: u64,
    ) -> Result<SseSession, SfError> {
        let path = Self::trace_stream_path(factory_id, run_id, project_id, after_seq)?;
        self.open_stream(SseKind::Trace, &path, Some(after_seq), after_seq)
            .await
    }

    /// Open a Session SSE stream. SF only reads `?afterSeq=`, so this method
    /// always rebuilds the query with the explicit cursor and never relies on
    /// `Last-Event-ID`.
    pub async fn open_session_stream(
        &self,
        session_id: &str,
        after_seq: u64,
    ) -> Result<SseSession, SfError> {
        let path = Self::session_stream_path(session_id, after_seq)?;
        self.open_stream(SseKind::Session, &path, None, after_seq)
            .await
    }

    async fn open_stream(
        &self,
        kind: SseKind,
        path: &str,
        last_event_id: Option<u64>,
        initial_after_seq: u64,
    ) -> Result<SseSession, SfError> {
        validate_api_path(path)?;

        let mut attempt = 0u8;
        let mut refreshed = false;
        let response = loop {
            let (target, token) = self
                .resolve_target_and_token(AuthMode::RequiredBearer)
                .await?;
            let token = token.ok_or_else(|| {
                SfError::new(
                    SfErrorCode::InvalidCredential,
                    "credential source returned no token",
                    false,
                )
            })?;
            let url = Self::request_url(&target, path)?;
            let client = self.build_sse_http_client(&target)?;

            let mut builder = client.get(url);
            builder = builder.header(AUTHORIZATION, Self::bearer_header(&token)?);
            if let Some(last_id) = last_event_id {
                builder = builder.header("last-event-id", last_event_id_header(last_id)?);
            }
            let result = timeout(self.config.timeout, builder.send()).await;
            let response = match result {
                Ok(Ok(response)) => response,
                Ok(Err(err)) => return Err(classify_reqwest_error(&err)),
                Err(_) => {
                    return Err(SfError::new(
                        SfErrorCode::Timeout,
                        "SF SSE handshake timed out",
                        true,
                    ))
                }
            };
            if response.status().is_redirection() {
                return Err(SfError::new(
                    SfErrorCode::RedirectBlocked,
                    "SF SSE redirects are blocked for loopback safety",
                    false,
                )
                .with_status(response.status().as_u16()));
            }
            if response.status() == StatusCode::UNAUTHORIZED {
                if attempt == 0 {
                    attempt = 1;
                    refreshed = true;
                    continue;
                }
                let err = map_status(response.status());
                return Err(if refreshed { err.after_refresh() } else { err });
            }
            if !response.status().is_success() {
                let mut err = map_status(response.status());
                if refreshed {
                    err = err.after_refresh();
                }
                return Err(err);
            }
            break response;
        };

        // Seed both the dedup cursor and continuous watermark from the
        // caller's snapshot. Session SSE does not send Last-Event-ID, but it
        // still replays events <= afterSeq, which the cursor must suppress.
        let mut buffer = BoundedStreamBuffer::new(self.config.buffer);
        buffer.seed_cursor(initial_after_seq);

        Ok(SseSession {
            response,
            parser: SseParser::new(),
            chunk_buf: Vec::new(),
            queued: std::collections::VecDeque::new(),
            kind,
            cursor: SeqCursor::new(Some(initial_after_seq)),
            buffer,
            retried_after_refresh: refreshed,
            done: false,
        })
    }
}

fn validate_identifier(name: &str, value: &str) -> Result<(), SfError> {
    if value.is_empty()
        || value == "."
        || value == ".."
        || value
            .chars()
            .any(|ch| ch.is_control() || matches!(ch, '/' | '\\' | '?' | '#' | '%'))
    {
        return Err(SfError::new(
            SfErrorCode::InvalidPath,
            format!("invalid {name}"),
            false,
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn static_client(base: &str, token: &str) -> SfClient {
        SfClient::new(SfClientConfig::with_static_base(base, token))
    }

    #[test]
    fn literal_loopback_hosts_are_allowed_and_non_loopback_are_rejected() {
        let lan_a = ["192", "168", "1", "20"].join(".");
        let lan_b = ["10", "1", "2", "3"].join(".");
        let link_local = ["169", "254", "169", "254"].join(".");
        for allowed in [
            "http://127.0.0.1:18920",
            "http://[::1]:18920",
            "http://localhost:18920",
        ] {
            assert!(validate_base_url(allowed).is_ok(), "should allow {allowed}");
        }
        let rejected = [
            "http://0.0.0.0:18920".to_string(),
            format!("http://{lan_a}:18920"),
            format!("http://{lan_b}:18920"),
            format!("http://{link_local}/latest/meta-data"),
            "http://[::]:18920".to_string(),
            "http://[fe80::1]:18920".to_string(),
            "http://example.invalid:18920".to_string(),
            "http://127.0.0.1.evil.invalid:18920".to_string(),
            "https://127.0.0.2:18920".to_string(),
            "ftp://127.0.0.1:18920".to_string(),
            "file:///etc/passwd".to_string(),
            "http://user:pass@127.0.0.1:18920".to_string(),
            "http://127.0.0.1:0".to_string(),
            "http://[::1]:0".to_string(),
        ];
        for rejected in rejected {
            assert!(
                validate_base_url(&rejected).is_err(),
                "should reject {rejected}"
            );
        }
    }

    #[tokio::test]
    async fn non_loopback_literal_is_rejected_before_dialing() {
        let client = static_client("http://127.0.0.1:1", "token");
        let err = client
            .get_json("http://127.0.0.1:18920/api/v1/health", AuthMode::None)
            .await
            .unwrap_err();
        assert_eq!(err.code, SfErrorCode::InvalidPath);
        let lan = ["192", "168", "1", "20"].join(".");
        let err = SfClient::new(SfClientConfig::with_static_base(
            format!("http://{lan}:1"),
            "token",
        ))
        .get_json("/api/v1/health", AuthMode::None)
        .await
        .unwrap_err();
        assert_eq!(err.code, SfErrorCode::LoopbackRequired);
    }

    #[tokio::test]
    async fn localhost_is_resolved_and_all_addresses_must_be_loopback() {
        let resolved = resolve_loopback("localhost", 80)
            .await
            .expect("localhost resolves");
        assert!(!resolved.is_empty());
        assert!(resolved.iter().all(|addr| addr.ip().is_loopback()));
        assert_eq!(
            resolve_loopback("example.invalid", 80).await.unwrap_err(),
            GuardError::LoopbackRequired(
                "only 127.0.0.1, ::1 and localhost are allowed".to_string()
            )
        );
    }

    #[tokio::test]
    async fn ipv6_loopback_resolves_and_formats_ws_authority_without_double_brackets() {
        let resolved_bracketed = resolve_loopback("[::1]", 18920)
            .await
            .expect("[::1] must resolve");
        assert_eq!(
            resolved_bracketed,
            vec!["[::1]:18920".parse::<SocketAddr>().unwrap()]
        );
        let resolved_plain = resolve_loopback("::1", 18920)
            .await
            .expect("::1 must resolve");
        assert_eq!(resolved_plain, resolved_bracketed);

        let validated = validate_loopback_base_url_async("http://[::1]:18920")
            .await
            .expect("http://[::1]:18920 must pass async validation");
        assert_eq!(validated, "http://[::1]:18920/");

        let target = verify_target(&Url::parse("http://[::1]:18920").unwrap())
            .await
            .expect("verify_target must accept IPv6 loopback");
        let (ws_url, wire_authority) = SfClient::websocket_target(&target).unwrap();
        assert_eq!(ws_url.as_str(), "ws://[::1]:18920/api/v1/ws");
        assert_eq!(wire_authority, "[::1]:18920");
    }

    #[test]
    fn api_path_validation_rejects_escape_and_non_api_paths() {
        for allowed in [
            "/api/v1/health",
            "/api/v1/factories?discover=1",
            "/api/v2/factories/f/projects/p/flows",
            "/api/v1/factories/f1/traces?from=2026-12-19T00:00:00Z&to=2026-12-19T23:59:59Z",
            "/api/v1/factories/f1/traces?from=2026-12-19T00%3A00%3A00Z&q=foo%20bar",
            "/api/v1/pool/breakers/openai%3Agpt-4/reset",
            "/api/v1/pool/breakers/openai:gpt-4/reset",
        ] {
            assert!(validate_api_path(allowed).is_ok(), "should allow {allowed}");
        }
        for rejected in [
            "",
            "api/v1/health",
            "//evil.invalid/api/v1/health",
            "http://127.0.0.1/api/v1/health",
            "/http:/api/v1/health",
            "/api/v1/../secret",
            "/api/v1/%2e%2e/secret",
            "/api/v1/%2fsecret",
            "/api/v1/%5csecret",
            "/api/v1/%252e%252e/secret",
            "/api/v1//secret",
            "/health",
            "/api/v1/health#frag",
            "/api/v1/health\r\nX: y",
            "/api/v1/health?x=1%00",
            "/api/v1/health?x=1%0aX-Bad:1",
            "/api/v1/health?x=1%0d",
            "/api/v1/health?x=1%2",
            "/api/v1/health?x=1%ZZ",
        ] {
            assert!(
                validate_api_path(rejected).is_err(),
                "should reject {rejected:?}"
            );
        }
    }

    #[tokio::test]
    async fn daemon_descriptor_is_discovered_and_parsed_without_exposing_token() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("daemon.json");
        std::fs::write(
            &path,
            br#"{"pid":1,"host":"127.0.0.1","port":18920,"url":"http://127.0.0.1:18920","wsUrl":"ws://127.0.0.1:18920/api/v1/ws","token":"discovered-token","startedAt":"2026-12-19T00:00:00Z","homeDir":"/tmp/sf"}"#,
        )
        .unwrap();
        let source = DaemonDescriptorCredentialSource::from_path(path);
        assert_eq!(source.load().unwrap(), "discovered-token");
        assert!(!source.location_hint().contains("discovered-token"));
        assert!(!format!("{source:?}").contains("discovered-token"));
    }

    #[test]
    fn resolved_addresses_must_all_be_loopback_and_keep_requested_port() {
        let pinned = validate_resolved_addrs(
            vec!["127.0.0.1:1".parse().unwrap(), "[::1]:2".parse().unwrap()],
            18920,
        )
        .unwrap();
        assert_eq!(
            pinned,
            vec![
                "127.0.0.1:18920".parse::<SocketAddr>().unwrap(),
                "[::1]:18920".parse::<SocketAddr>().unwrap(),
            ]
        );
        assert_eq!(
            validate_resolved_addrs(Vec::new(), 18920).unwrap_err(),
            GuardError::DnsResolutionFailed("hostname resolved to no addresses".to_string())
        );
        assert_eq!(
            validate_resolved_addrs(
                vec![
                    "127.0.0.1:18920".parse().unwrap(),
                    format!("{}:18920", ["192", "168", "1", "5"].join("."))
                        .parse()
                        .unwrap(),
                ],
                18920,
            )
            .unwrap_err(),
            GuardError::MixedLoopbackResolved
        );
        assert_eq!(
            validate_resolved_addrs(
                vec![format!("{}:18920", ["192", "168", "1", "5"].join("."))
                    .parse()
                    .unwrap()],
                18920,
            )
            .unwrap_err(),
            GuardError::NonLoopbackResolved(
                "hostname resolved to a non-loopback address".to_string()
            )
        );
    }

    #[test]
    fn websocket_target_refuses_https_downgrade() {
        let target = VerifiedTarget {
            url: Url::parse("https://127.0.0.1:18920").unwrap(),
            host: "127.0.0.1".to_string(),
            port: 18920,
            resolved: vec!["127.0.0.1:18920".parse().unwrap()],
        };
        let err = SfClient::websocket_target(&target).unwrap_err();
        assert_eq!(err.code, SfErrorCode::InvalidUrl);
        assert!(!err.message.contains("18920"));
    }

    #[test]
    fn daemon_descriptor_path_honors_sf_home_and_platform_home_precedence() {
        let sf_home = DaemonDescriptorCredentialSource::from_env(
            Some("C:/synthetic/sf".into()),
            Some("C:/synthetic/home".into()),
            Some("C:/synthetic/profile".into()),
        );
        assert_eq!(
            sf_home.descriptor_path(),
            Path::new("C:/synthetic/sf/daemon.json")
        );

        // SF trims SF_HOME; whitespace-only values must fall back.
        let blank_sf_home = DaemonDescriptorCredentialSource::from_env(
            Some("   ".into()),
            Some("C:/synthetic/home".into()),
            Some("C:/synthetic/profile".into()),
        );
        #[cfg(windows)]
        let expected_home = Path::new("C:/synthetic/profile/.software-factory/daemon.json");
        #[cfg(not(windows))]
        let expected_home = Path::new("C:/synthetic/home/.software-factory/daemon.json");
        assert_eq!(blank_sf_home.descriptor_path(), expected_home);

        // `os.homedir()` precedence: USERPROFILE on Windows, HOME elsewhere.
        let precedence = DaemonDescriptorCredentialSource::from_env(
            None,
            Some("C:/synthetic/home".into()),
            Some("C:/synthetic/profile".into()),
        );
        assert_eq!(precedence.descriptor_path(), expected_home);

        // A blank selected home is skipped in favour of the other variable.
        #[cfg(windows)]
        let (second_raw, second_profile) = ("C:/synthetic/home", "  ");
        #[cfg(not(windows))]
        let (second_raw, second_profile) = ("  ", "C:/synthetic/profile");
        let second = DaemonDescriptorCredentialSource::from_env(
            None,
            Some(second_raw.into()),
            Some(second_profile.into()),
        );
        #[cfg(windows)]
        let expected_second = Path::new("C:/synthetic/home/.software-factory/daemon.json");
        #[cfg(not(windows))]
        let expected_second = Path::new("C:/synthetic/profile/.software-factory/daemon.json");
        assert_eq!(second.descriptor_path(), expected_second);
    }

    #[test]
    fn ws_target_never_contains_token_and_uses_ws_scheme() {
        let target = VerifiedTarget {
            url: Url::parse("http://127.0.0.1:18920").unwrap(),
            host: "127.0.0.1".to_string(),
            port: 18920,
            resolved: vec!["127.0.0.1:18920".parse().unwrap()],
        };
        let (ws, authority) = SfClient::websocket_target(&target).unwrap();
        assert_eq!(ws.as_str(), "ws://127.0.0.1:18920/api/v1/ws");
        assert_eq!(authority, "127.0.0.1:18920");
        assert!(!ws.as_str().contains("token"));
    }

    #[test]
    fn loopback_origin_check_is_strict() {
        assert!(is_loopback_http_origin("http://127.0.0.1:18920", 18920));
        assert!(is_loopback_http_origin("http://localhost:18920", 18920));
        assert!(!is_loopback_http_origin("http://localhost:1", 18920));
        let lan = ["192", "168", "1", "20"].join(".");
        assert!(!is_loopback_http_origin(
            &format!("http://{lan}:18920"),
            18920
        ));
        assert!(!is_loopback_http_origin("https://example.invalid", 18920));
    }
}
