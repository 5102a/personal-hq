//! Read-only AetherDesk Hub descriptor probe (M1-04).
//!
//! The probe reads `agent-hub.json` (`AETHER_CONFIG_DIR/agent-hub.json`, or the
//! platform default documented in `apps/personal-agent/src/ad.ts`) and validates
//! it. It never writes, never changes permissions, and never opens a socket:
//! this module only turns a descriptor file into a validated, desensitized
//! value.
//!
//! Fail-closed rules (no silent degradation, no guessing):
//! - missing file → `AD_HUB_DESCRIPTOR_MISSING`;
//! - unreadable / non-regular / symlinked path → `AD_HUB_DESCRIPTOR_UNREADABLE`
//!   or `AD_HUB_DESCRIPTOR_UNSAFE_PATH`;
//! - parent traversal, symlinked/reparse parent directory, a file resolving
//!   outside its canonicalized parent, or a file not owned by the current user
//!   → `AD_HUB_DESCRIPTOR_UNSAFE_PATH`;
//! - invalid UTF-8 or invalid JSON, or a non-object document →
//!   `AD_HUB_DESCRIPTOR_MALFORMED`;
//! - `schema_version` above [`AD_HUB_SUPPORTED_SCHEMA_VERSION`] →
//!   `AD_HUB_SCHEMA_UNSUPPORTED`;
//! - any field outside [`AD_HUB_REQUIRED_FIELDS`] and
//!   [`AD_HUB_KNOWN_OPTIONAL_FIELDS`] → `AD_HUB_DESCRIPTOR_UNKNOWN_FIELD`;
//! - `base_url` that is not IPv4 loopback, a token that is not printable ASCII,
//!   or an `endpoint_id` that is not 64 hex characters → the matching
//!   `AD_HUB_*_INVALID` code;
//! - a known optional field with the wrong type → `AD_HUB_OPTIONAL_FIELD_INVALID`.
//!
//! The real AetherDesk descriptor (`apps/software-factory/src/aether/hub-client.ts`
//! `AetherHubDescriptor`) carries `pid`, `bind_addr`, `device_name` and
//! `app_version`; those are accepted as typed optional fields, while any field
//! outside the required and optional sets still fails closed.
//!
//! Check order is fixed so the reported code is deterministic: JSON shape →
//! schema version → unknown fields → `base_url` → `auth_token` → `endpoint_id`
//! → known optional field types.

use crate::sf_client::{is_symlink_or_reparse_link, verify_file_owned_by_current_user};
use serde::Serialize;
use std::fmt;
use std::io::Read;
use std::path::{Path, PathBuf};

/// Descriptor file name used by AetherDesk.
pub const AD_HUB_DESCRIPTOR_FILE_NAME: &str = "agent-hub.json";
/// Highest descriptor schema version this adapter understands.
pub const AD_HUB_SUPPORTED_SCHEMA_VERSION: u64 = 1;
/// Maximum descriptor size accepted before the file is treated as malformed.
pub const AD_HUB_MAX_DESCRIPTOR_BYTES: u64 = 64 * 1024;
/// Fields every descriptor must carry and whose values this adapter consumes.
pub const AD_HUB_REQUIRED_FIELDS: [&str; 3] = ["base_url", "auth_token", "endpoint_id"];
/// Known optional fields accepted with a type check when present.
///
/// `pid`, `bind_addr`, `device_name` and `app_version` are what the real
/// AetherDesk descriptor carries; `schema_version` is validated before the
/// unknown-field check. Anything outside the required and optional sets fails
/// closed.
pub const AD_HUB_KNOWN_OPTIONAL_FIELDS: [&str; 5] = [
    "schema_version",
    "pid",
    "bind_addr",
    "device_name",
    "app_version",
];

/// Platform variants used by [`resolve_descriptor_path`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdPlatform {
    Windows,
    MacOs,
    Other,
}

/// Sanitized probe failures. No path, token, or descriptor content is kept.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdProbeError {
    /// The descriptor file does not exist.
    DescriptorMissing,
    /// The file exists but could not be read.
    DescriptorUnreadable,
    /// The path is a symlink, a directory, or another non-regular file; the
    /// parent directory is a link; the path contains parent traversal or
    /// resolves outside its canonicalized parent; or the file is not owned by
    /// the current user.
    DescriptorUnsafePath,
    /// The file is larger than [`AD_HUB_MAX_DESCRIPTOR_BYTES`].
    DescriptorTooLarge,
    /// The content is not UTF-8 JSON, or not a JSON object.
    DescriptorMalformed,
    /// `schema_version` is not a positive integer, or is unsupported.
    SchemaUnsupported,
    /// A field outside [`AD_HUB_REQUIRED_FIELDS`] and
    /// [`AD_HUB_KNOWN_OPTIONAL_FIELDS`] is present.
    DescriptorUnknownField,
    /// `base_url` is not an IPv4 loopback origin.
    InvalidBaseUrl,
    /// `auth_token` is missing or not printable ASCII.
    InvalidToken,
    /// `endpoint_id` is not 64 hexadecimal characters.
    InvalidEndpointId,
    /// A known optional field is present with the wrong type.
    InvalidOptionalField,
}

impl AdProbeError {
    /// Stable error code surfaced to the UI.
    pub fn code(&self) -> &'static str {
        match self {
            Self::DescriptorMissing => "AD_HUB_DESCRIPTOR_MISSING",
            Self::DescriptorUnreadable => "AD_HUB_DESCRIPTOR_UNREADABLE",
            Self::DescriptorUnsafePath => "AD_HUB_DESCRIPTOR_UNSAFE_PATH",
            Self::DescriptorTooLarge => "AD_HUB_DESCRIPTOR_TOO_LARGE",
            Self::DescriptorMalformed => "AD_HUB_DESCRIPTOR_MALFORMED",
            Self::SchemaUnsupported => "AD_HUB_SCHEMA_UNSUPPORTED",
            Self::DescriptorUnknownField => "AD_HUB_DESCRIPTOR_UNKNOWN_FIELD",
            Self::InvalidBaseUrl => "AD_HUB_BASE_URL_INVALID",
            Self::InvalidToken => "AD_HUB_TOKEN_INVALID",
            Self::InvalidEndpointId => "AD_HUB_ENDPOINT_ID_INVALID",
            Self::InvalidOptionalField => "AD_HUB_OPTIONAL_FIELD_INVALID",
        }
    }
}

impl fmt::Display for AdProbeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.code())
    }
}

impl std::error::Error for AdProbeError {}

/// Validated Hub descriptor.
///
/// `auth_token` is deliberately excluded from [`fmt::Debug`] and from
/// [`AdHubProbeSummary`]: the renderer must never receive it
/// (`ARCHITECTURE.md` §3.5).
#[derive(Clone, PartialEq, Eq)]
pub struct AdHubDescriptor {
    base_url: String,
    endpoint_id: String,
    auth_token: String,
    schema_version: u64,
}

impl AdHubDescriptor {
    /// Loopback origin, e.g. `http://127.0.0.1:41234`.
    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    /// 64-character hex endpoint id.
    pub fn endpoint_id(&self) -> &str {
        &self.endpoint_id
    }

    /// Descriptor schema version (1 when the field is absent).
    pub fn schema_version(&self) -> u64 {
        self.schema_version
    }

    /// Host-internal accessor for the Hub token.
    ///
    /// Callers must never serialize, log, or forward this value to the renderer.
    pub fn auth_token(&self) -> &str {
        &self.auth_token
    }

    /// Renderer-safe summary that proves a token exists without exposing it.
    pub fn summary(&self) -> AdHubProbeSummary {
        AdHubProbeSummary {
            base_url: self.base_url.clone(),
            endpoint_id: self.endpoint_id.clone(),
            schema_version: self.schema_version,
            token_present: !self.auth_token.is_empty(),
        }
    }
}

impl fmt::Debug for AdHubDescriptor {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AdHubDescriptor")
            .field("base_url", &self.base_url)
            .field("endpoint_id", &self.endpoint_id)
            .field("schema_version", &self.schema_version)
            .field("auth_token", &"<redacted>")
            .finish()
    }
}

/// Desensitized probe result safe to hand to the renderer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AdHubProbeSummary {
    pub base_url: String,
    pub endpoint_id: String,
    pub schema_version: u64,
    pub token_present: bool,
}

fn env_value<'a>(vars: &'a [(String, String)], key: &str) -> Option<&'a str> {
    vars.iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(key))
        .map(|(_, value)| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// Resolves the descriptor path exactly like `apps/personal-agent/src/ad.ts`.
pub fn resolve_descriptor_path(
    platform: AdPlatform,
    vars: &[(String, String)],
    home: &Path,
) -> PathBuf {
    if let Some(dir) = env_value(vars, "AETHER_CONFIG_DIR") {
        return Path::new(dir).join(AD_HUB_DESCRIPTOR_FILE_NAME);
    }
    match platform {
        AdPlatform::Windows => {
            let app_data = env_value(vars, "APPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join("AppData").join("Roaming"));
            app_data
                .join("AetherDesk")
                .join(AD_HUB_DESCRIPTOR_FILE_NAME)
        }
        AdPlatform::MacOs => home
            .join("Library")
            .join("Application Support")
            .join("AetherDesk")
            .join(AD_HUB_DESCRIPTOR_FILE_NAME),
        AdPlatform::Other => {
            let config = env_value(vars, "XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".config"));
            config.join("aether-desk").join(AD_HUB_DESCRIPTOR_FILE_NAME)
        }
    }
}

/// Resolves the descriptor path from this process's environment.
pub fn descriptor_path_from_process_env() -> PathBuf {
    let vars: Vec<(String, String)> = std::env::vars().collect();
    let platform = if cfg!(windows) {
        AdPlatform::Windows
    } else if cfg!(target_os = "macos") {
        AdPlatform::MacOs
    } else {
        AdPlatform::Other
    };
    let home = env_value(&vars, "USERPROFILE")
        .or_else(|| env_value(&vars, "HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    resolve_descriptor_path(platform, &vars, &home)
}

fn is_valid_base_url(value: &str) -> bool {
    let Some(port) = value.strip_prefix("http://127.0.0.1:") else {
        return false;
    };
    if port.is_empty() || port.len() > 5 || !port.bytes().all(|byte| byte.is_ascii_digit()) {
        return false;
    }
    if port.starts_with('0') {
        return false;
    }
    port.parse::<u16>().is_ok_and(|parsed| parsed >= 1)
}

fn is_valid_token(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|byte| (0x21..=0x7E).contains(&byte))
}

fn is_valid_endpoint_id(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn validate_optional_field(key: &str, value: &serde_json::Value) -> Result<(), AdProbeError> {
    let valid = match key {
        "pid" => value
            .as_u64()
            .is_some_and(|pid| (1..=u64::from(u32::MAX)).contains(&pid)),
        "bind_addr" => value.as_str().is_some_and(|text| {
            !text.is_empty() && text.bytes().all(|byte| (0x21..=0x7E).contains(&byte))
        }),
        "device_name" => value
            .as_str()
            .is_some_and(|text| !text.trim().is_empty() && !text.chars().any(char::is_control)),
        "app_version" => value
            .as_str()
            .is_some_and(|text| !text.is_empty() && !text.chars().any(char::is_control)),
        _ => true,
    };
    if valid {
        Ok(())
    } else {
        Err(AdProbeError::InvalidOptionalField)
    }
}

/// Parses and validates descriptor content.
pub fn parse_descriptor(raw: &str) -> Result<AdHubDescriptor, AdProbeError> {
    let value: serde_json::Value =
        serde_json::from_str(raw).map_err(|_| AdProbeError::DescriptorMalformed)?;
    let map = value.as_object().ok_or(AdProbeError::DescriptorMalformed)?;

    let schema_version = match map.get("schema_version") {
        None => 1,
        Some(serde_json::Value::Null) => {
            return Err(AdProbeError::SchemaUnsupported);
        }
        Some(value) => value
            .as_u64()
            .filter(|version| *version >= 1)
            .ok_or(AdProbeError::SchemaUnsupported)?,
    };
    if schema_version > AD_HUB_SUPPORTED_SCHEMA_VERSION {
        return Err(AdProbeError::SchemaUnsupported);
    }

    if map.keys().any(|key| {
        !AD_HUB_REQUIRED_FIELDS.contains(&key.as_str())
            && !AD_HUB_KNOWN_OPTIONAL_FIELDS.contains(&key.as_str())
    }) {
        return Err(AdProbeError::DescriptorUnknownField);
    }

    let base_url = map
        .get("base_url")
        .and_then(serde_json::Value::as_str)
        .filter(|value| is_valid_base_url(value))
        .ok_or(AdProbeError::InvalidBaseUrl)?
        .to_owned();
    let auth_token = map
        .get("auth_token")
        .and_then(serde_json::Value::as_str)
        .filter(|value| is_valid_token(value))
        .ok_or(AdProbeError::InvalidToken)?
        .to_owned();
    let endpoint_id = map
        .get("endpoint_id")
        .and_then(serde_json::Value::as_str)
        .filter(|value| is_valid_endpoint_id(value))
        .ok_or(AdProbeError::InvalidEndpointId)?
        .to_owned();

    for key in AD_HUB_KNOWN_OPTIONAL_FIELDS {
        if key == "schema_version" {
            continue;
        }
        if let Some(value) = map.get(key) {
            validate_optional_field(key, value)?;
        }
    }

    Ok(AdHubDescriptor {
        base_url,
        endpoint_id,
        auth_token,
        schema_version,
    })
}

/// Reads and validates one descriptor file. Read-only: no write, no chmod, no
/// network.
///
/// Path safety reuses the `sf_client` descriptor rules: no parent traversal,
/// no symlink/reparse parent directory, the resolved file must stay inside its
/// canonicalized parent directory, and the file must belong to the current
/// user.
pub fn probe_descriptor(path: &Path) -> Result<AdHubDescriptor, AdProbeError> {
    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err(AdProbeError::DescriptorUnsafePath);
    }
    let metadata = std::fs::symlink_metadata(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            AdProbeError::DescriptorMissing
        } else {
            AdProbeError::DescriptorUnreadable
        }
    })?;
    if is_symlink_or_reparse_link(path, &metadata) || !metadata.is_file() {
        return Err(AdProbeError::DescriptorUnsafePath);
    }
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        let parent_metadata = std::fs::symlink_metadata(parent).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                AdProbeError::DescriptorMissing
            } else {
                AdProbeError::DescriptorUnreadable
            }
        })?;
        if is_symlink_or_reparse_link(parent, &parent_metadata) || !parent_metadata.is_dir() {
            return Err(AdProbeError::DescriptorUnsafePath);
        }
        let canonical_parent =
            std::fs::canonicalize(parent).map_err(|_| AdProbeError::DescriptorUnreadable)?;
        let canonical_file =
            std::fs::canonicalize(path).map_err(|_| AdProbeError::DescriptorUnreadable)?;
        if canonical_file.parent() != Some(canonical_parent.as_path()) {
            return Err(AdProbeError::DescriptorUnsafePath);
        }
    }
    // Bounded read: never trust the metadata length, cap the byte stream at
    // the limit plus one so growth between metadata and read cannot bypass it.
    let file = std::fs::File::open(path).map_err(|_| AdProbeError::DescriptorUnreadable)?;
    if !file
        .metadata()
        .map_err(|_| AdProbeError::DescriptorUnreadable)?
        .is_file()
    {
        return Err(AdProbeError::DescriptorUnsafePath);
    }
    verify_file_owned_by_current_user(&file).map_err(|_| AdProbeError::DescriptorUnsafePath)?;
    let mut bytes = Vec::new();
    file.take(AD_HUB_MAX_DESCRIPTOR_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| AdProbeError::DescriptorUnreadable)?;
    if bytes.len() as u64 > AD_HUB_MAX_DESCRIPTOR_BYTES {
        return Err(AdProbeError::DescriptorTooLarge);
    }
    let raw = std::str::from_utf8(&bytes).map_err(|_| AdProbeError::DescriptorMalformed)?;
    parse_descriptor(raw)
}

/// Probes the descriptor path resolved from this process's environment.
pub fn probe_default() -> Result<AdHubDescriptor, AdProbeError> {
    probe_descriptor(&descriptor_path_from_process_env())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const TOKEN: &str = "synthetic-hub-token-value";
    const ENDPOINT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn valid_document() -> serde_json::Value {
        json!({
            "base_url": "http://127.0.0.1:41234",
            "auth_token": TOKEN,
            "endpoint_id": ENDPOINT
        })
    }

    #[test]
    fn parses_the_documented_descriptor_shape() {
        let descriptor = parse_descriptor(&valid_document().to_string()).expect("parse");
        assert_eq!(descriptor.base_url(), "http://127.0.0.1:41234");
        assert_eq!(descriptor.endpoint_id(), ENDPOINT);
        assert_eq!(descriptor.schema_version(), 1);
        assert_eq!(descriptor.auth_token(), TOKEN);
        let summary = descriptor.summary();
        assert!(summary.token_present);
        assert_eq!(summary.base_url, "http://127.0.0.1:41234");
    }

    #[test]
    fn debug_and_summary_never_expose_the_token() {
        let descriptor = parse_descriptor(&valid_document().to_string()).expect("parse");
        let rendered = format!("{descriptor:?}");
        assert!(!rendered.contains(TOKEN));
        assert!(rendered.contains("<redacted>"));
        let summary = serde_json::to_string(&descriptor.summary()).expect("serialize");
        assert!(!summary.contains(TOKEN));
    }

    #[test]
    fn malformed_and_non_object_documents_fail_closed() {
        for raw in ["", "{", "not json", "[]", "\"agent-hub\"", "null", "42"] {
            assert_eq!(
                parse_descriptor(raw),
                Err(AdProbeError::DescriptorMalformed),
                "must reject {raw:?}"
            );
        }
    }

    #[test]
    fn unknown_fields_fail_closed() {
        let mut document = valid_document();
        document
            .as_object_mut()
            .expect("object")
            .insert("unexpected_field".to_owned(), json!("synthetic-host"));
        assert_eq!(
            parse_descriptor(&document.to_string()),
            Err(AdProbeError::DescriptorUnknownField)
        );
    }

    #[test]
    fn real_descriptor_shape_is_accepted_with_its_optional_fields() {
        let document = json!({
            "pid": 4242,
            "bind_addr": "127.0.0.1:41234",
            "base_url": "http://127.0.0.1:41234",
            "auth_token": TOKEN,
            "endpoint_id": ENDPOINT,
            "device_name": "synthetic-host",
            "app_version": "0.9.0"
        });
        let descriptor = parse_descriptor(&document.to_string()).expect("parse");
        assert_eq!(descriptor.base_url(), "http://127.0.0.1:41234");
        assert_eq!(descriptor.endpoint_id(), ENDPOINT);
        assert_eq!(descriptor.schema_version(), 1);
        assert_eq!(descriptor.auth_token(), TOKEN);
        assert!(!format!("{descriptor:?}").contains(TOKEN));
    }

    #[test]
    fn optional_fields_are_type_checked_when_present() {
        for (field, value) in [
            ("pid", json!(0)),
            ("pid", json!(-1)),
            ("pid", json!(1.5)),
            ("pid", json!("4242")),
            ("pid", json!(null)),
            ("bind_addr", json!("")),
            ("bind_addr", json!("127.0.0.1 41234")),
            ("bind_addr", json!(41234)),
            ("bind_addr", json!(null)),
            ("device_name", json!("")),
            ("device_name", json!("   ")),
            ("device_name", json!(7)),
            ("app_version", json!("")),
            ("app_version", json!("1.0\n2")),
            ("app_version", json!(1)),
        ] {
            let mut document = valid_document();
            document
                .as_object_mut()
                .expect("object")
                .insert(field.to_owned(), value.clone());
            assert_eq!(
                parse_descriptor(&document.to_string()),
                Err(AdProbeError::InvalidOptionalField),
                "must reject {field}={value}"
            );
        }

        for (field, value) in [
            ("pid", json!(1)),
            ("bind_addr", json!("127.0.0.1:41234")),
            ("device_name", json!("主机-01")),
            ("app_version", json!("0.9.0-beta.1")),
        ] {
            let mut document = valid_document();
            document
                .as_object_mut()
                .expect("object")
                .insert(field.to_owned(), value);
            parse_descriptor(&document.to_string()).expect("valid optional field");
        }
    }

    #[test]
    fn required_field_checks_still_win_over_optional_field_types() {
        let mut document = valid_document();
        document
            .as_object_mut()
            .expect("object")
            .insert("pid".to_owned(), json!("not-a-pid"));
        document.as_object_mut().expect("object").remove("base_url");
        assert_eq!(
            parse_descriptor(&document.to_string()),
            Err(AdProbeError::InvalidBaseUrl)
        );
    }

    #[test]
    fn higher_schema_version_fails_closed_before_field_checks() {
        let mut document = valid_document();
        document
            .as_object_mut()
            .expect("object")
            .insert("schema_version".to_owned(), json!(2));
        assert_eq!(
            parse_descriptor(&document.to_string()),
            Err(AdProbeError::SchemaUnsupported)
        );

        let mut future = json!({
            "schema_version": 99,
            "unknown_future_field": true
        });
        assert_eq!(
            parse_descriptor(&future.to_string()),
            Err(AdProbeError::SchemaUnsupported)
        );
        future
            .as_object_mut()
            .expect("object")
            .insert("schema_version".to_owned(), json!(0));
        assert_eq!(
            parse_descriptor(&future.to_string()),
            Err(AdProbeError::SchemaUnsupported)
        );
    }

    #[test]
    fn supported_schema_version_is_accepted() {
        let mut document = valid_document();
        document
            .as_object_mut()
            .expect("object")
            .insert("schema_version".to_owned(), json!(1));
        let descriptor = parse_descriptor(&document.to_string()).expect("parse");
        assert_eq!(descriptor.schema_version(), 1);
    }

    #[test]
    fn non_loopback_or_malformed_base_urls_fail_closed() {
        for base_url in [
            "https://127.0.0.1:41234",
            "http://localhost:41234",
            "http://127.0.0.1",
            "http://127.0.0.1:0",
            "http://127.0.0.1:01234",
            "http://127.0.0.1:65536",
            "http://127.0.0.1:41234/path",
            "http://hub.invalid:41234",
            "http://127.0.0.1:abc",
            "",
        ] {
            let mut document = valid_document();
            document
                .as_object_mut()
                .expect("object")
                .insert("base_url".to_owned(), json!(base_url));
            assert_eq!(
                parse_descriptor(&document.to_string()),
                Err(AdProbeError::InvalidBaseUrl),
                "must reject {base_url:?}"
            );
        }
    }

    #[test]
    fn invalid_tokens_fail_closed_without_echoing_them() {
        for token in ["", "has space", "line\nbreak", "tab\there"] {
            let mut document = valid_document();
            document
                .as_object_mut()
                .expect("object")
                .insert("auth_token".to_owned(), json!(token));
            let error = parse_descriptor(&document.to_string()).expect_err("must fail");
            assert_eq!(error, AdProbeError::InvalidToken);
            if !token.is_empty() {
                assert!(!error.to_string().contains(token));
            }
        }
        let mut missing = valid_document();
        missing
            .as_object_mut()
            .expect("object")
            .remove("auth_token");
        assert_eq!(
            parse_descriptor(&missing.to_string()),
            Err(AdProbeError::InvalidToken)
        );
    }

    #[test]
    fn invalid_endpoint_ids_fail_closed() {
        for endpoint_id in ["", "abc", &"z".repeat(64), &"a".repeat(63)] {
            let mut document = valid_document();
            document
                .as_object_mut()
                .expect("object")
                .insert("endpoint_id".to_owned(), json!(endpoint_id));
            assert_eq!(
                parse_descriptor(&document.to_string()),
                Err(AdProbeError::InvalidEndpointId),
                "must reject endpoint id of length {}",
                endpoint_id.len()
            );
        }
    }

    #[test]
    fn error_codes_are_stable() {
        assert_eq!(
            AdProbeError::DescriptorMissing.code(),
            "AD_HUB_DESCRIPTOR_MISSING"
        );
        assert_eq!(
            AdProbeError::DescriptorUnreadable.code(),
            "AD_HUB_DESCRIPTOR_UNREADABLE"
        );
        assert_eq!(
            AdProbeError::DescriptorUnsafePath.code(),
            "AD_HUB_DESCRIPTOR_UNSAFE_PATH"
        );
        assert_eq!(
            AdProbeError::DescriptorTooLarge.code(),
            "AD_HUB_DESCRIPTOR_TOO_LARGE"
        );
        assert_eq!(
            AdProbeError::DescriptorMalformed.code(),
            "AD_HUB_DESCRIPTOR_MALFORMED"
        );
        assert_eq!(
            AdProbeError::SchemaUnsupported.code(),
            "AD_HUB_SCHEMA_UNSUPPORTED"
        );
        assert_eq!(
            AdProbeError::DescriptorUnknownField.code(),
            "AD_HUB_DESCRIPTOR_UNKNOWN_FIELD"
        );
        assert_eq!(
            AdProbeError::InvalidBaseUrl.code(),
            "AD_HUB_BASE_URL_INVALID"
        );
        assert_eq!(AdProbeError::InvalidToken.code(), "AD_HUB_TOKEN_INVALID");
        assert_eq!(
            AdProbeError::InvalidEndpointId.code(),
            "AD_HUB_ENDPOINT_ID_INVALID"
        );
        assert_eq!(
            AdProbeError::InvalidOptionalField.code(),
            "AD_HUB_OPTIONAL_FIELD_INVALID"
        );
    }

    #[test]
    fn descriptor_path_resolution_matches_the_pa_contract() {
        let home = Path::new("/home/synthetic");
        let explicit = vec![(
            "AETHER_CONFIG_DIR".to_owned(),
            " /custom/aether ".to_owned(),
        )];
        assert_eq!(
            resolve_descriptor_path(AdPlatform::Windows, &explicit, home),
            Path::new("/custom/aether").join("agent-hub.json")
        );

        let app_data = vec![(
            "APPDATA".to_owned(),
            "C:\\Users\\synthetic\\AppData\\Roaming".to_owned(),
        )];
        assert_eq!(
            resolve_descriptor_path(AdPlatform::Windows, &app_data, home),
            Path::new("C:\\Users\\synthetic\\AppData\\Roaming")
                .join("AetherDesk")
                .join("agent-hub.json")
        );

        assert_eq!(
            resolve_descriptor_path(AdPlatform::Windows, &[], home),
            home.join("AppData")
                .join("Roaming")
                .join("AetherDesk")
                .join("agent-hub.json")
        );

        assert_eq!(
            resolve_descriptor_path(AdPlatform::MacOs, &[], home),
            home.join("Library")
                .join("Application Support")
                .join("AetherDesk")
                .join("agent-hub.json")
        );

        assert_eq!(
            resolve_descriptor_path(AdPlatform::Other, &[], home),
            home.join(".config")
                .join("aether-desk")
                .join("agent-hub.json")
        );

        let xdg = vec![("XDG_CONFIG_HOME".to_owned(), "/xdg".to_owned())];
        assert_eq!(
            resolve_descriptor_path(AdPlatform::Other, &xdg, home),
            Path::new("/xdg").join("aether-desk").join("agent-hub.json")
        );
    }
}
