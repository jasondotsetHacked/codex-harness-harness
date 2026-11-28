import type { Store } from "./store.js";

export type TaskStatus = "pending" | "ready" | "running" | "blocked" | "awaiting_approval" |
  "completed" | "failed" | "cancelled" | "skipped" | "uncertain";
export type WorkflowStatus = "queued" | "running" | "blocked" | "awaiting_approval" |
  "completed" | "failed" | "cancelled" | "uncertain";
export type ExecutionMode = "offline" | "live";

type Scalar = string | boolean | number | null;
export interface Condition {
  step: string;
  field: string;
  equals: Scalar;
}

export interface WorkflowStep {
  id: string;
  title: string;
  handler: string;
  slot: string;
  capabilities: string[];
  tools?: string[];
  needs?: string[];
  when?: Condition[];
  parent?: string;
  independentFrom?: string[];
  approval?: string;
  plans?: string[];
  acceptanceCriteria?: string[];
  maxAttempts?: number;
  timeoutMs?: number;
  reserveMicroUsd?: number;
  live?: boolean;
}

export interface WorkflowDefinition {
  key: string;
  version: number;
  name: string;
  steps: WorkflowStep[];
  success?: { when: Condition; artifactFrom?: string }[];
}

export interface ObjectiveInput {
  title: string;
  description: string;
  workflowKey: string;
  definitionVersion?: number;
  agentIds: Record<string, string>;
  idempotencyKey: string;
  priority?: number;
  acceptanceCriteria?: string[];
  teamId?: string;
  deadlineAt?: number;
  mode?: ExecutionMode;
  requireApproval?: boolean;
}

type Agent = ReturnType<Store["agent"]>;
type Artifact = ReturnType<Store["readArtifact"]>;
export interface WorkClaim {
  workspaceId: string;
  objectiveId: string;
  workflowId: string;
  taskId: string;
  attemptId: string;
  attemptNumber: number;
  mode: ExecutionMode;
  step: WorkflowStep;
  agent: Agent;
  objective: { title: string; description: string; acceptanceCriteria: string[] };
  task: { title: string; acceptanceCriteria: string[] };
  inputs: Record<string, { output: Record<string, unknown>; artifactIds: string[] }>;
  remoteHandle?: string;
  reconciling: boolean;
  deadlineAt: number;
}

export interface StepContext {
  claim: WorkClaim;
  signal: AbortSignal;
  checkpoint(handle: string): void;
  report(type: string, details?: Record<string, unknown>): void;
  readArtifact(id: string): Artifact;
  guardTool(toolId: string): void;
}

export interface StepResult {
  output?: Record<string, unknown>;
  artifacts?: { name: string; content: string; mediaType: string }[];
  usage?: { actualMicroUsd: number | null; details?: Record<string, unknown> };
}

export interface StepHandler {
  run(context: StepContext): Promise<StepResult> | StepResult;
  reconcile?(context: StepContext): Promise<StepResult>;
  cancel?(context: StepContext): Promise<boolean>;
}

export class UncertainExecution extends Error {}
export class ConfirmedExecutionFailure extends Error {
  constructor(message: string, readonly actualMicroUsd: number | null = null) { super(message); }
}

const identifier = /^[a-z][a-z0-9_.-]{0,63}$/;
const reservedNames = new Set(["constructor", "prototype", "__proto__"]);
function validIdentifier(value: string) {
  return typeof value === "string" && identifier.test(value) && !reservedNames.has(value);
}

export function checkedText(value: string, label: string, limit = 1024): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value, "utf8") > limit ||
      /(?:sk-(?:proj-)?[A-Za-z0-9_-]{12,}|chh_[A-Za-z0-9_-]{43})/.test(value)) {
    throw new Error("Supply valid " + label);
  }
  return value.trim();
}

export function checkedInteger(value: number, label: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error("Invalid " + label);
  return value;
}

export function checkedCriteria(value: string[] = []): string[] {
  if (!Array.isArray(value) || value.length > 16) throw new Error("Invalid acceptance criteria");
  return value.map((criterion) => checkedText(criterion, "acceptance criterion"));
}

export function validateDefinition(definition: WorkflowDefinition) {
  if (!definition || !validIdentifier(definition.key) || !Array.isArray(definition.steps) ||
      definition.steps.length < 1 || definition.steps.length > 40) throw new Error("Invalid workflow definition");
  checkedInteger(definition.version, "workflow version", 1, 1_000_000);
  checkedText(definition.name, "workflow name", 150);
  const steps = new Map(definition.steps.map((step) => [step.id, step]));
  if (steps.size !== definition.steps.length) throw new Error("Duplicate workflow step");
  const edges = new Map<string, string[]>();
  function validateCondition(condition: Condition) {
    if (!steps.has(condition.step) || !validIdentifier(condition.field) ||
      (condition.equals !== null && !["string", "boolean", "number"].includes(typeof condition.equals)) ||
      (typeof condition.equals === "number" && !Number.isFinite(condition.equals))) {
      throw new Error("Invalid workflow condition");
    }
  }
  for (const step of steps.values()) {
    if (![step.id, step.handler, step.slot].every(validIdentifier) || !Array.isArray(step.capabilities) ||
      step.capabilities.length > 16 || !step.capabilities.every(validIdentifier)) throw new Error("Invalid workflow step");
    checkedText(step.title, "step title", 150);
    if (!Array.isArray(step.tools ?? []) || (step.tools ?? []).length > 16 || !(step.tools ?? []).every(validIdentifier) ||
      new Set(step.tools ?? []).size !== (step.tools ?? []).length) throw new Error("Invalid workflow tool allowlist");
    checkedCriteria(step.acceptanceCriteria);
    if (step.approval !== undefined) checkedText(step.approval, "approval purpose");
    checkedInteger(step.maxAttempts ?? 2, "attempt limit", 1, 5);
    checkedInteger(step.timeoutMs ?? 60_000, "execution timeout", 100, 900_000);
    checkedInteger(step.reserveMicroUsd ?? 1000, "budget reservation", 0, 1_000_000_000);
    if (step.live && (step.reserveMicroUsd ?? 1000) < 1) throw new Error("Live steps require a positive reservation");
    if (!Array.isArray(step.independentFrom ?? []) || (step.independentFrom ?? []).some((id) => !steps.has(id) || id === step.id)) {
      throw new Error("Invalid independent reviewer constraint");
    }
    for (const condition of step.when ?? []) validateCondition(condition);
    const refs = [...(step.needs ?? []), ...(step.when ?? []).map((condition) => condition.step)];
    if (refs.some((id) => !steps.has(id)) || new Set(step.needs ?? []).size !== (step.needs ?? []).length ||
      (step.parent !== undefined && !steps.has(step.parent))) throw new Error("Unknown or duplicate step dependency");
    edges.set(step.id, [...refs, ...(step.parent ? [step.parent] : [])]);
    if (!Array.isArray(step.plans ?? []) || new Set(step.plans ?? []).size !== (step.plans ?? []).length ||
      (step.plans ?? []).some((id) => !steps.get(id)?.needs?.includes(step.id))) {
      throw new Error("A planner may configure only its direct dependent steps");
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(id: string) {
    if (visiting.has(id)) throw new Error("Circular workflow dependency");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const previous of edges.get(id) ?? []) visit(previous);
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of steps.keys()) visit(id);
  if (definition.success !== undefined && (!Array.isArray(definition.success) ||
    !definition.success.length || definition.success.length > 16)) throw new Error("Invalid workflow success conditions");
  for (const success of definition.success ?? []) {
    validateCondition(success.when);
    if (success.artifactFrom && !steps.has(success.artifactFrom)) throw new Error("Unknown workflow deliverable step");
  }
}

export function isTaskTerminal(status: TaskStatus) {
  return (["completed", "failed", "cancelled", "skipped"] as TaskStatus[]).includes(status);
}
