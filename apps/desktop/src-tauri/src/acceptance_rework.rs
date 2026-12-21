//! KR1.4 F2 — strict Rust-side validator for the `acceptanceRework` view.
//!
//! Mirrors the PA derivation (`apps/personal-agent/src/rework-tracking.ts`) and
//! the desktop render-time validator. It recomputes every derived field from
//! the response itself (standard content SHA-256, version/attempt/return/
//! recurrence sequences, pass/recovery state, counts, labels, final verdict)
//! and fails closed on any mismatch. Self-contained (std + serde_json only) so
//! the same file can be probed in an isolated crate.

use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

pub const REWORK_SCHEMA: &str = "pa-rework-tracking/v1";

const STATUS_LABELS: [(&str, &str); 4] = [
    ("returned", "已退回原负责人（待返工）"),
    ("passed", "返工后通过"),
    ("recurred", "已复发重新打开（待恢复）"),
    ("unknown", "未知（数据不可信，不判通过）"),
];

const RECOVERY_LABELS: [(&str, &str); 5] = [
    ("not_needed", "未发生复发"),
    ("recurred", "已复发（尚未提交修复版本）"),
    ("recovering", "复发后修复中（待复测通过）"),
    ("recovered", "复发后已修复通过"),
    ("unknown", "未知（数据不可信）"),
];

const FINAL_LABELS: [(&str, &str); 4] = [
    ("passed", "通过（返工后全部达标）"),
    ("returned", "存在待返工项（未通过）"),
    ("recurred", "存在复发未恢复项（未通过）"),
    ("unknown", "未知（数据不可信，不判通过）"),
];

const EXCEPTION_KINDS: [&str; 25] = [
    "invalid_record",
    "duplicate_id",
    "orphan_reference",
    "project_mismatch",
    "cross_project_record",
    "owner_mismatch",
    "missing_failed_sample",
    "missing_return",
    "return_sequence_broken",
    "duplicate_return",
    "standard_missing",
    "standard_hash_mismatch",
    "standard_chain_broken",
    "duplicate_version",
    "version_chain_broken",
    "duplicate_attempt",
    "attempt_sequence_broken",
    "counterexample_mismatch",
    "missing_regression",
    "invalid_machine_evidence",
    "duplicate_recurrence",
    "recurrence_sequence_broken",
    "recurrence_without_fix",
    "recurrence_link_mismatch",
    "contradictory_record",
];

type Res<T> = Result<T, ()>;

fn label_for(table: &[(&'static str, &'static str)], key: &str) -> Option<&'static str> {
    table
        .iter()
        .find(|(name, _)| *name == key)
        .map(|(_, label)| *label)
}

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

fn nullable_u64(map: &Map<String, Value>, key: &str) -> Res<Option<u64>> {
    match required(map, key)? {
        Value::Null => Ok(None),
        value => value.as_u64().map(Some).ok_or(()),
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

fn is_timestamp(value: &str) -> bool {
    if !value.is_ascii() {
        return false;
    }
    let bytes = value.as_bytes();
    if bytes.len() < 20 {
        return false;
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return false;
    }
    for range in [0..4, 5..7, 8..10, 11..13, 14..16, 17..19] {
        if !bytes[range].iter().all(u8::is_ascii_digit) {
            return false;
        }
    }
    let year = value[0..4].parse::<u32>().ok();
    let month = value[5..7].parse::<u32>().ok();
    let day = value[8..10].parse::<u32>().ok();
    let hour = value[11..13].parse::<u32>().ok();
    let minute = value[14..16].parse::<u32>().ok();
    let second = value[17..19].parse::<u32>().ok();
    let (Some(year), Some(month), Some(day), Some(hour), Some(minute), Some(second)) =
        (year, month, day, hour, minute, second)
    else {
        return false;
    };
    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return false;
    }
    let mut rest = &value[19..];
    if let Some(fraction) = rest.strip_prefix('.') {
        let digits = fraction.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 || digits > 3 {
            return false;
        }
        rest = &fraction[digits..];
    }
    if rest == "Z" {
        return true;
    }
    if rest.len() != 6 {
        return false;
    }
    let offset = rest.as_bytes();
    if (offset[0] != b'+' && offset[0] != b'-') || offset[3] != b':' {
        return false;
    }
    if !offset[1].is_ascii_digit()
        || !offset[2].is_ascii_digit()
        || !offset[4].is_ascii_digit()
        || !offset[5].is_ascii_digit()
    {
        return false;
    }
    let hours = rest[1..3].parse::<u32>().unwrap_or(99);
    let minutes = rest[4..6].parse::<u32>().unwrap_or(99);
    hours <= 23 && minutes <= 59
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

// ---- Self-contained SHA-256 (canonical standard content) -----------------------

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

fn opt_u64_json(value: Option<u64>) -> String {
    value
        .map(|n| n.to_string())
        .unwrap_or_else(|| "null".to_owned())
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

#[allow(clippy::too_many_arguments)]
fn compute_standard_sha256(
    standard_id: &str,
    project_id: &str,
    goal_id: &str,
    revision: u64,
    previous_revision: Option<u64>,
    previous_sha256: Option<&str>,
    title: &str,
    acceptance: &str,
    criteria: &[String],
) -> String {
    let canonical = format!(
        "[{},{},{},{},{},{},{},{},{}]",
        json_string(standard_id),
        json_string(project_id),
        json_string(goal_id),
        revision,
        opt_u64_json(previous_revision),
        opt_string_json(previous_sha256),
        json_string(title),
        json_string(acceptance),
        string_array_json(criteria)
    );
    sha256_hex(canonical.as_bytes())
}

// ---- Parsed shapes --------------------------------------------------------------

#[derive(Clone)]
struct StandardRow {
    project_id: String,
    goal_id: String,
    title: String,
    acceptance: String,
    criteria: Vec<String>,
    content_sha256: String,
}

struct BoundStandardRow {
    standard_id: String,
    revision: u64,
    content_sha256: String,
    goal_id: String,
    title: String,
    acceptance: String,
    criteria: Vec<String>,
}

struct SampleRow {
    id: String,
    project_id: String,
    counterexample_ref: String,
}

struct ReturnRow {
    id: String,
    return_number: u64,
    reason: String,
    failed_sample_id: String,
    standard_id: String,
    standard_revision: u64,
    standard_sha256: String,
    owner: String,
    returned_by: String,
    returned_at: String,
}

struct VersionRow {
    id: String,
    version_number: u64,
    previous_version_id: Option<String>,
    owner: String,
    artifact_ref: String,
    evidence_refs: Vec<String>,
    submitted_at: String,
}

struct RegressionRun {
    ref_: String,
    result: String,
}

struct RetestRow {
    id: String,
    attempt: u64,
    version_id: String,
    version_number: u64,
    counterexample_ref: String,
    counterexample_result: String,
    regression_runs: Vec<RegressionRun>,
    evidence_kind: String,
    evidence_status: String,
    evidence_ref: String,
    retested_at: String,
    qualified: bool,
}

struct RecurrenceRow {
    id: String,
    recurrence_number: u64,
    version_id: String,
    version_number: u64,
    failed_sample_id: String,
    counterexample_ref: String,
    after_attempt: u64,
    description: String,
    detected_by: String,
    detected_at: String,
}

struct ItemSummary {
    blocked: bool,
    status: String,
    return_count: u64,
    version_count: u64,
    retest_count: u64,
    failed_retest_count: u64,
    recurrence_count: u64,
    reopen_count: u64,
}

fn parse_ref_list(value: &Value) -> Res<Vec<String>> {
    let values = value.as_array().ok_or(())?;
    if values.is_empty() || values.len() > 64 {
        return Err(());
    }
    let mut out = Vec::with_capacity(values.len());
    let mut seen = HashSet::new();
    for entry in values {
        let text = entry.as_str().ok_or(())?;
        if !is_ref(text) || !seen.insert(text.to_owned()) {
            return Err(());
        }
        out.push(text.to_owned());
    }
    Ok(out)
}

fn parse_text_list(value: &Value) -> Res<Vec<String>> {
    let values = value.as_array().ok_or(())?;
    if values.is_empty() || values.len() > 64 {
        return Err(());
    }
    let mut out = Vec::with_capacity(values.len());
    let mut seen = HashSet::new();
    for entry in values {
        let text = entry.as_str().ok_or(())?;
        if !is_text(text) || !seen.insert(text.to_owned()) {
            return Err(());
        }
        out.push(text.to_owned());
    }
    Ok(out)
}

fn parse_standards(values: &[Value]) -> Res<HashMap<(String, u64), StandardRow>> {
    let mut map = HashMap::new();
    let mut seen = HashSet::new();
    let mut chain: HashMap<String, (u64, String)> = HashMap::new();
    let mut last_order: Option<(String, u64)> = None;
    for value in values {
        let map_value = obj(value)?;
        exact_keys(
            map_value,
            &[
                "standardId",
                "projectId",
                "goalId",
                "revision",
                "previousRevision",
                "previousSha256",
                "title",
                "acceptance",
                "criteria",
                "contentSha256",
                "changeReason",
                "decider",
                "recordedAt",
                "isOriginal",
            ],
        )?;
        let standard_id = text(map_value, "standardId")?;
        let project_id = text(map_value, "projectId")?;
        let goal_id = text(map_value, "goalId")?;
        if !is_key(&standard_id) || !is_key(&project_id) || !is_key(&goal_id) {
            return Err(());
        }
        let revision = positive_u64(map_value, "revision")?;
        let previous_revision = match nullable_u64(map_value, "previousRevision")? {
            Some(value) if value == 0 => return Err(()),
            other => other,
        };
        let previous_sha256 = nullable_str(map_value, "previousSha256")?;
        if let Some(sha) = &previous_sha256 {
            if !is_hex64(sha) {
                return Err(());
            }
        }
        let title = text(map_value, "title")?;
        let acceptance = text(map_value, "acceptance")?;
        if !is_text(&title) || !is_text(&acceptance) {
            return Err(());
        }
        let criteria = parse_text_list(required(map_value, "criteria")?)?;
        let content_sha256 = text(map_value, "contentSha256")?;
        if !is_hex64(&content_sha256) {
            return Err(());
        }
        if !is_text(&text(map_value, "changeReason")?) {
            return Err(());
        }
        if !is_key(&text(map_value, "decider")?) {
            return Err(());
        }
        if !is_timestamp(&text(map_value, "recordedAt")?) {
            return Err(());
        }
        let is_original = bool_field(map_value, "isOriginal")?;
        if is_original != (revision == 1) {
            return Err(());
        }
        let expected = compute_standard_sha256(
            &standard_id,
            &project_id,
            &goal_id,
            revision,
            previous_revision,
            previous_sha256.as_deref(),
            &title,
            &acceptance,
            &criteria,
        );
        if expected != content_sha256 {
            return Err(());
        }
        if let Some((last_id, last_revision)) = &last_order {
            if standard_id.as_str() < last_id.as_str()
                || (standard_id == *last_id && revision <= *last_revision)
            {
                return Err(());
            }
        }
        last_order = Some((standard_id.clone(), revision));
        if !seen.insert((standard_id.clone(), revision)) {
            return Err(());
        }
        match chain.get(&standard_id) {
            None => {
                if revision != 1 || previous_revision.is_some() || previous_sha256.is_some() {
                    return Err(());
                }
            }
            Some((last_revision, last_sha)) => {
                if revision != last_revision + 1
                    || previous_revision != Some(*last_revision)
                    || previous_sha256.as_deref() != Some(last_sha.as_str())
                {
                    return Err(());
                }
            }
        }
        chain.insert(standard_id.clone(), (revision, content_sha256.clone()));
        map.insert(
            (standard_id, revision),
            StandardRow {
                project_id,
                goal_id,
                title,
                acceptance,
                criteria,
                content_sha256,
            },
        );
    }
    Ok(map)
}

fn parse_bound_standard(value: &Value) -> Res<BoundStandardRow> {
    let map = obj(value)?;
    exact_keys(
        map,
        &[
            "standardId",
            "revision",
            "contentSha256",
            "goalId",
            "title",
            "acceptance",
            "criteria",
        ],
    )?;
    let standard_id = text(map, "standardId")?;
    if !is_key(&standard_id) {
        return Err(());
    }
    let revision = positive_u64(map, "revision")?;
    let content_sha256 = text(map, "contentSha256")?;
    if !is_hex64(&content_sha256) {
        return Err(());
    }
    let goal_id = text(map, "goalId")?;
    if !is_key(&goal_id) {
        return Err(());
    }
    let title = text(map, "title")?;
    let acceptance = text(map, "acceptance")?;
    if !is_text(&title) || !is_text(&acceptance) {
        return Err(());
    }
    let criteria = parse_text_list(required(map, "criteria")?)?;
    Ok(BoundStandardRow {
        standard_id,
        revision,
        content_sha256,
        goal_id,
        title,
        acceptance,
        criteria,
    })
}

fn parse_sample(value: &Value) -> Res<SampleRow> {
    let map = obj(value)?;
    exact_keys(
        map,
        &[
            "id",
            "projectId",
            "counterexampleRef",
            "failureSummary",
            "evidenceRef",
            "recordedAt",
        ],
    )?;
    let id = text(map, "id")?;
    let project_id = text(map, "projectId")?;
    let counterexample_ref = text(map, "counterexampleRef")?;
    let failure_summary = text(map, "failureSummary")?;
    let evidence_ref = text(map, "evidenceRef")?;
    let recorded_at = text(map, "recordedAt")?;
    if !is_key(&id)
        || !is_key(&project_id)
        || !is_ref(&counterexample_ref)
        || !is_text(&failure_summary)
        || !is_ref(&evidence_ref)
        || !is_timestamp(&recorded_at)
    {
        return Err(());
    }
    Ok(SampleRow {
        id,
        project_id,
        counterexample_ref,
    })
}

fn parse_returns(values: &[Value]) -> Res<Vec<ReturnRow>> {
    let mut out = Vec::with_capacity(values.len());
    for value in values {
        let map = obj(value)?;
        exact_keys(
            map,
            &[
                "id",
                "returnNumber",
                "reason",
                "failedSampleId",
                "standardId",
                "standardRevision",
                "standardSha256",
                "owner",
                "returnedBy",
                "returnedAt",
            ],
        )?;
        let id = text(map, "id")?;
        let return_number = positive_u64(map, "returnNumber")?;
        let reason = text(map, "reason")?;
        let failed_sample_id = text(map, "failedSampleId")?;
        let standard_id = text(map, "standardId")?;
        let standard_revision = positive_u64(map, "standardRevision")?;
        let standard_sha256 = text(map, "standardSha256")?;
        let owner = text(map, "owner")?;
        let returned_by = text(map, "returnedBy")?;
        let returned_at = text(map, "returnedAt")?;
        if !is_key(&id)
            || !is_text(&reason)
            || !is_key(&failed_sample_id)
            || !is_key(&standard_id)
            || !is_hex64(&standard_sha256)
            || !is_key(&owner)
            || !is_key(&returned_by)
            || !is_timestamp(&returned_at)
        {
            return Err(());
        }
        out.push(ReturnRow {
            id,
            return_number,
            reason,
            failed_sample_id,
            standard_id,
            standard_revision,
            standard_sha256,
            owner,
            returned_by,
            returned_at,
        });
    }
    Ok(out)
}

fn parse_versions(values: &[Value]) -> Res<Vec<VersionRow>> {
    let mut out = Vec::with_capacity(values.len());
    for value in values {
        let map = obj(value)?;
        exact_keys(
            map,
            &[
                "id",
                "versionNumber",
                "previousVersionId",
                "owner",
                "artifactRef",
                "evidenceRefs",
                "submittedAt",
            ],
        )?;
        let id = text(map, "id")?;
        let version_number = positive_u64(map, "versionNumber")?;
        let previous_version_id = nullable_str(map, "previousVersionId")?;
        if let Some(previous) = &previous_version_id {
            if !is_key(previous) {
                return Err(());
            }
        }
        let owner = text(map, "owner")?;
        let artifact_ref = text(map, "artifactRef")?;
        let evidence_refs = parse_ref_list(required(map, "evidenceRefs")?)?;
        let submitted_at = text(map, "submittedAt")?;
        if !is_key(&id) || !is_key(&owner) || !is_ref(&artifact_ref) || !is_timestamp(&submitted_at)
        {
            return Err(());
        }
        out.push(VersionRow {
            id,
            version_number,
            previous_version_id,
            owner,
            artifact_ref,
            evidence_refs,
            submitted_at,
        });
    }
    Ok(out)
}

fn parse_retests(values: &[Value]) -> Res<Vec<RetestRow>> {
    let mut out = Vec::with_capacity(values.len());
    for value in values {
        let map = obj(value)?;
        exact_keys(
            map,
            &[
                "id",
                "attempt",
                "versionId",
                "versionNumber",
                "counterexampleRef",
                "counterexampleResult",
                "regressionRuns",
                "evidenceKind",
                "evidenceStatus",
                "evidenceRef",
                "retestedAt",
                "qualified",
            ],
        )?;
        let id = text(map, "id")?;
        let attempt = positive_u64(map, "attempt")?;
        let version_id = text(map, "versionId")?;
        let version_number = positive_u64(map, "versionNumber")?;
        let counterexample_ref = text(map, "counterexampleRef")?;
        let counterexample_result = text(map, "counterexampleResult")?;
        if !matches!(counterexample_result.as_str(), "passed" | "failed") {
            return Err(());
        }
        let runs_values = array(map, "regressionRuns")?;
        if runs_values.is_empty() || runs_values.len() > 64 {
            return Err(());
        }
        let mut runs = Vec::with_capacity(runs_values.len());
        let mut seen_refs = HashSet::new();
        for run_value in runs_values {
            let run_map = obj(run_value)?;
            exact_keys(run_map, &["ref", "result"])?;
            let run_ref = text(run_map, "ref")?;
            let result = text(run_map, "result")?;
            if !is_ref(&run_ref)
                || !matches!(result.as_str(), "passed" | "failed")
                || !seen_refs.insert(run_ref.clone())
            {
                return Err(());
            }
            runs.push(RegressionRun {
                ref_: run_ref,
                result,
            });
        }
        let evidence_kind = text(map, "evidenceKind")?;
        if !matches!(
            evidence_kind.as_str(),
            "offline_test" | "real_device" | "screenshot" | "manual"
        ) {
            return Err(());
        }
        let evidence_status = text(map, "evidenceStatus")?;
        if !matches!(evidence_status.as_str(), "valid" | "missing" | "invalid") {
            return Err(());
        }
        let evidence_ref = text(map, "evidenceRef")?;
        let retested_at = text(map, "retestedAt")?;
        let qualified = bool_field(map, "qualified")?;
        if !is_key(&id)
            || !is_key(&version_id)
            || !is_ref(&counterexample_ref)
            || !is_ref(&evidence_ref)
            || !is_timestamp(&retested_at)
        {
            return Err(());
        }
        out.push(RetestRow {
            id,
            attempt,
            version_id,
            version_number,
            counterexample_ref,
            counterexample_result,
            regression_runs: runs,
            evidence_kind,
            evidence_status,
            evidence_ref,
            retested_at,
            qualified,
        });
    }
    Ok(out)
}

fn parse_recurrences(values: &[Value]) -> Res<Vec<RecurrenceRow>> {
    let mut out = Vec::with_capacity(values.len());
    for value in values {
        let map = obj(value)?;
        exact_keys(
            map,
            &[
                "id",
                "recurrenceNumber",
                "versionId",
                "versionNumber",
                "failedSampleId",
                "counterexampleRef",
                "afterAttempt",
                "description",
                "detectedBy",
                "detectedAt",
            ],
        )?;
        let id = text(map, "id")?;
        let recurrence_number = positive_u64(map, "recurrenceNumber")?;
        let version_id = text(map, "versionId")?;
        let version_number = positive_u64(map, "versionNumber")?;
        let failed_sample_id = text(map, "failedSampleId")?;
        let counterexample_ref = text(map, "counterexampleRef")?;
        let after_attempt = positive_u64(map, "afterAttempt")?;
        let description = text(map, "description")?;
        let detected_by = text(map, "detectedBy")?;
        let detected_at = text(map, "detectedAt")?;
        if !is_key(&id)
            || !is_key(&version_id)
            || !is_key(&failed_sample_id)
            || !is_ref(&counterexample_ref)
            || !is_text(&description)
            || !is_key(&detected_by)
            || !is_timestamp(&detected_at)
        {
            return Err(());
        }
        out.push(RecurrenceRow {
            id,
            recurrence_number,
            version_id,
            version_number,
            failed_sample_id,
            counterexample_ref,
            after_attempt,
            description,
            detected_by,
            detected_at,
        });
    }
    Ok(out)
}

fn validate_common_id(id: &str, seen: &mut HashSet<String>) -> Res<()> {
    if !is_key(id) || !seen.insert(id.to_owned()) {
        return Err(());
    }
    Ok(())
}

fn failed_retest(retest: &RetestRow) -> bool {
    retest.counterexample_result == "failed"
        || retest
            .regression_runs
            .iter()
            .any(|run| run.result == "failed")
}

fn retest_local_qualified(retest: &RetestRow, required_refs: &[String]) -> bool {
    if retest.counterexample_result != "passed" {
        return false;
    }
    if !retest
        .regression_runs
        .iter()
        .all(|run| run.result == "passed")
    {
        return false;
    }
    let run_refs: HashSet<&str> = retest
        .regression_runs
        .iter()
        .map(|run| run.ref_.as_str())
        .collect();
    required_refs
        .iter()
        .all(|required| run_refs.contains(required.as_str()))
}

#[allow(clippy::too_many_arguments)]
fn validate_item(
    value: &Value,
    standards: &HashMap<(String, u64), StandardRow>,
    seen_ids: &mut HashSet<String>,
) -> Res<ItemSummary> {
    let map = obj(value)?;
    exact_keys(
        map,
        &[
            "id",
            "projectId",
            "goalId",
            "title",
            "owner",
            "origin",
            "sourceDeliverableId",
            "sourceItemId",
            "blocked",
            "status",
            "statusLabel",
            "recoveryStatus",
            "recoveryLabel",
            "boundStandard",
            "failedSample",
            "relatedRegressionRefs",
            "openedAt",
            "passed",
            "latestVersionId",
            "latestVersionNumber",
            "latestRetestAttempt",
            "latestRetestQualified",
            "returnCount",
            "versionCount",
            "retestCount",
            "failedRetestCount",
            "recurrenceCount",
            "reopenCount",
            "returns",
            "versions",
            "retests",
            "recurrences",
        ],
    )?;
    let id = text(map, "id")?;
    validate_common_id(&id, seen_ids)?;
    let project_id = text(map, "projectId")?;
    let goal_id = text(map, "goalId")?;
    let title = text(map, "title")?;
    let owner = text(map, "owner")?;
    let origin = text(map, "origin")?;
    if !is_key(&project_id)
        || !is_key(&goal_id)
        || !is_text(&title)
        || !is_key(&owner)
        || !matches!(origin.as_str(), "synthetic" | "real" | "mixed" | "unknown")
    {
        return Err(());
    }
    match nullable_str(map, "sourceDeliverableId")? {
        Some(value) if !is_key(&value) => return Err(()),
        _ => {}
    }
    if !is_key(&text(map, "sourceItemId")?) {
        return Err(());
    }
    if !is_timestamp(&text(map, "openedAt")?) {
        return Err(());
    }
    let blocked = bool_field(map, "blocked")?;
    let status = text(map, "status")?;
    let status_label = text(map, "statusLabel")?;
    let recovery_status = text(map, "recoveryStatus")?;
    let recovery_label = text(map, "recoveryLabel")?;
    if label_for(&STATUS_LABELS, &status) != Some(status_label.as_str())
        || label_for(&RECOVERY_LABELS, &recovery_status) != Some(recovery_label.as_str())
    {
        return Err(());
    }
    let passed = bool_field(map, "passed")?;
    let related_regression_refs = parse_ref_list(required(map, "relatedRegressionRefs")?)?;

    let bound_standard = match required(map, "boundStandard")? {
        Value::Null => None,
        value => {
            let bound = parse_bound_standard(value)?;
            let Some(standard) = standards.get(&(bound.standard_id.clone(), bound.revision)) else {
                return Err(());
            };
            if standard.project_id != project_id
                || standard.content_sha256 != bound.content_sha256
                || standard.goal_id != bound.goal_id
                || standard.title != bound.title
                || standard.acceptance != bound.acceptance
                || standard.criteria != bound.criteria
            {
                return Err(());
            }
            Some(bound)
        }
    };

    let failed_sample = match required(map, "failedSample")? {
        Value::Null => None,
        value => Some(parse_sample(value)?),
    };
    if let Some(sample) = &failed_sample {
        if sample.project_id != project_id {
            return Err(());
        }
    }

    let returns = parse_returns(array(map, "returns")?)?;
    let versions = parse_versions(array(map, "versions")?)?;
    let retests = parse_retests(array(map, "retests")?)?;
    let recurrences = parse_recurrences(array(map, "recurrences")?)?;

    let mut return_ids = HashSet::new();
    for entry in &returns {
        if !return_ids.insert(entry.id.clone()) || entry.return_number == 0 {
            return Err(());
        }
        let _ = (&entry.reason, &entry.returned_by, &entry.returned_at);
    }
    let mut version_ids = HashSet::new();
    for entry in &versions {
        if !version_ids.insert(entry.id.clone()) {
            return Err(());
        }
        let _ = (
            &entry.artifact_ref,
            &entry.evidence_refs,
            &entry.submitted_at,
        );
    }
    let mut retest_ids = HashSet::new();
    for entry in &retests {
        if !retest_ids.insert(entry.id.clone()) {
            return Err(());
        }
        let _ = (
            &entry.counterexample_ref,
            &entry.evidence_kind,
            &entry.evidence_status,
            &entry.evidence_ref,
            &entry.retested_at,
        );
    }
    let mut recurrence_ids = HashSet::new();
    for entry in &recurrences {
        if !recurrence_ids.insert(entry.id.clone()) {
            return Err(());
        }
        let _ = (
            &entry.failed_sample_id,
            &entry.counterexample_ref,
            &entry.description,
            &entry.detected_by,
            &entry.detected_at,
        );
    }

    let return_count = u64_field(map, "returnCount")?;
    let version_count = u64_field(map, "versionCount")?;
    let retest_count = u64_field(map, "retestCount")?;
    let failed_retest_count_field = u64_field(map, "failedRetestCount")?;
    let recurrence_count = u64_field(map, "recurrenceCount")?;
    let reopen_count = u64_field(map, "reopenCount")?;
    let latest_version_id = nullable_str(map, "latestVersionId")?;
    let latest_version_number = nullable_u64(map, "latestVersionNumber")?;
    let latest_retest_attempt = nullable_u64(map, "latestRetestAttempt")?;
    let latest_retest_qualified = bool_field(map, "latestRetestQualified")?;
    let computed_failed_retests = retests
        .iter()
        .filter(|retest| failed_retest(retest))
        .count() as u64;

    if return_count != returns.len() as u64
        || version_count != versions.len() as u64
        || retest_count != retests.len() as u64
        || failed_retest_count_field != computed_failed_retests
        || recurrence_count != recurrences.len() as u64
        || reopen_count != computed_failed_retests + recurrences.len() as u64
    {
        return Err(());
    }

    let expected_latest_version = versions
        .last()
        .map(|entry| (Some(entry.id.clone()), Some(entry.version_number)));
    let (expected_version_id, expected_version_number) =
        expected_latest_version.unwrap_or((None, None));
    if latest_version_id != expected_version_id || latest_version_number != expected_version_number
    {
        return Err(());
    }
    if latest_retest_attempt != retests.last().map(|entry| entry.attempt) {
        return Err(());
    }
    let expected_latest_qualified = retests.last().map(|entry| entry.qualified).unwrap_or(false);
    if latest_retest_qualified != expected_latest_qualified {
        return Err(());
    }

    if blocked {
        if status != "unknown" || recovery_status != "unknown" || passed {
            return Err(());
        }
        return Ok(ItemSummary {
            blocked,
            status,
            return_count,
            version_count,
            retest_count,
            failed_retest_count: computed_failed_retests,
            recurrence_count,
            reopen_count,
        });
    }

    if status == "unknown" || recovery_status == "unknown" {
        return Err(());
    }
    let Some(bound) = bound_standard else {
        return Err(());
    };
    let Some(sample) = failed_sample else {
        return Err(());
    };
    if returns.is_empty() {
        return Err(());
    }

    // Returns: sequential and bound to the original owner / sample / standard.
    for (index, entry) in returns.iter().enumerate() {
        if entry.return_number != index as u64 + 1
            || entry.owner != owner
            || entry.failed_sample_id != sample.id
            || entry.standard_id != bound.standard_id
            || entry.standard_revision != bound.revision
            || entry.standard_sha256 != bound.content_sha256
        {
            return Err(());
        }
    }

    // Versions: append-only sequential chain by the original owner.
    let mut version_map: HashMap<&str, &VersionRow> = HashMap::new();
    for (index, entry) in versions.iter().enumerate() {
        if entry.version_number != index as u64 + 1 || entry.owner != owner {
            return Err(());
        }
        let expected_previous = if index == 0 {
            None
        } else {
            Some(versions[index - 1].id.as_str())
        };
        if entry.previous_version_id.as_deref() != expected_previous {
            return Err(());
        }
        version_map.insert(entry.id.as_str(), entry);
    }

    // Retests: same counterexample, related regressions covered, valid machine
    // evidence; qualified must match the recomputed local qualification.
    let mut retest_qualified = Vec::with_capacity(retests.len());
    for (index, entry) in retests.iter().enumerate() {
        if entry.attempt != index as u64 + 1 {
            return Err(());
        }
        let Some(version) = version_map.get(entry.version_id.as_str()) else {
            return Err(());
        };
        if entry.version_number != version.version_number {
            return Err(());
        }
        if entry.counterexample_ref != sample.counterexample_ref {
            return Err(());
        }
        if !matches!(entry.evidence_kind.as_str(), "offline_test" | "real_device")
            || entry.evidence_status != "valid"
            || !is_ref(&entry.evidence_ref)
        {
            return Err(());
        }
        let run_refs: HashSet<&str> = entry
            .regression_runs
            .iter()
            .map(|run| run.ref_.as_str())
            .collect();
        if !related_regression_refs
            .iter()
            .all(|required| run_refs.contains(required.as_str()))
        {
            return Err(());
        }
        let qualified = retest_local_qualified(entry, &related_regression_refs);
        if entry.qualified != qualified {
            return Err(());
        }
        retest_qualified.push(qualified);
    }

    // Recurrences: only after a qualified pass and linked to the original sample.
    let mut previous_recurrence: Option<&RecurrenceRow> = None;
    for (index, entry) in recurrences.iter().enumerate() {
        if entry.recurrence_number != index as u64 + 1 {
            return Err(());
        }
        let Some(version) = version_map.get(entry.version_id.as_str()) else {
            return Err(());
        };
        if entry.version_number != version.version_number
            || entry.failed_sample_id != sample.id
            || entry.counterexample_ref != sample.counterexample_ref
        {
            return Err(());
        }
        if let Some(previous) = previous_recurrence {
            if entry.after_attempt <= previous.after_attempt
                || entry.version_number <= previous.version_number
            {
                return Err(());
            }
        }
        let attempt_index = entry.after_attempt.checked_sub(1).ok_or(())? as usize;
        let Some(retest) = retests.get(attempt_index) else {
            return Err(());
        };
        if retest.version_id != entry.version_id || !retest_qualified[attempt_index] {
            return Err(());
        }
        previous_recurrence = Some(entry);
    }

    let latest_version = versions.last();
    let latest_retest = retests.last();
    let latest_recurrence = recurrences.last();
    let post_recurrence_fix = match latest_recurrence {
        None => true,
        Some(recurrence) => {
            latest_version.is_some_and(|version| version.version_number > recurrence.version_number)
                && latest_retest.is_some_and(|retest| retest.attempt > recurrence.after_attempt)
        }
    };
    let passed_now = match (
        latest_version,
        latest_retest,
        latest_retest.map(|_| retest_qualified.last().copied().unwrap_or(false)),
    ) {
        (Some(version), Some(retest), Some(true)) => {
            retest.version_id == version.id && post_recurrence_fix
        }
        _ => false,
    };

    let expected_status = if passed_now {
        "passed"
    } else if !recurrences.is_empty() {
        "recurred"
    } else {
        "returned"
    };
    let expected_recovery = if recurrences.is_empty() {
        "not_needed"
    } else if passed_now {
        "recovered"
    } else {
        let recurrence = latest_recurrence.ok_or(())?;
        let activity_after = versions
            .iter()
            .any(|version| version.version_number > recurrence.version_number)
            || retests
                .iter()
                .any(|retest| retest.attempt > recurrence.after_attempt);
        if activity_after {
            "recovering"
        } else {
            "recurred"
        }
    };
    if status != expected_status || recovery_status != expected_recovery || passed != passed_now {
        return Err(());
    }

    Ok(ItemSummary {
        blocked,
        status,
        return_count,
        version_count,
        retest_count,
        failed_retest_count: computed_failed_retests,
        recurrence_count,
        reopen_count,
    })
}

fn validate_exceptions(value: &Value) -> Res<usize> {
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
        if identity.is_empty() || identity.chars().count() > 512 || !is_text(&message) {
            return Err(());
        }
    }
    Ok(values.len())
}

/// Validates the complete `acceptanceRework` response. Any mismatch with the
/// derivation contract returns `Err(())`, which the adapter maps to
/// `PaError::OutputMalformed` (fail closed, never rendered as passed).
pub fn validate_rework_tracking_response(value: &Value) -> Res<()> {
    let root = obj(value)?;
    exact_keys(
        root,
        &[
            "schema",
            "origin",
            "scopeProjectId",
            "standards",
            "items",
            "counts",
            "finalResult",
            "exceptions",
        ],
    )?;
    if text(root, "schema")? != REWORK_SCHEMA {
        return Err(());
    }
    let origin = text(root, "origin")?;
    if !matches!(origin.as_str(), "synthetic" | "real" | "mixed" | "unknown") {
        return Err(());
    }
    match required(root, "scopeProjectId")? {
        Value::Null => {}
        Value::String(text) if !text.is_empty() && text.len() <= 8192 => {}
        _ => return Err(()),
    }
    let standards_values = array(root, "standards")?;
    let standards = parse_standards(standards_values)?;
    let items_values = array(root, "items")?;
    let mut seen_item_ids = HashSet::new();
    let mut summaries = Vec::with_capacity(items_values.len());
    for item in items_values {
        summaries.push(validate_item(item, &standards, &mut seen_item_ids)?);
    }
    let exception_count = validate_exceptions(required(root, "exceptions")?)?;

    let mut counts = [0u64; 12];
    // 0 items, 1 passed, 2 returned, 3 recurred, 4 unknown, 5 standards,
    // 6 returns, 7 versions, 8 retests, 9 failedRetests, 10 recurrences, 11 reopened
    counts[0] = summaries.len() as u64;
    counts[5] = standards.len() as u64;
    for summary in &summaries {
        match summary.status.as_str() {
            "passed" => counts[1] += 1,
            "returned" => counts[2] += 1,
            "recurred" => counts[3] += 1,
            "unknown" => counts[4] += 1,
            _ => return Err(()),
        }
        counts[6] += summary.return_count;
        counts[7] += summary.version_count;
        counts[8] += summary.retest_count;
        counts[9] += summary.failed_retest_count;
        counts[10] += summary.recurrence_count;
        counts[11] += summary.reopen_count;
    }

    let counts_map = obj(required(root, "counts")?)?;
    exact_keys(
        counts_map,
        &[
            "items",
            "passed",
            "returned",
            "recurred",
            "unknown",
            "standards",
            "returns",
            "versions",
            "retests",
            "failedRetests",
            "recurrences",
            "reopened",
        ],
    )?;
    let count_keys = [
        "items",
        "passed",
        "returned",
        "recurred",
        "unknown",
        "standards",
        "returns",
        "versions",
        "retests",
        "failedRetests",
        "recurrences",
        "reopened",
    ];
    for (index, key) in count_keys.iter().enumerate() {
        if u64_field(counts_map, key)? != counts[index] {
            return Err(());
        }
    }

    let blocked = exception_count > 0
        || summaries.is_empty()
        || summaries.iter().any(|summary| summary.blocked);
    let verdict = if blocked {
        "unknown"
    } else if counts[1] == summaries.len() as u64 {
        "passed"
    } else if counts[3] > 0 {
        "recurred"
    } else {
        "returned"
    };
    let final_map = obj(required(root, "finalResult")?)?;
    exact_keys(
        final_map,
        &[
            "verdict",
            "verdictLabel",
            "numerator",
            "denominator",
            "blocked",
            "reopenedCount",
        ],
    )?;
    if text(final_map, "verdict")? != verdict
        || text(final_map, "verdictLabel")? != label_for(&FINAL_LABELS, verdict).ok_or(())?
        || u64_field(final_map, "numerator")? != counts[1]
        || u64_field(final_map, "denominator")? != summaries.len() as u64
        || bool_field(final_map, "blocked")? != blocked
        || u64_field(final_map, "reopenedCount")? != counts[11]
    {
        return Err(());
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod test_fixture {
    use super::*;
    use serde_json::json;

    pub fn standard_content_sha() -> String {
        compute_standard_sha256(
            "std-1",
            "project-hq",
            "goal-1",
            1,
            None,
            None,
            "原始验收标准",
            "在原目标下返工",
            &["反例必须通过".to_owned(), "相关回归必须通过".to_owned()],
        )
    }

    pub fn valid_view(title: &str) -> Value {
        let sha = standard_content_sha();
        let criteria = json!(["反例必须通过", "相关回归必须通过"]);
        let standard = json!({
            "standardId": "std-1",
            "projectId": "project-hq",
            "goalId": "goal-1",
            "revision": 1,
            "previousRevision": null,
            "previousSha256": null,
            "title": "原始验收标准",
            "acceptance": "在原目标下返工",
            "criteria": criteria,
            "contentSha256": sha,
            "changeReason": "初始标准",
            "decider": "decider-1",
            "recordedAt": "2026-12-21T00:00:00Z",
            "isOriginal": true
        });
        let bound_standard = json!({
            "standardId": "std-1",
            "revision": 1,
            "contentSha256": sha,
            "goalId": "goal-1",
            "title": "原始验收标准",
            "acceptance": "在原目标下返工",
            "criteria": criteria
        });
        let failed_sample = json!({
            "id": "sample-1",
            "projectId": "project-hq",
            "counterexampleRef": "counterexample://case-1",
            "failureSummary": "原反例失败",
            "evidenceRef": "synthetic://evidence/failure-sample-1.log",
            "recordedAt": "2026-12-21T00:00:00Z"
        });
        let returns = json!([{
            "id": "return-1",
            "returnNumber": 1,
            "reason": "原验收反例未通过",
            "failedSampleId": "sample-1",
            "standardId": "std-1",
            "standardRevision": 1,
            "standardSha256": sha,
            "owner": "owner-1",
            "returnedBy": "reviewer-1",
            "returnedAt": "2026-12-21T01:00:00Z"
        }]);
        let versions = json!([{
            "id": "version-1",
            "versionNumber": 1,
            "previousVersionId": null,
            "owner": "owner-1",
            "artifactRef": "synthetic://artifacts/version-1.zip",
            "evidenceRefs": ["synthetic://evidence/version-1.log"],
            "submittedAt": "2026-12-21T02:00:00Z"
        }]);
        let regression_runs = json!([
            {"ref": "regression://login", "result": "passed"},
            {"ref": "regression://stream", "result": "passed"}
        ]);
        let retests = json!([{
            "id": "retest-1",
            "attempt": 1,
            "versionId": "version-1",
            "versionNumber": 1,
            "counterexampleRef": "counterexample://case-1",
            "counterexampleResult": "passed",
            "regressionRuns": regression_runs,
            "evidenceKind": "offline_test",
            "evidenceStatus": "valid",
            "evidenceRef": "synthetic://evidence/retest-1.json",
            "retestedAt": "2026-12-21T03:00:00Z",
            "qualified": true
        }]);
        let item = json!({
            "id": "rework-1",
            "projectId": "project-hq",
            "goalId": "goal-1",
            "title": title,
            "owner": "owner-1",
            "origin": "synthetic",
            "sourceDeliverableId": "deliverable-1",
            "sourceItemId": "item-1",
            "blocked": false,
            "status": "passed",
            "statusLabel": "返工后通过",
            "recoveryStatus": "not_needed",
            "recoveryLabel": "未发生复发",
            "boundStandard": bound_standard,
            "failedSample": failed_sample,
            "relatedRegressionRefs": ["regression://login", "regression://stream"],
            "openedAt": "2026-12-21T00:00:00Z",
            "passed": true,
            "latestVersionId": "version-1",
            "latestVersionNumber": 1,
            "latestRetestAttempt": 1,
            "latestRetestQualified": true,
            "returnCount": 1,
            "versionCount": 1,
            "retestCount": 1,
            "failedRetestCount": 0,
            "recurrenceCount": 0,
            "reopenCount": 0,
            "returns": returns,
            "versions": versions,
            "retests": retests,
            "recurrences": []
        });
        let counts = json!({
            "items": 1,
            "passed": 1,
            "returned": 0,
            "recurred": 0,
            "unknown": 0,
            "standards": 1,
            "returns": 1,
            "versions": 1,
            "retests": 1,
            "failedRetests": 0,
            "recurrences": 0,
            "reopened": 0
        });
        let final_result = json!({
            "verdict": "passed",
            "verdictLabel": "通过（返工后全部达标）",
            "numerator": 1,
            "denominator": 1,
            "blocked": false,
            "reopenedCount": 0
        });
        json!({
            "schema": REWORK_SCHEMA,
            "origin": "synthetic",
            "scopeProjectId": null,
            "standards": [standard],
            "items": [item],
            "counts": counts,
            "finalResult": final_result,
            "exceptions": []
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validator_accepts_valid_view_and_fails_closed_on_tamper() {
        let valid = test_fixture::valid_view("返工项");
        validate_rework_tracking_response(&valid).expect("valid view");

        let mut missing_regression = valid.clone();
        missing_regression["items"][0]["retests"][0]["regressionRuns"]
            .as_array_mut()
            .expect("runs")
            .pop();
        assert!(validate_rework_tracking_response(&missing_regression).is_err());

        let mut screenshot = valid.clone();
        screenshot["items"][0]["retests"][0]["evidenceKind"] = json!("screenshot");
        assert!(validate_rework_tracking_response(&screenshot).is_err());

        let mut wrong_counterexample = valid.clone();
        wrong_counterexample["items"][0]["retests"][0]["counterexampleRef"] =
            json!("counterexample://other");
        assert!(validate_rework_tracking_response(&wrong_counterexample).is_err());

        let mut tampered_standard = valid.clone();
        tampered_standard["standards"][0]["criteria"] = json!(["改写原标准"]);
        assert!(validate_rework_tracking_response(&tampered_standard).is_err());

        let mut tampered_item_hash = valid.clone();
        tampered_item_hash["items"][0]["boundStandard"]["contentSha256"] = json!("0".repeat(64));
        assert!(validate_rework_tracking_response(&tampered_item_hash).is_err());

        let mut tampered_counts = valid.clone();
        tampered_counts["counts"]["passed"] = json!(0);
        assert!(validate_rework_tracking_response(&tampered_counts).is_err());

        let mut tampered_verdict = valid.clone();
        tampered_verdict["finalResult"]["verdict"] = json!("returned");
        assert!(validate_rework_tracking_response(&tampered_verdict).is_err());

        let mut damaged_exception = valid.clone();
        damaged_exception["exceptions"] = json!([{
            "kind": "made_up_kind", "identity": "x", "message": "y"
        }]);
        assert!(validate_rework_tracking_response(&damaged_exception).is_err());

        let mut blocked_passed = valid.clone();
        blocked_passed["exceptions"] = json!([{
            "kind": "missing_regression", "identity": "retest-1", "message": "漏跑相关回归"
        }]);
        assert!(validate_rework_tracking_response(&blocked_passed).is_err());

        let mut stale_pass = valid.clone();
        stale_pass["items"][0]["versions"]
            .as_array_mut()
            .expect("versions")
            .push(json!({
                "id": "version-2",
                "versionNumber": 2,
                "previousVersionId": "version-1",
                "owner": "owner-1",
                "artifactRef": "synthetic://artifacts/version-2.zip",
                "evidenceRefs": ["synthetic://evidence/version-2.log"],
                "submittedAt": "2026-12-21T04:00:00Z"
            }));
        stale_pass["items"][0]["versionCount"] = json!(2);
        stale_pass["items"][0]["latestVersionId"] = json!("version-2");
        stale_pass["items"][0]["latestVersionNumber"] = json!(2);
        stale_pass["counts"]["versions"] = json!(2);
        assert!(validate_rework_tracking_response(&stale_pass).is_err());

        // Recheck unused helper path for blocked item shape: mark item unknown/blocked.
        let mut blocked = valid.clone();
        blocked["items"][0]["blocked"] = json!(true);
        blocked["items"][0]["status"] = json!("unknown");
        blocked["items"][0]["statusLabel"] = json!("未知（数据不可信，不判通过）");
        blocked["items"][0]["recoveryStatus"] = json!("unknown");
        blocked["items"][0]["recoveryLabel"] = json!("未知（数据不可信）");
        blocked["items"][0]["passed"] = json!(false);
        blocked["counts"]["passed"] = json!(0);
        blocked["counts"]["unknown"] = json!(1);
        blocked["finalResult"]["verdict"] = json!("unknown");
        blocked["finalResult"]["verdictLabel"] = json!("未知（数据不可信，不判通过）");
        blocked["finalResult"]["numerator"] = json!(0);
        blocked["finalResult"]["blocked"] = json!(true);
        blocked["exceptions"] = json!([{
            "kind": "missing_regression", "identity": "retest-1", "message": "漏跑相关回归"
        }]);
        validate_rework_tracking_response(&blocked).expect("blocked fail-closed view");
    }

    #[test]
    fn sha256_matches_known_vectors() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn canonical_standard_hash_is_stable() {
        let sha = compute_standard_sha256(
            "std-1",
            "project-hq",
            "goal-1",
            1,
            None,
            None,
            "原始验收标准",
            "在原目标下返工",
            &["c1".to_owned(), "c2".to_owned()],
        );
        assert_eq!(sha.len(), 64);
        let changed = compute_standard_sha256(
            "std-1",
            "project-hq",
            "goal-1",
            1,
            None,
            None,
            "原始验收标准",
            "被改写",
            &["c1".to_owned(), "c2".to_owned()],
        );
        assert_ne!(sha, changed);
    }
}
