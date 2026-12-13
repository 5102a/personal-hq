import fs from "node:fs";
import path from "node:path";
import type { FactoryEvent, FactoryEventType } from "../types.js";

export interface EventSubscriptionFilter {
  factoryId?: string;
  sessionId?: string;
  types?: FactoryEventType[];
}

export type FactoryEventListener = (event: FactoryEvent) => void;

interface Subscription {
  filter: EventSubscriptionFilter;
  listener: FactoryEventListener;
}

export function getEventsFilePath(runDir: string): string {
  return path.join(runDir, "events.jsonl");
}

export function readSessionEvents(runDir: string, afterSeq = 0): FactoryEvent[] {
  const filePath = getEventsFilePath(runDir);
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const events: FactoryEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as FactoryEvent;
      if (typeof parsed.seq === "number" && parsed.seq > afterSeq) {
        events.push(parsed);
      }
    } catch {
      // Ignore malformed trailing lines
    }
  }
  return events;
}

export function getLastEventSeq(runDir: string): number {
  const existing = readSessionEvents(runDir, 0);
  if (existing.length === 0) return 0;
  return existing[existing.length - 1]!.seq;
}

export class FactoryEventBus {
  private globalSeq = 0;
  private readonly sessionSeqs = new Map<string, number>();
  private readonly subscribers = new Set<Subscription>();

  subscribe(filter: EventSubscriptionFilter, listener: FactoryEventListener): () => void {
    const sub: Subscription = { filter, listener };
    this.subscribers.add(sub);
    return () => {
      this.subscribers.delete(sub);
    };
  }

  emit(input: {
    factoryId: string;
    sessionId?: string;
    runDir?: string;
    type: FactoryEventType;
    payload?: Record<string, unknown>;
  }): FactoryEvent {
    let seq: number;
    if (input.sessionId) {
      let prev = this.sessionSeqs.get(input.sessionId);
      if (prev === undefined && input.runDir) {
        prev = getLastEventSeq(input.runDir);
      }
      seq = (prev ?? 0) + 1;
      this.sessionSeqs.set(input.sessionId, seq);
    } else {
      this.globalSeq += 1;
      seq = this.globalSeq;
    }

    const event: FactoryEvent = {
      seq,
      ts: new Date().toISOString(),
      factoryId: input.factoryId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      type: input.type,
      payload: input.payload ?? {},
    };

    if (input.runDir) {
      fs.mkdirSync(input.runDir, { recursive: true });
      fs.appendFileSync(getEventsFilePath(input.runDir), JSON.stringify(event) + "\n", "utf8");
    }

    for (const sub of this.subscribers) {
      if (sub.filter.factoryId && sub.filter.factoryId !== event.factoryId) continue;
      if (sub.filter.sessionId && sub.filter.sessionId !== event.sessionId) continue;
      if (sub.filter.types && !sub.filter.types.includes(event.type)) continue;
      try {
        sub.listener(event);
      } catch {
        // Isolate subscriber failures
      }
    }

    return event;
  }
}
