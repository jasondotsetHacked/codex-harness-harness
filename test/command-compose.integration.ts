import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { promisify } from "node:util";
import { test } from "node:test";

const exec = promisify(execFile);
const docker = async (args: string[], env = process.env) => {
  const result = await exec("docker", args, { env, maxBuffer: 2_000_000, timeout: 180_000 });
  return result.stdout.trim();
};

async function port() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

test("two Compose workspaces isolate credentials, state, network and tool workers", { timeout: 300_000 }, async (t) => {
  const name = "chh-compose-test-" + randomBytes(5).toString("hex");
  const firstPort = await port();
  let secondPort = await port();
  while (secondPort === firstPort) secondPort = await port();
  const project = (suffix: string, httpPort: number) => {
    const id = name + suffix;
    const compose = (...args: string[]) => docker(["compose", "-f", "compose.v1.yaml", "-p", id, ...args],
      { ...process.env, CHH_PUBLIC_PORT: String(httpPort) });
    const http = (path: string, token?: string, body?: unknown) => fetch("http://127.0.0.1:" + httpPort + path, {
      method: body ? "POST" : "GET",
      headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    return { id, compose, http };
  };

  const first = project("-a", firstPort);
  const second = project("-b", secondPort);
  const both = [first, second];
  t.after(async () => {
    const cleanup = await Promise.allSettled(both.map(({ compose }) => compose("down", "--volumes", "--rmi", "local")));
    assert.ok(cleanup.every((result) => result.status === "fulfilled"), "test-owned Compose resources removed");
  });
  for (const { compose } of both) await compose("up", "--build", "-d", "--wait", "--wait-timeout", "70");

  for (const { compose, id, http } of both) {
    assert.equal((await http("/healthz")).status, 200);
    assert.match(await (await http("/")).text(), /Command Center/);
    const services = JSON.parse(await docker(["inspect", await compose("ps", "-q", "command-center"),
      await compose("ps", "-q", "tool-worker")]));
    const [app, worker] = services;
    for (const service of services) {
      assert.equal(service.Config.User, "1000:1000");
      assert.equal(service.HostConfig.ReadonlyRootfs, true);
      assert.deepEqual(service.HostConfig.CapDrop, ["ALL"]);
      assert.ok(service.HostConfig.SecurityOpt.some((option: string) => option.startsWith("no-new-privileges")));
      assert.ok(service.HostConfig.Memory > 0 && service.HostConfig.NanoCpus > 0 && service.HostConfig.PidsLimit > 0);
      assert.ok(service.Mounts.every((mount: { Type: string }) => mount.Type === "volume"));
      assert.ok(service.Config.Env.every((entry: string) => !entry.startsWith("OPENAI_API_KEY=")));
    }
    assert.equal(app.HostConfig.NetworkMode, id + "_default");
    assert.equal(worker.HostConfig.NetworkMode, "none");
    assert.deepEqual(worker.Mounts.map((mount: { Name: string }) => mount.Name), [id + "_tool-socket"]);
    assert.ok(app.Mounts.some((mount: { Name: string }) => mount.Name === id + "_workspace"));
    const workerResult = await compose("exec", "-T", "command-center", "node", "--input-type=module", "-e",
      "import { workerSearch } from './dist/src/command-worker.js'; " +
      "const r=await workerSearch(process.env.CHH_WORKER_SOCKET,'alpha\\nbeta atlas','atlas',AbortSignal.timeout(3000));" +
      " process.stdout.write(JSON.stringify(r));");
    assert.deepEqual(JSON.parse(workerResult), [{ line: 2, excerpt: "beta atlas" }]);
  }

  const owner = async ({ compose }: typeof first) => {
    const token = await compose("exec", "-T", "command-center", "node", "dist/src/command-owner.js");
    assert.ok(/^chh_[A-Za-z0-9_-]{43}$/.test(token), "owner credential issued");
    return token;
  };
  const ownerA = await owner(first);
  const ownerB = await owner(second);
  assert.equal((await first.http("/api/workspace", ownerB)).status, 401);
  assert.equal((await second.http("/api/workspace", ownerA)).status, 401);
  assert.equal((await first.http("/api/chat", ownerA, { message: "No paid smoke test" })).status, 503);
  const read = async (instance: typeof first, token: string) => {
    const res = await instance.http("/api/workspace", token);
    assert.equal(res.status, 200);
    return res.json();
  };
  const before = await read(first, ownerA);
  assert.notEqual(before.instance, (await read(second, ownerB)).instance);
  assert.equal((await first.http("/api/settings/agent", ownerA,
    { name: "First workspace only", instructions: "Summarize inputs." })).status, 200);
  assert.equal((await first.http("/api/settings/control", ownerA, { stopped: true })).status, 200);
  await first.compose("restart", "command-center");
  await first.compose("up", "-d", "--wait", "--wait-timeout", "40");
  const after = await read(first, ownerA);
  const other = await read(second, ownerB);
  assert.equal(after.instance, before.instance);
  assert.equal(after.agents.length, 1);
  assert.equal(after.stopped, true);
  assert.equal(other.agents.length, 0);
  assert.equal(other.stopped, false);
});
