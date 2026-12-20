// @vitest-environment node
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  DEFAULT_MANIFEST_RELATIVE,
  DESKTOP_ROOT,
  SUMMARY_SCHEMA,
  assertOutsideRepository,
  canonicalJson,
  checkRelativePath,
  main,
  manifestErrors,
  normalizeLf,
  parseCliArgs,
  runProductAcceptance,
  sealManifest,
  sha256Hex,
  summarizeDurations,
  verifyManifestChecks,
} from "../scripts/acceptance-product.mjs";

const REPO_ROOT = path.resolve(DESKTOP_ROOT, "..", "..");
const VERIFY_SCRIPT = path.join(REPO_ROOT, "scripts", "verify_acceptance_receipt.py");
const tempRoots: string[] = [];

afterAll(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

interface FixtureCase {
  readonly id: string;
  readonly smoke?: string;
  readonly holdout?: string;
}

interface FixtureProject {
  readonly root: string;
  readonly manifest: ReturnType<typeof sealManifest>;
  readonly manifestPath: string;
  readonly checks: ReadonlyMap<string, string>;
}

function makeFixtureProject(
  cases: readonly FixtureCase[] = [{ id: "case-alpha" }, { id: "case-beta" }],
): FixtureProject {
  const root = tempDir("hq-acceptance-proj-");
  const dir = path.join(root, "scripts", "acceptance", "checks");
  mkdirSync(dir, { recursive: true });
  const checks = new Map<string, string>();
  const manifestCases = cases.map((entry) => {
    const smokeText = entry.smoke ?? `// synthetic ${entry.id} smoke\r\n`;
    const holdoutText = entry.holdout ?? `// synthetic ${entry.id} holdout\r\n`;
    const smokePath = path.join(root, ...checkRelativePath(entry.id, "smoke").split("/"));
    const holdoutPath = path.join(dir, `${entry.id}.holdout.check.tsx`);
    mkdirSync(path.dirname(smokePath), { recursive: true });
    writeFileSync(smokePath, smokeText, "utf8");
    writeFileSync(holdoutPath, holdoutText, "utf8");
    checks.set(checkRelativePath(entry.id, "smoke"), smokeText);
    checks.set(checkRelativePath(entry.id, "holdout"), holdoutText);
    return {
      id: entry.id,
      taskType: "product",
      complexity: "standard",
      smokeSha256: sha256Hex(normalizeLf(smokeText)),
      holdoutSha256: sha256Hex(normalizeLf(holdoutText)),
      checkFlags: [],
      checkTimeoutSec: 60,
    };
  });
  const manifest = sealManifest({
    schema: "sf-holdout-manifest/v1",
    manifestId: "fixture-product-acceptance-v1",
    frozenAt: "2026-12-20T00:00:00.000Z",
    isolation: "synthetic",
    cases: manifestCases,
  });
  const manifestPath = path.join(root, "scripts", "acceptance", "manifest.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { root, manifest, manifestPath, checks };
}

function okRunner() {
  return (request: { checkFile: string }) => ({
    exitCode: 0,
    timedOut: false,
    durationMs: 12.5,
    stdout: `ok ${request.checkFile}\n`,
    stderr: "",
  });
}

function fixedNow(): string {
  return "2026-12-20T12:00:00.000Z";
}

function findPython(): string | null {
  for (const candidate of process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]) {
    const probe = spawnSync(candidate, ["--version"], { windowsHide: true, encoding: "utf8" });
    if (probe.status === 0) {
      return candidate;
    }
  }
  return null;
}

describe("manifest validation and freezing", () => {
  it("accepts a sealed manifest and rejects tampering, missing/extra fields, bad flags, ids, and timeouts", () => {
    const fixture = makeFixtureProject([{ id: "case-alpha" }]);
    expect(manifestErrors(fixture.manifest)).toEqual([]);

    const tampered = { ...fixture.manifest, manifestId: "tampered-id" };
    expect(manifestErrors(tampered)).toContain(
      "manifest.contentSha256 does not match canonical manifest content",
    );

    const missing: Record<string, unknown> = { ...fixture.manifest };
    delete missing.frozenAt;
    expect(manifestErrors(missing).some((line) => line.includes("missing field"))).toBe(true);
    expect(
      manifestErrors({ ...fixture.manifest, extra: true }).some((line) =>
        line.includes("unknown field"),
      ),
    ).toBe(true);
    expect(manifestErrors({ ...fixture.manifest, frozenAt: "2026-12-20 00:00:00" })).toContain(
      "manifest.frozenAt must be an ISO-8601 UTC timestamp",
    );
    expect(manifestErrors({ ...fixture.manifest, schema: "other/v1" })).toContain(
      "manifest.schema must be sf-holdout-manifest/v1",
    );
    expect(manifestErrors({ ...fixture.manifest, cases: [] })).toContain(
      "manifest.cases must be a non-empty array",
    );

    const baseCase = fixture.manifest.cases[0];
    expect(
      manifestErrors(
        sealManifest({
          ...fixture.manifest,
          cases: [{ ...baseCase, checkFlags: ["--allow-child-process", "--allow-child-process"] }],
        }),
      ).some((line) => line.includes("duplicates")),
    ).toBe(true);
    expect(
      manifestErrors(
        sealManifest({
          ...fixture.manifest,
          cases: [{ ...baseCase, checkFlags: ["--deny-everything"] }],
        }),
      ).some((line) => line.includes("unsupported flag")),
    ).toBe(true);
    expect(
      manifestErrors(
        sealManifest({ ...fixture.manifest, cases: [{ ...baseCase, checkTimeoutSec: 0 }] }),
      ).some((line) => line.includes("between 1 and 300")),
    ).toBe(true);
    expect(
      manifestErrors(
        sealManifest({ ...fixture.manifest, cases: [{ ...baseCase, checkTimeoutSec: 301 }] }),
      ).some((line) => line.includes("between 1 and 300")),
    ).toBe(true);
    const duplicated = sealManifest({
      ...fixture.manifest,
      cases: [baseCase, { ...baseCase }],
    });
    expect(manifestErrors(duplicated).some((line) => line.includes("duplicates case-alpha"))).toBe(
      true,
    );
    const badId = sealManifest({
      ...fixture.manifest,
      cases: [{ ...baseCase, id: "Case_Alpha" }],
    });
    expect(manifestErrors(badId).some((line) => line.includes(".id is invalid"))).toBe(true);
    const badHash = sealManifest({
      ...fixture.manifest,
      cases: [{ ...baseCase, smokeSha256: "ABC" }],
    });
    expect(manifestErrors(badHash).some((line) => line.includes("smokeSha256"))).toBe(true);
  });

  it("seals deterministically with canonical JSON over independent key order", () => {
    const left = sealManifest({
      schema: "sf-holdout-manifest/v1",
      manifestId: "det-v1",
      frozenAt: "2026-12-20T00:00:00.000Z",
      isolation: "synthetic",
      cases: [
        {
          id: "case-alpha",
          taskType: "product",
          complexity: "standard",
          smokeSha256: "a".repeat(64),
          holdoutSha256: "b".repeat(64),
          checkFlags: [],
          checkTimeoutSec: 60,
        },
      ],
    });
    const right = sealManifest({
      cases: [
        {
          checkTimeoutSec: 60,
          checkFlags: [],
          holdoutSha256: "b".repeat(64),
          smokeSha256: "a".repeat(64),
          complexity: "standard",
          taskType: "product",
          id: "case-alpha",
        },
      ],
      isolation: "synthetic",
      frozenAt: "2026-12-20T00:00:00.000Z",
      manifestId: "det-v1",
      schema: "sf-holdout-manifest/v1",
    });
    expect(left.contentSha256).toBe(right.contentSha256);
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(left).toEqual(
      sealManifest({
        ...left,
        contentSha256: "should-be-recomputed",
      }),
    );
  });

  it("verifies LF-normalized check hashes and reports mismatch or missing files", () => {
    const fixture = makeFixtureProject([{ id: "case-alpha" }]);
    const before = verifyManifestChecks(fixture.manifest, fixture.root);
    expect(before.every((entry) => entry.status === "ok")).toBe(true);
    expect(before).toHaveLength(2);

    const smokePath = path.join(
      fixture.root,
      ...checkRelativePath("case-alpha", "smoke").split("/"),
    );
    writeFileSync(smokePath, "// tampered\n", "utf8");
    const afterTamper = verifyManifestChecks(fixture.manifest, fixture.root);
    expect(afterTamper.find((entry) => entry.check === "smoke")?.status).toBe("mismatch");
    expect(afterTamper.find((entry) => entry.check === "holdout")?.status).toBe("ok");

    rmSync(smokePath);
    const afterDelete = verifyManifestChecks(fixture.manifest, fixture.root);
    expect(afterDelete.find((entry) => entry.check === "smoke")?.status).toBe("missing");
    expect(afterDelete.find((entry) => entry.check === "smoke")?.actualSha256).toBeNull();
  });

  it("keeps the committed manifest sealed and matching the real check files", () => {
    const manifestPath = path.join(DESKTOP_ROOT, ...DEFAULT_MANIFEST_RELATIVE.split("/"));
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifestErrors(manifest)).toEqual([]);
    expect(manifest.cases).toHaveLength(6);
    const results = verifyManifestChecks(manifest, DESKTOP_ROOT);
    expect(results).toHaveLength(12);
    expect(results.filter((entry) => entry.status !== "ok")).toEqual([]);
    expect(new Set(results.map((entry) => entry.caseId))).toEqual(
      new Set([
        "startup-health",
        "workbench-views",
        "bot-config-preview",
        "pipeline-trace",
        "write-ops-failclosed",
        "pa-sync-notify",
      ]),
    );
  });
});

describe("product acceptance runner", () => {
  it("writes a sealed receipt, evidence files, and companion summary when every check passes", () => {
    const fixture = makeFixtureProject();
    const outDir = path.join(tempDir("hq-acceptance-out-"), "nested");
    const result = runProductAcceptance({
      outDir,
      desktopRoot: fixture.root,
      manifestPath: fixture.manifestPath,
      trials: 2,
      checkRunner: okRunner(),
      now: fixedNow,
      receiptId: "product-fixture-pass",
    });

    expect(result.exitCode).toBe(0);
    expect(result.receipt.schema).toBe("sf-acceptance-receipt/v1");
    expect(result.receipt.receiptId).toBe("product-fixture-pass");
    expect(result.receipt.generatedAt).toBe("2026-12-20T12:00:00.000Z");
    expect(result.receipt.grader).toEqual({
      independent: true,
      context: "isolated-process",
    });
    expect(result.receipt.summary).toEqual({
      total: 4,
      passed: 4,
      failed: 0,
      timeout: 0,
      rollback: 0,
      error: 0,
      denominator: 4,
    });
    expect(result.receipt.manifest.sha256).toBe(sha256Hex(readFileSync(fixture.manifestPath)));
    expect(result.receipt.samples).toHaveLength(4);
    for (const sample of result.receipt.samples) {
      expect(sample.status).toBe("passed");
      expect(sample.source).toBe("synthetic");
      expect(sample.graderIndependent).toBe(true);
      const evidencePath = path.join(outDir, ...sample.evidence.path.split("/"));
      const evidenceText = readFileSync(evidencePath, "utf8");
      expect(sha256Hex(evidenceText)).toBe(sample.evidence.sha256);
      const evidence = JSON.parse(evidenceText);
      expect(evidence.schema).toBe("sf-acceptance-evidence/v1");
      expect(evidence.status).toBe("passed");
      expect(evidence.errorCode).toBeNull();
      expect(Object.keys(evidence.smoke).sort()).toEqual([
        "durationMs",
        "exitCode",
        "stderr",
        "stderrSha256",
        "stdout",
        "stdoutSha256",
        "timedOut",
      ]);
      expect(evidence.holdout.exitCode).toBe(0);
      expect(evidence.holdout.stdoutSha256).toBe(
        sha256Hex(`ok ${sample.evidence.path.includes("alpha") ? "scripts/acceptance/checks/case-alpha.holdout.check.tsx" : "scripts/acceptance/checks/case-beta.holdout.check.tsx"}\n`),
      );
    }

    expect(result.summary.schema).toBe(SUMMARY_SCHEMA);
    expect(result.summary.exitCode).toBe(0);
    expect(result.summary.counts.denominator).toBe(4);
    expect(result.summary.timing.firstRun.count).toBe(2);
    expect(result.summary.timing.firstRun.p50Ms).toBeGreaterThanOrEqual(0);
    expect(result.summary.commandContract.workingDirectory).toBe("apps/desktop");
    expect(result.summary.commandContract.checkFiles).toHaveLength(4);
    expect(result.summary.scenarios).toHaveLength(4);
    expect(result.summary.failures).toEqual([]);
    expect(result.summary.unverified.length).toBeGreaterThan(0);
    expect(result.summary.unknowns.length).toBeGreaterThan(0);
    expect(sha256Hex(readFileSync(result.receiptPath, "utf8"))).toBe(result.receiptSha256);
    expect(sha256Hex(readFileSync(result.summaryPath, "utf8"))).toBe(result.summarySha256);
  });

  it("fails closed with a non-zero exit and recorded evidence when one holdout check fails", () => {
    const fixture = makeFixtureProject();
    const outDir = tempDir("hq-acceptance-fail-");
    const result = runProductAcceptance({
      outDir,
      desktopRoot: fixture.root,
      manifestPath: fixture.manifestPath,
      checkRunner: ({ caseId, check }) => {
        if (caseId === "case-beta" && check === "holdout") {
          return {
            exitCode: 2,
            timedOut: false,
            durationMs: 7,
            stdout: "",
            stderr: "holdout assertion failed",
          };
        }
        return { exitCode: 0, timedOut: false, durationMs: 5, stdout: "ok\n", stderr: "" };
      },
      now: fixedNow,
      receiptId: "product-fixture-fail",
    });

    expect(result.exitCode).toBe(1);
    expect(result.receipt.summary).toMatchObject({
      total: 2,
      passed: 1,
      failed: 1,
      timeout: 0,
      error: 0,
      denominator: 2,
    });
    const failedSample = result.receipt.samples.find((sample) => sample.caseId === "case-beta");
    expect(failedSample?.status).toBe("failed");
    const evidence = JSON.parse(
      readFileSync(path.join(outDir, ...failedSample!.evidence.path.split("/")), "utf8"),
    );
    expect(evidence.holdout.exitCode).toBe(2);
    expect(evidence.holdout.stderr).toBe("holdout assertion failed");
    expect(evidence.holdout.stderrSha256).toBe(sha256Hex("holdout assertion failed"));
    expect(evidence.errorCode).toBeNull();
    expect(result.summary.failures).toHaveLength(1);
    expect(result.summary.failures[0]?.failureSummary).toContain("holdout assertion failed");
    expect(result.summary.exitCode).toBe(1);
  });

  it("records timeouts as timeout and spawn failures as error with null processes", () => {
    const fixture = makeFixtureProject();
    const outDir = tempDir("hq-acceptance-error-");
    const result = runProductAcceptance({
      outDir,
      desktopRoot: fixture.root,
      manifestPath: fixture.manifestPath,
      checkRunner: ({ caseId, check }) => {
        if (caseId === "case-alpha" && check === "holdout") {
          return { exitCode: null, timedOut: true, durationMs: 60000, stdout: "", stderr: "" };
        }
        if (caseId === "case-beta" && check === "smoke") {
          return {
            exitCode: null,
            timedOut: false,
            durationMs: 1,
            stdout: "",
            stderr: "",
            spawnError: "vitest-unavailable",
            detail: "vitest entry missing",
          };
        }
        return { exitCode: 0, timedOut: false, durationMs: 5, stdout: "ok\n", stderr: "" };
      },
      now: fixedNow,
      receiptId: "product-fixture-timeout-error",
    });

    expect(result.exitCode).toBe(1);
    expect(result.receipt.summary).toMatchObject({
      total: 2,
      passed: 0,
      failed: 0,
      timeout: 1,
      error: 1,
      denominator: 2,
    });
    const timedOutSample = result.receipt.samples.find(
      (sample) => sample.caseId === "case-alpha" && sample.status === "timeout",
    );
    const timedOutEvidence = JSON.parse(
      readFileSync(path.join(outDir, ...timedOutSample!.evidence.path.split("/")), "utf8"),
    );
    expect(timedOutEvidence.status).toBe("timeout");
    expect(timedOutEvidence.holdout.timedOut).toBe(true);
    expect(timedOutEvidence.errorCode).toBeNull();

    const errorSample = result.receipt.samples.find((sample) => sample.status === "error");
    const errorEvidence = JSON.parse(
      readFileSync(path.join(outDir, ...errorSample!.evidence.path.split("/")), "utf8"),
    );
    expect(errorEvidence.status).toBe("error");
    expect(errorEvidence.errorCode).toBe("vitest-unavailable");
    expect(errorEvidence.smoke).toBeNull();
    expect(errorEvidence.holdout).toBeNull();
    expect(result.summary.failures).toHaveLength(2);
    const errorScenario = result.summary.failures.find(
      (scenario: { status: string }) => scenario.status === "error",
    );
    expect(errorScenario.failureSummary).toContain("vitest entry missing");
    const timeoutScenario = result.summary.failures.find(
      (scenario: { status: string }) => scenario.status === "timeout",
    );
    expect(timeoutScenario.failureSummary).toContain("timed out after 60s");
  });

  it("reports integrity errors without executing checks when a check file drifts or disappears", () => {
    const fixture = makeFixtureProject([{ id: "case-alpha" }]);
    const smokePath = path.join(
      fixture.root,
      ...checkRelativePath("case-alpha", "smoke").split("/"),
    );
    writeFileSync(smokePath, "// drifted\n", "utf8");
    const outDir = tempDir("hq-acceptance-integrity-");
    let calls = 0;
    const mismatched = runProductAcceptance({
      outDir,
      desktopRoot: fixture.root,
      manifestPath: fixture.manifestPath,
      checkRunner: () => {
        calls += 1;
        return { exitCode: 0, timedOut: false, durationMs: 1, stdout: "", stderr: "" };
      },
      now: fixedNow,
      receiptId: "product-fixture-mismatch",
    });
    expect(calls).toBe(0);
    expect(mismatched.exitCode).toBe(1);
    expect(mismatched.receipt.summary.error).toBe(1);
    const mismatchEvidence = JSON.parse(
      readFileSync(
        path.join(outDir, ...mismatched.receipt.samples[0]!.evidence.path.split("/")),
        "utf8",
      ),
    );
    expect(mismatchEvidence.status).toBe("error");
    expect(mismatchEvidence.errorCode).toBe("check-hash-mismatch");
    expect(mismatchEvidence.smoke).toBeNull();
    expect(mismatchEvidence.holdout).toBeNull();

    rmSync(smokePath);
    const outDirMissing = tempDir("hq-acceptance-missing-");
    const missing = runProductAcceptance({
      outDir: outDirMissing,
      desktopRoot: fixture.root,
      manifestPath: fixture.manifestPath,
      checkRunner: () => {
        calls += 1;
        return { exitCode: 0, timedOut: false, durationMs: 1, stdout: "", stderr: "" };
      },
      now: fixedNow,
      receiptId: "product-fixture-missing",
    });
    expect(calls).toBe(0);
    expect(missing.exitCode).toBe(1);
    expect(missing.summary.failures[0]?.errorCode).toBe("check-missing");
  });

  it("rejects repository-internal, non-empty, and manifest-sha-mismatched runs before writing receipts", () => {
    const fixture = makeFixtureProject([{ id: "case-alpha" }]);
    expect(() => assertOutsideRepository(REPO_ROOT)).toThrow(
      "--out must be outside the repository",
    );

    const nonEmpty = tempDir("hq-acceptance-nonempty-");
    writeFileSync(path.join(nonEmpty, "keep.txt"), "x", "utf8");
    expect(() =>
      runProductAcceptance({
        outDir: nonEmpty,
        desktopRoot: fixture.root,
        manifestPath: fixture.manifestPath,
        checkRunner: okRunner(),
      }),
    ).toThrow("must be empty");
    expect(existsSync(path.join(nonEmpty, "acceptance-product-receipt.json"))).toBe(false);

    const outDir = tempDir("hq-acceptance-badsha-");
    expect(() =>
      runProductAcceptance({
        outDir,
        desktopRoot: fixture.root,
        manifestPath: fixture.manifestPath,
        manifestSha256: "0".repeat(64),
        checkRunner: okRunner(),
      }),
    ).toThrow("manifest sha256 mismatch");
    expect(existsSync(path.join(outDir, "acceptance-product-receipt.json"))).toBe(false);

    expect(() =>
      runProductAcceptance({
        outDir,
        desktopRoot: fixture.root,
        manifestPath: fixture.manifestPath,
        manifestSha256: "not-hex" as never,
        checkRunner: okRunner(),
      }),
    ).toThrow();
  });

  it("reports nearest-rank summary statistics and CLI parsing errors", () => {
    const fixture = makeFixtureProject([{ id: "case-alpha" }]);
    expect(summarizeDurations([])).toBeNull();
    expect(summarizeDurations([10, 20, 30, 40, 100])).toEqual({
      count: 5,
      minMs: 10,
      p50Ms: 30,
      p95Ms: 100,
      maxMs: 100,
      meanMs: 40,
      method: "nearest-rank",
    });

    expect(parseCliArgs(["--help"])).toEqual({
      help: true,
      outDir: null,
      manifestPath: null,
      manifestSha256: null,
      trials: 1,
    });
    expect(
      parseCliArgs(["--out", "somewhere", "--trials=3", "--manifest", "m.json"]),
    ).toEqual({
      help: false,
      outDir: "somewhere",
      manifestPath: "m.json",
      manifestSha256: null,
      trials: 3,
    });
    expect(parseCliArgs(["--", "--out", "somewhere"]).outDir).toBe("somewhere");
    expect(() => parseCliArgs([])).toThrow("--out is required");
    expect(() => parseCliArgs(["--out"])).toThrow("--out requires a value");
    expect(() => parseCliArgs(["--out", "x", "extra"])).toThrow("unexpected positional");
    expect(() => parseCliArgs(["--out", "x", "--unknown"])).toThrow("unknown option");
    expect(() => parseCliArgs(["--out", "x", "--trials", "21"])).toThrow("between 1 and 20");
    expect(() => parseCliArgs(["--out", "x", "--trials", "1.5"])).toThrow("between 1 and 20");
    expect(() => parseCliArgs(["--out", "x", "--manifest-sha256", "xyz"])).toThrow(
      "lowercase SHA-256",
    );

    const stdout = { text: "", write(chunk: string) { this.text += chunk; return true; } };
    const stderr = { text: "", write(chunk: string) { this.text += chunk; return true; } };
    expect(main(["--help"], { stdout, stderr } as never)).toBe(0);
    expect(stdout.text).toContain("--out <repo-external-dir>");
    expect(main(["--out", "x", "--bogus"], { stdout, stderr } as never)).toBe(2);
    expect(stderr.text).toContain("unknown option: --bogus");
    const missingReceiptOut = tempDir("hq-acceptance-cli-missing-");
    expect(
      main(
        ["--out", missingReceiptOut, "--manifest", path.join(fixture.root, "no-such.json")],
        { stdout, stderr } as never,
      ),
    ).toBe(2);
    expect(stderr.text).toContain("manifest is missing or unreadable");
    expect(existsSync(path.join(missingReceiptOut, "acceptance-product-receipt.json"))).toBe(
      false,
    );
  });
});

describe("verify_acceptance_receipt.py integration", () => {
  it("validates a passing receipt and fails closed on tampered receipts and missing files", () => {
    const receiptFixture = makeFixtureProject();
    const outDir = tempDir("hq-acceptance-verify-");
    const result = runProductAcceptance({
      outDir,
      desktopRoot: receiptFixture.root,
      manifestPath: receiptFixture.manifestPath,
      checkRunner: okRunner(),
      now: fixedNow,
      receiptId: "product-fixture-verify",
    });
    expect(result.exitCode).toBe(0);

    const python = findPython();
    if (python === null) {
      throw new Error("python interpreter is required to run verify_acceptance_receipt.py");
    }
    const runVerifier = (args: readonly string[]) =>
      spawnSync(
        python,
        ["-I", "-B", VERIFY_SCRIPT, ...args],
        { cwd: REPO_ROOT, encoding: "utf8", windowsHide: true },
      );

    const valid = runVerifier([result.receiptPath, "--manifest", receiptFixture.manifestPath]);
    expect(valid.status).toBe(0);
    expect(JSON.parse(valid.stdout)).toMatchObject({
      ok: true,
      schema: "sf-acceptance-receipt/v1",
      errors: [],
    });

    const tamperedPath = path.join(outDir, "tampered-receipt.json");
    const receipt = JSON.parse(readFileSync(result.receiptPath, "utf8"));
    receipt.samples[0].graderIndependent = false;
    writeFileSync(tamperedPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    const tampered = runVerifier([tamperedPath, "--manifest", receiptFixture.manifestPath]);
    expect(tampered.status).toBe(1);
    expect(JSON.parse(tampered.stdout).ok).toBe(false);

    const evidencePath = path.join(outDir, ...result.receipt.samples[0]!.evidence.path.split("/"));
    writeFileSync(evidencePath, "{}", "utf8");
    const evidenceTampered = runVerifier([
      result.receiptPath,
      "--manifest",
      receiptFixture.manifestPath,
    ]);
    expect(evidenceTampered.status).toBe(1);
    expect(JSON.parse(evidenceTampered.stdout).ok).toBe(false);

    const missing = runVerifier([path.join(outDir, "does-not-exist.json")]);
    expect(missing.status).toBe(2);
  }, 30000);
});
