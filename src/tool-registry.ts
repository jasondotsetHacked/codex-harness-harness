import { Ajv } from "ajv";
import type { AnySchemaObject, ValidateFunction } from "ajv";

export interface ToolContext {
  agentId: string;
  sessionId: string;
  turnId: string;
  callId: string;
  signal: AbortSignal;
}

export interface ToolDefinition {
  id: string;
  description: string;
  input: AnySchemaObject;
  permissions: readonly string[];
  timeoutMs: number;
  sideEffect: "read_only" | "proposal" | "write";
  execute(input: unknown, context: ToolContext): unknown | Promise<unknown>;
}

export interface ServiceAdapter {
  id: string;
  tools(): readonly ToolDefinition[];
}

export type ToolResult = { success: true; output: string } | { success: false; error: string };

export class ToolRegistry {
  private readonly validator = new Ajv({ strict: true, ownProperties: true });
  private readonly tools = new Map<string, { definition: ToolDefinition; validate: ValidateFunction }>();

  register(definition: ToolDefinition): void {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(definition.id) || this.tools.has(definition.id)) {
      throw new Error("Invalid or duplicate tool ID");
    }
    if (!Number.isInteger(definition.timeoutMs) || definition.timeoutMs < 1 || definition.timeoutMs > 60_000) {
      throw new Error("Tool timeout must be between 1 and 60000 milliseconds");
    }
    this.tools.set(definition.id, { definition, validate: this.validator.compile(definition.input) });
  }

  list() {
    return [...this.tools.values()].map(({ definition: { execute: _execute, ...details } }) => details);
  }

  offered(ids: readonly string[]) {
    return ids.map((id) => {
      const tool = this.tools.get(id)?.definition;
      if (!tool || tool.sideEffect === "write") throw new Error("Unknown or unsupported tool: " + id);
      return { type: "function" as const, name: id, description: tool.description, parameters: tool.input };
    });
  }

  async invoke(id: string, input: unknown, assigned: readonly string[], permissions: readonly string[],
    context: Omit<ToolContext, "signal">): Promise<ToolResult> {
    const tool = this.tools.get(id);
    if (!tool || tool.definition.sideEffect === "write" || !assigned.includes(id) ||
      !tool.definition.permissions.every((permission) => permissions.includes(permission))) {
      return { success: false, error: "Tool access denied" };
    }
    if (!tool.validate(input)) return { success: false, error: "Invalid tool arguments" };
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const output = await Promise.race([
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("Tool timeout"));
          }, tool.definition.timeoutMs);
        }),
        Promise.resolve().then(() => tool.definition.execute(input, { ...context, signal: controller.signal }))
      ]);
      const serialized = JSON.stringify(output);
      if (serialized === undefined || Buffer.byteLength(serialized) > 16_384) {
        return { success: false, error: "Invalid or oversized tool result" };
      }
      return { success: true, output: serialized };
    } catch {
      return { success: false, error: controller.signal.aborted ? "Tool timed out" : "Tool failed" };
    } finally {
      clearTimeout(timer);
    }
  }
}

export function defaultTools(): ToolRegistry {
  const registry = new ToolRegistry();
  const references = {
    provenance: "Record the source, publication date, and scope of a claim before citing it.",
    comparison: "Compare evidence gathered under comparable conditions. Record differences and uncertainty."
  };
  registry.register({
    id: "lookup_reference",
    description: "Retrieve a bundled research procedure for provenance or comparison.",
    input: {
      type: "object", properties: { topic: { enum: Object.keys(references) } },
      required: ["topic"], additionalProperties: false
    },
    permissions: ["reference.read"],
    timeoutMs: 1000,
    sideEffect: "read_only",
    execute(input) {
      const { topic } = input as { topic: keyof typeof references };
      return { topic, text: references[topic], source: "CHH bundled research procedures" };
    }
  });
  return registry;
}
