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
            r#"(?i)\b(x[_-]?sf[_-]?token|x[_-]?api[_-]?key|api[\s_-]?key|access[\s_-]?token|auth[\s_-]?token|refresh[\s_-]?token|id[\s_-]?token|sf[\s_-]?token|daemon[\s_-]?token|pa[\s_-]?lease[\s_-]?token|client[\s_-]?secret|api[\s_-]?secret|token|password|passwd|secret|ws[\s_-]?ticket|ticket)(\s*[:=]\s*["']?)([^\s,;"'}\]]+)"#,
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
        Regex::new(r#"(?i)([A-Za-z]:[\\/]+Users[\\/]+)([^\\/"'\r\n\s),;\]]+)"#)
            .expect("windows path regex must compile")
    })
}

fn root_user_path_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?x)(^|[\s"'(=\[])(/root/)([^/\s"'),;\]]+)"#)
            .expect("root path regex must compile")
    })
}

fn posix_user_path_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?x)(^|[\s"'(=\[])(/(?:home|Users)/)([^/\s"'),;\]]+)"#)
            .expect("posix path regex must compile")
    })
}

fn email_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:://)?\b([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,24})\b",
        )
        .expect("email regex must compile")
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
    out = email_re()
        .replace_all(&out, |caps: &regex::Captures<'_>| {
            let whole = caps.get(0).map_or("", |m| m.as_str());
            if whole.starts_with("://") {
                whole.to_string()
            } else {
                REDACTED.to_string()
            }
        })
        .into_owned();
    for re in [
        windows_user_path_re(),
        posix_user_path_re(),
        root_user_path_re(),
    ] {
        out = re
            .replace_all(&out, |caps: &regex::Captures<'_>| {
                // The last capture group is always the user segment; earlier
                // groups are the leading anchor and directory prefix.
                let Some(whole_match) = caps.get(0) else {
                    return String::new();
                };
                let Some(user_match) = caps.iter().skip(1).flatten().last() else {
                    return whole_match.as_str().to_string();
                };
                let user = user_match.as_str();
                if user == "<HOME>"
                    || user == "user"
                    || user == "runneradmin"
                    || user == "your-user"
                {
                    whole_match.as_str().to_string()
                } else {
                    let whole = whole_match.as_str();
                    let rel_start = user_match.start() - whole_match.start();
                    let rel_end = user_match.end() - whole_match.start();
                    let mut result = String::with_capacity(whole.len() + 6);
                    result.push_str(&whole[..rel_start]);
                    result.push_str("<HOME>");
                    result.push_str(&whole[rel_end..]);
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

fn normalize_key_snake_case(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    let mut out = String::with_capacity(key.len() + 4);
    for (idx, &ch) in chars.iter().enumerate() {
        match ch {
            '-' | '.' | ' ' | '_' => {
                if !out.is_empty() && !out.ends_with('_') {
                    out.push('_');
                }
            }
            c if c.is_ascii_uppercase() => {
                let prev = idx.checked_sub(1).map(|i| chars[i]);
                let next = chars.get(idx + 1).copied();
                let boundary = match prev {
                    Some(p) if p.is_ascii_lowercase() || p.is_ascii_digit() => true,
                    Some(p) if p.is_ascii_uppercase() => {
                        next.is_some_and(|n| n.is_ascii_lowercase())
                    }
                    _ => false,
                };
                if boundary && !out.is_empty() && !out.ends_with('_') {
                    out.push('_');
                }
                out.push(c.to_ascii_lowercase());
            }
            other => out.push(other.to_ascii_lowercase()),
        }
    }
    out
}

fn sensitive_key(key: &str) -> bool {
    let lower = normalize_key_snake_case(key);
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
            | "private_key"
            | "cookie"
            | "set_cookie"
            | "jsessionid"
            | "phpsessid"
    ) || lower.ends_with("_token")
        || lower.ends_with("_secret")
        || lower.ends_with("_password")
        || lower.ends_with("_passwd")
        || lower.ends_with("_api_key")
        || lower.ends_with("_apikey")
        || lower.ends_with("_private_key")
        || lower.contains("api_key")
        || lower.contains("ticket")
        || lower.contains("cookie")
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

    #[test]
    fn preserves_sf_business_ids_while_redacting_camel_case_and_session_credentials() {
        let value = json!({
            "sessionId": "sess-12345",
            "factoryId": "factory-alpha",
            "projectId": "proj-beta",
            "runId": "run-999",
            "authToken": "plain-auth-tok",
            "accessToken": "plain-access-tok",
            "refreshToken": "plain-refresh-tok",
            "idToken": "plain-id-tok",
            "sfToken": "plain-sf-tok",
            "daemonToken": "plain-daemon-tok",
            "paLeaseToken": "plain-lease-tok",
            "clientSecret": "plain-client-sec",
            "apiSecret": "plain-api-sec",
            "providerApiKey": "plain-provider-key",
            "userPassword": "plain-user-pass",
            "sessionToken": "plain-sess-tok",
            "JSESSIONID": "plain-jsess",
            "PHPSESSID": "plain-phpsess"
        });
        let out = sanitize_json(&value);
        assert_eq!(out["sessionId"], "sess-12345");
        assert_eq!(out["factoryId"], "factory-alpha");
        assert_eq!(out["projectId"], "proj-beta");
        assert_eq!(out["runId"], "run-999");
        for key in [
            "authToken",
            "accessToken",
            "refreshToken",
            "idToken",
            "sfToken",
            "daemonToken",
            "paLeaseToken",
            "clientSecret",
            "apiSecret",
            "providerApiKey",
            "userPassword",
            "sessionToken",
            "JSESSIONID",
            "PHPSESSID",
        ] {
            assert_eq!(out[key], "REDACTED", "expected {key} to be redacted");
        }
    }

    #[test]
    fn handles_prefix_collision_non_greedy_windows_paths_and_emails() {
        let win_collide = ["C:", "Users", "Users", "work"].join("\\");
        let posix_collide = "/home/home/project";
        let sentence = format!(
            "reading {} while contacting alice.smith+ops@example.org (copy: {}); url=https://bob:pw@example.invalid/x",
            ["C:", "Users", "alice"].join("\\"),
            win_collide
        );
        let out = sanitize_text(&format!("{posix_collide}\n{sentence}"));
        assert!(out.contains("/home/<HOME>/project"), "out={out:?}");
        assert!(
            out.contains("C:\\Users\\<HOME> while contacting"),
            "out={out:?}"
        );
        assert!(
            out.contains("(copy: C:\\Users\\<HOME>\\work);"),
            "out={out:?}"
        );
        assert!(!out.contains("alice.smith+ops@example.org"), "out={out:?}");
        assert!(
            out.contains("https://REDACTED@example.invalid/x"),
            "out={out:?}"
        );
        assert_eq!(sanitize_text(&out), out);
    }
}
