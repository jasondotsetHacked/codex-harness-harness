#!/usr/bin/env node
import { resolve } from "node:path";
import { loadSandboxConfig } from "./config.js";
import { DockerCli } from "./docker.js";
import { platformCommand } from "./platform-cli.js";
import { describeError } from "./platform.js";
import { SandboxManager } from "./sandbox-manager.js";
import { SessionSandboxRegistry } from "./session-registry.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (await platformCommand(args)) return;
  const [command, action, argument] = args;
  if (!command || command === "--help" || command === "-h") {
    console.log("Usage: chh doctor | agent … | session … | tool list | stop | resume | image build | sandbox …");
    return;
  }
  const docker = new DockerCli();
  if (command === "doctor") {
    console.log("Node.js " + process.version);
    console.log("OpenAI application credential: " + (process.env.OPENAI_API_KEY?.trim() ? "present" : "absent"));
    console.log("Local SQLite directory: " + resolve(process.env.CHH_STATE_DIR ?? ".chh"));
    try {
      const version = await docker.run(["version", "--format", "{{.Server.Version}}"]);
      console.log("Docker server: " + version);
    } catch {
      console.log("Docker server: unavailable; sandbox commands require Docker");
      return;
    }
    try {
      const config = await loadSandboxConfig(resolve("sandboxes.config.json"));
      for (const [profile, options] of Object.entries(config.profiles)) {
        let ready = true;
        try {
          await docker.run(["image", "inspect", "--format", "{{.Id}}", options.image]);
        } catch {
          ready = false;
        }
        console.log(`${profile}: ${ready ? "image ready" : "image missing"}; network=${options.network}; memory=${options.memory}`);
      }
    } catch {
      console.log("Sandbox configuration is unavailable or invalid");
    }
    return;
  }

  if (command === "image" && action === "build") {
    console.log("Building local Codex image...");
    console.log(await docker.run(["build", "-f", "images/codex.Dockerfile", "-t", "chh-codex:local", "."]));
    return;
  }

  const config = await loadSandboxConfig(resolve("sandboxes.config.json"));
  const manager = new SandboxManager(config, docker);
  const registry = new SessionSandboxRegistry(config, manager, docker);
  if (command === "smoke" || (command === "sandbox" && action === "smoke")) {
    const profile = command === "smoke" ? (action ?? "coder") : (argument ?? "coder");
    await manager.withSandbox(profile, async (sandbox) => {
      console.log("Started " + profile + " sandbox " + sandbox.id.slice(0, 12));
      console.log("Workspace: " + sandbox.workspace);
      console.log("Docker state: " + await manager.status(sandbox));
      console.log("Node: " + await manager.exec(sandbox, ["node", "--version"]));
    });
    console.log("Sandbox container and workspace removed");
    return;
  }
  if (command === "sandbox" && action === "list") {
    const records = await registry.list();
    if (!records.length) console.log("No registered session sandboxes");
    for (const record of records) {
      console.log(record.binding.sessionId + "  " + record.binding.environmentId + "  " +
        record.sandbox.profile + "  docker=" + record.containerStatus + "  id=" + record.sandbox.id.slice(0, 12));
    }
    return;
  }
  if (command === "sandbox" && action === "reconcile") {
    console.log(JSON.stringify(await registry.reconcile(), null, 2));
    return;
  }
  if (command === "sandbox" && ["inspect", "logs", "cleanup"].includes(action) && argument) {
    if (action === "cleanup") {
      const removed = await registry.release(argument);
      console.log(removed ? "Sandbox and registry record removed" : "No registered sandbox for that environment ID");
    } else if (action === "inspect") {
      console.log(JSON.stringify(await registry.inspect(argument), null, 2));
    } else {
      const record = await registry.get(argument);
      if (!record) throw new Error("No sandbox is registered for that environment ID");
      console.log(await manager.logs(record.sandbox, record.binding));
    }
    return;
  }
  throw new Error("Use chh sandbox list | inspect | logs | reconcile | cleanup | smoke, or chh --help");
}

main().catch((error: unknown) => {
  console.error(describeError(error));
  process.exitCode = 1;
});
