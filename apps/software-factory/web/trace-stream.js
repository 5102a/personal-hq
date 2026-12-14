// A single run has two positions: highest observed and last contiguous sequence.
export class TraceHistory {
  bySeq = new Map();
  byId = new Map();
  contiguous = 0;
  high = 0;
  conflict = false;

  constructor(summary) {
    this.summary = summary;
    this.coverage = summary.coverage;
  }

  merge(events) {
    let changed = false;
    for (const event of events) {
      const { seq, eventId, runId, traceId, factoryId, projectId } = event;
      const s = this.summary;
      if (!Number.isSafeInteger(seq) || seq < 1 || !eventId ||
          runId !== s.runId || traceId !== s.traceId ||
          (factoryId != null && s.factoryId !== factoryId) ||
          (projectId != null && s.projectId !== projectId)) {
        throw new Error("Invalid trace scope or sequence");
      }
      const prior = this.bySeq.get(seq);
      if (prior || this.byId.has(eventId)) {
        if (prior?.eventId !== eventId || this.byId.get(eventId) !== seq ||
            JSON.stringify(prior) !== JSON.stringify(event)) this.conflict = true;
        continue;
      }
      this.bySeq.set(seq, event);
      this.byId.set(eventId, seq);
      this.high = Math.max(this.high, seq);
      changed = true;
    }
    while (this.bySeq.has(this.contiguous + 1)) this.contiguous++;
    return changed;
  }

  // A fixed historic hole must not trigger another reconnect on each coverage frame.
  // If the server later fills an older hole, the stream cursor may already be past it.
  recoveryKey() {
    const last = Math.max(this.high, this.coverage.lastSeq);
    return this.contiguous >= last ? "" : JSON.stringify([last, this.coverage.gaps]);
  }

  ordered() {
    return [...this.bySeq.values()].sort((a, b) => a.seq - b.seq);
  }
}

export async function consumeTraceStream(response, onFrame, onBytes) {
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
    throw new Error("Expected event stream");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      onBytes();
      text += decoder.decode(value, { stream: true });
      const blocks = text.split(/\r?\n\r?\n/);
      text = blocks.pop();
      for (const block of blocks) {
        const lines = block.split(/\r?\n/);
        const type = lines.find(l => l.startsWith("event:"))?.slice(6).trim();
        if (type === "error") throw new Error("Trace stream failed");
        if (type !== "trace" && type !== "coverage") continue;
        const json = lines.filter(l => l.startsWith("data:")).map(l => l.slice(5)).join("\n");
        onFrame(type, JSON.parse(json));
      }
    }
  } finally {
    reader.releaseLock();
  }
}

// Preserve wall-clock distance. Group close calls for keyboard and pointer access.
export function traceLanes(events) {
  const start = Date.parse(events[0]?.ts) || 0;
  let end = start;
  for (const e of events) end = Math.max(end, Date.parse(e.ts) || start);
  const duration = end - start;
  const lanes = new Map();
  for (const item of events) {
    const actor = item.providerId || item.role || item.tool || item.source;
    if (!lanes.has(actor)) lanes.set(actor, { actor, groups: [] });
    const groups = lanes.get(actor).groups;
    const delta = Math.max(0, (Date.parse(item.ts) || start) - start);
    const at = duration ? delta / duration : 0;
    const prev = groups.at(-1);
    if (prev && Math.abs(at - prev.at) < 0.085) prev.items.push(item);
    else groups.push({ at, items: [item] });
  }
  return { lanes: [...lanes.values()], start, duration };
}

export const abnormal = e => ["failed", "rejected", "blocked", "rolled_back", "stale"].includes(e.status) ||
  /timeout|timed_out/.test(`${e.type} ${e.reason}`);

export function retryIndex(events, cursor) {
  const next = events.findIndex((e, i) => i > cursor && e.previousSpanId);
  return next < 0 ? events.findIndex(e => e.previousSpanId) : next;
}

export function followSpan(spans, status) {
  const current = spans.filter(s => !s.superseded).sort((a, b) => b.seq - a.seq);
  const attention = current.find(s => ["approval", "wait"].includes(s.kind) &&
    ["waiting", "blocked", "review"].includes(s.status));
  const running = current.find(s => ["agent", "tool", "check", "decision"].includes(s.kind) && s.status === "running");
  if (status === "waiting" || status === "blocked") {
    if (attention) return attention;
  }
  if (status === "running" && running) return running;
  return attention || current.find(s => s.kind !== "run" && s.kind !== "stage" &&
      (["running", "review"].includes(s.status) || s.evidenceRefs?.length || abnormal(s))) ||
    current.find(s => s.kind !== "run") || current[0];
}

// Only the live surface can use current process and pending-receipt information.
export function applyLiveHealth(projection, coverage, follow) {
  if (!follow) return projection;
  if (coverage.issues.includes("receipt_mismatch")) {
    return { ...projection, status: "unknown", local: "unknown", delivery: "unknown", live: "unknown" };
  }
  const pending = coverage.issues.includes("business_pending");
  const unconfirmed = coverage.liveness === "unconfirmed";
  return {
    ...projection,
    ...(pending ? { delivery: "unknown", live: "unknown" } : {}),
    ...(unconfirmed ? { status: "unknown" } : {}),
  };
}

// Handle range keys once. Let modified shortcuts and unrelated controls use browser defaults.
export function handleTraceKey(event, cursor, length, seek) {
  if (!length || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  let index;
  switch (event.key) {
    case "ArrowLeft":
    case "ArrowDown": index = cursor - 1; break;
    case "ArrowRight":
    case "ArrowUp": index = cursor + 1; break;
    case "Home": index = 0; break;
    case "End": index = length - 1; break;
    default: return;
  }
  event.preventDefault();
  if (!event.repeat) seek(Math.max(0, Math.min(length - 1, index)));
}
