//! Shared DTO/log redaction and sanitization pipeline for the desktop host.
//!
//! Sanitization is intentionally conservative: every outward-facing string and
//! JSON value can be passed through [`sanitize_text`] or [`sanitize_json`]
//! without needing to know which upstream service produced it. Secrets are
//! replaced with stable, non-reversible markers (`REDACTED`, `<HOME>`), so
//! diagnostics remain useful without exposing credentials or user paths.

use regex::Regex;
use serde_json::Value;
use std::sync::OnceLock;

const REDACTED: &str = "REDACTED";

fn private_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?is)-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED) )?PRIVATE KEY-----.*?-----END (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED) )?PRIVATE KEY-----",
        )
        .expect("private key regex must compile")
    })
}

fn truncated_private_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?is)-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED) )?PRIVATE KEY-----.*$")
            .expect("truncated private key regex must compile")
    })
}

fn bearer_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?i)\b(Authorization\s*:\s*Bearer\s+)([^\s,;"']+)"#)
            .expect("authorization header regex must compile")
    })
}

fn bearer_word_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\b(Bearer\s+)([A-Za-z0-9._~+/=-]{1,})")
            .expect("bearer token regex must compile")
    })
}

fn header_secret_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?i)\b(x[_-]?sf[_-]?token|x[_-]?api[_-]?key|api[\s_-]?key|access[\s_-]?token|auth[\s_-]?token|refresh[\s_-]?token|id[\s_-]?token|sf[\s_-]?token|token|password|passwd|secret|ws[\s_-]?ticket|ticket)(\s*[:=]\s*["']?)([^\s,;"'}\]]+)"#,
        )
        .expect("header/field secret regex must compile")
    })
}

fn query_secret_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)([?&](?:x-sf-token|x_sf_token|token|access_token|access-token|auth_token|auth-token|refresh_token|refresh-token|api_key|api-key|apikey|key|ticket|ws_ticket|ws-ticket)=)([^&#\s]+)",
        )
        .expect("query secret regex must compile")
    })
}

fn ws_ticket_protocol_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"sf-ws-ticket\.[A-Za-z0-9_-]{8,}")
            .expect("ws ticket protocol regex must compile")
    })
}

fn cookie_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\b((?:Set-)?Cookie\s*:\s*)([^\r\n]+)")
            .expect("cookie header regex must compile")
    })
}

fn jwt_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")
            .expect("jwt regex must compile")
    })
}

fn common_token_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9_]{16,}|gho_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b",
        )
        .expect("common token regex must compile")
    })
}

fn windows_user_path_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // Synthetic placeholders such as `<HOME>` or `user` are kept intact.
        Regex::new(r#"(?i)([A-Za-z]:[\\/]+Users[\\/]+)([^\\/"'\r\n]+)"#)
            .expect("windows path regex must compile")
    })
}

fn root_user_path_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?x)(^|[\s"'(=\[])(/root/)([^/\s"')]+)"#)
            .expect("root path regex must compile")
    })
}

fn posix_user_path_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?x)(^|[\s"'(=\[])(/(?:home|Users)/)([^/\s"')]+)"#)
            .expect("posix path regex must compile")
    })
}

fn url_credentials_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\b((?:https?|wss?)://)[^\s@]+@")
            .expect("url credential regex must compile")
    })
}

fn hex_daemon_token_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\b[0-9a-fA-F]{48}\b").expect("daemon token regex must compile"))
}

/// Remove/mask secrets, PEM blocks and user paths from arbitrary text.
pub fn sanitize_text(input: &str) -> String {
    let mut out = input.to_string();
    out = private_key_re()
        .replace_all(&out, "[REDACTED PEM]")
        .into_owned();
    out = truncated_private_key_re()
        .replace_all(&out, "[REDACTED PEM]")
        .into_owned();
    out = bearer_re().replace_all(&out, "${1}REDACTED").into_owned();
    out = bearer_word_re()
        .replace_all(&out, "${1}REDACTED")
        .into_owned();
    out = header_secret_re()
        .replace_all(&out, "${1}${2}REDACTED")
        .into_owned();
    out = cookie_re().replace_all(&out, "${1}REDACTED").into_owned();
    out = url_credentials_re()
        .replace_all(&out, "${1}REDACTED@")
        .into_owned();
    out = query_secret_re()
        .replace_all(&out, "${1}REDACTED")
        .into_owned();
    out = ws_ticket_protocol_re()
        .replace_all(&out, "sf-ws-ticket.REDACTED")
        .into_owned();
    out = hex_daemon_token_re()
        .replace_all(&out, REDACTED)
        .into_owned();
    out = jwt_re().replace_all(&out, REDACTED).into_owned();
    out = common_token_re().replace_all(&out, REDACTED).into_owned();
    for re in [
        windows_user_path_re(),
        posix_user_path_re(),
        root_user_path_re(),
    ] {
        out = re
            .replace_all(&out, |caps: &regex::Captures<'_>| {
                // The last capture group is always the user segment; earlier
                // groups are the leading anchor and directory prefix.
                let user = caps
                    .iter()
                    .skip(1)
                    .flatten()
                    .last()
                    .map_or("", |m| m.as_str());
                if user == "<HOME>"
                    || user == "user"
                    || user == "runneradmin"
                    || user == "your-user"
                {
                    caps.get(0)
                        .map_or(String::new(), |m| m.as_str().to_string())
                } else {
                    let mut result = String::new();
                    if let Some(m) = caps.get(0) {
                        let whole = m.as_str();
                        if let Some(idx) = whole.find(user) {
                            result.push_str(&whole[..idx]);
                            result.push_str("<HOME>");
                            result.push_str(&whole[idx + user.len()..]);
                        } else {
                            result.push_str(whole);
                        }
                    }
                    result
                }
            })
            .into_owned();
    }
    out
}

/// Redact a string value, useful at DTO/log boundaries where a string may be
/// an error body or a URL rather than a plain user-facing label.
pub fn sanitize_str(input: &str) -> String {
    sanitize_text(input)
}

fn sensitive_key(key: &str) -> bool {
    let lower = key
        .chars()
        .map(|ch| match ch {
            '-' | '.' | ' ' => '_',
            other => other.to_ascii_lowercase(),
        })
        .collect::<String>();
    matches!(
        lower.as_str(),
        "token"
            | "auth_token"
            | "access_token"
            | "refresh_token"
            | "id_token"
            | "sf_token"
            | "x_sf_token"
            | "x_api_key"
            | "ws_ticket"
            | "ticket"
            | "authorization"
            | "proxy_authorization"
            | "password"
            | "passwd"
            | "secret"
            | "api_key"
            | "apikey"
            | "cookie"
            | "set_cookie"
    ) || lower.ends_with("_token")
        || lower.ends_with("_secret")
        || lower.ends_with("_password")
        || lower.ends_with("_api_key")
        || lower.contains("api_key")
        || lower.contains("ticket")
        || lower.contains("cookie")
        || lower.contains("sessionid")
        || lower == "x_sf_token"
}

/// Recursively redact JSON values before exposing them to the renderer or logs.
pub fn sanitize_json(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = serde_json::Map::with_capacity(map.len());
            for (key, value) in map {
                if sensitive_key(key) {
                    out.insert(key.clone(), Value::String(REDACTED.to_string()));
                } else {
                    out.insert(key.clone(), sanitize_json(value));
                }
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(sanitize_json).collect()),
        Value::String(text) => Value::String(sanitize_text(text)),
        other => other.clone(),
    }
}

/// Convenience helper for JSON payloads carried as text.
pub fn sanitize_json_str(input: &str) -> String {
    match serde_json::from_str::<Value>(input) {
        Ok(value) => sanitize_json(&value).to_string(),
        Err(_) => sanitize_text(input),
    }
}

/// Redact a header name if it is credential-bearing; otherwise sanitize its text.
pub fn sanitize_header_name(name: &str) -> String {
    if sensitive_key(name) {
        REDACTED.to_string()
    } else {
        sanitize_text(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn redacts_authorization_bearer_and_header_values() {
        let text = "Authorization: Bearer example-secret-token-12345\nx-sf-token: another-secret";
        let out = sanitize_text(text);
        assert!(!out.contains("example-secret-token-12345"));
        assert!(!out.contains("another-secret"));
        assert!(out.contains("REDACTED"));
    }

    #[test]
    fn redacts_api_keys_jwt_cookie_and_ws_ticket() {
        let synthetic_key = format!("sk-{}", "x".repeat(24));
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkZW1vIn0.signature12345";
        let text = format!(
            "Cookie: sid=cookie-secret-value\nWS ticket=ws-ticket-secret\nkey={synthetic_key}\n{jwt}"
        );
        let out = sanitize_text(&text);
        assert!(!out.contains(&synthetic_key));
        assert!(!out.contains("cookie-secret-value"));
        assert!(!out.contains("ws-ticket-secret"));
        assert!(!out.contains(jwt));
        assert!(out.contains("REDACTED"));
    }

    #[test]
    fn removes_pem_private_key_blocks() {
        let begin = format!("-----BEGIN {}PRIVATE KEY-----", "RSA ");
        let end = format!("-----END {}PRIVATE KEY-----", "RSA ");
        let text = format!("before\n{begin}\nMII_Ephemoral_private_material\n{end}\nafter");
        let out = sanitize_text(&text);
        assert!(!out.contains("MII_Ephemoral_private_material"));
        assert!(out.contains("[REDACTED PEM]"));
        assert!(out.starts_with("before"));
        assert!(out.ends_with("after"));
    }

    #[test]
    fn masks_user_paths_and_url_credentials() {
        let win_path = ["C:", r"\Users", "alice"].join("\\");
        let mac_path = ["", "Users", "alice", "project"].join("/");
        let home_path = ["", "home", "alice", "project"].join("/");
        let text = format!(
            "{}\n{mac_path}\n{home_path}\nhttps://alice:pw@example.invalid/x?token=abc123",
            win_path
        );
        let out = sanitize_text(&text);
        assert!(!out.contains("alice"), "out={out:?}");
        assert!(!out.contains("pw@example"));
        assert!(!out.contains("abc123"));
        assert!(out.contains("<HOME>"));
        assert!(out.contains("<HOME>/project"));
    }

    #[test]
    fn sanitize_json_removes_sensitive_fields_recursively() {
        let safe_path = ["", "home", "alice", "x"].join("/");
        let value = json!({
            "token": "do-not-leak",
            "nested": {"Authorization": "Bearer do-not-leak", "safe": safe_path},
            "items": [{"ws_ticket": "ticket-value"}]
        });
        let out = sanitize_json(&value).to_string();
        assert!(!out.contains("do-not-leak"));
        assert!(!out.contains("ticket-value"));
        assert!(!out.contains("alice"));
        assert!(out.contains("REDACTED"));
    }

    #[test]
    fn sanitize_json_str_falls_back_to_plain_text() {
        let out = sanitize_json_str("Authorization: Bearer secret-value-123456");
        assert!(!out.contains("secret-value-123456"));
    }
}
