import { describe, expect, it } from "vitest";
import fixture from "./paSyncContract.json";
import { IPC_COMMAND_NAMES, MUTATION_IPC_COMMANDS } from "./commands";
import type {
  PaReconciliationRecordDto,
  PaSyncCountsDto,
  PaSyncStatusDto,
  PaSyncTaskDto,
} from "./dto";

const rawFixture = fixture as unknown as PaSyncStatusDto;

const TOP_LEVEL_KEYS = [
  "sequence",
  "historyAfterSeq",
  "historyWindowComplete",
  "historyEntryCount",
  "briefStale",
  "gaps",
  "tasks",
  "reconciliationRecords",
  "counts",
] as const;

const TASK_KEYS = [
  "taskId",
  "goalId",
  "title",
  "owner",
  "status",
  "version",
  "delegationSystem",
  "delegationFactoryId",
  "delegationProjectId",
  "exception",
  "observedAt",
  "waitingFor",
  "leaseState",
  "leaseEpoch",
  "leaseHolder",
  "leaseExpiresAt",
  "leaseTruncated",
  "reconciliation",
  "reconciliationReason",
  "latestHistorySeq",
] as const;

const RECORD_KEYS = ["seq", "kind", "taskId", "at", "action"] as const;

describe("M2-04 PA sync reconciliation IPC contract", () => {
  it("registers pa_get_sync_status as a read-only command", () => {
    expect(IPC_COMMAND_NAMES).toContain("pa_get_sync_status");
    expect(MUTATION_IPC_COMMANDS).not.toContain("pa_get_sync_status");
  });

  it("keeps the shared fixture on the exact camelCase wire shape", () => {
    expect([...Object.keys(rawFixture)].sort()).toEqual([...TOP_LEVEL_KEYS].sort());
    expect([...Object.keys(rawFixture.counts)].sort()).toEqual(
      ["failed", "pending", "reconciled", "unknown"].sort(),
    );
    for (const task of rawFixture.tasks) {
      expect([...Object.keys(task)].sort()).toEqual([...TASK_KEYS].sort());
    }
    for (const record of rawFixture.reconciliationRecords) {
      expect([...Object.keys(record)].sort()).toEqual([...RECORD_KEYS].sort());
    }
  });

  it("uses only registered enum values and never invents nullability", () => {
    const allowedStates = ["reconciled", "pending", "unknown", "failed"];
    const allowedLeaseStates = ["known", "unknown"];
    const counts: Record<string, number> = {
      reconciled: 0,
      pending: 0,
      unknown: 0,
      failed: 0,
    };
    for (const task of rawFixture.tasks) {
      expect(allowedStates, task.taskId).toContain(task.reconciliation);
      expect(allowedLeaseStates, task.taskId).toContain(task.leaseState);
      expect(
        task.delegationSystem === null ||
          ["sf", "ad", "acp", "aap"].includes(task.delegationSystem),
        task.taskId,
      ).toBe(true);
      expect(typeof task.leaseTruncated, task.taskId).toBe("boolean");
      expect(Array.isArray(task.waitingFor), task.taskId).toBe(true);
      counts[task.reconciliation] = (counts[task.reconciliation] ?? 0) + 1;
    }
    expect(rawFixture.counts).toEqual(counts as unknown as PaSyncCountsDto);
  });

  it("keeps nullable optional fields explicit as null in the fixture", () => {
    const task: PaSyncTaskDto = rawFixture.tasks.find((item) => item.taskId === "task-pending")!;
    expect(task.delegationFactoryId).toBeNull();
    expect(task.delegationProjectId).toBeNull();
    expect(task.observedAt).toBeNull();
    expect(task.leaseEpoch).toBeNull();
    expect(task.leaseHolder).toBeNull();
    expect(task.leaseExpiresAt).toBeNull();
    expect(task.exception).toBe("needs_reconciliation");
    const reconciled = rawFixture.tasks.find((item) => item.taskId === "task-reconciled")!;
    expect(reconciled.leaseState).toBe("known");
    expect(reconciled.leaseEpoch).toBe(4);
    const record: PaReconciliationRecordDto = rawFixture.reconciliationRecords[0]!;
    expect(record.action).toBe("observeAd");
  });
});
