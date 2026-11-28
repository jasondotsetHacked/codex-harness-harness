import type { TestContext } from "node:test";
import type { ContainerInspection, DockerRunner } from "../src/docker.js";

export function mockSandboxHost(t: TestContext, uid = 1000): void {
  for (const [method, id] of [["getuid", uid], ["getgid", 1000]] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(process, method);
    Object.defineProperty(process, method, { configurable: true, value: () => id });
    t.after(() => {
      if (descriptor) Object.defineProperty(process, method, descriptor);
      else Reflect.deleteProperty(process, method);
    });
  }
}

export class FakeDocker implements DockerRunner {
  calls: string[][] = [];
  createOutput = "a".repeat(64);
  status = "missing";
  failStart = false;
  removeFails = false;
  container?: ContainerInspection;

  async run(args: readonly string[]): Promise<string> {
    this.calls.push([...args]);
    switch (args[0]) {
      case "ps":
        return this.status === "running" ? this.container!.Id : "";
      case "create": {
        const value = (flag: string) => args[args.indexOf(flag) + 1];
        const source = /^type=bind,source=(.*),target=\/workspace(,readonly)?$/.exec(value("--mount"))!;
        const labels = Object.fromEntries(args.flatMap((arg, index) =>
          arg === "--label" ? [args[index + 1].split("=")] : []));
        this.status = "created";
        this.container = {
          Id: "a".repeat(64), Name: "/" + value("--name"), Config: { Labels: labels }, State: { Status: this.status },
          HostConfig: { Mounts: [{ Type: "bind", Source: source[1], Target: "/workspace" }] },
          Mounts: [{ Type: "bind", Source: source[1], Destination: "/workspace", RW: !source[2] }]
        };
        return this.createOutput;
      }
      case "start":
        if (this.failStart) throw new Error("start failed");
        this.status = "running";
        return "";
      case "container":
        if (this.status === "missing") throw new Error("Error: No such container: " + args.at(-1));
        return JSON.stringify({ ...this.container, State: { Status: this.status } });
      case "exec":
        return "v22.0.0";
      case "rm":
        if (this.removeFails) throw new Error("Docker removal failed");
        this.status = "missing";
        return "";
      default:
        return "";
    }
  }
}
