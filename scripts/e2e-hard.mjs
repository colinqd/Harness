#!/usr/bin/env node
/**
 * Hard end-to-end test: a crew thread must do a cross-file change through a
 * cold-context subagent, and every claim it makes must be checkable on disk.
 *
 *   node scripts/e2e-hard.mjs            # scripted mock provider, offline, CI-safe
 *   node scripts/e2e-hard.mjs --real     # real model from OPENAI_* (prints real cost)
 *
 * Flow: a green baseline repo → a crew thread whose done_criteria name one file
 * each → the subagent adds src/format.js, wires it into src/index.js and covers
 * it with tests/format.test.js → assert exactly three files changed, the suite is
 * green, the run log shows read/write/edit/bash, and context compaction is
 * reported as it actually happened → gate approve + fast-forward → post-merge
 * green.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { explainProviderFailure, modelFromArgv, providerForE2E, providerLine } from "./lib/e2e-provider.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const real = process.argv.includes("--real");
const dir = mkdtempSync(join(tmpdir(), "harness-e2e-hard-"));
const say = (message) => process.stdout.write(`${message}\n`);
const fail = (message) => {
  throw new Error(message);
};

const gitConfig = join(dir, "gitconfig");
writeFileSync(
  gitConfig,
  [
    "[user]",
    "\tname = e2e-hard",
    "\temail = e2e@example.com",
    "[core]",
    "\tautocrlf = false",
    "[init]",
    "\tdefaultBranch = main",
    "[advice]",
    "\tdetachedHead = false",
    "",
  ].join("\n"),
);
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };
// The thread runtime spawns its own git (the worktree checkout included): inherit
// the isolated config so a developer's autocrlf cannot rewrite the fixture bytes.
process.env.GIT_CONFIG_GLOBAL = gitConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();

/** Runs the workspace suite exactly the way a reviewer would. */
function runTests(cwd) {
  const command = "npm test --silent";
  const result =
    process.platform === "win32"
      ? spawnSync("cmd.exe", ["/d", "/s", "/c", command], { cwd, encoding: "utf8", env: { ...process.env, ...gitEnv, NO_COLOR: "1" } })
      : spawnSync("npm", ["test", "--silent"], { cwd, encoding: "utf8", env: { ...process.env, ...gitEnv, NO_COLOR: "1" } });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  return { ok: result.status === 0, code: result.status, output };
}

const TASK = {
  goal: "Extract the name formatting in src/index.js into a new src/format.js helper, use it from index.js, and cover it with tests/format.test.js.",
  done_criteria: [
    'src/format.js 存在，且 formatName("ada lovelace") 返回 "Ada Lovelace"',
    "src/index.js 包含从 ./format.js 导入的 formatName，并在 greet 里使用它",
    "tests/format.test.js 存在，且 npm test 退出码 0",
  ],
  scope_out: ["不要改动 tests/basic.test.js 里的断言", "不要新增依赖"],
};

try {
  // 0. the script imports @harness/core from dist, so dist must match src -----
  ensureBuild();

  const {
    Agent,
    ChangeGate,
    CrewRuntime,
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

  // 1. a green baseline: the refactor must not need a failing test to start ---
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "tests"), { recursive: true });
  writeFileSync(
    join(dir, "src", "index.js"),
    [
      "export function greet(name) {",
      "  const title = name.charAt(0).toUpperCase() + name.slice(1);",
      "  return `hi ${title}`;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "src", "words.js"),
    [
      "/** Sample inputs formatName() has to survive: one word, two words, mixed case. */",
      "export const SAMPLE_NAMES = [",
      ...Array.from({ length: 120 }, (_, index) => {
        const first = ["ada", "grace", "alan", "edsger"][index % 4];
        const last = ["lovelace", "hopper", "turing", "dijkstra"][(index + 1) % 4];
        return `  "${first} ${last} ${index}",`;
      }),
      "];",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "tests", "basic.test.js"),
    [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { greet } from "../src/index.js";',
      "",
      'test("greet title-cases a one-word name", () => {',
      '  assert.equal(greet("ada"), "hi Ada");',
      "});",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      { name: "e2e-hard", private: true, type: "module", scripts: { test: "node --test" } },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(dir, ".gitignore"), ".harness/\n");
  git(dir, "init", "-q");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "base: greet() title-cases inline");

  const baseline = runTests(dir);
  if (!baseline.ok) fail(`the baseline suite is not green (exit ${baseline.code}):\n${tail(baseline.output)}`);
  say(`[1/9] baseline is green: npm test exit 0 (${testCount(baseline.output)} test, 0 failing)`);

  // 2. provider through the same factory the CLI uses -------------------------
  const setup = await providerForE2E({ real, model: modelFromArgv(process.argv), workspace: dir });
  // The mock run keeps a small budget on purpose: it is the only way CI can
  // exercise real compaction without a 64k-token conversation.
  const tokenBudget = real ? setup.config.tokenBudget : 1_000;
  const config = { ...setup.config, tokenBudget, safety: { mode: "permissive", source: "cli" } };
  const provider = real ? setup.provider : new MockProvider({ turns: scriptedRefactor() });
  say(providerLine(setup, real));
  say(`workspace: ${dir}${real ? "" : ` · tokenBudget ${tokenBudget} (mock only, to exercise compaction)`}`);

  // 3. a crew thread owns the job; its done_criteria name one file each ------
  const runtime = new ThreadRuntime({ workspaceRoot: dir });
  const crew = new CrewRuntime({ runtime, config, provider });
  let spawns = 0;
  const crewRun = await crew.spawn({ task: TASK }).catch((error) => {
    throw new Error(`crew failed: ${explainProviderFailure(error instanceof Error ? error.message : String(error))}`);
  });
  const thread = runtime.getThread(crewRun.threadId);
  say(
    `[2/9] crew thread ${crewRun.threadId} finished: status=${runtime.getStatus(crewRun.threadId).status} workspace=${thread.workspace} (${thread.workspaceKind})`,
  );
  const fallback = thread.events.find((event) => event.type === "workspace_fallback");
  if (thread.workspaceKind !== "worktree") {
    fail(
      fallback
        ? `the crew workspace fell back to an empty directory: ${fallback.reason}`
        : `the crew workspace is a ${thread.workspaceKind}, not a git worktree (no fallback reason recorded)`,
    );
  }

  // 4. the subagent (or, with --real, the crew itself) must have used tools --
  const sessions = new SessionStore(config.sessionDir);
  const allSessions = sessions.list().filter((info) => info.workspace === thread.workspace);
  const toolCalls = [];
  for (const info of allSessions) {
    for (const event of sessions.resume(info.id).events) {
      if (event.type === "tool_result") toolCalls.push({ session: info.id, name: event.name, ok: event.ok });
      if (event.type === "subagent_spawned" || event.type === "subagent_report") spawns += 1;
    }
  }
  const toolNames = toolCalls.map((call) => `${call.name}${call.ok ? "" : "(failed)"}`);
  for (const required of ["read", "write", "edit", "bash"]) {
    if (!toolCalls.some((call) => call.name === required && call.ok)) {
      fail(`no successful ${required} call in the run log; tool calls were [${toolNames.join(", ")}]`);
    }
  }
  say(`[3/9] run log: ${toolNames.join(" → ")}${spawns > 0 ? ` · ${spawns} subagent event(s)` : ""}`);
  if (real && spawns === 0) {
    say("      --real: the crew did the edits itself (no subagent this run); the file and test assertions below still apply");
  }
  if (crewRun.failed) fail(`the crew reported failure: ${crewRun.report.conclusion}`);

  // 5. exactly three files changed, each one named by a done_criterion --------
  // Raw porcelain: the shared `git` helper trims, and trimming eats the leading
  // space of ` M path`, which then parses as a path missing its first two chars.
  const status = execFileSync("git", ["status", "--porcelain"], {
    cwd: thread.workspace,
    env: gitEnv,
    encoding: "utf8",
  })
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => ({ code: line.slice(0, 2).trim(), path: line.slice(3).trim() }));
  const changed = status.map((entry) => entry.path).sort();
  const expected = ["src/format.js", "src/index.js", "tests/format.test.js"];
  if (changed.join(",") !== expected.join(",")) {
    fail(`expected exactly [${expected.join(", ")}] to change, got [${changed.join(", ")}]`);
  }
  const formatSource = readFileSync(join(thread.workspace, "src", "format.js"), "utf8");
  if (!/export function formatName/.test(formatSource)) fail("src/format.js does not export formatName");
  const indexSource = readFileSync(join(thread.workspace, "src", "index.js"), "utf8");
  if (!/from "\.\/format\.js"/.test(indexSource) || !/formatName\(/.test(indexSource)) {
    fail(`src/index.js does not use formatName from ./format.js:\n${indexSource}`);
  }
  say(`[4/9] three files changed: ${changed.join(", ")}`);

  // 6. compaction is reported, never assumed --------------------------------
  const compaction = [];
  for (const info of allSessions) {
    for (const event of sessions.resume(info.id).events) {
      if (event.type === "compaction") compaction.push({ session: info.id, dropped: event.droppedMessages });
    }
  }
  say(
    compaction.length === 0
      ? "[5/9] context_compacted 未触发（本次上下文没有超出预算；不是失败）"
      : `[5/9] context_compacted 已触发: ${compaction.map((item) => `${item.session.slice(-8)} dropped ${item.dropped}`).join(", ")}`,
  );

  // 7. the suite is green in the workspace the crew actually worked in ------
  const green = runTests(thread.workspace);
  if (!green.ok) fail(`tests fail in the crew workspace (exit ${green.code}):\n${tail(green.output)}`);
  say(`[6/9] suite green in the crew workspace: npm test exit 0 (${testCount(green.output)} tests)`);

  // 8. commit, gate approve, fast-forward ----------------------------------
  git(thread.workspace, "add", "-A");
  git(thread.workspace, "commit", "-qm", "refactor: extract formatName into src/format.js");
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
      checks: [{ name: "e2e-suite", command: `npm test --prefix "${thread.workspace}" --silent` }],
    }),
    session: gateSession,
  });
  await gate.approve({ branch, sha, approver: "e2e-hard", ttlSeconds: 900 });
  const checks = await gate.check({ branch, base: "main" });
  const checkLine = checks.results.map((check) => `${check.name}=${check.ok ? "ok" : "failed"}`).join(", ");
  if (checks.results.some((check) => !check.ok)) fail(`gate checks failed: ${checkLine}`);
  const merged = await gate.merge({ branch, base: "main" });
  say(`[7/9] gate approved ${sha.slice(0, 7)} → fast-forward merged ${branch} into main (${merged.sha.slice(0, 7)}); checks: ${checkLine}`);

  // 9. main is clean and green after the merge ------------------------------
  git(dir, "checkout", "-q", "main", "--", ".");
  const dirty = git(dir, "status", "--porcelain");
  if (dirty !== "") fail(`main is dirty after the merge:\n${dirty}`);
  const mergedResult = runTests(dir);
  if (!mergedResult.ok) fail(`tests fail on main after the merge:\n${tail(mergedResult.output)}`);
  say(`[8/9] main is clean and green after the merge (git status empty, npm test exit 0)`);

  // cost: crew + every session that ran in the crew workspace ---------------
  const pricing = loadPricing(dir);
  let total = { tokens: 0, tokensByKind: { input: 0, output: 0, cached: 0 }, dollars: 0 };
  const perSession = [];
  for (const info of allSessions) {
    const cost = costOf(sessions.resume(info.id).usage(), provider.model, pricing);
    perSession.push({ id: info.id, ...cost });
    total = {
      tokens: total.tokens + cost.tokens,
      tokensByKind: {
        input: total.tokensByKind.input + cost.tokensByKind.input,
        output: total.tokensByKind.output + cost.tokensByKind.output,
        cached: total.tokensByKind.cached + cost.tokensByKind.cached,
      },
      ...(total.dollars !== undefined || cost.dollars !== undefined
        ? { dollars: (total.dollars ?? 0) + (cost.dollars ?? 0) }
        : {}),
    };
  }
  if (total.tokens === 0) fail("no session recorded any token usage");
  const breakdown = perSession
    .sort((a, b) => b.tokens - a.tokens)
    .map((item) => `${item.id.slice(-8)}=${item.tokens}`)
    .join(", ");
  say(`[9/9] cost: crew report ${crewRun.report.cost.tokens} tok · sessions ${breakdown} · total ${formatCost(total)}`);
  if (real && total.dollars === undefined) {
    say(`      no price for ${provider.model}; add it to .harness/pricing.json to see dollars`);
  }

  say("e2e hard ok");
  process.exitCode = 0;
} catch (error) {
  process.stderr.write(`\ne2e hard failed: ${error instanceof Error ? error.message : String(error)}\n`);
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
  say(`[0/9] packages built (${stale ? "dist was stale, rebuilt from src" : "dist was already current"})`);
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

/**
 * The mock crew's plan, in provider order: the crew delegates first, the
 * subagent's turns are consumed while the crew awaits its Report, then the crew
 * writes its conclusion. done_criteria per file is what the subagent is held to.
 */
function scriptedRefactor() {
  const text = (value) => ({ message: { role: "assistant", content: [{ type: "text", text: value }] } });
  const call = (id, name, input) => ({ message: { role: "assistant", content: [{ type: "tool_call", id, name, input }] } });
  const formatSource = [
    "export function formatName(name) {",
    "  return name",
    "    .trim()",
    "    .split(/\\s+/)",
    "    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())",
    '    .join(" ");',
    "}",
    "",
  ].join("\n");
  const formatTest = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { greet } from "../src/index.js";',
    'import { formatName } from "../src/format.js";',
    "",
    'test("formatName title-cases every word", () => {',
    '  assert.equal(formatName("ada lovelace"), "Ada Lovelace");',
    "});",
    "",
    'test("greet uses formatName", () => {',
    '  assert.equal(greet("ada lovelace"), "hi Ada Lovelace");',
    "});",
    "",
  ].join("\n");
  return [
    call("e2e-hard-spawn", "spawn_subagent", {
      task: [
        "In src/index.js greet() formats the name inline. Move that formatting into a new src/format.js",
        "as formatName(name) that title-cases every word, then make greet() use it.",
        "Add tests/format.test.js covering formatName and greet.",
      ].join(" "),
      done_criteria: TASK.done_criteria,
      scope_out: TASK.scope_out,
      max_steps: 12,
    }),
    call("e2e-hard-read-words", "read", { path: "src/words.js" }),
    call("e2e-hard-read", "read", { path: "src/index.js" }),
    call("e2e-hard-write-format", "write", { path: "src/format.js", content: formatSource }),
    call("e2e-hard-edit", "edit", {
      path: "src/index.js",
      old_string: [
        "export function greet(name) {",
        "  const title = name.charAt(0).toUpperCase() + name.slice(1);",
        "  return `hi ${title}`;",
        "}",
      ].join("\n"),
      new_string: [
        'import { formatName } from "./format.js";',
        "",
        "export function greet(name) {",
        '  return `hi ${formatName(name)}`;',
        "}",
      ].join("\n"),
    }),
    call("e2e-hard-write-test", "write", { path: "tests/format.test.js", content: formatTest }),
    call("e2e-hard-bash", "bash", { command: "npm test 2>&1 | tail -20", timeout_ms: 120_000 }),
    text("src/format.js now owns formatName, greet() uses it, and tests/format.test.js covers both; npm test is green."),
    text("Extracted formatName into src/format.js, wired greet() to it, added tests/format.test.js; suite green."),
  ];
}

function testCount(output) {
  const match = /# pass (\d+)/.exec(output) ?? /(\d+) passing/.exec(output);
  return match ? Number(match[1]) : "?";
}

function tail(output, lines = 12) {
  return output.split(/\r?\n/).slice(-lines).join("\n");
}
