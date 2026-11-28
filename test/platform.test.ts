import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Platform, type AgentDefinition, type Notice } from "../src/platform.js";
import { State } from "../src/state.js";
import { defaultTools } from "../src/tool-registry.js";
import { mockAgents } from "./mock-agents.js";

const definition: AgentDefinition = {
  name: "Researcher", description: "Research methods assistant", role: "Research evidence",
  instructions: "Use the assigned reference tool to consult research procedures.",
  model: { model: "gpt-6.1-terra" }, toolIds: ["lookup_reference"], permissions: ["reference.read"],
  environment: { type: "none" }, budgetCents: 100, knowledgeRefs: []
};

test("offline research demo uses the pinned client, streams, runs its tool, and resumes after reopening the database",
  { timeout: 15_000 }, async (t) => {
    const fixture = await mockAgents(t);
    const directory = await mkdtemp(join(tmpdir(), "chh-research-"));
    let state = new State(directory);
    t.after(async () => { state.close(); await rm(directory, { recursive: true }); });
    let platform = new Platform(state, defaultTools(), fixture.api);
    const agent = platform.createAgent(definition);
    const notices: Notice[] = [];
    const report = (event: Notice) => notices.push(event);
    const first = await platform.createSession(agent.id, "research", report, AbortSignal.timeout(7000));
    assert.equal(first.status, "completed");
    const sessionId = first.sessionId;
    assert.ok(notices.some((event) => event.type === "text" && "text" in event && /Research answer/.test(event.text)));
    assert.ok(notices.some((event) => event.type === "tool.result" && "summary" in event && /success/.test(event.summary!)));
    assert.equal(fixture.posted.filter((event) => event.type === "agent.session.input.tool_result").length, 1);
    t.diagnostic("Research agent " + agent.id + " completed session " + sessionId + " with lookup_reference");

    state.close();
    state = new State(directory);
    platform = new Platform(state, defaultTools(), fixture.api);
    assert.equal(platform.listAgents()[0].id, agent.id);
    assert.equal(platform.listSessions(agent.id)[0].id, sessionId);
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const freshProcess = await promisify(execFile)(process.execPath, [cli, "session", "list", "--agent", agent.id], {
      env: { ...process.env, CHH_STATE_DIR: directory, OPENAI_API_KEY: "" }
    });
    assert.equal(JSON.parse(freshProcess.stdout)[0].id, sessionId);
    const continued = await platform.send(sessionId, "follow up", report, AbortSignal.timeout(7000));
    assert.equal(continued.status, "completed");
    assert.notEqual(continued.turnId, first.turnId);
    await platform.configureSession(sessionId, { model: "gpt-6.1-terra", reasoning: { effort: "low" } });
    assert.equal((await platform.inspectSession(sessionId)).session.model.reasoning?.effort, "low");

    let cancel: ReturnType<Platform["cancel"]> | undefined;
    const active = await platform.send(sessionId, "cancel this", (event) => {
      if (event.type === "agent.session.turn.created") cancel = platform.cancel(sessionId);
    }, AbortSignal.timeout(7000));
    assert.equal(active.status, "cancelled");
    assert.equal((await cancel)?.accepted, true);
    const history = await platform.inspectSession(sessionId, true, true);
    assert.equal(history.turns.length, 3);
    assert.equal(history.history?.length, 5);
    t.diagnostic("Reopened the database, continued the conversation, cancelled the third turn, and retrieved history");

    const denied = await platform.send(sessionId, "unauthorized", report, AbortSignal.timeout(7000));
    assert.equal(denied.status, "completed");
    const invalid = await platform.send(sessionId, "invalid arguments", report, AbortSignal.timeout(7000));
    assert.equal(invalid.status, "completed");
    const results = fixture.posted.filter((entry) => entry.type === "agent.session.input.tool_result");
    assert.match(JSON.stringify(results), /Tool access denied/);
    assert.match(JSON.stringify(results), /Invalid tool arguments/);
    t.diagnostic("An unassigned tool and malformed arguments were rejected by CHH");
    platform.setStopped(true);
    await assert.rejects(platform.send(sessionId, "blocked"), /stopped/);
    state.close();
    state = new State(directory);
    platform = new Platform(state, defaultTools(), fixture.api);
    assert.equal(platform.isStopped(), true);
    platform.setStopped(false);
    platform.disableAgent(agent.id);
    await assert.rejects(platform.send(sessionId, "disabled"), /disabled/);
    await platform.deleteSession(sessionId);
    assert.equal((await platform.inspectSession(sessionId)).session.deleted, true);
  });

test("accepted POST with a lost response reconciles the saved turn without reposting",
  { timeout: 15_000 }, async (t) => {
    const fixture = await mockAgents(t);
    const directory = await mkdtemp(join(tmpdir(), "chh-recovery-"));
    const state = new State(directory);
    t.after(async () => { state.close(); await rm(directory, { recursive: true }); });
    const platform = new Platform(state, defaultTools(), fixture.api);
    const agent = platform.createAgent(definition);
    const first = await platform.createSession(agent.id, "first", undefined, AbortSignal.timeout(7000));
    const recovered = await platform.send(first.sessionId, "lost response", undefined, AbortSignal.timeout(7000));
    assert.equal(recovered.status, "completed");
    assert.notEqual(first.turnId, recovered.turnId);
    assert.equal(fixture.posted.filter((event) => event.type === "agent.session.input.message").length, 1);
    await assert.rejects(platform.createSession(agent.id, "lost create", undefined, AbortSignal.timeout(7000)));
    const unresolved = platform.listSessions(agent.id).at(-1)!;
    assert.equal(unresolved.remoteId, undefined);
    const recoveredCreate = await platform.watch(unresolved.id, undefined, AbortSignal.timeout(7000));
    assert.equal(recoveredCreate.status, "completed");
    await assert.rejects(platform.configureSession(first.sessionId, { reasoning: { effort: "high" } }));
    const configuration = await platform.inspectSession(first.sessionId, true);
    assert.equal(configuration.session.model.reasoning?.effort, "high");
    assert.equal(configuration.session.control, undefined);
    const failed = await platform.send(first.sessionId, "fail after subagent", undefined, AbortSignal.timeout(7000));
    assert.equal(failed.status, "failed");
    const recorded = await platform.inspectSession(first.sessionId);
    assert.ok(recorded.turns.some((turn) => turn.subagent_id === "sub_1" && turn.status === "completed"));
  });

test("recovers the final answer when the stream ends after commentary", { timeout: 15_000 }, async (t) => {
  const fixture = await mockAgents(t);
  const directory = await mkdtemp(join(tmpdir(), "chh-answer-"));
  const state = new State(directory);
  t.after(async () => { state.close(); await rm(directory, { recursive: true }); });
  const platform = new Platform(state, defaultTools(), fixture.api);
  const agent = platform.createAgent(definition);
  const notices: Notice[] = [];
  const result = await platform.createSession(agent.id, "disconnect after commentary",
    (notice) => notices.push(notice), AbortSignal.timeout(7000));

  assert.equal(result.status, "completed");
  assert.deepEqual(notices.filter((notice) => notice.type === "text" || notice.type === "turn.answer"), [
    { type: "text", sessionId: result.sessionId, turnId: result.turnId, text: "Checking the available sources." },
    { type: "turn.answer", sessionId: result.sessionId, turnId: result.turnId, summary: "Research answer from the offline fixture." }
  ]);
});
