import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { choice, field, object, RequestError } from "../command-input.js";
import { jsonBody } from "../command-worker.js";
import { describeError } from "../platform.js";
import { ControlPlane, memberInput } from "./control.js";
import { WorkRuntime } from "./runtime.js";
import { Store } from "./store.js";

const root = "/api/v2";
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const mime: Record<string, string> = {
  html: "text/html; charset=utf-8", js: "application/javascript; charset=utf-8",
  css: "text/css; charset=utf-8", webmanifest: "application/manifest+json",
  png: "image/png", svg: "image/svg+xml", ico: "image/x-icon", woff2: "font/woff2"
};

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
}

function cookie(req: IncomingMessage) {
  return /(?:^|;\s*)chh_v2=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1];
}

function cursor(value: string | undefined | null) {
  const id = value === undefined || value === null || value === "" ? 0 : Number(value);
  if (!Number.isSafeInteger(id) || id < 0 || (value && !/^\d+$/.test(value))) throw new RequestError(400, "Invalid event cursor");
  return id;
}
function eventLimit(value: string | null) {
  if (value === null) return 100;
  const limit = cursor(value);
  if (limit < 1 || limit > 250) throw new RequestError(400, "Event limit must be between 1 and 250");
  return limit;
}
function idMatch(path: string, collection: string, suffix = "") {
  return new RegExp("^" + root + "/" + collection + "/([a-zA-Z0-9_-]{1,128})" + suffix + "$").exec(path)?.[1];
}

function asset(res: ServerResponse, path: string, directory: URL) {
  const file = path === "/" ? "index.html" : path.slice(1);
  const isHashed = /^assets\/[a-zA-Z0-9_.-]+\.(?:js|css|png|svg|woff2)$/.test(file);
  if (!isHashed && !/^(?:index\.html|(?:sw|registerSW)\.js|manifest\.webmanifest|(?:icon|favicon)[a-zA-Z0-9_-]*\.(?:png|svg|ico))$/.test(file)) {
    return false;
  }
  try {
    const contents = readFileSync(new URL(file, directory));
    res.writeHead(200, {
      "content-type": mime[file.split(".").at(-1)!],
      "cache-control": isHashed ? "public, max-age=31536000, immutable" : "no-cache"
    }).end(contents);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    json(res, 404, { error: "Static asset unavailable. Build console-v2 before starting the server." });
  }
  return true;
}

export function v2Server(control: ControlPlane, publicPort: number, frontend = new URL("../../../console-v2/dist/", import.meta.url)) {
  const hosts = new Set(["127.0.0.1:" + publicPort, "localhost:" + publicPort]);
  let streams = 0;
  const { store } = control;

  const server = createServer({ headersTimeout: 8000, requestTimeout: 10000 }, async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("content-security-policy", csp);
    try {
      const host = req.headers.host;
      if (!host || !hosts.has(host) || req.headers.origin && req.headers.origin !== "http://" + host) {
        throw new RequestError(403, "Use the local workspace address");
      }
      if (!req.url?.startsWith("/") || req.url.startsWith("//")) throw new RequestError(400, "Invalid request path");
      const url = new URL(req.url, "http://" + host);
      const path = url.pathname;
      const method = req.method;
      if (method === "GET" && path === "/healthz") {
        store.db.prepare("SELECT 1").get();
        return json(res, 200, { ok: true });
      }
      if (method === "GET" && !path.startsWith(root + "/") && asset(res, path, frontend)) return;
      if (!path.startsWith(root + "/")) throw new RequestError(404, "Route not found");

      let body: Record<string, unknown> = {};
      if (method !== "GET") {
        if (!["POST", "PUT", "PATCH", "DELETE"].includes(method ?? "")) throw new RequestError(405, "Method not allowed");
        if (req.headers["x-chh-action"] !== "1") throw new RequestError(403, "Missing request authorization header");
        if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json") throw new RequestError(415, "Send application/json");
        body = object(await jsonBody(req, 32_768));
      }
      const session = cookie(req);
      if (method === "POST" && path === root + "/auth/login") {
        const { session: next, member, maxAge } = store.login(typeof body.token === "string" ? body.token : "");
        if (session && session !== next) store.logout(session);
        res.setHeader("set-cookie", "chh_v2=" + next + "; Path=/api/v2; HttpOnly; SameSite=Strict; Max-Age=" + maxAge);
        return json(res, 200, { member });
      }
      if (method === "POST" && path === root + "/auth/logout") {
        store.logout(session);
        res.setHeader("set-cookie", "chh_v2=; Path=/api/v2; HttpOnly; SameSite=Strict; Max-Age=0");
        return json(res, 200, { ok: true });
      }
      const member = store.authenticate(req.headers.authorization, session);
      const ws = member.workspaceId;

      if (method === "GET") {
        if (path === root + "/auth/me") return json(res, 200, { member });
        if (path === root + "/snapshot") {
          return json(res, 200, control.snapshot(member, cursor(url.searchParams.get("approvalPage"))));
        }
        if (path === root + "/events/history") {
          const after = cursor(url.searchParams.get("after"));
          const floor = store.eventFloor(ws);
          const type = url.searchParams.get("type") || undefined;
          if (type && !/^[a-z][a-z0-9_.-]{0,99}$/.test(type)) throw new RequestError(400, "Invalid event type");
          const events = store.events(ws, { after: Math.max(floor, after), limit: eventLimit(url.searchParams.get("limit")), type });
          return json(res, 200, { events, cursor: events.at(-1)?.id ?? Math.max(floor, after), reset: after < floor });
        }
        if (path === root + "/events") {
          if (streams >= 32) throw new RequestError(503, "Event stream capacity reached");
          let after = cursor(typeof req.headers["last-event-id"] === "string" ? req.headers["last-event-id"] : url.searchParams.get("after"));
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" });
          res.flushHeaders();
          streams++;
          let lastWrite = Date.now();
          const tick = () => {
            try {
              store.authenticate(req.headers.authorization, session);
              const floor = store.eventFloor(ws);
              const head = store.events(ws, { limit: 1 })[0]?.id ?? floor;
              if (after < floor || after > head) {
                after = head;
                const reset = { id: head, type: "stream.reset", at: Date.now(), actorId: "system", entityId: ws, correlationId: ws, details: { floor } };
                if (!res.write("id: " + head + "\ndata: " + JSON.stringify(reset) + "\n\n")) return res.end();
              }
              for (const event of store.events(ws, { after, limit: 100 })) {
                after = event.id;
                lastWrite = Date.now();
                if (!res.write("id: " + event.id + "\ndata: " + JSON.stringify(event) + "\n\n")) return res.end();
              }
              if (Date.now() - lastWrite > 8000) {
                lastWrite = Date.now();
                if (!res.write(": heartbeat\n\n")) return res.end();
              }
            } catch { res.end(); }
          };
          const timer = setInterval(tick, 400);
          res.once("close", () => { clearInterval(timer); streams--; });
          res.write("retry: 1200\n\n");
          tick();
          return;
        }
        const schedule = idMatch(path, "schedules", "/history");
        if (schedule) return json(res, 200, control.scheduleHistory(member, schedule));
        const history = idMatch(path, "agents", "/history");
        if (history) return json(res, 200, store.agentHistory(ws, history));
        const artifactId = idMatch(path, "artifacts", "/content");
        if (artifactId) {
          const item = store.readArtifact(ws, artifactId);
          const name = item.name.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 120) || "artifact";
          return res.writeHead(200, { "content-type": item.mediaType + "; charset=utf-8",
            "content-disposition": 'attachment; filename="' + name + '"' }).end(item.content);
        }
        const artifact = idMatch(path, "artifacts");
        if (artifact) {
          const item = store.artifacts(ws, artifact)[0];
          if (!item) throw new RequestError(404, "Artifact not found");
          return json(res, 200, item);
        }
      }

      if (method === "POST") {
        if (path === root + "/schedules") return json(res, 201, control.schedule(member, body));
        if (path === root + "/workflows") return json(res, 201, control.defineWorkflow(member, body));
        if (path === root + "/objectives") return json(res, 202, control.startWork(member, body));
        if (path === root + "/teams/research") return json(res, 200, control.installResearch(member));
        if (path === root + "/teams") return json(res, 201, control.saveTeam(member, body));
        if (path === root + "/archetypes") return json(res, 201, control.publishArchetype(member, body));
        if (path === root + "/agents") return json(res, 201, control.createAgent(member, body));
        if (path === root + "/conversations") return json(res, 201, control.conversation(member, field(body.title, "Title", 128)));
        if (path === root + "/control") return json(res, 200, control.control(member, choice(body.action, ["pause", "resume", "stop"], "action")) ?? { ok: true });
        if (path === root + "/knowledge") return json(res, 201, control.proposeKnowledge(member, body));
        if (path === root + "/members") {
          const input = memberInput(body);
          return json(res, 201, store.invite(member, input.name, input.role));
        }
        const conversation = idMatch(path, "conversations", "/messages");
        if (conversation) return json(res, 202, control.submit(member, conversation, body));
        const approval = idMatch(path, "approvals");
        if (approval) return json(res, 200, control.decide(member, approval, choice(body.decision, ["approve", "reject"], "decision") === "approve") ?? { ok: true });
        const knowledge = idMatch(path, "knowledge", "/decision");
        if (knowledge) return json(res, 200, control.decideKnowledge(member, knowledge, choice(body.decision, ["approve", "reject"], "decision") === "approve"));
        const attempt = idMatch(path, "attempts", "/reconcile");
        if (attempt) return json(res, 202, control.reconcile(member, attempt) ?? { ok: true });
        const run = idMatch(path, "runs", "/cancel");
        if (run) return json(res, 200, control.cancel(member, run) ?? { ok: true });
      }
      if (method === "PUT" && path === root + "/budgets") return json(res, 200, control.budget(member, body));
      if (method === "PATCH") {
        const schedule = idMatch(path, "schedules");
        if (schedule) return json(res, 200, control.setSchedulePaused(member, schedule, body.paused));
        const agent = idMatch(path, "agents");
        if (agent) return json(res, 200, control.updateAgent(member, agent, body));
        const team = idMatch(path, "teams");
        if (team) return json(res, 200, control.saveTeam(member, body, team));
      }
      if (method === "DELETE") {
        const target = idMatch(path, "members");
        if (target) {
          store.revoke(member, target);
          return json(res, 200, { ok: true });
        }
      }
      throw new RequestError(404, "Route not found");
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.end();
      if (error instanceof RequestError) return json(res, error.status, { error: describeError(error) });
      // Application validation also uses plain errors in the workflow layer.
      if (error instanceof Error && !(error as NodeJS.ErrnoException).code) return json(res, 422, { error: describeError(error) });
      const failure = error as { code?: string; errcode?: number };
      if (failure?.code && /^[A-Z0-9_]{1,48}$/.test(failure.code)) {
        console.error("CHH request failed", failure.code, Number.isSafeInteger(failure.errcode) ? failure.errcode : "");
      }
      return json(res, 500, { error: "The workspace could not finish this request" });
    }
  });
  // Bounds per-process resource use including idle connections from unauthenticated clients.
  server.maxConnections = 128;
  return server;
}

function port(value: string) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error("Invalid listen port");
  return n;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const listenPort = port(process.env.CHH_PORT ?? "4780");
  const publicPort = port(process.env.CHH_PUBLIC_PORT ?? String(listenPort));
  const store = new Store();
  const runtime = new WorkRuntime(store);
  const server = v2Server(new ControlPlane(store, runtime, process.env.CHH_ALLOW_LIVE === "1"), publicPort);
  const close = () => {
    server.close(() => store.close());
    server.closeAllConnections();
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  server.listen(listenPort, process.env.CHH_BIND ?? "127.0.0.1", () => {
    console.log("CHH Command Center V2 ready at http://127.0.0.1:" + publicPort);
  });
}
