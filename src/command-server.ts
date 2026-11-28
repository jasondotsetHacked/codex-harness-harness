import { createServer, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CommandCenter } from "./command-center.js";
import { object, RequestError } from "./command-input.js";
import { jsonBody } from "./command-worker.js";
import { describeError, openAgentsApi } from "./platform.js";
import { State } from "./state.js";

const web = new Map([
  ["/", { file: "index.html", mime: "text/html; charset=utf-8" }],
  ["/command.css", { file: "command.css", mime: "text/css; charset=utf-8" }],
  ["/command.js", { file: "command.js", mime: "application/javascript; charset=utf-8" }]
]);

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
}

export function commandServer(center: CommandCenter, publicPort: number, apiAvailable = false) {
  const hosts = new Set(["127.0.0.1:" + publicPort, "localhost:" + publicPort]);
  const origins = new Set([...hosts].map((host) => "http://" + host));
  return createServer({ headersTimeout: 8_000, requestTimeout: 10_000 }, async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("content-security-policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      if (!req.headers.host || !hosts.has(req.headers.host) ||
          req.headers.origin && !origins.has(req.headers.origin)) throw new RequestError(403, "Use the local workspace address");
      const url = new URL(req.url ?? "/", "http://" + req.headers.host);
      const path = url.pathname;
      if (req.method === "GET") {
        if (path === "/healthz") return json(res, 200, { ok: true });
        const asset = web.get(path);
        if (asset) {
          return res.writeHead(200, { "content-type": asset.mime })
            .end(readFileSync(new URL("../../console/" + asset.file, import.meta.url)));
        }
      }
      const member = center.auth.authenticate(req.headers.authorization);
      if (req.method === "GET") {
        if (path === "/api/workspace") return json(res, 200, { ...center.view(member), apiAvailable });
        const session = /^\/api\/sessions\/([a-f0-9-]{36})$/.exec(path);
        if (session) return json(res, 200, await center.session(member, session[1]));
      }
      if (req.method === "POST") {
        if (req.headers["content-type"] !== "application/json") throw new RequestError(415, "Send application/json");
        const body = await jsonBody(req, 155_000);
        if (path === "/api/chat") {
          if (!apiAvailable) throw new RequestError(503, "Connect an Agents API key to use chat");
          const message = object(body).message;
          const line = (value: unknown) => {
            if (res.destroyed || res.writableEnded) return;
            if (!res.headersSent) res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
            // A disconnected browser does not cancel a managed turn.
            if (!res.write(JSON.stringify(value) + "\n") && res.writableLength > 256_000) res.destroy();
          };
          const result = await center.chat(member, message, (event) => line(event));
          line({ type: "chat.outcome", result });
          return res.end();
        }
        if (path === "/api/approvals") return json(res, 200, await center.decide(member, body));
        const action = /^\/api\/sessions\/([a-f0-9-]{36})\/(watch|cancel|history)$/.exec(path);
        if (action) return json(res, 200, await center.session(member, action[1], action[2]));
        const settings = /^\/api\/settings\/([a-z-]+)$/.exec(path);
        if (settings) return json(res, 200, center.configure(member, settings[1], body));
      }
      throw new RequestError(404, "Route not found");
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      const message = describeError(error);
      if (res.headersSent) res.end(JSON.stringify({ type: "chat.error", message }) + "\n");
      else json(res, error instanceof RequestError ? error.status : 422, { error: message });
    }
  });
}

function port(value: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > 65535) throw new Error("Use a valid port");
  return number;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const file = process.env.CHH_OPENAI_KEY_FILE;
  if (file) process.env.OPENAI_API_KEY = readFileSync(file, "utf8").trim();
  const api = process.env.OPENAI_API_KEY?.trim() ? openAgentsApi() : undefined;
  const listenPort = port(process.env.CHH_PORT ?? "4780");
  const publicPort = port(process.env.CHH_PUBLIC_PORT ?? String(listenPort));
  const state = new State();
  const center = new CommandCenter(state, process.env.CHH_MODEL ?? "gpt-6.1-terra", api, process.env.CHH_WORKER_SOCKET);
  const server = commandServer(center, publicPort, !!api);
  server.listen(listenPort, process.env.CHH_BIND ?? "127.0.0.1", () => {
    console.log("CHH ready at http://127.0.0.1:" + publicPort);
  });
}
