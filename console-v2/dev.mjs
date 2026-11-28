import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { RequestError } from "../dist/src/command-input.js";
import { ControlPlane } from "../dist/src/v2/control.js";
import { WorkRuntime } from "../dist/src/v2/runtime.js";
import { v2Server } from "../dist/src/v2/server.js";
import { Store } from "../dist/src/v2/store.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const state = resolve(root, process.env.CHH_STATE_DIR ?? ".chh/dev-v2");
const shutdown = new AbortController();
const stop = () => shutdown.abort();
let api;
let frontend;
let store;
let worker;
let workerClosed;

function port(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`Invalid ${name} port`);
  return value;
}

function ownerToken(store, rotate) {
  try {
    return store.owner("local", "Development workspace", rotate);
  } catch (error) {
    if (!rotate && error instanceof RequestError && error.status === 409) return undefined;
    throw error;
  }
}

process.once("SIGINT", stop);
process.once("SIGTERM", stop);
// Vite can also exit on SIGTERM or stdin closure.
process.once("exit", () => worker?.kill());
try {
  const args = process.argv.slice(2);
  const rotate = args.length === 1 && args[0] === "--rotate-owner";
  if (args.length && !rotate) throw new Error("Usage: npm run dev:v2 -- [--rotate-owner]");
  const apiPort = port("CHH_PORT", 4781);
  const uiPort = port("CHH_DEV_PORT", 5173);
  if (apiPort === uiPort) throw new Error("CHH_PORT and CHH_DEV_PORT must differ");
  process.env.CHH_PORT = String(apiPort);
  frontend = await createServer({
    root: fileURLToPath(new URL("./", import.meta.url)),
    server: { host: "localhost", port: uiPort, strictPort: true }
  });
  await frontend.listen();
  shutdown.signal.throwIfAborted();

  store = new Store(state);
  api = v2Server(new ControlPlane(store, new WorkRuntime(store)), apiPort);
  const listening = once(api, "listening");
  api.listen(apiPort, "127.0.0.1");
  await listening;
  shutdown.signal.throwIfAborted();

  const token = ownerToken(store, rotate);
  worker = spawn(process.execPath, ["dist/src/v2/worker.js"], {
    cwd: root,
    env: { ...process.env, CHH_STATE_DIR: state, CHH_ENABLE_LIVE: "0" },
    stdio: "inherit"
  });
  workerClosed = new Promise((done) => worker.once("close", done));
  worker.once("error", (error) => shutdown.abort(error));
  worker.once("exit", (code, signal) => shutdown.abort(new Error(`Worker exited (${signal ?? code})`)));
  console.log(`Offline Command Center at http://localhost:${uiPort}`);
  console.log(`Development state: ${state}`);
  if (token) console.log(`Development owner token: ${token}`);
  if (!shutdown.signal.aborted) await new Promise((done) => shutdown.signal.addEventListener("abort", done, { once: true }));
  shutdown.signal.throwIfAborted();
} catch (error) {
  if (shutdown.signal.reason?.name !== "AbortError") {
    console.error(shutdown.signal.reason?.message ?? error.message);
    process.exitCode = 1;
  }
} finally {
  const apiClosed = new Promise((done) => {
    if (!api) return done();
    api.close(done);
    api.closeAllConnections();
  });
  worker?.kill();
  await Promise.all([apiClosed, frontend?.close(), workerClosed]);
  store?.close();
}
