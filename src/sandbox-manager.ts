import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import type { SandboxConfig } from "./config.js";
import { inspectContainer, type DockerRunner, type ContainerInspection } from "./docker.js";

export interface Sandbox {
  id: string;
  profile: string;
  workspace: string;
  launch?: string;
}

export interface SessionBinding {
  sessionId: string;
  environmentId: string;
}

export interface CreateOptions {
  session?: SessionBinding;
  /** Runs on the host before the container starts; use to place project files in the new workspace. */
  prepareWorkspace?: (directory: string) => Promise<void>;
}

export interface Ownership {
  launch: string;
  profile: string;
  workspace: string;
  binding?: SessionBinding;
}

export const ownershipHash = (value: string) => createHash("sha256").update(value).digest("hex");
const fullId = /^[a-f0-9]{64}$/;
const launchId = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

async function lstatIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function checkedDirectory(path: string): Promise<string> {
  const real = await realpath(path);
  if (!(await lstat(path)).isDirectory() || real !== resolve(path)) throw new Error("Unsafe sandbox directory");
  return real;
}

export class SandboxManager {
  constructor(private readonly config: SandboxConfig, private readonly docker: DockerRunner) {}

  private async ensureRoot(): Promise<string> {
    await mkdir(this.config.workspaceRoot, { recursive: true, mode: 0o700 });
    return checkedDirectory(this.config.workspaceRoot);
  }

  private async ownershipDirectory(create = false): Promise<string | undefined> {
    const path = join(await this.ensureRoot(), ".chh-ownership");
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await lstatIfPresent(path))) return undefined;
    return checkedDirectory(path);
  }

  async ownershipRecords(): Promise<Ownership[]> {
    const directory = await this.ownershipDirectory();
    if (!directory) return [];
    const records = [];
    for (const file of await readdir(directory)) {
      if (!launchId.test(file.slice(0, -5)) || !file.endsWith(".json")) continue;
      const record = await this.readOwnership(file.slice(0, -5));
      if (record) records.push(record);
    }
    return records;
  }

  private async readOwnership(launch: string): Promise<Ownership | undefined> {
    if (!launchId.test(launch)) throw new Error("Invalid sandbox ownership marker");
    const directory = await this.ownershipDirectory();
    if (!directory) return undefined;
    const file = join(directory, launch + ".json");
    const stat = await lstatIfPresent(file);
    if (!stat) return undefined;
    if (!stat.isFile()) throw new Error("Unsafe sandbox ownership record");
    const record = JSON.parse(await readFile(file, "utf8")) as Ownership;
    if (record.launch !== launch || typeof record.profile !== "string" || typeof record.workspace !== "string" ||
        (record.binding && (typeof record.binding.sessionId !== "string" || typeof record.binding.environmentId !== "string"))) {
      throw new Error("Invalid sandbox ownership record");
    }
    await this.validateWorkspace(record.workspace);
    return record;
  }

  private async validateWorkspace(workspace: string): Promise<boolean> {
    const root = await this.ensureRoot();
    if (workspace !== resolve(workspace) || dirname(workspace) !== root || !/^chh-[A-Za-z0-9]+$/.test(basename(workspace))) {
      throw new Error("Refusing to operate on an unmanaged workspace");
    }
    if (!(await lstatIfPresent(workspace))) return false;
    await checkedDirectory(workspace);
    return true;
  }

  async create(profileName: string, options: CreateOptions = {}): Promise<Sandbox> {
    const profile = Object.hasOwn(this.config.profiles, profileName) ? this.config.profiles[profileName] : undefined;
    if (!profile) throw new Error(`Unknown sandbox profile: ${profileName}`);
    if (profile.network !== "none") throw new Error("Network access is not supported yet");
    if (options.session && [options.session.sessionId, options.session.environmentId]
      .some((id) => !id || id.length > 256)) throw new Error("Invalid session/environment binding");

    const uid = process.getuid?.();
    const gid = process.getgid?.();
    if (uid === undefined || gid === undefined || uid === 0) {
      throw new Error("Run the orchestrator as a non-root WSL2 Linux user");
    }

    const root = await this.ensureRoot();
    if (/[,\r\n"]/.test(root)) throw new Error("Sandbox root contains characters unsafe for a Docker mount");
    const directory = (await this.ownershipDirectory(true))!;
    const workspace = await mkdtemp(join(root, "chh-"));
    const launch = randomUUID();
    const name = "chh-" + launch;
    const marker = join(directory, launch + ".json");
    const expected = { launch, profile: profileName, workspace, binding: options.session };
    let dockerAttempted = false;
    let id: string | undefined;

    try {
      await writeFile(marker, JSON.stringify(expected), { flag: "wx", mode: 0o600 });
      await options.prepareWorkspace?.(workspace);
      const mount = `type=bind,source=${workspace},target=/workspace${profile.workspaceReadOnly ? ",readonly" : ""}`;
      dockerAttempted = true;
      const output = await this.docker.run([
        "create", "--name", name,
        "--label", "chh.managed=true", "--label", `chh.profile=${profileName}`,
        "--label", `chh.launch=${launch}`, "--label", `chh.workspace_sha256=${ownershipHash(workspace)}`,
        ...(options.session ? [
          "--label", "chh.session_sha256=" + ownershipHash(options.session.sessionId),
          "--label", "chh.environment_sha256=" + ownershipHash(options.session.environmentId)
        ] : []),
        "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=128m",
        "--tmpfs", `/home/agent:rw,nosuid,nodev,size=256m,uid=${uid},gid=${gid},mode=0700`,
        "--env", "HOME=/home/agent",
        "--pids-limit", String(profile.pidsLimit), "--cpus", String(profile.cpus), "--memory", profile.memory,
        "--user", `${uid}:${gid}`, "--workdir", "/workspace", "--mount", mount,
        "--entrypoint", "sleep", profile.image, "infinity"
      ]);
      id = output.trim();
      if (!fullId.test(id)) throw new Error("Docker returned an invalid container ID");
      const sandbox: Sandbox = { id, launch, workspace, profile: profileName };
      const inspected = await this.verify(sandbox, options.session);
      if (!inspected) throw new Error("Just-created sandbox is missing");
      await this.docker.run(["start", inspected.Id]);
      return sandbox;
    } catch (error) {
      try {
        if (dockerAttempted) {
          const container = await inspectContainer(this.docker, name);
          if (!container) throw new Error("Docker creation outcome is unconfirmed");
          this.assertOwnership(container, expected);
          if (fullId.test(id ?? "") && container.Id !== id) throw new Error("Docker ID changed during provisioning");
          await this.docker.run(["rm", "-f", container.Id]);
        }
        if (await this.validateWorkspace(workspace)) await rm(workspace, { recursive: true });
        await rm(marker, { force: true });
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Sandbox creation failed and cleanup was incomplete. Run sandbox reconcile");
      }
      throw error;
    }
  }

  private assertOwnership(container: ContainerInspection, expected: Omit<Ownership, "launch"> & { launch?: string }): void {
    const labels = container.Config.Labels ?? {};
    const mount = container.HostConfig.Mounts?.find((item) => item.Target === "/workspace");
    const activeMount = container.Mounts?.find((item) => item.Destination === "/workspace");
    // Docker Desktop may translate the active mount source into an engine-side path.
    const source = mount?.Type === "bind" ? mount.Source : activeMount?.Source;
    if (!fullId.test(container.Id) || labels["chh.managed"] !== "true" || labels["chh.profile"] !== expected.profile ||
        source !== expected.workspace || activeMount?.Type !== "bind" ||
        labels["chh.session_sha256"] !== (expected.binding ? ownershipHash(expected.binding.sessionId) : undefined) ||
        labels["chh.environment_sha256"] !== (expected.binding ? ownershipHash(expected.binding.environmentId) : undefined) ||
        (expected.launch && (labels["chh.launch"] !== expected.launch ||
          container.Name !== "/chh-" + expected.launch || labels["chh.workspace_sha256"] !== ownershipHash(expected.workspace))) ||
        (!expected.launch && labels["chh.launch"] !== undefined)) {
      throw new Error("Refusing to operate on a container with mismatched ownership");
    }
  }

  async verify(sandbox: Sandbox, binding?: SessionBinding): Promise<ContainerInspection | undefined> {
    if (!fullId.test(sandbox.id)) throw new Error("Refusing to use a container without its full ID");
    await this.validateWorkspace(sandbox.workspace);
    if (sandbox.launch) {
      const marker = await this.readOwnership(sandbox.launch);
      if (!marker || marker.workspace !== sandbox.workspace || marker.profile !== sandbox.profile ||
          marker.binding?.sessionId !== binding?.sessionId || marker.binding?.environmentId !== binding?.environmentId) {
        throw new Error("Refusing to operate on a sandbox without a matching ownership record");
      }
    } else if (!binding) {
      throw new Error("A legacy sandbox requires its registry binding");
    }
    const container = await inspectContainer(this.docker, sandbox.id);
    if (!container) return undefined;
    if (container.Id !== sandbox.id) throw new Error("Docker returned an unexpected container ID");
    this.assertOwnership(container, { ...sandbox, binding });
    return container;
  }

  async workspacePresent(sandbox: Pick<Sandbox, "workspace">): Promise<boolean> {
    return this.validateWorkspace(sandbox.workspace);
  }

  async exec(sandbox: Sandbox, args: readonly string[], binding?: SessionBinding): Promise<string> {
    if (args.length === 0) throw new Error("An executable command is required");
    const container = await this.verify(sandbox, binding);
    if (!container) throw new Error("Sandbox is missing");
    return this.docker.run(["exec", "--workdir", "/workspace", container.Id, ...args]);
  }

  async status(sandbox: Sandbox, binding?: SessionBinding): Promise<string> {
    return (await this.verify(sandbox, binding))?.State.Status ?? "missing";
  }

  async logs(sandbox: Sandbox, binding?: SessionBinding): Promise<string> {
    const container = await this.verify(sandbox, binding);
    if (!container) throw new Error("Sandbox is missing");
    return this.docker.run(["logs", "--tail", "200", "--timestamps", container.Id]);
  }

  async destroy(sandbox: Sandbox, binding?: SessionBinding): Promise<void> {
    const container = await this.verify(sandbox, binding);
    if (!container) throw new Error("Container is missing. Workspace and records preserved for reconciliation");
    await this.docker.run(["rm", "-f", container.Id]);
    if (await this.validateWorkspace(sandbox.workspace)) await rm(sandbox.workspace, { recursive: true });
    if (sandbox.launch) {
      const directory = (await this.ownershipDirectory())!;
      await rm(join(directory, sandbox.launch + ".json"));
    }
  }

  async withSandbox<T>(profile: string, work: (sandbox: Sandbox) => Promise<T>, options: CreateOptions = {}): Promise<T> {
    const sandbox = await this.create(profile, options);
    try {
      return await work(sandbox);
    } finally {
      await this.destroy(sandbox, options.session);
    }
  }
}
