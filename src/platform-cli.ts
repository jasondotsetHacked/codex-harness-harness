import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { defaultTools } from "./tool-registry.js";
import { openAgentsApi, Platform, safeText, type AgentDefinition, type Notice } from "./platform.js";
import { State } from "./state.js";

const remoteActions = new Set(["create", "send", "watch", "cancel", "delete", "configure"]);
const flags = {
  name: { type: "string" }, description: { type: "string" }, role: { type: "string" },
  instructions: { type: "string" }, "instructions-file": { type: "string" },
  model: { type: "string" }, effort: { type: "string" }, tier: { type: "string" },
  tool: { type: "string", multiple: true }, "clear-tools": { type: "boolean" },
  permission: { type: "string", multiple: true }, "clear-permissions": { type: "boolean" },
  "budget-cents": { type: "string" }, message: { type: "string" }, "message-file": { type: "string" },
  agent: { type: "string" }, remote: { type: "boolean" }, history: { type: "boolean" },
  "timeout-ms": { type: "string" }, yes: { type: "boolean" }
} as const;

function output(value: unknown): void {
  console.log(safeText(JSON.stringify(value, null, 2)));
}

function report(event: Notice): void {
  if ("text" in event) {
    process.stdout.write(event.text);
  } else if (event.type === "turn.answer") {
    console.log(event.summary);
  } else {
    process.stderr.write(JSON.stringify(event) + "\n");
  }
}

async function textValue(value: string | undefined, file: string | undefined, label: string) {
  if (value !== undefined && file !== undefined) throw new Error("Choose either --" + label + " or --" + label + "-file");
  if (file === "-") {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const data of process.stdin) {
      const chunk = Buffer.from(data);
      size += chunk.length;
      if (size > 128_000) throw new Error("Input exceeds 128000 bytes");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  return file === undefined ? value : readFile(file, "utf8");
}

function required(value: string | undefined, label: string): string {
  if (!value) throw new Error("Missing " + label);
  return value;
}

export async function platformCommand(args: string[]): Promise<boolean> {
  const [command, action, ...rest] = args;
  if (!["agent", "session", "tool", "stop", "resume"].includes(command)) return false;
  const { values, positionals } = parseArgs({ args: rest, options: flags, allowPositionals: true });
  const [id] = positionals;
  const state = new State();
  let signalController: AbortController | undefined;
  let timer: NodeJS.Timeout | undefined;
  const interrupt = () => signalController?.abort();
  try {
    const remote = command === "session" && (remoteActions.has(action) ||
      (action === "inspect" && (values.remote || values.history)));
    const platform = new Platform(state, defaultTools(), remote ? openAgentsApi() : undefined);
    if (command === "stop" || command === "resume") {
      if (action) throw new Error("Unexpected argument to " + command);
      platform.setStopped(command === "stop");
      output({ stopped: platform.isStopped() });
      return true;
    }
    if (command === "tool" && action === "list") {
      output(defaultTools().list());
      return true;
    }
    if (command === "agent") {
      if (action === "list") output(platform.listAgents());
      else if (action === "inspect") output(platform.getAgent(required(id, "agent ID")));
      else if (action === "disable") platform.disableAgent(required(id, "agent ID"));
      else if (action === "create" || action === "configure") {
        const existing = action === "configure" ? platform.getAgent(required(id, "agent ID")) : undefined;
        const instructions = await textValue(values.instructions, values["instructions-file"], "instructions");
        const changes: AgentDefinition = {
          name: required(values.name ?? existing?.name, "--name"),
          description: values.description ?? existing?.description ?? "",
          role: required(values.role ?? existing?.role, "--role"),
          instructions: required(instructions ?? existing?.instructions, "--instructions"),
          model: { ...existing?.model, ...modelSettings(values), model: required(values.model ?? existing?.model.model, "--model") },
          toolIds: values["clear-tools"] ? [] : values.tool ?? existing?.toolIds ?? [],
          permissions: values["clear-permissions"] ? [] : values.permission ?? existing?.permissions ?? [],
          environment: existing?.environment ?? { type: "none" },
          budgetCents: values["budget-cents"] === undefined ? existing?.budgetCents ?? 100 : Number(values["budget-cents"]),
          knowledgeRefs: existing?.knowledgeRefs ?? []
        };
        output(existing ? platform.configureAgent(existing.id, changes) : platform.createAgent(changes));
      } else throw new Error("Use chh agent create | list | inspect | configure | disable");
      return true;
    }
    if (command !== "session") throw new Error("Use chh tool list");
    if (action === "list") output(platform.listSessions(values.agent));
    else if (action === "inspect") output(await platform.inspectSession(required(id, "session ID"), values.remote, values.history));
    else if (action === "configure") {
      output(await platform.configureSession(required(id, "session ID"), modelSettings(values), values["clear-tools"] ? [] : values.tool));
    } else if (action === "delete") {
      if (!values.yes) throw new Error("Pass --yes to delete the managed session");
      await platform.deleteSession(required(id, "session ID"));
      output({ deleted: true });
    } else if (action === "cancel") {
      output(await platform.cancel(required(id, "session ID")));
    } else if (["create", "send", "watch"].includes(action)) {
      const timeout = values["timeout-ms"] === undefined ? 300_000 : Number(values["timeout-ms"]);
      if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new Error("Invalid observation timeout");
      signalController = new AbortController();
      timer = setTimeout(interrupt, timeout);
      process.once("SIGINT", interrupt);
      const signal = signalController.signal;
      const target = required(id, action === "create" ? "agent ID" : "session ID");
      const message = action === "watch" ? undefined
        : required(await textValue(values.message, values["message-file"], "message"), "--message");
      const turn = action === "create" ? await platform.createSession(target, message!, report, signal)
        : action === "send" ? await platform.send(target, message!, report, signal)
          : await platform.watch(target, report, signal);
      console.log();
      process.stderr.write(JSON.stringify({ type: "execution.outcome", status: turn.status,
        sessionId: turn.sessionId, turnId: turn.turnId }) + "\n");
      if (turn.status !== "completed") process.exitCode = turn.status === "cancelled" ? 2 : 1;
    } else {
      throw new Error("Use chh session create | list | inspect | configure | send | watch | cancel | delete");
    }
    return true;
  } finally {
    clearTimeout(timer);
    process.removeListener("SIGINT", interrupt);
    state.close();
  }
}

function modelSettings(values: { model?: string; effort?: string; tier?: string }): Parameters<Platform["configureSession"]>[1] {
  type Effort = NonNullable<AgentDefinition["model"]["reasoning"]>["effort"];
  type Tier = AgentDefinition["model"]["service_tier"];
  const result: Parameters<Platform["configureSession"]>[1] = {};
  if (values.model) result.model = values.model;
  if (values.effort) {
    if (!["none", "minimal", "low", "medium", "high", "xhigh", "max", "default"].includes(values.effort)) {
      throw new Error("Invalid reasoning effort");
    }
    result.reasoning = { effort: values.effort === "default" ? null : values.effort as Effort };
  }
  if (values.tier) {
    if (!["auto", "default", "flex", "priority", "fast", "ultrafast"].includes(values.tier)) {
      throw new Error("Invalid service tier");
    }
    result.service_tier = values.tier as Tier;
  }
  return result;
}
