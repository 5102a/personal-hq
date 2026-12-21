//! KR1.7 D3 — strict Rust-side validator for the `changeBriefing` view.
//!
//! Mirrors the PA derivation (`apps/personal-agent/src/change-briefing.ts`) and
//! the desktop render-time validator (`changeBriefingModel.ts`). It recomputes
//! every derived field from the response itself: source/event content SHA-256,
//! per-source event chains, dedupe groups, briefing condition keys and
//! sequence/asOf ordering, per-briefing snapshots, entries (new / changed /
//! persistent_blocker), event references, first-seen timestamps and durations,
//! baseline/summary/counts, dedupe coverage and external-send fail-closed
//! semantics. Any mismatch returns `Err(())`, which the adapter maps to a
//! malformed-output error (fail closed, never rendered).
//!
//! Self-contained (std + serde_json only) so the same file can be probed in an
//! isolated crate.

use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};

pub const CHANGE_BRIEFING_SCHEMA: &str = "pa-change-briefing/v1";

const EXTERNAL_SEND_OBJECT: &str = "change_briefing.external_send";
const EXTERNAL_SEND_PURPOSE: &str = "external_share";
const EXTERNAL_SEND_ENVIRONMENT: &str = "production";
const EXTERNAL_SEND_PERMISSION: &str = "external_send";

const SOURCE_KINDS: [&str; 4] = ["outcome", "deliverable", "acceptance", "blocker"];
const ITEM_STATUSES: [&str; 5] = [
    "active",
    "completed",
    "withdrawn",
    "invalidated",
    "reopened",
];
const BLOCKER_STATUSES: [&str; 2] = ["open", "resolved"];
const SEVERITIES: [&str; 4] = ["low", "medium", "high", "critical"];
const CHANGE_KINDS: [&str; 5] = [
    "status_changed",
    "summary_changed",
    "owner_changed",
    "severity_worsened",
    "severity_improved",
];
// D3 is read-only and carries no verified external-send authorization proof.
const SEND_STATUSES: [&str; 3] = [
    "not_requested",
    "awaiting_separate_authorization",
    "rejected",
];
const EXCEPTION_KINDS: [&str; 18] = [
    "invalid_record",
    "duplicate_id",
    "source_missing",
    "source_hash_mismatch",
    "event_hash_mismatch",
    "event_chain_broken",
    "event_time_order_broken",
    "conflicting_event",
    "duplicate_briefing_sequence",
    "briefing_sequence_broken",
    "condition_mismatch",
    "as_of_order_broken",
    "invalid_time_range",
    "orphan_reference",
    "project_mismatch",
    "cross_project_record",
    "missing_previous_state",
    "contradictory_record",
];
const DECISION_SOURCES: [&str; 4] = [
    "user_explicit",
    "long_term_authorization",
    "supervisor_delegation",
    "rejection",
];
const DECISION_STATUSES: [&str; 5] = ["active", "revoked", "expired", "rejected", "consumed"];
const APPROVAL_STATES: [&str; 3] = ["pending", "approved", "rejected"];
const ACCEPTANCE_STATES: [&str; 3] = ["pending", "accepted", "rejected"];
const MATCH_OUTCOMES: [&str; 14] = [
    "reuse",
    "object_mismatch",
    "purpose_mismatch",
    "environment_mismatch",
    "scope_expanded",
    "permission_mismatch",
    "risk_exceeded",
    "condition_unmet",
    "not_approved",
    "revoked",
    "expired",
    "one_time_consumed",
    "rejected",
    "unknown",
];
const MATCH_ACTIONS: [&str; 3] = ["reuse", "ask_user", "block"];

const SEND_KEYS: [&str; 14] = [
    "status",
    "sent",
    "localViewIsNotAuthorization",
    "approvalIsNotAcceptance",
    "requestId",
    "briefingId",
    "request",
    "decisionId",
    "decisionSource",
    "decisionStatus",
    "approvalState",
    "acceptanceState",
    "matchOutcome",
    "matchAction",
];

type Res<T> = Result<T, ()>;

fn obj(value: &Value) -> Res<&Map<String, Value>> {
    value.as_object().ok_or(())
}

fn exact_keys(map: &Map<String, Value>, keys: &[&str]) -> Res<()> {
    if map.len() != keys.len() || !keys.iter().all(|key| map.contains_key(*key)) {
        return Err(());
    }
    Ok(())
}

fn required<'a>(map: &'a Map<String, Value>, key: &str) -> Res<&'a Value> {
    map.get(key).ok_or(())
}

fn text(map: &Map<String, Value>, key: &str) -> Res<String> {
    required(map, key)?.as_str().map(str::to_owned).ok_or(())
}

fn bool_field(map: &Map<String, Value>, key: &str) -> Res<bool> {
    required(map, key)?.as_bool().ok_or(())
}

fn u64_field(map: &Map<String, Value>, key: &str) -> Res<u64> {
    required(map, key)?.as_u64().ok_or(())
}

fn positive_u64(map: &Map<String, Value>, key: &str) -> Res<u64> {
    let value = u64_field(map, key)?;
    if value == 0 {
        return Err(());
    }
    Ok(value)
}

fn array<'a>(map: &'a Map<String, Value>, key: &str) -> Res<&'a Vec<Value>> {
    required(map, key)?.as_array().ok_or(())
}

fn nullable_str(map: &Map<String, Value>, key: &str) -> Res<Option<String>> {
    match required(map, key)? {
        Value::Null => Ok(None),
        Value::String(value) => Ok(Some(value.clone())),
        _ => Err(()),
    }
}

fn nullable_key(map: &Map<String, Value>, key: &str) -> Res<Option<String>> {
    match nullable_str(map, key)? {
        None => Ok(None),
        Some(value) if is_key(&value) => Ok(Some(value)),
        _ => Err(()),
    }
}

fn nullable_enum(map: &Map<String, Value>, key: &str, allowed: &[&str]) -> Res<Option<String>> {
    match nullable_str(map, key)? {
        None => Ok(None),
        Some(value) if allowed.contains(&value.as_str()) => Ok(Some(value)),
        _ => Err(()),
    }
}

fn is_text(value: &str) -> bool {
    !value.trim().is_empty() && value.chars().count() <= 8192
}

fn is_key(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 || !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-'))
}

fn is_ref(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 512
        || !bytes[0].is_ascii_alphanumeric()
        || value.contains("..")
    {
        return false;
    }
    bytes.iter().all(|byte| {
        byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'/' | b'-')
    })
}

fn is_hex64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = year - era * 400;
    let month_index = if month > 2 { month - 3 } else { month + 9 };
    let day_of_year = (153 * month_index + 2) / 5 + day - 1;
    let day_of_era = yoe * 365 + yoe / 4 - yoe / 100 + day_of_year;
    era * 146097 + day_of_era - 719468
}

/// Strict RFC3339-style timestamp to epoch milliseconds. Mirrors
/// `parseStrictTimestampMillis` in `decision-inbox.ts` (1–3 fractional digits,
/// real calendar dates, offsets within ±23:59).
fn timestamp_millis(value: &str) -> Res<i64> {
    if !value.is_ascii() {
        return Err(());
    }
    let bytes = value.as_bytes();
    if bytes.len() < 20 {
        return Err(());
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return Err(());
    }
    for range in [0..4, 5..7, 8..10, 11..13, 14..16, 17..19] {
        if !bytes[range].iter().all(u8::is_ascii_digit) {
            return Err(());
        }
    }
    let year = value[0..4].parse::<u32>().map_err(|_| ())?;
    let month = value[5..7].parse::<u32>().map_err(|_| ())?;
    let day = value[8..10].parse::<u32>().map_err(|_| ())?;
    let hour = value[11..13].parse::<u32>().map_err(|_| ())?;
    let minute = value[14..16].parse::<u32>().map_err(|_| ())?;
    let second = value[17..19].parse::<u32>().map_err(|_| ())?;
    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return Err(());
    }
    let mut rest = &value[19..];
    let mut millis = 0i64;
    if let Some(fraction) = rest.strip_prefix('.') {
        let digits = fraction.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 || digits > 3 {
            return Err(());
        }
        let mut parsed = fraction[..digits].parse::<i64>().map_err(|_| ())?;
        for _ in digits..3 {
            parsed *= 10;
        }
        millis = parsed;
        rest = &fraction[digits..];
    }
    let offset_seconds: i64 = if rest == "Z" {
        0
    } else {
        if rest.len() != 6 {
            return Err(());
        }
        let offset = rest.as_bytes();
        if (offset[0] != b'+' && offset[0] != b'-') || offset[3] != b':' {
            return Err(());
        }
        if !offset[1].is_ascii_digit()
            || !offset[2].is_ascii_digit()
            || !offset[4].is_ascii_digit()
            || !offset[5].is_ascii_digit()
        {
            return Err(());
        }
        let hours = rest[1..3].parse::<i64>().map_err(|_| ())?;
        let minutes = rest[4..6].parse::<i64>().map_err(|_| ())?;
        if hours > 23 || minutes > 59 {
            return Err(());
        }
        let magnitude = hours * 3600 + minutes * 60;
        if offset[0] == b'+' {
            magnitude
        } else {
            -magnitude
        }
    };
    let days = days_from_civil(year as i64, month as i64, day as i64);
    let seconds =
        days * 86_400 + hour as i64 * 3600 + minute as i64 * 60 + second as i64 - offset_seconds;
    Ok(seconds * 1000 + millis)
}

fn is_timestamp(value: &str) -> bool {
    timestamp_millis(value).is_ok()
}

// ---- Self-contained SHA-256 ------------------------------------------------------

fn sha256_hex(input: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut data = input.to_vec();
    data.push(0x80);
    while data.len() % 64 != 56 {
        data.push(0);
    }
    data.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in data.chunks_exact(64) {
        let mut w = [0u32; 64];
        for index in 0..16 {
            w[index] = u32::from_be_bytes([
                chunk[index * 4],
                chunk[index * 4 + 1],
                chunk[index * 4 + 2],
                chunk[index * 4 + 3],
            ]);
        }
        for index in 16..64 {
            let s0 = w[index - 15].rotate_right(7)
                ^ w[index - 15].rotate_right(18)
                ^ (w[index - 15] >> 3);
            let s1 = w[index - 2].rotate_right(17)
                ^ w[index - 2].rotate_right(19)
                ^ (w[index - 2] >> 10);
            w[index] = w[index - 16]
                .wrapping_add(s0)
                .wrapping_add(w[index - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for index in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[index])
                .wrapping_add(w[index]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        for (slot, value) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
            *slot = slot.wrapping_add(value);
        }
    }
    let mut out = String::with_capacity(64);
    for word in state {
        out.push_str(&format!("{word:08x}"));
    }
    out
}

fn json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn opt_string_json(value: Option<&str>) -> String {
    value.map(json_string).unwrap_or_else(|| "null".to_owned())
}

fn string_array_json(values: &[String]) -> String {
    let mut out = String::from("[");
    for (index, value) in values.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str(&json_string(value));
    }
    out.push(']');
    out
}

fn compute_source_sha256(source: &SourceRow) -> String {
    let payload = format!(
        "[{},{},{},{},{},{}]",
        json_string(&source.id),
        json_string(&source.project_id),
        json_string(&source.kind),
        json_string(&source.title),
        json_string(&source.locator),
        json_string(&source.introduced_at),
    );
    sha256_hex(payload.as_bytes())
}

fn compute_event_sha256(event: &EventRow) -> String {
    let payload = format!(
        "[{},{},{},{},{},{},{},{},{},{},{}]",
        json_string(&event.project_id),
        json_string(&event.dedupe_key),
        json_string(&event.source_id),
        event.sequence,
        opt_string_json(event.previous_event_id.as_deref()),
        opt_string_json(event.previous_event_sha256.as_deref()),
        json_string(&event.status),
        json_string(&event.summary),
        json_string(&event.owner),
        json_string(&event.severity),
        json_string(&event.observed_at),
    );
    sha256_hex(payload.as_bytes())
}

fn compute_condition_key(
    project_id: &str,
    audience: &str,
    window_start: Option<&str>,
    filters: &[String],
) -> String {
    let payload = format!(
        "[{},{},{},{}]",
        json_string(project_id),
        json_string(audience),
        opt_string_json(window_start),
        string_array_json(filters),
    );
    sha256_hex(payload.as_bytes())
}

// ---- Parsed rows -----------------------------------------------------------------

#[derive(Clone)]
struct SourceRow {
    id: String,
    project_id: String,
    kind: String,
    title: String,
    locator: String,
    introduced_at: String,
    content_sha256: String,
    synthetic: bool,
}

#[derive(Clone)]
struct EventRow {
    id: String,
    project_id: String,
    dedupe_key: String,
    source_id: String,
    sequence: u64,
    previous_event_id: Option<String>,
    previous_event_sha256: Option<String>,
    status: String,
    summary: String,
    owner: String,
    severity: String,
    observed_at: String,
    content_sha256: String,
    observed_ms: i64,
    synthetic: bool,
}

#[derive(Clone)]
struct BriefingRow {
    id: String,
    project_id: String,
    audience: String,
    window_start: Option<String>,
    as_of: String,
    filters: Vec<String>,
    sequence: u64,
    condition_key: String,
    as_of_ms: i64,
    window_ms: Option<i64>,
    synthetic: bool,
}

fn parse_source(value: &Value) -> Res<SourceRow> {
    let map = obj(value)?;
    exact_keys(
        map,
        &[
            "id",
            "projectId",
            "kind",
            "title",
            "locator",
            "introducedAt",
            "contentSha256",
            "synthetic",
        ],
    )?;
    let id = text(map, "id")?;
    let project_id = text(map, "projectId")?;
    let kind = text(map, "kind")?;
    let title = text(map, "title")?;
    let locator = text(map, "locator")?;
    let introduced_at = text(map, "introducedAt")?;
    let content_sha256 = text(map, "contentSha256")?;
    let synthetic = bool_field(map, "synthetic")?;
    if !is_key(&id)
        || !is_key(&project_id)
        || !SOURCE_KINDS.contains(&kind.as_str())
        || !is_text(&title)
        || !is_ref(&locator)
        || !is_timestamp(&introduced_at)
        || !is_hex64(&content_sha256)
    {
        return Err(());
    }
    let row = SourceRow {
        id,
        project_id,
        kind,
        title,
        locator,
        introduced_at,
        content_sha256,
        synthetic,
    };
    if compute_source_sha256(&row) != row.content_sha256 {
        return Err(());
    }
    Ok(row)
}

fn parse_event(value: &Value) -> Res<EventRow> {
    let map = obj(value)?;
    exact_keys(
        map,
        &[
            "id",
            "projectId",
            "dedupeKey",
            "sourceId",
            "sequence",
            "previousEventId",
            "previousEventSha256",
            "status",
            "summary",
            "owner",
            "severity",
            "observedAt",
            "contentSha256",
            "synthetic",
        ],
    )?;
    let id = text(map, "id")?;
    let project_id = text(map, "projectId")?;
    let dedupe_key = text(map, "dedupeKey")?;
    let source_id = text(map, "sourceId")?;
    let sequence = positive_u64(map, "sequence")?;
    let previous_event_id = nullable_str(map, "previousEventId")?;
    let previous_event_sha256 = nullable_str(map, "previousEventSha256")?;
    let status = text(map, "status")?;
    let summary = text(map, "summary")?;
    let owner = text(map, "owner")?;
    let severity = text(map, "severity")?;
    let observed_at = text(map, "observedAt")?;
    let content_sha256 = text(map, "contentSha256")?;
    let synthetic = bool_field(map, "synthetic")?;
    if !is_key(&id)
        || !is_key(&project_id)
        || !is_key(&dedupe_key)
        || !is_key(&source_id)
        || !(previous_event_id.is_none() && previous_event_sha256.is_none()
            || previous_event_id.as_deref().map(is_key).unwrap_or(false)
                && previous_event_sha256
                    .as_deref()
                    .map(is_hex64)
                    .unwrap_or(false))
        || !(ITEM_STATUSES.contains(&status.as_str())
            || BLOCKER_STATUSES.contains(&status.as_str()))
        || !is_text(&summary)
        || !is_key(&owner)
        || !SEVERITIES.contains(&severity.as_str())
        || !is_hex64(&content_sha256)
    {
        return Err(());
    }
    let observed_ms = timestamp_millis(&observed_at)?;
    let row = EventRow {
        id,
        project_id,
        dedupe_key,
        source_id,
        sequence,
        previous_event_id,
        previous_event_sha256,
        status,
        summary,
        owner,
        severity,
        observed_at,
        content_sha256,
        observed_ms,
        synthetic,
    };
    if compute_event_sha256(&row) != row.content_sha256 {
        return Err(());
    }
    Ok(row)
}

fn parse_briefing(value: &Value, index: usize) -> Res<BriefingRow> {
    let map = obj(value)?;
    exact_keys(
        map,
        &[
            "id",
            "projectId",
            "audience",
            "windowStart",
            "asOf",
            "filters",
            "sequence",
            "conditionKey",
            "baseline",
            "entries",
            "summary",
            "synthetic",
        ],
    )?;
    let id = text(map, "id")?;
    let project_id = text(map, "projectId")?;
    let audience = text(map, "audience")?;
    let window_start = nullable_str(map, "windowStart")?;
    let synthetic = bool_field(map, "synthetic")?;
    let as_of = text(map, "asOf")?;
    let sequence = positive_u64(map, "sequence")?;
    let condition_key = text(map, "conditionKey")?;
    if !is_key(&id)
        || !is_key(&project_id)
        || !is_key(&audience)
        || !is_timestamp(&as_of)
        || sequence != (index as u64) + 1
        || !is_hex64(&condition_key)
    {
        return Err(());
    }
    if let Some(window) = &window_start {
        if !is_timestamp(window) {
            return Err(());
        }
    }
    let filters_values = array(map, "filters")?;
    if filters_values.len() > 64 {
        return Err(());
    }
    let mut filters: Vec<String> = Vec::with_capacity(filters_values.len());
    let mut seen = HashSet::new();
    for entry in filters_values {
        let key = entry.as_str().ok_or(())?;
        if !is_key(key) || !seen.insert(key.to_owned()) {
            return Err(());
        }
        if let Some(previous) = filters.last() {
            if !(previous.as_str() < key) {
                return Err(());
            }
        }
        filters.push(key.to_owned());
    }
    let as_of_ms = timestamp_millis(&as_of)?;
    let window_ms = match &window_start {
        Some(window) => {
            let parsed = timestamp_millis(window)?;
            if !(parsed < as_of_ms) {
                return Err(());
            }
            Some(parsed)
        }
        None => None,
    };
    let expected_key =
        compute_condition_key(&project_id, &audience, window_start.as_deref(), &filters);
    if expected_key != condition_key {
        return Err(());
    }
    // baseline / entries / summary shape is enforced by exact equality against
    // the recomputed briefings array below; require their rough types here so
    // malformed payloads fail early.
    obj(required(map, "baseline")?)?;
    array(map, "entries")?;
    obj(required(map, "summary")?)?;
    Ok(BriefingRow {
        id,
        project_id,
        audience,
        window_start,
        as_of,
        filters,
        sequence,
        condition_key,
        as_of_ms,
        window_ms,
        synthetic,
    })
}

fn parse_exceptions(value: &Value) -> Res<usize> {
    let values = value.as_array().ok_or(())?;
    for entry in values {
        let map = obj(entry)?;
        exact_keys(map, &["kind", "identity", "message"])?;
        let kind = text(map, "kind")?;
        if !EXCEPTION_KINDS.contains(&kind.as_str()) {
            return Err(());
        }
        let identity = text(map, "identity")?;
        let message = text(map, "message")?;
        if identity.is_empty() || identity.chars().count() > 128 || !is_text(&message) {
            return Err(());
        }
    }
    Ok(values.len())
}

fn scope_allows(scope: Option<&str>, project: &str, series: &mut Option<String>) -> Res<()> {
    if let Some(expected) = scope {
        if project != expected {
            return Err(());
        }
    }
    match series {
        Some(existing) => {
            if project != existing {
                return Err(());
            }
        }
        None => *series = Some(project.to_owned()),
    }
    Ok(())
}

fn snapshot_json(state: &SnapshotState) -> Value {
    json!({
        "eventId": state.event_id,
        "sequence": state.sequence,
        "status": state.status,
        "summary": state.summary,
        "owner": state.owner,
        "severity": state.severity,
        "observedAt": state.observed_at,
    })
}

#[derive(Clone)]
struct SnapshotState {
    event_id: String,
    sequence: u64,
    status: String,
    summary: String,
    owner: String,
    severity: String,
    observed_at: String,
}

#[derive(Clone)]
struct SnapshotEntry {
    state: SnapshotState,
    first_idx: usize,
    event_idx: usize,
}

fn state_of(event: &EventRow, idx: usize) -> SnapshotEntry {
    SnapshotEntry {
        state: SnapshotState {
            event_id: event.id.clone(),
            sequence: event.sequence,
            status: event.status.clone(),
            summary: event.summary.clone(),
            owner: event.owner.clone(),
            severity: event.severity.clone(),
            observed_at: event.observed_at.clone(),
        },
        first_idx: idx,
        event_idx: idx,
    }
}

fn states_equal(left: &SnapshotState, right: &SnapshotState) -> bool {
    left.status == right.status
        && left.summary == right.summary
        && left.owner == right.owner
        && left.severity == right.severity
}

fn severity_rank(severity: &str) -> usize {
    SEVERITIES
        .iter()
        .position(|entry| *entry == severity)
        .unwrap_or(0)
}

fn change_kinds(before: &SnapshotState, after: &SnapshotState) -> Vec<&'static str> {
    let mut kinds = Vec::new();
    if before.status != after.status {
        kinds.push(CHANGE_KINDS[0]);
    }
    if before.summary != after.summary {
        kinds.push(CHANGE_KINDS[1]);
    }
    if before.owner != after.owner {
        kinds.push(CHANGE_KINDS[2]);
    }
    let before_rank = severity_rank(&before.severity);
    let after_rank = severity_rank(&after.severity);
    if after_rank > before_rank {
        kinds.push(CHANGE_KINDS[3]);
    } else if after_rank < before_rank {
        kinds.push(CHANGE_KINDS[4]);
    }
    kinds
}

fn entry_rank(entry_type: &str) -> u8 {
    match entry_type {
        "new" => 0,
        "changed" => 1,
        _ => 2,
    }
}

fn event_ref_json(event: &EventRow) -> Value {
    json!({
        "eventId": event.id,
        "sequence": event.sequence,
        "contentSha256": event.content_sha256,
        "observedAt": event.observed_at,
    })
}

#[allow(clippy::too_many_arguments)]
fn build_entry(
    entry_type: &'static str,
    source: &SourceRow,
    events: &[EventRow],
    briefing: &BriefingRow,
    current: &SnapshotEntry,
    before: Option<&SnapshotEntry>,
    kinds: &[&'static str],
) -> Res<(Value, Vec<usize>, &'static str)> {
    let mut refs: Vec<usize> = Vec::new();
    if let Some(before) = before {
        refs.push(before.event_idx);
    }
    if refs.last() != Some(&current.event_idx) {
        refs.push(current.event_idx);
    }
    let is_persistent_blocker = entry_type == "persistent_blocker";
    let first = events.get(current.first_idx).ok_or(())?;
    let duration_ms = if is_persistent_blocker {
        let duration = briefing.as_of_ms - first.observed_ms;
        if duration < 0 {
            return Err(());
        }
        Some(duration as u64)
    } else {
        None
    };
    let first_seen_at = if is_persistent_blocker {
        Value::String(first.observed_at.clone())
    } else {
        Value::Null
    };
    let duration_json = match duration_ms {
        Some(value) => Value::from(value),
        None => Value::Null,
    };
    let ref_values: Vec<Value> = refs
        .iter()
        .map(|&idx| events.get(idx).map(event_ref_json).ok_or(()))
        .collect::<Res<Vec<Value>>>()?;
    let value = json!({
        "entryType": entry_type,
        "sourceKind": source.kind,
        "sourceId": source.id,
        "sourceTitle": source.title,
        "sourceLocator": source.locator,
        "sourceSha256": source.content_sha256,
        "owner": current.state.owner,
        "occurredAt": current.state.observed_at,
        "before": before.map(|entry| snapshot_json(&entry.state)).unwrap_or(Value::Null),
        "after": snapshot_json(&current.state),
        "eventRefs": ref_values,
        "changeKinds": kinds,
        "firstSeenAt": first_seen_at,
        "durationMs": duration_json,
    });
    let kind_owned: &'static str = match entry_type {
        "new" => "new",
        "changed" => "changed",
        _ => "persistent_blocker",
    };
    Ok((value, refs, kind_owned))
}

fn validate_external_send(
    value: &Value,
    scope: Option<&str>,
    briefings: &[BriefingRow],
) -> Res<()> {
    let map = obj(value)?;
    exact_keys(map, &SEND_KEYS)?;
    let status = text(map, "status")?;
    if !SEND_STATUSES.contains(&status.as_str()) {
        return Err(());
    }
    if bool_field(map, "sent")? {
        return Err(());
    }
    if !bool_field(map, "localViewIsNotAuthorization")?
        || !bool_field(map, "approvalIsNotAcceptance")?
    {
        return Err(());
    }
    let request_id = nullable_key(map, "requestId")?;
    let briefing_id = nullable_key(map, "briefingId")?;
    let decision_id = nullable_key(map, "decisionId")?;
    let decision_source = nullable_enum(map, "decisionSource", &DECISION_SOURCES)?;
    let decision_status = nullable_enum(map, "decisionStatus", &DECISION_STATUSES)?;
    let approval_state = nullable_enum(map, "approvalState", &APPROVAL_STATES)?;
    let acceptance_state = nullable_enum(map, "acceptanceState", &ACCEPTANCE_STATES)?;
    let match_outcome = nullable_enum(map, "matchOutcome", &MATCH_OUTCOMES)?;
    let match_action = nullable_enum(map, "matchAction", &MATCH_ACTIONS)?;
    let request_value = required(map, "request")?;

    if request_value.is_null() {
        return if status == "not_requested"
            && request_id.is_none()
            && briefing_id.is_none()
            && decision_id.is_none()
            && decision_source.is_none()
            && decision_status.is_none()
            && approval_state.is_none()
            && acceptance_state.is_none()
            && match_outcome.is_none()
            && match_action.is_none()
        {
            Ok(())
        } else {
            Err(())
        };
    }

    if status == "not_requested" {
        return Err(());
    }
    let briefing_key = briefing_id.ok_or(())?;
    let briefing = briefings
        .iter()
        .find(|entry| entry.id == briefing_key)
        .ok_or(())?;
    if request_id.is_none() {
        return Err(());
    }
    if scope != Some(briefing.project_id.as_str()) {
        return Err(());
    }
    let request = obj(request_value)?;
    exact_keys(
        request,
        &[
            "object",
            "purpose",
            "scope",
            "environment",
            "permissions",
            "risk",
            "conditionsSatisfied",
            "requestedAt",
        ],
    )?;
    if text(request, "object")? != EXTERNAL_SEND_OBJECT
        || text(request, "purpose")? != EXTERNAL_SEND_PURPOSE
        || text(request, "environment")? != EXTERNAL_SEND_ENVIRONMENT
    {
        return Err(());
    }
    let request_scope = array(request, "scope")?;
    if request_scope.len() != 1 || request_scope[0].as_str() != Some(briefing.project_id.as_str()) {
        return Err(());
    }
    let permissions = array(request, "permissions")?;
    if permissions.len() != 1 || permissions[0].as_str() != Some(EXTERNAL_SEND_PERMISSION) {
        return Err(());
    }
    let risk = text(request, "risk")?;
    if !matches!(risk.as_str(), "low" | "medium" | "high") {
        return Err(());
    }
    let conditions = array(request, "conditionsSatisfied")?;
    if conditions.len() > 64 {
        return Err(());
    }
    let mut seen_conditions = HashSet::new();
    for condition in conditions {
        let key = condition.as_str().ok_or(())?;
        if !is_key(key) || !seen_conditions.insert(key.to_owned()) {
            return Err(());
        }
    }
    if !is_timestamp(&text(request, "requestedAt")?) {
        return Err(());
    }

    match decision_id {
        None => {
            if decision_source.is_some()
                || decision_status.is_some()
                || approval_state.is_some()
                || acceptance_state.is_some()
                || match_outcome.is_some()
                || match_action.as_deref() != Some("ask_user")
                || status != "awaiting_separate_authorization"
            {
                return Err(());
            }
            Ok(())
        }
        Some(_) => {
            let source = decision_source.ok_or(())?;
            let decision_status = decision_status.ok_or(())?;
            let approval_state = approval_state.ok_or(())?;
            let acceptance_state = acceptance_state.ok_or(())?;
            let outcome = match_outcome.ok_or(())?;
            let action = match_action.ok_or(())?;
            if acceptance_state == "accepted" {
                return Err(());
            }
            let rejection_source = source == "rejection";
            let rejected_status = decision_status == "rejected";
            if rejection_source != rejected_status {
                return Err(());
            }
            if rejected_status != (approval_state == "rejected") {
                return Err(());
            }
            let expected_action = match outcome.as_str() {
                "reuse" => "reuse",
                "unknown" => "block",
                _ => "ask_user",
            };
            if action != expected_action {
                return Err(());
            }
            let expected_status = match outcome.as_str() {
                "reuse" | "not_approved" | "unknown" => "awaiting_separate_authorization",
                _ => "rejected",
            };
            if status != expected_status {
                return Err(());
            }
            if source != "user_explicit" {
                if source == "rejection" {
                    return if outcome == "rejected"
                        && decision_status == "rejected"
                        && approval_state == "rejected"
                    {
                        Ok(())
                    } else {
                        Err(())
                    };
                }
                return match outcome.as_str() {
                    "unknown" => Ok(()),
                    "revoked" if decision_status == "revoked" => Ok(()),
                    "expired" if matches!(decision_status.as_str(), "expired" | "active") => Ok(()),
                    "one_time_consumed" if decision_status == "consumed" => Ok(()),
                    _ => Err(()),
                };
            }
            match outcome.as_str() {
                "reuse" => {
                    if decision_status != "active" || approval_state != "approved" {
                        return Err(());
                    }
                }
                "not_approved" => {
                    if approval_state == "approved" {
                        return Err(());
                    }
                }
                "unknown" => {}
                "revoked" => {
                    if decision_status != "revoked" {
                        return Err(());
                    }
                }
                "expired" => {
                    if !matches!(decision_status.as_str(), "expired" | "active") {
                        return Err(());
                    }
                }
                "one_time_consumed" => {
                    if decision_status != "consumed" {
                        return Err(());
                    }
                }
                "object_mismatch"
                | "purpose_mismatch"
                | "environment_mismatch"
                | "scope_expanded"
                | "permission_mismatch"
                | "risk_exceeded"
                | "condition_unmet" => {
                    if decision_status != "active" || approval_state != "approved" {
                        return Err(());
                    }
                }
                _ => return Err(()),
            }
            Ok(())
        }
    }
}

/// Validates the complete `changeBriefing` response. Any mismatch with the
/// derivation contract returns `Err(())` (fail closed).
pub fn validate_change_briefing_response(value: &Value) -> Res<()> {
    let root = obj(value)?;
    exact_keys(
        root,
        &[
            "schema",
            "origin",
            "originEvidence",
            "scopeProjectId",
            "blocked",
            "briefings",
            "sources",
            "events",
            "dedupe",
            "externalSend",
            "counts",
            "exceptions",
        ],
    )?;
    if text(root, "schema")? != CHANGE_BRIEFING_SCHEMA {
        return Err(());
    }
    let origin = text(root, "origin")?;
    if !matches!(origin.as_str(), "synthetic" | "real" | "mixed" | "unknown") {
        return Err(());
    }
    let origin_evidence = obj(required(root, "originEvidence")?)?;
    exact_keys(origin_evidence, &["syntheticRecords", "realRecords"])?;
    let synthetic_records = u64_field(origin_evidence, "syntheticRecords")?;
    let real_records = u64_field(origin_evidence, "realRecords")?;
    let expected_origin = if synthetic_records == 0 && real_records == 0 {
        "unknown"
    } else if real_records == 0 {
        "synthetic"
    } else if synthetic_records == 0 {
        "real"
    } else {
        "mixed"
    };
    if origin != expected_origin {
        return Err(());
    }
    let scope = nullable_key(root, "scopeProjectId")?;
    let blocked = bool_field(root, "blocked")?;
    let exception_count = parse_exceptions(required(root, "exceptions")?)?;

    let briefings_values = array(root, "briefings")?;
    let sources_values = array(root, "sources")?;
    let events_values = array(root, "events")?;
    let dedupe_values = array(root, "dedupe")?;
    let counts_value = required(root, "counts")?;
    let counts_map = obj(counts_value)?;
    exact_keys(
        counts_map,
        &[
            "briefings",
            "sources",
            "rawEvents",
            "uniqueEvents",
            "duplicateEvents",
            "dedupeKeys",
            "coveredDedupeKeys",
            "newEntries",
            "changedEntries",
            "persistentBlockerEntries",
            "exceptions",
        ],
    )?;
    let zero_counts = json!({
        "briefings": 0,
        "sources": 0,
        "rawEvents": 0,
        "uniqueEvents": 0,
        "duplicateEvents": 0,
        "dedupeKeys": 0,
        "coveredDedupeKeys": 0,
        "newEntries": 0,
        "changedEntries": 0,
        "persistentBlockerEntries": 0,
        "exceptions": 0,
    });

    if blocked {
        if exception_count == 0
            || !briefings_values.is_empty()
            || !sources_values.is_empty()
            || !events_values.is_empty()
            || !dedupe_values.is_empty()
            || !required(root, "externalSend")?.is_null()
            || counts_value != &zero_counts
        {
            return Err(());
        }
        return Ok(());
    }
    if exception_count != 0 {
        return Err(());
    }

    // ---- Parse nested records -------------------------------------------------
    let mut sources: Vec<SourceRow> = Vec::with_capacity(sources_values.len());
    let mut seen_source_ids = HashSet::new();
    let mut series_project: Option<String> = None;
    for value in sources_values {
        let source = parse_source(value)?;
        if !seen_source_ids.insert(source.id.clone()) {
            return Err(());
        }
        scope_allows(scope.as_deref(), &source.project_id, &mut series_project)?;
        sources.push(source);
    }
    let mut events: Vec<EventRow> = Vec::with_capacity(events_values.len());
    let mut seen_event_ids = HashSet::new();
    for value in events_values {
        let event = parse_event(value)?;
        if !seen_event_ids.insert(event.id.clone()) {
            return Err(());
        }
        scope_allows(scope.as_deref(), &event.project_id, &mut series_project)?;
        events.push(event);
    }
    let mut briefings: Vec<BriefingRow> = Vec::with_capacity(briefings_values.len());
    for (index, value) in briefings_values.iter().enumerate() {
        let briefing = parse_briefing(value, index)?;
        scope_allows(scope.as_deref(), &briefing.project_id, &mut series_project)?;
        briefings.push(briefing);
    }
    match (scope.as_deref(), series_project.as_deref()) {
        (None, None) => {}
        (Some(expected), Some(actual)) if expected == actual => {}
        _ => return Err(()),
    }
    let visible_total = (sources.len() + events.len() + briefings.len()) as u64;
    let actual_synthetic = sources.iter().filter(|row| row.synthetic).count() as u64
        + events.iter().filter(|row| row.synthetic).count() as u64
        + briefings.iter().filter(|row| row.synthetic).count() as u64;
    if synthetic_records != actual_synthetic || real_records != visible_total - actual_synthetic {
        return Err(());
    }
    if let Some(first) = briefings.first() {
        for (index, briefing) in briefings.iter().enumerate() {
            if briefing.project_id != first.project_id
                || briefing.condition_key != first.condition_key
            {
                return Err(());
            }
            if index > 0 {
                let previous = &briefings[index - 1];
                if !(briefing.as_of_ms > previous.as_of_ms) {
                    return Err(());
                }
            }
        }
    }

    // ---- Sources & events referential integrity -------------------------------
    let source_by_id: HashMap<&str, &SourceRow> = sources
        .iter()
        .map(|source| (source.id.as_str(), source))
        .collect();
    for event in &events {
        let source = source_by_id.get(event.source_id.as_str()).ok_or(())?;
        if source.project_id != event.project_id {
            return Err(());
        }
        let status_allowed = if source.kind == "blocker" {
            BLOCKER_STATUSES.contains(&event.status.as_str())
        } else {
            ITEM_STATUSES.contains(&event.status.as_str())
        };
        if !status_allowed {
            return Err(());
        }
    }

    // ---- Dedupe groups + per-source chains -------------------------------------
    struct Group {
        key: String,
        indices: Vec<usize>,
    }
    let mut group_index: HashMap<String, usize> = HashMap::new();
    let mut groups: Vec<Group> = Vec::new();
    for (index, event) in events.iter().enumerate() {
        match group_index.get(&event.dedupe_key) {
            Some(&slot) => groups[slot].indices.push(index),
            None => {
                group_index.insert(event.dedupe_key.clone(), groups.len());
                groups.push(Group {
                    key: event.dedupe_key.clone(),
                    indices: vec![index],
                });
            }
        }
    }
    for group in &groups {
        let canonical = &events[*group.indices.first().ok_or(())?];
        for &index in group.indices.iter().skip(1) {
            if events[index].content_sha256 != canonical.content_sha256 {
                return Err(());
            }
        }
    }
    let mut canonical_by_source: HashMap<String, Vec<usize>> = HashMap::new();
    for group in &groups {
        let index = *group.indices.first().ok_or(())?;
        canonical_by_source
            .entry(events[index].source_id.clone())
            .or_default()
            .push(index);
    }
    for chain in canonical_by_source.values() {
        let mut previous: Option<usize> = None;
        for &index in chain {
            let event = &events[index];
            match previous {
                None => {
                    if event.sequence != 1
                        || event.previous_event_id.is_some()
                        || event.previous_event_sha256.is_some()
                    {
                        return Err(());
                    }
                }
                Some(previous_index) => {
                    let prior = &events[previous_index];
                    if event.sequence != prior.sequence + 1
                        || event.previous_event_id.as_deref() != Some(prior.id.as_str())
                        || event.previous_event_sha256.as_deref()
                            != Some(prior.content_sha256.as_str())
                        || event.observed_ms < prior.observed_ms
                    {
                        return Err(());
                    }
                }
            }
            previous = Some(index);
        }
    }

    // ---- Snapshots -------------------------------------------------------------
    let mut snapshots: Vec<HashMap<String, SnapshotEntry>> = Vec::with_capacity(briefings.len());
    for briefing in &briefings {
        let mut map: HashMap<String, SnapshotEntry> = HashMap::new();
        for source in &sources {
            let Some(chain) = canonical_by_source.get(&source.id) else {
                continue;
            };
            let Some(&first_idx) = chain.first() else {
                continue;
            };
            if events[first_idx].observed_ms > briefing.as_of_ms {
                continue;
            }
            let mut latest: Option<usize> = None;
            for &index in chain {
                let event = &events[index];
                if event.observed_ms > briefing.as_of_ms {
                    continue;
                }
                if let Some(window_ms) = briefing.window_ms {
                    if event.observed_ms < window_ms {
                        continue;
                    }
                }
                latest = Some(index);
            }
            if let Some(index) = latest {
                let mut entry = state_of(&events[index], index);
                entry.first_idx = first_idx;
                map.insert(source.id.clone(), entry);
            }
        }
        snapshots.push(map);
    }
    for index in 1..snapshots.len() {
        for source_id in snapshots[index - 1].keys() {
            if !snapshots[index].contains_key(source_id) {
                return Err(());
            }
        }
    }

    // ---- Entries + expected briefings -------------------------------------------
    let mut expected_briefings: Vec<Value> = Vec::with_capacity(briefings.len());
    let mut refs_per_briefing: Vec<Vec<usize>> = Vec::with_capacity(briefings.len());
    let mut total_new = 0u64;
    let mut total_changed = 0u64;
    let mut total_persistent = 0u64;
    for (index, briefing) in briefings.iter().enumerate() {
        let current = &snapshots[index];
        let previous = if index == 0 {
            None
        } else {
            Some(&snapshots[index - 1])
        };
        let mut entries: Vec<(Value, Vec<usize>, &'static str, String)> = Vec::new();
        let mut unchanged = 0u64;

        let mut source_ids: BTreeSet<String> = current.keys().cloned().collect();
        if let Some(previous) = previous {
            source_ids.extend(previous.keys().cloned());
        }
        for source_id in source_ids {
            let Some(source) = source_by_id.get(source_id.as_str()) else {
                return Err(());
            };
            let current_entry = current.get(&source_id);
            let before_entry = previous.and_then(|map| map.get(&source_id));
            match previous {
                None => {
                    let Some(current_entry) = current_entry else {
                        continue;
                    };
                    if source.kind == "blocker" && current_entry.state.status == "open" {
                        let (value, refs, kind) = build_entry(
                            "persistent_blocker",
                            source,
                            &events,
                            briefing,
                            current_entry,
                            None,
                            &[],
                        )?;
                        entries.push((value, refs, kind, source_id.clone()));
                    }
                }
                Some(_) => {
                    let current_entry = current_entry.ok_or(())?;
                    let Some(before_entry) = before_entry else {
                        let (value, refs, kind) = build_entry(
                            "new",
                            source,
                            &events,
                            briefing,
                            current_entry,
                            None,
                            &[],
                        )?;
                        entries.push((value, refs, kind, source_id.clone()));
                        continue;
                    };
                    if states_equal(&before_entry.state, &current_entry.state) {
                        if source.kind == "blocker"
                            && before_entry.state.status == "open"
                            && current_entry.state.status == "open"
                        {
                            let (value, refs, kind) = build_entry(
                                "persistent_blocker",
                                source,
                                &events,
                                briefing,
                                current_entry,
                                Some(before_entry),
                                &[],
                            )?;
                            entries.push((value, refs, kind, source_id.clone()));
                        } else {
                            unchanged += 1;
                        }
                        continue;
                    }
                    let kinds = change_kinds(&before_entry.state, &current_entry.state);
                    let (value, refs, kind) = build_entry(
                        "changed",
                        source,
                        &events,
                        briefing,
                        current_entry,
                        Some(before_entry),
                        &kinds,
                    )?;
                    entries.push((value, refs, kind, source_id.clone()));
                }
            }
        }

        entries.sort_by(|left, right| {
            let rank = entry_rank(left.2).cmp(&entry_rank(right.2));
            rank.then_with(|| left.3.cmp(&right.3))
        });
        let mut new_count = 0u64;
        let mut changed_count = 0u64;
        let mut persistent_count = 0u64;
        let mut entry_values: Vec<Value> = Vec::with_capacity(entries.len());
        let mut refs: Vec<usize> = Vec::new();
        for (value, entry_refs, kind, _) in entries {
            match kind {
                "new" => new_count += 1,
                "changed" => changed_count += 1,
                _ => persistent_count += 1,
            }
            refs.extend(entry_refs);
            entry_values.push(value);
        }
        total_new += new_count;
        total_changed += changed_count;
        total_persistent += persistent_count;
        refs_per_briefing.push(refs);

        let mut items = 0u64;
        let mut blockers = 0u64;
        for (source_id, _) in current.iter() {
            let source = source_by_id.get(source_id.as_str()).ok_or(())?;
            if source.kind == "blocker" {
                blockers += 1;
            } else {
                items += 1;
            }
        }
        let window_start = match &briefing.window_start {
            Some(value) => Value::String(value.clone()),
            None => Value::Null,
        };
        expected_briefings.push(json!({
            "id": briefing.id,
            "projectId": briefing.project_id,
            "audience": briefing.audience,
            "windowStart": window_start,
            "asOf": briefing.as_of,
            "filters": briefing.filters,
            "sequence": briefing.sequence,
            "conditionKey": briefing.condition_key,
            "baseline": { "items": items, "blockers": blockers },
            "entries": entry_values,
            "summary": {
                "newCount": new_count,
                "changedCount": changed_count,
                "persistentBlockerCount": persistent_count,
                "unchangedCount": unchanged,
            },
            "synthetic": briefing.synthetic,
        }));
    }

    // ---- Dedupe coverage + expected arrays --------------------------------------
    let mut coverage: HashMap<String, (String, u64)> = HashMap::new();
    for (index, briefing) in briefings.iter().enumerate() {
        for &event_index in &refs_per_briefing[index] {
            let key = events[event_index].dedupe_key.clone();
            if !coverage.contains_key(&key) {
                coverage.insert(key, (briefing.id.clone(), briefing.sequence));
            }
        }
    }
    let mut expected_dedupe: Vec<Value> = Vec::with_capacity(groups.len());
    let mut duplicate_events = 0u64;
    for group in &groups {
        let canonical_index = *group.indices.first().ok_or(())?;
        let canonical = &events[canonical_index];
        let raw_ids: Vec<String> = group
            .indices
            .iter()
            .map(|&index| events[index].id.clone())
            .collect();
        let duplicate_ids: Vec<String> = group
            .indices
            .iter()
            .skip(1)
            .map(|&index| events[index].id.clone())
            .collect();
        duplicate_events += duplicate_ids.len() as u64;
        let covered = coverage.get(&group.key);
        let covered_id = match covered {
            Some((id, _)) => Value::String(id.clone()),
            None => Value::Null,
        };
        let covered_sequence = match covered {
            Some((_, sequence)) => Value::from(*sequence),
            None => Value::Null,
        };
        expected_dedupe.push(json!({
            "dedupeKey": group.key,
            "canonicalEventId": canonical.id,
            "rawEventIds": raw_ids,
            "duplicateEventIds": duplicate_ids,
            "eventCount": raw_ids.len() as u64,
            "duplicateCount": duplicate_ids.len() as u64,
            "firstSeenAt": canonical.observed_at,
            "lastSeenAt": canonical.observed_at,
            "coveredByBriefingId": covered_id,
            "coveredBySequence": covered_sequence,
        }));
    }

    let expected_sources: Vec<Value> = sources
        .iter()
        .map(|source| {
            json!({
                "id": source.id,
                "projectId": source.project_id,
                "kind": source.kind,
                "title": source.title,
                "locator": source.locator,
                "introducedAt": source.introduced_at,
                "contentSha256": source.content_sha256,
                "synthetic": source.synthetic,
            })
        })
        .collect();
    let expected_events: Vec<Value> = events
        .iter()
        .map(|event| {
            let previous_id = match &event.previous_event_id {
                Some(value) => Value::String(value.clone()),
                None => Value::Null,
            };
            let previous_sha = match &event.previous_event_sha256 {
                Some(value) => Value::String(value.clone()),
                None => Value::Null,
            };
            json!({
                "id": event.id,
                "projectId": event.project_id,
                "dedupeKey": event.dedupe_key,
                "sourceId": event.source_id,
                "sequence": event.sequence,
                "previousEventId": previous_id,
                "previousEventSha256": previous_sha,
                "status": event.status,
                "summary": event.summary,
                "owner": event.owner,
                "severity": event.severity,
                "observedAt": event.observed_at,
                "contentSha256": event.content_sha256,
                "synthetic": event.synthetic,
            })
        })
        .collect();

    if required(root, "briefings")? != &Value::Array(expected_briefings)
        || required(root, "sources")? != &Value::Array(expected_sources)
        || required(root, "events")? != &Value::Array(expected_events)
        || required(root, "dedupe")? != &Value::Array(expected_dedupe)
    {
        return Err(());
    }

    let expected_counts = json!({
        "briefings": briefings.len() as u64,
        "sources": sources.len() as u64,
        "rawEvents": events.len() as u64,
        "uniqueEvents": groups.len() as u64,
        "duplicateEvents": duplicate_events,
        "dedupeKeys": groups.len() as u64,
        "coveredDedupeKeys": coverage.len() as u64,
        "newEntries": total_new,
        "changedEntries": total_changed,
        "persistentBlockerEntries": total_persistent,
        "exceptions": 0,
    });
    if counts_value != &expected_counts {
        return Err(());
    }

    validate_external_send(
        required(root, "externalSend")?,
        scope.as_deref(),
        &briefings,
    )?;
    Ok(())
}

#[cfg(test)]
pub(crate) mod test_fixture {
    use super::*;

    const VALID_VIEW_JSON: &str = include_str!("change_briefing_fixture.json");

    pub fn valid_view() -> Value {
        serde_json::from_str(VALID_VIEW_JSON).expect("change briefing fixture must parse")
    }

    pub fn blocked_view(message: &str) -> Value {
        json!({
            "schema": CHANGE_BRIEFING_SCHEMA,
            "origin": "synthetic",
            "originEvidence": { "syntheticRecords": 1, "realRecords": 0 },
            "scopeProjectId": "project-hq",
            "blocked": true,
            "briefings": [],
            "sources": [],
            "events": [],
            "dedupe": [],
            "externalSend": Value::Null,
            "counts": {
                "briefings": 0,
                "sources": 0,
                "rawEvents": 0,
                "uniqueEvents": 0,
                "duplicateEvents": 0,
                "dedupeKeys": 0,
                "coveredDedupeKeys": 0,
                "newEntries": 0,
                "changedEntries": 0,
                "persistentBlockerEntries": 0,
                "exceptions": 0,
            },
            "exceptions": [{
                "kind": "invalid_record",
                "identity": "inputs",
                "message": message,
            }],
        })
    }
}
