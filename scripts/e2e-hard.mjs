#!/usr/bin/env node
/**
 * Hard end-to-end test: a crew thread must do a cross-file change through a
 * cold-context subagent, and every claim it makes must be checkable on disk.
 *
 *   node scripts/e2e-hard.mjs            # scripted mock provider, offline, CI-safe
 *   node scripts/e2e-hard.mjs --real     # real model from OPENAI_* (prints real cost)
 *   node scripts/e2e-hard.mjs --no-delegate # accept a crew that does the work itself
 *   node scripts/e2e-hard.mjs --keep     # keep the temp repo even when the run passes
 *
 * A failing run always keeps its temp repo and prints the path, so the session
 * log of a real-model failure is still there to read afterwards.
 *
 * Flow: a green baseline repo → a crew thread whose done_criteria name one file
 * each → the subagent adds src/format.js, wires it into src/index.js and covers
 * it with tests/format.test.js → assert those three files changed, the suite is
 * green, the run log shows a read, a file change (write or edit) and a bash call,
 * and context compaction is reported as it actually happened → gate approve +
 * fast-forward → post-merge green.
 *
 * Extra files are judged by where they are: a scratch test the agent left under
 * tests/ is a warning (and printed as one), while a new file under src/ fails the
 * run — production code must not appear unasked. Anything outside src/ and tests/
 * is ignored.
 *
 * A failure prints every refused call with its full command and the config entry
 * that would allow it, and writes <temp>/refusals.txt with one full command per
 * line, so the next run can be fixed without reading the session logs.
 *
 * `HARNESS_E2E_HARD_SCENARIO=write-only` scripts a different mock run: it creates
 * every file with `write` (no `edit`) and fails one bash call first, which is the
 * shape a real model actually produced. It exists so the write-or-edit rule and
 * the failure rendering stay tested without a key.
 * `HARNESS_E2E_HARD_SCENARIO=extra-test-file` leaves a scratch test under tests/:
 * that is the shape a --real run produced, and it must pass with a warning.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { explainProviderFailure, modelFromArgv, providerForE2E, providerLine } from "./lib/e2e-provider.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const real = process.argv.includes("--real");
// Default: this is an e2e about delegating, so a run that does the work itself
// fails. --no-delegate accepts that shape and checks only the outcome.
const requireDelegation = !process.argv.includes("--no-delegate");
const keep = process.argv.includes("--keep") || Boolean(process.env.HARNESS_E2E_KEEP);
const scenario = process.env.HARNESS_E2E_HARD_SCENARIO ?? "scripted";
const dir = mkdtempSync(join(tmpdir(), "harness-e2e-hard-"));
const say = (message) => process.stdout.write(`${message}\n`);
const fail = (message) => {
  throw new Error(message);
};
/** Tool results of the crew workspace, filled in during the run so the catch block can report them. */
let runLog = [];
/** Refused calls (full command + reason + advice), kept for the failure summary and refusals.txt. */
let refusals = [];
/** Set once @harness/core is loaded from dist: the refusal advice needs the same prefix rule. */
let suggestPrefix = () => undefined;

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
  goal: [
    "Extract the name formatting in src/index.js into a new src/format.js helper, use it from index.js,",
    "and cover it with tests/format.test.js.",
    "You MUST delegate the implementation with spawn_subagent at least once; do the reading and the final",
    "verification yourself and let the subagent make the file changes.",
  ].join(" "),
  done_criteria: [
    'src/format.js 存在，且 formatName("ada lovelace") 返回 "Ada Lovelace"',
    "src/index.js 包含从 ./format.js 导入的 formatName，并在 greet 里使用它",
    "tests/format.test.js 存在，且 npm test 退出码 0",
    "`spawn_subagent` 至少返回一个 Report，且父线程日志里存在 subagent_report 事件",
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
    describeUntracked,
    formatCost,
    loadPricing,
    suggestCommandPrefix,
  } = await import("@harness/core");
  suggestPrefix = suggestCommandPrefix;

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
  // standard safety, nobody at the terminal: delegation and file changes are
  // allowed because a person listed them in allowedTools, and the shell call is
  // allowed because `npm test` is in allowedCommands. This is the real shape of an
  // unattended run, not a permissive shortcut. The three entries are test runners,
  // which run the project's own tests; a bare `node` is not here on purpose.
  const allowedCommands = ["npm test", "node --test", "npx vitest run"];
  const allowedTools = ["spawn_subagent", "write", "edit"];
  const config = {
    ...setup.config,
    tokenBudget,
    safety: { mode: "standard", source: "cli" },
    approvalPolicy: "auto-read",
    allowedCommands,
    allowedTools,
  };
  const provider = real ? setup.provider : new MockProvider({ turns: scriptedPlan(scenario) });
  say(providerLine(setup, real));
  say(`workspace: ${dir}${real ? "" : ` · tokenBudget ${tokenBudget} (mock only, to exercise compaction)`}`);
  if (!real && scenario !== "scripted") say(`scenario: ${scenario} (mock only; regression shape of a --real run)`);

  // 3. a crew thread owns the job; its done_criteria name one file each ------
  const runtime = new ThreadRuntime({ workspaceRoot: dir, sessionDir: config.sessionDir });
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
  for (const info of allSessions) {
    for (const event of sessions.resume(info.id).events) {
      if (event.type === "tool_result") {
        runLog.push({
          session: info.id,
          callId: event.callId,
          name: event.name,
          ok: event.ok,
          // A failed call is only diagnosable with its reason next to it.
          ...(event.ok ? {} : { detail: failureDetail(event.name, event.content), fullDetail: failureDetail(event.name, event.content, Infinity) }),
        });
      }
      if (event.type === "subagent_spawned" || event.type === "subagent_report") spawns += 1;
    }
  }
  const count = (name) => runLog.filter((call) => call.name === name && call.ok).length;
  const toolNames = runLog.map((call) => `${call.name}${call.ok ? "" : `(failed: ${call.detail})`}`);
  const edits = count("edit");
  const writes = count("write");
  const inspections = count("read") + count("bash");
  // A model may create a file with either tool, and may probe the repo with `read`,
  // `ls` or a shell command: score the evidence, not the spelling. A change nobody
  // inspected and that no command ever ran over is still not evidence of work.
  if (inspections === 0) {
    fail(`no successful read or bash call in the run log; tool calls were [${toolNames.join(", ")}]`);
  }
  if (edits + writes === 0) {
    fail(
      `no successful file change in the run log (write ×${writes}, edit ×${edits}); tool calls were [${toolNames.join(", ")}]`,
    );
  }
  const auditPath = join(dir, ".harness", "audit", "permissions.jsonl");
  const approvals = existsSync(auditPath)
    ? readFileSync(auditPath, "utf8")
        .trim()
        .split(/\r?\n/)
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line))
        .filter((record) => record.allowed || record.reason.includes("approval"))
    : [];
  const granted = approvals.filter((record) => record.allowedBy);
  const refused = approvals.filter((record) => !record.allowed);
  say(
    `[3/9] run log: ${toolNames.join(" → ")}${spawns > 0 ? ` · ${spawns} subagent event(s)` : ""}\n` +
      `      file changes: write ×${writes} · edit ×${edits}${edits === 0 ? " (created files with write, not edit)" : ""} · inspection: read ×${count("read")} · bash ×${count("bash")}\n` +
      `      approvals: whitelist grants ${granted.length} (${granted.map((record) => `${record.tool} by ${record.allowedBy}`).join(", ") || "none"}) · refused ${refused.length}`,
  );
  // A refused call has to explain itself, twice over: what the model tried to run
  // (the full command, never truncated) and which config entry would allow it. The
  // reason alone left a reader unable to decide what to add.
  // callId → call input, so a refusal can print what the model actually asked for.
  const callInputs = new Map();
  for (const info of allSessions) {
    for (const event of sessions.resume(info.id).events) {
      if (event.type !== "assistant_message") continue;
      for (const block of event.blocks) {
        if (block.type === "tool_call") callInputs.set(block.id, { name: block.name, input: block.input });
      }
    }
  }
  refusals = runLog
    .filter((call) => !call.ok && /approval|allowedTools|allowedCommands/.test(call.fullDetail ?? ""))
    .map((call) => describeRefusal(call, callInputs));
  const refusalLines = refusals.map((refusal) => refusal.line);
  for (const line of refusalLines) say(`      refused: ${line}`);
  if (spawns < 2) {
    const detail = `subagent events: ${spawns}; refusals: ${refusalLines.join("; ") || "none recorded"}`;
    if (requireDelegation) fail(`the crew never completed a subagent spawn (${detail})`);
    say(`      --no-delegate: the crew did the work itself instead of delegating (${detail})`);
  } else {
    say("      delegation: subagent spawned and its Report reached the parent");
  }
  if (real && spawns === 0) {
    say("      --real: the crew did the edits itself (no subagent this run); the file and test assertions below still apply");
  }
  if (crewRun.failed) fail(`the crew reported failure: ${crewRun.report.conclusion}`);

  // 5. the three required files changed; extra files are judged by where they are
  // A model that does the work well often leaves a scratch test behind. That is
  // litter, not a wrong answer: a file under tests/ gets a warning and the run
  // continues, while production code under src/ must not appear unasked.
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
  const missing = expected.filter((path) => !changed.includes(path));
  if (missing.length > 0) {
    fail(`required files did not change: [${missing.join(", ")}] (changed: [${changed.join(", ") || "nothing"}])`);
  }
  // The runtime's own record of files the run left behind, printed so a --real run
  // shows it in the output a person reads (the assertion below is the second check).
  const leftBehind = thread.events
    .filter((event) => event.type === "workspace_dirty")
    .flatMap((event) => event.files);
  if (leftBehind.length > 0) {
    say(`      workspace_dirty: ${describeUntracked(leftBehind)}`);
    const unexpected = leftBehind.filter((file) => file.origin === "shell" || file.origin === "unknown");
    if (unexpected.length > 0) {
      say(`      unexpected: ${unexpected.map((file) => `${file.path} (${file.origin})`).join(", ")}`);
    }
  }
  const extra = changed.filter((path) => !expected.includes(path));
  const extraSource = extra.filter((path) => path.startsWith("src/"));
  if (extraSource.length > 0) {
    fail(`src/ gained files the task never asked for: [${extraSource.join(", ")}] (production code must not appear unasked)`);
  }
  const extraTests = extra.filter((path) => path.startsWith("tests/"));
  if (extraTests.length > 0) {
    say(`      warning: extra files: ${extraTests.map((path) => `${path} (left behind by the agent)`).join(", ")} — ignored, not a failure`);
  }
  const formatSource = readFileSync(join(thread.workspace, "src", "format.js"), "utf8");
  if (!/export function formatName/.test(formatSource)) fail("src/format.js does not export formatName");
  const indexSource = readFileSync(join(thread.workspace, "src", "index.js"), "utf8");
  if (!/from "\.\/format\.js"/.test(indexSource) || !/formatName\(/.test(indexSource)) {
    fail(`src/index.js does not use formatName from ./format.js:\n${indexSource}`);
  }
  say(`[4/9] required files changed: ${expected.join(", ")}`);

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

  // Explicit approvals: a standard-safety crew whose shell call is approved only by
  // the configured command prefix (and whose writes are approved by the policy).
  // The provider is scripted even in --real: this stage is about the permission
  // layer, not about what a model chooses to run.
  const approvalDir = mkdtempSync(join(tmpdir(), "harness-e2e-approval-"));
  try {
    // A real package.json, so the granted command also exits 0 and the stage line
    // does not quietly mix "approved" with "failed for another reason".
    writeFileSync(
      join(approvalDir, "package.json"),
      `${JSON.stringify({ name: "approval-stage", private: true, scripts: { test: "node -e \"process.exit(0)\"" } }, null, 2)}\n`,
    );
    const approvalConfig = {
      ...config,
      workspace: approvalDir,
      safety: { mode: "standard", source: "cli" },
      allowedCommands: ["npm test", "node --test", "npx vitest run"],
    };
    const approvalRuntime = new ThreadRuntime({ workspaceRoot: approvalDir, approvalPolicy: "auto" });
    const approvalCrew = new CrewRuntime({
      runtime: approvalRuntime,
      config: approvalConfig,
      provider: new MockProvider({
        turns: [
          { message: { role: "assistant", content: [{ type: "tool_call", id: "a1", name: "bash", input: { command: "npm test", timeout_ms: 120_000 } }] } },
          { message: { role: "assistant", content: [{ type: "tool_call", id: "a2", name: "bash", input: { command: "npm run build", timeout_ms: 120_000 } }] } },
          { message: { role: "assistant", content: [{ type: "text", text: "one command was granted, one was refused" }] } },
        ],
      }),
    });
    await approvalCrew.spawn({
      task: { goal: "run the configured command", done_criteria: ["npm test 退出码 0，且 npm run build 被拒绝"] },
    });
    const records = readFileSync(join(approvalDir, ".harness", "audit", "permissions.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    const granted = records.find((record) => record.tool === "bash" && record.allowedBy === "allowedCommands[0]");
    const refusedRecord = records.find((record) => record.tool === "bash" && !record.allowed);
    if (!granted) fail("allowedCommands did not grant npm test in the approval stage");
    if (!refusedRecord) fail("npm run build was expected to be refused in the approval stage");
    say(
      "[approvals] standard + auto-read + allowedCommands: npm test → " +
        granted.allowedBy +
        "; npm run build → refused (" +
        refusedRecord.reason +
        ")",
    );
  } finally {
    rmSync(approvalDir, { recursive: true, force: true });
  }

  // Paths: a green suite is not permission to merge scratch files. The gate refuses
  // a branch that touches anything outside allowedPaths, and says which commit did.
  const pathsDir = mkdtempSync(join(tmpdir(), "harness-e2e-paths-"));
  try {
    writeFileSync(join(pathsDir, "package.json"), `${JSON.stringify({ name: "paths-stage", private: true, scripts: { test: "node --test" } }, null, 2)}\n`);
    writeFileSync(join(pathsDir, "README.md"), "# paths\n");
    git(pathsDir, "init", "-q", "-b", "main");
    git(pathsDir, "add", ".");
    git(pathsDir, "commit", "-qm", "base");
    git(pathsDir, "checkout", "-q", "-b", "feature");
    mkdirSync(join(pathsDir, "src"), { recursive: true });
    writeFileSync(join(pathsDir, "src", "feature.js"), "export const ok = true;\n");
    git(pathsDir, "add", ".");
    git(pathsDir, "commit", "-qm", "feat: add src/feature.js");
    writeFileSync(join(pathsDir, "_tmp_check.mjs"), "console.log('scratch');\n");
    git(pathsDir, "add", ".");
    git(pathsDir, "commit", "-qm", "chore: scratch file, do not merge this");
    const baseBefore = git(pathsDir, "rev-parse", "main");
    const reachable = git(pathsDir, "status", "--porcelain");
    if (reachable !== "") fail(`the paths fixture is dirty before the gate runs:\n${reachable}`);

    const pathsSession = new SessionStore(config.sessionDir).create({
      workspace: pathsDir,
      provider: provider.id,
      model: provider.model,
    });
    const pathsGate = new ChangeGate({
      remote: new LocalGateRemote({ workspace: pathsDir, checks: [{ name: "paths-suite", command: "node --test" }] }),
      session: pathsSession,
      allowedPaths: ["src/**", "tests/**", "docs/**"],
    });
    const head = git(pathsDir, "rev-parse", "HEAD");
    await pathsGate.approve({ branch: "feature", sha: head, approver: "e2e-hard", ttlSeconds: 900 });
    let refusal;
    try {
      await pathsGate.merge({ branch: "feature", base: "main" });
    } catch (error) {
      refusal = error;
    }
    if (refusal === undefined) fail("the gate merged _tmp_check.mjs into main; allowedPaths was not enforced");
    if (refusal.code !== "gate_path_not_allowed") {
      fail(`the gate refused for the wrong reason: ${refusal.code ?? "(no code)"} ${refusal.message}`);
    }
    if (!refusal.message.includes("_tmp_check.mjs")) fail(`the refusal does not name the file: ${refusal.message}`);
    if (!refusal.message.includes("src/feature.js")) {
      // src/feature.js is allowed, so it must NOT be listed as a violation.
      say("      (allowedPaths: the allowed file was not listed, as expected)");
    }
    if (git(pathsDir, "rev-parse", "main") !== baseBefore) fail("main moved even though the gate refused the merge");
    say(`[paths] gate refused a branch that adds a scratch file: ${refusal.message}`);
  } finally {
    rmSync(pathsDir, { recursive: true, force: true });
  }

  say("e2e hard ok");
  process.exitCode = 0;
} catch (error) {
  const failed = runLog.filter((call) => !call.ok);
  if (failed.length > 0) {
    process.stderr.write("\nfailed tool calls:\n");
    for (const call of failed) process.stderr.write(`  ${call.name} (${call.session.slice(-8)}): ${call.fullDetail ?? call.detail}\n`);
  }
  // Repeat the refusals here: on a failure the reason is usually downstream of a
  // refused command, and a summary that leaves it out sends the reader hunting.
  if (refusals.length > 0) {
    process.stderr.write("\nrefused calls:\n");
    for (const refusal of refusals) process.stderr.write(`  ${refusal.line}\n`);
    const refusalFile = join(dir, "refusals.txt");
    writeFileSync(refusalFile, refusals.map((refusal) => refusal.fileLine).join("\n") + "\n");
    process.stderr.write(`refusals (one full command per line): ${refusalFile}\n`);
  }
  process.stderr.write(`\ne2e hard failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  // A failure with no log to read is not diagnosable: keep the repo, print where.
  if (process.exitCode === 1 || keep) {
    process.stdout.write(`kept workspace: ${dir}\n  sessions: ${join(dir, ".harness", "sessions")}\n`);
  } else {
    rmSync(dir, { recursive: true, force: true });
  }
}

function firstLine(text, limit = 80) {
  const line = text.split(/\r?\n/).find((value) => value.trim() !== "") ?? "(no output)";
  return line.length > limit ? `${line.slice(0, limit)}…` : line;
}

/**
 * One-line reason for a failed tool call. `bash` results start with `exit code:
 * N` and then stdout/stderr sections; the useful part is the line that names the
 * error, not the first line of trace noise.
 */
function failureDetail(name, content, limit = 60) {
  // TAP output escapes backslashes, so the workspace path appears doubled there.
  const text = String(content ?? "")
    .split(dir.replaceAll("\\", "\\\\"))
    .join("<ws>")
    .split(dir)
    .join("<ws>");
  const reason = () => {
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^#\s+/, ""))
      .filter((line) => line !== "" && !line.startsWith("---") && !/^exit code:/.test(line));
    const picked = lines.find((line) => /\b(error|not ok|failed|failure|cannot|找不到)\b/i.test(line)) ?? lines[0] ?? "(no output)";
    return limit === Infinity || picked.length <= limit ? picked : `${picked.slice(0, limit)}…`;
  };
  if (name !== "bash") return reason();
  const code = /^exit code: (\S+)/.exec(text)?.[1];
  return code ? `exit ${code}: ${reason()}` : reason();
}

/**
 * One refused call, rendered to be actionable: the whole command the model tried
 * (never truncated — the prefix to write down is inside it) and what the run
 * suggested adding. When the engine's reason carries no suggestion at all, the
 * script computes the prefix itself instead of leaving the reader to guess.
 */
function describeRefusal(call, callInputs) {
  const meta = callInputs.get(call.callId);
  const input = meta && typeof meta.input === "object" && meta.input !== null ? meta.input : undefined;
  const command = typeof input?.command === "string" ? input.command : undefined;
  const reason = (call.fullDetail ?? call.detail ?? "(no reason recorded)").replace(/^(?:permission denied: )?(?:rejected: )?/, "");
  const hasAdvice = /allowedCommands|allowedTools|permissive/.test(reason);
  const prefix = command === undefined ? undefined : suggestPrefix(command);
  const advice = hasAdvice || prefix === undefined ? "" : ` — if this should run unattended, add "${prefix}" to allowedCommands`;
  const subject = command === undefined ? call.name : `${call.name} ${JSON.stringify(command)}`;
  return {
    line: `${subject} → ${reason}${advice}`,
    fileLine: command === undefined ? `${call.name} # ${reason}${advice}` : `${command}  # ${reason}${advice}`,
  };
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
/**
 * The mock crew's plan, in provider order: the crew delegates first, the
 * subagent's turns are consumed while the crew awaits its Report, then the crew
 * writes its conclusion. done_criteria per file is what the subagent is held to.
 */
function scriptedPlan(name) {
  if (name === "write-only") return scriptedWriteOnly();
  if (name === "extra-test-file") return scriptedExtraTestFile();
  return scriptedRefactor();
}

function scriptedRefactor() {
  const { text, call, formatSource, formatTest } = scriptedPieces();
  return [
    spawnCall(),
    call("e2e-hard-read-words", "read", { path: "src/words.js" }),
    call("e2e-hard-read", "read", { path: "src/index.js" }),
    call("e2e-hard-write-format", "write", { path: "src/format.js", content: formatSource }),
    call("e2e-hard-edit", "edit", {
      path: "src/index.js",
      old_string: [
        "export function greet(name) {",
        "  const title = name.charAt(0).toUpperCase() + name.slice(1);",
        "  return \`hi \${title}\`;",
        "}",
      ].join("\n"),
      new_string: [
        'import { formatName } from "./format.js";',
        "",
        "export function greet(name) {",
        "  return \`hi \${formatName(name)}\`;",
        "}",
      ].join("\n"),
    }),
    call("e2e-hard-write-test", "write", { path: "tests/format.test.js", content: formatTest }),
    call("e2e-hard-bash", "bash", { command: "npm test", timeout_ms: 120_000 }),
    text("src/format.js now owns formatName, greet() uses it, and tests/format.test.js covers both; npm test is green."),
    conclusionText(),
  ];
}

/**
 * The shape a real model actually produced: list, reads, then three \`write\`
 * calls and no \`edit\`, with a failed bash on the way. It keeps the write-or-edit
 * rule and the "(failed: <first line>)" rendering tested without a key.
 */
/**
 * The other shape a --real run produced: the three files are right, but the agent
 * left a scratch test behind. The run must still pass, with a warning naming it.
 */
function scriptedExtraTestFile() {
  const scratch = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { formatName } from "../src/format.js";',
    "",
    'test("scratch check", () => {',
    '  assert.equal(formatName("ADA"), "Ada");',
    "});",
    "",
  ].join("\n");
  const plan = scriptedRefactor();
  // Inserted before the bash call so the suite still runs green with it present.
  const bashAt = plan.findIndex((turn) => turn.message.content[0].id === "e2e-hard-bash");
  plan.splice(bashAt, 0, {
    message: {
      role: "assistant",
      content: [
        { type: "tool_call", id: "e2e-hard-scratch", name: "write", input: { path: "tests/_tmp_check.test.js", content: scratch } },
      ],
    },
  });
  return plan;
}

function scriptedWriteOnly() {
  const { text, call, formatSource, formatTest } = scriptedPieces();
  const indexSource = [
    'import { formatName } from "./format.js";',
    "",
    "export function greet(name) {",
    "  return \`hi \${formatName(name)}\`;",
    "}",
    "",
  ].join("\n");
  return [
    spawnCall(),
    call("e2e-hard-list", "list", { path: "." }),
    // Node rejects a directory for --test: this is the failure a model hits when it
    // guesses the command instead of running the package's own test script. The
    // allowlisted `node --test` prefix lets it through to that failure, which is
    // the point: the run shows the reason, not a permission verdict.
    call("e2e-hard-bash-dir", "bash", { command: "node --test tests/", timeout_ms: 120_000 }),
    // ...and one command nobody allowlisted, so the refusal rendering is exercised
    // too: the full command plus the entry that would allow it.
    call("e2e-hard-bash-refused", "bash", { command: "npm run build", timeout_ms: 120_000 }),
    call("e2e-hard-read-words", "read", { path: "src/words.js" }),
    call("e2e-hard-read", "read", { path: "src/index.js" }),
    call("e2e-hard-write-format", "write", { path: "src/format.js", content: formatSource }),
    call("e2e-hard-write-index", "write", { path: "src/index.js", content: indexSource }),
    call("e2e-hard-write-test", "write", { path: "tests/format.test.js", content: formatTest }),
    call("e2e-hard-bash", "bash", { command: "npm test", timeout_ms: 120_000 }),
    text("Wrote src/format.js, rewrote src/index.js to use it, added tests/format.test.js; npm test is green."),
    conclusionText(),
  ];
}

function spawnCall() {
  return {
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_call",
          id: "e2e-hard-spawn",
          name: "spawn_subagent",
          input: {
            task: [
              "In src/index.js greet() formats the name inline. Move that formatting into a new src/format.js",
              "as formatName(name) that title-cases every word, then make greet() use it.",
              "Add tests/format.test.js covering formatName and greet.",
            ].join(" "),
            done_criteria: TASK.done_criteria,
            scope_out: TASK.scope_out,
            max_steps: 12,
          },
        },
      ],
    },
  };
}

function conclusionText() {
  return {
    message: {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "Extracted formatName into src/format.js, wired greet() to it, added tests/format.test.js; suite green.",
        },
      ],
    },
  };
}

function scriptedPieces() {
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
  return { text, call, formatSource, formatTest };
}

function testCount(output) {
  const match = /# pass (\d+)/.exec(output) ?? /(\d+) passing/.exec(output);
  return match ? Number(match[1]) : "?";
}

function tail(output, lines = 12) {
  return output.split(/\r?\n/).slice(-lines).join("\n");
}
