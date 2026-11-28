import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function availablePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

type Event = { id: number; type: string; correlationId: string; entityId: string };
type Snapshot = {
  workspace: { status: string };
  agents: { id: string }[];
  runs: { id: string; status: string; finalArtifactIds: string[] }[];
  attempts: { id: string; workflowId: string; status: string; error: string | null }[];
  approvals: { id: string; workflowId: string; status: string }[];
  tasks: { workflowId: string; stepId: string; status: string; reason: string | null; output: { accepted?: boolean } }[];
  artifacts: { id: string; name: string }[];
  usage: { attemptId: string; status: string; reservedMicros: number; actualMicros: number }[];
  events: Event[];
  cursor: number;
};

async function until<T>(observe: () => Promise<T | undefined>, message: string, timeout = 35_000): Promise<T> {
  const deadline = Date.now() + timeout;
  do {
    const value = await observe();
    if (value !== undefined) return value;
    await delay(125);
  } while (Date.now() < deadline);
  throw new Error(message);
}

test("V2 offline recovery, independent review, approvals, budgets and emergency stop in Compose", { timeout: 300_000 }, async (t) => {
  const project = "chh-v2-test-" + randomBytes(6).toString("hex");
  const port = await availablePort();
  const url = "http://127.0.0.1:" + port;
  const env = { ...process.env, CHH_PUBLIC_PORT: String(port), CHH_FIXTURE_DELAY_MS: "2400" };
  const docker = async (...args: string[]) => (await exec("docker", args, { env, timeout: 180_000, maxBuffer: 2_000_000 })).stdout.trim();
  const compose = (...args: string[]) => docker("compose", "-f", "compose.yaml", "-p", project, ...args);
  t.after(async () => { await compose("down", "--volumes", "--rmi", "local"); });

  await compose("up", "--build", "-d", "--wait", "--wait-timeout", "65");
  assert.match(await (await fetch(url + "/")).text(), /Command Center/i);
  const manifest = await (await fetch(url + "/manifest.webmanifest")).json() as { display: string };
  assert.equal(manifest.display, "standalone");
  assert.match(await (await fetch(url + "/sw.js")).text(), /chh-shell-/);
  const inspect = JSON.parse(await docker("inspect", await compose("ps", "-q", "command-center"),
    await compose("ps", "-q", "execution-worker"))) as {
      Config: { User: string; Env: string[] };
      HostConfig: { ReadonlyRootfs: boolean; NetworkMode: string; CapDrop: string[]; Memory: number; NanoCpus: number; PidsLimit: number };
      Mounts: { Type: string; Name: string; Destination: string }[];
    }[];
  assert.equal(inspect[1].HostConfig.NetworkMode, "none");
  for (const container of inspect) {
    assert.equal(container.Config.User, "1000:1000");
    assert.equal(container.HostConfig.ReadonlyRootfs, true);
    assert.deepEqual(container.HostConfig.CapDrop, ["ALL"]);
    assert.ok(container.HostConfig.Memory > 0 && container.HostConfig.NanoCpus > 0 && container.HostConfig.PidsLimit > 0);
    assert.ok(!container.Config.Env.some((variable) => /^(?:OPENAI_API_KEY|OPENAI_API_KEY_FILE)=/.test(variable)));
    assert.deepEqual(container.Mounts.map(({ Type, Name, Destination }) => [Type, Name, Destination]),
      [["volume", project + "_workspace-v2", "/var/lib/chh"]]);
  }

  const token = await compose("exec", "-T", "command-center", "node", "dist/src/v2/cli.js", "owner");
  assert.ok(/^chh_[A-Za-z0-9_-]{43}$/.test(token), "owner credential is generated");
  let cookie: string | undefined;
  const request = (path: string, body?: unknown, edit = "POST", bearer?: string, signal?: AbortSignal) => fetch(url + "/api/v2" + path, {
    method: body !== undefined ? edit : "GET",
    headers: {
      ...(body !== undefined ? { "content-type": "application/json", "x-chh-action": "1" } : {}),
      ...(bearer ? { authorization: "Bearer " + bearer } : cookie ? { cookie } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(10_000)
  });
  const data = async <T>(path: string, status = 200, body?: unknown, edit?: string) => {
    const response = await request(path, body, edit);
    if (response.status !== status) {
      const failure = await response.json().catch(() => null) as { error?: unknown } | null;
      const reason = typeof failure?.error === "string" ? failure.error.slice(0, 240) : "Unexpected response";
      assert.equal(response.status, status, path + " — " + reason);
    }
    return await response.json() as T;
  };
  const snap = () => data<Snapshot>("/snapshot");
  const runIs = (id: string, expected: string) => until(async () => {
    const snapshot = await snap();
    return snapshot.runs.some((run) => run.id === id && run.status === expected) ? snapshot : undefined;
  }, "Workflow did not become " + expected);

  assert.equal((await request("/snapshot")).status, 401);
  const login = await request("/auth/login", { token });
  assert.equal(login.status, 200);
  const loginCookie = login.headers.get("set-cookie");
  assert.ok(loginCookie?.includes("HttpOnly") && loginCookie.includes("SameSite=Strict"));
  cookie = loginCookie!.split(";")[0];
  await data("/teams/research", 200, {});
  assert.equal((await snap()).agents.length, 3);
  const { id: conversation } = await data<{ id: string }>("/conversations", 201, { title: "Compose acceptance" });
  const messages = "/conversations/" + conversation + "/messages";
  const objective = "Compare the evidence practices for a research decision";
  const input = { text: objective, requestId: randomUUID(), requireApproval: true };
  const { workflowId } = await data<{ workflowId: string }>(messages, 202, input);
  assert.equal((await data<{ workflowId: string }>(messages, 202, input)).workflowId, workflowId);
  const pending = await runIs(workflowId, "awaiting_approval");
  assert.equal(pending.attempts.length, 0);
  const approval = pending.approvals.find((entry) => entry.workflowId === workflowId);
  assert.ok(approval && approval.status === "pending");
  const viewer = await data<{ token: string }>("/members", 201, { name: "Observer", role: "viewer" });
  assert.equal((await request("/approvals/" + approval.id, { decision: "approve" }, "POST", viewer.token)).status, 403);

  const stream = new AbortController();
  const timeout = setTimeout(() => stream.abort("SSE read timed out"), 12_000);
  try {
    const response = await request("/events?after=" + pending.cursor, undefined, undefined, undefined, stream.signal);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.ok(response.body);
    await data("/approvals/" + approval.id, 200, { decision: "approve" });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    let started = false;
    while (!started) {
      const next = await reader.read();
      assert.ok(!next.done, "event stream closed early");
      buffered += decoder.decode(next.value, { stream: true });
      const chunks = buffered.split("\n\n");
      buffered = chunks.pop()!;
      for (const chunk of chunks) {
        const payload = chunk.split("\n").find((line) => line.startsWith("data: "));
        if (!payload) continue;
        const event = JSON.parse(payload.slice(6)) as Event;
        if (event.type === "attempt.started" && event.correlationId === workflowId) {
          assert.ok(event.id > pending.cursor);
          started = true;
          break;
        }
      }
    }
    // Disconnect the observer. Restarting the HTTP service leaves the worker processing.
    await reader.cancel();
  } finally {
    clearTimeout(timeout);
    stream.abort();
  }
  await compose("restart", "command-center");
  await until(async () => {
    try { if ((await fetch(url + "/healthz", { signal: AbortSignal.timeout(1000) })).ok) return true; }
    catch { /* Poll while the HTTP service starts. */ }
  }, "Command Center did not return after restart");
  const inProgress = await until(async () => {
    const snapshot = await snap();
    return snapshot.attempts.find((attempt) => attempt.workflowId === workflowId && attempt.status === "running");
  }, "Expected an active attempt after reopening Command Center");
  await compose("kill", "-s", "SIGKILL", "execution-worker");
  await compose("up", "-d", "--wait", "--wait-timeout", "50");

  const complete = await runIs(workflowId, "completed");
  const run = complete.runs.find((entry) => entry.id === workflowId)!;
  assert.ok(complete.attempts.some((attempt) => attempt.id === inProgress.id && attempt.status === "failed" && /lease expired/i.test(attempt.error ?? "")));
  const tasks = complete.tasks.filter((task) => task.workflowId === workflowId);
  assert.equal(tasks.find((task) => task.stepId === "review")?.output.accepted, false);
  assert.equal(tasks.find((task) => task.stepId === "correct")?.status, "completed");
  assert.equal(tasks.find((task) => task.stepId === "verify")?.output.accepted, true);
  const eventHistory = await data<{ events: Event[] }>("/events/history?after=" + pending.cursor + "&limit=100");
  assert.ok(eventHistory.events.some((event) => event.type === "review.rejected" && event.correlationId === workflowId));
  assert.ok(eventHistory.events.some((event) => event.type === "review.accepted" && event.correlationId === workflowId));
  const evidence = complete.artifacts.find((entry) => run.finalArtifactIds.includes(entry.id) && entry.name.endsWith(".json"));
  assert.ok(evidence, "accepted evidence artifact is linked from the workflow");
  const artifact = await request("/artifacts/" + evidence.id + "/content");
  assert.equal(artifact.status, 200);
  assert.match(artifact.headers.get("content-disposition") ?? "", /attachment/);
  const content = await artifact.json() as { objective: string; evidence: unknown[] };
  assert.equal(content.objective, objective);
  assert.equal(content.evidence.length, 2);
  assert.ok(complete.usage.some((entry) => entry.status === "confirmed" && entry.reservedMicros > 0 && entry.actualMicros === 0));

  await data("/budgets", 200, { scope: "workspace", limitMicros: 0 }, "PUT");
  const { workflowId: blocked } = await data<{ workflowId: string }>(messages, 202, {
    text: "Verify work requires a budget reservation", requestId: randomUUID()
  });
  const blockedState = await runIs(blocked, "blocked");
  assert.ok(blockedState.tasks.some((task) => task.workflowId === blocked && task.reason === "Budget reservation denied"));
  assert.ok(!blockedState.attempts.some((attempt) => attempt.workflowId === blocked));

  await data("/budgets", 200, { scope: "workspace", limitMicros: 1_000_000 }, "PUT");
  await runIs(blocked, "running");
  await data("/control", 200, { action: "stop" });
  await until(async () => (await snap()).workspace.status === "stopped" ? true : undefined, "Emergency stop did not settle");
  assert.ok((await snap()).attempts.some((attempt) => attempt.workflowId === blocked && attempt.status === "cancelled"));
  assert.equal((await request(messages, { text: "Should be rejected", requestId: randomUUID() })).status, 409);
  assert.equal((await request("/control", { action: "resume" }, "POST", viewer.token)).status, 403);

  await compose("restart", "command-center", "execution-worker");
  await compose("up", "-d", "--wait", "--wait-timeout", "50");
  assert.equal((await snap()).workspace.status, "stopped");
  await data("/control", 200, { action: "resume" });
  assert.equal((await snap()).workspace.status, "running");
  assert.equal((await request(messages, { text: "Live must be disabled", requestId: randomUUID(), mode: "live", confirmLive: true })).status, 503);
});
