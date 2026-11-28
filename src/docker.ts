import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface DockerRunner {
  run(args: readonly string[]): Promise<string>;
}

/** Calls Docker directly, without a shell or string interpolation of commands. */
export class DockerCli implements DockerRunner {
  async run(args: readonly string[]): Promise<string> {
    const { stdout, stderr } = await execFileAsync("docker", [...args], {
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      timeout: 10 * 60 * 1000
    });
    if (args[0] === "logs") {
      return [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n").trim();
    }
    return stdout.trim();
  }
}

export interface ContainerInspection {
  Id: string;
  Name: string;
  Config: { Labels?: Record<string, string> | null };
  HostConfig: { Mounts?: { Type: string; Source: string; Target: string }[] | null };
  Mounts?: { Type: string; Source: string; Destination: string; RW: boolean }[];
  State: { Status: string };
}

export async function inspectContainer(docker: DockerRunner, target: string): Promise<ContainerInspection | undefined> {
  try {
    const value = JSON.parse(await docker.run(["container", "inspect", "--format", "{{json .}}", target])) as ContainerInspection;
    if (!value?.Id || !value.Config || !value.HostConfig || !value.State) throw new Error("Invalid Docker inspection response");
    return value;
  } catch (error) {
    if (error instanceof Error && /(?:^|\n)Error(?: response from daemon)?: No such (?:container|object): [^\r\n]+/i.test(error.message)) {
      return undefined;
    }
    throw error;
  }
}
