import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { createFactoryKernel } from "../src/kernel/kernel.js";
import { createPaClient } from "../src/pa/client.js";
import { startPaDelegation } from "../src/pa/delegation.js";

const scope = { factoryId: "factory", projectId: "project", callerId: "assistant" };
const operations = ["capabilities", "submit", "get", "list", "events", "revise", "cancel", "exceptions"];
const request = { op: "submit", requirementId: "brief", expectedRevision: 0, idempotencyKey: "first",
  intent: { goal: "Create greeting", constraints: ["Only text"], deliveryTarget: {level:"local"},
    acceptance: [{criterionId:"greeting",text:"The greeting is Hello"}] } };
const get = { op: "get", requirementId: "brief" };
const plan = { execution:"managed" as const, checks:[{criterionId:"greeting",layer:"deterministic" as const,name:"hello"}] };

async function fixture(t: TestContext, riskLevel: "green" | "yellow" = "green", commitMode = "verify-only") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"pa-delegation-"));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true, maxRetries:3 }));
  const repo = path.join(dir,"repo");
  fs.mkdirSync(repo);
  const git = (...args:string[]) => execFileSync("git",args,{cwd:repo,windowsHide:true,timeout:10000});
  git("init","-q","-b","main");
  git("-c","user.name=Test","-c","user.email=fixture@example.invalid","commit","-q","--allow-empty","-m","base");
  const scenarioPath=path.join(dir,"scenario.json");
  fs.writeFileSync(scenarioPath, JSON.stringify({ builds: { default: { operations: [
    {action:"write",path:"result.txt",content:"Hello"},
  ] } } }));
  const configPath=path.join(dir,"factory.json");
  const role={primary:"fake"};
  fs.writeFileSync(configPath, JSON.stringify({apiVersion:"software-factory/v1",kind:"FactoryConfig",
    metadata:{name:"Example"},providers:{fake:{kind:"mock",scenarioPath}},
    runtime:{runsDir:"runs",silentExecMode:"pythonw",commitMode},
    roles:{planner:role,builder:role,reviewer:role}}));
  const kernel=createFactoryKernel({homeDir:path.join(dir,"home"),autoSeedDefaultFactory:false});
  kernel.factories.register({id:scope.factoryId,configPath});
  kernel.projects.upsert({id:scope.projectId,repo,config:{apiVersion:"software-factory/v1",kind:"ProjectConfig",
    metadata:{id:scope.projectId,name:"Demo"},target:{repo,baseBranch:"main"},defaults:{
      riskLevel,scope:{allowedPaths:["result.txt"]},gates:{
        deterministic:[{name:"hello",command:"node -e \"require('node:assert').equal(require('node:fs').readFileSync('result.txt','utf8'),'Hello')\"" }],
        review:{enabled:true,requireApprove:true},
      },
    }}},scope.factoryId);
  const token=randomBytes(32).toString("hex");
  const grants=()=>[{token,scope,operations}];
  const open=async()=>{
    const service=await startPaDelegation({kernel,grants});
    t.after(()=>service.close());
    return { service, client:createPaClient({ url:service.url, token, scope, timeoutMs:30000 }) };
  };
  return { kernel, open, grants, ...await open() };
}

test("PA submit stays inert, duplicate host claims dispatch once, missing artifacts reopen the same revision", async t=>{
  const {kernel,open,service,client}=await fixture(t);
  const [first,retry]=await Promise.all([client.request(request),client.request(request)]);
  assert.equal(first.body.outcome,"accepted");
  assert.deepEqual(first.body,retry.body);
  const snapshot=await client.request(get);
  assert.equal(snapshot.body.status,"accepted");
  assert.equal(kernel.sessions.list({factoryId:scope.factoryId}).length,0);
  const dispatch=()=>service.dispatch(scope,"brief",1,plan);
  const runs=await Promise.all([dispatch(),dispatch()]);
  assert.equal(runs.filter(Boolean).length,1);
  const done=await client.request(get);
  assert.equal(done.body.status,"completed", JSON.stringify(done));
  const row=done.body.criteria[0];
  assert.equal(row.criterionId,"greeting");
  assert.equal(row.local.status,"passed");
  assert.equal(row.live.status,"unknown");
  assert.equal(row.delivery.status,"unknown");
  assert.ok(!JSON.stringify(done).includes("worktree"));
  const detail=await kernel.sessions.get(row.runId,scope.factoryId);
  const file=path.join(detail.state.worktreePath,"result.txt");
  assert.equal(fs.readFileSync(file,"utf8"),"Hello");
  const events=await client.request({op:"events",requirementId:"brief",after:snapshot.body.cursor,limit:20});
  assert.equal(events.body.next.seq,done.body.cursor.seq);
  await service.close();
  const again=await open();
  assert.equal((await again.client.request(request)).body.revision,1);
  assert.equal(await again.service.dispatch(scope,"brief",1,plan),false);
  assert.equal(kernel.sessions.list({factoryId:scope.factoryId}).length,1);
  fs.writeFileSync(file,"tampered");
  for (const body of [get, { op: "list", limit: 5 }]) {
    assert.equal((await again.client.request(body)).body.code, "unavailable");
  }
  await again.service.refresh(scope);
  assert.equal((await again.client.request(get)).body.status,"reopened");
});

test("an unmatched criterion, stale revision or cancellation cannot start work", async t=>{
  const {kernel,service,client}=await fixture(t);
  await client.request(request);
  await assert.rejects(service.dispatch(scope,"brief",1,{...plan,checks:[]}));
  const revised=await client.request({...request,op:"revise",expectedRevision:1,idempotencyKey:"update"});
  assert.equal(revised.body.revision,2);
  assert.equal(await service.dispatch(scope,"brief",1,plan),false);
  await client.request({op:"cancel",requirementId:"brief",expectedRevision:2,idempotencyKey:"stop"});
  await service.refresh(scope);
  assert.equal((await client.request(get)).body.status,"cancelled");
  assert.equal(await service.dispatch(scope,"brief",2,plan),false);
  assert.equal(kernel.sessions.list({factoryId:scope.factoryId}).length,0);
});

test("PA rejects auto-commit and checks the current revision grant before dispatch", async t => {
  const first = await fixture(t, "green", "commit");
  await first.client.request(request);
  await assert.rejects(first.service.dispatch(scope, "brief", 1, plan), /verify-only/);
  assert.equal(first.service.pending(scope).length, 1);
  const second = await fixture(t);
  await second.client.request(request);
  await second.client.request({ ...request, op: "revise", expectedRevision: 1, idempotencyKey: "second" });
  const grant = { ...second.grants()[0]!, operations: ["submit"] };
  const restricted = await startPaDelegation({ kernel: second.kernel, grants: () => [grant] });
  t.after(() => restricted.close());
  await assert.rejects(restricted.dispatch(scope, "brief", 2, plan), /grant/);
  assert.equal(second.kernel.sessions.list({ factoryId: scope.factoryId }).length, 0);
});

test("cancellation checks ownership and never repeats an ambiguous kernel cancellation", async t => {
  const { kernel, client, service, open } = await fixture(t, "yellow");
  await client.request(request);
  await service.dispatch(scope, "brief", 1, plan);
  assert.equal((await client.request(get)).body.status, "blocked");
  const cancel = { op: "cancel", requirementId: "brief", expectedRevision: 1, idempotencyKey: "stop" };
  const original = kernel.sessions.get;
  const spy = t.mock.method(kernel.sessions, "cancel", async () => { throw Error("lost reply"); });
  const wrong = t.mock.method(kernel.sessions, "get", async (...args: Parameters<typeof original>) => {
    const detail = await original(...args);
    detail.state.projectId = "unrelated";
    return detail;
  });
  const ack = await client.request(cancel);
  assert.equal(ack.body.outcome, "cancel_requested");
  assert.equal(spy.mock.callCount(), 0);
  wrong.mock.restore();
  await service.refresh(scope);
  assert.equal(spy.mock.callCount(), 1);
  await service.close();
  const again = await open();
  await again.client.request(cancel);
  await again.service.refresh(scope);
  assert.equal(spy.mock.callCount(), 1);
  assert.equal((await again.client.request(get)).body.status, "cancel_requested");
});

test("local delegation refuses unsupported targets before admission and preserves idempotency", async t => {
  const { client, service } = await fixture(t);
  const external = { ...request, intent: { ...request.intent,
    deliveryTarget: { level: "delivery", target: "store", version: "release" } } };
  assert.equal((await client.request(external)).body.code, "invalid_request");
  assert.equal(service.pending(scope).length, 0);
  assert.equal((await client.request(request)).body.code, "idempotency_conflict");
  assert.equal((await client.request({ ...request, idempotencyKey: "local" })).body.outcome, "accepted");
  const revise = { ...external, op: "revise", expectedRevision: 1, idempotencyKey: "publish" };
  assert.equal((await client.request(revise)).body.code, "invalid_request");
  assert.equal((await client.request(get)).body.revision, 1);
});
