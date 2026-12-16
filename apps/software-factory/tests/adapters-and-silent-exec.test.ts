import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { stringify as stringifyYaml } from "yaml";
import { resumeRun, runWorkOrder } from "../src/engine/orchestrator.js";
import { execSilent, findPythonw } from "../src/exec/silent-exec.js";

function createTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-adp-repo-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, "README.md"), "# repo\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, windowsHide: true });
  return dir;
}

describe("Real adapters & Windows zero-popup execution", () => {
  it("runs OpenAI-compatible (AsterGate) adapter end-to-end over HTTP", async () => {
    const seenAuth: string[] = [];
    const server = http.createServer((req, res) => {
      seenAuth.push(req.headers.authorization ?? "");
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages: Array<{ content: string }>;
        };
        const userMsg = payload.messages[1]?.content ?? "";
        let replyObj: unknown;
        if (userMsg.includes("You are the PLANNER")) {
          replyObj = {
            summary: "Write src/sum.mjs and test",
            steps: ["Create src/sum.mjs", "Create tests/sum.test.mjs"],
            plannedFiles: ["src/sum.mjs", "tests/sum.test.mjs"],
            risks: [],
          };
        } else if (userMsg.includes("You are the BUILDER")) {
          replyObj = {
            summary: "Created sum helper",
            operations: [
              {
                action: "write",
                path: "src/sum.mjs",
                content: "export const sum = (a, b) => a + b;\n",
              },
              {
                action: "write",
                path: "tests/sum.test.mjs",
                content:
                  'import assert from "node:assert/strict"; import { test } from "node:test"; import { sum } from "../src/sum.mjs"; test("sum", () => assert.equal(sum(2, 3), 5));\n',
              },
            ],
          };
        } else {
          replyObj = {
            approved: true,
            summary: "Looks clean and minimal",
            blockers: [],
            suggestions: [],
          };
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(replyObj) } }],
          })
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const repoDir = createTempGitRepo();
    const factoryDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-http-"));
    const prevKey = process.env.TEST_ASTERGATE_KEY;
    process.env.TEST_ASTERGATE_KEY = "demo-ephemeral-token";

    try {
      const configPath = path.join(factoryDir, "factory.yaml");
      fs.writeFileSync(
        configPath,
        stringifyYaml({
          apiVersion: "software-factory/v1",
          kind: "FactoryConfig",
          metadata: { name: "http-factory" },
          runtime: { runsDir: "./runs", silentExecMode: "node-hidden" },
          providers: {
            "astergate-test": {
              kind: "openai-compatible",
              baseUrl,
              apiKeyEnv: "TEST_ASTERGATE_KEY",
              model: "deepseek-v4.1-flash",
              timeoutSec: 15,
            },
          },
          roles: {
            planner: { primary: "astergate-test" },
            builder: { primary: "astergate-test" },
            reviewer: { primary: "astergate-test" },
          },
        }),
        "utf8"
      );

      const specPath = path.join(factoryDir, "specs", "http-sum.yaml");
      fs.mkdirSync(path.dirname(specPath), { recursive: true });
      fs.writeFileSync(
        specPath,
        stringifyYaml({
          apiVersion: "software-factory/v1",
          kind: "WorkOrder",
          metadata: { id: "http-sum", title: "Sum helper", riskLevel: "green" },
          target: { repo: repoDir, baseBranch: "main" },
          intent: { goal: "Export sum(a,b)", requirements: ["Export sum from src/sum.mjs"] },
          scope: { allowedPaths: ["src/**", "tests/**"] },
          gates: {
            deterministic: [{ name: "unit", command: "node --test tests/sum.test.mjs", timeoutSec: 30 }],
            review: { enabled: true, requireApprove: true },
          },
        }),
        "utf8"
      );

      const receipt = await runWorkOrder({ specPath, configPath });
      assert.equal(receipt.status, "passed");
      assert.equal(seenAuth.length, 3);
      assert.ok(seenAuth.every((h) => h === "Bearer demo-ephemeral-token"));
    } finally {
      server.close();
      if (prevKey === undefined) delete process.env.TEST_ASTERGATE_KEY;
      else process.env.TEST_ASTERGATE_KEY = prevKey;
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(factoryDir, { recursive: true, force: true });
    }
  });

  it("runs CLI agent adapter silently inside isolated worktree", async () => {
    const repoDir = createTempGitRepo();
    const factoryDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-cli-"));
    try {
      const fakeCli = path.join(factoryDir, "fake-agent.mjs");
      fs.writeFileSync(
        fakeCli,
        `import fs from "node:fs";
const prompt = process.argv[2] ?? "";
if (prompt.includes("You are the PLANNER")) {
  console.log(JSON.stringify({ summary: "cli plan", steps: ["write"], plannedFiles: ["src/ok.mjs"], risks: [] }));
} else if (prompt.includes("You are the BUILDER")) {
  fs.mkdirSync("src", { recursive: true });
  fs.writeFileSync("src/ok.mjs", "export const ok = true;\\n", "utf8");
  console.log("built src/ok.mjs");
} else {
  console.log(JSON.stringify({ approved: true, summary: "cli approved", blockers: [], suggestions: [] }));
}
`,
        "utf8"
      );

      const configPath = path.join(factoryDir, "factory.yaml");
      fs.writeFileSync(
        configPath,
        stringifyYaml({
          apiVersion: "software-factory/v1",
          kind: "FactoryConfig",
          metadata: { name: "cli-factory" },
          runtime: { runsDir: "./runs", silentExecMode: "node-hidden" },
          providers: {
            "node-agent": {
              kind: "cli-agent",
              command: process.execPath,
              args: [fakeCli, "{{prompt}}"],
              timeoutSec: 30,
            },
          },
          roles: {
            planner: { primary: "node-agent" },
            builder: { primary: "node-agent" },
            reviewer: { primary: "node-agent" },
          },
        }),
        "utf8"
      );

      const specPath = path.join(factoryDir, "specs", "cli-ok.yaml");
      fs.mkdirSync(path.dirname(specPath), { recursive: true });
      fs.writeFileSync(
        specPath,
        stringifyYaml({
          apiVersion: "software-factory/v1",
          kind: "WorkOrder",
          metadata: { id: "cli-ok", title: "CLI ok", riskLevel: "green" },
          target: { repo: repoDir, baseBranch: "main" },
          intent: { goal: "Export ok=true", requirements: ["Create src/ok.mjs"] },
          scope: { allowedPaths: ["src/**"] },
          gates: {
            deterministic: [
              {
                name: "import-ok",
                command: 'node -e "import(\'./src/ok.mjs\').then(m => { if (!m.ok) process.exit(1); })"',
                timeoutSec: 15,
              },
            ],
            review: { enabled: true, requireApprove: true },
          },
        }),
        "utf8"
      );

      const receipt = await runWorkOrder({ specPath, configPath });
      if (process.platform === "darwin" || (process.platform === "linux" && fs.existsSync("/usr/bin/bwrap"))) {
        assert.equal(receipt.status, "passed");
        assert.equal(receipt.reviewProof?.status, "approved");
      } else {
        assert.equal(receipt.status, "failed_error");
        assert.equal(receipt.reviewProof?.reason, "isolation_unavailable");
        assert.equal(receipt.review, null);
        assert.equal(receipt.workspace.commitSha, null);
      }
      assert.deepEqual(receipt.workspace.changedFiles, ["src/ok.mjs"]);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(factoryDir, { recursive: true, force: true });
    }
  });

  it("enforces watchdog timeout and verifies pythonw zero-popup runner on Windows", async () => {
    const timed = await execSilent({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 10000)"],
      timeoutSec: 0.6,
      mode: "node-hidden",
    });
    assert.equal(timed.timedOut, true);
    assert.equal(timed.exitCode, 124);

    if (process.platform === "win32" && findPythonw()) {
      const pywRes = await execSilent({
        command: process.execPath,
        args: ["-e", 'console.log("ZERO_POPUP_OK")'],
        timeoutSec: 15,
        mode: "pythonw",
      });
      assert.equal(pywRes.modeUsed, "pythonw");
      assert.equal(pywRes.exitCode, 0);
      assert.equal(pywRes.stdout.trim(), "ZERO_POPUP_OK");

      // Verify .cmd shim resolution in auto mode (e.g. pnpm -> pnpm.cmd) via pythonw without console popup
      const shimRes = await execSilent({
        command: "pnpm",
        args: ["--version"],
        timeoutSec: 15,
        mode: "auto",
      });
      assert.equal(shimRes.modeUsed, "pythonw");
      assert.equal(shimRes.exitCode, 0);
      assert.match(shimRes.stdout.trim(), /^\d+\.\d+\.\d+/);
    }
  });
});

it("preflights AAP recipe support without sending environment failures to repair", async (t) => {
  const repoDir = createTempGitRepo();
  const factoryDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-recipe-"));
  const { default: childProcess } = await import("node:child_process");
  const { syncBuiltinESMExports } = await import("node:module");
  const spawn = childProcess.spawn;
  const calls: string[][] = [];
  let help = "Commands:\n  list\n  inspect\n  dry-run";
  try {
    t.mock.method(childProcess, "spawn", (command: string, args: string[], options: Parameters<typeof spawn>[2]) => {
      if (command !== "aap") return spawn(command, args, options);
      calls.push(args);
      return spawn(process.execPath, ["-e", `console.log(${JSON.stringify(help)})`], options);
    });
    syncBuiltinESMExports();
    const configPath = path.join(factoryDir, "factory.yaml");
    const specPath = path.join(factoryDir, "order.yaml");
    fs.mkdirSync(path.join(factoryDir, "holdout"));
    fs.writeFileSync(configPath, stringifyYaml({
      apiVersion: "software-factory/v1", kind: "FactoryConfig",
      metadata: { name: "recipe-fixture" },
      runtime: { silentExecMode: "node-hidden" },
      providers: { mock: { kind: "mock" } },
      roles: { planner: { primary: "mock" }, builder: { primary: "mock" }, reviewer: { primary: "mock" } },
    }));
    fs.writeFileSync(specPath, stringifyYaml({
      apiVersion: "software-factory/v1", kind: "WorkOrder",
      metadata: { id: "recipe-check", title: "Recipe", riskLevel: "green" },
      target: { repo: repoDir }, intent: { goal: "Verify", requirements: ["Check recipe"] },
      scope: { allowedPaths: ["src/**"] },
      gates: { holdout: [{ name: "smoke", type: "aap-recipe", recipeId: "example", profile: "demo" }] },
    }));
    const blocked = await runWorkOrder({ specPath, configPath });
    assert.equal(blocked.status, "waiting_inputs");
    assert.match(blocked.nextAction, /verifier_environment/);
    assert.equal(blocked.repairRounds, 0);
    assert.equal(fs.existsSync(blocked.workspace.worktreePath), false);
    assert.deepEqual(calls, [["recipe", "--help"]]);

    help = "Commands:\n  run <id>  Execute a recipe";
    const passed = await resumeRun({ runId: blocked.runId, configPath });
    assert.equal(passed.status, "passed", passed.nextAction);
    assert.deepEqual(calls.slice(1), [["recipe", "--help"], ["recipe", "run", "example", "--profile", "demo", "--json"]]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(factoryDir, { recursive: true, force: true });
  }
});
