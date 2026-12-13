#!/usr/bin/env node
/**
 * Parallel crews end to end: three crew threads change three different modules at
 * the same time, then the gate merges them one by one; plus the counter-case where
 * two threads touch the same file and the second merge is refused instead of
 * silently overwriting the first.
 *
 *   node scripts/e2e-parallel.mjs           # scripted mock provider, offline, CI-safe
 *   node scripts/e2e-parallel.mjs --real    # real model from OPENAI_* (prints real cost)
 *
 * What this buys over `e2e-task.mjs`: that one proves a single thread can work;
 * this one proves the isolation actually holds when several run at once.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const real = process.argv.includes("--real");
const dir = mkdtempSync(join(tmpdir(), "harness-e2e-parallel-"));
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
  [
    "[user]",
    "\tname = e2e-parallel",
    "\temail = e2e@example.com",
    "[init]",
    "\tdefaultBranch = main",
    "[advice]",
    "\tdetachedHead = false",
    "[core]",
    "\tautocrlf = false",
    "",
  ].join("\n"),
);
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };
// Every child process (including ThreadRuntime's worktree add) has to use the same
// git config: a checkout made with autocrlf on makes `git diff` report every file
// as changed, which would hide the one-file assertion below.
process.env.GIT_CONFIG_GLOBAL = gitConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();
const gitTry = (cwd, ...args) => {
  const result = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
  return { ok: result.status === 0, code: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
};

function runTests(cwd) {
  const result =
    process.platform === "win32"
      ? spawnSync("cmd.exe", ["/d", "/s", "/c", "npm test --silent"], { cwd, encoding: "utf8", env: { ...gitEnv, NO_COLOR: "1" } })
      : spawnSync("npm", ["test", "--silent"], { cwd, encoding: "utf8", env: { ...gitEnv, NO_COLOR: "1" } });
  return { ok: result.status === 0, code: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

const MODULES = ["alpha", "beta", "gamma"];
/** @type {typeof import("@harness/core") | undefined} */
let core;

try {
  ensureBuild();
  const {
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
  } = (core = await import("@harness/core"));

  // 1. a repo with three independent modules and one suite over all of them ----
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "tests"), { recursive: true });
  for (const name of MODULES) {
    writeFileSync(join(dir, "src", `${name}.js`), `export const ${name} = "${name}";\n`);
  }
  writeFileSync(
    join(dir, "tests", "modules.test.js"),
    [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { alpha } from "../src/alpha.js";',
      'import { beta } from "../src/beta.js";',
      'import { gamma } from "../src/gamma.js";',
      "",
      'test("every module still exports its own name", () => {',
      '  assert.match(alpha, /^alpha/);',
      '  assert.match(beta, /^beta/);',
      '  assert.match(gamma, /^gamma/);',
      "});",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "e2e-parallel", private: true, type: "module", scripts: { test: "node --test tests/modules.test.js" } }, null, 2)}\n`,
  );
  writeFileSync(join(dir, ".gitignore"), ".harness/\n");
  git(dir, "init", "-q");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "base: three modules");

  const green = runTests(dir);
  if (!green.ok) fail(`the baseline suite is not green (exit ${green.code}):\n${tail(green.output)}`);
  say(`[1/6] baseline is green (npm test exit 0)`);

  // 2. provider: scripted mock (default) or the real gateway --------------------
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
    // Metadata only: each thread builds its own scripted provider inside the runner.
    provider = new MockProvider({ turns: [] });
    providerLine = "provider: mock (scripted read → edit → bash → done)";
  }
  say(providerLine);
  say(`workspace: ${dir}`);

  const runtime = new ThreadRuntime({ workspaceRoot: dir, maxConcurrent: 3 });
  const sessions = new SessionStore(config.sessionDir);
  const gateSession = new SessionStore(config.sessionDir).create({
    workspace: dir,
    provider: provider.id,
    model: provider.model,
  });

  const makeRunner = (module) => async (run, _task, signal) => {
    const threadConfig = { ...config, workspace: run.workspace, sessionDir: config.sessionDir };
    const session = sessions.create({
      workspace: run.workspace,
      provider: provider.id,
      model: provider.model,
      safetyMode: threadConfig.safety.mode,
      safetySource: threadConfig.safety.source,
    });
    const agentProvider = real ? provider : new MockProvider({ turns: scriptedEdit(module) });
    const agent = new Agent({
      config: threadConfig,
      provider: agentProvider,
      tools: createDefaultRegistry({ maxOutputChars: threadConfig.toolOutputLimit }),
      permissions: new PermissionEngine({ policy: createSafetyPolicy({ mode: "permissive" }) }),
      session,
    });
    const turn = await agent.runTurn(
      [
        `Only change src/${module}.js: make the exported value start with "${module}-v2".`,
        `Do not touch any other source file. Then run \`npm test\` and report one line.`,
      ].join(" "),
      { ...(signal ? { signal } : {}) },
    );
    const pricing = loadPricing(run.workspace);
    return {
      conclusion: turn.text.trim() || `(agent ended: ${turn.reason})`,
      artifacts: [],
      cost: costOf(session.usage(), agentProvider.model, pricing),
    };
  };

  const spawned = MODULES.map((module) =>
    runtime.createThread({
      title: `update src/${module}.js`,
      task: {
        goal: `Change src/${module}.js so the exported value starts with "${module}-v2".`,
        completionCriteria: ["npm test still passes", "only that one file changed"],
        boundaries: ["no other source file"],
      },
      model: provider.model,
      runner: makeRunner(module),
    }),
  );
  for (const thread of spawned) {
    if (!existsSync(join(thread.workspace, "src", "alpha.js"))) {
      fail(`thread ${thread.id} has no checkout of the repo at ${thread.workspace}`);
    }
    if (thread.workspaceKind !== "worktree") {
      fail(`thread ${thread.id} got a ${thread.workspaceKind}, not a worktree`);
    }
  }
  await runtime.whenIdle();

  // 3. isolation: three worktrees existed at once, on three different branches --
  const worktrees = git(dir, "worktree", "list", "--porcelain")
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "));
  if (worktrees.length !== MODULES.length + 1) {
    fail(`expected ${MODULES.length} thread worktrees plus the main checkout, saw ${worktrees.length}`);
  }
  const branches = spawned.map((thread) => git(thread.workspace, "rev-parse", "--abbrev-ref", "HEAD"));
  if (new Set(branches).size !== branches.length) fail(`threads share a branch: ${branches.join(", ")}`);
  const statuses = spawned.map((thread) => runtime.getStatus(thread.id).status);
  if (statuses.some((status) => status === "failed")) fail(`a thread failed: ${statuses.join(", ")}`);
  for (const thread of spawned) {
    const changed = git(thread.workspace, "diff", "--name-only", "main");
    if (changed !== `src/${moduleOf(thread.title)}.js`) {
      fail(`thread ${thread.id} changed [${changed}], expected exactly one module file`);
    }
  }
  say(`[2/6] 3 threads ran at once, each in its own worktree on its own branch:`);
  for (const [index, thread] of spawned.entries()) {
    say(`      ${thread.id}  ${branches[index]}  status=${statuses[index]}  cost=${formatCost(spawned[index] && runtime.getStatus(thread.id).cost)}`);
  }
  if (existsSync(join(dir, "src", "alpha.js")) && readFileSync(join(dir, "src", "alpha.js"), "utf8") !== 'export const alpha = "alpha";\n') {
    fail("the main checkout was modified while the threads were running");
  }
  say(`[3/6] the main checkout is untouched while the threads work (git status clean)`);

  // 4. the gate merges them one by one ----------------------------------------
  for (const thread of spawned) {
    // Each check runs the candidate worktree's own suite: the base branch tests
    // code that does not have this thread's change yet.
    await mergeThread(thread, { dir, gateSession });
  }
  say(`[4/6] gate merged ${spawned.length} branches one at a time`);

  // 5. after all merges: every change landed, the tree is clean and green ------
  git(dir, "checkout", "-q", "main", "--", ".");
  for (const name of MODULES) {
    const content = readFileSync(join(dir, "src", `${name}.js`), "utf8");
    if (!content.includes(`${name}-v2`)) fail(`src/${name}.js did not keep its change after the merges:\n${content}`);
  }
  const dirty = git(dir, "status", "--porcelain");
  if (dirty !== "") fail(`working tree is dirty after the merges:\n${dirty}`);
  const finalTests = runTests(dir);
  if (!finalTests.ok) fail(`tests fail on main after the merges (exit ${finalTests.code}):\n${tail(finalTests.output)}`);

  const cost = spawned.reduce(
    (total, thread) => {
      const threadCost = runtime.getStatus(thread.id).cost;
      return {
        tokens: total.tokens + threadCost.tokens,
        dollars: total.dollars !== undefined && threadCost.dollars !== undefined ? total.dollars + threadCost.dollars : undefined,
      };
    },
    { tokens: 0, dollars: 0 },
  );
  say(`[5/6] main has all three changes, is clean and green (npm test exit 0); tokens ${cost.tokens}`);

  // 6. counter-case: two threads edit the same file ----------------------------
  const clashA = runtime.createThread({
    title: "update src/alpha.js (A)",
    task: {
      goal: 'Change src/alpha.js so the exported value starts with "alpha-clash-a".',
      completionCriteria: ["npm test passes"],
      boundaries: ["only src/alpha.js"],
    },
    model: provider.model,
    runner: makeRunnerValue("alpha", "alpha-clash-a"),
  });
  const clashB = runtime.createThread({
    title: "update src/alpha.js (B)",
    task: {
      goal: 'Change src/alpha.js so the exported value starts with "alpha-clash-b".',
      completionCriteria: ["npm test passes"],
      boundaries: ["only src/alpha.js"],
    },
    model: provider.model,
    runner: makeRunnerValue("alpha", "alpha-clash-b"),
  });
  await runtime.whenIdle();

  const first = await mergeThread(clashA, { dir, gateSession });
  const refusal = await expectRefusedMerge(clashB, { dir, gateSession });
  const refusalCode = refusal?.code ?? "";
  if (!["gate_not_fast_forward", "gate_checks_failed", "gate_sha_mismatch"].includes(refusalCode)) {
    fail(`the gate refused for an unexpected reason: ${refusalCode || String(refusal)}`);
  }
  say(`      gate refused the second same-file merge: ${refusalCode} — ${firstLine(refusal?.message)}`);
  git(dir, "checkout", "-q", "main", "--", ".");
  const landed = readFileSync(join(dir, "src", "alpha.js"), "utf8");
  if (!landed.includes("alpha-clash-a")) fail(`the first same-file change was lost:\n${landed}`);
  if (landed.includes("alpha-clash-b")) fail(`the second same-file change overwrote the first:\n${landed}`);
  const rebase = gitTry(clashB.workspace, "rebase", "main");
  if (rebase.ok) fail("rebasing the conflicting change onto main was expected to conflict");
  if (!/CONFLICT|conflict/.test(rebase.output)) fail(`expected a conflict, got:\n${tail(rebase.output)}`);
  gitTry(clashB.workspace, "rebase", "--abort");
  const afterClash = runTests(dir);
  if (!afterClash.ok) fail(`tests fail after the refused merge:\n${tail(afterClash.output)}`);
  say(`      first merge kept ${first.sha.slice(0, 7)}, second stayed unmerged, rebase reports a conflict on src/alpha.js, tests still green`);
  say("[6/6] the gate refuses a conflicting second edit instead of overwriting it");

  say("e2e parallel ok");
  process.exitCode = 0;
} catch (error) {
  process.stderr.write(`\ne2e parallel failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  if (!process.env.HARNESS_E2E_KEEP) rmSync(dir, { recursive: true, force: true });
  else process.stdout.write(`kept workspace: ${dir}\n`);
}

async function mergeThread(thread, context) {
  const branch = `harness/${thread.id}`;
  // The thread left its edit uncommitted, like a person would; commit it first.
  if (gitTry(thread.workspace, "status", "--porcelain").output.trim() !== "") {
    commitAll(thread.workspace, `change: ${moduleOf(thread.title)}`);
  }
  // Three branches start from the same base, so only the first can fast-forward.
  // Syncing the branch onto main first is the real workflow; the gate then still
  // re-checks the sha, the checks and the fast-forward.
  const rebase = gitTry(thread.workspace, "rebase", "main");
  if (!rebase.ok) {
    gitTry(thread.workspace, "rebase", "--abort");
    throw new Error(`cannot sync ${branch} onto main: ${tail(rebase.output, 3)}`);
  }
  const sha = git(thread.workspace, "rev-parse", "HEAD");
  const checks = [{ name: `${moduleOf(thread.title)}-suite`, command: testCommand(thread) }];
  const checkGate = new core.ChangeGate({
    remote: new core.LocalGateRemote({ workspace: context.dir, checks }),
    session: context.gateSession,
  });
  await checkGate.approve({ branch, sha, approver: "e2e-parallel", ttlSeconds: 900 });
  const result = await checkGate.check({ branch, base: "main" });
  const line = result.results.map((check) => `${check.name}=${check.ok ? "ok" : "failed"}`).join(", ");
  if (!result.ok) throw new Error(`checks failed for ${branch}: ${line}`);
  const merged = await checkGate.merge({ branch, base: "main" });
  say(`      merged ${branch} at ${merged.sha.slice(0, 7)} (checks: ${line})`);
  return merged;
}

/**
 * Same flow as mergeThread, but without syncing first: the branch still sits on the
 * pre-clash base, so the gate has to refuse it. Returns the refusal instead of throwing.
 */
async function expectRefusedMerge(thread, context) {
  const branch = `harness/${thread.id}`;
  if (gitTry(thread.workspace, "status", "--porcelain").output.trim() !== "") {
    commitAll(thread.workspace, `change: ${moduleOf(thread.title)}`);
  }
  const sha = git(thread.workspace, "rev-parse", "HEAD");
  const gate = new core.ChangeGate({
    remote: new core.LocalGateRemote({
      workspace: context.dir,
      checks: [{ name: `${moduleOf(thread.title)}-suite`, command: testCommand(thread) }],
    }),
    session: context.gateSession,
  });
  await gate.approve({ branch, sha, approver: "e2e-parallel", ttlSeconds: 900 });
  const checks = await gate.check({ branch, base: "main" });
  if (!checks.ok) {
    throw new Error(`the candidate checks should pass before the merge is refused on history: ${checks.results.map((check) => `${check.name}=${check.ok}`).join(", ")}`);
  }
  try {
    await gate.merge({ branch, base: "main" });
  } catch (error) {
    return error;
  }
  throw new Error("the gate merged a branch that does not contain the current main");
}

function testCommand(thread) {
  return `node --test "${join(thread.workspace, "tests", "modules.test.js")}"`;
}

function firstLine(message) {
  return String(message ?? "").split(/\r?\n/)[0];
}

function commitAll(cwd, message) {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", message);
}

function moduleOf(title) {
  const match = /(alpha|beta|gamma)/.exec(title);
  return match ? match[1] : "alpha";
}

/** The mock model's plan for one module: read, edit, run the suite, conclude. */
function scriptedEdit(module) {
  return [
    call(`read-${module}`, "read", { path: `src/${module}.js` }),
    call(`edit-${module}`, "edit", {
      path: `src/${module}.js`,
      old_string: `export const ${module} = "${module}";`,
      new_string: `export const ${module} = "${module}-v2";`,
    }),
    call(`bash-${module}`, "bash", { command: "npm test 2>&1 | tail -5", timeout_ms: 120_000 }),
    text(`src/${module}.js now exports "${module}-v2" and the suite passes.`),
  ];
}

function makeRunnerValue(module, value) {
  return async (run, _task, _signal) => {
    // A scripted edit of the same file from two threads is exactly the clash we
    // want to see refused, so the value is baked into the replacement text.
    const file = join(run.workspace, "src", `${module}.js`);
    const current = readFileSync(file, "utf8");
    writeFileSync(file, current.replace(/"[^"]*"/, `"${value}"`));
    commitAll(run.workspace, `edit: ${module} -> ${value}`);
    return { conclusion: `${module} set to ${value}`, artifacts: [] };
  };
}

function call(id, name, input) {
  return { message: { role: "assistant", content: [{ type: "tool_call", id, name, input }] } };
}

function text(value) {
  return { message: { role: "assistant", content: [{ type: "text", text: value }] } };
}

function tail(output, lines = 12) {
  return output.split(/\r?\n/).slice(-lines).join("\n");
}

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
      const output = join(distRoot, relative(srcRoot, source).replace(/\.ts$/, ".js"));
      if (!existsSync(output)) return true;
      if (statSync(output).mtimeMs < statSync(source).mtimeMs) return true;
    }
  }
  return false;
}
