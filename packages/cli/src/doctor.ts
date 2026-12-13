import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  formatPrice,
  listRemoteModels,
  loadConfig,
  loadPricing,
  pidAlive,
  readDaemonLock,
} from "@harness/core";
import { EXIT, hasJsonFlag, writeJsonLine } from "./exit.js";

export const DOCTOR_USAGE = [
  "usage: harness doctor [--json] [--cwd <dir>] [--model <id>]",
  "",
  "  Checks this machine and prints one line per item: ok / warn / fail plus what",
  "  to do about it. Nothing is changed outside .harness and a temp directory.",
  "",
  "  exit codes: 0 nothing failed (warnings are fine) · 3 something must be fixed",
  "",
].join("\n");

export type DoctorStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  name: string;
  status: DoctorStatus;
  detail: string;
  hint?: string;
}

export interface DoctorDeps {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  nodeVersion?: string;
  /** Test seam: the git runner. Defaults to a real `git` process. */
  runGit?: (args: string[], cwd: string) => { ok: boolean; output: string };
  /** Test seam: skips the temp-repository worktree probe when false. */
  probeWorktree?: boolean;
  /** Model to prove with a real 1-token completion instead of listing /models. */
  model?: string;
}

const MIN_NODE = [22, 12] as const;

export async function runDoctorCommand(argv: string[], deps: DoctorDeps = {}): Promise<number> {
  const json = hasJsonFlag(argv);
  let cwd = deps.cwd ?? process.cwd();
  let model = deps.model ?? (deps.env ?? process.env).MODEL;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--json") continue;
    if (token === "--help" || token === "-h") {
      process.stdout.write(DOCTOR_USAGE);
      return EXIT.ok;
    }
    if (token === "--cwd" || token.startsWith("--cwd=")) {
      const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : argv[(index += 1)];
      if (!value) {
        process.stderr.write(`error: --cwd requires a path\n\n${DOCTOR_USAGE}`);
        return EXIT.usage;
      }
      cwd = value;
      continue;
    }
    if (token === "--model" || token.startsWith("--model=")) {
      const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : argv[(index += 1)];
      if (!value) {
        process.stderr.write(`error: --model requires a model id\n\n${DOCTOR_USAGE}`);
        return EXIT.usage;
      }
      model = value;
      continue;
    }
    process.stderr.write(`error: unknown option ${token}\n\n${DOCTOR_USAGE}`);
    return EXIT.usage;
  }

  const checks = await diagnose({ ...deps, cwd, ...(model ? { model } : {}) });
  const summary = {
    ok: checks.filter((check) => check.status === "ok").length,
    warn: checks.filter((check) => check.status === "warn").length,
    fail: checks.filter((check) => check.status === "fail").length,
  };
  const failed = summary.fail > 0;
  const exitCode = failed ? EXIT.environment : EXIT.ok;

  if (json) {
    writeJsonLine({ checks, summary, exitCode });
    return exitCode;
  }

  const width = Math.max(...checks.map((check) => check.name.length));
  for (const check of checks) {
    process.stdout.write(`${check.status.padEnd(4)}  ${check.name.padEnd(width)}  ${check.detail}\n`);
    if (check.hint) process.stdout.write(`${" ".repeat(6)}${" ".repeat(width)}  → ${check.hint}\n`);
  }
  process.stdout.write(
    `\n${summary.ok} ok · ${summary.warn} warn · ${summary.fail} fail — ${failed ? "fix the failures above" : "nothing blocking"}\n`,
  );
  return exitCode;
}

export async function diagnose(deps: DoctorDeps = {}): Promise<DoctorCheck[]> {
  const env = deps.env ?? process.env;
  const workspace = resolve(deps.cwd ?? process.cwd());
  const run = deps.runGit ?? defaultGit;
  const checks: DoctorCheck[] = [];

  checks.push(checkNode(deps.nodeVersion ?? process.versions.node));
  checks.push(checkGit(run, workspace));
  checks.push(checkKey(env));
  checks.push(await checkGateway(env, deps.fetchImpl, deps.model, workspace));
  checks.push(checkPrice(env, workspace, deps.model));
  checks.push(checkDaemon(workspace));
  checks.push(checkWorktree(run, deps.probeWorktree ?? true));
  checks.push(checkWritable(workspace));
  return checks;
}

function checkNode(version: string): DoctorCheck {
  const parts = version.split(".").map((part) => Number(part.replace(/[^0-9].*$/, "")));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const ok = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
  return {
    name: "node",
    status: ok ? "ok" : "fail",
    detail: `v${version} (needs >= ${MIN_NODE[0]}.${MIN_NODE[1]})`,
    ...(ok ? {} : { hint: "install Node 22.12+ (nvm install 22) and re-run" }),
  };
}

function checkGit(run: DoctorDeps["runGit"], workspace: string): DoctorCheck {
  const runner = run ?? defaultGit;
  const version = runner(["--version"], workspace);
  if (!version.ok) {
    return {
      name: "git",
      status: "fail",
      detail: version.output.trim() || "git is not runnable",
      hint: "install git and make sure it is on PATH",
    };
  }
  const inside = runner(["rev-parse", "--show-toplevel"], workspace);
  if (!inside.ok) {
    return {
      name: "git",
      status: "warn",
      detail: `${version.output.trim()}; ${workspace} is not a git repository`,
      hint: "new threads get an empty directory here; run doctor inside a checkout or pass --workspace <dir>",
    };
  }
  return {
    name: "git",
    status: "ok",
    detail: `${version.output.trim()}; inside ${inside.output.trim()}`,
  };
}

function checkKey(env: NodeJS.ProcessEnv): DoctorCheck {
  const key = env.OPENAI_API_KEY;
  if (key === undefined || key.trim() === "") {
    return {
      name: "api-key",
      status: "warn",
      detail: "OPENAI_API_KEY is not set; every command falls back to the mock provider",
      hint: "export OPENAI_API_KEY=sk-... (optional OPENAI_BASE_URL=https://your-gateway/v1) for real runs",
    };
  }
  return { name: "api-key", status: "ok", detail: "OPENAI_API_KEY is set" };
}

async function checkGateway(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch | undefined,
  explicitModel: string | undefined,
  workspace: string,
): Promise<DoctorCheck> {
  const key = env.OPENAI_API_KEY;
  if (key === undefined || key.trim() === "") {
    return { name: "gateway", status: "warn", detail: "skipped: no key to test with" };
  }
  if (env.HARNESS_FORCE_MOCK === "1") {
    return { name: "gateway", status: "warn", detail: "skipped: HARNESS_FORCE_MOCK=1 never goes online" };
  }
  const baseUrl = (env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, "");
  const model = explicitModel?.trim();

  // With a model, prove the thing that matters: one real (1-token) completion.
  if (model) {
    const probe = await probeChat(baseUrl, key, model, fetchImpl);
    if (probe.kind === "network") {
      return {
        name: "gateway",
        status: "fail",
        detail: `cannot reach ${baseUrl}: ${probe.message}`,
        hint: "check OPENAI_BASE_URL and the network; nothing else can be verified without a reachable gateway",
      };
    }
    if (probe.status === 401 || probe.status === 403) {
      if (denialKind(probe.message) === "account") {
        return {
          name: "gateway",
          status: "fail",
          detail: `${baseUrl} refused ${model}: 账号分组或额度不足（HTTP ${probe.status}）`,
          hint: "检查网关侧账号：分组权限、额度/余额；恢复后重跑 doctor（换令牌或分组也能解决）",
        };
      }
      return {
        name: "gateway",
        status: "fail",
        detail: `${baseUrl} refused a 1-token completion for ${model} (HTTP ${probe.status})`,
        hint: `run \`harness models\` to see which ids this token may use, then pass --model <id> (or MODEL=…)`,
      };
    }
    if (probe.status < 200 || probe.status >= 300) {
      return {
        name: "gateway",
        status: "fail",
        detail: `${model} answered HTTP ${probe.status}: ${probe.message}`,
        hint: "a reachable gateway that cannot complete a request will fail every run",
      };
    }
    return {
      name: "gateway",
      status: "ok",
      detail: `${baseUrl} completed a 1-token request for ${model}`,
    };
  }

  let models: string[];
  try {
    models = await listRemoteModels({
      apiKey: key,
      baseUrl,
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "model_forbidden" || code === "model_list_empty") {
      const message = error instanceof Error ? error.message : String(error);
      if (denialKind(message) === "account") {
        return {
          name: "gateway",
          status: "fail",
          detail: `模型列表不可用：账号分组或额度不足${httpNote(probeStatus(error))}`,
          hint: "检查网关侧账号：分组权限、额度/余额；恢复后重跑 doctor（换令牌或分组也能解决）",
        };
      }
      return {
        name: "gateway",
        status: "warn",
        detail: `模型列表不可用：${baseUrl} 拒绝或没有返回模型${httpNote(probeStatus(error))}`,
        hint: "令牌可能仍能对话，但列不出模型：用 --model <id> 指定已知模型，或先跑 harness models",
      };
    }
    if (code === "model_list_failed") {
      const status = probeStatus(error);
      if (status === 401 || status === 403) {
        if (denialKind(error instanceof Error ? error.message : String(error)) === "account") {
          return {
            name: "gateway",
            status: "fail",
            detail: `模型列表不可用：账号分组或额度不足（HTTP ${status}）`,
            hint: "检查网关侧账号：分组权限、额度/余额；恢复后重跑 doctor（换令牌或分组也能解决）",
          };
        }
        return {
          name: "gateway",
          status: "warn",
          detail: `模型列表不可用：${baseUrl} 拒绝列出模型（HTTP ${status}）`,
          hint: "令牌可能仍能对话：用 --model <id> 指定已知模型，或跑 harness models 看权限分组",
        };
      }
      return {
        name: "gateway",
        status: "fail",
        detail: `${baseUrl} 拒绝了模型列表请求${httpNote(status)}`,
        hint: "a reachable gateway should answer /models; check the base URL and the token",
      };
    }
    return {
      name: "gateway",
      status: "fail",
      detail: `cannot reach ${baseUrl}: ${error instanceof Error ? error.message : String(error)}`,
      hint: "check OPENAI_BASE_URL and the network; nothing else can be verified without a reachable gateway",
    };
  }

  const pricing = loadPricing(workspace);
  const priced = models.filter((id) => pricing.priceFor(id) !== undefined).length;
  return {
    name: "gateway",
    status: "ok",
    detail:
      `${baseUrl} listed ${models.length} model(s); ${priced} of them have a price entry` +
      (priced === models.length
        ? ""
        : ` (${models.length - priced} would show \"unknown\" cost — add them to .harness/pricing.json)`),
  };
}

/**
 * `无权访问 deepseek日卡 分组` is an account/quota problem: no model will work, no
 * matter which id you pass. A plain 403 is a permission fact about /models only.
 */
function denialKind(text: string): "account" | "permission" {
  return /分组|额度|欠费|余额|quota|balance|insufficient|group/i.test(text)
    ? "account"
    : "permission";
}

/** A 403 on /models is a permission fact, not a broken network, so the caller decides. */
/**
 * "（HTTP 403）" only when we actually know the status: a reachable gateway that
 * returns no models has no status code to quote, and "HTTP ?" reads like a bug.
 */
function httpNote(status: number | undefined): string {
  return status === undefined ? "" : `（HTTP ${status}）`;
}

function probeStatus(error: unknown): number | undefined {
  const message = error instanceof Error ? error.message : String(error);
  const match = /HTTP (\d{3})/.exec(message);
  return match ? Number(match[1]) : undefined;
}

interface ChatProbe {
  kind: "response" | "network";
  status: number;
  message: string;
}

async function probeChat(
  baseUrl: string,
  apiKey: string,
  model: string,
  fetchImpl: typeof fetch | undefined,
): Promise<ChatProbe> {
  const impl = fetchImpl ?? globalThis.fetch;
  try {
    const response = await impl(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
        stream: false,
      }),
    });
    const text = await response.text();
    return { kind: "response", status: response.status, message: oneLine(text).slice(0, 200) };
  } catch (error) {
    return { kind: "network", status: 0, message: error instanceof Error ? error.message : String(error) };
  }
}

/** Error bodies are multi-line JSON soup; doctor lines stay one line. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function checkPrice(env: NodeJS.ProcessEnv, workspace: string, model?: string): DoctorCheck {
  const config = loadConfig({ workspace, ...(model ? { model } : {}) }, env);
  const pricing = loadPricing(workspace);
  const price = pricing.priceFor(config.model);
  if (!price) {
    return {
      name: "model-price",
      status: "warn",
      detail: `${config.model} has no price entry; costs show "unknown" instead of a number`,
      hint: `add ${config.model} to .harness/pricing.json (models or aliases), or pass --model with a priced id`,
    };
  }
  return { name: "model-price", status: "ok", detail: `${config.model} → ${formatPrice(price)}` };
}

function checkDaemon(workspace: string): DoctorCheck {
  const lockPath = join(workspace, ".harness", "automations.pid");
  if (!existsSync(lockPath)) {
    return { name: "daemon", status: "ok", detail: "no lock: the automation daemon is not running" };
  }
  const lock = readDaemonLock(lockPath);
  if (!lock) {
    return {
      name: "daemon",
      status: "warn",
      detail: `unreadable lock at ${lockPath}`,
      hint: "start it again with `harness auto daemon --once` or delete the lock file",
    };
  }
  if (!pidAlive(lock.pid)) {
    return {
      name: "daemon",
      status: "warn",
      detail: `stale lock: pid ${lock.pid} (started ${lock.startedAt}) is gone`,
      hint: "start the daemon again (harness auto daemon) — it clears stale locks itself",
    };
  }
  return { name: "daemon", status: "ok", detail: `running: pid ${lock.pid} since ${lock.startedAt}` };
}

function checkWorktree(run: DoctorDeps["runGit"], enabled: boolean): DoctorCheck {
  if (!enabled) return { name: "worktree", status: "warn", detail: "skipped by the caller" };
  const runner = run ?? defaultGit;
  const root = mkdtempSync(join(tmpdir(), "harness-doctor-"));
  try {
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["config", "user.name", "harness-doctor"],
      ["config", "user.email", "doctor@example.com"],
      ["config", "core.autocrlf", "false"],
    ]) {
      const result = runner(args, root);
      if (!result.ok) {
        return {
          name: "worktree",
          status: "fail",
          detail: `git ${args[0]} failed: ${result.output.trim()}`,
          hint: "git is present but cannot initialise a repository in the temp directory",
        };
      }
    }
    writeFileSync(join(root, "a.txt"), "a\n");
    const added = runner(["add", "."], root);
    if (!added.ok) {
      return { name: "worktree", status: "fail", detail: added.output.trim(), hint: "git add failed in the temp repo" };
    }
    const committed = runner(["commit", "-qm", "base"], root);
    if (!committed.ok) {
      return {
        name: "worktree",
        status: "fail",
        detail: committed.output.trim(),
        hint: "git commit failed in the temp repo; check user.name/user.email",
      };
    }
    const path = join(root, "wt");
    const created = runner(["worktree", "add", "-b", "doctor-check", path, "HEAD"], root);
    if (!created.ok) {
      return {
        name: "worktree",
        status: "fail",
        detail: created.output.trim() || "git worktree add failed",
        hint: "without worktrees a thread gets an empty directory; fix git or pass --workspace <dir>",
      };
    }
    runner(["worktree", "remove", "--force", path], root);
    return { name: "worktree", status: "ok", detail: "git worktree add/remove works in a temp repository" };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function checkWritable(workspace: string): DoctorCheck {
  const dir = join(workspace, ".harness");
  const probe = join(dir, ".doctor-probe");
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(probe, "probe\n");
    unlinkSync(probe);
    return { name: "harness-dir", status: "ok", detail: `${dir} is writable` };
  } catch (error) {
    return {
      name: "harness-dir",
      status: "fail",
      detail: `${dir}: ${error instanceof Error ? error.message : String(error)}`,
      hint: "threads, sessions and memory live under .harness; fix permissions or point --cwd elsewhere",
    };
  }
}

function defaultGit(args: string[], cwd: string): { ok: boolean; output: string } {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return { ok: result.status === 0, output };
}
