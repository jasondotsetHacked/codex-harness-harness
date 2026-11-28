import { createHash, randomUUID } from "node:crypto";
import { choice, field, object, RequestError, strings } from "../command-input.js";
import { safeText } from "../platform.js";
import { researchDefinition, referenceCapabilities, sourceGrant } from "./reference.js";
import { WorkRuntime, type WorkflowDefinition } from "./runtime.js";
import { WorkScheduler } from "./scheduler.js";
import { budgetScopes, role, Store, type Agent, type Member, type Team } from "./store.js";

type Conversation = { id: string; title: string; createdAt: number; actorId: string };
type Message = { id: string; conversationId: string; actorId: string; role: "human" | "orchestrator"; text: string; createdAt: number; objectiveId?: string; workflowId?: string; requestHash?: string };
type Archetype = { id: string; version: number; name: string; description: string; instructions: string; role: string; capabilities: string[]; tools: string[] };
type Knowledge = { id: string; title: string; content: string; source: string; scope: "organization" | "team" | "agent"; targetId: string; actorId: string; status: "proposed" | "validated" | "rejected" | "superseded"; revision: number; replaces?: string; createdAt: number };
const template = "reference-research-v1";

const descriptions = {
  planner: ["Planning agent", "Turn the objective into bounded tasks with testable acceptance criteria."],
  researcher: ["Research agent", "Use only sources supplied by the workflow. Explain their limitations and respond to review."],
  reviewer: ["Independent reviewer", "Check the deliverable against objective and acceptance criteria. Explain any missing evidence."]
} as const;
const optionalField = (value: unknown, label: string, max: number) => value === undefined ? undefined : field(value, label, max);

export class ControlPlane {
  private readonly scheduler: WorkScheduler;

  constructor(readonly store: Store, readonly runtime: WorkRuntime, readonly liveAvailable = false) {
    this.scheduler = new WorkScheduler(store, runtime);
  }

  model() { return process.env.CHH_MODEL ?? "gpt-6.1-terra"; }

  installResearch(member: Member) {
    role(member, "owner");
    return this.store.tx(() => {
      const ws = member.workspaceId;
      const present = this.store.get<Team>(ws, "team", template);
      if (present) return present;
      this.store.assertRunning(ws);
      this.runtime.installDefinition(ws, member.id, researchDefinition);
      const agentIds = Object.fromEntries(Object.entries(descriptions).map(([slot, [name, description]]) => {
        const id = template + "-" + slot;
        const archetype: Archetype = {
          id, version: 1, name, description, instructions: description, role: slot,
          capabilities: [referenceCapabilities[slot as keyof typeof referenceCapabilities]],
          tools: slot === "researcher" ? [sourceGrant] : []
        };
        this.saveArchetype(ws, member.id, archetype);
        const agent = this.instantiate(archetype, { name }, [template]);
        this.store.saveAgent(ws, member.id, agent);
        return [slot, agent.id];
      }));
      const team = {
        id: template, name: "Research team", template,
        description: "Plan an objective, collect scoped evidence, and independently review the deliverable.",
        agentIds: Object.values(agentIds), leadId: agentIds.planner, slots: agentIds
      };
      this.store.put(ws, "team", team.id, team);
      this.store.emit(ws, "team.installed", member.id, team.id, { name: team.name, agentIds });
      return team;
    });
  }

  private instantiate(archetype: Archetype | undefined, input: Record<string, unknown>, teamIds: string[] = []): Agent {
    return {
      id: randomUUID(), name: field(input.name, "Agent name", 128),
      role: optionalField(input.role, "Role", 128) ?? archetype?.role ?? "member",
      description: optionalField(input.description, "Description", 2000) ?? archetype?.description ?? "",
      instructions: optionalField(input.instructions, "Instructions", 12000) ?? archetype?.instructions ?? "Follow the assigned task and report evidence.",
      model: optionalField(input.model, "Model", 128) ?? this.model(), environment: "none", revision: 0,
      concurrency: 1, capabilities: archetype?.capabilities ?? [], tools: archetype?.tools ?? [], teamIds,
      status: "active", archetypeId: archetype?.id, archetypeVersion: archetype?.version
    };
  }

  private saveArchetype(ws: string, actorId: string, archetype: Archetype) {
    this.store.put(ws, "archetype", archetype.id, archetype);
    this.store.put(ws, "archetype_revision", archetype.id + ":" + archetype.version, archetype);
    this.store.emit(ws, "archetype.published", actorId, archetype.id, { version: archetype.version });
    return archetype;
  }

  publishArchetype(member: Member, input: Record<string, unknown>) {
    role(member, "owner");
    const ws = member.workspaceId;
    const id = field(input.id, "Archetype ID", 64);
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(id) || id.startsWith("reference-")) throw new RequestError(400, "Invalid archetype ID");
    return this.store.tx(() => {
      this.store.assertRunning(ws);
      const prior = this.store.get<Archetype>(ws, "archetype", id);
      const version = int(input.version, 1, 1_000_000, "Archetype version");
      if (version !== (prior?.version ?? 0) + 1) throw new RequestError(409, "Publish the next archetype version");
      const tools = input.tools === undefined ? [] : strings(input.tools, "tools");
      if (tools.some(tool => tool !== sourceGrant)) throw new RequestError(400, "Unknown tool grant");
      return this.saveArchetype(ws, member.id, {
        id, version, name: field(input.name, "Name", 128), role: field(input.role, "Role", 128),
        description: field(input.description, "Description", 2000), instructions: field(input.instructions, "Instructions", 12000),
        capabilities: input.capabilities === undefined ? [] : strings(input.capabilities, "capabilities"), tools
      });
    });
  }

  createAgent(member: Member, input: Record<string, unknown>) {
    role(member, "owner");
    return this.store.tx(() => {
      const ws = member.workspaceId;
      this.store.assertRunning(ws);
      const archetypeId = optionalField(input.archetypeId, "Archetype ID", 128);
      const version = input.archetypeVersion === undefined ? undefined : int(input.archetypeVersion, 1, 1_000_000, "Archetype version");
      if (version && !archetypeId) throw new RequestError(400, "Supply an archetype ID");
      const archetype = archetypeId ? version === undefined
        ? this.store.get<Archetype>(ws, "archetype", archetypeId)
        : this.store.get<Archetype>(ws, "archetype_revision", archetypeId + ":" + version) : undefined;
      if (archetypeId && !archetype) throw new RequestError(404, "Archetype not found");
      return this.store.saveAgent(ws, member.id, this.instantiate(archetype, input));
    });
  }

  updateAgent(member: Member, id: string, input: Record<string, unknown>) {
    role(member, "owner");
    return this.store.tx(() => {
      const ws = member.workspaceId;
      const agent = this.store.agent(ws, id);
      const changes: Partial<Agent> = {};
      for (const key of ["name", "role", "description", "instructions", "model"] as const) {
        if (input[key] !== undefined) changes[key] = field(input[key], key, key === "instructions" ? 12_000 : key === "description" ? 2000 : 128);
      }
      if (input.status !== undefined) changes.status = choice(input.status, ["active", "suspended", "retired"] as const, "agent status");
      if (input.capabilities !== undefined) changes.capabilities = strings(input.capabilities, "capabilities");
      if (input.tools !== undefined) {
        changes.tools = strings(input.tools, "tools");
        if (changes.tools.some(tool => tool !== sourceGrant)) throw new RequestError(400, "Unknown tool grant");
      }
      if (input.concurrency !== undefined) changes.concurrency = int(input.concurrency, 1, 4, "Agent concurrency");
      if (changes.status === "active" || Object.keys(changes).some(key => key !== "status")) this.store.assertRunning(ws);
      if (!Object.keys(changes).length) throw new RequestError(400, "Supply an agent change");
      return this.store.saveAgent(ws, member.id, { ...agent, ...changes });
    });
  }

  saveTeam(member: Member, input: Record<string, unknown>, id?: string) {
    role(member, "owner");
    const ws = member.workspaceId;
    return this.store.tx(() => {
      this.store.assertRunning(ws);
      const previous = id ? this.store.get<Team>(ws, "team", id) : undefined;
      if (id && !previous) throw new RequestError(404, "Team not found");
      const agentIds = input.agentIds === undefined ? previous?.agentIds ?? [] : strings(input.agentIds, "agent IDs");
      if (previous?.template && previous.agentIds.some(agentId => !agentIds.includes(agentId))) {
        throw new RequestError(409, "Keep required template agents in the team");
      }
      for (const agentId of agentIds) this.store.agent(ws, agentId);
      const leadId = optionalField(input.leadId, "Team lead", 128) ?? previous?.leadId;
      if (leadId && !agentIds.includes(leadId)) throw new RequestError(400, "The team lead must be a member");
      const team: Team = {
        ...previous, id: id ?? randomUUID(), agentIds, leadId,
        name: optionalField(input.name, "Team name", 128) ?? previous?.name ?? field(input.name, "Team name", 128),
        description: optionalField(input.description, "Description", 2000) ?? previous?.description ?? ""
      };
      for (const agentId of new Set([...agentIds, ...(previous?.agentIds ?? [])])) {
        const agent = this.store.agent(ws, agentId);
        const belongs = agentIds.includes(agentId);
        if (belongs === agent.teamIds.includes(team.id)) continue;
        if (agent.status === "retired") throw new RequestError(409, "Retired agent membership is historical");
        const teamIds = belongs ? [...agent.teamIds, team.id] : agent.teamIds.filter(teamId => teamId !== team.id);
        this.store.saveAgent(ws, member.id, { ...agent, teamIds });
      }
      this.store.put(ws, "team", team.id, team);
      this.store.emit(ws, previous ? "team.updated" : "team.created", member.id, team.id, { agentIds });
      return team;
    });
  }

  defineWorkflow(member: Member, input: Record<string, unknown>) {
    role(member, "owner");
    const steps = input.steps;
    const serialized = JSON.stringify(input);
    if (safeText(serialized) !== serialized) throw new RequestError(400, "Remove credentials from the workflow definition");
    if (input.key === researchDefinition.key) throw new RequestError(400, "The built-in workflow key is reserved");
    if (!Array.isArray(steps) || steps.some(step => object(step).handler !== "core.note" || step.live)) {
      throw new RequestError(400, "Custom workflows can use the bundled core.note handler");
    }
    return this.store.tx(() => {
      this.store.assertRunning(member.workspaceId);
      return this.runtime.installDefinition(member.workspaceId, member.id, input as unknown as WorkflowDefinition);
    });
  }

  private objectiveInput(ws: string, input: Record<string, unknown>) {
    const slotValues = object(input.agentIds);
    const agentIds = Object.fromEntries(Object.entries(slotValues).map(([slot, id]) => [slot, field(id, "Agent ID", 128)]));
    const teamId = optionalField(input.teamId, "Team ID", 128);
    if (teamId && !this.store.get<Team>(ws, "team", teamId)) throw new RequestError(404, "Team not found");
    return {
      title: field(input.title, "Title", 150), description: field(input.description, "Description", 8000),
      workflowKey: field(input.workflowKey, "Workflow key", 64), agentIds, teamId,
      definitionVersion: input.definitionVersion === undefined ? undefined : int(input.definitionVersion, 1, 1_000_000, "Workflow version"),
      priority: input.priority === undefined ? undefined : int(input.priority, -100, 100, "Priority"),
      acceptanceCriteria: input.acceptanceCriteria === undefined ? undefined : strings(input.acceptanceCriteria, "Acceptance criteria", 16),
      requireApproval: input.requireApproval === true
    };
  }

  startWork(member: Member, input: Record<string, unknown>) {
    role(member, "owner", "operator");
    return this.runtime.startObjective(member.workspaceId, member.id, {
      ...this.objectiveInput(member.workspaceId, input), idempotencyKey: field(input.requestId, "Request ID", 100),
      deadlineAt: input.deadlineAt === undefined ? undefined : int(input.deadlineAt, 0, 8_640_000_000_000_000, "Deadline")
    });
  }

  schedule(member: Member, input: Record<string, unknown>) {
    role(member, "owner");
    const ws = member.workspaceId;
    return this.scheduler.create(ws, member.id, {
      title: field(input.title, "Schedule title", 150), at: int(input.at, 0, 8_640_000_000_000_000, "Scheduled time"),
      everyMs: input.everyMs === undefined ? undefined : int(input.everyMs, 60_000, 31_536_000_000, "Schedule interval"),
      maxRuns: input.maxRuns === undefined ? undefined : int(input.maxRuns, 1, 1000, "Schedule occurrences"),
      objective: this.objectiveInput(ws, object(input.objective))
    });
  }

  setSchedulePaused(member: Member, id: string, paused: unknown) {
    role(member, "owner");
    if (typeof paused !== "boolean") throw new RequestError(400, "Supply a schedule suspension state");
    return this.scheduler.setPaused(member.workspaceId, member.id, id, paused);
  }

  scheduleHistory(member: Member, id: string) {
    return this.scheduler.history(member.workspaceId, id);
  }

  conversation(member: Member, title: string) {
    role(member, "owner", "operator");
    const item: Conversation = { id: randomUUID(), title, createdAt: Date.now(), actorId: member.id };
    return this.store.tx(() => {
      this.store.assertRunning(member.workspaceId);
      this.store.put(member.workspaceId, "conversation", item.id, item);
      this.store.emit(member.workspaceId, "conversation.created", member.id, item.id);
      return item;
    });
  }

  submit(member: Member, conversationId: string, input: Record<string, unknown>) {
    role(member, "owner", "operator");
    const text = field(input.text, "Objective", 8000);
    const requestId = field(input.requestId, "Request ID", 128);
    const mode = input.mode === undefined ? "offline" : choice(input.mode, ["offline", "live"] as const, "execution mode");
    const requireApproval = input.requireApproval === true || mode === "live";
    const requestHash = createHash("sha256").update(JSON.stringify([text, mode, requireApproval])).digest("hex");
    const ws = member.workspaceId;
    const id = createHash("sha256").update(JSON.stringify([member.id, conversationId, requestId])).digest("hex");
    return this.store.tx(() => {
      const conversation = this.store.get<Conversation>(ws, "conversation", conversationId);
      if (!conversation) throw new RequestError(404, "Conversation not found");
      if (conversation.actorId !== member.id && member.role !== "owner") throw new RequestError(403, "Conversation belongs to another member");
      const previous = this.store.get<Message>(ws, "message", id);
      if (previous) {
        if (previous.requestHash !== requestHash) throw new RequestError(409, "Request ID already has a different objective");
        return { objectiveId: previous.objectiveId, workflowId: previous.workflowId };
      }
      this.store.assertRunning(ws);
      if (mode === "live") {
        if (!this.liveAvailable) throw new RequestError(503, "Live execution is unavailable");
        if (input.confirmLive !== true) throw new RequestError(409, "Confirm the paid execution request");
        if (!this.store.budgets(ws).some(b => b.scope === "workspace" && Number(b.limitMicros) > 0)) {
          throw new RequestError(409, "Set a positive workspace budget before requesting live execution");
        }
      }
      const team = this.store.get<Team & { slots: Record<string, string> }>(ws, "team", template);
      if (!team) throw new RequestError(409, "Install the research team before submitting an objective");
      const title = text.replace(/\s+/g, " ").slice(0, 98);
      const result = this.runtime.startObjective(ws, member.id, {
        title, description: text, workflowKey: researchDefinition.key, agentIds: team.slots, teamId: team.id,
        idempotencyKey: id, mode, requireApproval
      });
      const now = Date.now();
      this.store.put<Message>(ws, "message", id, { id, conversationId, actorId: member.id, role: "human",
        text, createdAt: now, requestHash, ...result });
      const reply = requireApproval ? "The objective is ready for approval. Work starts after an authorized decision."
        : "The objective has been queued. The planning agent will start when a worker is available.";
      this.store.put<Message>(ws, "message", id + "-reply", { id: id + "-reply", conversationId, actorId: "orchestrator",
        role: "orchestrator", text: reply, createdAt: now, ...result });
      this.store.emit(ws, "conversation.objective_submitted", member.id, conversationId, result, result.workflowId);
      return result;
    });
  }

  control(member: Member, action: "pause" | "resume" | "stop") {
    role(member, "owner");
    return this.store.tx(() => {
      const ws = member.workspaceId;
      const status = this.store.workspace(ws).status;
      if (action === "stop") return this.runtime.requestEmergencyStop(ws, member.id);
      if (action === "pause" && status === "running") this.store.setWorkspaceStatus(ws, "paused");
      else if (action === "resume" && (status === "paused" || status === "stopped")) this.store.setWorkspaceStatus(ws, "running");
      else throw new RequestError(409, "The workspace cannot " + action + " from " + status);
      this.store.emit(ws, "workspace." + (action === "pause" ? "paused" : "resumed"), member.id, ws);
      return this.store.workspace(ws);
    });
  }

  decide(member: Member, id: string, approved: boolean) {
    role(member, "owner", "reviewer");
    return this.runtime.decideWorkApproval(member.workspaceId, member.id, id, approved);
  }

  reconcile(member: Member, id: string) {
    role(member, "owner");
    return this.runtime.requestReconciliation(member.workspaceId, member.id, id);
  }

  cancel(member: Member, id: string) {
    role(member, "owner", "operator");
    return this.runtime.cancelWorkflow(member.workspaceId, member.id, id);
  }

  budget(member: Member, input: Record<string, unknown>) {
    role(member, "owner");
    const ws = member.workspaceId;
    const scope = choice(input.scope, budgetScopes, "budget scope");
    const targetId = scope === "workspace" || scope === "session" ? ws : field(input.targetId, "Budget target", 128);
    const limit = int(input.limitMicros, 0, 1_000_000_000_000, "Budget limit");
    return this.store.tx(() => {
      const work = this.runtime.snapshot(ws);
      const targets: Record<typeof scope, ReadonlyArray<{ id: string }>> = {
        workspace: [{ id: ws }], team: this.store.list<Team>(ws, "team"), agent: this.store.list<Agent>(ws, "agent"),
        objective: work.objectives, workflow: work.workflows, session: [{ id: ws }]
      };
      if (!targets[scope].some(target => target.id === targetId)) throw new RequestError(404, "Budget target not found");
      this.store.setBudget(ws, member.id, scope, targetId, limit);
      return this.store.budgets(ws);
    });
  }

  proposeKnowledge(member: Member, input: Record<string, unknown>) {
    role(member, "owner", "operator");
    return this.store.tx(() => {
      const ws = member.workspaceId;
      this.store.assertRunning(ws);
      const replaces = optionalField(input.replaces, "Superseded knowledge ID", 128);
      const previous = replaces ? this.store.get<Knowledge>(ws, "knowledge", replaces) : undefined;
      if (replaces && previous?.status !== "validated") throw new RequestError(404, "Validated knowledge not found");
      const scope = previous?.scope ?? choice(input.scope ?? "organization", ["organization", "team", "agent"] as const, "knowledge scope");
      const targetId = previous?.targetId ?? (scope === "organization" ? ws : field(input.targetId, "Knowledge target", 128));
      if (scope !== "organization" && !this.store.get(ws, scope, targetId)) throw new RequestError(404, "Knowledge target not found");
      const item: Knowledge = { id: randomUUID(), scope, targetId, actorId: member.id, createdAt: Date.now(),
        status: "proposed", revision: (previous?.revision ?? 0) + 1, replaces,
        title: field(input.title, "Title", 160), content: field(input.content, "Content", 16000), source: field(input.source, "Source", 500) };
      this.store.put(ws, "knowledge", item.id, item);
      this.store.emit(ws, "knowledge.proposed", member.id, item.id, { title: item.title, scope });
      return item;
    });
  }

  decideKnowledge(member: Member, id: string, approved: boolean) {
    role(member, "owner", "reviewer");
    return this.store.tx(() => {
      const ws = member.workspaceId;
      const item = this.store.get<Knowledge>(ws, "knowledge", id);
      if (!item || item.status !== "proposed") throw new RequestError(404, "Knowledge proposal not found");
      if (approved && item.replaces) {
        const previous = this.store.get<Knowledge>(ws, "knowledge", item.replaces);
        if (!previous || previous.status !== "validated") throw new RequestError(409, "The replaced knowledge has changed");
        this.store.put(ws, "knowledge", previous.id, { ...previous, status: "superseded" });
      }
      item.status = approved ? "validated" : "rejected";
      this.store.put(ws, "knowledge", item.id, item);
      this.store.emit(ws, "knowledge." + item.status, member.id, item.id);
      return item;
    });
  }

  snapshot(member: Member, approvalPage = 0) {
    const ws = member.workspaceId;
    return this.store.read(() => {
      const work = this.runtime.snapshot(ws, approvalPage);
      const events = this.store.events(ws, { limit: 60 });
      const conversations = this.store.list<Conversation>(ws, "conversation", 500)
        .filter(item => member.role === "owner" || item.actorId === member.id);
      const conversationIds = new Set(conversations.map(item => item.id));
      const messages = this.store.list<Message>(ws, "message", 600)
        .filter(item => conversationIds.has(item.conversationId))
        .map(({ requestHash: _hash, ...message }) => message);
      return {
        workspace: this.store.workspace(ws), member, liveAvailable: this.liveAvailable,
        agents: this.store.list<Agent>(ws, "agent"), teams: this.store.list<Team>(ws, "team"),
        archetypes: this.store.list<Archetype>(ws, "archetype"),
        conversations, messages,
        objectives: work.objectives, workflows: work.workflowDefinitions, runs: work.workflows, tasks: work.tasks,
        attempts: work.attempts, approvals: work.workApprovals, approvalQueue: work.approvalQueue,
        artifacts: this.store.artifacts(ws), budgets: this.store.budgets(ws), usage: this.store.usage(ws),
        knowledge: this.store.list<Knowledge>(ws, "knowledge"),
        schedules: this.scheduler.list(ws),
        members: member.role === "owner" ? this.store.members(ws) : [],
        services: [{ id: "execution-worker", name: "Durable execution worker", status: this.runtime.healthy() ? "healthy" : "unavailable" }], environments: [], events, cursor: events[0]?.id ?? this.store.eventFloor(ws)
      };
    });
  }
}

export function int(value: unknown, minimum: number, maximum: number, label: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RequestError(400, label + " is out of range");
  }
  return value;
}

export function memberInput(input: unknown) {
  const body = object(input);
  return { name: field(body.name, "Member name", 128), role: choice(body.role, ["operator", "reviewer", "viewer"] as const, "role") };
}
