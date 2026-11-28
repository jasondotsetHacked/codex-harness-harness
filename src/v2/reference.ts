import { setTimeout as delay } from "node:timers/promises";
import { defaultTools } from "../tool-registry.js";
import type { StepContext, StepHandler, StepResult, WorkflowDefinition, WorkflowStep } from "./runtime.js";

export const referenceCapabilities = { planner: "work.plan", researcher: "research.read", reviewer: "work.review" } as const;
export const sourceGrant = "reference.sources.read";

const step = (id: string, title: string, handler: string, slot: keyof typeof referenceCapabilities,
  settings: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id, title, handler, slot, capabilities: [referenceCapabilities[slot]], timeoutMs: 90_000,
  reserveMicroUsd: 2500, maxAttempts: 2, ...settings
});

export const researchDefinition: WorkflowDefinition = {
  key: "reference-research", version: 1, name: "Research with independent review",
  steps: [
    step("plan", "Plan the research", "research.plan", "planner", { plans: ["collect", "review"] }),
    step("collect", "Collect evidence", "research.collect", "researcher", { needs: ["plan"], parent: "plan", tools: [sourceGrant], live: true, reserveMicroUsd: 10_000 }),
    step("review", "Review the first draft", "research.review", "reviewer", {
      needs: ["collect", "plan"], parent: "plan", independentFrom: ["collect", "correct"]
    }),
    step("correct", "Correct the research brief", "research.correct", "researcher", {
      needs: ["plan", "collect", "review"], when: [{ step: "review", field: "accepted", equals: false }],
      parent: "collect", tools: [sourceGrant], live: true, reserveMicroUsd: 10_000
    }),
    step("verify", "Verify the corrected brief", "research.review", "reviewer", {
      needs: ["plan", "correct"], parent: "review", independentFrom: ["collect", "correct"]
    })
  ],
  success: [
    { when: { step: "review", field: "accepted", equals: true }, artifactFrom: "collect" },
    { when: { step: "verify", field: "accepted", equals: true }, artifactFrom: "correct" }
  ]
};

type Topic = "provenance" | "comparison";
type Evidence = { topic: Topic; text: string; source: string };
export type ResearchBrief = {
  objective: string;
  summary: string;
  evidence: Evidence[];
  limitations: string[];
};

export const referenceSourceName = "CHH bundled research procedures";

export function referenceDraft(context: StepContext) {
  const source = context.claim.inputs.correct ?? context.claim.inputs.collect;
  if (!source || !source.artifactIds.length) throw new Error("A persisted candidate deliverable is required for review");
  for (const id of source.artifactIds) {
    const artifact = context.readArtifact(id);
    if (artifact.mediaType === "application/json") return JSON.parse(artifact.content) as unknown;
  }
  throw new Error("Structured evidence artifact is missing");
}

export function validateReferenceBrief(candidate: unknown, objective: string): string[] {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return ["Supply a structured research brief."];
  const brief = candidate as Partial<ResearchBrief>;
  const feedback: string[] = [];
  if (brief.objective !== objective) feedback.push("Preserve the exact objective in the brief.");
  if (typeof brief.summary !== "string" || brief.summary.trim().length < 20 || brief.summary.length > 4000) {
    feedback.push("Include a bounded, substantive analysis summary.");
  }
  if (!Array.isArray(brief.evidence) || brief.evidence.length < 2 || brief.evidence.length > 8 ||
      !brief.evidence.every((item) => item && item.source === referenceSourceName && typeof item.text === "string" &&
        item.text.trim().length >= 10 && item.text.length <= 1200 && ["provenance", "comparison"].includes(item.topic)) ||
      !["provenance", "comparison"].every((topic) => brief.evidence!.some((item) => item.topic === topic))) {
    feedback.push("Cite both provenance and comparison guidance from the approved bundled research procedures.");
  }
  if (!Array.isArray(brief.limitations) || !brief.limitations.length || brief.limitations.length > 8 ||
      !brief.limitations.every((item) => typeof item === "string" && item.trim().length >= 10 && item.length <= 500)) {
    feedback.push("Explain what the available evidence does and does not establish.");
  }
  return feedback;
}

export function briefArtifacts(brief: ResearchBrief): NonNullable<StepResult["artifacts"]> {
  const report = [
    "# Research brief", "", "## Objective", brief.objective, "", "## Analysis", brief.summary, "",
    "## Approved sources", ...brief.evidence.map(({ topic, source, text }) => "- " + topic + " — " + source + ". " + text),
    "", "## Limitations", ...brief.limitations.map((text) => "- " + text), ""
  ].join("\n");
  return [
    { name: "research-brief.md", content: report, mediaType: "text/markdown" },
    { name: "research-evidence.json", content: JSON.stringify(brief, null, 2), mediaType: "application/json" }
  ];
}

const tools = defaultTools();

async function lookup(context: StepContext, topic: Topic): Promise<Evidence> {
  context.signal.throwIfAborted();
  context.guardTool(sourceGrant);
  const result = await tools.invoke("lookup_reference", { topic }, ["lookup_reference"], ["reference.read"], {
    agentId: context.claim.agent.id, sessionId: context.claim.attemptId, turnId: context.claim.taskId,
    callId: context.claim.attemptId + "-" + topic
  });
  context.report("tool.result", { toolId: sourceGrant, outcome: result.success ? "success" : "failed", topic });
  if (!result.success) throw new Error("Approved reference lookup failed");
  return JSON.parse(result.output) as Evidence;
}

const usage = {
  actualMicroUsd: 0,
  details: { source: "offline_fixture", modelCalls: 0, providerCostReported: false }
};

export function researchHandlers(delayMs = 300): Record<string, StepHandler> {
  if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 30_000) throw new Error("Invalid offline fixture delay");
  const fixture = (handle: (context: StepContext) => Promise<StepResult> | StepResult): StepHandler => ({
    async run(context) {
      await delay(delayMs, undefined, { signal: context.signal });
      return { ...(await handle(context)), usage };
    }
  });
  const collect = async (context: StepContext, correction: boolean): Promise<StepResult> => {
    const objective = context.claim.objective.description;
    const evidence = [await lookup(context, "provenance")];
    if (correction) {
      if (context.claim.inputs.review?.output.accepted !== false) throw new Error("Correction requires a rejected independent review");
      evidence.push(await lookup(context, "comparison"));
    }
    const brief = {
      objective,
      summary: correction
        ? "For this objective, record where each claim originated, then compare evidence collected under comparable conditions. Treat uncontrolled differences as uncertainty."
        : "Begin this objective by documenting the provenance, scope, and publication details of every relevant claim.",
      evidence,
      limitations: correction
        ? ["The approved sources describe research methods. They provide no external measurements or conclusion about the objective itself."]
        : []
    };
    return { output: { evidenceCount: evidence.length, corrected: correction }, artifacts: briefArtifacts(brief) };
  };
  return {
    "research.plan": fixture((context) => ({
      output: {
        tasks: [
          { stepId: "collect", title: "Prepare the research brief", acceptanceCriteria: [
            "Address the stated objective with source provenance and comparison guidance.",
            "Record evidence limitations.", ...context.claim.objective.acceptanceCriteria
          ].slice(0, 16) },
          { stepId: "review", title: "Independently review the evidence", acceptanceCriteria: [
            "Read the persisted brief and verify both approved sources.",
            "Return an acceptance decision and concrete feedback."
          ] }
        ]
      }
    })),
    "research.collect": fixture((context) => collect(context, false)),
    "research.correct": fixture((context) => collect(context, true)),
    "research.review": fixture((context) => {
      const feedback = validateReferenceBrief(referenceDraft(context), context.claim.objective.description);
      const accepted = feedback.length === 0;
      context.report(accepted ? "review.accepted" : "review.rejected", { feedback, independent: true });
      return { output: { accepted, feedback, validated: accepted } };
    })
  };
}
