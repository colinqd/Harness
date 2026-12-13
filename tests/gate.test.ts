import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ChangeGate,
  GitHubGateRemote,
  LocalGateRemote,
  SessionStore,
  type GateCheck,
} from "@harness/core";
import { createWorkspace, testConfig } from "./helpers.js";

const PASS: GateCheck = { name: "build", command: 'node -e "process.exit(0)"' };
const FAIL: GateCheck = { name: "build", command: 'node -e "process.exit(1)"' };

interface Repo {
  dir: string;
  git(...args: string[]): string;
  cleanup(): void;
}

function createRepo(): Repo {
  const dir = mkdtempSync(join(tmpdir(), "harness-gate-"));
  const config = join(dir, "gitconfig");
  writeFileSync(
    config,
    ["[user]", "\tname = harness-test", "\temail = test@example.com", "[init]", "\tdefaultBranch = main", ""].join("\n"),
  );
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(dir, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  return {
    dir,
    git,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function commitFile(repo: Repo, name: string, content: string): string {
  writeFileSync(join(repo.dir, name), content);
  repo.git("add", ".");
  repo.git("commit", "-q", "-m", `add ${name}`);
  return repo.git("rev-parse", "HEAD");
}

describe("change gate", () => {
  let repo: Repo;

  beforeEach(() => {
    repo = createRepo();
    repo.git("checkout", "-q", "-b", "feature");
  });

  afterEach(() => repo.cleanup());

  it("refuses to merge when checks fail", async () => {
    const baseSha = repo.git("rev-parse", "main");
    const sha = commitFile(repo, "feature.txt", "feature\n");
    const gate = new ChangeGate({ remote: new LocalGateRemote({ workspace: repo.dir, checks: [FAIL] }) });
    await gate.approve({ branch: "feature", sha, approver: "colin" });

    await expect(gate.merge({ branch: "feature", base: "main" })).rejects.toMatchObject({
      code: "gate_checks_failed",
    });
    expect(repo.git("rev-parse", "main")).toBe(baseSha);
  });

  it("refuses when the head sha changed after approval", async () => {
    const approvedSha = repo.git("rev-parse", "HEAD");
    const gate = new ChangeGate({ remote: new LocalGateRemote({ workspace: repo.dir, checks: [PASS] }) });
    await gate.approve({ branch: "feature", sha: approvedSha, approver: "colin" });
    const movedSha = commitFile(repo, "b.txt", "b\n");

    await expect(gate.merge({ branch: "feature", base: "main" })).rejects.toMatchObject({
      code: "gate_sha_mismatch",
    });
    expect(repo.git("rev-parse", "main")).not.toBe(movedSha);
  });

  it("refuses without an approval token", async () => {
    const gate = new ChangeGate({ remote: new LocalGateRemote({ workspace: repo.dir, checks: [PASS] }) });
    await expect(gate.merge({ branch: "feature", base: "main" })).rejects.toMatchObject({
      code: "gate_not_approved",
    });
  });

  it("refuses an expired approval", async () => {
    const sha = repo.git("rev-parse", "HEAD");
    const started = Date.now();
    const gate = new ChangeGate({
      remote: new LocalGateRemote({ workspace: repo.dir, checks: [PASS] }),
      now: () => new Date(started + 60_000),
    });
    await gate.approve({ branch: "feature", sha, approver: "colin", ttlSeconds: 5 });

    await expect(gate.merge({ branch: "feature", base: "main" })).rejects.toMatchObject({
      code: "gate_approval_expired",
    });
  });

  it("keeps a live approval usable after a restart", async () => {
    const sha = commitFile(repo, "restart.txt", "restart" + String.fromCharCode(10));
    const workspace = createWorkspace();
    try {
      const config = testConfig(workspace.dir);
      const store = new SessionStore(config.sessionDir);
      const session = store.create({ workspace: config.workspace, provider: "mock", model: "mock-1" });
      const first = new ChangeGate({
        remote: new LocalGateRemote({ workspace: repo.dir, checks: [PASS] }),
        session,
      });
      await first.approve({ branch: "feature", sha, approver: "colin", ttlSeconds: 600 });

      const second = new ChangeGate({
        remote: new LocalGateRemote({ workspace: repo.dir, checks: [PASS] }),
        session,
      });
      expect(second.recover(session)).toBe(1);

      const merged = await second.merge({ branch: "feature", base: "main" });
      expect(merged.sha).toBe(sha);
      expect(repo.git("rev-parse", "main")).toBe(sha);
      expect(session.events.some((event) => event.type === "gate_approved")).toBe(true);
    } finally {
      workspace.cleanup();
    }
  });

  it("rejects an expired approval after a restart", async () => {
    const baseSha = repo.git("rev-parse", "main");
    const sha = commitFile(repo, "expired.txt", "expired" + String.fromCharCode(10));
    const workspace = createWorkspace();
    try {
      const config = testConfig(workspace.dir);
      const store = new SessionStore(config.sessionDir);
      const session = store.create({ workspace: config.workspace, provider: "mock", model: "mock-1" });
      const first = new ChangeGate({
        remote: new LocalGateRemote({ workspace: repo.dir, checks: [PASS] }),
        session,
      });
      await first.approve({ branch: "feature", sha, approver: "colin", ttlSeconds: 5 });

      const second = new ChangeGate({
        remote: new LocalGateRemote({ workspace: repo.dir, checks: [PASS] }),
        session,
        now: () => new Date(Date.now() + 60_000),
      });
      second.recover(session);

      await expect(second.merge({ branch: "feature", base: "main" })).rejects.toMatchObject({
        code: "gate_approval_expired",
      });
      expect(repo.git("rev-parse", "main")).toBe(baseSha);
    } finally {
      workspace.cleanup();
    }
  });

  it("fast-forwards and records a gate_merged event", async () => {
    const sha = commitFile(repo, "feature.txt", "feature\n");
    const workspace = createWorkspace();
    try {
      const config = testConfig(workspace.dir);
      const store = new SessionStore(config.sessionDir);
      const session = store.create({ workspace: config.workspace, provider: "mock", model: "mock-1" });
      const gate = new ChangeGate({
        remote: new LocalGateRemote({ workspace: repo.dir, checks: [PASS] }),
        session,
      });
      await gate.approve({ branch: "feature", sha, approver: "colin", ttlSeconds: 600 });

      const merged = await gate.merge({ branch: "feature", base: "main" });
      expect(merged.sha).toBe(sha);
      expect(repo.git("rev-parse", "main")).toBe(sha);

      const event = session.events.find((item) => item.type === "gate_merged");
      expect(event).toMatchObject({
        type: "gate_merged",
        branch: "feature",
        base: "main",
        sha,
        approver: "colin",
      });
      if (event?.type === "gate_merged") {
        expect(event.checks).toEqual([{ name: "build", ok: true }]);
        expect(event.approvedAt).toBeTruthy();
      }
      expect(gate.history).toHaveLength(1);
    } finally {
      workspace.cleanup();
    }
  });

  it("refuses a non-fast-forward merge without forcing", async () => {
    const branchSha = commitFile(repo, "branch.txt", "branch\n");
    repo.git("checkout", "-q", "main");
    commitFile(repo, "main.txt", "main\n");
    const mainSha = repo.git("rev-parse", "main");
    repo.git("checkout", "-q", "feature");

    const gate = new ChangeGate({ remote: new LocalGateRemote({ workspace: repo.dir, checks: [PASS] }) });
    await gate.approve({ branch: "feature", sha: branchSha, approver: "colin" });

    await expect(gate.merge({ branch: "feature", base: "main" })).rejects.toMatchObject({
      code: "gate_not_fast_forward",
    });
    expect(repo.git("rev-parse", "main")).toBe(mainSha);
  });

  it("refuses the github adapter without a token", async () => {
    const remote = new GitHubGateRemote({ repo: "colinqd/harness", token: "", env: {} });
    await expect(remote.open({ branch: "feature", base: "main" })).rejects.toMatchObject({
      code: "gate_adapter_unavailable",
    });
    await expect(remote.open({ branch: "feature", base: "main" })).rejects.toThrow(/repo scope/);
  });
});
