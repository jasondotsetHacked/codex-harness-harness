import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SandboxConfig } from "../src/config.js";
import { DockerCli, inspectContainer } from "../src/docker.js";
import { SandboxManager } from "../src/sandbox-manager.js";
import { SessionSandboxRegistry } from "../src/session-registry.js";

test("Docker enforces offline isolation, ownership, limits, and cleanup", { timeout: 120_000 }, async (t) => {
  assert.ok(process.getuid?.(), "Run this test in non-root Linux or WSL2");
  const docker = new DockerCli();
  const temporary = await mkdtemp(join(tmpdir(), "chh-docker-integration-"));
  const image = process.env.CHH_TEST_IMAGE ?? "chh-codex:local";
  const base = { image, cpus: 0.5, memory: "256m", pidsLimit: 48, network: "none" as const };
  const config: SandboxConfig = {
    workspaceRoot: join(temporary, "workspaces"), profiles: {
      coder: { ...base, workspaceReadOnly: false },
      reviewer: { ...base, workspaceReadOnly: true }
    }
  };
  const manager = new SandboxManager(config, docker);
  const registry = new SessionSandboxRegistry(config, manager, docker);
  const binding = { sessionId: randomUUID(), environmentId: randomUUID() };
  const coder = await registry.acquire("coder", binding);
  t.after(async () => {
    if (await registry.get(binding.environmentId)) await registry.release(binding.environmentId);
    await rm(temporary, { recursive: true });
  });
  await manager.exec(coder, ["sh", "-c", "printf ok > /workspace/marker; touch /tmp/chh-test"], binding);
  assert.equal(await readFile(join(coder.workspace, "marker"), "utf8"), "ok");
  await assert.rejects(manager.exec(coder, ["touch", "/usr/chh-test"], binding));
  const status = await manager.exec(coder, ["cat", "/proc/self/status"], binding);
  assert.match(status, /^CapEff:\s+0+$/m);
  assert.match(status, /^NoNewPrivs:\s+1$/m);
  const uid = await manager.exec(coder, ["id", "-u"], binding);
  assert.equal(uid, String(process.getuid!()));
  const interfaces = await manager.exec(coder, ["ls", "-1", "/sys/class/net"], binding);
  assert.equal(interfaces, "lo");
  const raw = JSON.parse(await docker.run(["container", "inspect", "--format", "{{json .}}", coder.id]));
  assert.equal(raw.HostConfig.NetworkMode, "none");
  assert.equal(raw.HostConfig.ReadonlyRootfs, true);
  assert.equal(raw.HostConfig.NanoCpus, 500_000_000);
  assert.equal(raw.HostConfig.Memory, 256 * 1024 * 1024);
  assert.equal(raw.HostConfig.PidsLimit, 48);
  assert.deepEqual(raw.Mounts.filter((mount: { Type: string }) => mount.Type === "bind")
    .map((mount: { Destination: string }) => mount.Destination), ["/workspace"]);
  await assert.rejects(manager.destroy(coder, { ...binding, sessionId: randomUUID() }), /ownership/);
  assert.equal(await manager.status(coder, binding), "running");

  const decoy = await docker.run(["create", "--network", "none", "--label", "chh.test=" + binding.sessionId,
    "--entrypoint", "sleep", image, "infinity"]);
  t.after(async () => {
    const inspected = await inspectContainer(docker, decoy);
    if (inspected?.Config.Labels?.["chh.test"] === binding.sessionId) await docker.run(["rm", "-f", inspected.Id]);
  });
  await assert.rejects(manager.destroy({ ...coder, id: decoy }, binding), /ownership/);
  assert.ok(await inspectContainer(docker, decoy));

  await manager.withSandbox("reviewer", async (reviewer) => {
    await assert.rejects(manager.exec(reviewer, ["touch", "/workspace/should-fail"]));
    assert.equal((await manager.verify(reviewer))?.Mounts?.find((mount) => mount.Destination === "/workspace")?.RW, false);
  });

  await assert.rejects(registry.acquire("reviewer", binding), /different session or profile/);
  assert.equal(await registry.release(binding.environmentId), true);
  assert.equal(await inspectContainer(docker, coder.id), undefined);
  assert.equal(await manager.workspacePresent(coder), false);
});
