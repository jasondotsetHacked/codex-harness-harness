import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rmdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DockerCli } from "../docker.js";
import { DockerServiceManager, loadServiceConfiguration, ServiceManagerError } from "./infra.js";

async function mutate<T>(workspace: string, id: string, operation: string, invoke: () => Promise<T>) {
  const root = resolve(process.env.CHH_SERVICE_STATE_DIR ?? ".chh/service-manager");
  await mkdir(root, { mode: 0o700, recursive: true });
  const dir = await lstat(root);
  if (await realpath(root) !== root || !dir.isDirectory() ||
      (process.platform !== "win32" && (dir.mode & 0o077) !== 0)) throw new ServiceManagerError("Service state directory must be private");
  const lock = join(root, workspace + ".lock");
  try { await mkdir(lock, { mode: 0o700 }); }
  catch { throw new ServiceManagerError("Another service operation may be active or interrupted; run status before retrying"); }

  const attempt = randomUUID();
  const path = join(root, workspace + ".jsonl");
  const audit = async (state: string) => {
    const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (file && (!file.isFile() || file.nlink !== 1 || (process.platform !== "win32" && (file.mode & 0o077) !== 0))) {
      throw new ServiceManagerError("Service audit file is unsafe");
    }
    const writer = await open(path, "a", 0o600);
    try {
      await writer.writeFile(JSON.stringify({ attempt, at: new Date().toISOString(), workspace, service: id, operation, state }) + "\n");
      await writer.sync();
    } finally { await writer.close(); }
  };

  try {
    await audit("requested");
    let result: T;
    try { result = await invoke(); }
    catch (error) {
      await audit("unconfirmed");
      throw error;
    }
    await audit("observed");
    return result;
  } finally { await rmdir(lock); }
}

async function main(args: string[]) {
  const [path, operation, id, tail] = args;
  if (!path || !operation || !["status", "start", "stop", "logs"].includes(operation) ||
      operation !== "status" && !id || operation !== "logs" && tail !== undefined || args.length > 4) {
    throw new ServiceManagerError("Usage: node dist/src/v2/infra-cli.js <config.json> status [id] | start <id> | stop <id> | logs <id> [lines]");
  }
  const configuration = await loadServiceConfiguration(path).catch(() => {
    throw new ServiceManagerError("Could not read a valid host service configuration");
  });
  const manager = new DockerServiceManager(configuration, new DockerCli(), process.env.CHH_SERVICE_SECRETS_DIR);
  if (id && !configuration.services.some((entry) => entry.id === id)) throw new ServiceManagerError("Unknown service");
  if (operation === "logs") {
    process.stdout.write(await manager.logs(id, tail === undefined ? 80 : Number(tail)) + "\n");
    return;
  }
  const result = operation === "status" ? (id ? await manager.status(id) : await manager.reconcile()) :
    await mutate(configuration.workspace, id, operation, () => operation === "start" ? manager.start(id) : manager.stop(id));
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof ServiceManagerError ? error.message : "Service operation failed; inspect local Docker status");
  process.exitCode = 1;
});
