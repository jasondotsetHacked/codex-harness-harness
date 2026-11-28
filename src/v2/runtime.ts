import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { safeText } from "../platform.js";
import type { Store } from "./store.js";
import { migrateRuntime } from "./runtime-schema.js";
import {
  checkedCriteria, checkedInteger, checkedText, ConfirmedExecutionFailure, isTaskTerminal, UncertainExecution, validateDefinition
} from "./runtime-model.js";
import type {
  Condition, ExecutionMode, ObjectiveInput, StepContext, StepHandler, StepResult, TaskStatus, WorkClaim,
  WorkflowDefinition, WorkflowStatus, WorkflowStep
} from "./runtime-model.js";

export { ConfirmedExecutionFailure, UncertainExecution } from "./runtime-model.js";
export type { ObjectiveInput, StepContext, StepHandler, StepResult, WorkClaim, WorkflowDefinition, WorkflowStep } from "./runtime-model.js";
export { migrateRuntime } from "./runtime-schema.js";

interface ObjectiveRow {
  id: string; workspaceId: string; teamId: string | null; actorId: string; title: string; description: string;
  acceptanceCriteria: string; status: WorkflowStatus; priority: number; createdAt: number; updatedAt: number;
  deadlineAt: number | null;
}
interface WorkflowRow {
  id: string; workspaceId: string; objectiveId: string; workflowKey: string; definitionVersion: number;
  definition: string; status: WorkflowStatus; mode: ExecutionMode; createdAt: number; updatedAt: number;
  cancelRequestedAt: number | null; deadlineExceededAt: number | null; finalArtifactIds: string; actorId: string;
}
interface TaskRow {
  id: string; workspaceId: string; workflowId: string; objectiveId: string; stepId: string;
  parentTaskId: string | null; title: string; acceptanceCriteria: string; agentId: string; status: TaskStatus;
  reason: string | null; priority: number; attemptCount: number; activeAttemptId: string | null;
  readyAt: number; createdAt: number; updatedAt: number; output: string; artifactIds: string;
}
interface AttemptRow {
  id: string; workspaceId: string; taskId: string; workflowId: string; number: number; agentId: string;
  agentRevision: number; agentConfig: string; status: "running" | "completed" | "failed" | "cancelled" | "uncertain";
  owner: string | null; leaseUntil: number | null; deadlineAt: number; startedAt: number; updatedAt: number;
  endedAt: number | null; external: number; remoteHandle: string | null; cancelRequestedAt: number | null;
  error: string | null; toolCalls: number; reconciliationCount: number; reconcileAt: number | null;
}
interface ApprovalRow {
  id: string; workspaceId: string; workflowId: string; taskId: string | null; requestedBy: string;
  purpose: string; status: "pending" | "approved" | "rejected" | "cancelled"; createdAt: number;
  decidedAt: number | null; decidedBy: string | null;
}
interface RuntimeOptions {
  now?: () => number; leaseMs?: number; pollMs?: number; concurrency?: number;
  liveHandlers?: Readonly<Record<string, StepHandler>>;
  workspaceConcurrency?: number;
}
type LeasedClaim = WorkClaim & { leaseToken: string; cancelling: boolean };
type RowReader<T> = T | undefined;

const parse = <T>(value: string) => JSON.parse(value) as T;
const json = (value: unknown) => JSON.stringify(value);
const workEnd = new Set<WorkflowStatus>(["completed", "failed", "cancelled"]);
const maxReconciliations = 3;
const reconciliationDelay = 1500;
const transitions: Record<TaskStatus, readonly TaskStatus[]> = {
  pending: ["ready", "awaiting_approval", "failed", "cancelled", "skipped"],
  ready: ["running", "blocked", "failed", "cancelled"],
  running: ["completed", "ready", "failed", "cancelled", "uncertain"],
  blocked: ["running", "failed", "cancelled"],
  awaiting_approval: ["ready", "failed", "cancelled", "skipped"],
  uncertain: ["running", "ready", "failed", "cancelled"], completed: [], failed: [], cancelled: [], skipped: []
};
type AttemptViewRow = Pick<AttemptRow, "id" | "workspaceId" | "taskId" | "workflowId" | "number" | "agentId" |
  "agentRevision" | "status" | "deadlineAt" | "startedAt" | "updatedAt" | "endedAt" | "remoteHandle" |
  "cancelRequestedAt" | "error" | "toolCalls" | "reconciliationCount"> & { output: string; artifactIds: string; model: string };

export class WorkRuntime {
  readonly workerId = randomUUID();
  private readonly now: () => number;
  private readonly leaseMs: number;
  private readonly pollMs: number;
  private readonly concurrency: number;
  private readonly workspaceConcurrency: number;
  private readonly liveHandlers: Readonly<Record<string, StepHandler>>;
  private readonly db: Store["db"];

  constructor(private readonly store: Store, private readonly handlers: Readonly<Record<string, StepHandler>> = {},
    options: RuntimeOptions = {}) {
    this.db = store.db;
    store.tx(() => migrateRuntime(this.db));
    this.now = options.now ?? Date.now;
    this.leaseMs = checkedInteger(options.leaseMs ?? 12_000, "worker lease", 100, 120_000);
    this.pollMs = checkedInteger(options.pollMs ?? 300, "worker polling interval", 25, 10_000);
    this.concurrency = checkedInteger(options.concurrency ?? 2, "worker concurrency", 1, 16);
    this.liveHandlers = options.liveHandlers ?? {};
    this.workspaceConcurrency = checkedInteger(options.workspaceConcurrency ?? 8, "workspace concurrency", 1, 32);
  }

  installDefinition(workspaceId: string, actorId: string, definition: WorkflowDefinition) {
    this.store.workspace(workspaceId);
    validateDefinition(definition);
    const encoded = json(definition);
    if (Buffer.byteLength(encoded) > 120_000 || safeText(encoded) !== encoded) throw new Error("Unsafe or oversized workflow definition");
    return this.store.tx(() => {
      const prior = this.db.prepare("SELECT definition FROM v2_workflow_definitions WHERE workspaceId=? AND key=? AND version=?")
        .get(workspaceId, definition.key, definition.version);
      if (prior) {
        if (prior.definition !== encoded) throw new Error("Workflow version is immutable");
        return definition;
      }
      this.db.prepare("INSERT INTO v2_workflow_definitions VALUES (?, ?, ?, ?, ?, ?)")
        .run(workspaceId, definition.key, definition.version, encoded, this.now(), actorId);
      this.store.emit(workspaceId, "workflow.definition.installed", actorId, definition.key, { version: definition.version });
      return definition;
    });
  }

  startObjective(workspaceId: string, actorId: string, input: ObjectiveInput) {
    const title = checkedText(input.title, "objective title", 180);
    const description = checkedText(input.description, "objective description", 12_000);
    const workflowKey = checkedText(input.workflowKey, "workflow key", 64);
    const definitionVersion = input.definitionVersion === undefined ? null :
      checkedInteger(input.definitionVersion, "workflow version", 1, 1_000_000);
    const idempotencyKey = checkedText(input.idempotencyKey, "idempotency key", 100);
    const priority = checkedInteger(input.priority ?? 0, "priority", -100, 100);
    const acceptanceCriteria = checkedCriteria(input.acceptanceCriteria);
    const mode = input.mode ?? "offline";
    if (mode !== "offline" && mode !== "live") throw new Error("Invalid execution mode");
    const requireApproval = mode === "live" || input.requireApproval === true;
    const deadlineAt = input.deadlineAt ?? null;
    if (deadlineAt !== null) checkedInteger(deadlineAt, "objective deadline", 0, 8_640_000_000_000_000);
    if (!input.agentIds || typeof input.agentIds !== "object" || Array.isArray(input.agentIds)) throw new Error("Invalid agent assignments");
    const assignments = Object.entries(input.agentIds).sort(([left], [right]) => left.localeCompare(right));
    const inputHash = createHash("sha256").update(json({
      title, description, workflowKey, definitionVersion, priority, acceptanceCriteria, mode, requireApproval, assignments, deadlineAt,
      teamId: input.teamId ?? null
    })).digest("hex");
    return this.store.tx(() => {
      const workspace = this.store.workspace(workspaceId);
      const existing = this.db.prepare(`
        SELECT id AS workflowId,objectiveId,inputHash FROM v2_workflow_runs WHERE workspaceId=? AND actorId=? AND idempotencyKey=?
      `).get(workspaceId, actorId, idempotencyKey);
      if (existing) {
        if (existing.inputHash !== inputHash) throw new Error("Idempotency key was used with different work input");
        return { objectiveId: String(existing.objectiveId), workflowId: String(existing.workflowId) };
      }
      if (workspace.status !== "running") throw new Error("Workspace is unavailable for new work");
      if (deadlineAt !== null && deadlineAt <= this.now()) throw new Error("Objective deadline has elapsed");
      const row = this.db.prepare(`
        SELECT definition FROM v2_workflow_definitions
        WHERE workspaceId=? AND key=? AND (? IS NULL OR version=?) ORDER BY version DESC LIMIT 1
      `).get(workspaceId, workflowKey, definitionVersion, definitionVersion);
      if (!row) throw new Error("Unknown workflow definition");
      const definition = parse<WorkflowDefinition>(String(row.definition));
      const slotNames = new Set(definition.steps.map((step) => step.slot));
      if (assignments.length !== slotNames.size || assignments.some(([slot]) => !slotNames.has(slot))) {
        throw new Error("Supply exactly one agent for each workflow slot");
      }
      const agents = new Map(assignments.map(([slot, id]) => [slot, this.store.agent(workspaceId, checkedText(id, "agent identifier", 100))]));
      for (const step of definition.steps) {
        const agent = agents.get(step.slot)!;
        if (agent.status !== "active" || !step.capabilities.every((capability) => agent.capabilities.includes(capability))) {
          throw new Error("Assigned agent lacks the required status or capabilities");
        }
        if (input.teamId && !agent.teamIds.includes(input.teamId)) throw new Error("Assigned agent is outside the objective team");
        if ((step.independentFrom ?? []).some((id) => agents.get(definition.steps.find((task) => task.id === id)!.slot)?.id === agent.id)) {
          throw new Error("An independent review must use a different agent");
        }
      }
      const objectiveId = randomUUID();
      const workflowId = randomUUID();
      const now = this.now();
      this.db.prepare(`
        INSERT INTO v2_objectives VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)
      `).run(objectiveId, workspaceId, actorId, input.teamId ?? null, title, description, json(acceptanceCriteria), priority, now, now, deadlineAt);
      this.db.prepare(`
        INSERT INTO v2_workflow_runs
          (id,workspaceId,objectiveId,workflowKey,definitionVersion,definition,status,mode,createdAt,updatedAt,idempotencyKey,inputHash,actorId)
        VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)
      `).run(workflowId, workspaceId, objectiveId, workflowKey, definition.version, String(row.definition), mode, now, now,
        idempotencyKey, inputHash, actorId);
      const taskIds = new Map(definition.steps.map((step) => [step.id, randomUUID()]));
      const insertTask = this.db.prepare(`
        INSERT INTO v2_tasks
          (id,workspaceId,workflowId,objectiveId,stepId,parentTaskId,title,acceptanceCriteria,agentId,status,priority,readyAt,createdAt,updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
      `);
      const insertDependency = this.db.prepare("INSERT INTO v2_task_dependencies VALUES (?, ?, ?)");
      this.store.emit(workspaceId, "objective.created", actorId, objectiveId, { workflowId, priority }, workflowId);
      this.store.emit(workspaceId, "workflow.started", actorId, workflowId, { objectiveId, definitionVersion: definition.version, mode }, workflowId);
      for (const step of definition.steps) {
        const taskId = taskIds.get(step.id)!;
        const agentId = agents.get(step.slot)!.id;
        insertTask.run(taskId, workspaceId, workflowId, objectiveId, step.id, step.parent ? taskIds.get(step.parent)! : null,
          step.title, json(step.acceptanceCriteria ?? []), agentId, priority, now, now, now);
        this.store.emit(workspaceId, "task.created", actorId, taskId, { workflowId, stepId: step.id }, workflowId);
        this.store.emit(workspaceId, "task.assigned", actorId, taskId, { workflowId, agentId }, workflowId);
      }
      for (const step of definition.steps) {
        for (const previous of this.dependencies(step)) insertDependency.run(taskIds.get(step.id)!, taskIds.get(previous)!, workspaceId);
      }
      if (requireApproval) this.addApproval(this.workflow(workspaceId, workflowId), null,
        mode === "live" ? "Authorize this exact live workflow and its billable OpenAI calls" : "Authorize the start of this exact workflow");
      this.refresh(workspaceId, workflowId);
      return { objectiveId, workflowId };
    });
  }

  private dependencies(step: WorkflowStep) {
    return [...new Set([...(step.needs ?? []), ...(step.when ?? []).map((condition) => condition.step)])];
  }

  private workflow(workspaceId: string, id: string): WorkflowRow {
    const row = this.db.prepare("SELECT * FROM v2_workflow_runs WHERE workspaceId=? AND id=?")
      .get(workspaceId, id) as unknown as RowReader<WorkflowRow>;
    if (!row) throw new Error("Unknown workflow");
    return row;
  }

  private objective(workspaceId: string, id: string): ObjectiveRow {
    const row = this.db.prepare("SELECT * FROM v2_objectives WHERE workspaceId=? AND id=?")
      .get(workspaceId, id) as unknown as RowReader<ObjectiveRow>;
    if (!row) throw new Error("Unknown objective");
    return row;
  }

  private tasks(workspaceId: string, workflowId: string): TaskRow[] {
    return this.db.prepare("SELECT * FROM v2_tasks WHERE workspaceId=? AND workflowId=? ORDER BY rowid")
      .all(workspaceId, workflowId) as unknown as TaskRow[];
  }

  private setTask(task: TaskRow, status: TaskStatus, reason: string | null = null) {
    if (task.status === status && task.reason === reason) return;
    if (task.status !== status && !transitions[task.status].includes(status)) throw new Error("Invalid task status transition");
    this.db.prepare("UPDATE v2_tasks SET status=?,reason=?,updatedAt=? WHERE id=? AND workspaceId=?")
      .run(status, reason, this.now(), task.id, task.workspaceId);
    task.status = status;
    task.reason = reason;
    this.store.emit(task.workspaceId, "task." + status, "system", task.id, { workflowId: task.workflowId, reason }, task.workflowId);
  }

  private addApproval(workflow: WorkflowRow, taskId: string | null, purpose: string) {
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO v2_work_approvals (id,workspaceId,workflowId,taskId,requestedBy,purpose,status,createdAt)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(id, workflow.workspaceId, workflow.id, taskId, workflow.actorId, purpose, this.now());
    this.store.emit(workflow.workspaceId, "work.approval.requested", workflow.actorId, id,
      { workflowId: workflow.id, taskId, purpose }, workflow.id);
    return id;
  }

  private conditionMet(condition: Condition, tasks: Map<string, TaskRow>) {
    const task = tasks.get(condition.step);
    if (task?.status !== "completed") return false;
    const output = parse<Record<string, unknown>>(task.output);
    return Object.hasOwn(output, condition.field) && output[condition.field] === condition.equals;
  }

  // Called under the same write transaction as a transition or attempt settlement.
  private refresh(workspaceId: string, workflowId: string) {
    const workflow = this.workflow(workspaceId, workflowId);
    if (workEnd.has(workflow.status)) return;
    const definition = parse<WorkflowDefinition>(workflow.definition);
    const tasks = new Map(this.tasks(workspaceId, workflowId).map((task) => [task.stepId, task]));
    const approvals = this.db.prepare("SELECT * FROM v2_work_approvals WHERE workspaceId=? AND workflowId=?")
      .all(workspaceId, workflowId) as unknown as ApprovalRow[];
    const start = approvals.find((approval) => approval.taskId === null);
    const cancelled = workflow.cancelRequestedAt !== null || ["rejected", "cancelled"].includes(start?.status ?? "");
    let progress: boolean;
    do {
      progress = false;
      for (const step of definition.steps) {
        const task = tasks.get(step.id)!;
        if (isTaskTerminal(task.status) || ["running", "uncertain"].includes(task.status)) continue;
        const before = task.status;
        if (cancelled) this.setTask(task, "cancelled");
        else if (start?.status !== "pending" && ["pending", "awaiting_approval"].includes(task.status)) {
          const dependencies = this.dependencies(step).map((id) => tasks.get(id)!);
          if (dependencies.every((dependency) => isTaskTerminal(dependency.status))) {
            const ready = (step.needs ?? []).every((id) => tasks.get(id)!.status === "completed");
            if (!ready || !((step.when ?? []).every((condition) => this.conditionMet(condition, tasks)))) {
              this.setTask(task, "skipped", ready ? "Branch condition not met" : "Dependency did not complete");
            } else if (step.approval) {
              let approval = approvals.find((item) => item.taskId === task.id);
              if (!approval) {
                const id = this.addApproval(workflow, task.id, step.approval);
                approval = { id, taskId: task.id, workflowId, workspaceId, requestedBy: workflow.actorId,
                  purpose: step.approval, status: "pending", createdAt: this.now(), decidedAt: null, decidedBy: null };
                approvals.push(approval);
              }
              if (approval?.status === "approved") this.setTask(task, "ready");
              else if (approval?.status === "rejected" || approval?.status === "cancelled") this.setTask(task, "failed", "Approval rejected");
              else this.setTask(task, "awaiting_approval");
            } else this.setTask(task, "ready");
          }
        }
        progress ||= before !== task.status;
      }
    } while (progress);
    const rows = [...tasks.values()];
    let status: WorkflowStatus;
    let finalArtifactIds: string[] = [];
    if (rows.some((task) => task.status === "uncertain")) status = "uncertain";
    else if (rows.every((task) => isTaskTerminal(task.status))) {
      if (workflow.deadlineExceededAt !== null) status = "failed";
      else if (cancelled) status = "cancelled";
      else {
        const success = definition.success?.find(({ when, artifactFrom }) => this.conditionMet(when, tasks) &&
          (!artifactFrom || parse<string[]>(tasks.get(artifactFrom)!.artifactIds).length > 0));
        const complete = definition.success ? !!success : rows.some((task) => task.status === "completed") &&
          !rows.some((task) => ["failed", "cancelled"].includes(task.status));
        status = complete ? "completed" : rows.some((task) => task.status === "cancelled") ? "cancelled" : "failed";
        if (complete) finalArtifactIds = success?.artifactFrom
          ? parse<string[]>(tasks.get(success.artifactFrom)!.artifactIds)
          : rows.flatMap((task) => parse<string[]>(task.artifactIds));
      }
    } else if (start?.status === "pending") status = "awaiting_approval";
    else if (rows.some((task) => task.status === "running")) status = "running";
    else if (rows.some((task) => task.status === "awaiting_approval")) status = "awaiting_approval";
    else if (rows.some((task) => task.status === "blocked") && !rows.some((task) => task.status === "ready")) status = "blocked";
    else status = rows.some((task) => task.attemptCount > 0) ? "running" : "queued";
    if (status === workflow.status) return;
    this.db.prepare("UPDATE v2_workflow_runs SET status=?,updatedAt=?,finalArtifactIds=? WHERE workspaceId=? AND id=?")
      .run(status, this.now(), json(finalArtifactIds), workspaceId, workflowId);
    this.db.prepare("UPDATE v2_objectives SET status=?,updatedAt=? WHERE workspaceId=? AND id=?")
      .run(status, this.now(), workspaceId, workflow.objectiveId);
    this.store.emit(workspaceId, "workflow." + status, "system", workflowId, { objectiveId: workflow.objectiveId, finalArtifactIds }, workflowId);
  }

  decideWorkApproval(workspaceId: string, actorId: string, approvalId: string, approved: boolean) {
    return this.store.tx(() => {
      const approval = this.db.prepare("SELECT * FROM v2_work_approvals WHERE workspaceId=? AND id=?")
        .get(workspaceId, approvalId) as unknown as RowReader<ApprovalRow>;
      if (!approval) throw new Error("Unknown work approval");
      if (approval.status !== "pending") throw new Error("Work approval has already been resolved");
      if (approved && this.store.workspace(workspaceId).status !== "running") throw new Error("Workspace is unavailable for approvals");
      const status = approved ? "approved" : "rejected";
      this.db.prepare("UPDATE v2_work_approvals SET status=?,decidedAt=?,decidedBy=? WHERE workspaceId=? AND id=?")
        .run(status, this.now(), actorId, workspaceId, approvalId);
      this.store.emit(workspaceId, "work.approval." + status, actorId, approvalId, { workflowId: approval.workflowId }, approval.workflowId);
      this.refresh(workspaceId, approval.workflowId);
      return { id: approvalId, status };
    });
  }

  private requestCancellation(workspaceId: string, workflowId?: string) {
    const sql = "UPDATE v2_attempts SET cancelRequestedAt=COALESCE(cancelRequestedAt,?), reconcileAt=COALESCE(reconcileAt,?) " +
      "WHERE workspaceId=? AND status IN ('running','uncertain')" + (workflowId ? " AND workflowId=?" : "");
    this.db.prepare(sql).run(this.now(), this.now(), workspaceId, ...(workflowId ? [workflowId] : []));
  }

  cancelWorkflow(workspaceId: string, actorId: string, workflowId: string) {
    return this.store.tx(() => {
      const run = this.workflow(workspaceId, workflowId);
      if (workEnd.has(run.status) || run.cancelRequestedAt !== null) return;
      this.db.prepare("UPDATE v2_workflow_runs SET cancelRequestedAt=? WHERE workspaceId=? AND id=?")
        .run(this.now(), workspaceId, workflowId);
      this.db.prepare("UPDATE v2_work_approvals SET status='cancelled',decidedAt=?,decidedBy=? WHERE workspaceId=? AND workflowId=? AND status='pending'")
        .run(this.now(), actorId, workspaceId, workflowId);
      this.requestCancellation(workspaceId, workflowId);
      this.store.emit(workspaceId, "workflow.cancellation.requested", actorId, workflowId, {}, workflowId);
      this.refresh(workspaceId, workflowId);
    });
  }

  requestEmergencyStop(workspaceId: string, actorId: string) {
    return this.store.tx(() => {
      this.store.setWorkspaceStatus(workspaceId, "stopping");
      this.requestCancellation(workspaceId);
      this.store.emit(workspaceId, "workspace.stop.requested", actorId, workspaceId);
      return this.updateEmergencyState(workspaceId);
    });
  }

  requestReconciliation(workspaceId: string, actorId: string, attemptId: string) {
    return this.store.tx(() => {
      this.store.workspace(workspaceId);
      const attempt = this.attempt(workspaceId, attemptId);
      if (!attempt || attempt.status !== "uncertain" || !attempt.remoteHandle) {
        throw new Error("This attempt has no known external operation to reconcile");
      }
      this.db.prepare("UPDATE v2_attempts SET reconcileAt=?,reconciliationCount=0 WHERE workspaceId=? AND id=?")
        .run(this.now(), workspaceId, attemptId);
      this.store.emit(workspaceId, "attempt.reconciliation.requested", actorId, attemptId, {}, attempt.workflowId);
      return { attemptId, status: "queued" as const };
    });
  }

  status(workspaceId: string) {
    const status = this.store.workspace(workspaceId).status;
    const rows = this.db.prepare("SELECT status,count(*) AS count FROM v2_attempts WHERE workspaceId=? AND status IN ('running','uncertain') GROUP BY status")
      .all(workspaceId);
    return {
      status,
      active: Number(rows.find((row) => row.status === "running")?.count ?? 0),
      unresolved: Number(rows.find((row) => row.status === "uncertain")?.count ?? 0)
    };
  }

  private updateEmergencyState(workspaceId: string) {
    const state = this.status(workspaceId);
    if (state.status !== "stopping" && state.status !== "unresolved") return state;
    const status = state.active > 0 ? "stopping" : state.unresolved > 0 ? "unresolved" : "stopped";
    if (status !== state.status) {
      this.store.setWorkspaceStatus(workspaceId, status);
      this.store.emit(workspaceId, "workspace." + status, "system", workspaceId, { unresolved: state.unresolved });
    }
    return { ...state, status };
  }

  private attempt(workspaceId: string, id: string): RowReader<AttemptRow> {
    return this.db.prepare("SELECT * FROM v2_attempts WHERE workspaceId=? AND id=?")
      .get(workspaceId, id) as unknown as RowReader<AttemptRow>;
  }

  private task(workspaceId: string, id: string): TaskRow {
    const row = this.db.prepare("SELECT * FROM v2_tasks WHERE workspaceId=? AND id=?")
      .get(workspaceId, id) as unknown as RowReader<TaskRow>;
    if (!row) throw new Error("Unknown task");
    return row;
  }

  private handler(mode: ExecutionMode, step: WorkflowStep): StepHandler | undefined {
    const pool = mode === "live" && step.live ? this.liveHandlers : this.handlers;
    return Object.hasOwn(pool, step.handler) ? pool[step.handler] : undefined;
  }

  private makeClaim(attempt: AttemptRow, task: TaskRow, workflow: WorkflowRow, step: WorkflowStep, leaseToken: string,
    reconciling = false): LeasedClaim {
    const objective = this.objective(task.workspaceId, task.objectiveId);
    const rows = this.tasks(task.workspaceId, workflow.id);
    const inputs: WorkClaim["inputs"] = Object.fromEntries(this.dependencies(step).flatMap((id) => {
      const prior = rows.find((row) => row.stepId === id && row.status === "completed");
      return prior ? [[id, { output: parse(prior.output), artifactIds: parse(prior.artifactIds) }]] : [];
    }));
    return {
      workspaceId: task.workspaceId, objectiveId: objective.id, workflowId: workflow.id, taskId: task.id,
      attemptId: attempt.id, attemptNumber: attempt.number, mode: workflow.mode, step,
      agent: parse(attempt.agentConfig), objective: {
        title: objective.title, description: objective.description, acceptanceCriteria: parse(objective.acceptanceCriteria)
      },
      task: { title: task.title, acceptanceCriteria: parse(task.acceptanceCriteria) }, inputs,
      remoteHandle: attempt.remoteHandle ?? undefined, reconciling, leaseToken,
      deadlineAt: attempt.deadlineAt,
      cancelling: attempt.cancelRequestedAt !== null
    };
  }

  private deferTask(task: TaskRow, reason: string) {
    this.setTask(task, "blocked", reason);
    this.db.prepare("UPDATE v2_tasks SET readyAt=? WHERE id=?").run(this.now() + 2000, task.id);
    this.refresh(task.workspaceId, task.workflowId);
  }

  claim(): LeasedClaim | undefined {
    return this.store.tx(() => {
      const recovered = this.claimRecovery();
      if (recovered) return recovered;
      const now = this.now();
      const candidates = this.db.prepare(`
        SELECT t.* FROM v2_tasks t JOIN v2_workspaces w ON w.id=t.workspaceId
        WHERE t.status IN ('ready','blocked') AND t.readyAt<=? AND w.status='running'
        ORDER BY t.priority DESC,t.readyAt,t.createdAt,t.id LIMIT 64
      `).all(now) as unknown as TaskRow[];
      for (const task of candidates) {
        const workflow = this.workflow(task.workspaceId, task.workflowId);
        if (workEnd.has(workflow.status) || workflow.cancelRequestedAt !== null) continue;
        const objective = this.objective(task.workspaceId, task.objectiveId);
        if (objective.deadlineAt !== null && objective.deadlineAt <= now) {
          this.setTask(task, "failed", "Objective deadline elapsed");
          this.refresh(task.workspaceId, workflow.id);
          continue;
        }
        const step = parse<WorkflowDefinition>(workflow.definition).steps.find((item) => item.id === task.stepId)!;
        if (!this.handler(workflow.mode, step)) {
          this.deferTask(task, "Execution handler unavailable");
          continue;
        }
        const agent = this.store.agent(task.workspaceId, task.agentId);
        if (agent.status !== "active" || !step.capabilities.every((capability) => agent.capabilities.includes(capability)) ||
            (objective.teamId && !agent.teamIds.includes(objective.teamId))) {
          this.deferTask(task, "Assigned agent is unavailable or lacks a required capability");
          continue;
        }
        const active = this.db.prepare(`
          SELECT count(*) AS count FROM v2_attempts WHERE workspaceId=? AND agentId=? AND status IN ('running','uncertain')
        `).get(task.workspaceId, agent.id);
        if (Number(active?.count) >= agent.concurrency) {
          this.deferTask(task, "Agent concurrency limit reached");
          continue;
        }
        const workspaceActive = this.db.prepare(`
          SELECT count(*) AS count FROM v2_attempts WHERE workspaceId=? AND status IN ('running','uncertain')
        `).get(task.workspaceId);
        if (Number(workspaceActive?.count) >= this.workspaceConcurrency) {
          this.deferTask(task, "Workspace concurrency limit reached");
          continue;
        }
        const attemptId = randomUUID();
        const scopes: Record<string, string> = { agent: agent.id, objective: objective.id, workflow: workflow.id, session: attemptId };
        if (objective.teamId) scopes.team = objective.teamId;
        if (!this.store.reserve(task.workspaceId, attemptId, scopes, step.reserveMicroUsd ?? 1000)) {
          this.deferTask(task, "Budget reservation denied");
          continue;
        }
        const owner = randomUUID();
        const expires = Math.min(now + (step.timeoutMs ?? 60_000), objective.deadlineAt ?? Infinity);
        const number = task.attemptCount + 1;
        this.db.prepare(`
          INSERT INTO v2_attempts
            (id,workspaceId,taskId,workflowId,number,agentId,agentRevision,agentConfig,status,owner,leaseUntil,deadlineAt,startedAt,updatedAt,external)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)
        `).run(attemptId, task.workspaceId, task.id, workflow.id, number, agent.id, agent.revision, json(agent), owner,
          now + this.leaseMs, expires, now, now, workflow.mode === "live" && step.live ? 1 : 0);
        this.db.prepare("UPDATE v2_tasks SET attemptCount=?,activeAttemptId=? WHERE id=?").run(number, attemptId, task.id);
        this.setTask(task, "running");
        this.store.emit(task.workspaceId, "attempt.started", agent.id, attemptId,
          { taskId: task.id, attemptNumber: number, agentRevision: agent.revision }, workflow.id);
        this.refresh(task.workspaceId, workflow.id);
        return this.makeClaim(this.attempt(task.workspaceId, attemptId)!, task, workflow, step, owner);
      }
      return undefined;
    });
  }

  private claimRecovery(): LeasedClaim | undefined {
    const now = this.now();
    const candidates = this.db.prepare(`
      SELECT * FROM v2_attempts WHERE status='uncertain' AND external=1 AND remoteHandle IS NOT NULL
        AND reconcileAt<=? AND reconciliationCount<?
      ORDER BY reconcileAt,id LIMIT 32
    `).all(now, maxReconciliations) as unknown as AttemptRow[];
    for (const attempt of candidates) {
      const workflow = this.workflow(attempt.workspaceId, attempt.workflowId);
      const workspace = this.store.workspace(attempt.workspaceId);
      const task = this.task(attempt.workspaceId, attempt.taskId);
      const step = parse<WorkflowDefinition>(workflow.definition).steps.find((item) => item.id === task.stepId)!;
      const handler = this.handler(workflow.mode, step);
      const cancelling = attempt.cancelRequestedAt !== null || attempt.deadlineAt <= now ||
        !["running", "paused"].includes(workspace.status);
      if (cancelling ? !handler?.cancel : !handler?.reconcile) continue;
      const owner = randomUUID();
      const expires = cancelling ? now + 30_000 : Math.min(attempt.deadlineAt, now + 30_000);
      this.db.prepare(`
        UPDATE v2_attempts SET owner=?,leaseUntil=?,updatedAt=?,status='running',
          cancelRequestedAt=?,reconciliationCount=reconciliationCount+1 WHERE id=?
      `).run(owner, now + this.leaseMs, now, cancelling ? attempt.cancelRequestedAt ?? now : null, attempt.id);
      const resumed = this.attempt(attempt.workspaceId, attempt.id)!;
      // Limit the observation independently of the original provider deadline.
      resumed.deadlineAt = expires;
      this.setTask(task, "running");
      this.store.emit(attempt.workspaceId, "attempt.reconciling", "worker", attempt.id, { cancelling }, workflow.id);
      this.refresh(attempt.workspaceId, workflow.id);
      this.updateEmergencyState(attempt.workspaceId);
      return this.makeClaim(resumed, task, workflow, step, owner, true);
    }
    return undefined;
  }

  private owned(claim: LeasedClaim) {
    const attempt = this.attempt(claim.workspaceId, claim.attemptId);
    return attempt?.owner === claim.leaseToken && attempt.status === "running" && (attempt.leaseUntil ?? 0) > this.now()
      ? attempt : undefined;
  }

  heartbeat(claim: LeasedClaim) {
    return this.store.tx(() => {
      const attempt = this.owned(claim);
      if (!attempt) return { owned: false, cancelling: false };
      this.db.prepare("UPDATE v2_attempts SET leaseUntil=?,updatedAt=? WHERE id=?")
        .run(this.now() + this.leaseMs, this.now(), attempt.id);
      return { owned: true, cancelling: attempt.cancelRequestedAt !== null };
    });
  }

  private planTargets(claim: LeasedClaim, output: Record<string, unknown>) {
    const plans = claim.step.plans;
    if (!plans?.length) return;
    const tasks = output.tasks;
    if (!Array.isArray(tasks) || tasks.length !== plans.length) throw new Error("Planner output does not match its assigned slots");
    const remaining = new Set(plans);
    const update = this.db.prepare(`
      UPDATE v2_tasks SET title=?,acceptanceCriteria=?,updatedAt=? WHERE workspaceId=? AND workflowId=? AND stepId=? AND status='pending'
    `);
    for (const raw of tasks) {
      const plan = raw as { stepId: string; title: string; acceptanceCriteria: string[] };
      if (!plan || !remaining.delete(plan.stepId)) throw new Error("Planner attempted to change an unauthorized slot");
      const criteria = checkedCriteria(plan.acceptanceCriteria);
      if (!criteria.length) throw new Error("Planned task requires acceptance criteria");
      if (!update.run(checkedText(plan.title, "planned task title", 150), json(criteria), this.now(), claim.workspaceId,
        claim.workflowId, plan.stepId).changes) throw new Error("Planned task is already in progress");
    }
    this.store.emit(claim.workspaceId, "workflow.plan.accepted", claim.agent.id, claim.workflowId,
      { plannedSteps: plans }, claim.workflowId);
  }

  complete(claim: LeasedClaim, result: StepResult) {
    return this.store.tx(() => {
      const attempt = this.owned(claim);
      if (!attempt || attempt.cancelRequestedAt !== null) return false;
      const output = result.output ?? {};
      if (typeof output !== "object" || Array.isArray(output) || output === null || !json(output)) throw new Error("Invalid step output");
      const encoded = json(output);
      if (Buffer.byteLength(encoded) > 32_768 || safeText(encoded) !== encoded) throw new Error("Unsafe or oversized step output");
      const actual = result.usage ? result.usage.actualMicroUsd : (attempt.external ? null : 0);
      if (actual !== null) checkedInteger(actual, "confirmed usage", 0, 1_000_000_000_000);
      this.planTargets(claim, output);
      const artifacts = result.artifacts ?? [];
      if (!Array.isArray(artifacts) || artifacts.length > 8) throw new Error("Too many step artifacts");
      const artifactIds = artifacts.map((artifact) => this.store.artifact(claim.workspaceId, attempt.agentId, {
        name: checkedText(artifact.name, "artifact name", 120), content: artifact.content, mediaType: artifact.mediaType,
        workflowId: claim.workflowId, attemptId: attempt.id, taskId: claim.taskId
      }).id);
      this.db.prepare("UPDATE v2_tasks SET output=?,artifactIds=?,activeAttemptId=NULL WHERE id=?")
        .run(encoded, json(artifactIds), claim.taskId);
      this.setTask(this.task(claim.workspaceId, claim.taskId), "completed");
      this.finishAttempt(attempt, "completed", null, actual, result.usage?.details, { output, artifactIds });
      return true;
    });
  }

  private finishAttempt(attempt: AttemptRow, status: "completed" | "failed" | "cancelled",
    reason: string | null, actual: number | null, usage?: Record<string, unknown>, details: Record<string, unknown> = {}) {
    this.db.prepare(`
      UPDATE v2_attempts SET status=?,owner=NULL,leaseUntil=NULL,updatedAt=?,endedAt=?,error=?,output=?,artifactIds=?
      WHERE id=?
    `).run(status, this.now(), this.now(), reason, json(details.output ?? {}), json(details.artifactIds ?? []), attempt.id);
    this.store.settle(attempt.workspaceId, attempt.id, actual, usage);
    this.store.emit(attempt.workspaceId, "attempt." + status, attempt.agentId, attempt.id,
      { taskId: attempt.taskId, reason, artifactIds: details.artifactIds }, attempt.workflowId);
    this.refresh(attempt.workspaceId, attempt.workflowId);
    this.updateEmergencyState(attempt.workspaceId);
  }

  private uncertain(attempt: AttemptRow, reason: string) {
    const available = attempt.remoteHandle && attempt.reconciliationCount < maxReconciliations;
    this.db.prepare(`
      UPDATE v2_attempts SET status='uncertain',owner=NULL,leaseUntil=NULL,updatedAt=?,reconcileAt=?,error=? WHERE id=?
    `).run(this.now(), available ? this.now() + reconciliationDelay : null, reason, attempt.id);
    this.store.settle(attempt.workspaceId, attempt.id, null, { reason });
    this.setTask(this.task(attempt.workspaceId, attempt.taskId), "uncertain", reason);
    this.store.emit(attempt.workspaceId, "attempt.uncertain", attempt.agentId, attempt.id,
      { reason, canReconcile: !!available }, attempt.workflowId);
    this.refresh(attempt.workspaceId, attempt.workflowId);
    this.updateEmergencyState(attempt.workspaceId);
  }

  private failed(attempt: AttemptRow, reason: string, actual: number | null, cancelled = false, retry = true) {
    const task = this.task(attempt.workspaceId, attempt.taskId);
    const workflow = this.workflow(attempt.workspaceId, attempt.workflowId);
    const objective = this.objective(attempt.workspaceId, task.objectiveId);
    const step = parse<WorkflowDefinition>(workflow.definition).steps.find((item) => item.id === task.stepId)!;
    this.db.prepare("UPDATE v2_tasks SET activeAttemptId=NULL WHERE id=?").run(task.id);
    if (cancelled && workflow.deadlineExceededAt === null) this.setTask(task, "cancelled", reason);
    else if (cancelled) this.setTask(task, "failed", "Objective deadline elapsed");
    else if (retry && attempt.number < (step.maxAttempts ?? 2) && workflow.cancelRequestedAt === null &&
      (objective.deadlineAt === null || objective.deadlineAt > this.now())) {
      const readyAt = this.now() + 500 * 2 ** (attempt.number - 1);
      this.db.prepare("UPDATE v2_tasks SET readyAt=? WHERE id=?").run(readyAt, task.id);
      this.setTask(task, "ready", reason);
      this.store.emit(attempt.workspaceId, "task.retry.scheduled", "worker", task.id, { readyAt, reason }, workflow.id);
    } else this.setTask(task, "failed", reason);
    this.finishAttempt(attempt, cancelled ? "cancelled" : "failed", reason, actual);
  }

  reap() {
    // Older workers could leave an attempt uncertain before recording any provider submission.
    const recoverable = "SELECT * FROM v2_attempts WHERE (status='running' AND leaseUntil<=?) " +
      "OR (status='uncertain' AND external=1 AND remoteHandle IS NULL)";
    if (!this.db.prepare(recoverable + " LIMIT 1").get(this.now())) return 0;
    return this.store.tx(() => {
      const expired = this.db.prepare(recoverable + " ORDER BY leaseUntil LIMIT 64")
        .all(this.now()) as unknown as AttemptRow[];
      for (const attempt of expired) {
        if (attempt.external && attempt.remoteHandle) this.uncertain(attempt, "Worker lease expired during external work");
        else {
          const reason = attempt.external ? "Worker stopped before provider submission" : "Worker lease expired";
          this.failed(attempt, reason, 0, attempt.cancelRequestedAt !== null);
        }
      }
      return expired.length;
    });
  }

  private context(claim: LeasedClaim, signal: AbortSignal): StepContext {
    const available = new Set(Object.values(claim.inputs).flatMap((input) => input.artifactIds));
    return {
      claim, signal,
      checkpoint: (value) => this.store.tx(() => {
        if (!this.owned(claim)) throw new UncertainExecution("Execution lease lost before checkpoint");
        const handle = checkedText(value, "provider operation handle", 200);
        const row = this.attempt(claim.workspaceId, claim.attemptId)!;
        const status = this.store.workspace(claim.workspaceId).status;
        if (row.cancelRequestedAt !== null || !["running", "paused"].includes(status) ||
          this.store.agent(claim.workspaceId, claim.agent.id).status !== "active") {
          throw new ConfirmedExecutionFailure("Provider submission is no longer authorized", 0);
        }
        if (row.remoteHandle && row.remoteHandle !== handle) throw new Error("Provider operation handle is immutable");
        this.db.prepare("UPDATE v2_attempts SET remoteHandle=?,updatedAt=? WHERE id=?").run(handle, this.now(), claim.attemptId);
        claim.remoteHandle = handle;
      }),
      report: (type, details = {}) => this.store.tx(() => {
        if (!this.owned(claim)) return;
        if (!/^[a-z][a-z0-9_.-]{0,80}$/.test(type)) throw new Error("Invalid execution event type");
        this.store.emit(claim.workspaceId, type, claim.agent.id, claim.attemptId,
          { ...details, taskId: claim.taskId }, claim.workflowId);
      }),
      readArtifact: (id) => {
        if (!available.has(id)) throw new Error("Artifact was not granted to this step");
        if (!this.owned(claim)) throw new Error("Execution lease lost");
        return this.store.readArtifact(claim.workspaceId, id);
      },
      guardTool: (toolId) => this.store.tx(() => {
        const attempt = this.owned(claim);
        const agent = this.store.agent(claim.workspaceId, claim.agent.id);
        if (!attempt || attempt.cancelRequestedAt !== null || !["running", "paused"].includes(this.store.workspace(claim.workspaceId).status) ||
          agent.status !== "active" || !agent.tools.includes(toolId) || !claim.agent.tools.includes(toolId) ||
          !claim.step.tools?.includes(toolId)) {
          throw new Error("Tool access denied by current policy or assignment");
        }
        if (attempt.toolCalls >= 8) throw new Error("Tool invocation limit reached");
        this.db.prepare("UPDATE v2_attempts SET toolCalls=toolCalls+1 WHERE id=?").run(attempt.id);
        this.store.emit(claim.workspaceId, "tool.invoked", claim.agent.id, claim.attemptId,
          { toolId }, claim.workflowId);
      })
    };
  }

  private async execute(claim: LeasedClaim, shutdown?: AbortSignal) {
    const handler = this.handler(claim.mode, claim.step)!;
    const operation = new AbortController();
    const timeout = setTimeout(() => operation.abort("Execution timed out"), Math.max(1, claim.deadlineAt - this.now()));
    const stop = () => operation.abort("Worker is shutting down");
    if (shutdown?.aborted) stop();
    shutdown?.addEventListener("abort", stop, { once: true });
    const heartbeat = setInterval(() => {
      try {
        const state = this.heartbeat(claim);
        if (!state.owned) operation.abort("Execution lease lost");
        else if (state.cancelling && !claim.cancelling) operation.abort("Cancellation requested");
      } catch {
        operation.abort("Execution heartbeat failed");
      }
    }, Math.max(25, Math.min(1000, Math.floor(this.leaseMs / 3))));
    try {
      if (claim.cancelling) {
        const confirmed = await this.abortable(operation.signal, () => handler.cancel!(this.context(claim, operation.signal)));
        this.store.tx(() => {
          const attempt = this.owned(claim);
          if (!attempt) return;
          if (confirmed) this.failed(attempt, "Provider execution is terminal after local cancellation request", null, true);
          else this.uncertain(attempt, "Provider cancellation is unconfirmed");
        });
      } else {
        const context = this.context(claim, operation.signal);
        const result = await this.abortable(operation.signal, () => claim.reconciling ? handler.reconcile!(context) : handler.run(context));
        if (!this.complete(claim, result)) await this.interrupt(claim, handler, "Cancellation requested", true);
      }
    } catch (error) {
      const reason = safeText(error instanceof Error ? error.message : "Execution failed").slice(0, 512);
      if (operation.signal.aborted) {
        const why = String(operation.signal.reason);
        await this.interrupt(claim, handler, why, why === "Cancellation requested" || why === "Execution timed out");
      } else this.store.tx(() => {
        const attempt = this.owned(claim);
        if (!attempt) return;
        const submitted = attempt.external === 1 && attempt.remoteHandle !== null;
        const confirmed = error instanceof ConfirmedExecutionFailure;
        if (submitted && !confirmed) this.uncertain(attempt, reason);
        else this.failed(attempt, reason, confirmed ? error.actualMicroUsd : 0,
          attempt.cancelRequestedAt !== null, !attempt.external || (!submitted && !confirmed));
      });
    } finally {
      clearTimeout(timeout);
      clearInterval(heartbeat);
      shutdown?.removeEventListener("abort", stop);
    }
  }

  private async interrupt(claim: LeasedClaim, handler: StepHandler, reason: string, cancelRemote: boolean) {
    const snapshot = this.store.tx(() => {
      const attempt = this.owned(claim);
      if (!attempt) return undefined;
      if (!attempt.external || !attempt.remoteHandle) {
        this.failed(attempt, reason, 0, attempt.cancelRequestedAt !== null);
        return undefined;
      }
      if (cancelRemote && attempt.cancelRequestedAt === null) {
        this.db.prepare("UPDATE v2_attempts SET cancelRequestedAt=? WHERE id=?").run(this.now(), attempt.id);
        attempt.cancelRequestedAt = this.now();
      }
      return attempt;
    });
    if (!snapshot) return;
    let confirmedCost: number | null | undefined;
    if (cancelRemote && !claim.cancelling && snapshot.remoteHandle && handler.cancel) {
      claim.remoteHandle = snapshot.remoteHandle;
      const signal = AbortSignal.timeout(10_000);
      try {
        if (await this.abortable(signal, () => handler.cancel!(this.context(claim, signal)))) confirmedCost = null;
      } catch (error) {
        if (error instanceof ConfirmedExecutionFailure) confirmedCost = error.actualMicroUsd;
      }
    }
    this.store.tx(() => {
      const attempt = this.owned(claim);
      if (!attempt) return;
      if (confirmedCost !== undefined) {
        this.failed(attempt, "Provider execution is terminal after local cancellation request", confirmedCost, true);
      } else this.uncertain(attempt, reason);
    });
  }

  private async abortable<T>(signal: AbortSignal, run: () => T | Promise<T>): Promise<T> {
    signal.throwIfAborted();
    let abort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      abort = () => reject(new Error(String(signal.reason)));
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([aborted, Promise.resolve().then(() => {
        signal.throwIfAborted();
        return run();
      })]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  async runOnce(signal?: AbortSignal) {
    if (signal?.aborted) return false;
    this.reap();
    this.expireDeadlines();
    const due = this.db.prepare(`
      SELECT 1 FROM v2_tasks t JOIN v2_workspaces w ON w.id=t.workspaceId
      WHERE t.status IN ('ready','blocked') AND t.readyAt<=? AND w.status='running'
      UNION ALL SELECT 1 FROM v2_attempts
      WHERE status='uncertain' AND remoteHandle IS NOT NULL AND reconcileAt<=? AND reconciliationCount<? LIMIT 1
    `).get(this.now(), this.now(), maxReconciliations);
    if (!due) return false;
    const claim = this.claim();
    if (!claim) return false;
    await this.execute(claim, signal);
    return true;
  }

  private expireDeadlines() {
    const due = this.db.prepare(`
      SELECT w.id,w.workspaceId FROM v2_workflow_runs w JOIN v2_objectives o ON o.id=w.objectiveId
      WHERE o.deadlineAt<=? AND w.deadlineExceededAt IS NULL AND w.status NOT IN ('completed','failed','cancelled') LIMIT 32
    `).all(this.now());
    if (!due.length) return;
    this.store.tx(() => {
      for (const row of due) {
        const workspaceId = String(row.workspaceId);
        const workflowId = String(row.id);
        const run = this.workflow(workspaceId, workflowId);
        if (workEnd.has(run.status) || run.deadlineExceededAt !== null) continue;
        this.db.prepare("UPDATE v2_workflow_runs SET deadlineExceededAt=? WHERE id=?").run(this.now(), workflowId);
        this.db.prepare(`UPDATE v2_work_approvals SET status='cancelled',decidedAt=?,decidedBy='system'
          WHERE workspaceId=? AND workflowId=? AND status='pending'`).run(this.now(), workspaceId, workflowId);
        for (const task of this.tasks(workspaceId, workflowId)) {
          if (!isTaskTerminal(task.status) && task.status !== "running" && task.status !== "uncertain") {
            this.setTask(task, "failed", "Objective deadline elapsed");
          }
        }
        this.requestCancellation(workspaceId, workflowId);
        this.store.emit(workspaceId, "workflow.deadline.exceeded", "system", workflowId, {}, workflowId);
        this.refresh(workspaceId, workflowId);
      }
    });
  }

  private workerHeartbeat() {
    this.store.tx(() => {
      const now = this.now();
      this.db.prepare(`
        INSERT INTO v2_worker_heartbeats VALUES (?, ?) ON CONFLICT(workerId) DO UPDATE SET seenAt=excluded.seenAt
      `).run(this.workerId, now);
      this.db.prepare("DELETE FROM v2_worker_heartbeats WHERE seenAt<?").run(now - 120_000);
    });
  }

  healthy(maxAgeMs = 20_000) {
    return !!this.db.prepare("SELECT 1 FROM v2_worker_heartbeats WHERE seenAt>? LIMIT 1").get(this.now() - maxAgeMs);
  }

  async run(shutdown: AbortSignal, scheduledWork?: () => void) {
    const stopped = new AbortController();
    const signal = AbortSignal.any([shutdown, stopped.signal]);
    let failure: unknown;
    const fail = (error: unknown) => {
      failure ??= error;
      stopped.abort();
    };
    const tick = () => {
      if (signal.aborted) return;
      try {
        this.workerHeartbeat();
        scheduledWork?.();
      } catch (error) {
        fail(error);
      }
    };
    tick();
    const ticker = setInterval(tick, 3000);
    try {
      await Promise.all(Array.from({ length: this.concurrency }, async () => {
        try {
          while (!signal.aborted) {
            if (!(await this.runOnce(signal))) await delay(this.pollMs, undefined, { signal });
          }
        } catch (error) {
          if (!signal.aborted) fail(error);
        }
      }));
      if (failure !== undefined) throw failure;
    } finally {
      clearInterval(ticker);
      this.store.tx(() => this.db.prepare("DELETE FROM v2_worker_heartbeats WHERE workerId=?").run(this.workerId));
    }
  }

  snapshot(workspaceId: string, approvalPage = 0) {
    this.store.workspace(workspaceId);
    const objectives = (this.db.prepare("SELECT * FROM v2_objectives WHERE workspaceId=? ORDER BY createdAt DESC,rowid DESC LIMIT 200")
      .all(workspaceId) as unknown as ObjectiveRow[]).map((row) => ({ ...row, acceptanceCriteria: parse<string[]>(row.acceptanceCriteria) }));
    const workflows = (this.db.prepare(`
      SELECT id,workspaceId,objectiveId,workflowKey,definitionVersion,definition,status,mode,createdAt,updatedAt,cancelRequestedAt,deadlineExceededAt,finalArtifactIds,actorId
      FROM v2_workflow_runs WHERE workspaceId=? ORDER BY createdAt DESC,rowid DESC LIMIT 200
    `).all(workspaceId) as unknown as WorkflowRow[]).map((row) => ({
      ...row, definition: parse<WorkflowDefinition>(row.definition), finalArtifactIds: parse<string[]>(row.finalArtifactIds)
    }));
    const workflowDefinitions = this.db.prepare(`
      SELECT key,version,definition,createdAt,actorId FROM v2_workflow_definitions WHERE workspaceId=? ORDER BY key,version DESC LIMIT 100
    `).all(workspaceId).map((row) => ({ ...row, definition: parse<WorkflowDefinition>(String(row.definition)) }));
    const tasks = (this.db.prepare("SELECT * FROM v2_tasks WHERE workspaceId=? ORDER BY createdAt DESC,rowid DESC LIMIT 500")
      .all(workspaceId) as unknown as TaskRow[]).map((row) => ({
      ...row, acceptanceCriteria: parse<string[]>(row.acceptanceCriteria), output: parse<Record<string, unknown>>(row.output),
      artifactIds: parse<string[]>(row.artifactIds), dependencyIds: this.db.prepare(`
        SELECT dependencyId FROM v2_task_dependencies WHERE workspaceId=? AND taskId=? ORDER BY rowid
      `).all(workspaceId, row.id).map(({ dependencyId }) => String(dependencyId))
    }));
    const attempts = (this.db.prepare(`
      SELECT id,workspaceId,taskId,workflowId,number,agentId,agentRevision,status,deadlineAt,startedAt,updatedAt,endedAt,
        remoteHandle,cancelRequestedAt,error,toolCalls,reconciliationCount,output,artifactIds,json_extract(agentConfig,'$.model') AS model
      FROM v2_attempts WHERE workspaceId=? ORDER BY status='uncertain' DESC,startedAt DESC,rowid DESC LIMIT 500
    `).all(workspaceId) as unknown as AttemptViewRow[]).map((row) => ({
      ...row, output: parse<Record<string, unknown>>(row.output), artifactIds: parse<string[]>(row.artifactIds)
    }));
    const pageSize = 50;
    const total = Number(this.db.prepare("SELECT count(*) AS total FROM v2_work_approvals WHERE workspaceId=? AND status='pending'")
      .get(workspaceId)?.total);
    const page = Math.min(approvalPage, Math.max(0, Math.ceil(total / pageSize) - 1));
    // Resolve approval details directly, including runs that have aged out of the snapshot.
    const approvalRows = this.db.prepare(`
      WITH pending AS (
        SELECT id FROM v2_work_approvals WHERE workspaceId=? AND status='pending'
        ORDER BY createdAt,rowid LIMIT ? OFFSET ?
      ), history AS (
        SELECT id FROM v2_work_approvals WHERE workspaceId=? AND status<>'pending'
        ORDER BY decidedAt DESC,rowid DESC LIMIT 200
      )
      SELECT a.*, w.objectiveId, w.mode, w.definitionVersion, w.definition,
        o.title AS objectiveTitle, o.description, t.title AS taskTitle, t.stepId
      FROM (SELECT id FROM pending UNION ALL SELECT id FROM history) selected
      JOIN v2_work_approvals a ON a.id=selected.id
      JOIN v2_workflow_runs w ON w.id=a.workflowId AND w.workspaceId=a.workspaceId
      JOIN v2_objectives o ON o.id=w.objectiveId AND o.workspaceId=a.workspaceId
      LEFT JOIN v2_tasks t ON t.id=a.taskId AND t.workspaceId=a.workspaceId
      ORDER BY a.status='pending' DESC,
        CASE WHEN a.status='pending' THEN a.createdAt ELSE -a.decidedAt END,
        CASE WHEN a.status='pending' THEN a.rowid ELSE -a.rowid END
    `).all(workspaceId, pageSize, page * pageSize, workspaceId) as unknown as (ApprovalRow & {
      definition: string; objectiveId: string; mode: ExecutionMode; definitionVersion: number; objectiveTitle: string;
      description: string; taskTitle: string | null; stepId: string | null;
    })[];
    const workApprovals = approvalRows.map(({ definition, objectiveTitle, taskTitle, stepId, ...approval }) => {
      const maximumReservation = parse<WorkflowDefinition>(definition).steps.filter((step) => !stepId || step.id === stepId)
        .reduce((total, step) => total + (step.reserveMicroUsd ?? 1000) * (step.maxAttempts ?? 2), 0);
      return { ...approval, action: stepId ? "execute_workflow_step" : "start_workflow", target: taskTitle ?? objectiveTitle,
        maximumReservationMicroUsd: maximumReservation };
    });
    return { objectives, workflows, workflowDefinitions, tasks, attempts, workApprovals, approvalQueue: { page, pageSize, total } };
  }
}
