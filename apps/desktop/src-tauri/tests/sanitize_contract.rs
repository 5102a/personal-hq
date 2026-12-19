use personal_hq_desktop_lib::sanitize::{
    sanitize_header_name, sanitize_json, sanitize_json_str, sanitize_str, sanitize_text,
};
use serde_json::json;

#[test]
fn redacts_bearer_headers_api_keys_cookies_tickets_and_daemon_tokens() {
    let daemon_token = "0123456789abcdef0123456789abcdef0123456789abcdef";
    let api_key = format!("sk-{}", "k".repeat(24));
    let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c2lnbmF0dXJl";
    let ws_ticket = format!("sf-ws-ticket.{}", "A".repeat(43));
    let input = format!(
        "Authorization: Bearer header-secret-123\n\
         x-sf-token: xsf-secret-456\n\
         Cookie: sid=cookie-secret-789; path=/tmp\n\
         Set-Cookie: session=synthetic-cookie\n\
         api_key={api_key}\n\
         ws_ticket=ws-ticket-value\n\
         {ws_ticket}\n\
         {jwt}\n\
         daemon-token={daemon_token}\n\
         maybe Bearer short\n\
         short Authorization: Bearer abc"
    );
    let out = sanitize_text(&input);

    for secret in [
        "header-secret-123",
        "xsf-secret-456",
        "cookie-secret-789",
        "synthetic-cookie",
        &api_key,
        "ws-ticket-value",
        &"A".repeat(43),
        jwt,
        daemon_token,
        "Bearer short",
        "Bearer abc",
    ] {
        assert!(!out.contains(secret), "leaked {secret:?} in {out:?}");
    }
    assert!(out.contains("REDACTED"));
    assert_eq!(sanitize_header_name("x-sf-token"), "REDACTED");
    assert_eq!(sanitize_header_name("cookie"), "REDACTED");
    assert_eq!(sanitize_header_name("content-type"), "content-type");
}

#[test]
fn redacts_complete_and_truncated_pem_and_token_edge_cases() {
    let full = format!(
        "{b} {kind}PRIVATE KEY-----\nc3ludGhldGljLXByaXZhdGUta2V5LW1hdGVyaWFs\n{e} {kind}PRIVATE KEY-----",
        b = ["-----", "BEGIN"].join(""),
        e = ["-----", "END"].join(""),
        kind = "OPENSSH "
    );
    let truncated = format!(
        "prefix {b} RSA PRIVATE KEY-----\naaaabbbbcccc",
        b = ["-----", "BEGIN"].join("")
    );
    let input = format!("{full}\n{truncated}");
    let out = sanitize_text(&input);
    assert!(!out.contains("c3ludGhldGlj"));
    assert!(!out.contains("aaaabbbbcccc"));
    assert!(!out.contains("BEGIN RSA PRIVATE KEY"));
    assert!(out.contains("[REDACTED PEM]"));
}

#[test]
fn masks_windows_macos_linux_user_paths_and_urls_without_leaking_user() {
    let win_root = ["C:", "Users", "alice"].join("\\");
    let mac_root = ["", "Users", "bob"].join("/");
    let input = [
        format!(r#"{}\project\file.txt"#, win_root),
        format!("{}/work/app.rs", mac_root),
        "/home/carol/.software-factory/daemon.json".to_string(),
        "/root/secret-project/x".to_string(),
        "https://dave:super-secret@example.invalid/path?token=query-secret&api_key=key123"
            .to_string(),
        "wss://user:pass@example.invalid/socket".to_string(),
    ]
    .join("\n");
    let out = sanitize_text(&input);
    for secret in [
        "alice",
        "bob",
        "carol",
        "dave",
        "user:pass",
        "super-secret",
        "query-secret",
        "key123",
        "secret-project",
        "pass",
    ] {
        assert!(!out.contains(secret), "leaked {secret:?} in {out:?}");
    }
    assert!(out.contains("<HOME>"));
    assert!(out.contains("REDACTED"));
    // Sanitization must be idempotent for already placeholder-sanitized paths.
    assert_eq!(sanitize_text(&out), out);
}

#[test]
fn sanitizes_nested_json_keys_and_values_and_json_strings() {
    let user_path = format!("{}\\{}", ["C:", "Users"].join("\\"), "zoe") + r"\work";
    let input = json!({
        "access-token": "nested-access-secret",
        "nested": {
            "x-cookie": "cookie-secret",
            "X-Api-Key": "nested-api-secret",
            "wsTicket": "ticket-secret",
            "authorization": "Bearer abc123",
            "safe": user_path,
            "list": [{"password": "pass-secret"}, {"message": "Bearer list-secret"}]
        }
    });
    let out = sanitize_json(&input).to_string();
    for secret in [
        "nested-access-secret",
        "cookie-secret",
        "nested-api-secret",
        "ticket-secret",
        "abc123",
        "zoe",
        "pass-secret",
        "list-secret",
    ] {
        assert!(!out.contains(secret), "leaked {secret:?} in {out:?}");
    }
    let plain = sanitize_json_str("Authorization: Bearer raw-secret-999");
    assert!(!plain.contains("raw-secret-999"));
    assert_eq!(sanitize_str("token=abc123"), "token=REDACTED");
}

#[test]
fn preserves_sf_business_ids_and_redacts_camel_case_credential_keys() {
    let input = json!({
        "sessionId": "sess-9001",
        "factoryId": "factory-main",
        "projectId": "proj-desktop",
        "runId": "run-42",
        "authToken": "plain-auth-secret",
        "accessToken": "plain-access-secret",
        "refreshToken": "plain-refresh-secret",
        "idToken": "plain-id-secret",
        "sfToken": "plain-sf-secret",
        "daemonToken": "plain-daemon-secret",
        "paLeaseToken": "plain-lease-secret",
        "clientSecret": "plain-client-secret",
        "apiSecret": "plain-api-secret",
        "providerApiKey": "plain-provider-key",
        "userPassword": "plain-user-password",
        "APIKey": "plain-acronym-key",
        "xSfToken": "plain-xsf-secret",
        "sessionToken": "plain-session-token",
        "JSESSIONID": "plain-jsessionid",
        "PHPSESSID": "plain-phpsessid"
    });
    let out = sanitize_json(&input);
    assert_eq!(out["sessionId"], "sess-9001");
    assert_eq!(out["factoryId"], "factory-main");
    assert_eq!(out["projectId"], "proj-desktop");
    assert_eq!(out["runId"], "run-42");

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
        "APIKey",
        "xSfToken",
        "sessionToken",
        "JSESSIONID",
        "PHPSESSID",
    ] {
        assert_eq!(
            out[key], "REDACTED",
            "credential key {key} must be redacted"
        );
    }
}

#[test]
fn redacts_prefix_colliding_paths_non_greedy_windows_paths_and_emails() {
    let win_collide = ["C:", "Users", "Users", "work"].join("\\");
    let win_inline = ["C:", "Users", "alice"].join("\\");
    let mac_collide = ["", "Users", "Users", "code"].join("/");
    let input = format!(
        "/home/home/project\n\
         {mac_collide}\n\
         {win_collide}\n\
         failed reading {win_inline} while syncing @5102a/personal-hq-desktop\n\
         contact dev.ops+alert@example.org; fallback=https://bob:pw@example.invalid/api"
    );
    let out = sanitize_text(&input);
    assert!(out.contains("/home/<HOME>/project"), "out={out:?}");
    let expected_mac = ["", "Users", "<HOME>", "code"].join("/");
    assert!(out.contains(&expected_mac), "out={out:?}");
    assert!(out.contains("C:\\Users\\<HOME>\\work"), "out={out:?}");
    assert!(
        out.contains("failed reading C:\\Users\\<HOME> while syncing @5102a/personal-hq-desktop"),
        "out={out:?}"
    );
    assert!(!out.contains("dev.ops+alert@example.org"), "out={out:?}");
    assert!(out.contains("contact REDACTED;"), "out={out:?}");
    assert!(
        out.contains("fallback=https://REDACTED@example.invalid/api"),
        "out={out:?}"
    );
    assert_eq!(sanitize_text(&out), out);
}
