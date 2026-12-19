// Opt-in integration test. All inputs are generated, with external checks outside the coding workspace.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CODEX_PATCH_SCHEMA } from "../dist/src/profiles/compiler.js";
import { applyFileOperations } from "../dist/src/workspace/patch-applier.js";
import { runWorkOrder } from "../dist/src/engine/orchestrator.js";
import { execSilent } from "../dist/src/exec/silent-exec.js";
import { extractJsonObject, buildGoalPrompt, toSanitizedSpecView, loadContextSnippets } from "../dist/src/adapters/prompts.js";
import { cases as core } from "./cases/core.mjs";
import { cases as features } from "./cases/features.mjs";
import { cases as reliability } from "./cases/reliability.mjs";

import { cases as research } from "./cases/research.mjs";
import { cases as performanceCases } from "./cases/performance.mjs";
import { cases as gaps } from "./cases/gaps.mjs";
const cases = [...core, ...features, ...reliability, ...research, ...performanceCases, ...gaps];
const sha = value => crypto.createHash("sha256").update(value).digest("hex");
const save = (file, data) => {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data, null, 2), { flag: "wx" });
};
async function command(cwd, cmd, args, options = {}) {
  const result = await execSilent({cwd, command:cmd, args, mode:"pythonw", timeoutSec:20, ...options});
  if (result.timedOut || result.exitCode !== 0) throw new Error("Failed " + path.basename(cmd) + " " + result.exitCode + ": " + result.stderr.slice(-350));
  return result.stdout.trim();
}
function prepare(root, item) {
  const repo = path.join(root,"repo");
  for (const [name,text] of Object.entries(item.files)) {
    assert.match(name, /^src\/[a-zA-Z0-9_.-]+\.mjs$/);
    save(path.join(repo,name),text);
  }
  save(path.join(root,"smoke.mjs"),item.smoke);
  save(path.join(root,"holdout",item.id,"verify.mjs"),item.holdout);
  return repo;
}

const model = "gpt-6.3-astra";
const timeoutSec = 120;
const extraArgs = ["--ignore-user-config","--disable","shell_tool","--disable","multi_agent","--json",
  "--enable","respect_system_proxy","-c",'windows.sandbox="elevated"'];
const guard = "This is an isolated JS exercise. Do not use tools, run commands, directly edit files or delegate. For implementation output only JSON with complete write operations (action, path, content) for changed files. Planner and reviewer follow their own requested output format. All source files are in the context. The evaluator runs tests separately. Keep the change minimal.";
// A case may need extra permission flags (for example isolated child processes) and a longer timeout.
async function check(cwd, file, repo, flags = [], timeoutSec = 10) {
  const result = await execSilent({ command: process.execPath, cwd, args: ["--permission", ...flags,
    "--allow-fs-read="+file, "--allow-fs-read="+path.join(repo,"src"),file,repo], mode:"pythonw", timeoutSec });
  return { ok:result.exitCode===0, assertion:result.stderr.includes("ERR_ASSERTION"), digest:sha(result.stderr.replaceAll(cwd,".")) };
}
async function verify(root,item,repo) {
  const flags = item.checkFlags ?? [];
  const timeoutSec = item.checkTimeoutSec ?? 10;
  const smoke = await check(root,path.join(root,"smoke.mjs"),repo,flags,timeoutSec);
  const holdout = await check(root,path.join(root,"holdout",item.id,"verify.mjs"),repo,flags,timeoutSec);
  return {smoke,holdout};
}
function usage(trace) {
  return trace.split(/\r?\n/).filter(l=>l.startsWith("{")).flatMap(line=>{
    try {const event=JSON.parse(line);return event.type==="turn.completed" && event.usage?[event.usage]:[];}
    catch {return [];}
  });
}

const modes = ["harness","native","managed"];
const version = "triplet-patch-v1";
async function runArm(root, item, mode, codex, cliVersion, trialId, position) {
  fs.mkdirSync(root);
  const repo = prepare(root,item);
  const git = (...args) => command(repo, "git", args);
  await git("init","-q","-b","main");
  await git("config","core.autocrlf","false");
  await git("add","src");
  await git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","-c","commit.gpgSign=false","commit","-qm","base");
  const base=await git("rev-parse","HEAD^{tree}");
  const provider = { kind:"local-cli", preset:"codex", codexBuildMode:"patch", command:codex, model,
    reasoningEffort:"low", timeoutSec, extraArgs };
  const configPath = path.join(root,"factory.yaml"), specPath = path.join(root,"spec.yaml");
  const roles = Object.fromEntries(["planner","builder","reviewer"].map(id => [id,{primary:"worker"}]));
  save(configPath, {apiVersion:"software-factory/v1",kind:"FactoryConfig",metadata:{name:"bench"},
    runtime:{runsDir:"runs",commitMode:"verify-only",transportMode:"local-only",silentExecMode:"pythonw"},
    providers:{worker:provider}, roles});
  const names = Object.keys(item.files);
  const smoke = path.join(root,"smoke.mjs");
  const spec = {
    apiVersion:"software-factory/v1",kind:"WorkOrder",
    metadata:{id:item.id,title:item.id,riskLevel:"green"},
    target:{repo,baseBranch:"main"},
    execution:{mode:mode==="managed"?"managed":"native"},
    intent:{goal:item.goal,requirements:[...item.requirements, guard],contextFiles:names},
    scope:{allowedPaths:names,forbiddenPaths:["holdout/**",".env*"]},
    gates:{
      deterministic:[{name:"smoke",command:'node --permission --allow-fs-read="'+smoke+'" --allow-fs-read=src "'+smoke+'" .',timeoutSec:10}],
      holdout:[{name:"independent",type:"command",command:'node --permission --allow-fs-read=verify.mjs --allow-fs-read="{{worktree}}/src" verify.mjs "{{worktree}}"',redactOutputOnFailure:true,timeoutSec:10}],
      review:{enabled:mode==="managed",requireApprove:true}
    },
    limits:{maxRepairRounds:1, stepTimeoutSec:timeoutSec}
  };
  save(specPath,spec);
  const runId = [trialId,item.id,mode].join("-");
  const conditions = sha(JSON.stringify({version,base,item,model,cliVersion,extraArgs,timeoutSec,guard,schema:CODEX_PATCH_SCHEMA,node:process.version,effort:"low"}));
  let worktree=repo, status, calls=[], stageMs=[], completed=null, repairRounds=0, checks=[];
  const start=performance.now();
  if(mode==="harness") {
    const schema=path.join(root,"build-output.schema.json");
    save(schema,CODEX_PATCH_SCHEMA);
    const args=["exec","-","-C",repo,"-s","read-only","--ephemeral","--skip-git-repo-check","-o",path.join(root,"last.txt"),
      "--model",model,"-c","model_reasoning_effort=low","--output-schema",schema,...extraArgs];
    const stdin=buildGoalPrompt({specView:toSanitizedSpecView(spec),contextSnippets:loadContextSnippets(repo,names)},true,true);
    const result=await execSilent({command:codex,args,stdin,cwd:repo,mode:"pythonw",timeoutSec});
    save(path.join(root,"cli.log"),result.stdout+"\n"+result.stderr);
    calls=usage(result.stdout);
    stageMs=[{stage:"build",ms:result.durationMs}];
    status=result.timedOut?"timeout":result.exitCode===0?"returned":"cli_error";
    if(status!=="returned") completed=false;
    else {
      try {
        const {operations} = extractJsonObject(fs.readFileSync(path.join(root,"last.txt"),"utf8"));
        assert(Array.isArray(operations) && operations.length && new Set(operations.map(op=>op.path)).size===operations.length && operations.every(op=>
          op.action==="write" && names.includes(op.path) && typeof op.content==="string"));
        applyFileOperations({worktreePath:repo, operations, allowedPaths:names});
        completed=true;
      } catch {status="invalid_patch"; completed=false;}
    }
  } else {
    const receipt=await runWorkOrder({configPath,specPath,homeDir:path.join(root,"home"),runId});
    status=receipt.status;
    completed=status==="passed";
    repairRounds=receipt.repairRounds;
    checks=receipt.checks.map(c=>[c.layer,c.passed]);
    worktree=receipt.workspace.worktreePath;
    const logDir=path.join(root,"runs",runId,"logs");
    if(fs.existsSync(logDir)) for(const name of fs.readdirSync(logDir).filter(n=>n.startsWith("local-cli-"))) {
      const log=fs.readFileSync(path.join(logDir,name),"utf8");
      calls.push(...usage(log.split("--- STDOUT ---")[1]?.split("--- STDERR ---")[0]??""));
      stageMs.push({stage:name.split("-")[2],ms:Number(log.match(/durationMs: (\d+)/)?.[1])});
    }
  }
  const returnMs=Math.round(performance.now()-start);
  const exists=fs.existsSync(path.join(worktree,"src"));
  const verdict=exists?await verify(root,item,worktree):null;
  const changed=exists?(await command(worktree,"git",["status","--porcelain","-uall"])).split(/\r?\n/).filter(Boolean).map(s=>s.trim().replace(/^\S+\s+/,"")):[];
  const scoped=changed.length>0 && changed.every(name=>names.includes(name));
  const accepted=Boolean(scoped && verdict?.smoke.ok && verdict?.holdout.ok);
  const output=exists?sha(JSON.stringify(names.map(file=>fs.existsSync(path.join(worktree,file))?sha(fs.readFileSync(path.join(worktree,file))):null))):null;
  const durationMs=Math.round(performance.now()-start);
  const detail={runId,position,returnMs,verifiedMs:durationMs,conditions,model,cliVersion,base,status,output,scoped,verdict,checks,stageMs,calls};
  const row={runId,trialId,conditions,mode,scenarioId:item.id,source:"real",evidenceRef:sha(JSON.stringify(detail)),
    completed,accepted,durationMs,interventions:0,repairRounds,costUsd:null};
  save(path.join(root,"result.json"),{row,detail});
  console.log(JSON.stringify({runId,status,durationMs,accepted,checks,calls:calls.length}));
  return {row,detail};
}

const [action,dir,selection,trialId,executable,offset,arm] = process.argv.slice(2);
if (!["check","run-live"].includes(action) || !dir || !path.isAbsolute(dir) || /[%"!&|<>^]/.test(dir)) {
  throw new Error("Provide check or run-live and a fresh absolute experiment directory.");
}
if (arm && !modes.includes(arm)) throw new Error("Unknown arm");
assert(/^[012]$/.test(offset??"0"));
const selected = selection==="all" ? cases : selection.split(",").map(id=>cases.find(c=>c.id===id));
assert(selected.every(Boolean) && new Set(selected).size === selected.length);
fs.mkdirSync(dir);
if(action==="check"){
  for(const item of selected){
    const root = path.join(dir,item.id);
    const result=await verify(root,item,prepare(root,item));
    console.log(item.id,result.smoke.assertion,result.holdout.assertion);
    assert(item.id === "indexed-lookup" ? result.smoke.ok : result.smoke.assertion);
    assert(result.holdout.assertion);
  }
} else {
  assert.match(trialId,/^[a-z][a-z0-9-]{1,18}$/);
  assert(path.isAbsolute(executable));
  const cliVersion=await command(dir,executable,["--version"]);
  assert.match(cliVersion,/^codex-cli /);
  for(const [index,item] of selected.entries()) {
    for(let position=0;position<3;position++){
      const mode=modes[(Number(offset??0)+index+position)%3];
      if(arm && mode!==arm) continue;
      const root=path.join(dir,item.id+"-"+mode);
      console.log("START",item.id,mode,new Date().toISOString());
      const {detail}=await runArm(root,item,mode,executable,cliVersion,trialId,position);
      if(!detail.calls.length || ["cli_error","timeout","failed_error"].includes(detail.status)){
        throw new Error("Inspect the original run before resuming: "+detail.runId);
      }
    }
  }
}
