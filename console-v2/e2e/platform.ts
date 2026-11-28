import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, test as base } from "@playwright/test";

type Platform = {
  url: string;
  token: string;
  restartControl: () => Promise<void>;
};

const root = fileURLToPath(new URL("../../", import.meta.url));

async function unusedPort() {
  const candidate = createServer().listen(0, "127.0.0.1");
  await once(candidate, "listening");
  const info = candidate.address();
  if (!info || typeof info === "string") throw new Error("Could not reserve a loopback port");
  await new Promise<void>((resolve, reject) => candidate.close((error) => error ? reject(error) : resolve()));
  return info.port;
}

async function close(process: ChildProcess | undefined) {
  if (!process || process.exitCode !== null || process.signalCode) return;
  const exited = once(process, "exit");
  process.kill();
  await exited;
}

export const test = base.extend<{ platform: Platform }>({
  platform: async ({}, use) => {
    const state = await mkdtemp(join(tmpdir(), "chh-browser-"));
    const port = await unusedPort();
    const url = "http://127.0.0.1:" + port;
    const env = {
      ...process.env,
      CHH_STATE_DIR: state,
      CHH_ALLOW_LIVE: "0",
      CHH_ENABLE_LIVE: "0",
      CHH_FIXTURE_DELAY_MS: "850",
      CHH_PORT: String(port),
      CHH_PUBLIC_PORT: String(port),
      CHH_BIND: "127.0.0.1"
    };

    let control: ChildProcess | undefined;
    let worker: ChildProcess | undefined;
    let errors = "";
    function launch(script: string) {
      const child = spawn(process.execPath, ["dist/src/v2/" + script + ".js"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout?.resume();
      child.stderr?.on("data", (buffer) => { errors = (errors + String(buffer)).slice(-6000); });
      return child;
    }
    async function startControl() {
      control = launch("server");
      for (let attempt = 0; attempt < 80; attempt++) {
        if (control.exitCode !== null) throw new Error("Control plane exited: " + errors);
        if (await fetch(url + "/healthz", { signal: AbortSignal.timeout(300) }).then((res) => res.ok).catch(() => false)) return;
        await sleep(80);
      }
      throw new Error("Control plane readiness timed out: " + errors);
    }

    try {
      const token = execFileSync(process.execPath, ["dist/src/v2/cli.js", "owner", "--name", "Browser research workspace"], {
        cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
      }).trim();
      await startControl();
      worker = launch("worker");
      await use({
        url,
        token,
        async restartControl() {
          await close(control);
          await startControl();
        }
      });
    } finally {
      await Promise.all([close(control), close(worker)]);
      await rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

export { expect };
