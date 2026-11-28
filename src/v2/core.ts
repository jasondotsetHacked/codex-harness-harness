import type { StepHandler } from "./runtime.js";

export const coreHandlers: Readonly<Record<string, StepHandler>> = {
  "core.note": {
    run({ claim, signal }) {
      signal.throwIfAborted();
      const note = {
        objective: claim.objective.title,
        description: claim.objective.description,
        task: claim.task.title,
        acceptanceCriteria: claim.task.acceptanceCriteria,
        referencedArtifacts: Object.values(claim.inputs).flatMap((input) => input.artifactIds)
      };
      return {
        output: { recorded: true },
        artifacts: [{ name: "work-note.json", content: JSON.stringify(note, null, 2), mediaType: "application/json" }]
      };
    }
  }
};
