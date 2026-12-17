import fs from "node:fs";
import path from "node:path";
import type { QueuedCandidate } from "./scheduler.js";

export function readFactoryQueueFile(factoryRoot: string): {
  filePath: string;
  isWrapped: boolean;
  items: QueuedCandidate[];
} | null {
  const filePath = path.join(factoryRoot, "queue.json");
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (Array.isArray(parsed)) {
      return { filePath, isWrapped: false, items: parsed as QueuedCandidate[] };
    }
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)) {
      return {
        filePath,
        isWrapped: true,
        items: (parsed as { items: QueuedCandidate[] }).items,
      };
    }
  } catch {
    // Ignore malformed queue.json
  }
  return null;
}
