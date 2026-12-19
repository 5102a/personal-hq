use personal_hq_desktop_lib::stream_buffer::{
    decode_event_data, parse_sequence, resume_query_pairs, BoundedStreamBuffer, BufferConfig,
    BufferedEvent, PushOutcome, SeqCursor, SseKind, SseParseError, SseParser, StreamGap,
};
use serde_json::json;

fn event(seq: u64, payload: &str) -> BufferedEvent {
    BufferedEvent::new(seq, "trace", json!({"seq": seq, "text": payload}))
}

#[test]
fn bounded_buffer_emits_item_and_byte_gaps_and_rejects_oversized_events() {
    let mut item_buffer = BoundedStreamBuffer::new(BufferConfig::new(2, 4096));
    assert_eq!(item_buffer.push(event(1, "a")), PushOutcome::Accepted);
    assert_eq!(item_buffer.push(event(2, "b")), PushOutcome::Accepted);
    let gap = match item_buffer.push(event(3, "c")) {
        PushOutcome::Gap(gap) => gap,
        other => panic!("expected item gap, got {other:?}"),
    };
    assert_eq!(gap.kind, "stream_gap");
    assert_eq!((gap.from_seq, gap.to_seq), (Some(1), Some(1)));
    assert_eq!(gap.last_continuous_seq, Some(0));
    assert_eq!(gap.observed_seq, Some(3));
    assert_eq!(gap.resume_after_seq, Some(0));
    assert_eq!(item_buffer.len(), 2);
    assert!(item_buffer.bytes() <= 4096);
    assert_eq!(
        item_buffer
            .after(2)
            .iter()
            .map(|e| e.seq)
            .collect::<Vec<_>>(),
        vec![3]
    );

    let mut byte_buffer = BoundedStreamBuffer::new(BufferConfig::new(100, 80));
    assert_eq!(
        byte_buffer.push(event(1, "1234567890")),
        PushOutcome::Accepted
    );
    assert_eq!(
        byte_buffer.push(event(2, "1234567890")),
        PushOutcome::Accepted
    );
    assert!(matches!(
        byte_buffer.push(event(3, "1234567890")),
        PushOutcome::Gap(_)
    ));
    assert!(byte_buffer.bytes() <= 80);
    let oversized = BufferedEvent::new(4, "trace", json!({"text": "x".repeat(500)}));
    let rejected = byte_buffer.push(oversized);
    let PushOutcome::Rejected(gap) = rejected else {
        panic!("oversized event should be rejected");
    };
    assert_eq!(gap.from_seq, Some(4));
    assert_eq!(gap.to_seq, Some(4));
    assert_eq!(gap.resume_after_seq, Some(3));
    assert!(gap.reason.contains("resync"));
}

#[test]
fn bounded_buffer_sequence_jump_duplicates_seed_clear_and_take_gap() {
    let mut buffer = BoundedStreamBuffer::new(BufferConfig::new(10, 4096));
    buffer.seed_cursor(10);
    assert_eq!(buffer.push(event(10, "dup")), PushOutcome::Accepted);
    assert_eq!(buffer.push(event(11, "next")), PushOutcome::Accepted);
    assert!(buffer.events().all(|ev| ev.seq > 10));

    let gap = match buffer.push(event(14, "jump")) {
        PushOutcome::Gap(gap) => gap,
        other => panic!("expected sequence gap, got {other:?}"),
    };
    assert_eq!((gap.from_seq, gap.to_seq), (Some(12), Some(13)));
    assert_eq!(gap.last_continuous_seq, Some(11));
    assert_eq!(gap.observed_seq, Some(14));
    assert_eq!(gap.resume_after_seq, Some(11));
    assert!(buffer.take_gap().is_some());
    assert!(buffer.take_gap().is_none());
    assert_eq!(buffer.dropped_range(), Some((12, 13)));
    assert_eq!(buffer.last_seq(), Some(14));

    buffer.clear();
    assert!(buffer.is_empty());
    assert_eq!(buffer.bytes(), 0);
    assert_eq!(buffer.last_seq(), None);
    assert_eq!(buffer.dropped_range(), None);
}

#[test]
fn sse_parser_handles_split_utf8_crlf_heartbeats_and_multiline_data() {
    let mut parser = SseParser::new();
    let mut out = Vec::new();
    let payload = "id: 1\r\nevent: trace\r\ndata: {\"seq\":1,\"text\":\"你好\"}\r\n\r\n";
    let bytes = payload.as_bytes();
    let split = bytes.iter().position(|b| *b >= 0x80).unwrap() + 1;
    parser.feed_bytes(&bytes[..split], &mut out).unwrap();
    assert!(out.is_empty());
    parser.feed_bytes(&bytes[split..], &mut out).unwrap();
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].id.as_deref(), Some("1"));
    assert!(out[0].data.contains("你好"));

    let mut events = Vec::new();
    parser
        .feed_bytes(
            b": heartbeat\r\n\r\nid: 2\r\ndata: line1\r\ndata: line2\r\n\r\n",
            &mut events,
        )
        .unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].id.as_deref(), Some("2"));
    assert_eq!(events[0].data, "line1\nline2");
    assert_eq!(parser.finish_checked(&mut events), Ok(()));
}

#[test]
fn sse_parser_rejects_oversized_lines_events_and_invalid_utf8() {
    let mut parser = SseParser::with_limits(16, 32);
    let mut out = Vec::new();
    assert_eq!(
        parser.feed_bytes(b"data: 01234567890123456789\n", &mut out),
        Err(SseParseError::TooLarge)
    );
    assert_eq!(
        parser.feed_bytes(b"more", &mut out),
        Err(SseParseError::TooLarge)
    );

    let mut event_parser = SseParser::with_limits(64, 16);
    let mut events = Vec::new();
    assert_eq!(
        event_parser.feed_bytes(b"data: 0123456789\ndata: abcdef\n", &mut events),
        Err(SseParseError::TooLarge)
    );

    let mut utf8_parser = SseParser::new();
    assert_eq!(
        utf8_parser.feed_bytes(b"id: \xff\n\n", &mut events),
        Err(SseParseError::InvalidUtf8)
    );
}

#[test]
fn resume_rules_force_session_after_seq_and_trace_sequence_parsing() {
    assert_eq!(resume_query_pairs(SseKind::Trace, 9), vec![("afterSeq", 9)]);
    assert_eq!(
        resume_query_pairs(SseKind::Session, 9),
        vec![("afterSeq", 9)]
    );
    assert_eq!(parse_sequence(Some("9"), &json!({})), Some(9));
    assert_eq!(parse_sequence(None, &json!({"seq": 10})), Some(10));
    assert_eq!(parse_sequence(Some("coverage"), &json!({})), None);

    let mut cursor = SeqCursor::new(Some(5));
    assert!(!cursor.accept(5));
    assert!(!cursor.accept(4));
    assert!(cursor.accept(6));
    assert!(!cursor.accept(6));
    assert_eq!(cursor.last_seq(), Some(6));

    let decoded =
        decode_event_data(r#"{"seq":7,"Authorization":"Bearer leak-me","path":"/home/alice/x"}"#);
    let text = decoded.to_string();
    assert!(!text.contains("leak-me"));
    assert!(!text.contains("alice"));
}

#[test]
fn stream_gap_serializes_with_explicit_range_and_never_contains_raw_secret() {
    let gap = StreamGap::new(
        Some(3),
        Some(7),
        Some(2),
        Some(8),
        "token=super-secret-value resync required",
    );
    let json = serde_json::to_string(&gap).unwrap();
    assert!(json.contains("\"kind\":\"stream_gap\""));
    assert!(json.contains("\"fromSeq\":3"));
    assert!(json.contains("\"toSeq\":7"));
    assert!(json.contains("\"resumeAfterSeq\":2"));
    assert!(!json.contains("super-secret-value"));
    assert!(json.contains("REDACTED"));
}
