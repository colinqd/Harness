import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PathEscapeError, RestrictedDirectBackend, resolveWorkspacePath } from "@harness/core";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const root = mkdtempSync(join(tmpdir(), "harness-sandbox-poc-"));
const workspace = join(root, "workspace");
const outside = join(root, "outside");
const overflow = join(workspace, ".harness", "overflow", "poc");
mkdirSync(workspace, { recursive: true });
mkdirSync(outside, { recursive: true });
const backend = new RestrictedDirectBackend({ workspace });
const realWorkspace = realpathSync.native(workspace);

try {
  console.log("[1] workspace boundary");
  let rejected = false;
  try {
    await backend.exec({ command: "echo x > ../outside-poc.txt" });
  } catch (error) {
    rejected = true;
    console.log("  command rejected:", (error as { code?: string }).code, "-", (error as Error).message);
  }
  assert.equal(rejected, true);
  assert.equal(existsSync(join(root, "outside-poc.txt")), false);
  console.log("  outside file exists:", existsSync(join(root, "outside-poc.txt")));

  let cwdRejected = false;
  try {
    await backend.exec({ command: "echo hi", cwd: outside });
  } catch (error) {
    cwdRejected = error instanceof PathEscapeError;
    console.log("  cwd rejected:", (error as { code?: string }).code);
  }
  assert.equal(cwdRejected, true);

  console.log("[2] timeout tree kill");
  writeFileSync(
    join(workspace, "loop.js"),
    "require('node:fs').writeFileSync('pid.txt', String(process.pid)); setInterval(() => {}, 1000);",
  );
  const timeoutResult = await backend.exec({
    command: "node loop.js",
    timeoutMs: 1_500,
    overflowDir: overflow,
    label: "timeout",
  });
  const childPid = Number(readFileSync(join(workspace, "pid.txt"), "utf8"));
  await sleep(600);
  console.log("  timedOut:", timeoutResult.timedOut);
  console.log("  killedTree:", timeoutResult.killedTree);
  console.log("  shell pid:", timeoutResult.pid, "alive:", timeoutResult.pid ? isPidAlive(timeoutResult.pid) : "n/a");
  console.log("  node pid:", childPid, "alive:", isPidAlive(childPid));
  assert.equal(timeoutResult.timedOut, true);
  assert.equal(timeoutResult.killedTree, true);
  assert.equal(isPidAlive(childPid), false);
  assert.equal(timeoutResult.pid ? isPidAlive(timeoutResult.pid) : false, false);

  console.log("[3] 100KB+ Chinese output");
  const payload = "中文测试";
  writeFileSync(join(workspace, "big.js"), `process.stdout.write("${payload}".repeat(12000));`);
  const big = await backend.exec({
    command: "node big.js",
    timeoutMs: 10_000,
    overflowDir: overflow,
    label: "big-output",
  });
  const full = big.spillPaths.stdout ? readFileSync(big.spillPaths.stdout) : Buffer.alloc(0);
  console.log("  full bytes:", full.length);
  console.log("  returned chars:", big.stdout.length);
  console.log("  truncated:", big.truncated);
  console.log("  replacement chars:", (big.stdout.match(/\uFFFD/g) ?? []).length);
  console.log("  spill file:", big.spillPaths.stdout);
  assert.equal(big.truncated, true);
  assert.ok(full.length > 100_000);
  assert.equal(full.toString("utf8"), payload.repeat(12_000));
  assert.equal(big.stdout.includes("\uFFFD"), false);
  assert.ok(big.stdout.includes(payload));

  console.log("[4] path normalization");
  mkdirSync(join(workspace, "sub"), { recursive: true });
  writeFileSync(join(workspace, "inside.txt"), "inside");
  const normalized = resolveWorkspacePath(workspace, "sub/../inside.txt");
  console.log("  sub/../inside.txt ->", normalized);
  assert.equal(normalized, join(realWorkspace, "inside.txt"));

  let dotdotRejected = false;
  try {
    resolveWorkspacePath(workspace, "../outside.txt");
  } catch (error) {
    dotdotRejected = error instanceof PathEscapeError;
  }
  console.log("  ../outside.txt rejected:", dotdotRejected);
  assert.equal(dotdotRejected, true);

  writeFileSync(join(outside, "secret.txt"), "secret");
  symlinkSync(outside, join(workspace, "link"), "junction");
  let linkRejected = false;
  try {
    resolveWorkspacePath(workspace, "link/secret.txt");
  } catch (error) {
    linkRejected = error instanceof PathEscapeError;
  }
  console.log("  junction link/secret.txt rejected:", linkRejected);
  assert.equal(linkRejected, true);
  assert.throws(() => resolveWorkspacePath(workspace, "link/secret.txt"), PathEscapeError);

  console.log("POC OK");
} finally {
  rmSync(root, { recursive: true, force: true });
}
