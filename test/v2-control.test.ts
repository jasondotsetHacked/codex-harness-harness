import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { ControlPlane } from "../src/v2/control.js";
import { coreHandlers } from "../src/v2/core.js";
import { liveHandlers } from "../src/v2/live.js";
import { researchHandlers } from "../src/v2/reference.js";
import { WorkRuntime } from "../src/v2/runtime.js";
import { v2Server } from "../src/v2/server.js";
import { Store } from "../src/v2/store.js";
import { mockAgents } from "./mock-agents.js";

function storage(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), "chh-v2-api-"));
  const store = new Store(path);
  t.after(() => {
    store.close();
    rmSync(path, { recursive: true, force: true });
  });
  return store;
}

test("V2 HTTP enforces authentication, origin, role, artifact isolation and SSE cursors", async t => {
  const store = storage(t);
  const token = store.owner();
  const foreign = store.owner("another");
  const runtime = new WorkRuntime(store, researchHandlers(0));
  const control = new ControlPlane(store, runtime);
  const server = v2Server(control, 4780);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const route = async (path: string, header: Record<string, string> = {}, payload?: unknown, method?: string, signal?: AbortSignal) => {
    // The raw client uses the published authority through the configured trusted-host override.
    const { request } = await import("node:http");
    return await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const req = request(base + "/api/v2" + path, { method: method ?? (payload === undefined ? "GET" : "POST"), signal,
        headers: { host: "127.0.0.1:4780", ...(payload === undefined ? {} : { "content-type": "application/json", "x-chh-action": "1" }), ...header } }, resolve);
      req.on("error", reject);
      req.end(payload === undefined ? undefined : JSON.stringify(payload));
    });
  };
  async function body(response: import("node:http").IncomingMessage) {
    let raw = "";
    for await (const chunk of response) raw += chunk;
    return JSON.parse(raw);
  }

  assert.equal((await route("/snapshot")).statusCode, 401);
  assert.equal((await route("/auth/login", { origin: "https://foreign.example" }, { token })).statusCode, 403);
  assert.equal((await route("/auth/login", { "x-chh-action": "" }, { token })).statusCode, 403);
  const login = await route("/auth/login", {}, { token });
  assert.equal(login.statusCode, 200);
  const cookie = login.headers["set-cookie"]![0];
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  assert.ok(!cookie.includes(token));
  assert.equal((await body(login)).member.role, "owner");
  const auth = { cookie: cookie.split(";")[0] };
  const viewer = await body(await route("/members", auth, { name: "Viewer", role: "viewer" }));
  const viewerHeader = { authorization: "Bearer " + viewer.token };

  assert.equal((await route("/teams/research", viewerHeader, {})).statusCode, 403);
  assert.equal((await route("/teams/research", auth, {})).statusCode, 200);
  const { id } = await body(await route("/conversations", auth, { title: "Evidence" }));
  const viewerState = await body(await route("/snapshot", viewerHeader));
  assert.equal(viewerState.conversations.length, 0);
  const request = { text: "Research meaningful source provenance", requestId: "test-1", requireApproval: true };
  const run = await body(await route("/conversations/" + id + "/messages", auth, request));
  assert.equal((await body(await route("/conversations/" + id + "/messages", auth, request))).workflowId, run.workflowId);
  assert.equal((await route("/conversations/" + id + "/messages", auth, { ...request, text: "changed" })).statusCode, 409);
  assert.equal(await runtime.runOnce(), false, "approval blocks claims");
  const snapshot = await body(await route("/snapshot", auth));
  const approval = snapshot.approvals[0];
  assert.equal(approval.description, request.text);
  assert.equal((await route("/approvals/" + approval.id, viewerHeader, { decision: "approve" })).statusCode, 403);
  assert.equal((await route("/approvals/" + approval.id, auth, { decision: "approve" })).statusCode, 200);

  assert.equal((await route("/snapshot?approvalPage=-1", auth)).statusCode, 400);
  const history = await body(await route("/snapshot?approvalPage=99", auth));
  assert.deepEqual(history.approvalQueue, { page: 0, pageSize: 50, total: 0 });
  assert.equal(history.approvals[0].status, "approved");

  const streamAbort = new AbortController();
  const stream = await route("/events?after=0", { ...auth, "last-event-id": String(snapshot.cursor) }, undefined, "GET", streamAbort.signal);
  assert.equal(stream.statusCode, 200);
  try {
    let received = "";
    for await (const chunk of stream) {
      received += chunk;
      const first = /id: (\d+)\ndata: (.*)\n\n/.exec(received);
      if (!first) continue;
      assert.ok(Number(first[1]) > snapshot.cursor);
      assert.match(JSON.parse(first[2]).type, /approval|workflow|task/);
      break;
    }
  } finally { streamAbort.abort(); }

  while (await runtime.runOnce()) { /* Drain deterministic work. */ }
  const final = await body(await route("/snapshot", auth));
  const artifactId = final.runs[0].finalArtifactIds[0];
  assert.equal(final.runs[0].status, "completed");
  assert.ok(final.events.some((event: { type: string }) => event.type === "review.rejected"));
  const artifact = await route("/artifacts/" + artifactId + "/content", auth);
  assert.equal(artifact.statusCode, 200);
  assert.match(String(artifact.headers["content-disposition"]), /^attachment/);
  assert.equal((await route("/artifacts/" + artifactId + "/content", { authorization: "Bearer " + foreign })).statusCode, 404);
  assert.equal((await route("/artifacts/%2e%2e%2fREADME.md/content", auth)).statusCode, 404);
  assert.equal((await route("/auth/logout", auth, {})).statusCode, 200);
  assert.equal((await route("/snapshot", auth)).statusCode, 401);
});

test("V2 live adapter reconciles a lost create through the pinned Agents API without resubmission", async t => {
  const store = storage(t);
  const { api, posted } = await mockAgents(t, undefined, { dropFirstCreate: true, answer: JSON.stringify({
    summary: "Document where claims originated and compare the conditions for gathering evidence.",
    limitations: ["Bundled sources describe methodology only."]
  }) });
  const token = store.owner();
  const owner = store.authenticate("Bearer " + token);
  let now = Date.now();
  const newRuntime = () => new WorkRuntime(store, researchHandlers(0), { liveHandlers: liveHandlers(store, api), now: () => now });
  let runtime = newRuntime();
  const control = new ControlPlane(store, runtime, true);
  control.installResearch(owner);
  control.budget(owner, { scope: "workspace", limitMicros: 70_000 });
  const conversation = control.conversation(owner, "Live contract fixture");
  const input = { text: "Research how to document provenance", requestId: "live-1", mode: "live", confirmLive: true };
  assert.throws(() => control.submit(owner, conversation.id, { ...input, confirmLive: false }), /Confirm the paid/);
  const run = control.submit(owner, conversation.id, input);
  assert.equal(await runtime.runOnce(), false);
  control.decide(owner, runtime.snapshot("local").workApprovals[0].id, true);
  assert.equal(await runtime.runOnce(), true); // Offline planning.
  assert.equal(await runtime.runOnce(), true); // Provider accepted the request and closed the stream before returning its ID.
  const interrupted = runtime.snapshot("local").attempts.find(attempt => attempt.status === "uncertain");
  assert.ok(interrupted);
  const researcher = store.agent("local", interrupted.agentId);
  control.updateAgent(owner, researcher.id, { tools: [] });
  runtime = newRuntime();
  now += 5000;
  assert.equal(await runtime.runOnce(), true);
  const recovered = runtime.snapshot("local").attempts.find(attempt => attempt.id === interrupted.id);
  assert.equal(recovered?.status, "completed");
  assert.equal(recovered?.toolCalls, interrupted.toolCalls);
  control.updateAgent(owner, researcher.id, { tools: researcher.tools });
  for (let i = 0; i < 16 && await runtime.runOnce(); i++) { /* Recover then run review and correction. */ }
  const view = runtime.snapshot("local");
  assert.equal(view.workflows.find(item => item.id === run.workflowId)?.status, "completed");
  assert.equal(posted.filter(item => item.path === "sessions").length, 2, "one draft session and one correction session");
  assert.equal(posted.filter(item => item.path === "").length, 1, "one saved researcher reused");
  const creation = posted.find(item => item.path === "sessions")?.payload as { spend_control: { limit: number } };
  assert.equal(creation.spend_control.limit, 1);
  const modelUsage = store.usage("local").filter(item => item.details.source === "openai_agents");
  assert.equal(modelUsage.length, 2);
  assert.ok(modelUsage.every(item => item.actualMicros === null && item.reservedMicros === 10_000));
});

test("approval pages preserve pending decisions and their scope after the run leaves recent history", t => {
  const store = storage(t);
  const owner = store.authenticate("Bearer " + store.owner());
  const foreign = store.authenticate("Bearer " + store.owner("elsewhere"));
  const runtime = new WorkRuntime(store, researchHandlers(0));
  const control = new ControlPlane(store, runtime);
  control.installResearch(owner);
  const conversation = control.conversation(owner, "Approval backlog");
  const text = "Review evidence for an older objective.";
  const start = (index: number) => control.submit(owner, conversation.id, {
    text, requestId: "request-" + index, requireApproval: true
  });
  const first = start(0);
  for (let index = 1; index <= 201; index++) {
    const { workflowId } = start(index);
    assert.ok(workflowId);
    const approval = store.db.prepare("SELECT id FROM v2_work_approvals WHERE workflowId=?").get(workflowId);
    control.decide(owner, String(approval?.id), false);
  }
  for (let index = 202; index <= 251; index++) start(index);

  const snapshot = control.snapshot(owner);
  assert.deepEqual(snapshot.approvalQueue, { page: 0, pageSize: 50, total: 51 });
  assert.ok(!snapshot.runs.some(run => run.id === first.workflowId));
  const oldest = snapshot.approvals[0];
  assert.equal(oldest.workflowId, first.workflowId);
  assert.equal(oldest.objectiveId, first.objectiveId);
  assert.equal(oldest.description, text);
  assert.equal(oldest.definitionVersion, 1);
  assert.equal(snapshot.approvals.filter(row => row.status === "rejected").length, 200);
  assert.equal(control.snapshot(owner, 1).approvals.filter(row => row.status === "pending").length, 1);
  assert.equal(control.snapshot(foreign).approvals.length, 0);
  control.decide(owner, oldest.id, true);
  assert.deepEqual(control.snapshot(owner, 1).approvalQueue, { page: 0, pageSize: 50, total: 50 });
});

test("event retention returns an explicit replay floor and redacts secret-like fields", t => {
  const store = storage(t);
  store.owner("busy");
  store.owner("quiet");
  store.tx(() => {
    for (let i = 0; i < 5130; i++) store.emit("busy", "test.event", "worker", "record",
      { index: i, token: "sensitive", explanation: "sk-proj-abcdefghijklmnop" });
  });
  assert.ok(store.eventFloor("busy") > 0);
  assert.equal(store.eventFloor("quiet"), 0);
  const last = store.events("busy", { limit: 1 })[0];
  assert.deepEqual(last.details, { index: 5129, token: "[redacted]", explanation: "[redacted]" });
  assert.equal(store.events("quiet").length, 1);
});

test("archetype revisions, teams, generic workflows and knowledge remain workspace-scoped", async t => {
  const store = storage(t);
  const owner = store.authenticate("Bearer " + store.owner());
  const foreign = store.authenticate("Bearer " + store.owner("elsewhere"));
  const runtime = new WorkRuntime(store, coreHandlers);
  const control = new ControlPlane(store, runtime);
  const archetype = {
    id: "note-writer", version: 1, name: "Note writer", role: "Writer", description: "Writes a note",
    instructions: "Record the objective", capabilities: ["note.write"]
  };
  control.publishArchetype(owner, archetype);
  control.publishArchetype(owner, { ...archetype, version: 2, instructions: "Record the objective and any limitations" });
  const first = control.createAgent(owner, { name: "Agent 1", archetypeId: archetype.id, archetypeVersion: 1 });
  const other = control.createAgent(owner, { name: "Agent 2", archetypeId: archetype.id });
  assert.notEqual(first.id, other.id);
  assert.notEqual(first.instructions, other.instructions);
  assert.throws(() => control.createAgent(foreign, { name: "Agent", archetypeId: archetype.id }), /Archetype not found/);
  const team = control.saveTeam(owner, { name: "Note team", agentIds: [first.id, other.id], leadId: first.id });
  assert.deepEqual(store.agent("local", first.id).teamIds, [team.id]);
  assert.equal(store.agentHistory("local", first.id).length, 2);
  const definition = { key: "record-note", version: 1, name: "Record a note", steps: [
    { id: "note", title: "Record the objective", slot: "writer", handler: "core.note", capabilities: ["note.write"] }
  ] };
  control.defineWorkflow(owner, definition);
  const work = control.startWork(owner, { title: "Record this", description: "Persist a durable note",
    workflowKey: definition.key, teamId: team.id, agentIds: { writer: first.id }, requestId: "note-1" });
  control.defineWorkflow(owner, { ...definition, version: 2, name: "Revised notes" });
  assert.equal(await runtime.runOnce(), true);
  const result = runtime.snapshot("local").workflows.find(run => run.id === work.workflowId);
  assert.equal(result?.definitionVersion, 1);
  assert.equal(result?.status, "completed");
  assert.equal(store.artifacts("local")[0].workflowId, work.workflowId);
  const proposed = control.proposeKnowledge(owner, {
    title: "Note-taking", content: "Record source provenance", source: "team agreement", scope: "team", targetId: team.id
  });
  assert.throws(() => control.decideKnowledge(foreign, proposed.id, true), /Knowledge proposal not found/);
  assert.equal(control.decideKnowledge(owner, proposed.id, true).status, "validated");
  const next = control.proposeKnowledge(owner, {
    title: "Note-taking", content: "Record source provenance and scope", source: "independent review", replaces: proposed.id
  });
  control.decideKnowledge(owner, next.id, true);
  assert.equal(store.get<{ status: string }>("local", "knowledge", proposed.id)?.status, "superseded");
  assert.equal(next.revision, 2);
  assert.equal(control.updateAgent(owner, first.id, { status: "retired" }).status, "retired");
  assert.throws(() => control.updateAgent(owner, first.id, { status: "active" }), /immutable/);
});
