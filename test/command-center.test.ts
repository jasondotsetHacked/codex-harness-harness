import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CommandCenter } from "../src/command-center.js";
import { commandServer } from "../src/command-server.js";
import { State } from "../src/state.js";
import { mockAgents } from "./mock-agents.js";

test("browser orchestrator streams, requests approval, and respects human, tool, and source grants", { timeout: 25_000 }, async (t) => {
  let workerId = "";
  const fixture = await mockAgents(t, (message) => {
    if (message === "create") return { name: "request_workspace_action",
      arguments: { action: "create_agent", name: "Research", instructions: "Use the supplied source." } };
    if (message === "delegate") return { name: "request_workspace_action",
      arguments: { action: "run_agent", agentId: workerId, message: "search" } };
    if (message === "search") return { name: "search_shared_source", arguments: { source: "Notes", query: "blueprint" } };
  });
  const directory = await mkdtemp(join(tmpdir(), "chh-command-"));
  const state = new State(directory);
  t.after(async () => { state.close(); await rm(directory, { recursive: true }); });
  const center = new CommandCenter(state, "gpt-6.1-terra", fixture.api);
  const { member: owner, token } = center.auth.owner();
  const role = (name: string, value: "operator" | "reviewer" | "viewer") => center.auth.invite(name, value, []);
  const { member: operator } = role("Operator", "operator");
  const { member: reviewer } = role("Reviewer", "reviewer");
  const { token: viewerToken } = role("Viewer", "viewer");

  const ephemeral = createServer().listen(0, "127.0.0.1");
  await once(ephemeral, "listening");
  const address = ephemeral.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => ephemeral.close((error) => error ? reject(error) : resolve()));
  const server = commandServer(center, port, true).listen(port, "127.0.0.1");
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, "listening");
  const http = (path: string, bearer?: string, body?: object) => fetch("http://127.0.0.1:" + port + path, {
    method: body ? "POST" : "GET",
    headers: { ...(bearer ? { authorization: "Bearer " + bearer } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  assert.equal((await http("/")).status, 200);
  assert.equal((await http("/api/workspace")).status, 401);
  assert.equal((await http("/api/settings/control", viewerToken, { stopped: true })).status, 403);
  assert.equal((await http("/api/chat", viewerToken, { message: "create" })).status, 403);
  assert.equal((await fetch("http://127.0.0.1:" + port + "/healthz", { headers: { origin: "https://other.invalid" } })).status, 403);

  let stream = await (await http("/api/chat", token, { message: "create" })).text();
  assert.match(stream, /Research answer/);
  assert.match(stream, /"type":"chat.outcome"/);
  assert.equal(center.view(owner).agents.length, 1);
  const [creation] = center.view(owner).proposals;
  assert.equal(creation.status, "pending");
  const policy = { create_agent: "review", run_agent: "review", disable_agent: "blocked", separateReviewer: true };
  center.configure(owner, "policy", policy);
  await assert.rejects(center.decide(owner, { id: creation.id, decision: "approve" }), /different reviewer/);
  const decisions = await Promise.allSettled([
    center.decide(reviewer, { id: creation.id, decision: "approve" }),
    center.decide(reviewer, { id: creation.id, decision: "approve" })
  ]);
  assert.deepEqual(decisions.map((entry) => entry.status), ["fulfilled", "rejected"]);
  workerId = center.view(owner).agents.find((agent) => agent.name === "Research")!.id;
  assert.ok(workerId);
  assert.equal(center.view(operator).chat.length, 0);
  await center.chat(operator, "delegate", () => {});
  assert.equal(center.view(operator).proposals.length, 0);

  center.configure(owner, "agent-access", { id: workerId, toolIds: ["search_shared_source"] });
  const data = center.configure(owner, "source", { name: "Notes", body: "Private blueprint for the first iteration.", agents: [] }) as { id: string };
  center.configure(owner, "member-access", { id: operator.id, agents: [workerId] });
  const scopedOperator = center.auth.active(operator.id);
  const toolResults = () => fixture.posted.filter((event) => event.type === "agent.session.input.tool_result");
  await center.chat(scopedOperator, "delegate", () => {});
  let request = center.view(scopedOperator).proposals.at(-1)!;
  assert.equal(request.status, "pending");
  center.configure(owner, "member-access", { id: operator.id, agents: [] });
  await assert.rejects(center.decide(reviewer, { id: request.id, decision: "approve" }), /Agent access denied/);
  center.configure(owner, "member-access", { id: operator.id, agents: [workerId] });
  assert.equal((await center.decide(reviewer, { id: request.id, decision: "approve" })).status, "completed");
  assert.match(JSON.stringify(toolResults().at(-1)), /access denied/);
  assert.doesNotMatch(JSON.stringify(toolResults().at(-1)), /first iteration/);

  center.configure(owner, "source-access", { id: data.id, agents: [workerId] });
  await center.chat(scopedOperator, "delegate", () => {});
  request = center.view(scopedOperator).proposals.at(-1)!;
  const run = await center.decide(reviewer, { id: request.id, decision: "approve" });
  assert.equal(run.status, "completed");
  assert.match(JSON.stringify(toolResults().at(-1)), /first iteration/);
  assert.ok((await center.session(reviewer, run.sessionId!)));
  await assert.rejects(center.session(reviewer, run.sessionId!, "history"), /control denied/);
  center.configure(owner, "control", { stopped: true });
  await assert.rejects(center.chat(owner, "create", () => {}), /paused/);
  assert.equal(center.view(owner).chatSession, new CommandCenter(state, "gpt-6.1-terra").view(owner).chatSession);
  assert.doesNotMatch(JSON.stringify(center.view(owner)), /first iteration|credentialHash/);
});

test("chat replaces a rejected session after restart and reconciles an ambiguous creation", { timeout: 15_000 }, async (t) => {
  const fixture = await mockAgents(t);
  const directory = await mkdtemp(join(tmpdir(), "chh-chat-recovery-"));
  const state = new State(directory);
  t.after(async () => { state.close(); await rm(directory, { recursive: true }); });
  let center = new CommandCenter(state, "gpt-6.1-terra", fixture.api);
  const { member: owner } = center.auth.owner();
  await assert.rejects(center.chat(owner, "reject create", () => {}), /429/);
  const rejected = center.view(owner).chatSession;
  assert.ok(rejected);

  center = new CommandCenter(state, "gpt-6.1-terra", fixture.api);
  const retried = await center.chat(owner, "retry chat", () => {});
  assert.equal(retried.status, "completed");
  assert.notEqual(retried.sessionId, rejected);
  assert.equal(center.view(owner).chatSession, retried.sessionId);

  const { member: operator } = center.auth.invite("Operator", "operator", []);
  await assert.rejects(center.chat(operator, "lost create", () => {}));
  const unresolved = center.view(operator).chatSession;
  assert.ok(unresolved);
  await assert.rejects(center.chat(operator, "another message", () => {}), /creation is unresolved/);
  const recovered = await center.session(operator, unresolved, "watch");
  assert.ok("status" in recovered && recovered.status === "completed");
  assert.equal(center.view(operator).chatSession, unresolved);
  assert.equal(fixture.posted.filter((entry) => entry.path === "sessions").length, 3);
});
