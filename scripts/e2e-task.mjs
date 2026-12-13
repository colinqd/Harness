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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Agent,
  ChangeGate,
  LocalGateRemote,
  MockProvider,
  OpenAIProvider,
  PermissionEngine,
  SessionStore,
  ThreadRuntime,
  costOf,
  createDefaultRegistry,
  createSafetyPolicy,
  formatCost,
  loadConfig,
  loadPricing,
  resolveModel,
} from "@harness/core";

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

  // 2. provider: scripted mock (default) or the real gateway ------------------
  const config = loadConfig({
    workspace: dir,
    sessionDir: join(dir, ".harness", "sessions"),
    safety: { mode: "permissive" },
  });
  let provider;
  let providerLine;
  if (real) {
    if (!config.apiKey) fail("--real needs OPENAI_API_KEY");
    const resolved = await resolveModel({
      ...(process.env.MODEL ? { envModel: process.env.MODEL } : {}),
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
    });
    provider = new OpenAIProvider({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      model: resolved.model,
      timeoutMs: config.timeoutMs,
      stream: config.stream,
    });
    providerLine = `provider: openai (${resolved.model}, ${resolved.source})`;
  } else {
    provider = new MockProvider({ turns: scriptedFix("npm test") });
    providerLine = "provider: mock (scripted read → read → edit → bash → done)";
  }
  say(providerLine);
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

  const session = agentSession ?? sessions.create({ workspace: dir, provider: provider.id, model: provider.model });
  const toolNames = session.events
    .filter((event) => event.type === "tool_result")
    .map((event) => `${event.name}${event.ok ? "" : "(failed)"}`);
  for (const required of ["read", "edit", "bash"]) {
    if (!toolNames.some((name) => name.startsWith(required))) {
      fail(`the agent never called ${required}; tool calls were [${toolNames.join(", ")}]`);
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
  gate.approve({ branch, sha, approver: "e2e-task", ttlSeconds: 900 });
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

  say("e2e task ok");
  process.exitCode = 0;
} catch (error) {
  process.stderr.write(`\ne2e task failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  if (!process.env.HARNESS_E2E_KEEP) rmSync(dir, { recursive: true, force: true });
  else process.stdout.write(`kept workspace: ${dir}\n`);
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
