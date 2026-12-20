//! M1-04 contract tests for the read-only AetherDesk Hub descriptor probe.
//!
//! Every case uses a synthetic descriptor in a temporary directory. The probe
//! must never write, never change permissions, and never open a socket.

use personal_hq_desktop_lib::ad_probe::{
    parse_descriptor, probe_descriptor, AdHubDescriptor, AdPlatform, AdProbeError,
    AD_HUB_MAX_DESCRIPTOR_BYTES,
};
use std::fs;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

const TOKEN: &str = "synthetic-hub-token-value";
const ENDPOINT: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

fn descriptor_json() -> String {
    format!(
        "{{\"base_url\":\"http://127.0.0.1:41234\",\"auth_token\":\"{TOKEN}\",\"endpoint_id\":\"{ENDPOINT}\"}}"
    )
}

fn write_descriptor(directory: &TempDir, content: &str) -> PathBuf {
    let path = directory.path().join("agent-hub.json");
    fs::write(&path, content).expect("write descriptor");
    path
}

fn directory_entries(directory: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(directory)
        .expect("read dir")
        .map(|entry| {
            entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    names
}

#[test]
fn valid_descriptor_is_parsed_and_the_summary_hides_the_token() {
    let directory = tempfile::tempdir().expect("tempdir");
    let path = write_descriptor(&directory, &descriptor_json());

    let descriptor = probe_descriptor(&path).expect("probe");

    assert_eq!(descriptor.base_url(), "http://127.0.0.1:41234");
    assert_eq!(descriptor.endpoint_id(), ENDPOINT);
    assert_eq!(descriptor.schema_version(), 1);
    assert_eq!(descriptor.auth_token(), TOKEN);

    let summary = descriptor.summary();
    assert!(summary.token_present);
    let rendered = serde_json::to_string(&summary).expect("serialize");
    assert!(!rendered.contains(TOKEN));
    let debug = format!("{descriptor:?}");
    assert!(!debug.contains(TOKEN));
}

#[test]
fn missing_descriptor_fails_closed_and_creates_nothing() {
    let directory = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("agent-hub.json");

    let error = probe_descriptor(&path).expect_err("must fail");

    assert_eq!(error, AdProbeError::DescriptorMissing);
    assert_eq!(error.code(), "AD_HUB_DESCRIPTOR_MISSING");
    assert!(!path.exists());
    assert!(directory_entries(directory.path()).is_empty());
}

#[test]
fn malformed_descriptor_fails_closed() {
    let directory = tempfile::tempdir().expect("tempdir");
    for content in ["", "{", "not json", "[]", "null"] {
        let path = write_descriptor(&directory, content);
        assert_eq!(
            probe_descriptor(&path).expect_err("must fail"),
            AdProbeError::DescriptorMalformed,
            "must reject {content:?}"
        );
    }
}

#[test]
fn unknown_field_fails_closed() {
    let directory = tempfile::tempdir().expect("tempdir");
    let content = format!(
        "{{\"base_url\":\"http://127.0.0.1:41234\",\"auth_token\":\"{TOKEN}\",\"endpoint_id\":\"{ENDPOINT}\",\"unexpected_field\":\"synthetic\"}}"
    );
    let path = write_descriptor(&directory, &content);

    let error = probe_descriptor(&path).expect_err("must fail");

    assert_eq!(error, AdProbeError::DescriptorUnknownField);
    assert_eq!(error.code(), "AD_HUB_DESCRIPTOR_UNKNOWN_FIELD");
}

#[test]
fn real_descriptor_shape_with_hub_metadata_is_accepted() {
    let directory = tempfile::tempdir().expect("tempdir");
    let content = format!(
        "{{\"pid\":4242,\"bind_addr\":\"127.0.0.1:41234\",\"base_url\":\"http://127.0.0.1:41234\",\"auth_token\":\"{TOKEN}\",\"endpoint_id\":\"{ENDPOINT}\",\"device_name\":\"synthetic-host\",\"app_version\":\"0.9.0\"}}"
    );
    let path = write_descriptor(&directory, &content);

    let descriptor = probe_descriptor(&path).expect("probe");

    assert_eq!(descriptor.base_url(), "http://127.0.0.1:41234");
    assert_eq!(descriptor.endpoint_id(), ENDPOINT);
    assert_eq!(descriptor.schema_version(), 1);
    assert_eq!(descriptor.auth_token(), TOKEN);
    let summary = descriptor.summary();
    assert!(summary.token_present);
    assert!(!serde_json::to_string(&summary)
        .expect("serialize")
        .contains(TOKEN));
    assert!(!format!("{descriptor:?}").contains(TOKEN));
}

#[test]
fn optional_field_type_errors_fail_closed_with_a_stable_code() {
    let directory = tempfile::tempdir().expect("tempdir");
    for (field, value) in [
        ("pid", "\"4242\""),
        ("pid", "0"),
        ("pid", "1.5"),
        ("pid", "null"),
        ("bind_addr", "\"127.0.0.1 41234\""),
        ("bind_addr", "41234"),
        ("device_name", "\"   \""),
        ("device_name", "42"),
        ("app_version", "1"),
        ("app_version", "\"1.0\\n2\""),
    ] {
        let content = format!(
            "{{\"base_url\":\"http://127.0.0.1:41234\",\"auth_token\":\"{TOKEN}\",\"endpoint_id\":\"{ENDPOINT}\",\"{field}\":{value}}}"
        );
        let path = write_descriptor(&directory, &content);

        let error = probe_descriptor(&path).expect_err("must fail");

        assert_eq!(
            error,
            AdProbeError::InvalidOptionalField,
            "must reject {field}={value}"
        );
        assert_eq!(error.code(), "AD_HUB_OPTIONAL_FIELD_INVALID");
    }
}

#[test]
fn size_limit_is_enforced_on_bytes_read_not_metadata() {
    let directory = tempfile::tempdir().expect("tempdir");
    let base = descriptor_json();
    let limit = AD_HUB_MAX_DESCRIPTOR_BYTES as usize;
    assert!(base.len() < limit);

    let mut exact = base.clone();
    exact.push_str(&" ".repeat(limit - base.len()));
    assert_eq!(exact.len(), limit);
    let exact_path = write_descriptor(&directory, &exact);
    probe_descriptor(&exact_path).expect("a descriptor of exactly the limit is accepted");

    let mut over = base;
    over.push_str(&" ".repeat(limit + 1 - over.len()));
    assert_eq!(over.len(), limit + 1);
    let over_path = write_descriptor(&directory, &over);
    assert_eq!(
        probe_descriptor(&over_path).expect_err("must fail"),
        AdProbeError::DescriptorTooLarge
    );
}

#[test]
fn higher_schema_version_fails_closed() {
    let directory = tempfile::tempdir().expect("tempdir");
    let content = format!(
        "{{\"schema_version\":2,\"base_url\":\"http://127.0.0.1:41234\",\"auth_token\":\"{TOKEN}\",\"endpoint_id\":\"{ENDPOINT}\"}}"
    );
    let path = write_descriptor(&directory, &content);

    let error = probe_descriptor(&path).expect_err("must fail");

    assert_eq!(error, AdProbeError::SchemaUnsupported);
    assert_eq!(error.code(), "AD_HUB_SCHEMA_UNSUPPORTED");
}

#[test]
fn oversized_descriptor_fails_closed() {
    let directory = tempfile::tempdir().expect("tempdir");
    let padding = "a".repeat(AD_HUB_MAX_DESCRIPTOR_BYTES as usize);
    let content = format!(
        "{{\"base_url\":\"http://127.0.0.1:41234\",\"auth_token\":\"{TOKEN}\",\"endpoint_id\":\"{ENDPOINT}\",\"padding\":\"{padding}\"}}"
    );
    let path = write_descriptor(&directory, &content);

    assert_eq!(
        probe_descriptor(&path).expect_err("must fail"),
        AdProbeError::DescriptorTooLarge
    );
}

#[test]
fn directory_path_is_rejected_as_unsafe() {
    let directory = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("agent-hub.json");
    fs::create_dir(&path).expect("create dir");

    assert_eq!(
        probe_descriptor(&path).expect_err("must fail"),
        AdProbeError::DescriptorUnsafePath
    );
}

#[cfg(unix)]
#[test]
fn symlinked_descriptor_is_rejected_as_unsafe() {
    let directory = tempfile::tempdir().expect("tempdir");
    let target = write_descriptor(&directory, &descriptor_json());
    let link = directory.path().join("linked-hub.json");
    std::os::unix::fs::symlink(&target, &link).expect("symlink");

    assert_eq!(
        probe_descriptor(&link).expect_err("must fail"),
        AdProbeError::DescriptorUnsafePath
    );
}

#[test]
fn probing_never_writes_or_changes_the_descriptor() {
    let directory = tempfile::tempdir().expect("tempdir");
    let path = write_descriptor(&directory, &descriptor_json());
    let before_bytes = fs::read(&path).expect("read");
    let before_entries = directory_entries(directory.path());

    let descriptor = probe_descriptor(&path).expect("probe");
    let _ = probe_descriptor(&path).expect("probe again");

    assert_eq!(fs::read(&path).expect("read"), before_bytes);
    assert_eq!(directory_entries(directory.path()), before_entries);
    assert_eq!(descriptor.endpoint_id(), ENDPOINT);
}

#[test]
fn non_loopback_base_url_fails_closed() {
    let content = format!(
        "{{\"base_url\":\"http://hub.invalid:41234\",\"auth_token\":\"{TOKEN}\",\"endpoint_id\":\"{ENDPOINT}\"}}"
    );
    assert_eq!(
        parse_descriptor(&content).expect_err("must fail"),
        AdProbeError::InvalidBaseUrl
    );
}

#[test]
fn descriptor_path_resolution_prefers_the_explicit_config_dir() {
    let vars = vec![
        (
            "AETHER_CONFIG_DIR".to_owned(),
            "/synthetic/aether".to_owned(),
        ),
        ("APPDATA".to_owned(), "C:\\synthetic\\roaming".to_owned()),
    ];
    assert_eq!(
        personal_hq_desktop_lib::ad_probe::resolve_descriptor_path(
            AdPlatform::Windows,
            &vars,
            Path::new("/synthetic/home")
        ),
        Path::new("/synthetic/aether").join("agent-hub.json")
    );
}

#[test]
fn descriptor_debug_and_equality_do_not_leak_the_token() {
    let descriptor: AdHubDescriptor = parse_descriptor(&descriptor_json()).expect("parse");
    let other = parse_descriptor(&descriptor_json()).expect("parse");
    assert_eq!(descriptor, other);
    assert!(!format!("{descriptor:?}").contains(TOKEN));
}

#[test]
fn parent_traversal_is_rejected_as_unsafe() {
    let directory = tempfile::tempdir().expect("tempdir");
    let nested = directory.path().join("nested");
    fs::create_dir(&nested).expect("nested dir");
    write_descriptor(&directory, &descriptor_json());

    let traversal = nested.join("..").join("agent-hub.json");

    assert_eq!(
        probe_descriptor(&traversal).expect_err("traversal must fail"),
        AdProbeError::DescriptorUnsafePath
    );
}

#[cfg(unix)]
#[test]
fn symlinked_parent_directory_is_rejected_as_unsafe() {
    let directory = tempfile::tempdir().expect("tempdir");
    let real = directory.path().join("real");
    fs::create_dir(&real).expect("real dir");
    fs::write(real.join("agent-hub.json"), descriptor_json()).expect("write descriptor");
    let link = directory.path().join("link");
    std::os::unix::fs::symlink(&real, &link).expect("symlink parent");

    assert_eq!(
        probe_descriptor(&link.join("agent-hub.json")).expect_err("linked parent must fail"),
        AdProbeError::DescriptorUnsafePath
    );
}
