import type { ToolDefinition } from "../types.js";
import { artifactInputSchema, type Artifact, type ArtifactInput } from "./types.js";
import { validateArtifact } from "./validate.js";

export const REPORT_ARTIFACT_TOOL = "report_artifact";

export function createReportArtifactTool(
  onArtifact: (artifact: Artifact) => void,
): ToolDefinition<ArtifactInput> {
  return {
    name: REPORT_ARTIFACT_TOOL,
    description:
      "Attach a workspace file to your Report. The path must stay inside the workspace and point at a regular file.",
    inputSchema: artifactInputSchema,
    risk: "low",
    capabilities: ["fs.read"],
    idempotent: true,
    async execute(input, ctx) {
      const artifact = validateArtifact(ctx.workspace, input);
      onArtifact(artifact);
      return { content: `artifact recorded: ${artifact.path} (${artifact.bytes} bytes)` };
    },
  };
}
