import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { DockerRunner } from "../src/docker.js";
import { DockerServiceManager, parseServiceConfiguration } from "../src/v2/infra.js";

const digest = "sha256:" + "a".repeat(64);
const image = "example.invalid/research:" + "1@" + digest;
const profile = { id: "catalog", image };
const name = "chh-svc-" + createHash("sha256").update("test\0catalog").digest("hex").slice(0, 25);
const id = "b".repeat(64);
const configuration = parseServiceConfiguration({ workspace: "test", services: [profile] });

test("service profiles require pinned images, known dependencies, and least-privilege configuration", () => {
  const config = (services: unknown[]) => parseServiceConfiguration({ workspace: "test", services });
  assert.throws(() => config([{ ...profile, image: "node:latest" }]), /digest-pinned/);
  assert.throws(() => config([{ ...profile, privileged: true }]), /fields/);
  assert.throws(() => config([{ ...profile, network: "host" }]), /fields/);
  assert.throws(() => config([{ ...profile, user: "0:0" }]), /non-root/);
  assert.throws(() => config([{ ...profile, memoryMiB: 1 }]), /limit/);
  assert.throws(() => config([{ ...profile, secrets: ["../host"] }]), /name/);
  assert.throws(() => config([{ ...profile, dependsOn: ["unknown"] }]), /Unknown service dependency/);
  assert.throws(() => config([{ ...profile, dependsOn: ["index"] }, { id: "index", image, dependsOn: ["catalog"] }]), /Circular/);
  assert.deepEqual(config([{ ...profile, dependsOn: ["index"] }, { id: "index", image }]).services.map((entry) => entry.id),
    ["index", "catalog"]);
});

class FakeServices implements DockerRunner {
  args: string[][] = [];
  exists = false;
  owner = true;
  drift = false;
  failCreate = false;
  status = "created";

  async run(args: readonly string[]) {
    this.args.push([...args]);
    if (args[0] === "container" && args[1] === "inspect") {
      assert.equal(args[4], name);
      if (!this.exists) throw new Error("Error response from daemon: No such container: " + name);
      const labels = {
        "chh.service.workspace": "test", "chh.service.manager": "chh.service.v1", "chh.service.id": this.owner ? "catalog" : "other",
        "chh.service.config": createHash("sha256").update(JSON.stringify(configuration.services[0])).digest("hex")
      };
      return JSON.stringify({
        Id: id, Name: "/" + name, Config: { Image: image, User: "1000:1000", Labels: labels },
        HostConfig: {
          NetworkMode: this.drift ? "host" : "none", ReadonlyRootfs: true, Privileged: false, CapDrop: ["ALL"],
          SecurityOpt: ["no-new-privileges"], NanoCpus: 500_000_000, Memory: 134_217_728, PidsLimit: 64,
          RestartPolicy: { Name: "unless-stopped" }
        },
        State: { Status: this.status }
      });
    }
    if (args[0] === "create") {
      this.exists = true;
      if (this.failCreate) throw new Error("Untrusted Docker stderr that must not be exposed");
      assert.equal(args.at(-1), image);
      assert.equal(args[args.indexOf("--network") + 1], "none");
      assert.equal(args[args.indexOf("--user") + 1], "1000:1000");
      return id;
    }
    if (args[0] === "start" || args[0] === "stop") {
      assert.equal(args.at(-1), id);
      this.status = args[0] === "start" ? "running" : "exited";
      return id;
    }
    if (args[0] === "logs") {
      assert.equal(args.at(-1), id);
      return "safe\x1b[31m";
    }
    throw new Error("Unexpected command");
  }
}

test("service lifecycle uses the verified container ID and reconciles independently of the caller", async () => {
  const docker = new FakeServices();
  const manager = new DockerServiceManager(configuration, docker);
  assert.equal((await manager.status("catalog")).status, "missing");
  assert.equal((await manager.start("catalog")).status, "running");
  const restartedManager = new DockerServiceManager(configuration, docker);
  assert.equal((await restartedManager.start("catalog")).status, "running");
  assert.equal(docker.args.filter((args) => args[0] === "create" || args[0] === "start").length, 2);
  assert.equal((await restartedManager.logs("catalog")).includes("\x1b"), false);
  assert.equal((await restartedManager.stop("catalog")).status, "exited");
});

test("service controls refuse unrelated containers and drift; uncertain creates require reconciliation", async () => {
  const docker = new FakeServices();
  const manager = new DockerServiceManager(configuration, docker);
  docker.exists = true;
  docker.owner = false;
  assert.equal((await manager.status("catalog")).status, "unmanaged");
  await assert.rejects(manager.start("catalog"), /unverified/);
  assert.ok(docker.args.every((args) => args[0] === "container"));
  docker.owner = true;
  docker.drift = true;
  assert.equal((await manager.status("catalog")).status, "drifted");
  await assert.rejects(manager.logs("catalog"), /unverified/);
  docker.drift = false;
  docker.exists = false;
  docker.failCreate = true;
  await assert.rejects(manager.start("catalog"), /reconcile before retrying/);
  assert.ok(!docker.args.some((args) => args[0] === "start"));
  assert.equal((await manager.status("catalog")).status, "created");
});
