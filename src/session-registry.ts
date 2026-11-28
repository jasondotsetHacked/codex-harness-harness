import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { hostname } from "node:os";
import type { SandboxConfig } from "./config.js";
import { inspectContainer, type DockerRunner } from "./docker.js";
import { SandboxManager, type Sandbox, type SessionBinding } from "./sandbox-manager.js";

interface RegistryRecord {
  version: 1;
  binding: SessionBinding;
  sandbox: Sandbox;
}

export interface SessionSandboxStatus extends RegistryRecord {
  containerStatus: string;
  workspaceStatus?: "present" | "missing" | "unsafe";
}

/**
 * Local registry for self-hosted Agents API environments. It binds one OpenAI
 * environment ID to one Docker sandbox. No API keys or remote URLs are stored.
 *
 * Lock directories fail closed after a crash. Reconciliation reports them without mutating the registry.
 */
export class SessionSandboxRegistry {
  constructor(
    private readonly config: SandboxConfig,
    private readonly manager: SandboxManager,
    private readonly docker: DockerRunner
  ) {}

  private key(environmentId: string): string {
    if (!environmentId || environmentId.length > 256) {
      throw new Error("A valid environment ID is required");
    }
    return createHash("sha256").update(environmentId).digest("hex");
  }

  private async directory(): Promise<string> {
    await mkdir(this.config.workspaceRoot, { recursive: true });
    const root = resolve(this.config.workspaceRoot);
    const rootInfo = await lstat(root);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || await realpath(root) !== root) {
      throw new Error("Registry workspace root must be a real directory");
    }
    const state = join(root, ".chh-state");
    await mkdir(state, { recursive: true, mode: 0o700 });
    const stateInfo = await lstat(state);
    if (!stateInfo.isDirectory() || stateInfo.isSymbolicLink() || await realpath(state) !== state) {
      throw new Error("Registry state directory must be a real directory");
    }
    return state;
  }

  private async readRecord(environmentId: string): Promise<RegistryRecord | undefined> {
    const file = join(await this.directory(), this.key(environmentId) + ".json");
    let content: string;
    try {
      if (!(await lstat(file)).isFile()) throw new Error("Unsafe sandbox registry file");
      content = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const record: unknown = JSON.parse(content);
    if (!isRecord(record) || record.binding.environmentId !== environmentId) {
      throw new Error("Session sandbox registry record is invalid");
    }
    return record;
  }

  private async writeRecord(record: RegistryRecord): Promise<void> {
    const dir = await this.directory();
    const file = join(dir, this.key(record.binding.environmentId) + ".json");
    const temporary = join(dir, ".tmp-" + randomUUID());
    await writeFile(temporary, JSON.stringify(record, null, 2), { flag: "wx", mode: 0o600 });
    try {
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private async lockOwner(pid: number) {
    const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
    const proc = await readFile("/proc/" + pid + "/stat", "utf8");
    const start = proc.slice(proc.lastIndexOf(")") + 2).split(" ")[19];
    return { host: hostname(), boot, pid, start };
  }

  private async lockState(lock: string): Promise<"active" | "stale" | "unknown"> {
    try {
      const file = join(lock, "owner.json");
      if (!(await lstat(lock)).isDirectory() || !(await lstat(file)).isFile()) return "unknown";
      const owner = JSON.parse(await readFile(file, "utf8")) as Awaited<ReturnType<SessionSandboxRegistry["lockOwner"]>>;
      if (owner.host !== hostname() || !Number.isInteger(owner.pid) || owner.pid < 1 || !owner.start) return "unknown";
      const current = await this.lockOwner(process.pid);
      if (current.boot !== owner.boot) return "stale";
      try {
        return (await this.lockOwner(owner.pid)).start === owner.start ? "active" : "stale";
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "stale";
        throw error;
      }
    } catch {
      return "unknown";
    }
  }

  private async withLock<T>(environmentId: string, fn: () => Promise<T>): Promise<T> {
    const lock = join(await this.directory(), this.key(environmentId) + ".lock");
    try {
      await mkdir(lock, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error("Environment is already being provisioned or has a stale lock; inspect it before retrying");
      }
      throw error;
    }
    const ownerFile = join(lock, "owner.json");
    try {
      if (process.platform === "linux") {
        await writeFile(ownerFile, JSON.stringify(await this.lockOwner(process.pid)), { flag: "wx", mode: 0o600 });
      }
      return await fn();
    } finally {
      await rm(ownerFile, { force: true });
      await rmdir(lock);
    }
  }

  async get(environmentId: string): Promise<RegistryRecord | undefined> {
    return this.readRecord(environmentId);
  }

  async acquire(profile: string, binding: SessionBinding): Promise<Sandbox> {
    if (!binding.sessionId || binding.sessionId.length > 256) throw new Error("A valid session ID is required");
    return this.withLock(binding.environmentId, async () => {
      const existing = await this.readRecord(binding.environmentId);
      if (existing) {
        if (existing.binding.sessionId !== binding.sessionId || existing.sandbox.profile !== profile) {
          throw new Error("Environment already belongs to a different session or profile");
        }
        try {
          if (await this.manager.status(existing.sandbox, existing.binding) === "running") {
            if (!await this.manager.workspacePresent(existing.sandbox)) throw new Error("Missing sandbox workspace");
            return existing.sandbox;
          }
        } catch {
          // Do not replace compute automatically: its workspace and running state may be recoverable.
        }
        throw new Error("Registered environment is not healthy; inspect and clean up before replacing it");
      }

      // A crash between Docker startup and writing the registry record can leave a
      // container with no record. Detect it by immutable labels instead of duplicating it.
      const label = "label=chh.environment_sha256=" + this.key(binding.environmentId);
      const orphans = await this.docker.run(["ps", "-aq", "--filter", label]);
      if (orphans.trim()) {
        throw new Error("Unregistered container exists for this environment; inspect Docker before retrying");
      }

      const sandbox = await this.manager.create(profile, { session: binding });
      try {
        await this.writeRecord({ version: 1, binding, sandbox });
      } catch (error) {
        await this.manager.destroy(sandbox, binding);
        throw error;
      }
      return sandbox;
    });
  }

  async release(environmentId: string): Promise<boolean> {
    return this.withLock(environmentId, async () => {
      const record = await this.readRecord(environmentId);
      if (!record) return false;
      await this.manager.destroy(record.sandbox, record.binding);
      await rm(join(await this.directory(), this.key(environmentId) + ".json"));
      return true;
    });
  }

  async inspect(environmentId: string): Promise<SessionSandboxStatus | undefined> {
    const record = await this.get(environmentId);
    return record ? this.status(record) : undefined;
  }

  private async status(record: RegistryRecord): Promise<SessionSandboxStatus> {
    let containerStatus: string;
    let workspaceStatus: SessionSandboxStatus["workspaceStatus"];
    try {
      workspaceStatus = await this.manager.workspacePresent(record.sandbox) ? "present" : "missing";
    } catch {
      workspaceStatus = "unsafe";
    }
    try {
      containerStatus = await this.manager.status(record.sandbox, record.binding);
    } catch (error) {
      containerStatus = error instanceof Error && /ownership|unexpected container ID|without its full ID/.test(error.message)
        ? "ownership_mismatch" : "unavailable";
    }
    return { ...record, containerStatus, workspaceStatus };
  }

  async list(): Promise<SessionSandboxStatus[]> {
    const directory = await this.directory();
    const records: SessionSandboxStatus[] = [];
    for (const filename of await readdir(directory)) {
      if (!/^[a-f0-9]{64}\.json$/.test(filename)) continue;
      const path = join(directory, filename);
      if (!(await lstat(path)).isFile()) throw new Error("Unsafe sandbox registry file");
      const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
      if (!isRecord(parsed) || this.key(parsed.binding.environmentId) + ".json" !== filename) {
        throw new Error("Invalid registry record: " + filename);
      }
      records.push(await this.status(parsed));
    }
    return records;
  }

  async reconcile() {
    const directory = await this.directory();
    const records = await this.list();
    const ownership = await this.manager.ownershipRecords();
    const registered = new Set(records.map((record) => record.sandbox.id));
    const registeredLaunches = new Set(records.map((record) => record.sandbox.launch));
    const workspaces = new Set([
      ...records.map((record) => basename(record.sandbox.workspace)),
      ...ownership.map((record) => basename(record.workspace))
    ]);
    const locks = [];
    const interruptedWrites = [];
    for (const file of await readdir(directory)) {
      if (/^[a-f0-9]{64}\.lock$/.test(file)) {
        const info = await lstat(join(directory, file));
        locks.push({ key: file, observedSince: info.mtime.toISOString(), status: await this.lockState(join(directory, file)) });
      }
      if (file.startsWith(".tmp-")) interruptedWrites.push(file);
    }
    const orphanContainers = [];
    let docker = "available";
    try {
      const ids = (await this.docker.run(["ps", "-aq", "--no-trunc", "--filter", "label=chh.managed=true"]))
        .split(/\s+/).filter((id) => /^[a-f0-9]{64}$/.test(id));
      for (const id of ids) {
        if (registered.has(id)) continue;
        const container = await inspectContainer(this.docker, id);
        if (container?.Id === id) {
          const launch = container.Config.Labels?.["chh.launch"];
          const marker = ownership.find((record) => record.launch === launch);
          let verified = false;
          if (marker) {
            try { verified = Boolean(await this.manager.verify({ id, ...marker }, marker.binding)); } catch {}
          }
          orphanContainers.push({ id, status: container.State.Status, markerVerified: verified });
        }
      }
    } catch {
      docker = "unavailable_or_incomplete";
    }
    return {
      docker, records, locks, interruptedWrites, orphanContainers,
      unregisteredLaunches: ownership.filter((record) => !registeredLaunches.has(record.launch)),
      untrackedWorkspaces: (await readdir(this.config.workspaceRoot))
        .filter((entry) => entry.startsWith("chh-") && !workspaces.has(entry))
    };
  }
}

function isRecord(value: unknown): value is RegistryRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Partial<RegistryRecord>;
  return r.version === 1 &&
    !!r.binding && typeof r.binding.sessionId === "string" &&
    typeof r.binding.environmentId === "string" &&
    !!r.sandbox && typeof r.sandbox.id === "string" &&
    typeof r.sandbox.workspace === "string" && typeof r.sandbox.profile === "string" &&
    (r.sandbox.launch === undefined || typeof r.sandbox.launch === "string");
}
