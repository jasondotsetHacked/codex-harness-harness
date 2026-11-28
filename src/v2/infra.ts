import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { inspectContainer, type ContainerInspection, type DockerRunner } from "../docker.js";

const workspaceId = /^[a-z0-9][a-z0-9-]{0,79}$/;
const slug = /^[a-z][a-z0-9-]{0,39}$/;
const secretId = /^[a-z][a-z0-9_-]{0,39}$/;
const pinnedImage = /^[a-z0-9][a-z0-9._:/-]{0,239}@sha256:[a-f0-9]{64}$/;
const dockerId = /^[a-f0-9]{64}$/;
const scheme = "chh.service.v1";
const label = "chh.service.";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

interface ServiceDefinition {
  id: string;
  image: string;
  cpus: number;
  memoryMiB: number;
  pids: number;
  restart: "no" | "unless-stopped";
  dependsOn: readonly string[];
  healthCommand?: string;
  command?: readonly string[];
  persistent: boolean;
  secrets: readonly string[];
  user: string;
}

export interface ServiceConfiguration {
  workspace: string;
  services: readonly ServiceDefinition[];
}

export interface ServiceStatus {
  workspace: string;
  id: string;
  image: string;
  status: "missing" | "unmanaged" | "drifted" | "created" | "running" | "restarting" | "exited" | "paused" | "dead" | "unknown";
  health: "none" | "starting" | "healthy" | "unhealthy";
  network: "none";
  persistent: boolean;
  dependencies: readonly string[];
  limits: { cpus: number; memoryMiB: number; pids: number };
}

type DetailedContainer = ContainerInspection & {
  Config: { Image: string; User: string };
  HostConfig: {
    NetworkMode: string;
    ReadonlyRootfs: boolean;
    Privileged: boolean;
    CapDrop?: string[];
    CapAdd?: string[];
    PortBindings?: Record<string, unknown> | null;
    Binds?: string[];
    SecurityOpt?: string[];
    NanoCpus: number;
    Memory: number;
    PidsLimit: number;
    RestartPolicy?: { Name: string };
  };
  State: { Health?: { Status: string } };
};

function record(value: unknown, fields: readonly string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((key) => !fields.includes(key))) throw new Error("Invalid service configuration fields");
  return value as Record<string, unknown>;
}

function number(value: unknown, fallback: number, min: number, max: number, integer = true) {
  const n = value === undefined ? fallback : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n < min || n > max ||
      (integer ? !Number.isInteger(n) : Math.round(n * 100) / 100 !== n)) throw new Error("Invalid service resource limit");
  return n;
}

function names(value: unknown, pattern: RegExp) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20 || value.some((name) => typeof name !== "string" || !pattern.test(name)) ||
      new Set(value).size !== value.length) throw new Error("Invalid service name list");
  return value as string[];
}

export function parseServiceConfiguration(input: unknown): ServiceConfiguration {
  const root = record(input, ["workspace", "services"]);
  if (typeof root.workspace !== "string" || !workspaceId.test(root.workspace) ||
      !Array.isArray(root.services) || root.services.length > 24) throw new Error("Invalid workspace or service collection");
  const services: ServiceDefinition[] = root.services.map((entry) => {
    const value = record(entry, ["id", "image", "cpus", "memoryMiB", "pids", "restart", "dependsOn", "healthCommand",
      "persistent", "secrets", "user", "command"]);
    if (typeof value.id !== "string" || !slug.test(value.id) ||
        typeof value.image !== "string" || !pinnedImage.test(value.image)) throw new Error("A service requires an ID and a digest-pinned image");
    if (value.restart !== undefined && value.restart !== "no" && value.restart !== "unless-stopped") throw new Error("Invalid service restart policy");
    if (value.persistent !== undefined && typeof value.persistent !== "boolean") throw new Error("Invalid service storage policy");
    if (value.healthCommand !== undefined && (typeof value.healthCommand !== "string" || !value.healthCommand.trim() ||
      value.healthCommand.length > 512 || /[\x00-\x1f]/.test(value.healthCommand))) throw new Error("Invalid service health check");
    if (value.user !== undefined && (typeof value.user !== "string" || !/^[1-9]\d{0,8}:[1-9]\d{0,8}$/.test(value.user))) {
      throw new Error("Service UID and GID must be non-root and numeric");
    }
    if (value.command !== undefined && (!Array.isArray(value.command) || value.command.length < 1 || value.command.length > 12 ||
        value.command.some((arg) => typeof arg !== "string" || arg.length > 512 || arg.includes("\0")))) {
      throw new Error("Service command must be a bounded argument array");
    }
    return {
      id: value.id, image: value.image, cpus: number(value.cpus, 0.5, 0.1, 4, false), memoryMiB: number(value.memoryMiB, 128, 32, 4096),
      pids: number(value.pids, 64, 16, 512), restart: value.restart ?? "unless-stopped", dependsOn: names(value.dependsOn, slug),
      healthCommand: value.healthCommand, command: value.command, persistent: value.persistent ?? false, secrets: names(value.secrets, secretId),
      user: value.user ?? "1000:1000"
    };
  });
  const byId = new Map(services.map((service) => [service.id, service]));
  if (byId.size !== services.length) throw new Error("Duplicate service ID");
  const sorted: ServiceDefinition[] = [];
  const complete = new Set<string>();
  const visiting = new Set<string>();
  function visit(id: string) {
    if (complete.has(id)) return;
    if (visiting.has(id)) throw new Error("Circular service dependencies");
    const service = byId.get(id);
    if (!service) throw new Error("Unknown service dependency");
    visiting.add(id);
    service.dependsOn.forEach(visit);
    visiting.delete(id);
    complete.add(id);
    sorted.push(service);
  }
  for (const service of services) visit(service.id);
  return { workspace: root.workspace, services: sorted };
}

export class ServiceManagerError extends Error {}

/** Host-only provisioner for operator-installed profiles. Raw Docker output never enters public status. */
export class DockerServiceManager {
  constructor(private readonly configuration: ServiceConfiguration, private readonly docker: DockerRunner,
    private readonly secretsDirectory?: string, private readonly readyTimeoutMs = 30_000) {}

  private name(service: ServiceDefinition) {
    return "chh-svc-" + hash(this.configuration.workspace + "\0" + service.id).slice(0, 25);
  }

  private labels(service: ServiceDefinition) {
    return { [label + "manager"]: scheme, [label + "workspace"]: this.configuration.workspace, [label + "id"]: service.id };
  }

  private get(id: string) {
    const service = this.configuration.services.find((entry) => entry.id === id);
    if (!service) throw new ServiceManagerError("Unknown service");
    return service;
  }

  private async run(args: string[], message: string) {
    try { return await this.docker.run(args); }
    catch { throw new ServiceManagerError(message); }
  }

  private async lookup(service: ServiceDefinition): Promise<
    { status: "missing" | "unmanaged"; container: undefined } |
    { status: Exclude<ServiceStatus["status"], "missing" | "unmanaged">; container: DetailedContainer }
  > {
    let container: DetailedContainer | undefined;
    try { container = await inspectContainer(this.docker, this.name(service)) as DetailedContainer | undefined; }
    catch { throw new ServiceManagerError("Could not inspect Docker service"); }
    if (!container) return { status: "missing", container: undefined } as const;
    const labels = container.Config.Labels ?? {};
    if (!dockerId.test(container.Id) || container.Name !== "/" + this.name(service) ||
      Object.entries(this.labels(service)).some(([key, value]) => labels[key] !== value)) return { status: "unmanaged", container: undefined } as const;
    const host = container.HostConfig;
    const mounts = (container.Mounts ?? []) as Array<{ Type: string; Name?: string; Destination: string; RW: boolean }>;
    const secrets = service.secrets.map((name) => "/run/secrets/" + name);
    const expectedMounts = mounts.length === secrets.length + Number(service.persistent) &&
      mounts.every((mount) => mount.Type === "bind" && secrets.includes(mount.Destination) && !mount.RW ||
        service.persistent && mount.Type === "volume" && mount.Name === this.name(service) + "-data" &&
        mount.Destination === "/var/lib/chh-service" && mount.RW);
    if (labels[label + "config"] !== hash(JSON.stringify(service)) || container.Config.Image !== service.image ||
      container.Config.User !== service.user || host.NetworkMode !== "none" || !host.ReadonlyRootfs || host.Privileged ||
      !expectedMounts || host.Binds?.length || host.CapAdd?.length || Object.keys(host.PortBindings ?? {}).length ||
      !host.CapDrop?.includes("ALL") || !host.SecurityOpt?.some((entry) => /^no-new-privileges(?:=true)?$/.test(entry)) ||
      host.NanoCpus !== Math.round(service.cpus * 1_000_000_000) || host.Memory !== service.memoryMiB * 1024 * 1024 ||
      host.PidsLimit !== service.pids || host.RestartPolicy?.Name !== service.restart) return { status: "drifted", container } as const;
    const status = container.State.Status;
    if (status === "running" || status === "paused" || status === "exited" || status === "created" || status === "dead" ||
      status === "restarting") return { status, container };
    return { status: "unknown", container } as const;
  }

  async status(id: string): Promise<ServiceStatus> {
    const service = this.get(id);
    const inspection = await this.lookup(service);
    const hint = inspection.container?.State.Health?.Status;
    return {
      workspace: this.configuration.workspace, id, image: service.image, status: inspection.status,
      health: hint === "healthy" || hint === "unhealthy" || hint === "starting" ? hint : "none", network: "none",
      persistent: service.persistent, dependencies: service.dependsOn,
      limits: { cpus: service.cpus, memoryMiB: service.memoryMiB, pids: service.pids }
    };
  }

  async reconcile() {
    return Promise.all(this.configuration.services.map((service) => this.status(service.id)));
  }

  private async mounts(service: ServiceDefinition) {
    const mounts: string[] = [];
    if (service.secrets.length) {
      if (!this.secretsDirectory) throw new ServiceManagerError("A host secret directory is required");
      const root = resolve(this.secretsDirectory);
      for (const name of service.secrets) {
        const path = join(root, name);
        try {
          if (/[,\r\n"]/.test(path) || await realpath(path) !== path) throw new Error();
          const stats = await lstat(path);
          if (!stats.isFile() || stats.nlink !== 1 || stats.size < 1 || stats.size > 16_384 ||
              (process.platform !== "win32" && (stats.mode & 0o077) !== 0)) throw new Error();
        } catch { throw new ServiceManagerError("A service secret file is missing, unsafe, or not private"); }
        mounts.push("--mount", `type=bind,source=${path},target=/run/secrets/${name},readonly`);
      }
    }
    if (service.persistent) {
      const name = this.name(service) + "-data";
      const labels = this.labels(service);
      await this.run(["volume", "create", "--driver", "local",
        ...Object.entries(labels).flatMap(([key, value]) => ["--label", key + "=" + value]), name], "Could not provision service storage");
      try {
        const volume = JSON.parse(await this.docker.run(["volume", "inspect", "--format", "{{json .}}", name])) as {
          Name: string; Driver: string; Options?: Record<string, string> | null; Labels?: Record<string, string>;
        };
        if (volume.Name !== name || volume.Driver !== "local" || Object.keys(volume.Options ?? {}).length ||
          Object.entries(labels).some(([key, expected]) => volume.Labels?.[key] !== expected)) throw new Error();
      } catch { throw new ServiceManagerError("Refusing to mount unmanaged service storage"); }
      mounts.push("--mount", `type=volume,source=${name},target=/var/lib/chh-service`);
    }
    return mounts;
  }

  private async waitReady(service: ServiceDefinition) {
    const deadline = Date.now() + this.readyTimeoutMs;
    do {
      const observed = await this.status(service.id);
      if (observed.status === "running" && (observed.health === "healthy" || observed.health === "none")) return observed;
      if (observed.status !== "running" && observed.status !== "restarting" ||
          observed.health === "unhealthy") throw new ServiceManagerError("Service did not become ready; inspect its status");
      await delay(250);
    } while (Date.now() < deadline);
    throw new ServiceManagerError("Service readiness is unconfirmed; inspect its status before retrying");
  }

  async start(id: string): Promise<ServiceStatus> {
    const order = new Set<string>();
    const include = (service: ServiceDefinition) => {
      if (order.has(service.id)) return;
      service.dependsOn.forEach((dependency) => include(this.get(dependency)));
      order.add(service.id);
    };
    include(this.get(id));
    let result: ServiceStatus | undefined;
    for (const target of order) {
      const service = this.get(target);
      let observed = await this.lookup(service);
      if (observed.status === "missing") {
        const mounts = await this.mounts(service);
        await this.run(["create", "--name", this.name(service),
          ...Object.entries({ ...this.labels(service), [label + "config"]: hash(JSON.stringify(service)) })
            .flatMap(([key, value]) => ["--label", key + "=" + value]),
          "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
          "--init", "--user", service.user, "--cpus", String(service.cpus), "--memory", service.memoryMiB + "m",
          "--pids-limit", String(service.pids), "--restart", service.restart,
          "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=16m", "--log-driver", "json-file", "--log-opt", "max-size=1m",
          "--log-opt", "max-file=2",
          ...(service.healthCommand ? ["--health-cmd", service.healthCommand, "--health-interval", "2s",
            "--health-timeout", "1s", "--health-retries", "4"] : []),
          ...mounts, service.image, ...(service.command ?? [])], "Service creation was not confirmed; reconcile before retrying");
        observed = await this.lookup(service);
      }
      if (observed.status === "created" || observed.status === "exited") {
        await this.run(["start", observed.container.Id], "Service startup was not confirmed; reconcile before retrying");
      } else if (observed.status !== "running" && observed.status !== "restarting") {
        throw new ServiceManagerError("Refusing to start a service with unverified ownership or configuration");
      }
      result = await this.waitReady(service);
    }
    return result!;
  }

  async stop(id: string) {
    const service = this.get(id);
    const observed = await this.lookup(service);
    if (observed.status === "missing" || observed.status === "created" || observed.status === "exited") return this.status(id);
    if (observed.status !== "running" && observed.status !== "restarting") {
      throw new ServiceManagerError("Refusing to stop a service with unverified ownership or configuration");
    }
    for (const dependent of this.configuration.services) {
      if (!dependent.dependsOn.includes(id)) continue;
      const info = await this.lookup(dependent);
      if (!["missing", "created", "exited", "dead"].includes(info.status)) {
        throw new ServiceManagerError("Stop or reconcile dependent services first");
      }
    }
    await this.run(["stop", "--time", "10", observed.container.Id], "Service shutdown was not confirmed; reconcile before retrying");
    const after = await this.status(id);
    if (after.status !== "exited") throw new ServiceManagerError("Service shutdown is unresolved; inspect its status");
    return after;
  }

  async logs(id: string, lines = 80) {
    const service = this.get(id);
    if (service.secrets.length) throw new ServiceManagerError("Logs for services with mounted secrets require direct host inspection");
    if (!Number.isInteger(lines) || lines < 1 || lines > 200) throw new ServiceManagerError("Log tail must be between 1 and 200 lines");
    const observed = await this.lookup(service);
    if (!observed.container || observed.status === "drifted") throw new ServiceManagerError("Service ownership or configuration is unverified");
    const result = await this.run(["logs", "--tail", String(lines), observed.container.Id], "Could not read service logs");
    return result.slice(-32_768).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
  }
}

export async function loadServiceConfiguration(path: string) {
  const info = await lstat(path);
  if (!info.isFile() || info.size > 65_536) throw new ServiceManagerError("The service configuration must be a small regular JSON file");
  return parseServiceConfiguration(JSON.parse(await readFile(path, "utf8")));
}
