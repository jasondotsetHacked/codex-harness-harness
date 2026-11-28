import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import OpenAI from "openai";
import type { TestContext } from "node:test";

type Status = "idle" | "requires_action" | "in_progress";
type Call = { type: "function_call"; turn_id: string; call_id: string; name: string; arguments: unknown };
interface Session {
  id: string;
  agent: Record<string, unknown>;
  metadata: Record<string, string>;
  status: Status;
  required_actions: Call[];
  spend_control: { limit: number; consumed: number };
  turns: { id: string; status: string; subagent_id: null; session_id: string; created_at: number; usage: null }[];
  items: { id: string; type: "message"; role: string; turn_id: string; phase?: string; content: { type: string; text: string }[] }[];
  streams: Set<ServerResponse>;
}

function sendJson(response: ServerResponse, value: unknown, status = 200): void {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
}
const page = (data: unknown[]) => ({ object: "list", data, has_more: false });

async function body(request: IncomingMessage) {
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function mockAgents(t: TestContext, toolFor?: (text: string) => Pick<Call, "name" | "arguments"> | undefined,
  options: { answer?: string; dropFirstCreate?: boolean } = {}) {
  const sessions = new Map<string, Session>();
  const agents = new Map<string, Record<string, unknown>>();
  const posted: { path: string; key?: string; type?: string; payload?: unknown }[] = [];
  let counter = 0;
  let eventCounter = 0;

  function notify(session: Session, type: string, data: Record<string, unknown>) {
    const event = JSON.stringify({ event_id: "event_" + ++eventCounter, type, ...data });
    for (const stream of session.streams) stream.write(`event: ${type}\ndata: ${event}\n\n`);
  }
  function snapshot({ turns: _turns, items: _items, streams: _streams, ...session }: Session) {
    return { ...session, environment: { type: "none" }, usage: null };
  }
  function listen(session: Session, response: ServerResponse) {
    session.streams.add(response);
    response.on("close", () => session.streams.delete(response));
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    response.flushHeaders();
  }
  function finish(session: Session, status = "completed") {
    const turn = session.turns.at(-1)!;
    turn.status = status;
    session.status = "idle";
    session.required_actions = [];
    if (status === "completed") {
      const text = options.answer ?? "Research answer from the offline fixture.";
      session.items.push({ id: turn.id + "_assistant", turn_id: turn.id, type: "message", role: "assistant",
        phase: "final_answer", content: [{ type: "output_text", text }] });
      notify(session, "agent.session.turn.output_text.delta", { session_id: session.id,
        turn_id: turn.id, item_id: turn.id + "_assistant", delta: text });
      notify(session, "agent.session.turn.output_text.done", { session_id: session.id,
        turn_id: turn.id, item_id: turn.id + "_assistant", content_index: 0, text });
    }
    notify(session, "agent.session.turn." + status, { session_id: session.id, turn_id: turn.id, turn });
  }
  function begin(session: Session, text: string, silent = false) {
    const turn = { id: "turn_" + ++counter, created_at: counter, status: "in_progress",
      subagent_id: null, session_id: session.id, usage: null };
    session.status = "in_progress";
    session.turns.push(turn);
    session.items.push({ id: turn.id + "_user", turn_id: turn.id, type: "message", role: "user",
      content: [{ type: "input_text", text }] });
    if (!silent) notify(session, "agent.session.turn.created", { session_id: session.id, turn_id: turn.id, turn });
    if (text === "cancel this") return;
    if (text === "disconnect after commentary") {
      const progress = "Checking the available sources.";
      const itemId = turn.id + "_commentary";
      session.items.push({ id: itemId, turn_id: turn.id, type: "message", role: "assistant",
        phase: "commentary", content: [{ type: "output_text", text: progress }] });
      notify(session, "agent.session.turn.output_text.done", { session_id: session.id,
        turn_id: turn.id, item_id: itemId, content_index: 0, text: progress });
      for (const stream of session.streams) stream.end();
      session.streams.clear();
      finish(session);
      return;
    }
    if (text === "fail after subagent") {
      const subagent = { ...turn, id: turn.id + "_sub", subagent_id: "sub_1", status: "completed" };
      notify(session, "agent.session.turn.completed", { session_id: session.id, turn_id: subagent.id, turn: subagent });
      notify(session, "agent.session.future_event", { session_id: session.id, turn_id: turn.id });
      finish(session, "failed");
      return;
    }
    const custom = toolFor?.(text);
    if (custom || text === "research" || text === "unauthorized" || text === "invalid arguments") {
      session.status = "requires_action";
      turn.status = "waiting";
      session.required_actions = [{
        type: "function_call", turn_id: turn.id, call_id: turn.id + "_call",
        ...(custom ?? { name: text === "unauthorized" ? "unassigned_tool" : "lookup_reference",
        arguments: text === "invalid arguments" ? { topic: "invalid" } : { topic: "provenance" } })
      }];
      notify(session, "agent.session.requires_action", { session: snapshot(session) });
      notify(session, "agent.session.requires_action", { session: snapshot(session) });
      return;
    }
    finish(session);
  }

  const server = createServer((request, response) => void route(request, response).catch((error) => {
    t.diagnostic(String(error));
    if (!response.headersSent) sendJson(response, { error: { code: "fixture_failure" } }, 500);
    else response.destroy();
  }));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  async function route(request: IncomingMessage, response: ServerResponse) {
    assert.equal(request.headers.authorization, "Bearer mock-only");
    assert.equal(request.headers["openai-beta"], "agents=v1");
    const uri = new URL(request.url!, "http://localhost");
    const path = uri.pathname.replace(/^\/v1\/agents\/?/, "");
    const method = request.method;
    if (path === "" && method === "POST") {
      const params = await body(request);
      const id = "agent_" + ++counter;
      const agent = { ...params, id };
      agents.set(id, agent);
      posted.push({ path, payload: params });
      return sendJson(response, agent);
    }
    if (path === "" && method === "GET") return sendJson(response, page([...agents.values()]));
    if (agents.has(path) && method === "POST") {
      const params = await body(request);
      const agent = { ...agents.get(path), ...params };
      agents.set(path, agent);
      return sendJson(response, agent);
    }
    if (path === "sessions" && method === "GET") return sendJson(response, page([...sessions.values()].map(snapshot)));
    if (path === "sessions" && method === "POST") {
      const params = await body(request);
      assert.equal(params.environment.type, "none");
      assert.ok(agents.has(params.agent_id));
      assert.equal(params.stream, true);
      posted.push({ path, payload: params });
      if (params.input === "reject create") return sendJson(response, { error: { code: "rate_limit" } }, 429);
      const session: Session = { id: "sess_" + ++counter, status: "idle", agent: params.agent,
        metadata: params.metadata, required_actions: [], spend_control: { limit: params.spend_control.limit, consumed: 0 },
        streams: new Set(), turns: [], items: [] };
      sessions.set(session.id, session);
      if (params.input === "lost create" || options.dropFirstCreate && sessions.size === 1) {
        begin(session, params.input, true);
        response.destroy();
        return;
      }
      listen(session, response);
      notify(session, "agent.session.created", { session: snapshot(session) });
      begin(session, params.input);
      return;
    }
    const [, id, action, turnId, items] = path.split("/");
    const session = sessions.get(id);
    if (!session) return sendJson(response, { error: { code: "not_found" } }, 404);

    if (!action && method === "GET") return sendJson(response, snapshot(session));
    if (!action && method === "POST") {
      const params = await body(request);
      session.agent = { ...session.agent, ...params.agent };
      session.metadata = params.metadata ?? session.metadata;
      posted.push({ path, payload: params });
      if (params.agent.reasoning?.effort === "high") {
        response.destroy();
        return;
      }
      return sendJson(response, snapshot(session));
    }
    if (!action && method === "DELETE") {
      if (session.status !== "idle") return sendJson(response, { error: { code: "active" } }, 409);
      sessions.delete(id);
      return sendJson(response, { id, deleted: true, object: "agent.session.deleted" });
    }
    if (action === "items") return sendJson(response, page(session.items));
    if (action === "turns" && turnId && items) {
      return sendJson(response, page(session.items.filter((item) => item.turn_id === turnId)));
    }
    if (action === "turns" && turnId) return sendJson(response, session.turns.find((turn) => turn.id === turnId));
    if (action === "turns") {
      const after = uri.searchParams.get("after");
      return sendJson(response, page(session.turns.slice(session.turns.findIndex((turn) => turn.id === after) + 1)));
    }
    if (action === "events" && method === "GET") return listen(session, response);
    if (action === "events" && method === "POST") {
      assert.ok(session.streams.size || session.status !== "idle");
      const params = await body(request);
      const [event] = params.events;
      const key = request.headers["idempotency-key"];
      assert.equal(typeof key, "string");
      posted.push({ path, key: key as string, type: event.type, payload: event });
      if (event.type === "agent.session.input.message" && event.input[0].content[0].text === "lost response") {
        for (const stream of session.streams) stream.destroy();
        begin(session, "lost response", true);
        response.destroy();
        return;
      }
      response.writeHead(202).end();
      if (event.type === "agent.session.input.message") begin(session, event.input[0].content[0].text);
      if (event.type === "agent.session.input.tool_result") {
        assert.equal(event.turn_id, session.turns.at(-1)?.id);
        assert.equal(event.call_id, session.required_actions[0]?.call_id);
        finish(session);
      }
      if (event.type === "agent.session.input.cancel") finish(session, "cancelled");
      return;
    }
    sendJson(response, { error: { code: "unhandled_fixture_path" } }, 404);
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    api: new OpenAI({
      apiKey: "mock-only", baseURL: "http://127.0.0.1:" + address.port + "/v1",
      maxRetries: 0, timeout: 4000, logLevel: "off"
    }).beta.agents, posted
  };
}
