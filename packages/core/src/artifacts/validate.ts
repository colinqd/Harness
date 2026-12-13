import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { HarnessError } from "../errors.js";
import {
  ARTIFACT_ERROR_CODES,
  DEFAULT_ARTIFACT_SIZE_LIMIT,
  artifactInputSchema,
  type Artifact,
  type ArtifactInput,
} from "./types.js";

export function validateArtifact(workspace: string, input: ArtifactInput): Artifact {
  const parsed = artifactInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new HarnessError(
      `invalid artifact: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
      ARTIFACT_ERROR_CODES.missing,
    );
  }
  const requested = parsed.data.path;
  if (isAbsolute(requested)) {
    throw new HarnessError(
      `artifact path must be workspace-relative: ${requested}`,
      ARTIFACT_ERROR_CODES.outsideWorkspace,
    );
  }

  const workspaceRoot = realpathSync(workspace);
  const candidate = resolve(workspaceRoot, requested);
  if (!isInside(workspaceRoot, candidate)) {
    throw new HarnessError(
      `artifact escapes the workspace: ${requested}`,
      ARTIFACT_ERROR_CODES.outsideWorkspace,
    );
  }
  if (!existsSync(candidate)) {
    throw new HarnessError(`artifact does not exist: ${requested}`, ARTIFACT_ERROR_CODES.missing);
  }

  const real = realpathSync(candidate);
  if (!isInside(workspaceRoot, real)) {
    throw new HarnessError(
      `artifact escapes the workspace via a link: ${requested}`,
      ARTIFACT_ERROR_CODES.outsideWorkspace,
    );
  }

  const stat = statSync(real);
  if (!stat.isFile()) {
    throw new HarnessError(`artifact is not a regular file: ${requested}`, ARTIFACT_ERROR_CODES.notFile);
  }

  return {
    path: relative(workspaceRoot, real).split(sep).join("/"),
    kind: parsed.data.kind,
    bytes: stat.size,
  };
}

export function readArtifact(
  workspace: string,
  artifact: Artifact,
  options: { sizeLimit?: number } = {},
): { path: string; content: string } {
  const sizeLimit = options.sizeLimit ?? DEFAULT_ARTIFACT_SIZE_LIMIT;
  const fresh = validateArtifact(workspace, { path: artifact.path, kind: artifact.kind });
  if (fresh.bytes > sizeLimit) {
    throw new HarnessError(
      `artifact is larger than ${sizeLimit} bytes: ${artifact.path}`,
      ARTIFACT_ERROR_CODES.tooLarge,
    );
  }
  return { path: fresh.path, content: readFileSync(resolve(workspace, fresh.path), "utf8") };
}

export function listArtifacts(report: { artifacts: Artifact[] }): Artifact[] {
  return report.artifacts;
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
