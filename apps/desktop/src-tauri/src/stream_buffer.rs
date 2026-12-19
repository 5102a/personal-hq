//! Bounded per-channel event/log buffering and SSE resume state.
//!
//! The buffer enforces both an entry limit and a byte limit. If a push would
//! exceed either bound, the oldest entries are evicted and an explicit
//! [`StreamGap`] is recorded/emitted so callers never silently observe a hole
//! in the sequence. Callers can resume using `last_continuous_seq`/`afterSeq`
//! (or `Last-Event-ID` for Trace SSE).

use crate::sanitize::{sanitize_json, sanitize_text};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::VecDeque;

/// Default per-channel entry bound from ARCHITECTURE.md §3.3.
pub const DEFAULT_MAX_ITEMS: usize = 2_000;
/// Default per-channel byte bound from ARCHITECTURE.md §3.3.
pub const DEFAULT_MAX_BYTES: usize = 4 * 1024 * 1024;

/// A structured event retained in a bounded buffer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BufferedEvent {
    pub seq: u64,
    pub event: String,
    pub data: Value,
}

impl BufferedEvent {
    /// Construct a sanitized event. `seq` is the authoritative monotonic cursor.
    pub fn new(seq: u64, event: impl Into<String>, data: Value) -> Self {
        Self {
            seq,
            event: sanitize_text(&event.into()),
            data: sanitize_json(&data),
        }
    }

    fn retained_bytes(&self) -> usize {
        self.event.len()
            + serde_json::to_vec(&self.data)
                .map(|bytes| bytes.len())
                .unwrap_or(0)
    }
}

/// An explicit marker describing a bounded-buffer gap.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamGap {
    /// Kind is always `"stream_gap"` for easy matching by the renderer.
    pub kind: String,
    /// First sequence that was evicted/dropped in this gap range.
    pub from_seq: Option<u64>,
    /// Last sequence that was evicted or dropped before retained data resumed.
    pub to_seq: Option<u64>,
    /// Highest sequence that was contiguous before the gap.
    pub last_continuous_seq: Option<u64>,
    /// Latest sequence observed by the producer when the gap was detected.
    pub observed_seq: Option<u64>,
    /// Cursor the client should request when resynchronizing.
    pub resume_after_seq: Option<u64>,
    /// Human-readable resynchronization guidance (never contains secrets).
    pub reason: String,
}

impl StreamGap {
    pub fn new(
        from_seq: Option<u64>,
        to_seq: Option<u64>,
        last_continuous_seq: Option<u64>,
        observed_seq: Option<u64>,
        reason: impl Into<String>,
    ) -> Self {
        Self {
            kind: "stream_gap".to_string(),
            from_seq,
            to_seq,
            last_continuous_seq,
            observed_seq,
            resume_after_seq: last_continuous_seq.or(observed_seq),
            reason: sanitize_text(&reason.into()),
        }
    }
}

/// Configuration for a `BoundedStreamBuffer`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BufferConfig {
    pub max_items: usize,
    pub max_bytes: usize,
}

impl Default for BufferConfig {
    fn default() -> Self {
        Self {
            max_items: DEFAULT_MAX_ITEMS,
            max_bytes: DEFAULT_MAX_BYTES,
        }
    }
}

impl BufferConfig {
    pub fn new(max_items: usize, max_bytes: usize) -> Self {
        Self {
            max_items: max_items.max(1),
            max_bytes: max_bytes.max(1),
        }
    }
}

/// Result of pushing one event into the bounded buffer.
#[derive(Debug, Clone, PartialEq)]
pub enum PushOutcome {
    Accepted,
    /// One or more older entries were evicted to make room; the included gap
    /// must be emitted to subscribers before/along with the remaining entries.
    Gap(StreamGap),
    /// The incoming event itself exceeds the byte budget and cannot be stored;
    /// the gap reflects the unretained sequence so the caller can treat it as
    /// explicitly unknown and resync.
    Rejected(StreamGap),
}

/// Bounded ring buffer for a single stream/channel.
#[derive(Debug, Clone)]
pub struct BoundedStreamBuffer {
    config: BufferConfig,
    events: VecDeque<BufferedEvent>,
    bytes: usize,
    last_seq: Option<u64>,
    dropped_from: Option<u64>,
    dropped_to: Option<u64>,
    last_gap: Option<StreamGap>,
}

impl BoundedStreamBuffer {
    pub fn new(config: BufferConfig) -> Self {
        Self {
            config,
            events: VecDeque::new(),
            bytes: 0,
            last_seq: None,
            dropped_from: None,
            dropped_to: None,
            last_gap: None,
        }
    }

    pub fn config(&self) -> BufferConfig {
        self.config
    }

    pub fn len(&self) -> usize {
        self.events.len()
    }

    pub fn is_empty(&self) -> bool {
        self.events.is_empty()
    }

    pub fn bytes(&self) -> usize {
        self.bytes
    }

    pub fn last_seq(&self) -> Option<u64> {
        self.last_seq
    }

    pub fn last_gap(&self) -> Option<&StreamGap> {
        self.last_gap.as_ref()
    }

    pub fn events(&self) -> impl Iterator<Item = &BufferedEvent> {
        self.events.iter()
    }

    /// Return retained events newer than `after_seq`, applying the same
    /// half-open cursor semantics as SF's `afterSeq` query parameter.
    pub fn after(&self, after_seq: u64) -> Vec<BufferedEvent> {
        self.events
            .iter()
            .filter(|event| event.seq > after_seq)
            .cloned()
            .collect()
    }

    /// Drop all retained events and reset byte accounting, gap history and the
    /// last-observed cursor. A caller that wants to resync should normally pass
    /// a fresh cursor to `after`/the next subscription instead of reusing this
    /// buffer's old state.
    pub fn clear(&mut self) {
        self.events.clear();
        self.bytes = 0;
        self.last_seq = None;
        self.dropped_from = None;
        self.dropped_to = None;
        self.last_gap = None;
    }

    /// Seed the monotonic cursor before attaching to a resumed stream so the
    /// first event after `afterSeq` is treated as contiguous rather than a gap.
    pub fn seed_cursor(&mut self, seq: u64) {
        if self.last_seq.map_or(true, |last| seq > last) {
            self.last_seq = Some(seq);
        }
    }

    /// Push one event. The event is sanitized again at this boundary so a
    /// caller cannot bypass redaction by constructing public struct fields
    /// directly. Duplicate/out-of-order events are suppressed; sequence jumps
    /// and byte/item eviction both produce an explicit [`StreamGap`].
    pub fn push(&mut self, event: BufferedEvent) -> PushOutcome {
        let event = BufferedEvent::new(event.seq, event.event, event.data);
        let retained = event.retained_bytes();
        let previous_last = self.last_seq;

        if previous_last.is_some_and(|last| event.seq <= last) {
            // Duplicate/out-of-order deliveries are intentionally suppressed
            // without advancing the cursor or creating false gaps.
            return PushOutcome::Accepted;
        }

        let sequence_jump = previous_last.and_then(|last| {
            if event.seq > last.saturating_add(1) {
                Some(last.saturating_add(1))
            } else {
                None
            }
        });

        if retained > self.config.max_bytes {
            let gap_from = previous_last
                .map(|last| last.saturating_add(1))
                .unwrap_or(event.seq);
            let gap_to = event.seq.max(gap_from);
            self.last_seq = Some(event.seq);
            self.dropped_from = Some(
                self.dropped_from
                    .map_or(gap_from, |current| current.min(gap_from)),
            );
            self.dropped_to = Some(
                self.dropped_to
                    .map_or(gap_to, |current| current.max(gap_to)),
            );
            let mut gap = StreamGap::new(
                Some(gap_from),
                Some(gap_to),
                previous_last,
                self.last_seq,
                "event exceeds bounded buffer byte limit; resync from resume_after_seq",
            );
            gap.resume_after_seq =
                Some(previous_last.unwrap_or_else(|| event.seq.saturating_sub(1)));
            self.last_gap = Some(gap.clone());
            return PushOutcome::Rejected(gap);
        }

        let mut gap_from = sequence_jump;
        let mut gap_to = gap_from.map(|_| event.seq.saturating_sub(1));
        let mut last_continuous_seq = previous_last;

        let mut evicted_from = None;
        let mut evicted_to = None;
        while self.events.len() >= self.config.max_items
            || self.bytes.saturating_add(retained) > self.config.max_bytes
        {
            if let Some(old) = self.events.pop_front() {
                self.bytes = self.bytes.saturating_sub(old.retained_bytes());
                evicted_from.get_or_insert(old.seq);
                evicted_to = Some(old.seq);
            } else {
                break;
            }
        }

        if let Some(from) = evicted_from {
            // The oldest evicted entry is the earliest cursor that can no
            // longer be served from memory.
            let eviction_window_end = evicted_to.unwrap_or(from);
            if sequence_jump.is_some() {
                // The evicted prefix and the jumped-over suffix are adjacent
                // (the jump starts at previous_last + 1), so report one merged
                // unavailable range and resume before the oldest lost event.
                gap_from = Some(sequence_jump.unwrap_or(from).min(from));
                gap_to = Some(event.seq.saturating_sub(1));
                last_continuous_seq = Some(from.saturating_sub(1));
            } else {
                gap_from = Some(gap_from.map_or(from, |existing| existing.min(from)));
                gap_to = Some(eviction_window_end);
                last_continuous_seq = Some(from.saturating_sub(1));
            }
        }

        self.events.push_back(event);
        self.bytes = self.bytes.saturating_add(retained);
        let event_seq = self.events.back().map(|item| item.seq);
        self.last_seq = event_seq;

        if let (Some(from), Some(to)) = (gap_from, gap_to) {
            let resume_after = last_continuous_seq.or(Some(from.saturating_sub(1)));
            let gap = StreamGap::new(
                Some(from),
                Some(to),
                resume_after,
                self.last_seq,
                if evicted_from.is_some() {
                    "bounded buffer evicted oldest events; resync from resume_after_seq"
                } else {
                    "stream sequence gap detected; resync from resume_after_seq"
                },
            );
            self.dropped_from = Some(self.dropped_from.map_or(from, |current| current.min(from)));
            self.dropped_to = Some(self.dropped_to.map_or(to, |current| current.max(to)));
            self.last_gap = Some(gap.clone());
            return PushOutcome::Gap(gap);
        }
        PushOutcome::Accepted
    }

    /// Drain the current gap marker, if any, for emission to subscribers.
    pub fn take_gap(&mut self) -> Option<StreamGap> {
        self.last_gap.take()
    }

    pub fn dropped_range(&self) -> Option<(u64, u64)> {
        Some((self.dropped_from?, self.dropped_to?))
    }
}

/// Maximum bytes retained for one SSE line.
pub const DEFAULT_SSE_MAX_LINE_BYTES: usize = 64 * 1024;
/// Maximum bytes retained for one assembled SSE event.
pub const DEFAULT_SSE_MAX_EVENT_BYTES: usize = 1024 * 1024;

/// Byte-level SSE parser errors surfaced by the SF client.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SseParseError {
    TooLarge,
    InvalidUtf8,
}

/// Incremental Server-Sent Events parser. It handles arbitrary TCP/HTTP chunk
/// boundaries, LF/CRLF lines, comments/heartbeats and multiline `data:` fields.
///
/// All limits are expressed in bytes and account for the raw text before
/// UTF-8 decoding, so a malicious peer cannot grow memory without bound or
/// split a multi-byte code point across chunks. Oversized input is signalled
/// through [`SseParser::feed_bytes`] as an error rather than silently dropping
/// buffered bytes.
#[derive(Debug)]
pub struct SseParser {
    pending: Vec<u8>,
    event: Option<Vec<u8>>,
    data: Vec<Vec<u8>>,
    id: Option<Vec<u8>>,
    event_bytes: usize,
    max_line_bytes: usize,
    max_event_bytes: usize,
    failed: Option<SseParseError>,
    skip_lf: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseEvent {
    pub id: Option<String>,
    pub event: String,
    pub data: String,
}

impl Default for SseParser {
    fn default() -> Self {
        Self::with_limits(DEFAULT_SSE_MAX_LINE_BYTES, DEFAULT_SSE_MAX_EVENT_BYTES)
    }
}

impl SseParser {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_limits(max_line_bytes: usize, max_event_bytes: usize) -> Self {
        Self {
            pending: Vec::new(),
            event: None,
            data: Vec::new(),
            id: None,
            event_bytes: 0,
            max_line_bytes: max_line_bytes.max(1),
            max_event_bytes: max_event_bytes.max(1),
            failed: None,
            skip_lf: false,
        }
    }

    /// Feed one UTF-8 chunk. This compatibility wrapper delegates to the
    /// byte-level parser; callers on a socket should prefer [`Self::feed_bytes`]
    /// so multi-byte characters may be split across transport chunks.
    pub fn feed(&mut self, chunk: &str, out: &mut Vec<SseEvent>) {
        let _ = self.feed_bytes(chunk.as_bytes(), out);
    }

    /// Feed arbitrary bytes and append all completed SSE events.
    ///
    /// Returns `Err` once a line or event exceeds its configured limit. After
    /// an error the parser is permanently failed and retains no payload.
    pub fn feed_bytes(
        &mut self,
        chunk: &[u8],
        out: &mut Vec<SseEvent>,
    ) -> Result<(), SseParseError> {
        if let Some(err) = self.failed {
            return Err(err);
        }
        let mut index = 0usize;
        if self.skip_lf && !chunk.is_empty() {
            self.skip_lf = false;
            if chunk.first() == Some(&b'\n') {
                index = 1;
            }
        }
        while index < chunk.len() {
            let byte = chunk[index];
            if byte == b'\n' {
                let line = std::mem::take(&mut self.pending);
                self.process_line(&line, out)?;
                index += 1;
            } else if byte == b'\r' {
                let line = std::mem::take(&mut self.pending);
                self.process_line(&line, out)?;
                if chunk.get(index + 1) == Some(&b'\n') {
                    index += 2;
                } else {
                    index += 1;
                    if index == chunk.len() {
                        self.skip_lf = true;
                    }
                }
            } else {
                let end = chunk[index..]
                    .iter()
                    .position(|candidate| *candidate == b'\n' || *candidate == b'\r')
                    .map_or(chunk.len(), |position| index + position);
                let segment = &chunk[index..end];
                if self.pending.len().saturating_add(segment.len()) > self.max_line_bytes {
                    self.reset_payload();
                    self.failed = Some(SseParseError::TooLarge);
                    return Err(SseParseError::TooLarge);
                }
                self.pending.extend_from_slice(segment);
                index = end;
            }
        }
        Ok(())
    }

    fn process_line(&mut self, line: &[u8], out: &mut Vec<SseEvent>) -> Result<(), SseParseError> {
        if line.is_empty() {
            return self.emit(out);
        }
        if line.starts_with(b":") {
            // Comment / heartbeat; intentionally ignored.
            return Ok(());
        }
        let (field, value) = match line.iter().position(|candidate| *candidate == b':') {
            Some(index) => {
                let value = &line[index + 1..];
                (&line[..index], value.strip_prefix(b" ").unwrap_or(value))
            }
            None => (line, &b""[..]),
        };
        match field {
            b"event" => {
                let decoded = match std::str::from_utf8(value) {
                    Ok(decoded) => decoded.to_string(),
                    Err(_) => {
                        self.reset_payload();
                        self.failed = Some(SseParseError::InvalidUtf8);
                        return Err(SseParseError::InvalidUtf8);
                    }
                };
                if self.event_bytes.saturating_add(value.len() + 1) > self.max_event_bytes {
                    self.reset_payload();
                    self.failed = Some(SseParseError::TooLarge);
                    return Err(SseParseError::TooLarge);
                }
                self.event_bytes = self.event_bytes.saturating_add(value.len() + 1);
                self.event = Some(decoded.into_bytes());
            }
            b"data" => {
                let added = value.len().saturating_add(1);
                if self.event_bytes.saturating_add(added) > self.max_event_bytes {
                    self.reset_payload();
                    self.failed = Some(SseParseError::TooLarge);
                    return Err(SseParseError::TooLarge);
                }
                self.event_bytes = self.event_bytes.saturating_add(added);
                self.data.push(value.to_vec());
            }
            b"id" => {
                let decoded = match std::str::from_utf8(value) {
                    Ok(decoded) => decoded.to_string(),
                    Err(_) => {
                        self.reset_payload();
                        self.failed = Some(SseParseError::InvalidUtf8);
                        return Err(SseParseError::InvalidUtf8);
                    }
                };
                if self.event_bytes.saturating_add(value.len() + 1) > self.max_event_bytes {
                    self.reset_payload();
                    self.failed = Some(SseParseError::TooLarge);
                    return Err(SseParseError::TooLarge);
                }
                self.event_bytes = self.event_bytes.saturating_add(value.len() + 1);
                self.id = Some(decoded.into_bytes());
            }
            _ => {}
        }
        Ok(())
    }

    fn emit(&mut self, out: &mut Vec<SseEvent>) -> Result<(), SseParseError> {
        if self.data.is_empty() {
            // Per WHATWG SSE, blocks without any `data:` field do not dispatch
            // an event; clear pending field state cleanly.
            self.event = None;
            self.id = None;
            self.event_bytes = 0;
            return Ok(());
        }
        let mut data = Vec::with_capacity(self.data.len());
        for bytes in &self.data {
            match std::str::from_utf8(bytes) {
                Ok(text) => data.push(text.to_string()),
                Err(_) => {
                    self.reset_payload();
                    self.failed = Some(SseParseError::InvalidUtf8);
                    return Err(SseParseError::InvalidUtf8);
                }
            }
        }
        let id = self
            .id
            .take()
            .and_then(|bytes| String::from_utf8(bytes).ok());
        let event = self
            .event
            .take()
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .unwrap_or_else(|| "message".to_string());
        let data = data.join("\n");
        self.data.clear();
        self.event_bytes = 0;
        out.push(SseEvent { id, event, data });
        Ok(())
    }

    fn reset_payload(&mut self) {
        self.pending.clear();
        self.event = None;
        self.data.clear();
        self.id = None;
        self.event_bytes = 0;
    }

    /// Flush any pending final event when the server closes without a trailing
    /// blank line. Streams should normally end with a blank line; this keeps
    /// shutdown deterministic without inventing data. The pending line is
    /// still bounded by `max_line_bytes`; invalid/oversized payloads are
    /// returned as an error instead of being silently truncated.
    pub fn finish(&mut self, out: &mut Vec<SseEvent>) {
        let _ = self.finish_checked(out);
    }

    /// Flush the final unterminated line/event, surfacing oversized or invalid
    /// UTF-8 payloads instead of silently truncating them.
    pub fn finish_checked(&mut self, out: &mut Vec<SseEvent>) -> Result<(), SseParseError> {
        if let Some(err) = self.failed {
            return Err(err);
        }
        if !self.pending.is_empty() {
            let pending = std::mem::take(&mut self.pending);
            if pending.len() <= self.max_line_bytes {
                self.process_line(&pending, out)?;
            }
        }
        self.emit(out)
    }
}

/// Kind of SF SSE stream; the resume parameter rules differ.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SseKind {
    Trace,
    Session,
}

/// Build the exact resume query pairs required by SF. For Trace, the caller
/// also sends `Last-Event-ID`; for Session, `afterSeq` is mandatory because SF
/// ignores `Last-Event-ID` on that route.
pub fn resume_query_pairs(kind: SseKind, after_seq: u64) -> Vec<(&'static str, u64)> {
    match kind {
        SseKind::Trace | SseKind::Session => vec![("afterSeq", after_seq)],
    }
}

/// Extract a numeric sequence from an SSE id or JSON payload. Returns `None`
/// for non-numeric ids (e.g. coverage markers) rather than guessing.
pub fn parse_sequence(id: Option<&str>, data: &Value) -> Option<u64> {
    if let Some(id) = id {
        if let Ok(seq) = id.trim().parse::<u64>() {
            return Some(seq);
        }
    }
    data.get("seq").and_then(Value::as_u64)
}

/// Deduplicating cursor used by both Trace and Session SSE readers.
#[derive(Debug, Default, Clone, Copy)]
pub struct SeqCursor {
    last_seq: Option<u64>,
}

impl SeqCursor {
    pub fn new(last_seq: Option<u64>) -> Self {
        Self { last_seq }
    }

    /// Returns true when the event is newer than the cursor and advances it.
    /// Events with the same or lower seq are duplicates/replays and are ignored.
    pub fn accept(&mut self, seq: u64) -> bool {
        if self.last_seq.is_some_and(|last| seq <= last) {
            return false;
        }
        self.last_seq = Some(seq);
        true
    }

    pub fn last_seq(&self) -> Option<u64> {
        self.last_seq
    }
}

/// Parse SF's session/trace event `data` JSON and sanitize it before exposing.
pub fn decode_event_data(data: &str) -> Value {
    match serde_json::from_str::<Value>(data) {
        Ok(value) => sanitize_json(&value),
        Err(_) => Value::String(sanitize_text(data)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ev(seq: u64) -> BufferedEvent {
        BufferedEvent::new(seq, "agent.output", json!({"seq": seq, "text": "ok"}))
    }

    #[test]
    fn buffer_evicts_oldest_at_item_limit_and_emits_sequential_gaps() {
        let mut buffer = BoundedStreamBuffer::new(BufferConfig::new(2, 1024 * 1024));
        assert_eq!(buffer.push(ev(1)), PushOutcome::Accepted);
        assert_eq!(buffer.push(ev(2)), PushOutcome::Accepted);
        let gap = match buffer.push(ev(3)) {
            PushOutcome::Gap(gap) => gap,
            other => panic!("expected gap, got {other:?}"),
        };
        assert_eq!(gap.kind, "stream_gap");
        assert_eq!(gap.from_seq, Some(1));
        assert_eq!(gap.to_seq, Some(1));
        assert_eq!(gap.last_continuous_seq, Some(0));
        assert_eq!(gap.observed_seq, Some(3));
        assert_eq!(buffer.len(), 2);
        assert_eq!(
            buffer.events().map(|e| e.seq).collect::<Vec<_>>(),
            vec![2, 3]
        );

        let gap2 = match buffer.push(ev(4)) {
            PushOutcome::Gap(gap) => gap,
            other => panic!("expected gap, got {other:?}"),
        };
        assert_eq!(gap2.from_seq, Some(2));
        assert_eq!(buffer.dropped_range(), Some((1, 2)));
    }

    #[test]
    fn buffer_evicts_at_byte_limit_and_rejects_oversized_events() {
        let mut buffer = BoundedStreamBuffer::new(BufferConfig::new(100, 70));
        assert_eq!(buffer.push(ev(1)), PushOutcome::Accepted);
        assert_eq!(buffer.push(ev(2)), PushOutcome::Accepted);
        assert!(matches!(buffer.push(ev(3)), PushOutcome::Gap(_)));
        assert!(buffer.bytes() <= 70);

        let oversized = BufferedEvent::new(4, "agent.output", json!({"x": "y".repeat(500)}));
        let rejected = buffer.push(oversized);
        assert!(matches!(rejected, PushOutcome::Rejected(_)));
        assert!(buffer.last_gap().is_some());
    }

    #[test]
    fn buffer_deduplicates_and_filters_after_seq() {
        let mut buffer = BoundedStreamBuffer::new(BufferConfig::new(10, 4096));
        assert_eq!(buffer.push(ev(1)), PushOutcome::Accepted);
        assert_eq!(buffer.push(ev(2)), PushOutcome::Accepted);
        assert_eq!(buffer.push(ev(2)), PushOutcome::Accepted);
        assert_eq!(buffer.len(), 2);
        let after = buffer.after(1);
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].seq, 2);
        assert!(buffer.after(2).is_empty());
    }

    #[test]
    fn buffer_clear_releases_memory_and_resets_bytes() {
        let mut buffer = BoundedStreamBuffer::new(BufferConfig::new(10, 4096));
        buffer.push(ev(1));
        assert!(buffer.bytes() > 0);
        buffer.clear();
        assert!(buffer.is_empty());
        assert_eq!(buffer.bytes(), 0);
    }

    #[test]
    fn sse_parser_handles_chunk_boundaries_multiline_comment_and_crlf() {
        let mut parser = SseParser::new();
        let mut events = Vec::new();
        parser.feed(
            ": heartbeat\r\nid: 1\r\nevent: trace\r\ndata: {\"",
            &mut events,
        );
        parser.feed(
            "seq\":1}\r\n\r\nid: 2\nevent: coverage\ndata: {",
            &mut events,
        );
        parser.feed("\"seq\":2}\n\n", &mut events);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].id.as_deref(), Some("1"));
        assert_eq!(events[0].event, "trace");
        assert_eq!(events[0].data, "{\"seq\":1}");
        assert_eq!(events[1].event, "coverage");
    }

    #[test]
    fn sse_parser_handles_multiline_data_and_finish() {
        let mut parser = SseParser::new();
        let mut events = Vec::new();
        parser.feed(
            "id: 7\nevent: agent.output\ndata: line1\ndata: line2\n\n",
            &mut events,
        );
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data, "line1\nline2");

        let mut partial = SseParser::new();
        let mut final_events = Vec::new();
        partial.feed("event: trace\ndata: {\"seq\":9}", &mut final_events);
        assert!(final_events.is_empty());
        partial.finish(&mut final_events);
        assert_eq!(final_events.len(), 1);
    }

    #[test]
    fn cursor_and_resume_query_follow_trace_and_session_rules() {
        let mut cursor = SeqCursor::new(None);
        assert!(cursor.accept(1));
        assert!(!cursor.accept(1));
        assert!(cursor.accept(2));
        assert_eq!(cursor.last_seq(), Some(2));
        assert_eq!(resume_query_pairs(SseKind::Trace, 2), vec![("afterSeq", 2)]);
        assert_eq!(
            resume_query_pairs(SseKind::Session, 2),
            vec![("afterSeq", 2)]
        );
        assert_eq!(parse_sequence(Some("12"), &json!({})), Some(12));
        assert_eq!(parse_sequence(None, &json!({"seq": 13})), Some(13));
        assert_eq!(parse_sequence(Some("coverage"), &json!({})), None);
    }

    #[test]
    fn decode_event_data_sanitizes_secrets() {
        let value = decode_event_data(
            r#"{"seq":1,"sessionId":"sess-7","token":"secret-value","path":"C:\\Users\\alice\\x"}"#,
        );
        let text = value.to_string();
        assert_eq!(value["sessionId"], "sess-7");
        assert!(!text.contains("secret-value"));
        assert!(!text.contains("alice"));
    }

    #[test]
    fn sse_parser_ignores_metadata_only_blocks_without_data() {
        let mut parser = SseParser::new();
        let mut events = Vec::new();
        parser
            .feed_bytes(
                b"id: 1\nevent: heartbeat\n\nid: 2\nevent: trace\ndata: {\"seq\":2}\n\n",
                &mut events,
            )
            .unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].id.as_deref(), Some("2"));
        assert_eq!(events[0].event, "trace");
    }
}
