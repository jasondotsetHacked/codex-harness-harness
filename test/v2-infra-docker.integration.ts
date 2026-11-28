import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { DockerCli } from "../src/docker.js";
import { DockerServiceManager, parseServiceConfiguration } from "../src/v2/infra.js";

const image = "node:24.19.0-bookworm-slim@sha256:a9f5f7c91a432850b2a8a7797adf5eadb6c733ceed61167806cee7ea7fbc29df";

test("host provisioner lifecycle against Docker Engine", { timeout: 120_000 }, async (t) => {
  const workspace = "itest-" + randomBytes(8).toString("hex");
  const label = "label=chh.service.workspace=" + workspace;
  const docker = new DockerCli();
  t.after(async () => {
    const containers = (await docker.run(["ps", "-aq", "--no-trunc", "--filter", label])).split(/\s+/).filter(Boolean);
    const volumes = (await docker.run(["volume", "ls", "-q", "--filter", label])).split(/\s+/).filter(Boolean);
    assert.ok(containers.every((id) => /^[a-f0-9]{64}$/.test(id)));
    assert.ok(volumes.every((name) => /^chh-svc-[a-f0-9]{25}-data$/.test(name)));
    if (containers.length) await docker.run(["rm", "-f", ...containers]);
    if (volumes.length) await docker.run(["volume", "rm", ...volumes]);
  });

  const command = ["node", "-e", "console.log('service ready'); setInterval(() => {}, 1000)"];
  const configuration = parseServiceConfiguration({
    workspace, services: [
      { id: "consumer", image, command, dependsOn: ["catalog"] },
      { id: "catalog", image, command, persistent: true, healthCommand: "node --version" }
    ]
  });
  const manager = new DockerServiceManager(configuration, docker);
  assert.equal((await manager.start("consumer")).status, "running");
  const fresh = new DockerServiceManager(configuration, docker);
  const [catalog, consumer] = await fresh.reconcile();
  assert.deepEqual([catalog.id, catalog.health, catalog.persistent, consumer.id, consumer.status],
    ["catalog", "healthy", true, "consumer", "running"]);
  await assert.rejects(() => fresh.stop("catalog"), /dependent services/);
  const name = "chh-svc-" + createHash("sha256").update(workspace + "\0catalog").digest("hex").slice(0, 25);
  const inspected = JSON.parse(await docker.run(["container", "inspect", "--format", "{{json .}}", name]));
  assert.equal(inspected.HostConfig.NetworkMode, "none");
  assert.equal(inspected.HostConfig.ReadonlyRootfs, true);
  assert.equal(inspected.Config.User, "1000:1000");
  assert.equal(inspected.HostConfig.Privileged, false);
  assert.deepEqual(inspected.Mounts.map((mount: { Type: string; Destination: string }) => [mount.Type, mount.Destination]),
    [["volume", "/var/lib/chh-service"]]);
  assert.match(await fresh.logs("catalog"), /service ready/);
  assert.equal((await fresh.stop("consumer")).status, "exited");
  assert.equal((await fresh.stop("catalog")).status, "exited");
  assert.equal((await fresh.start("catalog")).status, "running");
});
