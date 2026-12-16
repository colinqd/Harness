import { ToolRegistry } from "./registry.js";
import { bashTool } from "./builtin/bash.js";
import { editTool } from "./builtin/edit.js";
import { globTool } from "./builtin/glob.js";
import { listTool } from "./builtin/list.js";
import { readTool } from "./builtin/read.js";
import { writeTool } from "./builtin/write.js";

export { bashTool, runShellCommand } from "./builtin/bash.js";
export { editTool } from "./builtin/edit.js";
export { globTool } from "./builtin/glob.js";
export { listTool } from "./builtin/list.js";
export { readTool } from "./builtin/read.js";
export { writeTool } from "./builtin/write.js";
export { ToolRegistry } from "./registry.js";
export { inspectBashCommand, touchesProtectedSafetyPath } from "./bash-guard.js";
export {
  classifyBashCommand,
  splitCommandSegments,
  type CommandClass,
  type CommandClassification,
} from "./bash-classify.js";
export {
  bashDescription,
  findPosixShell,
  platformShell,
  posixSyntaxHint,
  stripQuoted,
  unsupportedPosixSyntax,
  type PlatformShell,
} from "./shell.js";
export {
  assertToolWritablePath,
  isProtectedSafetyTarget,
  resolveToolPath,
  resolveWorkspacePath,
  toDisplayPath,
  normalizeWorkspace,
  isInside,
} from "./path.js";

export function createDefaultRegistry(options: { maxOutputChars?: number } = {}): ToolRegistry {
  const registry = new ToolRegistry(options);
  return registry
    .register(readTool)
    .register(writeTool)
    .register(editTool)
    .register(listTool)
    .register(globTool)
    .register(bashTool);
}
