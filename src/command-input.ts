import { safeText } from "./platform.js";

export class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new RequestError(400, "Expected an object");
  return input as Record<string, unknown>;
}

export function field(input: unknown, label: string, max: number): string {
  if (typeof input !== "string" || !input.trim() || Buffer.byteLength(input) > max || safeText(input) !== input) {
    throw new RequestError(400, label + " is missing, too long, or contains restricted characters or credentials");
  }
  return input.trim();
}

export function strings(input: unknown, label: string, max = 40): string[] {
  if (!Array.isArray(input) || input.length > max) throw new RequestError(400, "Invalid " + label);
  return [...new Set(input.map((item) => field(item, label, 128)))];
}

export function choice<T extends string>(input: unknown, values: readonly T[], label: string): T {
  if (typeof input !== "string" || !values.includes(input as T)) throw new RequestError(400, "Invalid " + label);
  return input as T;
}
