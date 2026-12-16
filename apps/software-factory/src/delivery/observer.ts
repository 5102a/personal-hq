import { isDeepStrictEqual } from "node:util";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import type { SignalResult } from "../state/signals.js";
import type { ExecutionNode, RevisionRequest } from "../types.js";

export interface DeliveryBinding extends RevisionRequest {
  factoryId: string;
  projectId: string;
  requirementId: string;
  runId: string;
  nodes: Extract<ExecutionNode, { kind: "pipeline" | "delivery" }>[];
}

export interface DeliveryObserver {
  recover(): Promise<SignalResult[]>;
  onEvent(event: { eventId: string; nodeId: string }): Promise<SignalResult>;
}

// Only a trusted SDK host supplies the connector. A notification cannot submit facts or choose a reader.
export async function bindVerifiedRun(
  kernel: SoftwareFactoryKernel, input: DeliveryBinding, connect: () => Promise<DeliveryObserver>,
) {
  const { factoryId, projectId, requirementId, runId, baseSha, headSha, unitId, nodes } = structuredClone(input);
  const detail = await kernel.sessions.get(runId, factoryId, { skipExtras: true });
  const { receipt, deliveryEvidence } = detail;
  const revision = receipt?.revision;
  if (!revision || deliveryEvidence?.target !== "verified" || receipt?.factoryId !== factoryId ||
      receipt.projectId !== projectId || receipt.requirementId !== requirementId || revision.baseSha !== baseSha ||
      revision.headSha !== headSha || revision.unitId !== unitId || !Array.isArray(nodes) || !nodes.length ||
      !isDeepStrictEqual(receipt.executionNodes?.filter(n => n.kind === "pipeline" || n.kind === "delivery"), nodes)) {
    throw new Error("Invalid or stale delivery binding");
  }
  const observer = await connect();
  const recovered = await observer.recover();
  return {
    recovered,
    onEvent: async (event: { eventId: string; nodeId: string }) => {
      if (!event || Object.keys(event).some(key => !["eventId", "nodeId"].includes(key)) ||
          typeof event.eventId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(event.eventId) ||
          !nodes.some(n => n.id === event.nodeId)) throw new Error("Invalid delivery notification");
      return observer.onEvent({ eventId: event.eventId, nodeId: event.nodeId });
    },
  };
}
