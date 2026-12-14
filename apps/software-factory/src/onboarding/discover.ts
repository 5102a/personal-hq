import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { assertNoSecretLeak } from "../decision/protocols.js";
import { digest } from "../state/actions.js";
import type { DeterministicCheck } from "../types.js";
import { identifier, validId, type DeliveryKind, type MappingInput, type OnboardOptions } from "./model.js";

const vocabulary: Array<[string, DeliveryKind, RegExp]> = [
  ["approval", "approval", /审批|签批|签字|会签|\b(?:approve|approval|sign[- ]off)\b/i],
  ["review", "approval", /评审|审查|\breview\b/i],
  ["live", "live", /线上(?:验证|验收|生效|冒烟)|确认生效|\b(?:live|production smoke)\b/i],
  ["delivery", "delivery", /投递|回填|归档|\b(?:delivery|deliver|archive)\b/i],
  ["acceptance", "verification", /验收|端到端|\b(?:acceptance|e2e|smoke)\b/i],
  ["deploy", "pipeline", /部署|发布|上线|\b(?:deploy(?:ment)?|release|publish)\b/i],
  ["install", "resource", /安装依赖|依赖安装|准备环境|\b(?:install|setup|npm ci)\b/i],
  ["lint", "verification", /静态检查|\b(?:lint|eslint)\b/i],
  ["typecheck", "verification", /类型检查|\b(?:typecheck|tsc)\b/i],
  ["test", "verification", /单测|单元测试|运行测试|\b(?:unit|tests?|testing)\b/i],
  ["build", "verification", /构建|编译|打包|\b(?:build|compile|package)\b/i],
  ["verify", "verification", /质量检查|本地验证|\b(?:verify|check)\b/i],
  ["merge", "action", /合并|\bmerge\b/i],
  ["mr", "action", /提单|提\s*(?:MR|PR)|\b(?:mr|pr|pull request)\b/i],
  ["ci", "pipeline", /持续集成|\bci\b/i],
  ["implement", "work_order", /编码|开发实现|\b(?:implement|implementation)\b/i],
  ["plan", "work_order", /技术方案|制定计划|\bplan\b/i],
];

type Fact = MappingInput["sources"][number];

function classify(label: string): Partial<Fact> {
  label = label.replace(/_/g, " ");
  const match = vocabulary.find(([, , re]) => re.test(label));
  if (!match) return {};
  const [step, kind] = match;
  const environment = /生产|线上|\b(?:production|prod)\b/i.test(label) ? "production"
    : /预发|测试环境|\b(?:staging|ppe)\b/i.test(label) ? "staging" : undefined;
  return { step, kind, ...(environment ? { environment } : {}) };
}

function safeText(value: string) {
  try { assertNoSecretLeak(value); } catch { return false; }
  return !/(?:https?:\/\/|[A-Za-z]:[\\/]|\/(?:Users|home|private|var)\/|[\w.-]+@[\w.-]+\.|(?:secret|token|password|api[_-]?key|authorization)\s*[:=]|gh[pousr]_[\w-]{15,})/i.test(value);
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** No repository programs, hooks, config imports or recursive traversal. */
export function discover({ repo, sop, history = [], requiredGates }: OnboardOptions) {
  const root = fs.realpathSync(repo);
  if (!fs.statSync(root).isDirectory()) throw new Error("Expected a project directory");
  const sources: Fact[] = [];
  const checks: DeterministicCheck[] = [];
  const gaps = new Set<string>();
  const fingerprints: string[] = [];
  const add = (fact: Omit<Fact, "ref">) => {
    if (sources.length >= 500) throw new Error("Too many mapping sources. Narrow the repository or input history.");
    const ref = "s" + (sources.length + 1);
    sources.push({ ref, ...fact });
    return ref;
  };
  const local = (name: string) => {
    const file = path.resolve(root, name);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) return;
    if (fs.realpathSync(file) !== file) {
      gaps.add("skipped-symlink");
      return;
    }
    return file;
  };
  const read = (name: string, external = false) => {
    const file = external ? path.resolve(name) : local(name);
    if (!file) return;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 256 * 1024) {
      gaps.add("skipped-large-or-nonregular-source");
      return;
    }
    const content = fs.readFileSync(file, "utf8");
    fingerprints.push(digest([external ? "sop" : name, content]));
    return content;
  };
  const entries = (folder: string) => {
    const dir = local(folder);
    return dir && fs.statSync(dir).isDirectory()
      ? fs.readdirSync(dir).sort().filter(id => identifier.test(id) && safeText(id)) : [];
  };

  const guides = sop ? [sop] : ["SOP.md", "docs/SOP.md", "docs/delivery.md", "docs/release.md",
    ...entries("docs").filter(n => /^(sop|delivery|release)[-_].*\.md$/i.test(n)).map(n => "docs/" + n)];
  if (!sop && !guides.some(name => local(name))) guides.push("AGENTS.md", "CONTRIBUTING.md", "README.md");
  for (const guide of guides) {
    if (!/\.md$|\.txt$/i.test(guide)) throw new Error("Expected a local Markdown or text SOP");
    const text = read(guide, Boolean(sop));
    if (!text && sop) throw new Error("Unreadable or empty SOP");
    let previous: string | undefined;
    let fenced = false;
    for (const [index, line] of (text ?? "").split(/\r?\n/).entries()) {
      if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; continue; }
      if (fenced || !line.trim() || /^\s*#/.test(line)) continue;
      if (!safeText(line)) { gaps.add("omitted-sop-content"); continue; }
      const numbered = /^\s*\d+[.)、]\s*/.test(line);
      const parts = line.replace(/^\s*(?:\d+[.)、]|[-*+])\s*/, "").split(/\s*(?:→|->|=>)\s*/);
      for (const part of parts) {
        const hint = part.trim();
        if (!hint) continue;
        if (hint.length > 320) { gaps.add("omitted-sop-content"); continue; }
        const location = (sop ? "sop" : guide) + ":" + (index + 1);
        const suggestion = classify(hint);
        if (!suggestion.step && !sop && !numbered && !/sop|delivery|release/i.test(guide)) continue;
        const conditional = /可选|无需|禁止|不要|跳过|仅当|如果|\b(?:optional|skip|unless|never|not required|only if)\b/i.test(hint);
        if (conditional) gaps.add("conditional:" + location);
        const ordered = numbered || parts.length > 1;
        previous = add({ type: "sop", location, hint, ...(!conditional ? suggestion : {}),
          ...(ordered && previous ? { after: [previous] } : {}) });
      }
    }
  }

  const check = (location: string, cwd: string, name: string, command: string | undefined, suggestion: Partial<Fact>) => {
    const key = cwd + ":" + name;
    add({ type: "repository", location, ...suggestion, ...(command ? { check: key } : {}) });
    if (command) checks.push({ cwd, name: key, command });
  };
  const packages = [".", ...["apps", "packages", "services"].flatMap(parent =>
    entries(parent).map(child => parent + "/" + child))];
  for (const cwd of packages) {
    const make = path.posix.join(cwd, "Makefile");
    for (const [index, line] of (read(make) ?? "").split(/\r?\n/).entries()) {
      const target = /^([a-zA-Z][\w-]*):(?:\s|$)/.exec(line)?.[1];
      if (!target || !safeText(target)) continue;
      const suggestion = classify(target);
      if (suggestion.kind === "verification") check(make + ":" + (index + 1), cwd, "make-" + target, "make " + target, suggestion);
    }
    const file = path.posix.join(cwd, "package.json");
    const raw = read(file);
    if (!raw) continue;
    let pkg;
    try { pkg = JSON.parse(raw); } catch { gaps.add("invalid:" + file); continue; }
    if (!object(pkg) || !object(pkg.scripts)) continue;
    const locks = [
      ["pnpm-lock.yaml", "pnpm", "pnpm install --frozen-lockfile"],
      ["package-lock.json", "npm", "npm ci"],
      ["yarn.lock", "yarn", "yarn install --frozen-lockfile"],
    ] as const;
    const lockDir = (dir: string) => locks.filter(([name]) => local(path.posix.join(dir, name)));
    const own = lockDir(cwd);
    const selected = own.length || cwd === "." ? own : lockDir(".");
    const [lock, manager, install] = selected[0] ?? [];
    if (selected.length !== 1) gaps.add("check-package-manager:" + cwd);
    if (lock && selected.length === 1) {
      const dir = own.length ? cwd : ".";
      const location = path.posix.join(dir, lock);
      if (!sources.some(s => s.location === location)) {
        check(location, dir, "install", install, { step: "install", kind: "resource" });
      }
    }
    for (const script of Object.keys(pkg.scripts).sort()) {
      if (!/^[a-zA-Z0-9][\w:-]*$/.test(script) || !safeText(script)) continue;
      const suggestion = classify(script);
      if (suggestion.kind !== "verification") continue;
      check(file + "#scripts." + script, cwd, script, manager && selected.length === 1 ? manager + " run " + script : undefined, suggestion);
    }
  }

  const files = entries(".github/workflows").filter(n => /\.ya?ml$/i.test(n)).map(n => ".github/workflows/" + n);
  for (const file of [...files, ".gitlab-ci.yml"]) {
    const raw = read(file);
    if (!raw) continue;
    let parsed;
    try { parsed = parseYaml(raw, { maxAliasCount: 0 }); } catch { gaps.add("invalid:" + file); continue; }
    if (!object(parsed)) { gaps.add("invalid:" + file); continue; }
    const gitlab = file === ".gitlab-ci.yml";
    const jobs = gitlab ? parsed : parsed.jobs;
    if (!object(jobs)) { gaps.add("missing-jobs:" + file); continue; }
    const refs = new Map<string, Fact>();
    const stages = Array.isArray(parsed.stages) ? parsed.stages : ["build", "test", "deploy"];
    for (const [id, job] of Object.entries(jobs)) {
      if (!object(job) || (gitlab && !job.script && !job.stage && !job.trigger)) continue;
      if (!identifier.test(id) || !safeText(id)) { gaps.add("unsupported-job-id"); continue; }
      const env = object(job.environment) ? job.environment.name : job.environment;
      const suggestion = classify(id);
      if (job.if !== undefined || job.rules !== undefined || job.when !== undefined || job.strategy !== undefined) {
        gaps.add("conditional-job:" + file + "#" + id);
      }
      if (env !== undefined && !(typeof env === "string" && identifier.test(env) && safeText(env))) {
        gaps.add("unresolved-environment:" + file + "#" + id);
      }
      add({ type: "repository", location: file + "#" + id, hint: id, ...suggestion,
        ...(typeof env === "string" && identifier.test(env) && safeText(env) ? { environment: env } : {}) });
      refs.set(id, sources.at(-1)!);
    }
    const stageOf = (id: string) => stages.indexOf((jobs[id] as Record<string, unknown>).stage ?? "test");
    for (const [id, row] of refs) {
      const needs = (jobs[id] as Record<string, unknown>).needs;
      if (needs === undefined) {
        if (gitlab) {
          const stage = stageOf(id);
          if (stage < 0) gaps.add("unknown-stage:" + row.location);
          const previous = Math.max(-1, ...Array.from(refs.keys(), stageOf).filter(n => n < stage));
          row.after = previous < 0 ? [] : [...refs].filter(([key]) => stageOf(key) === previous).map(([, r]) => r.ref);
        } else {
          row.after = [];
        }
        continue;
      }
      const after: string[] = [];
      for (const entry of Array.isArray(needs) ? needs : [needs]) {
        const name = object(entry) ? entry.job : entry;
        const parent = typeof name === "string" && refs.get(name);
        if (parent) after.push(parent.ref);
        else gaps.add("unresolved-need:" + row.location);
      }
      row.after = after;
    }
  }

  if (requiredGates) {
    fingerprints.push(digest(requiredGates));
    for (const [index, gate] of (requiredGates.deterministic ?? []).entries()) {
      const step = validId(gate.name) ? gate.name : "required-" + (index + 1);
      add({ type: "project", location: "requiredGates.deterministic#" + (index + 1), step, kind: "verification" });
    }
    // The mapper and the exported tree must never receive hidden verifier names or commands.
    for (const index of (requiredGates.holdout ?? []).keys()) {
      add({ type: "project", location: "requiredGates.holdout#" + (index + 1), step: "protected-" + (index + 1), kind: "verification" });
    }
  }

  for (const [i, trace] of history.entries()) {
    let previous: string | undefined;
    const visited = new Map<string, string>();
    for (const [j, event] of trace.events.entries()) {
      if (visited.has(event.step) || ["rejected", "failed", "skipped", "rolled_back", "unknown"].includes(event.status)) {
        gaps.add("ambiguous-history:" + (i + 1));
        continue;
      }
      const hint = event.label && safeText(event.label) ? event.label : undefined;
      const kind = event.status === "approved" ? "approval" : event.status === "live" ? "live"
        : event.status === "delivered" ? "delivery" : event.kind ?? classify(hint ?? event.step).kind;
      const after = event.requires ? event.requires.map(step => visited.get(step)).filter((ref): ref is string => !!ref)
        : previous ? [previous] : [];
      if (event.requires && after.length !== event.requires.length) gaps.add("unresolved-history-dependency:" + (i + 1));
      previous = add({ type: "history", location: "trace:" + (i + 1) + "/event:" + (j + 1),
        step: event.step, kind, environment: event.environment, versioned: Boolean(event.version), after, hint });
      visited.set(event.step, previous);
    }
  }
  // Keep like-named steps in different environments separate, preserving the platform's event IDs.
  const distinctEnvironments = new Map<string, Set<string>>();
  for (const s of sources) {
    if (!s.step || !s.environment) continue;
    if (!distinctEnvironments.has(s.step)) distinctEnvironments.set(s.step, new Set());
    distinctEnvironments.get(s.step)!.add(s.environment);
  }
  for (const row of sources) {
    if (row.type === "history" || !row.step) continue;
    const related = sources.filter(s => s.type === "history" && s.kind === row.kind &&
      classify(s.hint ?? s.step!).step === row.step && s.environment === row.environment);
    const ids = new Set(related.map(s => s.step!));
    if (ids.size === 1) row.step = related[0]!.step;
    else if (!ids.size && row.environment && (distinctEnvironments.get(row.step)?.size ?? 0) > 1) {
      row.step += "-" + row.environment;
    }
  }
  if (!sources.some(s => s.type === "sop")) gaps.add("no-sop");
  if (!sources.some(s => s.type === "repository")) gaps.add("no-repository-evidence");
  return { sources, checks, gaps, sourceDigest: digest([fingerprints, history]) };
}
