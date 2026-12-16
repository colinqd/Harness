import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChangeGate, LocalGateRemote, globToRegExp, matchesAllowedPath, type GateCheck } from "@harness/core";
import { initFiles } from "@harness/cli/init";

const PASS: GateCheck = { name: "build", command: 'node -e "process.exit(0)"' };
const ALLOWED = ["src/**", "tests/**", "docs/**"];

interface Repo {
  dir: string;
  git(...args: string[]): string;
  cleanup(): void;
}

function createRepo(): Repo {
  const dir = mkdtempSync(join(tmpdir(), "harness-gate-paths-"));
  const config = join(dir, "gitconfig");
  writeFileSync(
    config,
    ["[user]", "\tname = harness-test", "\temail = test@example.com", "[init]", "\tdefaultBranch = main", ""].join("\n"),
  );
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "index.js"), "export const a = 1;\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "feature");
  return { dir, git, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function commitFile(repo: Repo, path: string, content: string, message = `add ${path}`): string {
  const target = join(repo.dir, path);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, content);
  repo.git("add", ".");
  repo.git("commit", "-q", "-m", message);
  return repo.git("rev-parse", "HEAD");
}

function gateFor(repo: Repo, allowedPaths: string[], allowRootScratchFiles = false): ChangeGate {
  return new ChangeGate({
    remote: new LocalGateRemote({ workspace: repo.dir, checks: [PASS] }),
    allowedPaths,
    allowRootScratchFiles,
  });
}

async function merged(repo: Repo, allowedPaths: string[], allowRootScratchFiles = false): Promise<unknown> {
  const gate = gateFor(repo, allowedPaths, allowRootScratchFiles);
  await gate.approve({ branch: "feature", sha: repo.git("rev-parse", "HEAD"), approver: "colin" });
  return await gate.merge({ branch: "feature", base: "main" }).catch((thrown: unknown) => thrown);
}

describe("allowedPaths", () => {
  let repo: Repo;

  beforeEach(() => {
    repo = createRepo();
  });

  afterEach(() => repo.cleanup());

  it("merges a branch that only touches allowed paths", async () => {
    const sha = commitFile(repo, "src/format.js", "export const ok = true;\n");
    commitFile(repo, "tests/format.test.js", "// test\n", "add a test");
    const gate = gateFor(repo, ALLOWED);
    await gate.approve({ branch: "feature", sha: repo.git("rev-parse", "HEAD"), approver: "colin" });

    const merged = await gate.merge({ branch: "feature", base: "main" });
    expect(merged.sha).toBe(repo.git("rev-parse", "feature"));
    expect(repo.git("rev-parse", "main")).toBe(sha === "" ? "" : repo.git("rev-parse", "feature"));
  });

  it("refuses a branch that carries a scratch file, and names the file and its commit", async () => {
    commitFile(repo, "src/format.js", "export const ok = true;\n");
    commitFile(repo, "_tmp_check.mjs", "console.log('scratch');\n", "wip: scratch");
    const gate = gateFor(repo, ALLOWED);
    await gate.approve({ branch: "feature", sha: repo.git("rev-parse", "HEAD"), approver: "colin" });

    const error = await gate.merge({ branch: "feature", base: "main" }).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ code: "gate_path_not_allowed" });
    const message = (error as Error).message;
    expect(message).toContain("_tmp_check.mjs");
    expect(message).toContain("wip: scratch");
    // The allowed file is not blamed.
    expect(message).not.toContain("src/format.js");
  });

  it("still refuses repository-root scratch when allowedPaths is empty, and says the rule is built in", async () => {
    commitFile(repo, "_tmp_check.mjs", "console.log('scratch');\n");
    const error = await merged(repo, []);
    expect(error).toMatchObject({ code: "gate_path_not_allowed" });
    expect((error as Error).message).toContain("_tmp_check.mjs");
    expect((error as Error).message).toContain("(built-in rule: repo-root scratch file)");
  });

  it("leaves a same-named file inside a directory alone", async () => {
    commitFile(repo, "src/_x.js", "export const x = 1;\n");
    await expect(merged(repo, [])).resolves.toMatchObject({ branch: "feature" });
  });

  it("does not touch ordinary configuration and source changes", async () => {
    commitFile(repo, "harness.config.json", "{}\n");
    commitFile(repo, ".harness/config.json", "{ \"safety\": { \"mode\": \"standard\" } }\n", "chore: config");
    commitFile(repo, ".harness/skills/example/SKILL.md", "# skill\n", "docs: skill");
    await expect(merged(repo, [])).resolves.toMatchObject({ branch: "feature" });
  });

  it("lets a project opt out with allowRootScratchFiles", async () => {
    commitFile(repo, "_tmp_check.mjs", "console.log('scratch');\n");
    await expect(merged(repo, [], true)).resolves.toMatchObject({ branch: "feature" });
  });

  it("keeps the built-in rule on top of a configured allowlist", async () => {
    commitFile(repo, "src/format.js", "export const ok = true;\n");
    commitFile(repo, "_tmp_check.mjs", "console.log('scratch');\n");
    // "**" would allow every path, so only the built-in rule can be the reason.
    const error = await merged(repo, ["**"]);
    expect(error).toMatchObject({ code: "gate_path_not_allowed" });
    expect((error as Error).message).toContain("(built-in rule: repo-root scratch file)");
    expect((error as Error).message).not.toContain("outside allowedPaths");
  });

  it("matches globs by path segment, so src/** does not cover the repository root", () => {
    expect(matchesAllowedPath("src/a.js", ALLOWED)).toBe(true);
    expect(matchesAllowedPath("src/deep/a.js", ALLOWED)).toBe(true);
    expect(matchesAllowedPath("tests/a.test.ts", ALLOWED)).toBe(true);
    expect(matchesAllowedPath("_tmp_check.mjs", ALLOWED)).toBe(false);
    expect(matchesAllowedPath("srcx/a.js", ALLOWED)).toBe(false);
    // One star stays inside a directory; two stars cross them.
    expect(globToRegExp("src/*").test("src/a/b.js")).toBe(false);
    expect(globToRegExp("src/**/x.js").test("src/x.js")).toBe(true);
    expect(matchesAllowedPath("src\\a.js", ALLOWED)).toBe(true);
  });

  it("leaves the base branch where it was after a refusal", async () => {
    const baseBefore = repo.git("rev-parse", "main");
    commitFile(repo, "src/format.js", "export const ok = true;\n");
    commitFile(repo, "tmp_peek.mjs", "console.log('peek');\n");
    const gate = gateFor(repo, ALLOWED);
    await gate.approve({ branch: "feature", sha: repo.git("rev-parse", "HEAD"), approver: "colin" });

    await expect(gate.merge({ branch: "feature", base: "main" })).rejects.toMatchObject({
      code: "gate_path_not_allowed",
    });
    expect(repo.git("rev-parse", "main")).toBe(baseBefore);
  });

  it("ships a default allowlist in the init template", () => {
    const config = initFiles().find((file) => file.path === ".harness/config.json");
    expect(config).toBeDefined();
    const parsed = JSON.parse(config!.content) as { allowedPaths?: string[]; $comment?: string };
    expect(parsed.allowedPaths).toEqual(["src/**", "tests/**", "docs/**"]);
    expect(parsed.$comment).toContain("allowedPaths");
  });
});
