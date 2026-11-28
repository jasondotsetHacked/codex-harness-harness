import { randomUUID } from "node:crypto";
import { safeText } from "../platform.js";
import { checkedCriteria, checkedInteger, checkedText } from "./runtime-model.js";
import type { ObjectiveInput, WorkflowDefinition, WorkRuntime } from "./runtime.js";
import type { Store } from "./store.js";

type ScheduledObjective = Omit<ObjectiveInput, "idempotencyKey" | "mode" | "deadlineAt">;
export interface ScheduleInput {
  title: string;
  at: number;
  everyMs?: number;
  maxRuns?: number;
  objective: ScheduledObjective;
}
interface ScheduleRow {
  id: string; workspaceId: string; actorId: string; title: string; objective: string;
  nextAt: number | null; everyMs: number | null; maxRuns: number; runs: number;
  status: "active" | "paused" | "finished";
  createdAt: number; updatedAt: number; lastError: string | null;
}
export type Schedule = Omit<ScheduleRow, "objective"> & { objective: ScheduledObjective };
export interface ScheduleRun {
  scheduleId: string; dueAt: number; admittedAt: number; status: "queued" | "failed";
  objectiveId: string | null; workflowId: string | null; error: string | null;
}

export class WorkScheduler {
  private readonly now: () => number;

  constructor(private readonly store: Store, private readonly runtime: WorkRuntime, options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
    store.tx(() => store.db.exec(`
      CREATE TABLE IF NOT EXISTS v2_schedules (
        id TEXT PRIMARY KEY, workspaceId TEXT NOT NULL REFERENCES v2_workspaces(id), actorId TEXT NOT NULL,
        title TEXT NOT NULL, objective TEXT NOT NULL CHECK(json_valid(objective)), nextAt INTEGER, everyMs INTEGER,
        maxRuns INTEGER NOT NULL, runs INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK(status IN ('active','paused','finished')), createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL, lastError TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS v2_schedules_due ON v2_schedules(status,nextAt);
      CREATE INDEX IF NOT EXISTS v2_schedules_workspace ON v2_schedules(workspaceId,createdAt);
      CREATE TABLE IF NOT EXISTS v2_schedule_runs (
        scheduleId TEXT NOT NULL REFERENCES v2_schedules(id), dueAt INTEGER NOT NULL, admittedAt INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','failed')), objectiveId TEXT, workflowId TEXT, error TEXT,
        PRIMARY KEY(scheduleId,dueAt)
      ) STRICT;
    `));
  }

  private decode(row: ScheduleRow): Schedule {
    return { ...row, objective: JSON.parse(row.objective) as ScheduledObjective };
  }

  private get(workspaceId: string, id: string) {
    const row = this.store.db.prepare("SELECT * FROM v2_schedules WHERE workspaceId=? AND id=?").get(workspaceId, id) as unknown as
      ScheduleRow | undefined;
    if (!row) throw new Error("Schedule not found");
    return this.decode(row);
  }

  create(workspaceId: string, actorId: string, input: ScheduleInput) {
    const title = checkedText(input.title, "schedule title", 180);
    const at = checkedInteger(input.at, "scheduled time", 0, 8_640_000_000_000_000);
    const everyMs = input.everyMs === undefined ? null : checkedInteger(input.everyMs, "schedule interval", 60_000, 31_536_000_000);
    const maxRuns = checkedInteger(input.maxRuns ?? (everyMs === null ? 1 : 30), "maximum schedule occurrences", 1, everyMs === null ? 1 : 1000);
    const source = input.objective;
    if (!source || !source.agentIds || typeof source.agentIds !== "object" || Array.isArray(source.agentIds)) {
      throw new Error("Supply a scheduled objective with explicit agent assignments");
    }
    if (Object.hasOwn(source, "mode") || Object.hasOwn(source, "idempotencyKey") || Object.hasOwn(source, "deadlineAt")) {
      throw new Error("Scheduled objectives are restricted to offline execution with scheduler-owned occurrence keys");
    }
    return this.store.tx(() => {
      this.store.assertRunning(workspaceId);
      const count = this.store.db.prepare("SELECT count(*) AS n FROM v2_schedules WHERE workspaceId=? AND status<>'finished'").get(workspaceId);
      if (Number(count?.n) >= 50) throw new Error("Workspace active schedule limit reached");
      const workflowKey = checkedText(source.workflowKey, "workflow key", 64);
      const version = source.definitionVersion === undefined ? null :
        checkedInteger(source.definitionVersion, "workflow version", 1, 1_000_000);
      const row = this.store.db.prepare(`
        SELECT definition FROM v2_workflow_definitions WHERE workspaceId=? AND key=?
          AND (? IS NULL OR version=?) ORDER BY version DESC LIMIT 1
      `).get(workspaceId, workflowKey, version, version);
      if (!row) throw new Error("Workflow definition not found");
      const definition = JSON.parse(String(row.definition)) as WorkflowDefinition;
      const slots = new Set(definition.steps.map((step) => step.slot));
      if (Object.keys(source.agentIds).length !== slots.size || [...slots].some((slot) => !Object.hasOwn(source.agentIds, slot))) {
        throw new Error("Supply one scheduled agent for each workflow slot");
      }
      const teamId = source.teamId === undefined ? undefined : checkedText(source.teamId, "objective team", 100);
      const agentIds = Object.fromEntries([...slots].map((slot) => {
        const agent = this.store.agent(workspaceId, checkedText(source.agentIds[slot], "agent ID", 100));
        if (agent.status !== "active" || (teamId && !agent.teamIds.includes(teamId))) throw new Error("Scheduled agent is unavailable");
        return [slot, agent.id];
      }));
      const objective: ScheduledObjective = {
        workflowKey, definitionVersion: definition.version, agentIds, teamId,
        title: checkedText(source.title, "objective title", 180),
        description: checkedText(source.description, "objective description", 12_000),
        acceptanceCriteria: checkedCriteria(source.acceptanceCriteria),
        priority: checkedInteger(source.priority ?? 0, "objective priority", -100, 100),
        requireApproval: source.requireApproval === true
      };
      const id = randomUUID();
      const now = this.now();
      this.store.db.prepare(`
        INSERT INTO v2_schedules
          (id,workspaceId,actorId,title,objective,nextAt,everyMs,maxRuns,status,createdAt,updatedAt)
        VALUES (?,?,?,?,?,?,?,?,'active',?,?)
      `).run(id, workspaceId, actorId, title, JSON.stringify(objective), at, everyMs, maxRuns, now, now);
      this.store.emit(workspaceId, "schedule.created", actorId, id, { at, everyMs, maxRuns, workflowKey, version: definition.version });
      return this.get(workspaceId, id);
    });
  }

  list(workspaceId: string) {
    this.store.workspace(workspaceId);
    return (this.store.db.prepare("SELECT * FROM v2_schedules WHERE workspaceId=? ORDER BY createdAt DESC,rowid DESC LIMIT 200")
      .all(workspaceId) as unknown as ScheduleRow[]).map((row) => this.decode(row));
  }

  setPaused(workspaceId: string, actorId: string, id: string, paused: boolean) {
    return this.store.tx(() => {
      if (!paused) this.store.assertRunning(workspaceId);
      const prior = this.get(workspaceId, id);
      if (prior.status === "finished") throw new Error("The schedule has finished");
      const status = paused ? "paused" : "active";
      if (prior.status !== status) {
        this.store.db.prepare("UPDATE v2_schedules SET status=?,updatedAt=?,lastError=NULL WHERE workspaceId=? AND id=?")
          .run(status, this.now(), workspaceId, id);
        this.store.emit(workspaceId, paused ? "schedule.paused" : "schedule.resumed", actorId, id);
      }
      return this.get(workspaceId, id);
    });
  }

  history(workspaceId: string, id: string): ScheduleRun[] {
    this.get(workspaceId, id);
    return this.store.db.prepare(`
      SELECT * FROM v2_schedule_runs WHERE scheduleId=? ORDER BY dueAt DESC LIMIT 200
    `).all(id) as unknown as ScheduleRun[];
  }

  tick() {
    const now = this.now();
    const sql = `
      SELECT s.* FROM v2_schedules s JOIN v2_workspaces w ON w.id=s.workspaceId
      WHERE s.status='active' AND s.nextAt<=? AND w.status='running' ORDER BY s.nextAt,s.id LIMIT 8
    `;
    if (!this.store.db.prepare(sql).get(now)) return 0;
    return this.store.tx(() => {
      const due = this.store.db.prepare(sql).all(now) as unknown as ScheduleRow[];
      for (const row of due) this.fire(this.decode(row), now);
      return due.length;
    });
  }

  private fire(schedule: Schedule, now: number) {
    const dueAt = schedule.nextAt!;
    const { workspaceId, id, actorId } = schedule;
    let result: ReturnType<WorkRuntime["startObjective"]>;
    try {
      result = this.runtime.startObjective(workspaceId, actorId, {
        ...schedule.objective, mode: "offline", idempotencyKey: "schedule:" + id + ":" + dueAt
      });
    } catch (error) {
      if (!this.store.db.isTransaction) throw error;
      const reason = safeText(error instanceof Error ? error.message : "Scheduled work admission failed").slice(0, 500);
      this.store.db.prepare("INSERT INTO v2_schedule_runs VALUES (?,?,?,'failed',NULL,NULL,?)")
        .run(id, dueAt, now, reason);
      const nextAt = this.next(schedule, now);
      this.store.db.prepare("UPDATE v2_schedules SET status=?,runs=runs+1,nextAt=?,updatedAt=?,lastError=? WHERE id=?")
        .run(nextAt === null ? "finished" : "paused", nextAt, now, reason, id);
      this.store.emit(workspaceId, "schedule.admission.failed", actorId, id, { dueAt, reason });
      return;
    }
    this.store.db.prepare("INSERT INTO v2_schedule_runs VALUES (?,?,?,'queued',?,?,NULL)")
      .run(id, dueAt, now, result.objectiveId, result.workflowId);
    const nextAt = this.next(schedule, now);
    this.store.db.prepare("UPDATE v2_schedules SET status=?,runs=runs+1,nextAt=?,updatedAt=? WHERE id=?")
      .run(nextAt === null ? "finished" : "active", nextAt, now, id);
    this.store.emit(workspaceId, "schedule.admitted", actorId, id, { dueAt, ...result }, result.workflowId);
  }

  private next(schedule: Schedule, now: number) {
    if (schedule.everyMs === null || schedule.runs + 1 >= schedule.maxRuns) return null;
    const due = schedule.nextAt!;
    // Coalesce missed occurrences instead of flooding the queue after downtime.
    const nextAt = due + (Math.floor((now - due) / schedule.everyMs) + 1) * schedule.everyMs;
    return Number.isSafeInteger(nextAt) && nextAt <= 8_640_000_000_000_000 ? nextAt : null;
  }
}
