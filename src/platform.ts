import { createHash, randomUUID } from "node:crypto";
import OpenAI from "openai";
import type {
  AgentCreateParams, AgentSession, AgentSessionEvent, AgentSessionInputParam, AgentSessionItem
} from "openai/resources/beta/agents";
import type { SessionCreateParams, SessionUpdateParams } from "openai/resources/beta/agents/sessions/sessions";
import type { Turn } from "openai/resources/beta/agents/sessions/turns/turns";
import { State } from "./state.js";
import { ToolRegistry, type ToolResult } from "./tool-registry.js";

export type Environment = { type: "none" } | { type: "openai_hosted" } | { type: "self_hosted"; profile: string };
type AgentSettings = NonNullable<SessionUpdateParams["agent"]>;
type ModelSettings = Pick<NonNullable<SessionCreateParams["agent"]>, "reasoning" | "service_tier"> & { model: string };

export interface AgentDefinition {
  name: string;
  description: string;
  role: string;
  instructions: string;
  model: ModelSettings;
  toolIds: string[];
  permissions: string[];
  environment: Environment;
  budgetCents: number;
  knowledgeRefs: string[];
}

export interface Agent extends AgentDefinition {
  id: string;
  status: "enabled" | "disabled";
  revision: number;
  remote?: { id: string; revision: number };
  publishing?: string;
}

interface Session {
  id: string;
  agentId: string;
  environment: Environment;
  model: ModelSettings;
  toolIds: string[];
  remoteId?: string;
  operation: string;
  control?: "cancel" | "configure" | "delete";
  cancelTarget?: string;
  pendingConfig?: { token: string; signature: string; model: ModelSettings; toolIds: string[] };
  environmentStatus?: string;
  deleted?: boolean;
  remoteStatus?: AgentSession["status"];
  usage?: AgentSession["usage"];
  spend?: AgentSession["spend_control"];
}

interface Execution {
  id: string;
  kind: "create" | "send";
  digest: string;
  sessionId: string;
  model: ModelSettings;
  createdAt: string;
  status: "reserved" | "accepted" | "observing" | "ambiguous" | "rejected" | "completed" | "failed" | "cancelled";
  priorTurn?: string;
  turnId?: string;
  error?: string;
}

type TurnRecord = Omit<Turn, "error"> & { error: { code: string } | null };
type EventNotice = { type: string; sessionId: string; turnId?: string; summary?: string };
export type Notice = EventNotice | { type: "text"; sessionId: string; turnId: string; text: string };
type Report = (event: Notice) => void;
type Call = Extract<AgentSession["required_actions"][number], { type: "function_call" }>;
interface ToolCall {
  id: string;
  toolId: string;
  turnId: string;
  at: string;
  status: "running" | "ready" | "accepted" | "delivered";
  result?: ToolResult;
}
type Api = OpenAI["beta"]["agents"];
type EventStream = AsyncIterable<AgentSessionEvent> & { controller: AbortController };

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const keyOf = (...ids: string[]) => JSON.stringify(ids);
const now = () => new Date().toISOString();
const writes = { maxRetries: 0, timeout: 30_000 };
const noReport: Report = () => {};

function terminal(status: string): status is "completed" | "failed" | "cancelled" {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function resolved(status: Execution["status"]): boolean {
  return terminal(status) || status === "rejected";
}

function inputText(value: string): string {
  if (!value.trim() || Buffer.byteLength(value, "utf8") > 128_000) {
    throw new Error("Supply a nonempty message of no more than 128000 bytes");
  }
  checkForCredentials(value);
  return value;
}

function checkForCredentials(value: string): void {
  if (process.env.OPENAI_API_KEY && value.includes(process.env.OPENAI_API_KEY) ||
      /(?:sk-(?:proj-)?[A-Za-z0-9_-]{12,}|chh_[A-Za-z0-9_-]{43})/.test(value)) {
    throw new Error("Remove API credentials from operator input");
  }
}

export function safeText(text: string, key = process.env.OPENAI_API_KEY): string {
  return (key ? text.replaceAll(key, "[redacted]") : text)
    .replace(/(?:sk-(?:proj-)?[A-Za-z0-9_-]{12,}|chh_[A-Za-z0-9_-]{43})/g, "[redacted]")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

function safeCode(value: unknown, fallback: string): string {
  return typeof value === "string" && /^[a-z][a-z0-9_.-]{0,110}$/.test(value) ? safeText(value) : fallback;
}

export function describeError(error: unknown): string {
  if (error instanceof OpenAI.APIError) {
    return `OpenAI request failed (${error.status ?? "connection"}, ${safeCode(error.code, "unknown_code")})`;
  }
  return error instanceof Error ? safeText(error.message) : "Unexpected failure";
}

export function openAgentsApi(): Api {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey?.trim()) throw new Error("Set OPENAI_API_KEY in the operator environment to use the managed API");
  return new OpenAI({
    apiKey, baseURL: "https://api.openai.com/v1", maxRetries: 0, timeout: 30_000, logLevel: "off"
  }).beta.agents;
}

export class Platform {
  constructor(
    private readonly state: State,
    private readonly tools: ToolRegistry,
    private readonly api?: Api
  ) {}

  private remote(): Api {
    if (!this.api) throw new Error("This operation requires the OpenAI Agents API");
    return this.api;
  }

  createAgent(definition: AgentDefinition): Agent {
    this.validate(definition);
    const agent: Agent = { ...definition, id: randomUUID(), status: "enabled", revision: 1 };
    this.state.put("agents", agent.id, agent);
    return agent;
  }

  ensureAgent(id: string, definition: AgentDefinition): Agent {
    this.validate(definition);
    return this.state.write(() => {
      const previous = this.state.get<Agent>("agents", id);
      const next: Agent = { ...previous, ...definition, id, status: "enabled", revision: previous?.revision ?? 1 };
      if (previous && Object.entries(definition).every(([key, value]) =>
        JSON.stringify(previous[key as keyof AgentDefinition]) === JSON.stringify(value))) return previous;
      if (previous) next.revision++;
      this.state.put("agents", id, next);
      return next;
    });
  }

  configureAgent(id: string, changes: Partial<AgentDefinition>): Agent {
    return this.state.write(() => {
      const previous = this.getAgent(id);
      const next = { ...previous, ...changes, revision: previous.revision + 1 };
      this.validate(next);
      this.state.put("agents", id, next);
      return next;
    });
  }

  disableAgent(id: string): void {
    this.state.write(() => this.state.put("agents", id, { ...this.getAgent(id), status: "disabled" }));
  }

  listAgents(): Agent[] {
    return this.state.list("agents");
  }

  getAgent(id: string): Agent {
    const agent = this.state.get<Agent>("agents", id);
    if (!agent) throw new Error("Unknown agent ID");
    return agent;
  }

  private validate(agent: AgentDefinition): void {
    if (!agent.name.trim() || agent.name.length > 128 || !agent.role.trim() || !agent.instructions.trim() ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(agent.model.model)) {
      throw new Error("Supply an agent name, role, instructions, and a valid model ID");
    }
    if (!Number.isSafeInteger(agent.budgetCents) || agent.budgetCents < 1) {
      throw new Error("The session budget must be a positive integer in USD cents");
    }
    if (new Set(agent.toolIds).size !== agent.toolIds.length) throw new Error("Duplicate tool assignment");
    this.tools.offered(agent.toolIds);
    checkForCredentials(JSON.stringify(agent));
  }

  setStopped(stopped: boolean): void {
    this.state.write(() => this.state.put("settings", "stopped", stopped));
  }

  isStopped(): boolean {
    return this.state.get("settings", "stopped") === true;
  }

  private admit(agentId: string): Agent {
    if (this.isStopped()) throw new Error("Local submissions are stopped. Run chh resume to reopen work admission");
    const agent = this.getAgent(agentId);
    if (agent.status !== "enabled") throw new Error("Agent is disabled");
    return agent;
  }

  listSessions(agentId?: string): Session[] {
    return this.state.list("sessions", agentId);
  }

  hasSession(id: string): boolean {
    return this.state.get<Session>("sessions", id) !== undefined;
  }

  private getSession(id: string): Session {
    const session = this.state.get<Session>("sessions", id);
    if (!session) throw new Error("Unknown local session ID");
    return session;
  }

  private saveSession(session: Session): void {
    this.state.put("sessions", session.id, session, session.agentId);
  }

  private execution(session: Session): Execution {
    return this.state.get<Execution>("operations", session.operation)!;
  }

  private saveExecution(execution: Execution): void {
    this.state.put("operations", execution.id, execution, execution.sessionId);
  }

  private metadata(id: string, owner: string) {
    return { chh_instance: this.state.instance, chh_id: id, chh_owner: owner };
  }

  private agentConfig(agent: Agent): AgentCreateParams {
    return {
      ...agent.model, name: agent.name,
      instructions: `Role: ${agent.role}\n\n${agent.instructions}`,
      tools: this.tools.offered(agent.toolIds),
      multi_agent: { enabled: false }
    };
  }

  private async publish(agent: Agent): Promise<string> {
    const api = this.remote();
    const metadata = this.metadata(agent.id, "agent");
    if (agent.remote) {
      if (agent.remote.revision !== agent.revision) {
        await api.update(agent.remote.id, this.agentConfig(agent), writes);
        this.state.write(() => {
          const current = this.getAgent(agent.id);
          if (current.revision === agent.revision) {
            this.state.put("agents", agent.id, { ...current, remote: { id: agent.remote!.id, revision: agent.revision } });
          }
        });
      }
      return agent.remote.id;
    }

    const claim = this.state.write(() => {
      const current = this.admit(agent.id);
      if (current.remote) return { remoteId: current.remote.id };
      if (current.publishing) return {};
      const token = randomUUID();
      this.state.put("agents", current.id, { ...current, publishing: token });
      return { token };
    });
    if (claim.remoteId) return claim.remoteId;
    let remote;
    if (claim.token) {
      try {
        remote = await api.create({ ...this.agentConfig(agent), metadata }, writes);
      } catch (error) {
        if (definiteRejection(error)) {
          this.state.write(() => {
            const current = this.getAgent(agent.id);
            if (current.publishing === claim.token && !current.remote) {
              this.state.put("agents", agent.id, { ...current, publishing: undefined });
            }
          });
        }
        throw error;
      }
    } else {
      const matches = [];
      for await (const candidate of api.list({ limit: 100 })) {
        if (candidate.metadata?.chh_id === agent.id && candidate.metadata.chh_instance === metadata.chh_instance) {
          matches.push(candidate);
        }
      }
      if (matches.length !== 1) throw new Error("Saved-agent creation is unresolved. Inspect the OpenAI project before proceeding");
      remote = matches[0];
    }

    this.state.write(() => {
      const current = this.getAgent(agent.id);
      this.state.put("agents", agent.id, {
        ...current, publishing: undefined,
        remote: { id: remote.id, revision: claim.token ? agent.revision : 0 }
      });
    });
    return remote.id;
  }

  async createSession(agentId: string, text: string, report = noReport, signal?: AbortSignal,
    binding?: { id: string; beforeSubmit(): void }): Promise<Execution> {
    inputText(text);
    const api = this.remote();
    const original = this.admit(agentId);
    if (original.environment.type !== "none") throw new Error("This runtime supports sessions with environment none");
    signal?.throwIfAborted();
    const remoteAgent = await this.publish(original);
    signal?.throwIfAborted();
    const session = this.state.write(() => {
      const agent = this.admit(agentId);
      if (agent.revision !== original.revision) throw new Error("Agent configuration changed. Repeat session creation");
      const id = binding?.id ?? randomUUID();
      if (this.state.get("sessions", id)) throw new Error("The local session submission already exists");
      const operation = this.reserve("create", id, text, original.model);
      const reserved: Session = {
        id, agentId, operation: operation.id, environment: original.environment,
        toolIds: original.toolIds, model: original.model
      };
      this.saveSession(reserved);
      return reserved;
    });

    report({ type: "session.reserved", sessionId: session.id });
    const config = this.agentConfig(original);
    let stream: EventStream;
    try {
      binding?.beforeSubmit();
    } catch (error) {
      this.markSubmission(session, "rejected", error);
      throw error;
    }
    try {
      stream = await api.sessions.create({
        agent_id: remoteAgent,
        agent: {
          model: config.model, instructions: config.instructions, reasoning: config.reasoning,
          service_tier: config.service_tier, tools: this.tools.offered(original.toolIds),
          multi_agent: config.multi_agent
        },
        environment: { type: "none" }, input: text, stream: true,
        metadata: this.metadata(session.id, agentId),
        spend_control: { limit: original.budgetCents }
      }, { ...writes, signal });
    } catch (error) {
      this.markSubmission(session, definiteRejection(error) ? "rejected" : "ambiguous", error);
      throw error;
    }
    return this.observe(session.id, stream, report, signal, false);
  }

  private reserve(kind: Execution["kind"], sessionId: string, text: string, model: ModelSettings, priorTurn?: string): Execution {
    const operation: Execution = {
      id: randomUUID(), kind, sessionId, model, priorTurn, digest: digest(text), createdAt: now(), status: "reserved"
    };
    this.saveExecution(operation);
    return operation;
  }

  private markSubmission(session: Session, status: "accepted" | "rejected" | "ambiguous", error?: unknown): void {
    this.state.write(() => {
      const current = this.execution(session);
      if (!resolved(current.status) && !current.turnId) this.saveExecution({ ...current, status, error: error === undefined ? undefined : describeError(error) });
    });
  }

  sessionCreationRejected(id: string): boolean {
    const session = this.getSession(id);
    const operation = this.execution(session);
    return !session.remoteId && operation.kind === "create" && operation.status === "rejected";
  }

  async send(id: string, text: string, report = noReport, signal?: AbortSignal): Promise<Execution> {
    inputText(text);
    const api = this.remote();
    let session = this.getSession(id);
    this.admit(session.agentId);
    const remoteId = this.requireRemote(session);
    const stream = await api.sessions.events.stream(remoteId, { signal });
    try {
      session = await this.reconcile(session);
      const operation = this.state.write(() => {
        const current = this.getSession(id);
        this.admit(current.agentId);
        if (current.deleted || current.control || current.remoteStatus !== "idle" ||
          !resolved(this.execution(current).status)) {
          throw new Error("Session has active or unresolved work. Use session watch or inspect first");
        }
        const roots = this.state.list<TurnRecord>("turns", id).filter((turn) => turn.subagent_id === null);
        const mostRecent = roots.sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id))[0];
        if (mostRecent && !terminal(mostRecent.status)) throw new Error("The latest remote turn is still active");
        const next = this.reserve("send", id, text, current.model, mostRecent?.id);
        this.saveSession({ ...current, operation: next.id });
        return next;
      });
      session = this.getSession(id);
      try {
        await api.sessions.events.create(remoteId, {
          "Idempotency-Key": operation.id,
          events: [{
            type: "agent.session.input.message",
            input: [{ role: "user", content: [{ type: "input_text", text }] }]
          }]
        }, { ...writes, signal });
        this.markSubmission(session, "accepted");
      } catch (error) {
        this.markSubmission(session, definiteRejection(error) ? "rejected" : "ambiguous", error);
        if (definiteRejection(error)) throw error;
        report({ type: "submission.ambiguous", sessionId: id, summary: describeError(error) });
        return this.watch(id, report, signal);
      }
      return await this.observe(id, stream, report, signal, false);
    } finally {
      stream.controller.abort();
    }
  }

  async watch(id: string, report = noReport, signal?: AbortSignal): Promise<Execution> {
    const session = await this.discover(this.getSession(id));
    const stream = await this.remote().sessions.events.stream(this.requireRemote(session), { signal });
    return this.observe(id, stream, report, signal, true);
  }

  private requireRemote(session: Session): string {
    if (session.deleted) throw new Error("Session is deleted");
    if (!session.remoteId) throw new Error("Session creation is unresolved. Use session inspect --remote or session watch");
    return session.remoteId;
  }

  private async discover(session: Session): Promise<Session> {
    if (session.remoteId || resolved(this.execution(session).status)) return session;
    const matches: AgentSession[] = [];
    for await (const candidate of this.remote().sessions.list({ limit: 100 })) {
      if (candidate.metadata?.chh_id === session.id && candidate.metadata.chh_instance === this.state.instance &&
          candidate.metadata.chh_owner === session.agentId) matches.push(candidate);
    }
    if (matches.length !== 1) throw new Error("Session creation could not be uniquely reconciled. No new task was submitted");
    return this.noteSession(session.id, matches[0]);
  }

  private noteSession(id: string, remote: AgentSession): Session {
    return this.state.write(() => {
      const session = this.getSession(id);
      if (session.remoteId && session.remoteId !== remote.id) throw new Error("Remote session association mismatch");
      const updated: Session = {
        ...session, remoteId: remote.id, remoteStatus: remote.status, spend: remote.spend_control, usage: remote.usage
      };
      if (updated.pendingConfig && remote.metadata?.chh_config === updated.pendingConfig.token) {
        updated.model = updated.pendingConfig.model;
        updated.toolIds = updated.pendingConfig.toolIds;
        updated.pendingConfig = undefined;
        updated.control = undefined;
      }
      this.saveSession(updated);
      return updated;
    });
  }

  private noteTurn(session: Session, turn: Turn, bind: boolean): void {
    if (turn.session_id !== session.remoteId) return;
    this.state.write(() => {
      const id = keyOf(session.id, turn.id);
      const previous = this.state.get<TurnRecord>("turns", id);
      if (previous && terminal(previous.status) && !terminal(turn.status)) return;
      this.state.put<TurnRecord>("turns", id, {
        ...turn, error: turn.error ? { code: safeCode(turn.error.code, "turn_failed") } : null
      }, session.id);
      const current = this.getSession(session.id);
      if (current.control === "cancel" && current.cancelTarget === turn.id && terminal(turn.status)) {
        this.saveSession({ ...current, control: undefined, cancelTarget: undefined });
      }
      const execution = this.execution(current);
      if (turn.subagent_id === null && !resolved(execution.status) &&
          (execution.turnId === turn.id || (bind && !execution.turnId && execution.priorTurn !== turn.id))) {
        this.saveExecution({ ...execution, turnId: turn.id, status: terminal(turn.status) ? turn.status : "observing",
          error: turn.error ? safeCode(turn.error.code, "turn_failed") : undefined });
      }
    });
  }

  private async reconcile(session: Session): Promise<Session> {
    const api = this.remote();
    const remoteId = this.requireRemote(session);
    const remote = await api.sessions.retrieve(remoteId);
    session = this.noteSession(session.id, remote);
    const operation = this.execution(session);
    const turns: Turn[] = [];
    for await (const turn of api.sessions.turns.list(remoteId, {
      order: "asc", limit: 100, ...(operation.priorTurn && !resolved(operation.status) ? { after: operation.priorTurn } : {})
    })) {
      turns.push(turn);
      this.noteTurn(session, turn, false);
    }

    if (!resolved(operation.status) && !operation.turnId) {
      const candidates = turns.filter((turn) => turn.subagent_id === null && turn.id !== operation.priorTurn);
      const matches: Turn[] = [];
      for (const turn of candidates) {
        for await (const item of api.sessions.turns.items.list(turn.id, { session_id: remoteId, order: "asc" })) {
          if (item.type === "message" && item.role === "user" && item.content.length === 1 &&
              item.content[0].type === "input_text" && digest(item.content[0].text) === operation.digest) {
            matches.push(turn);
            break;
          }
        }
      }
      if (matches.length === 1) this.noteTurn(session, matches[0], true);
    }
    return this.getSession(session.id);
  }

  private async observe(id: string, initial: EventStream, report: Report, signal: AbortSignal | undefined,
    reconcileFirst: boolean): Promise<Execution> {
    let stream = initial;
    let incompleteOutput = reconcileFirst;
    const seen = new Set<string>();
    const reportedText = new Set<string>();
    try {
      for (let attempt = 0; attempt < 2 && !signal?.aborted; attempt++) {
        try {
          let session = this.getSession(id);
          if (reconcileFirst || attempt > 0) {
            session = await this.reconcile(session);
            if (resolved(this.execution(session).status)) break;
            await this.handleActions(session, report, signal);
          }
          for await (const event of stream) {
            if (signal?.aborted) break;
            const eventType = safeCode(event.type, "unknown_event");
            const eventId = "event_id" in event ? event.event_id : undefined;
            if (eventId && seen.has(eventId)) continue;
            if (eventId) seen.add(eventId);
            if ("session_id" in event && event.session_id !== session.remoteId) continue;
            if ("session" in event) {
              if (!session.remoteId && event.type !== "agent.session.created") continue;
              session = this.noteSession(id, event.session);
            }
            if (eventType.startsWith("agent.session.environment.")) {
              session = this.state.write(() => {
                const current = this.getSession(id);
                const updated = { ...current, environmentStatus: eventType.split(".").at(-1) };
                this.saveSession(updated);
                return updated;
              });
            }
            if ("turn" in event) {
              const usage = event.turn.usage ?? ("usage" in event ? event.usage : null);
              this.noteTurn(session, { ...event.turn, usage }, !reconcileFirst && attempt === 0);
            }
            const turnId = "turn_id" in event && event.turn_id ? event.turn_id : undefined;
            const operation = this.execution(this.getSession(id));
            if (!eventType.endsWith(".delta")) {
              this.state.put("events", keyOf(id, eventId ?? randomUUID()), { type: eventType, at: now(), turnId }, id);
              report({ type: eventType, sessionId: id, turnId });
            }
            if (event.type === "agent.session.turn.output_text.done" && turnId && turnId === operation.turnId && !incompleteOutput) {
              reportedText.add(keyOf(event.item_id, String(event.content_index)));
              report({ type: "text", sessionId: id, turnId, text: safeText(event.text) });
            }
            if (event.type === "agent.session.requires_action" && !signal?.aborted) await this.handleActions(session, report, signal);
            if (resolved(operation.status)) break;
            if (event.type === "error" || event.type === "agent.session.failed" ||
              event.type === "agent.session.environment.failed" || event.type === "agent.session.budget_reached") break;
          }
        } catch (error) {
          if (error instanceof PendingAction) throw error;
          if (!signal?.aborted) report({ type: "stream.interrupted", sessionId: id, summary: describeError(error) });
        }
        if (resolved(this.execution(this.getSession(id)).status) || signal?.aborted) break;
        stream.controller.abort();
        if (attempt === 0) {
          const session = await this.discover(this.getSession(id));
          if (session.remoteStatus === "failed") break;
          stream = await this.remote().sessions.events.stream(this.requireRemote(session), { signal });
          incompleteOutput = true;
        }
      }
    } finally {
      stream.controller.abort();
    }

    let session = this.getSession(id);
    if (!resolved(this.execution(session).status) && !signal?.aborted && session.remoteId) {
      session = await this.reconcile(session);
    }
    const result = this.execution(session);
    if (result.status === "completed" && result.turnId && (incompleteOutput || reportedText.size === 0)) {
      try {
        for await (const item of this.remote().sessions.turns.items.list(result.turnId, {
          session_id: this.requireRemote(session), order: "asc"
        }, { signal })) {
          if (item.type === "message" && item.role === "assistant" && item.phase === "final_answer") {
            for (const [index, part] of item.content.entries()) {
              if (part.type === "output_text" && (!item.id || !reportedText.has(keyOf(item.id, String(index))))) {
                report({ type: "turn.answer", sessionId: id, turnId: result.turnId, summary: safeText(part.text) });
              }
            }
          }
        }
      } catch (error) {
        report({ type: "history.unavailable", sessionId: id, turnId: result.turnId, summary: describeError(error) });
      }
    }
    if (!resolved(result.status)) {
      report({
        type: signal?.aborted ? "observation.ended" : "execution.unresolved",
        sessionId: id, turnId: result.turnId, summary: "Use session watch to reattach or session cancel to request remote cancellation"
      });
    }
    return result;
  }

  private async handleActions(session: Session, report: Report, signal?: AbortSignal): Promise<void> {
    const remoteId = this.requireRemote(session);
    const api = this.remote();
    const remote = await api.sessions.retrieve(remoteId, { signal });
    if (remote.required_actions.length > 0 && !this.execution(this.getSession(session.id)).turnId) {
      session = await this.reconcile(session);
    }
    for (const action of remote.required_actions) {
      if (signal?.aborted) return;
      if (action.type !== "function_call") {
        throw new PendingAction("Session needs an unsupported action: " + safeCode(action.type, "unknown"));
      }
      await this.handleFunction(session, action, report, signal);
    }
  }

  private async handleFunction(session: Session, action: Call, report: Report, signal?: AbortSignal): Promise<void> {
    const remoteId = this.requireRemote(session);
    const api = this.remote();
    const id = keyOf(session.id, action.turn_id, action.call_id);
    const turn = await api.sessions.turns.retrieve(action.turn_id, { session_id: remoteId }, { signal });
    if (turn.session_id !== remoteId || terminal(turn.status)) return;
    const claim = this.state.write(() => {
      const current = this.getSession(session.id);
      const previous = this.state.get<ToolCall>("tools", id);
      if (previous) return { previous };
      const call: ToolCall = { id: randomUUID(), toolId: safeCode(action.name, "unknown"), turnId: action.turn_id,
        at: now(), status: "running" };
      const agent = this.getAgent(current.agentId);
      this.state.put("tools", id, call, session.id);
      const operation = this.execution(current);
      const assigned = turn.subagent_id === null && operation.turnId === turn.id && !resolved(operation.status) &&
        !current.control && !current.deleted && agent.status === "enabled" && agent.toolIds.includes(action.name)
        ? current.toolIds : [];
      return { call, assigned, permissions: agent.permissions };
    });

    let call = claim.previous ?? claim.call!;
    if (claim.call) {
      const result = await this.tools.invoke(action.name, action.arguments, claim.assigned!, claim.permissions!, {
        agentId: session.agentId, sessionId: session.id, turnId: action.turn_id, callId: action.call_id
      });
      const sanitized = result.success ? { ...result, output: safeText(result.output) } : result;
      call = { ...call, status: "ready", result: sanitized };
      this.state.put("tools", id, call, session.id);
      report({ type: "tool.result", sessionId: session.id, turnId: action.turn_id,
        summary: `${call.toolId}: ${sanitized.success ? "success" : sanitized.error}` });
    }
    if (call.status === "running") throw new PendingAction("Tool execution is in progress or was interrupted; it will not be repeated");
    if (call.status === "delivered") return;
    const pending = await api.sessions.retrieve(remoteId, { signal });
    if (!pending.required_actions.some((entry) => entry.type === "function_call" &&
      entry.turn_id === action.turn_id && entry.call_id === action.call_id)) {
      this.state.put("tools", id, { ...call, status: "delivered" }, session.id);
      return;
    }
    const event: AgentSessionInputParam = {
      type: "agent.session.input.tool_result", call_id: action.call_id, turn_id: action.turn_id, ...call.result!
    };
    await api.sessions.events.create(remoteId, { "Idempotency-Key": call.id, events: [event] }, { ...writes, signal });
    // 202 acknowledges submission. A pending action on reconnect can still need delivery.
    this.state.put("tools", id, { ...call, status: "accepted" }, session.id);
  }

  async inspectSession(id: string, remote = false, history = false) {
    let session = this.getSession(id);
    let items: AgentSessionItem[] | undefined;
    if ((remote || history) && !session.deleted) {
      session = await this.discover(session);
      if (session.remoteId) {
        try {
          session = await this.reconcile(session);
        } catch (error) {
          if (!(error instanceof OpenAI.NotFoundError) || session.control !== "delete") throw error;
          this.finishDeletion(session.id);
          session = this.getSession(session.id);
        }
        if (history && !session.deleted) {
          items = [];
          for await (const item of this.remote().sessions.items.list(this.requireRemote(session), { order: "asc" })) items.push(item);
        }
      }
    }
    return {
      session,
      executions: this.state.list<Execution>("operations", id),
      turns: this.state.list<TurnRecord>("turns", id),
      tools: this.state.list<ToolCall>("tools", id).map(({ result, ...tool }) => ({
        ...tool, success: result?.success, error: result?.success === false ? result.error : undefined
      })),
      events: this.state.list("events", id),
      history: items?.map((item) => JSON.parse(safeText(JSON.stringify(item))) as AgentSessionItem)
    };
  }

  async configureSession(id: string, model: Pick<AgentSettings, "reasoning" | "service_tier" | "model">, toolIds?: string[]) {
    const api = this.remote();
    if (model.model !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(model.model)) {
      throw new Error("Invalid model ID");
    }
    const session = await this.reconcile(this.getSession(id));
    const tools = toolIds && this.tools.offered(toolIds);
    const signature = digest(JSON.stringify({ model, toolIds }));
    const pending = this.state.write(() => {
      const current = this.getSession(id);
      const agent = this.admit(current.agentId);
      if (current.deleted || (current.control && current.control !== "configure") ||
          current.remoteStatus !== "idle" || !resolved(this.execution(current).status)) {
        throw new Error("Session must be idle with no unresolved work");
      }
      if (toolIds?.some((tool) => !agent.toolIds.includes(tool))) throw new Error("Session tools must be assigned to the agent");
      if (current.pendingConfig) {
        if (current.pendingConfig.signature !== signature) {
          throw new Error("Reissue the same settings to recover the unresolved configuration update");
        }
        return current.pendingConfig;
      }
      const request = { token: randomUUID(), signature, model: { ...current.model, ...model },
        toolIds: toolIds ?? current.toolIds };
      this.saveSession({ ...current, control: "configure", pendingConfig: request });
      return request;
    });
    try {
      const remote = await api.sessions.update(this.requireRemote(session), {
        agent: { ...model, ...(tools ? { tools } : {}) },
        metadata: { ...this.metadata(session.id, session.agentId), chh_config: pending.token }
      }, writes);
      this.noteSession(id, remote);
    } catch (error) {
      if (definiteRejection(error)) this.clearControl(id, "configure");
      throw error;
    }
    return this.getSession(id);
  }

  async cancel(id: string, signal?: AbortSignal) {
    const api = this.remote();
    const session = await this.discover(this.getSession(id));
    const remoteId = this.requireRemote(session);
    this.state.write(() => {
      const current = this.getSession(id);
      if (current.deleted || (current.control && current.control !== "cancel")) {
        throw new Error("Another session control operation needs to finish");
      }
      this.saveSession({ ...current, control: "cancel" });
    });
    let submitted = false;
    try {
      const current = await this.reconcile(session);
      const root = this.state.list<TurnRecord>("turns", id)
        .find((turn) => turn.subagent_id === null && !terminal(turn.status));
      if (!root || !["requires_action", "in_progress"].includes(current.remoteStatus ?? "")) {
        return { accepted: false, turnId: root?.id, status: root?.status ?? current.remoteStatus };
      }
      this.state.write(() => {
        const latest = this.getSession(id);
        if (latest.cancelTarget && latest.cancelTarget !== root.id) throw new Error("Cancellation target changed");
        this.saveSession({ ...latest, control: "cancel", cancelTarget: root.id });
      });
      submitted = true;
      await api.sessions.events.create(remoteId, {
        "Idempotency-Key": digest(keyOf("cancel", remoteId, root.id)),
        events: [{ type: "agent.session.input.cancel" }]
      }, { ...writes, signal });
      const turn = await api.sessions.turns.retrieve(root.id, { session_id: remoteId }, { signal });
      this.noteTurn(current, turn, this.execution(current).turnId === root.id);
      return { accepted: true, turnId: turn.id, status: turn.status };
    } catch (error) {
      if (definiteRejection(error)) this.clearControl(id, "cancel");
      throw error;
    } finally {
      if (!submitted && !session.cancelTarget) this.clearControl(id, "cancel");
    }
  }

  private clearControl(id: string, control: Session["control"]): void {
    this.state.write(() => {
      const session = this.getSession(id);
      if (session.control === control) {
        this.saveSession({ ...session, control: undefined, cancelTarget: undefined, pendingConfig: undefined });
      }
    });
  }

  private finishDeletion(id: string): void {
    this.state.write(() => this.saveSession({ ...this.getSession(id), deleted: true, control: undefined }));
  }

  async deleteSession(id: string): Promise<void> {
    const api = this.remote();
    const session = await this.discover(this.getSession(id));
    if (session.deleted) return;
    this.state.write(() => {
      const current = this.getSession(id);
      if (current.control && current.control !== "delete") throw new Error("A session control operation is active");
      this.saveSession({ ...current, control: "delete" });
    });
    try {
      const result = await api.sessions.delete(this.requireRemote(session), writes);
      if (!result.deleted) throw new Error("OpenAI has not confirmed session deletion");
      this.finishDeletion(id);
    } catch (error) {
      if (error instanceof OpenAI.NotFoundError) {
        this.finishDeletion(id);
        return;
      }
      if (definiteRejection(error)) this.clearControl(id, "delete");
      throw error;
    }
  }
}

class PendingAction extends Error {}

function definiteRejection(error: unknown): boolean {
  return error instanceof OpenAI.APIError && error.status !== undefined &&
    [400, 401, 403, 404, 409, 422, 429].includes(error.status);
}
