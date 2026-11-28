import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxConfig } from "../src/config.js";
import { FakeDocker } from "./fake-docker.js";
import { SandboxManager } from "../src/sandbox-manager.js";
import { SessionSandboxRegistry } from "../src/session-registry.js";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "chh-registry-"));
  const config: SandboxConfig = {
    workspaceRoot: join(root, "sandboxes"),
    profiles: {
      coder: { image: "node:22-alpine", cpus: 2, memory: "2g", pidsLimit: 128, network: "none", workspaceReadOnly: false }
    }
  };
  const docker = new FakeDocker();
  const manager = new SandboxManager(config, docker);
  return {
    registry: new SessionSandboxRegistry(config, manager, docker),
    manager, docker, root, cleanup: () => rm(root, { recursive: true, force: true })
  };
}

const binding = { sessionId: "session_123", environmentId: "env_456" };

test("reuses the running environment across calls and registry restarts", async (t) => {
  const f = await fixture(); t.after(f.cleanup);
  const first = await f.registry.acquire("coder", binding);
  const second = await f.registry.acquire("coder", binding);
  assert.deepEqual(second, first);
  assert.equal(f.docker.calls.filter(x => x[0] === "create").length, 1);
  assert.equal((await f.registry.list())[0].containerStatus, "running");
  assert.ok(await stat(first.workspace));
  assert.equal(await f.registry.release(binding.environmentId), true);
  assert.equal((await f.registry.list()).length, 0);
  await assert.rejects(stat(first.workspace));
});

test("rejects a different session claiming an existing environment", async (t) => {
  const f = await fixture(); t.after(f.cleanup);
  await f.registry.acquire("coder", binding);
  await assert.rejects(f.registry.acquire("coder", { ...binding, sessionId: "other" }), /different session/);
  assert.equal(f.docker.calls.filter(x => x[0] === "create").length, 1);
});

test("does not duplicate an environment when Docker health is unknown", async (t) => {
  const f = await fixture(); t.after(f.cleanup);
  await f.registry.acquire("coder", binding);
  f.docker.status = "exited";
  await assert.rejects(f.registry.acquire("coder", binding), /not healthy/);
  assert.equal(f.docker.calls.filter(x => x[0] === "create").length, 1);
});

test("preserves workspace and registry when container removal fails", async (t) => {
  const f = await fixture(); t.after(f.cleanup);
  const sandbox = await f.registry.acquire("coder", binding);
  await writeFile(join(sandbox.workspace, "important.txt"), "keep");
  f.docker.removeFails = true;
  await assert.rejects(f.registry.release(binding.environmentId), /Docker removal failed/);
  assert.equal(await readFile(join(sandbox.workspace, "important.txt"), "utf8"), "keep");
  assert.equal((await f.registry.list()).length, 1);
});


test("reconcile reports orphaned work, missing resources and locks without deleting them", async (t) => {
  const f = await fixture(); t.after(f.cleanup);
  const sandbox = await f.registry.acquire("coder", binding);
  const registryDir = join(f.root, "sandboxes", ".chh-state");
  const lock = join(registryDir, "1".repeat(64) + ".lock");
  await mkdir(lock);
  const unknown = join(f.root, "sandboxes", "chh-untracked");
  await mkdir(unknown);
  f.docker.status = "missing";
  const report = await f.registry.reconcile();
  assert.deepEqual(report.untrackedWorkspaces, ["chh-untracked"]);
  assert.equal(report.records[0].containerStatus, "missing");
  assert.equal(report.locks[0].status, "unknown");
  assert.equal((await stat(lock)).isDirectory(), true);
  await assert.rejects(f.registry.release(binding.environmentId), /missing.*preserved/);
  assert.equal((await stat(sandbox.workspace)).isDirectory(), true);
  assert.ok(await f.registry.get(binding.environmentId));
});

test("reconcile identifies an unregistered container using its own launch marker", async (t) => {
  const f = await fixture(); t.after(f.cleanup);
  const orphan = await f.manager.create("coder", { session: binding });
  const report = await f.registry.reconcile();
  assert.deepEqual(report.orphanContainers, [{ id: orphan.id, status: "running", markerVerified: true }]);
  assert.equal(report.unregisteredLaunches[0].launch, orphan.launch);
  assert.equal(f.docker.status, "running");
  await f.manager.destroy(orphan, binding);
});
