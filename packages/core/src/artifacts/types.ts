import { z } from "zod";

export const DEFAULT_ARTIFACT_SIZE_LIMIT = 10 * 1024 * 1024;

export const artifactSchema = z.object({
  path: z.string().min(1),
  kind: z.string().min(1).default("file"),
  bytes: z.number().int().min(0).default(0),
});

export type Artifact = z.infer<typeof artifactSchema>;

export const artifactInputSchema = z.object({
  path: z.string().min(1).describe("Workspace-relative file path"),
  kind: z.string().min(1).default("file").describe("What the artifact is, e.g. report/diff/log"),
});

export type ArtifactInput = z.input<typeof artifactInputSchema>;

export const ARTIFACT_ERROR_CODES = {
  outsideWorkspace: "artifact_outside_workspace",
  missing: "artifact_missing",
  notFile: "artifact_not_file",
  tooLarge: "artifact_too_large",
} as const;
