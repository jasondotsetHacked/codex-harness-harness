export interface Row {
  id: string;
  name?: string;
  title?: string;
  status?: string;
  state?: string;
  [field: string]: unknown;
}

export interface Member {
  id: string;
  name: string;
  role: string;
}

export interface Workspace {
  id: string;
  name?: string;
  status?: string;
}

export interface OperationalEvent {
  id: number | string;
  type: string;
  at?: string | number;
  actorId?: string;
  entityId?: string;
  correlationId?: string;
  details?: Record<string, unknown>;
}

export interface Snapshot {
  workspace: Workspace;
  member: Member;
  agents: Row[];
  members?: Row[];
  teams: Row[];
  objectives: Row[];
  workflows: Row[];
  runs: Row[];
  tasks: Row[];
  attempts: Row[];
  approvals: Row[];
  approvalQueue: { page: number; pageSize: number; total: number };
  artifacts: Row[];
  conversations: Row[];
  messages: Row[];
  budgets: Row[];
  usage: Row[];
  knowledge: Row[];
  events: OperationalEvent[];
  cursor: number | string;
  services: Row[];
  environments: Row[];
  sessions?: Row[];
  liveAvailable?: boolean;
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const apiBase = "/api/v2";

export async function api<T>(path: string, operation?: { method: "POST" | "PUT" | "PATCH" | "DELETE"; body: unknown }): Promise<T> {
  const result = await fetch(apiBase + path, {
    cache: "no-store",
    credentials: "same-origin",
    headers: operation ? { "content-type": "application/json", "x-chh-action": "1" } : undefined,
    method: operation?.method ?? "GET",
    body: operation ? JSON.stringify(operation.body) : undefined
  });
  if (!result.ok) {
    const problem = await result.json().catch(() => null) as { error?: unknown } | null;
    throw new ApiError(result.status, typeof problem?.error === "string" ? problem.error : "The control plane returned HTTP " + result.status);
  }
  if (result.status === 204) return undefined as T;
  return result.json() as Promise<T>;
}

export function command<T = unknown>(path: string, body: unknown = {}, method: "POST" | "PUT" | "PATCH" | "DELETE" = "POST") {
  return api<T>(path, { method, body });
}

export function artifactUrl(id: string) {
  return apiBase + "/artifacts/" + encodeURIComponent(id) + "/content";
}

export async function preview(id: string) {
  const result = await fetch(artifactUrl(id), { cache: "no-store", credentials: "same-origin" });
  if (!result.ok) throw new ApiError(result.status, "Could not read this artifact");
  const contentType = result.headers.get("content-type") ?? "";
  if (!/^(text\/|application\/(json|markdown|x-ndjson))/i.test(contentType)) {
    throw new Error("This file format can be downloaded.");
  }
  const reader = result.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let output = "";
  let length = 0;
  try {
    while (length < 65_536) {
      const { value, done } = await reader.read();
      if (done) return output + decoder.decode();
      const padded = value.subarray(0, 65_536 - length);
      length += padded.byteLength;
      output += decoder.decode(padded, { stream: true });
    }
    return output + decoder.decode() + "\n\nPreview limited to 64 KiB.";
  } finally {
    await reader.cancel().catch(() => {});
  }
}
