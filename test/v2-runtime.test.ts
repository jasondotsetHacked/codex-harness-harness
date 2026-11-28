import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import test, { type TestContext } from "node:test";
import { referenceCapabilities, researchDefinition, researchHandlers, sourceGrant } from "../src/v2/reference.js";
import { WorkRuntime, UncertainExecution, type StepContext, type WorkflowDefinition } from "../src/v2/runtime.js";
import { Store, type Agent } from "../src/v2/store.js";
import { WorkScheduler } from "../src/v2/scheduler.js";

const assignments = { planner: "planner", researcher: "researcher", reviewer: "reviewer" };
const objective = {
  title: "Assess reproducibility", description: "Compare criteria for evaluating research reproducibility.",
  acceptanceCriteria: ["Use approved evidence only."], idempotencyKey: "command-1",
  workflowKey: researchDefinition.key, agentIds: assignments, teamId: "research"
};
const actor = "owner";
const workspace = "local";

async function seeded(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "chh-work-"));
  const store = new Store(directory);
  const connections = [store];
  t.after(async () => {
    for (const connection of connections) connection.close();
    await rm(directory, { recursive: true, force: true });
  });
  store.owner(workspace);
  store.owner("other");
  for (const [slot, capability] of Object.entries(referenceCapabilities)) {
    const agent: Agent = {
      id: slot, name: slot, role: slot, description: "", instructions: "Follow the workflow.",
      capabilities: [capability], tools: slot === "researcher" ? [sourceGrant] : [], concurrency: 1, model: "fixture",
      teamIds: ["research"], environment: "none", status: "active", revision: 0
    };
    store.tx(() => store.saveAgent(workspace, actor, agent));
  }
  return {
    directory, store,
    reopen() {
      const fresh = new Store(directory);
      connections.push(fresh);
      return fresh;
    }
  };
}

test("offline reference uses persisted planning, independent review and the accepted correction artifact", async (t) => {
  const { store, reopen } = await seeded(t);
  const runtime = new WorkRuntime(store, researchHandlers(0));
  runtime.installDefinition(workspace, actor, researchDefinition);
  const first = runtime.startObjective(workspace, actor, { ...objective, requireApproval: true });
  assert.deepEqual(runtime.startObjective(workspace, actor, { ...objective, requireApproval: true }), first);
  assert.throws(() => runtime.startObjective(workspace, actor, { ...objective, title: "Changed" }), /Idempotency/);
  const approval = runtime.snapshot(workspace).workApprovals[0];
  assert.equal(approval.target, objective.title);
  assert.equal(approval.description, objective.description);
  assert.equal(await runtime.runOnce(), false);
  assert.throws(() => runtime.decideWorkApproval("other", actor, approval.id, true), /Unknown/);
  runtime.decideWorkApproval(workspace, actor, approval.id, true);
  assert.equal(await runtime.runOnce(), true);
  runtime.installDefinition(workspace, actor, { ...researchDefinition, version: 2, name: "A future definition" });
  const worker = new WorkRuntime(reopen(), researchHandlers(0));
  for (let index = 0; index < 4; index++) assert.equal(await worker.runOnce(), true);
  assert.equal(await worker.runOnce(), false);
  const snapshot = runtime.snapshot(workspace);
  assert.equal(snapshot.objectives[0].status, "completed");
  assert.equal(snapshot.workflows[0].definitionVersion, 1);
  const collect = snapshot.tasks.find((task) => task.stepId === "collect")!;
  const review = snapshot.tasks.find((task) => task.stepId === "review")!;
  const verify = snapshot.tasks.find((task) => task.stepId === "verify")!;
  assert.equal(collect.title, "Prepare the research brief");
  assert.ok(collect.acceptanceCriteria.includes(objective.acceptanceCriteria[0]));
  assert.notEqual(collect.agentId, review.agentId);
  assert.equal(review.output.accepted, false);
  assert.equal(verify.output.accepted, true);
  assert.equal(snapshot.attempts.length, 5);
  const final = store.readArtifact(workspace, snapshot.workflows[0].finalArtifactIds[0]);
  assert.match(final.content, /provenance/);
  assert.match(final.content, /comparison/);
  assert.match(final.content, /Compare criteria for evaluating research reproducibility/);
  assert.throws(() => store.readArtifact("other", final.id), /not found/i);
  assert.equal(runtime.snapshot("other").attempts.length, 0);
  assert.equal(store.events(workspace, { type: "review.rejected" }).length, 1);
  assert.equal(store.events(workspace, { type: "review.accepted" }).length, 1);
  assert.ok(store.usage(workspace).every((usage) => usage.status === "confirmed" && usage.actualMicros === 0));
});

test("budget blocks atomic claims, and an expired local attempt is fenced and retried after restart", async (t) => {
  const { store, reopen } = await seeded(t);
  let now = 1000;
  const options = { now: () => now, leaseMs: 200 };
  const runtime = new WorkRuntime(store, researchHandlers(0), options);
  runtime.installDefinition(workspace, actor, researchDefinition);
  runtime.startObjective(workspace, actor, objective);
  store.tx(() => store.setBudget(workspace, actor, "workspace", workspace, 0));
  assert.equal(runtime.claim(), undefined);
  assert.equal(runtime.snapshot(workspace).workflows[0].status, "blocked");
  assert.equal(store.usage(workspace).length, 0);
  store.tx(() => store.setBudget(workspace, actor, "workspace", workspace, 2500));
  now += 2100;
  const claimed = runtime.claim()!;
  const restarted = new WorkRuntime(reopen(), researchHandlers(0), options);
  assert.equal(restarted.claim(), undefined);
  now += 210;
  assert.equal(restarted.reap(), 1);
  assert.equal(runtime.complete(claimed, { output: { tasks: [] } }), false);
  assert.equal(restarted.claim(), undefined);
  now += 510;
  assert.equal(await restarted.runOnce(), true);
  assert.equal(restarted.snapshot(workspace).attempts.length, 2);
  assert.equal(restarted.snapshot(workspace).tasks.find((task) => task.stepId === "plan")?.status, "completed");
});

test("multiple workers racing through independent SQLite connections claim one task once", { timeout: 10_000 }, async (t) => {
  const { store, directory } = await seeded(t);
  const runtime = new WorkRuntime(store);
  runtime.installDefinition(workspace, actor, researchDefinition);
  runtime.startObjective(workspace, actor, objective);
  const barrier = new SharedArrayBuffer(8);
  const state = new Int32Array(barrier);
  const data = {
    directory, barrier,
    store: new URL("../src/v2/store.js", import.meta.url).href,
    runtime: new URL("../src/v2/runtime.js", import.meta.url).href,
    reference: new URL("../src/v2/reference.js", import.meta.url).href
  };
  const script = `
    const { parentPort, workerData: data } = require("node:worker_threads");
    (async () => {
      const { Store } = await import(data.store);
      const { WorkRuntime } = await import(data.runtime);
      const { researchHandlers } = await import(data.reference);
      const store = new Store(data.directory);
      const runtime = new WorkRuntime(store, researchHandlers(0));
      const state = new Int32Array(data.barrier);
      Atomics.add(state, 0, 1);
      parentPort.postMessage("ready");
      Atomics.wait(state, 1, 0, 5000);
      try { parentPort.postMessage(runtime.claim()?.attemptId ?? null); } finally { store.close(); }
    })().catch(error => { throw error; });
  `;
  const workers = Array.from({ length: 2 }, () => new Worker(script, { eval: true, workerData: data }));
  t.after(async () => { await Promise.all(workers.map((worker) => worker.terminate())); });
  const claims = await Promise.all(workers.map((worker) => new Promise<string | null>((resolve, reject) => {
    worker.on("error", reject);
    worker.on("message", (value: string | null) => {
      if (value === "ready") {
        if (Atomics.load(state, 0) === workers.length) {
          Atomics.store(state, 1, 1);
          Atomics.notify(state, 1);
        }
      } else resolve(value);
    });
  })));
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(runtime.snapshot(workspace).attempts.length, 1);
  assert.equal(store.usage(workspace).length, 1);
});

test("emergency stop cancels active local work and queued work waits for a human resume", async (t) => {
  const { store } = await seeded(t);
  let signalStart!: () => void;
  const waiting = new Promise<void>((resolve) => { signalStart = resolve; });
  const runtime = new WorkRuntime(store, {
    ...researchHandlers(0),
    "research.plan": { run: async () => { signalStart(); return new Promise(() => {}); } }
  }, { leaseMs: 150 });
  runtime.installDefinition(workspace, actor, researchDefinition);
  const first = runtime.startObjective(workspace, actor, objective);
  const second = runtime.startObjective(workspace, actor, { ...objective, idempotencyKey: "command-2" });
  const work = runtime.runOnce();
  await waiting;
  assert.equal(runtime.requestEmergencyStop(workspace, actor).status, "stopping");
  assert.equal(runtime.claim(), undefined);
  await work;
  assert.deepEqual(runtime.status(workspace), { status: "stopped", active: 0, unresolved: 0 });
  assert.equal(runtime.snapshot(workspace).workflows.find((workflow) => workflow.id === first.workflowId)?.status, "cancelled");
  assert.equal(runtime.snapshot(workspace).workflows.find((workflow) => workflow.id === second.workflowId)?.status, "queued");
  assert.throws(() => runtime.startObjective(workspace, actor, { ...objective, idempotencyKey: "during-stop" }), /unavailable/);
  store.tx(() => store.setWorkspaceStatus(workspace, "running"));
  assert.ok(runtime.claim());
});

function externalDefinition(): WorkflowDefinition {
  return { key: "external-test", version: 1, name: "Provider contract fixture", steps: [{
    id: "submit", title: "Submit provider work", handler: "provider.run", slot: "planner", capabilities: ["work.plan"],
    live: true, maxAttempts: 2, reserveMicroUsd: 10_000
  }] };
}

test("known external work is reconciled without resubmission and unknown work retains budget", async (t) => {
  const { store, reopen } = await seeded(t);
  let now = 1000;
  let submits = 0;
  let recovered = 0;
  const runtimeOptions = { now: () => now, leaseMs: 150, liveHandlers: {
    "provider.run": {
      async run({ checkpoint }: StepContext) {
        submits++;
        checkpoint(submits === 1 ? "durable-provider-handle" : "missing-provider-session");
        throw new UncertainExecution("Network lost after submission");
      },
      async reconcile({ claim }: { claim: { remoteHandle?: string } }) {
        if (claim.remoteHandle !== "durable-provider-handle") throw new UncertainExecution("Provider session is unconfirmed");
        recovered++;
        return { output: { validated: true }, usage: { actualMicroUsd: 500 } };
      }
    }
  } };
  const queue = new WorkRuntime(store, {}, runtimeOptions);
  const definition = externalDefinition();
  queue.installDefinition(workspace, actor, definition);
  const request = { ...objective, workflowKey: definition.key, agentIds: { planner: "planner" }, mode: "live" as const };
  const one = queue.startObjective(workspace, actor, request);
  queue.decideWorkApproval(workspace, actor, queue.snapshot(workspace).workApprovals[0].id, true);
  assert.equal(await queue.runOnce(), true);
  assert.equal(queue.snapshot(workspace).attempts[0].status, "uncertain");
  now += 1550;
  const restarted = new WorkRuntime(reopen(), {}, runtimeOptions);
  assert.equal(await restarted.runOnce(), true);
  assert.equal(queue.snapshot(workspace).workflows.find((workflow) => workflow.id === one.workflowId)?.status, "completed");
  assert.equal(submits, 1);
  assert.equal(recovered, 1);
  queue.startObjective(workspace, actor, { ...request, idempotencyKey: "missing-handle" });
  queue.decideWorkApproval(workspace, actor, queue.snapshot(workspace).workApprovals[0].id, true);
  await restarted.runOnce();
  for (let index = 0; index < 3; index++) {
    now += 1600;
    assert.equal(await restarted.runOnce(), true);
  }
  now += 20_000;
  assert.equal(await restarted.runOnce(), false);
  assert.equal(submits, 2);
  assert.equal(recovered, 1);
  assert.equal(queue.requestEmergencyStop(workspace, actor).status, "unresolved");
  assert.ok(store.usage(workspace).some((usage) => usage.status === "unresolved" && usage.reservedMicros === 10_000));
});

test("an expired live claim before submission releases its reservation, including after upgrade", async (t) => {
  const { store, reopen } = await seeded(t);
  let now = 1000;
  let submissions = 0;
  const options = { now: () => now, leaseMs: 150, liveHandlers: {
    "provider.run": {
      run({ checkpoint }: StepContext) {
        checkpoint("submitted-once");
        submissions++;
        return { usage: { actualMicroUsd: 250 } };
      }
    }
  } };
  const runtime = new WorkRuntime(store, {}, options);
  const definition = externalDefinition();
  runtime.installDefinition(workspace, actor, definition);
  store.setBudget(workspace, actor, "workspace", workspace, 10_000);
  const request = { ...objective, workflowKey: definition.key, agentIds: { planner: "planner" }, mode: "live" as const };
  runtime.startObjective(workspace, actor, request);
  runtime.decideWorkApproval(workspace, actor, runtime.snapshot(workspace).workApprovals[0].id, true);
  const lost = runtime.claim()!;
  assert.equal(lost.remoteHandle, undefined);

  now += 151;
  const restarted = new WorkRuntime(reopen(), {}, options);
  assert.equal(restarted.reap(), 1);
  assert.equal(store.usage(workspace).find(row => row.attemptId === lost.attemptId)?.actualMicros, 0);
  now += 500;
  assert.equal(await restarted.runOnce(), true);
  assert.equal(submissions, 1);

  store.setBudget(workspace, actor, "workspace", workspace, 10_250);
  runtime.startObjective(workspace, actor, { ...request, idempotencyKey: "legacy" });
  runtime.decideWorkApproval(workspace, actor, runtime.snapshot(workspace).workApprovals[0].id, true);
  const legacy = runtime.claim()!;
  store.tx(() => {
    store.db.prepare("UPDATE v2_attempts SET status='uncertain',owner=NULL,leaseUntil=NULL WHERE id=?").run(legacy.attemptId);
    store.db.prepare("UPDATE v2_tasks SET status='uncertain' WHERE id=?").run(legacy.taskId);
    store.settle(workspace, legacy.attemptId, null);
  });
  assert.equal(runtime.requestEmergencyStop(workspace, actor).status, "unresolved");
  assert.equal(await restarted.runOnce(), false);
  assert.deepEqual(runtime.status(workspace), { status: "stopped", active: 0, unresolved: 0 });
  assert.equal(store.usage(workspace).find(row => row.attemptId === legacy.attemptId)?.actualMicros, 0);
  assert.equal(submissions, 1);
});

test("cyclic definitions and a reviewer assigned as the researcher are rejected", async (t) => {
  const { store } = await seeded(t);
  const runtime = new WorkRuntime(store);
  const cycle = structuredClone(researchDefinition);
  cycle.steps[0].needs = ["verify"];
  assert.throws(() => runtime.installDefinition(workspace, actor, cycle), /Circular/);
  runtime.installDefinition(workspace, actor, researchDefinition);
  store.tx(() => {
    const agent = store.agent(workspace, "researcher");
    store.saveAgent(workspace, actor, { ...agent, capabilities: [...agent.capabilities, referenceCapabilities.reviewer] });
  });
  assert.throws(() => runtime.startObjective(workspace, actor,
    { ...objective, agentIds: { ...assignments, reviewer: "researcher" } }), /independent/);
});



test("a known in-flight external operation reconciles to terminal after emergency stop", async (t) => {
  const { store, reopen } = await seeded(t);
  let now = 1000;
  let cancellations = 0;
  let announce!: () => void;
  const started = new Promise<void>((resolve) => { announce = resolve; });
  const config = { now: () => now, leaseMs: 150, liveHandlers: {
    "provider.run": {
      async run({ checkpoint }: StepContext) {
        checkpoint("known-turn");
        announce();
        return new Promise<never>(() => {});
      },
      async cancel({ claim }: StepContext) {
        assert.equal(claim.remoteHandle, "known-turn");
        return ++cancellations === 2;
      }
    }
  } };
  const queue = new WorkRuntime(store, {}, config);
  const definition = externalDefinition();
  queue.installDefinition(workspace, actor, definition);
  const run = queue.startObjective(workspace, actor,
    { ...objective, workflowKey: definition.key, agentIds: { planner: "planner" }, mode: "live" });
  queue.decideWorkApproval(workspace, actor, queue.snapshot(workspace).workApprovals[0].id, true);
  const active = queue.runOnce();
  await started;
  assert.equal(queue.requestEmergencyStop(workspace, actor).status, "stopping");
  await active;
  assert.equal(queue.status(workspace).status, "unresolved");
  now += 1600;
  assert.equal(await new WorkRuntime(reopen(), {}, config).runOnce(), true);
  assert.equal(queue.status(workspace).status, "stopped");
  assert.equal(queue.snapshot(workspace).workflows.find(({ id }) => id === run.workflowId)?.status, "cancelled");
  assert.equal(cancellations, 2);
  assert.equal(store.usage(workspace)[0].status, "unresolved", "billing remains unsettled after execution terminates");
});

test("approval is withdrawn if elapsed objective deadline precludes execution", async (t) => {
  const { store } = await seeded(t);
  let now = 1000;
  const runtime = new WorkRuntime(store, researchHandlers(0), { now: () => now });
  runtime.installDefinition(workspace, actor, researchDefinition);
  runtime.startObjective(workspace, actor, { ...objective, requireApproval: true, deadlineAt: 5000 });
  const approvalId = runtime.snapshot(workspace).workApprovals[0].id;
  now = 6000;
  assert.equal(await runtime.runOnce(), false);
  const snapshot = runtime.snapshot(workspace);
  assert.equal(snapshot.objectives[0].status, "failed");
  assert.equal(snapshot.workApprovals[0].status, "cancelled");
  assert.equal(snapshot.attempts.length, 0);
  assert.throws(() => runtime.decideWorkApproval(workspace, actor, approvalId, true), /already/);
});

test("revoking a scoped evidence grant blocks tool invocation in the next attempt", async (t) => {
  const { store } = await seeded(t);
  const runtime = new WorkRuntime(store, researchHandlers(0));
  runtime.installDefinition(workspace, actor, researchDefinition);
  runtime.startObjective(workspace, actor, objective);
  assert.equal(await runtime.runOnce(), true);
  store.tx(() => {
    const agent = store.agent(workspace, assignments.researcher);
    store.saveAgent(workspace, actor, { ...agent, tools: [] });
  });
  assert.equal(await runtime.runOnce(), true);
  const snapshot = runtime.snapshot(workspace);
  const attempt = snapshot.attempts.find((row) => row.agentId === assignments.researcher)!;
  assert.equal(attempt.status, "failed");
  assert.match(attempt.error ?? "", /Tool access denied/);
  assert.equal(attempt.toolCalls, 0);
  assert.equal(store.artifacts(workspace).length, 0);
});

test("schedules coalesce missed occurrences, retain pinned workflow version, and respect workspace stops", async (t) => {
  const { store, reopen } = await seeded(t);
  let now = 1000;
  const options = { now: () => now };
  const runtime = new WorkRuntime(store, researchHandlers(0), options);
  const scheduler = new WorkScheduler(store, runtime, options);
  runtime.installDefinition(workspace, actor, researchDefinition);
  const { idempotencyKey: _key, ...scheduled } = objective;
  const item = scheduler.create(workspace, actor, {
    title: "Regular evidence review", at: 2000, everyMs: 60_000, maxRuns: 2, objective: scheduled
  });
  runtime.installDefinition(workspace, actor, { ...researchDefinition, version: 2 });
  runtime.requestEmergencyStop(workspace, actor);
  now = 125_000;
  assert.equal(scheduler.tick(), 0);
  store.tx(() => store.setWorkspaceStatus(workspace, "running"));
  const freshStore = reopen();
  const restarted = new WorkScheduler(freshStore, new WorkRuntime(freshStore, {}, options), options);
  assert.equal(restarted.tick(), 1);
  assert.equal(scheduler.tick(), 0);
  assert.equal(restarted.list(workspace)[0].nextAt, 182_000);
  assert.equal(runtime.snapshot(workspace).workflows[0].definitionVersion, 1);
  assert.equal(runtime.snapshot(workspace).attempts.length, 0);
  assert.throws(() => restarted.history("other", item.id), /not found/i);
  restarted.setPaused(workspace, actor, item.id, true);
  now = 182_000;
  assert.equal(restarted.tick(), 0);
  restarted.setPaused(workspace, actor, item.id, false);
  assert.equal(restarted.tick(), 1);
  assert.equal(restarted.list(workspace)[0].status, "finished");
  assert.equal(restarted.history(workspace, item.id).length, 2);
  assert.equal(runtime.snapshot(workspace).workflows.length, 2);
  now += 600_000;
  assert.equal(restarted.tick(), 0);
});


test("one-time schedules preserve failure history without re-queuing lost eligibility", async (t) => {
  const { store } = await seeded(t);
  let now = 1000;
  const options = { now: () => now };
  const runtime = new WorkRuntime(store, researchHandlers(0), options);
  const scheduler = new WorkScheduler(store, runtime, options);
  runtime.installDefinition(workspace, actor, researchDefinition);
  const { idempotencyKey: _key, ...scheduled } = objective;
  const item = scheduler.create(workspace, actor, { title: "One-time review", at: 2000, objective: scheduled });
  store.tx(() => {
    const agent = store.agent(workspace, assignments.planner);
    store.saveAgent(workspace, actor, { ...agent, status: "suspended" });
  });
  now = 2000;
  assert.equal(scheduler.tick(), 1);
  assert.equal(runtime.snapshot(workspace).workflows.length, 0);
  assert.equal(scheduler.history(workspace, item.id)[0].status, "failed");
  assert.equal(scheduler.list(workspace)[0].status, "finished");
  assert.throws(() => scheduler.setPaused(workspace, actor, item.id, false), /finished/);
  assert.equal(scheduler.tick(), 0);
});
