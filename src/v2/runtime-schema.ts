import type { DatabaseSync } from "node:sqlite";

export function migrateRuntime(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS v2_workflow_definitions (
      workspaceId TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL,
      definition TEXT NOT NULL CHECK(json_valid(definition)), createdAt INTEGER NOT NULL,
      actorId TEXT NOT NULL, PRIMARY KEY(workspaceId, key, version)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS v2_objectives (
      id TEXT PRIMARY KEY, workspaceId TEXT NOT NULL, actorId TEXT NOT NULL, teamId TEXT,
      title TEXT NOT NULL, description TEXT NOT NULL, acceptanceCriteria TEXT NOT NULL CHECK(json_valid(acceptanceCriteria)),
      status TEXT NOT NULL, priority INTEGER NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deadlineAt INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS v2_workflow_runs (
      id TEXT PRIMARY KEY, workspaceId TEXT NOT NULL, objectiveId TEXT NOT NULL REFERENCES v2_objectives(id),
      workflowKey TEXT NOT NULL, definitionVersion INTEGER NOT NULL, definition TEXT NOT NULL CHECK(json_valid(definition)),
      status TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('offline','live')),
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, cancelRequestedAt INTEGER, deadlineExceededAt INTEGER,
      finalArtifactIds TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(finalArtifactIds)),
      idempotencyKey TEXT NOT NULL, inputHash TEXT NOT NULL, actorId TEXT NOT NULL,
      UNIQUE(workspaceId, actorId, idempotencyKey)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS v2_objective_deadlines ON v2_objectives(deadlineAt) WHERE deadlineAt IS NOT NULL;
    CREATE INDEX IF NOT EXISTS v2_workflow_runs_scope ON v2_workflow_runs(workspaceId, createdAt);
    CREATE TABLE IF NOT EXISTS v2_tasks (
      id TEXT PRIMARY KEY, workspaceId TEXT NOT NULL, workflowId TEXT NOT NULL REFERENCES v2_workflow_runs(id),
      objectiveId TEXT NOT NULL REFERENCES v2_objectives(id), stepId TEXT NOT NULL, parentTaskId TEXT,
      title TEXT NOT NULL, acceptanceCriteria TEXT NOT NULL CHECK(json_valid(acceptanceCriteria)),
      agentId TEXT NOT NULL, status TEXT NOT NULL, reason TEXT,
      priority INTEGER NOT NULL, attemptCount INTEGER NOT NULL DEFAULT 0, activeAttemptId TEXT,
      readyAt INTEGER NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
      output TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(output)),
      artifactIds TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(artifactIds)),
      UNIQUE(workflowId, stepId)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS v2_tasks_claim ON v2_tasks(status, readyAt, priority DESC, createdAt);
    CREATE INDEX IF NOT EXISTS v2_tasks_workspace ON v2_tasks(workspaceId, createdAt);
    CREATE TABLE IF NOT EXISTS v2_task_dependencies (
      taskId TEXT NOT NULL REFERENCES v2_tasks(id), dependencyId TEXT NOT NULL REFERENCES v2_tasks(id),
      workspaceId TEXT NOT NULL, PRIMARY KEY(taskId, dependencyId)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS v2_attempts (
      id TEXT PRIMARY KEY, workspaceId TEXT NOT NULL, taskId TEXT NOT NULL REFERENCES v2_tasks(id),
      workflowId TEXT NOT NULL REFERENCES v2_workflow_runs(id), number INTEGER NOT NULL,
      agentId TEXT NOT NULL, agentRevision INTEGER NOT NULL, agentConfig TEXT NOT NULL CHECK(json_valid(agentConfig)),
      status TEXT NOT NULL, owner TEXT, leaseUntil INTEGER, deadlineAt INTEGER NOT NULL,
      startedAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, endedAt INTEGER,
      external INTEGER NOT NULL CHECK(external IN (0,1)), remoteHandle TEXT,
      cancelRequestedAt INTEGER, error TEXT, toolCalls INTEGER NOT NULL DEFAULT 0,
      reconciliationCount INTEGER NOT NULL DEFAULT 0, reconcileAt INTEGER,
      output TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(output)), artifactIds TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(artifactIds)),
      UNIQUE(taskId, number)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS v2_attempts_leases ON v2_attempts(status, leaseUntil);
    CREATE INDEX IF NOT EXISTS v2_attempts_scope ON v2_attempts(workspaceId, agentId, status);
    CREATE TABLE IF NOT EXISTS v2_work_approvals (
      id TEXT PRIMARY KEY, workspaceId TEXT NOT NULL, workflowId TEXT NOT NULL REFERENCES v2_workflow_runs(id),
      taskId TEXT REFERENCES v2_tasks(id), requestedBy TEXT NOT NULL, purpose TEXT NOT NULL,
      status TEXT NOT NULL, createdAt INTEGER NOT NULL, decidedAt INTEGER, decidedBy TEXT
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS v2_start_approval ON v2_work_approvals(workflowId) WHERE taskId IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS v2_task_approval ON v2_work_approvals(taskId) WHERE taskId IS NOT NULL;
    CREATE INDEX IF NOT EXISTS v2_pending_approvals ON v2_work_approvals(workspaceId,createdAt) WHERE status='pending';
    CREATE INDEX IF NOT EXISTS v2_approval_history ON v2_work_approvals(workspaceId,decidedAt) WHERE status<>'pending';
    CREATE TABLE IF NOT EXISTS v2_worker_heartbeats (
      workerId TEXT PRIMARY KEY, seenAt INTEGER NOT NULL
    ) STRICT;
  `);
}
