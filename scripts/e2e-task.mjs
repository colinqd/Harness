#!/usr/bin/env node
/**
 * End-to-end task test: prove harness can do real work, not just read a README.
 *
 *   node scripts/e2e-task.mjs            # scripted mock provider, offline, CI-safe
 *   node scripts/e2e-task.mjs --real     # real model from OPENAI_* (prints real cost)
 *
 * Flow: build a tiny git repo whose test fails → a thread fixes it with
 * read/edit/bash → the gate approves and fast-forwards the branch → assert the
 * merged tree is clean and green.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { explainProviderFailure, modelFromArgv, providerForE2E, providerLine } from "./lib/e2e-provider.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const real = process.argv.includes("--real");
const dir = mkdtempSync(join(tmpdir(), "harness-e2e-task-"));
const steps = [];
const fail = (message) => {
  steps.push(`FAILED ${message}`);
  throw new Error(message);
};
const say = (message) => {
  steps.push(message);
  process.stdout.write(`${message}\n`);
};

const gitConfig = join(dir, "gitconfig");
writeFileSync(
  gitConfig,
  ["[user]", "\tname = e2e-task", "\temail = e2e@example.com", "[init]", "\tdefaultBranch = main", "[advice]", "\tdetachedHead = false", ""].join("\n"),
);
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();

function runTests(cwd) {
  const command = "npm test --silent";
  const result =
    process.platform === "win32"
      ? spawnSync("cmd.exe", ["/d", "/s", "/c", command], { cwd, encoding: "utf8", env: { ...process.env, ...gitEnv, NO_COLOR: "1" } })
      : spawnSync("npm", ["test", "--silent"], { cwd, encoding: "utf8", env: { ...process.env, ...gitEnv, NO_COLOR: "1" } });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  return { ok: result.status === 0, code: result.status, output };
}

try {
  // 0. this script imports @harness/core from dist, so dist must match src -----
  // A stale dist is not a harness bug but it looks exactly like one (an old
  // runtime that never creates a worktree), so build first and say so.
  ensureBuild();
  const {
    Agent,
    ChangeGate,
    LocalGateRemote,
    MockProvider,
    PermissionEngine,
    SessionStore,
    ThreadRuntime,
    costOf,
    createDefaultRegistry,
    createSafetyPolicy,
    formatCost,
    loadPricing,
  } = await import("@harness/core");

  // 1. a minimal repo whose test fails on purpose -----------------------------
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "tests"), { recursive: true });
  writeFileSync(
    join(dir, "src", "sum.ts"),
    ["export function sum(a: number, b: number): number {", "  return a - b;", "}", ""].join("\n"),
  );
  writeFileSync(
    join(dir, "tests", "sum.test.ts"),
    [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { sum } from "../src/sum.ts";',
      "",
      'test("sum adds two numbers", () => {',
      "  assert.equal(sum(2, 3), 5);",
      "});",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: "e2e-task",
        private: true,
        scripts: { test: "node --experimental-strip-types --test tests/sum.test.ts" },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(dir, ".gitignore"), ".harness/" + "\n");
  git(dir, "init", "-q");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "base: sum() subtracts");

  const red = runTests(dir);
  if (red.ok) fail("the baseline test passed; the bug was not committed");
  say(`[1/6] baseline is red: npm test exit ${red.code} (${firstFailure(red.output)})`);

  // 2. provider through the same factory as the CLI sees -----------------------
  const setup = await providerForE2E({ real, model: modelFromArgv(process.argv), workspace: dir });
  const config = { ...setup.config, safety: { mode: "permissive", source: "cli" } };
  const provider = real ? setup.provider : new MockProvider({ turns: scriptedFix("npm test") });
  say(providerLine(setup, real));
  say(`workspace: ${dir}`);

  // 3. a thread fixes it: read the test, read the source, edit, run the tests --
  const runtime = new ThreadRuntime({ workspaceRoot: dir });
  const sessions = new SessionStore(config.sessionDir);
  let agentSession;

  const thread = runtime.createThread({
    title: "fix the failing sum test",
    task: {
      goal: "Make `npm test` pass without changing the test.",
      completionCriteria: ["`npm test` exits 0 and src/sum.ts returns a + b"],
    },
    model: provider.model,
    runner: async (run, _task, signal) => {
      // The agent must see the thread's own workspace (a worktree), not the repo root.
      const threadConfig = { ...config, workspace: run.workspace, sessionDir: config.sessionDir };
      agentSession = sessions.create({
        workspace: run.workspace,
        provider: provider.id,
        model: provider.model,
        safetyMode: threadConfig.safety.mode,
        safetySource: threadConfig.safety.source,
      });
      const agent = new Agent({
        config: threadConfig,
        provider,
        tools: createDefaultRegistry({ maxOutputChars: threadConfig.toolOutputLimit }),
        permissions: new PermissionEngine({ policy: createSafetyPolicy({ mode: "permissive" }) }),
        session: agentSession,
      });
      const turn = await agent.runTurn(
        [
          "The test tests/sum.test.ts fails. Read it, read src/sum.ts, fix the source with edit,",
          "then run `npm test` and report one line.",
        ].join(" "),
        { ...(signal ? { signal } : {}) },
      );
      return { conclusion: turn.text.trim() || `(agent ended: ${turn.reason})`, artifacts: [] };
    },
  });
  await runtime.whenIdle();
  const status = runtime.getStatus(thread.id);
  say(
    `[2/6] thread ${thread.id} finished: status=${status.status} workspace=${status.workspace} (${thread.workspaceKind})`,
  );
  const fallback = runtime.getThread(thread.id).events.find((event) => event.type === "workspace_fallback");
  if (thread.workspaceKind !== "worktree") {
    fail(
      fallback
        ? `the thread workspace fell back to an empty directory: ${fallback.reason}`
        : `the thread workspace is a ${thread.workspaceKind}, not a git worktree (no fallback reason recorded)`,
    );
  }

  const session = agentSession ?? sessions.create({ workspace: dir, provider: provider.id, model: provider.model });
  const toolResults = session.events.filter((event) => event.type === "tool_result");
  const toolNames = toolResults.map((event) => `${event.name}${event.ok ? "" : "(failed)"}`);
  const succeeded = new Set(toolResults.filter((event) => event.ok).map((event) => event.name));
  for (const required of ["read", "edit", "bash"]) {
    if (!succeeded.has(required)) {
      fail(`the agent never completed a ${required} call; tool calls were [${toolNames.join(", ")}]`);
    }
  }
  say(`[3/6] agent used: ${toolNames.join(" → ")}`);

  // 4. the fix is real: source changed and the suite is green -----------------
  const fixed = readFileSync(join(thread.workspace, "src", "sum.ts"), "utf8");
  if (!fixed.includes("return a + b;")) fail(`src/sum.ts was not fixed:\n${fixed}`);
  const green = runTests(thread.workspace);
  if (!green.ok) fail(`tests still fail after the fix (exit ${green.code}):\n${tail(green.output)}`);
  say(`[4/6] tests are green in the thread workspace (npm test exit 0)`);

  // 5. commit in the thread worktree, then gate approve + fast-forward merge --
  git(thread.workspace, "add", "-A");
  git(thread.workspace, "commit", "-qm", "fix: sum() should add");
  const branch = git(thread.workspace, "rev-parse", "--abbrev-ref", "HEAD");
  const sha = git(thread.workspace, "rev-parse", "HEAD");

  const gateSession = new SessionStore(config.sessionDir).create({
    workspace: dir,
    provider: provider.id,
    model: provider.model,
  });
  const gate = new ChangeGate({
    remote: new LocalGateRemote({
      workspace: dir,
      // The candidate lives in the thread worktree, so the gate check runs the suite there
      // (a pre-merge check on the base branch would test the code that does not have the fix).
      checks: [{ name: "e2e-suite", command: `node --experimental-strip-types --test "${join(thread.workspace, "tests", "sum.test.ts")}"` }],
    }),
    session: gateSession,
  });
  await gate.approve({ branch, sha, approver: "e2e-task", ttlSeconds: 900 });
  const checks = await gate.check({ branch, base: "main" });
  const checkLine = checks.results.map((check) => `${check.name}=${check.ok ? "ok" : "failed"}`).join(", ");
  if (checks.results.some((check) => !check.ok)) fail(`gate checks failed: ${checkLine}`);
  const merged = await gate.merge({ branch, base: "main" });
  say(`[5/6] gate approved ${sha.slice(0, 7)} → fast-forward merged ${branch} into main (${merged.sha.slice(0, 7)}); checks: ${checkLine}`);

  // 6. after the merge the checkout is clean and green ------------------------
  // The local gate fast-forwards the ref; the working tree follows with a checkout.
  git(dir, "checkout", "-q", "main", "--", ".");
  const dirty = git(dir, "status", "--porcelain");
  if (dirty !== "") fail(`working tree is dirty after the merge:\n${dirty}`);
  const mergedResult = runTests(dir);
  if (!mergedResult.ok) fail(`tests fail on main after the merge:\n${tail(mergedResult.output)}`);
  say(`[6/6] main is clean and green after the merge (git status empty, npm test exit 0)`);

  const pricing = loadPricing(dir);
  const cost = costOf(session.usage(), provider.model, pricing);
  say(`cost: ${formatCost(cost)}`);
  if (cost.tokens === 0) fail("the session recorded no token usage");
  if (real && cost.dollars === undefined) {
    say(`cost: no price for ${provider.model}; add it to .harness/pricing.json to see dollars`);
  }

  // Multi-turn: a follow-up must reach the model as this turn's question, end with
  // its own report, and leave the thread idle. This is the shape that broke:
  // `thread send` re-ran the original task and left the thread stuck in working.
  const cli = join(repoRoot, "packages", "cli", "dist", "index.js");
  if (!existsSync(cli)) fail(`cli bundle missing: ${cli} (run pnpm build)`);
  const cliEnv = { ...process.env, ...(real ? {} : { HARNESS_FORCE_MOCK: "1" }) };
  const runCli = (args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: dir, env: cliEnv, encoding: "utf8" });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    if (result.status !== 0) fail(`harness ${args[0]} ${args[1] ?? ""} exited ${result.status}:\n${tail(output)}`);
    return output;
  };
  const first = runCli(["thread", "new", "Reply with exactly: ALPHA", "--cwd", dir]);
  const multiId = /thread\s+(th-\S+)/.exec(first)?.[1];
  if (!multiId) fail(`thread new printed no thread id:\n${tail(first)}`);
  const followUp = real ? "In one line: what does README.md say?" : "read README.md";
  runCli(["thread", "send", multiId, followUp, "--cwd", dir]);

  const multiThread = runtime.getThread(multiId);
  const reports = multiThread.events.filter((event) => event.type === "report");
  if (reports.length !== 2) fail(`the follow-up did not produce its own report (reports: ${reports.length})`);
  if (runtime.getStatus(multiId).status !== "idle") {
    fail(`the thread did not come to rest after the follow-up: ${runtime.getStatus(multiId).status}`);
  }
  const usages = multiThread.events.filter((event) => event.type === "provider_usage");
  if (usages.length !== 2) fail(`expected one provider_usage per turn, saw ${usages.length}`);
  const second = reports[1];
  if (second?.type !== "report") fail("second report missing");
  if (!real && !second.report.conclusion.toLowerCase().includes("readme")) {
    fail(`the follow-up was not answered (mock should have read the file): ${second.report.conclusion}`);
  }
  say(
    `[multi-turn] ${multiId}: 2 reports, status idle, second turn ${usages[1].usage.inputTokens} in vs ${usages[0].usage.inputTokens} in — ` +
      `"${second.report.conclusion.split("\n")[0].slice(0, 80)}"`,
  );

  say("e2e task ok");
  process.exitCode = 0;
} catch (error) {
  process.stderr.write(`\ne2e task failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  if (!process.env.HARNESS_E2E_KEEP) rmSync(dir, { recursive: true, force: true });
  else process.stdout.write(`kept workspace: ${dir}\n`);
}

/** Build the workspace packages so `@harness/core` resolves to current code, not a stale dist. */
function ensureBuild() {
  const tsc = join(repoRoot, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(tsc)) fail("typescript is not installed; run `pnpm install` first");
  const stale = distIsStale();
  const result = spawnSync(process.execPath, [tsc, "-b"], { cwd: repoRoot, encoding: "utf8", timeout: 300_000 });
  if (result.status !== 0) {
    fail(`tsc -b failed (exit ${result.status}):\n${tail(`${result.stdout ?? ""}${result.stderr ?? ""}`)}`);
  }
  say(`[0/6] packages built (${stale ? "dist was stale, rebuilt from src" : "dist was already current"})`);
}

function distIsStale() {
  for (const pkg of readdirSync(join(repoRoot, "packages"))) {
    const srcRoot = join(repoRoot, "packages", pkg, "src");
    const distRoot = join(repoRoot, "packages", pkg, "dist");
    for (const entry of readdirSync(srcRoot, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
      const source = join(entry.parentPath ?? entry.path, entry.name);
      const output = join(distRoot, relative(srcRoot, source).replace(/.ts$/, ".js"));
      if (!existsSync(output)) return true;
      if (statSync(output).mtimeMs < statSync(source).mtimeMs) return true;
    }
  }
  return false;
}

/** The mock model's plan: inspect the test, inspect the source, fix it, run the suite. */
function scriptedFix(testCommand) {
  const text = (value) => ({ message: { role: "assistant", content: [{ type: "text", text: value }] } });
  const call = (id, name, input) => ({ message: { role: "assistant", content: [{ type: "tool_call", id, name, input }] } });
  return [
    call("e2e-read-test", "read", { path: "tests/sum.test.ts" }),
    call("e2e-read-src", "read", { path: "src/sum.ts" }),
    call("e2e-edit", "edit", { path: "src/sum.ts", old_string: "return a - b;", new_string: "return a + b;" }),
    call("e2e-bash", "bash", { command: `${testCommand} 2>&1 | tail -20`, timeout_ms: 120_000 }),
    text("src/sum.ts now returns a + b and the tests pass."),
  ];
}

function firstFailure(output) {
  const line = output
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => value.startsWith("error:") || value.includes("!=="));
  return line ?? "assertion failed";
}

function tail(output, lines = 12) {
  return output.split(/\r?\n/).slice(-lines).join("\n");
}
