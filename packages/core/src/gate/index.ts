export {
  type GateApproval,
  type GateApproveInput,
  type GateCheck,
  type GateCheckResult,
  type GateCheckSummary,
  type GateMergeInput,
  type GateMergeResult,
  type GateMergedRecord,
  type GateOpenResult,
  type GateRemote,
} from "./types.js";
export { ChangeGate, type ChangeGateOptions } from "./gate.js";
export { LocalGateRemote, type LocalGateOptions } from "./local.js";
export {
  GitHubGateRemote,
  detectGitHubRepo,
  parseList,
  repoFromRemoteUrl,
  type GitHubGateOptions,
  type GitHubMergeMethod,
} from "./github.js";
