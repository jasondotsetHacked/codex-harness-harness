import { readFileSync } from "node:fs";
import { describeError, openAgentsApi } from "../platform.js";
import { researchHandlers } from "./reference.js";
import { coreHandlers } from "./core.js";
import { WorkRuntime } from "./runtime.js";
import { Store } from "./store.js";
import { WorkScheduler } from "./scheduler.js";

async function main() {
  const store = new Store();
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const healthcheck = process.argv[2] === "--health";
    const runtime = new WorkRuntime(store, {
      ...coreHandlers,
      ...researchHandlers(Number(process.env.CHH_FIXTURE_DELAY_MS ?? 300))
    }, {
      liveHandlers: healthcheck ? undefined : await configureLive(store),
      concurrency: Number(process.env.CHH_WORKER_CONCURRENCY ?? 2),
      workspaceConcurrency: Number(process.env.CHH_WORKSPACE_CONCURRENCY ?? 8)
    });
    if (healthcheck) {
      if (!runtime.healthy()) process.exitCode = 1;
      return;
    }
    const scheduler = new WorkScheduler(store, runtime);
    await runtime.run(shutdown.signal, () => scheduler.tick());
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    store.close();
  }
}

async function configureLive(store: Store) {
  if (process.env.CHH_ENABLE_LIVE !== "1") return undefined;
  const keyFile = process.env.OPENAI_API_KEY_FILE;
  if (keyFile) process.env.OPENAI_API_KEY = readFileSync(keyFile, "utf8").trim();
  const { liveHandlers } = await import("./live.js");
  return liveHandlers(store, openAgentsApi());
}

main().catch((error: unknown) => {
  console.error(describeError(error));
  process.exitCode = 1;
});
