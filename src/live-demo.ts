import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeError, openAgentsApi, Platform, type Notice } from "./platform.js";
import { State } from "./state.js";
import { defaultTools } from "./tool-registry.js";

async function main() {
  if (process.argv.length !== 3 || process.argv[2] !== "--confirm-live") {
    throw new Error("Run npm run demo:live -- --confirm-live to authorize a billable smoke test");
  }

  const api = openAgentsApi();
  const directory = await mkdtemp(join(tmpdir(), "chh-live-"));
  let state = new State(directory);
  let platform = new Platform(state, defaultTools(), api);
  const agent = platform.createAgent({
    name: "CHH smoke test researcher", description: "Temporary tool and session smoke test", role: "Research methods",
    instructions: "Use lookup_reference when asked. Keep each final answer under 30 words.",
    model: { model: process.env.CHH_DEMO_MODEL ?? "gpt-6.1-terra" },
    toolIds: ["lookup_reference"], permissions: ["reference.read"], environment: { type: "none" },
    budgetCents: 25, knowledgeRefs: []
  });
  const report = (event: Notice) => {
    if ("text" in event) process.stdout.write(event.text);
    else console.log(JSON.stringify(event));
  };

  let cleaned = false;
  try {
    const created = await platform.createSession(agent.id,
      "Call lookup_reference with topic provenance. Then give the source of the procedure.", report, AbortSignal.timeout(90_000));
    assert.equal(created.status, "completed");
    assert.ok((await platform.inspectSession(created.sessionId)).tools.some((tool) => tool.success === true));
    state.close();
    state = new State(directory);
    platform = new Platform(state, defaultTools(), api);
    assert.equal(platform.listAgents()[0].id, agent.id);
    assert.equal(platform.listSessions(agent.id)[0].id, created.sessionId);

    const followup = await platform.send(created.sessionId, "Summarize the procedure above in one sentence.",
      report, AbortSignal.timeout(90_000));
    assert.equal(followup.status, "completed");

    const observer = new AbortController();
    await platform.send(created.sessionId, "Call lookup_reference with topic comparison before answering.",
      (event) => {
        report(event);
        if (event.type === "agent.session.requires_action") observer.abort();
      }, AbortSignal.any([observer.signal, AbortSignal.timeout(90_000)]));
    assert.ok(observer.signal.aborted, "The model did not request the tool needed for the cancellation check");
    assert.ok((await platform.cancel(created.sessionId)).accepted);
    const cancelled = await platform.watch(created.sessionId, report, AbortSignal.timeout(45_000));
    assert.equal(cancelled.status, "cancelled");
    const inspected = await platform.inspectSession(created.sessionId, true, true);
    console.log(JSON.stringify({ turns: inspected.turns.length, historyItems: inspected.history?.length,
      recordedSpendCents: inspected.session.spend?.consumed }));
  } finally {
    try {
      for (const session of platform.listSessions(agent.id)) {
        if (!session.remoteId) {
          await platform.inspectSession(session.id, true);
        }
        const inspection = await platform.inspectSession(session.id);
        if (!inspection.session.remoteId && inspection.executions.every((op) => op.status === "rejected")) continue;
        if (inspection.session.remoteStatus === "in_progress" || inspection.session.remoteStatus === "requires_action") {
          await platform.cancel(session.id);
        }
        await platform.deleteSession(session.id);
      }
      const saved = platform.getAgent(agent.id);
      if (saved.remote) await api.delete(saved.remote.id, { maxRetries: 0 });
      else if (saved.publishing) throw new Error("Saved agent creation remains unresolved");
      cleaned = true;
    } catch (error) {
      console.error("Smoke-test cleanup needs attention. CHH_STATE_DIR=" + directory + " " + describeError(error));
      process.exitCode = 1;
    } finally {
      state.close();
      if (cleaned) await rm(directory, { recursive: true });
    }
  }
}

main().catch((error: unknown) => {
  console.error(describeError(error));
  process.exitCode = 1;
});
