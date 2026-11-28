import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RequestError } from "../command-input.js";
import { safeText } from "../platform.js";

export type Role = "owner" | "operator" | "reviewer" | "viewer";
export type WorkspaceStatus = "running" | "paused" | "stopping" | "stopped" | "unresolved";
export type Member = { id: string; workspaceId: string; name: string; role: Role };
export type Agent = {
  id: string; name: string; role: string; status: "active" | "suspended" | "retired"; capabilities: string[];
  tools: string[]; concurrency: number; model: string; instructions: string; teamIds: string[];
  environment: "none" | "openai_hosted" | "self_hosted"; revision: number; description: string;
  archetypeId?: string; archetypeVersion?: number;
};
export type Team = { id: string; name: string; description: string; agentIds: string[]; leadId?: string; template?: string };
type Workspace = { id: string; name: string; organizationId: string; status: WorkspaceStatus; createdAt: number };
type ArtifactInput = { name: string; content: string; mediaType: string; taskId: string; attemptId: string; workflowId: string };
type Kind = "agent" | "archetype" | "archetype_revision" | "team" | "conversation" | "message" | "knowledge";
type UsageRow = {
  attemptId: string; scopes: string; reservedMicros: number; actualMicros: number | null; status: "reserved" | "confirmed" | "unresolved";
  details: string; createdAt: number; settledAt: number | null;
};
type Event = { id: number; type: string; at: number; actorId: string; entityId: string; correlationId: string; details: object };

export const budgetScopes = ["workspace", "team", "agent", "objective", "workflow", "session"] as const;
const roles: readonly Role[] = ["owner", "operator", "reviewer", "viewer"];
const tokenPattern = /^chh_[A-Za-z0-9_-]{43}$/;
const sessionPattern = /^[A-Za-z0-9_-]{43}$/;
const artifactIdPattern = /^[0-9a-f-]{36}$/;
const readiness = new Set<WorkspaceStatus>(["running", "paused", "stopping", "stopped", "unresolved"]);
const makeToken = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export function role(member: Member, ...allowed: Role[]) {
  if (!allowed.includes(member.role)) throw new RequestError(403, "Your role cannot perform this operation");
}

function checkedDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error("Use a real local state directory");
  return path;
}

function scrub(value: unknown): unknown {
  if (typeof value === "string") return safeText(value);
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      safeText(key), /^(authorization|api[_-]?key|token|secret|password|cookie|credentials?)$/i.test(key)
        ? "[redacted]" : scrub(item)
    ]));
  }
  return value;
}

export class Store {
  readonly db: DatabaseSync;
  readonly stateDirectory: string;
  private readonly artifactsDirectory: string;
  private rollbackFiles: string[] | undefined;
  private savepoint = 0;

  constructor(directory = process.env.CHH_STATE_DIR ?? ".chh") {
    const path = checkedDirectory(resolve(directory));
    this.stateDirectory = path;
    this.artifactsDirectory = checkedDirectory(join(path, "artifacts-v2"));
    const database = join(path, "command-v2.sqlite");
    const existing = lstatSync(database, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new Error("State database must be a regular file");
    this.db = new DatabaseSync(database);
    try {
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA temp_store=MEMORY");
      this.tx(() => this.migrate());
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private migrate() {
    const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 1) return;
    if (version !== 0) throw new Error("Unsupported Command Center database schema");
    this.db.exec(`
      CREATE TABLE v2_organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
      CREATE TABLE v2_workspaces (
        id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES v2_organizations(id),
        name TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('running','paused','stopping','stopped','unresolved')),
        created_at INTEGER NOT NULL, event_floor INTEGER NOT NULL DEFAULT 0, event_writes INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE v2_members (
        workspace_id TEXT NOT NULL REFERENCES v2_workspaces(id), id TEXT NOT NULL, name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('owner','operator','reviewer','viewer')), key_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL, revoked_at INTEGER, PRIMARY KEY(workspace_id,id)
      ) STRICT;
      CREATE TABLE v2_login_sessions (
        key_hash TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, member_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
        FOREIGN KEY(workspace_id,member_id) REFERENCES v2_members(workspace_id,id)
      ) STRICT;
      CREATE INDEX v2_login_expiration ON v2_login_sessions(expires_at);
      CREATE INDEX v2_login_member ON v2_login_sessions(workspace_id,member_id);
      CREATE TABLE v2_records (
        workspace_id TEXT NOT NULL REFERENCES v2_workspaces(id), kind TEXT NOT NULL, id TEXT NOT NULL,
        payload TEXT NOT NULL CHECK(json_valid(payload)), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY(workspace_id,kind,id)
      ) STRICT;
      CREATE INDEX v2_records_date ON v2_records(workspace_id,kind,created_at);
      CREATE TABLE v2_agent_revisions (
        workspace_id TEXT NOT NULL REFERENCES v2_workspaces(id), agent_id TEXT NOT NULL,
        revision INTEGER NOT NULL, actor_id TEXT NOT NULL, at INTEGER NOT NULL,
        payload TEXT NOT NULL CHECK(json_valid(payload)), PRIMARY KEY(workspace_id,agent_id,revision)
      ) STRICT;
      CREATE TABLE v2_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL REFERENCES v2_workspaces(id),
        type TEXT NOT NULL, at INTEGER NOT NULL, actor_id TEXT NOT NULL, entity_id TEXT NOT NULL,
        correlation_id TEXT NOT NULL, details TEXT NOT NULL CHECK(json_valid(details))
      ) STRICT;
      CREATE INDEX v2_events_workspace_cursor ON v2_events(workspace_id,id);
      CREATE TABLE v2_artifacts (
        workspace_id TEXT NOT NULL REFERENCES v2_workspaces(id), id TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        media_type TEXT NOT NULL, task_id TEXT NOT NULL, attempt_id TEXT NOT NULL, workflow_id TEXT NOT NULL,
        actor_id TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL,
        version INTEGER NOT NULL, PRIMARY KEY(workspace_id,id)
      ) STRICT;
      CREATE TABLE v2_budgets (
        workspace_id TEXT NOT NULL REFERENCES v2_workspaces(id), scope TEXT NOT NULL, target_id TEXT NOT NULL,
        limit_micros INTEGER NOT NULL CHECK(limit_micros>=0), updated_at INTEGER NOT NULL,
        PRIMARY KEY(workspace_id,scope,target_id)
      ) STRICT;
      CREATE TABLE v2_usage (
        workspace_id TEXT NOT NULL REFERENCES v2_workspaces(id), attempt_id TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL CHECK(json_valid(scopes)), reserved_micros INTEGER NOT NULL CHECK(reserved_micros>=0),
        actual_micros INTEGER CHECK(actual_micros>=0), status TEXT NOT NULL CHECK(status IN ('reserved','confirmed','unresolved')),
        details TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(details)), created_at INTEGER NOT NULL,
        settled_at INTEGER, PRIMARY KEY(workspace_id,attempt_id)
      ) STRICT;
      CREATE INDEX v2_usage_workspace ON v2_usage(workspace_id,created_at);
      CREATE TABLE v2_usage_scopes (
        workspace_id TEXT NOT NULL, attempt_id TEXT NOT NULL, scope TEXT NOT NULL, target_id TEXT NOT NULL,
        FOREIGN KEY(workspace_id,attempt_id) REFERENCES v2_usage(workspace_id,attempt_id), PRIMARY KEY(workspace_id,attempt_id,scope)
      ) STRICT;
      CREATE INDEX v2_usage_scope ON v2_usage_scopes(workspace_id,scope,target_id,attempt_id);
      PRAGMA user_version=1;
    `);
  }

  tx<T>(fn: () => T): T {
    const outer = this.rollbackFiles === undefined;
    const files = this.rollbackFiles ?? [];
    const start = files.length;
    const name = "chh_" + ++this.savepoint;
    this.db.exec(outer ? "BEGIN IMMEDIATE" : "SAVEPOINT " + name);
    this.rollbackFiles = files;
    let committing = false;
    try {
      const result = fn();
      committing = true;
      this.db.exec(outer ? "COMMIT" : "RELEASE " + name);
      return result;
    } catch (error) {
      let rolledBack = false;
      try {
        if (this.db.isTransaction) {
          this.db.exec(outer ? "ROLLBACK" : "ROLLBACK TO " + name + "; RELEASE " + name);
          rolledBack = true;
        }
      } catch { /* Preserve the original SQLite error. */ }
      for (const file of !committing || rolledBack ? files.splice(start) : []) {
        try { unlinkSync(file); } catch { /* A failed cleanup leaves only an unreachable file. */ }
      }
      throw error;
    } finally {
      if (outer) this.rollbackFiles = undefined;
    }
  }

  read<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { if (this.db.isTransaction) this.db.exec("ROLLBACK"); }
      catch { /* Preserve the original SQLite error. */ }
      throw error;
    }
  }

  workspace(id: string): Workspace {
    const row = this.db.prepare(`SELECT id,name,organization_id AS organizationId,status,created_at AS createdAt
      FROM v2_workspaces WHERE id=?`).get(id);
    if (!row) throw new RequestError(404, "Workspace not found");
    return row as Workspace;
  }

  setWorkspaceStatus(id: string, status: WorkspaceStatus) {
    if (!readiness.has(status)) throw new Error("Invalid workspace state");
    if (!this.db.prepare("UPDATE v2_workspaces SET status=? WHERE id=?").run(status, id).changes) {
      throw new RequestError(404, "Workspace not found");
    }
  }

  assertRunning(id: string) {
    if (this.workspace(id).status !== "running") throw new RequestError(409, "Workspace is not admitting new work");
  }

  owner(workspaceId = "local", name = "Local workspace", rotate = false) {
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(workspaceId)) throw new RequestError(400, "Invalid workspace ID");
    return this.tx(() => {
      const existing = this.db.prepare("SELECT id FROM v2_workspaces WHERE id=?").get(workspaceId);
      if (existing && !rotate) throw new RequestError(409, "Owner already exists. Use --rotate to invalidate the old token");
      if (!existing && rotate) throw new RequestError(404, "Workspace not found");
      const at = Date.now();
      if (!existing) {
        const organizationId = randomUUID();
        this.db.prepare("INSERT INTO v2_organizations VALUES (?,?,?)").run(organizationId, name, at);
        this.db.prepare("INSERT INTO v2_workspaces(id,organization_id,name,status,created_at) VALUES (?,?,?,'running',?)")
          .run(workspaceId, organizationId, name, at);
      }
      const token = "chh_" + makeToken();
      this.db.prepare(`INSERT INTO v2_members(workspace_id,id,name,role,key_hash,created_at)
        VALUES (?,'owner','Workspace owner','owner',?,?) ON CONFLICT(workspace_id,id) DO UPDATE SET key_hash=excluded.key_hash`)
        .run(workspaceId, hash(token), at);
      this.db.prepare("DELETE FROM v2_login_sessions WHERE workspace_id=? AND member_id='owner'").run(workspaceId);
      this.emit(workspaceId, existing ? "member.token_rotated" : "workspace.created", "owner", workspaceId);
      return token;
    });
  }

  invite(member: Member, name: string, invitedRole: Exclude<Role, "owner">) {
    role(member, "owner");
    if (invitedRole === ("owner" as string) || !roles.includes(invitedRole)) throw new RequestError(400, "Invalid role");
    const invited = { id: randomUUID(), workspaceId: member.workspaceId, name, role: invitedRole };
    const token = "chh_" + makeToken();
    return this.tx(() => {
      this.db.prepare(`INSERT INTO v2_members(workspace_id,id,name,role,key_hash,created_at) VALUES (?,?,?,?,?,?)`)
        .run(invited.workspaceId, invited.id, name, invitedRole, hash(token), Date.now());
      this.emit(member.workspaceId, "member.invited", member.id, invited.id, { role: invitedRole });
      return { member: invited, token };
    });
  }

  revoke(member: Member, id: string) {
    role(member, "owner");
    if (id === "owner") throw new RequestError(400, "The workspace owner cannot be revoked");
    this.tx(() => {
      if (!this.db.prepare("UPDATE v2_members SET revoked_at=? WHERE workspace_id=? AND id=? AND revoked_at IS NULL")
        .run(Date.now(), member.workspaceId, id).changes) throw new RequestError(404, "Active member not found");
      this.db.prepare("DELETE FROM v2_login_sessions WHERE workspace_id=? AND member_id=?").run(member.workspaceId, id);
      this.emit(member.workspaceId, "member.revoked", member.id, id);
    });
  }

  members(workspaceId: string) {
    return this.db.prepare(`SELECT id,name,role,created_at AS createdAt,revoked_at AS revokedAt
      FROM v2_members WHERE workspace_id=? ORDER BY created_at`).all(workspaceId);
  }

  private tokenMember(token: string): Member {
    const member = tokenPattern.test(token) && this.db.prepare(`
      SELECT id,workspace_id AS workspaceId,name,role FROM v2_members WHERE key_hash=? AND revoked_at IS NULL
    `).get(hash(token));
    if (!member) throw new RequestError(401, "Invalid or revoked workspace token");
    return member as Member;
  }

  login(token: string) {
    return this.tx(() => {
      const member = this.tokenMember(token);
      const session = makeToken();
      const maxAge = 12 * 60 * 60;
      const at = Date.now();
      this.db.prepare("DELETE FROM v2_login_sessions WHERE expires_at<=?").run(at);
      this.db.prepare(`DELETE FROM v2_login_sessions WHERE key_hash IN (
        SELECT key_hash FROM v2_login_sessions WHERE workspace_id=? AND member_id=?
        ORDER BY expires_at DESC LIMIT -1 OFFSET 7
      )`).run(member.workspaceId, member.id);
      this.db.prepare("INSERT INTO v2_login_sessions VALUES (?,?,?,?)")
        .run(hash(session), member.workspaceId, member.id, at + maxAge * 1000);
      return { session, member, maxAge };
    });
  }

  authenticate(authorization?: string, session?: string): Member {
    if (authorization) {
      if (!authorization.startsWith("Bearer ")) throw new RequestError(401, "Invalid authorization");
      return this.tokenMember(authorization.slice(7));
    }
    const member = session && sessionPattern.test(session) && this.db.prepare(`
      SELECT m.id,m.workspace_id AS workspaceId,m.name,m.role FROM v2_login_sessions s
      JOIN v2_members m ON s.workspace_id=m.workspace_id AND s.member_id=m.id
      WHERE s.key_hash=? AND s.expires_at>? AND m.revoked_at IS NULL
    `).get(hash(session), Date.now());
    if (!member) throw new RequestError(401, "Sign in to the workspace");
    return member as Member;
  }

  logout(session?: string) {
    if (session && sessionPattern.test(session)) this.db.prepare("DELETE FROM v2_login_sessions WHERE key_hash=?").run(hash(session));
  }

  get<T>(workspaceId: string, kind: Kind, id: string): T | undefined {
    const row = this.db.prepare("SELECT payload FROM v2_records WHERE workspace_id=? AND kind=? AND id=?").get(workspaceId, kind, id);
    return row && JSON.parse(String(row.payload)) as T;
  }

  list<T>(workspaceId: string, kind: Kind, limit = 200): T[] {
    return this.db.prepare(`SELECT payload FROM v2_records WHERE workspace_id=? AND kind=? ORDER BY created_at DESC,rowid DESC LIMIT ?`)
      .all(workspaceId, kind, limit).map(row => JSON.parse(String(row.payload)) as T);
  }

  put<T>(workspaceId: string, kind: Kind, id: string, value: T) {
    const at = Date.now();
    this.db.prepare(`INSERT INTO v2_records VALUES (?,?,?,?,?,?)
      ON CONFLICT(workspace_id,kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at`)
      .run(workspaceId, kind, id, JSON.stringify(value), at, at);
    return value;
  }

  agent(workspaceId: string, id: string) {
    const agent = this.get<Agent>(workspaceId, "agent", id);
    if (!agent) throw new RequestError(404, "Agent not found");
    return agent;
  }

  saveAgent(workspaceId: string, actorId: string, agent: Agent) {
    const old = this.get<Agent>(workspaceId, "agent", agent.id);
    if (old?.status === "retired") throw new RequestError(409, "A retired agent is immutable");
    if (!old && Number(this.db.prepare(`SELECT COUNT(*) AS count FROM v2_records WHERE workspace_id=? AND kind='agent'`)
      .get(workspaceId)!.count) >= 50) throw new RequestError(409, "Workspace agent limit reached");
    const current = { ...agent, revision: (old?.revision ?? 0) + 1 };
    this.put(workspaceId, "agent", agent.id, current);
    this.db.prepare("INSERT INTO v2_agent_revisions VALUES (?,?,?,?,?,?)")
      .run(workspaceId, agent.id, current.revision, actorId, Date.now(), JSON.stringify(current));
    this.emit(workspaceId, old ? "agent.updated" : "agent.created", actorId, agent.id, { revision: current.revision, status: current.status });
    return current;
  }

  agentHistory(workspaceId: string, agentId: string) {
    this.agent(workspaceId, agentId);
    return this.db.prepare(`SELECT revision,actor_id AS actorId,at,payload FROM v2_agent_revisions
      WHERE workspace_id=? AND agent_id=? ORDER BY revision DESC LIMIT 100`).all(workspaceId, agentId)
      .map(({ payload, ...row }) => ({ ...row, configuration: JSON.parse(String(payload)) }));
  }

  emit(workspaceId: string, type: string, actorId: string, entityId: string, details: object = {}, correlationId = entityId) {
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO v2_events
      (workspace_id,type,at,actor_id,entity_id,correlation_id,details) VALUES (?,?,?,?,?,?,?)`)
      .run(workspaceId, type, Date.now(), actorId, entityId, correlationId, JSON.stringify(scrub(details)));
    const id = Number(lastInsertRowid);
    // Trim periodically per write sequence. A reconnect older than the retained range gets an explicit reset.
    const writes = this.db.prepare("UPDATE v2_workspaces SET event_writes=event_writes+1 WHERE id=? RETURNING event_writes").get(workspaceId);
    if (Number(writes?.event_writes) % 64 === 0) {
      const old = this.db.prepare("SELECT id FROM v2_events WHERE workspace_id=? ORDER BY id DESC LIMIT 1 OFFSET 4999").get(workspaceId);
      if (old) {
        this.db.prepare("DELETE FROM v2_events WHERE workspace_id=? AND id<?").run(workspaceId, old.id);
        this.db.prepare("UPDATE v2_workspaces SET event_floor=? WHERE id=?").run(Number(old.id) - 1, workspaceId);
      }
    }
    return id;
  }

  eventFloor(workspaceId: string) {
    return Number(this.db.prepare("SELECT event_floor FROM v2_workspaces WHERE id=?").get(workspaceId)?.event_floor ?? 0);
  }

  events(workspaceId: string, { after, limit = 50, type }: { after?: number; limit?: number; type?: string } = {}): Event[] {
    const where = "workspace_id=?" + (after === undefined ? "" : " AND id>?") + (type ? " AND type=?" : "");
    const args = [workspaceId, ...(after === undefined ? [] : [after]), ...(type ? [type] : []), limit];
    return this.db.prepare(`SELECT id,type,at,actor_id AS actorId,entity_id AS entityId,correlation_id AS correlationId,details
      FROM v2_events WHERE ${where} ORDER BY id ${after === undefined ? "DESC" : "ASC"} LIMIT ?`).all(...args)
      .map((row) => ({ ...row, details: JSON.parse(String(row.details)) }) as Event);
  }

  artifact(workspaceId: string, actorId: string, input: ArtifactInput): { id: string } {
    if (!this.rollbackFiles) return this.tx(() => this.artifact(workspaceId, actorId, input));
    const content = safeText(input.content);
    const size = Buffer.byteLength(content);
    if (size > 524_288) throw new RequestError(413, "Artifact exceeds 512 KiB");
    const id = randomUUID();
    const path = join(this.artifactsDirectory, id);
    const digest = hash(content);
    const name = safeText(input.name).slice(0, 120) || "artifact";
    const mediaType = ["application/json", "text/markdown", "text/plain"].includes(input.mediaType) ? input.mediaType : "text/plain";
    const version = Number(this.db.prepare("SELECT COUNT(*) AS count FROM v2_artifacts WHERE workspace_id=? AND task_id=? AND name=?")
      .get(workspaceId, input.taskId, name)!.count) + 1;
    writeFileSync(path, content, { encoding: "utf8", flag: "wx", mode: 0o600, flush: true });
    this.rollbackFiles.push(path);
    this.db.prepare("INSERT INTO v2_artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?,?)").run(
      workspaceId, id, name, mediaType, input.taskId, input.attemptId, input.workflowId, actorId, digest, size, Date.now(), version
    );
    this.emit(workspaceId, "artifact.created", actorId, id, { name, version, taskId: input.taskId }, input.workflowId);
    return { id };
  }

  artifacts(workspaceId: string, id?: string) {
    return this.db.prepare(`SELECT id,name,media_type AS mediaType,task_id AS taskId,attempt_id AS attemptId,
      workflow_id AS workflowId,actor_id AS actorId,sha256,bytes,created_at AS createdAt,version
      FROM v2_artifacts WHERE workspace_id=? ${id ? "AND id=?" : ""} ORDER BY created_at DESC LIMIT 200`)
      .all(...(id ? [workspaceId, id] : [workspaceId])) as unknown as
      Array<Omit<ArtifactInput, "content"> & { id: string; sha256: string; bytes: number; createdAt: number; version: number }>;
  }

  readArtifact(workspaceId: string, id: string) {
    const artifact = artifactIdPattern.test(id) ? this.artifacts(workspaceId, id)[0] : undefined;
    if (!artifact) throw new RequestError(404, "Artifact not found");
    const path = join(this.artifactsDirectory, artifact.id);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size !== artifact.bytes) throw new RequestError(410, "Artifact data unavailable");
    const content = readFileSync(path, "utf8");
    if (hash(content) !== artifact.sha256) throw new RequestError(410, "Artifact integrity check failed");
    return { ...artifact, content };
  }

  setBudget(workspaceId: string, actorId: string, scope: typeof budgetScopes[number], targetId: string, limit: number) {
    if (!budgetScopes.includes(scope) || !Number.isSafeInteger(limit) || limit < 0 || limit > 1_000_000_000_000) {
      throw new RequestError(400, "Invalid budget");
    }
    this.db.prepare(`INSERT INTO v2_budgets VALUES (?,?,?,?,?) ON CONFLICT(workspace_id,scope,target_id)
      DO UPDATE SET limit_micros=excluded.limit_micros,updated_at=excluded.updated_at`).run(workspaceId, scope, targetId, limit, Date.now());
    this.emit(workspaceId, "budget.changed", actorId, targetId, { scope, limitMicros: limit });
  }

  private used(workspaceId: string, scope: string, targetId: string) {
    return this.db.prepare(`SELECT COALESCE(SUM(CASE WHEN u.status='confirmed' THEN u.actual_micros ELSE 0 END),0) AS confirmedMicros,
      COALESCE(SUM(CASE WHEN u.status<>'confirmed' THEN u.reserved_micros ELSE 0 END),0) AS reservedMicros
      FROM v2_usage_scopes s JOIN v2_usage u USING(workspace_id,attempt_id)
      WHERE s.workspace_id=? AND s.scope=? AND s.target_id=?`).get(workspaceId, scope, targetId)!;
  }

  reserve(workspaceId: string, attemptId: string, scopes: Record<string, string>, amount: number): boolean {
    if (!this.rollbackFiles) return this.tx(() => this.reserve(workspaceId, attemptId, scopes, amount));
    if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("Invalid usage reservation");
    const applicable = { ...scopes, workspace: workspaceId };
    const sessionLimit = this.db.prepare("SELECT limit_micros FROM v2_budgets WHERE workspace_id=? AND scope='session' AND target_id=?")
      .get(workspaceId, workspaceId);
    if (sessionLimit && amount > Number(sessionLimit.limit_micros)) return false;
    for (const [scope, target] of Object.entries(applicable)) {
      const cap = this.db.prepare("SELECT limit_micros FROM v2_budgets WHERE workspace_id=? AND scope=? AND target_id=?")
        .get(workspaceId, scope, target);
      if (!cap) continue;
      const used = this.used(workspaceId, scope, target);
      if (Number(used.confirmedMicros) + Number(used.reservedMicros) + amount > Number(cap.limit_micros)) return false;
    }
    this.db.prepare(`INSERT INTO v2_usage(workspace_id,attempt_id,scopes,reserved_micros,status,created_at)
      VALUES (?,?,?,?,'reserved',?)`).run(workspaceId, attemptId, JSON.stringify(applicable), amount, Date.now());
    const insert = this.db.prepare("INSERT INTO v2_usage_scopes VALUES (?,?,?,?)");
    for (const [scope, target] of Object.entries(applicable)) insert.run(workspaceId, attemptId, scope, target);
    return true;
  }

  settle(workspaceId: string, attemptId: string, actual: number | null, usage: Record<string, unknown> = {}) {
    if (actual !== null && (!Number.isSafeInteger(actual) || actual < 0)) throw new Error("Invalid confirmed usage");
    const status = actual === null ? "unresolved" : "confirmed";
    const change = this.db.prepare(`UPDATE v2_usage SET actual_micros=?,status=?,details=?,settled_at=?
      WHERE workspace_id=? AND attempt_id=? AND status<>'confirmed'`)
      .run(actual, status, JSON.stringify(scrub(usage)), Date.now(), workspaceId, attemptId);
    if (change.changes) this.emit(workspaceId, "usage." + status, "worker", attemptId, { actualMicros: actual });
  }

  budgets(workspaceId: string) {
    return this.db.prepare(`SELECT scope,target_id AS targetId,limit_micros AS limitMicros,updated_at AS updatedAt
      FROM v2_budgets WHERE workspace_id=? ORDER BY scope,target_id`).all(workspaceId).map(row => ({
        ...row, ...this.used(workspaceId, String(row.scope), String(row.targetId))
      }));
  }

  usage(workspaceId: string) {
    return (this.db.prepare(`SELECT attempt_id AS attemptId,scopes,reserved_micros AS reservedMicros,actual_micros AS actualMicros,
      status,details,created_at AS createdAt,settled_at AS settledAt FROM v2_usage WHERE workspace_id=?
      ORDER BY created_at DESC LIMIT 200`).all(workspaceId) as unknown as UsageRow[])
      .map(row => ({ ...row, scopes: JSON.parse(row.scopes) as Record<string, string>, details: JSON.parse(row.details) as Record<string, unknown> }));
  }

  close() { this.db.close(); }
}
