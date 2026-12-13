import { describe, expect, it } from "vitest";
import { GitHubGateRemote, repoFromRemoteUrl } from "@harness/core";

interface Call {
  method: string;
  url: string;
  body?: unknown;
}

type Route = (call: Call) => { status: number; body: unknown };

function fakeFetch(routes: Route[]): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(input),
      ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as unknown } : {}),
    };
    calls.push(call);
    for (const route of routes) {
      const response = route(call);
      if (response.status === 0) continue;
      return new Response(JSON.stringify(response.body), {
        status: response.status,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ message: "no route" }), { status: 500 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const PR = { number: 7, head: { sha: "abc123" }, state: "open", merged: false, html_url: "https://github.com/o/r/pull/7" };

describe("github gate adapter", () => {
  it("opens a pull request with the branch, base, title and body it was given", async () => {
    const { fetchImpl, calls } = fakeFetch([
      (call) => (call.method === "GET" && call.url.includes("/pulls?") ? { status: 200, body: [] } : { status: 0, body: {} }),
      (call) => (call.method === "POST" && call.url.endsWith("/pulls") ? { status: 201, body: PR } : { status: 0, body: {} }),
    ]);
    const gate = new GitHubGateRemote({
      repo: "colinqd/harness",
      token: "t",
      fetchImpl,
      title: "fix sum",
      body: "opened by the gate",
    });

    const opened = await gate.open({ branch: "feature", base: "main" });

    expect(opened).toEqual({ branch: "feature", base: "main", sha: "abc123" });
    expect(calls[0]!.method).toBe("GET");
    expect(decodeURIComponent(calls[0]!.url)).toContain("head=colinqd:feature");
    expect(calls[0]!.url).toContain("state=all");
    expect(calls[1]).toMatchObject({
      method: "POST",
      body: { title: "fix sum", body: "opened by the gate", head: "feature", base: "main" },
    });
    expect(calls[1]!.url).toBe("https://api.github.com/repos/colinqd/harness/pulls");
  });

  it("treats completed success/skipped checks as green", async () => {
    const { fetchImpl } = fakeFetch([
      (call) =>
        call.url.includes("/check-runs")
          ? {
              status: 200,
              body: {
                check_runs: [
                  { name: "build", status: "completed", conclusion: "success" },
                  { name: "docs", status: "completed", conclusion: "skipped" },
                ],
              },
            }
          : { status: 0, body: {} },
      () => ({ status: 200, body: { state: "success", statuses: [{ context: "ci", state: "success" }] } }),
    ]);
    const gate = new GitHubGateRemote({ repo: "o/r", token: "t", fetchImpl, requiredChecks: ["build"] });

    const summary = await gate.checks({ branch: "feature", sha: "abc123" });

    expect(summary.ok).toBe(true);
    expect(summary.results.map((result) => result.name)).toEqual(["build", "docs", "github-status"]);
    expect(summary.results.every((result) => result.ok)).toBe(true);
  });

  it("does not call a running check green", async () => {
    const { fetchImpl } = fakeFetch([
      (call) =>
        call.url.includes("/check-runs")
          ? {
              status: 200,
              body: { check_runs: [{ name: "build", status: "in_progress", conclusion: null }] },
            }
          : { status: 0, body: {} },
      () => ({ status: 200, body: { state: "pending", statuses: [{ context: "ci", state: "pending" }] } }),
    ]);
    const gate = new GitHubGateRemote({ repo: "o/r", token: "t", fetchImpl });

    const summary = await gate.checks({ branch: "feature", sha: "abc123" });

    expect(summary.ok).toBe(false);
    expect(summary.results.find((result) => result.name === "build")?.output).toContain("pending");
    expect(summary.results.find((result) => result.name === "github-status")?.ok).toBe(false);
  });

  it("reports a failing check by name and refuses to call it green", async () => {
    const { fetchImpl } = fakeFetch([
      (call) =>
        call.url.includes("/check-runs")
          ? {
              status: 200,
              body: {
                check_runs: [
                  { name: "build", status: "completed", conclusion: "success" },
                  { name: "test", status: "completed", conclusion: "failure" },
                ],
              },
            }
          : { status: 0, body: {} },
      () => ({ status: 200, body: { state: "success", statuses: [] } }),
    ]);
    const gate = new GitHubGateRemote({ repo: "o/r", token: "t", fetchImpl });

    const summary = await gate.checks({ branch: "feature", sha: "abc123" });
    expect(summary.ok).toBe(false);
    expect(summary.results.find((result) => result.name === "test")).toMatchObject({ ok: false, exitCode: 1 });

    const missing = new GitHubGateRemote({ repo: "o/r", token: "t", fetchImpl, requiredChecks: ["lint"] });
    const withMissing = await missing.checks({ branch: "feature", sha: "abc123" });
    expect(withMissing.ok).toBe(false);
    expect(withMissing.results.find((result) => result.name === "lint")?.output).toBe("required check missing");
  });

  it("merges with squash and never sends a force flag", async () => {
    const { fetchImpl, calls } = fakeFetch([
      (call) => (call.method === "GET" && call.url.includes("/pulls?") ? { status: 200, body: [PR] } : { status: 0, body: {} }),
      (call) =>
        call.method === "PUT" && call.url.endsWith("/merge")
          ? { status: 200, body: { merged: true, sha: "merged123" } }
          : { status: 0, body: {} },
    ]);
    const gate = new GitHubGateRemote({ repo: "o/r", token: "t", fetchImpl });

    const merged = await gate.merge({ branch: "feature", base: "main", sha: "abc123" });

    expect(merged).toEqual({ branch: "feature", base: "main", sha: "merged123" });
    const put = calls.find((call) => call.method === "PUT")!;
    expect(put.url).toBe("https://api.github.com/repos/o/r/pulls/7/merge");
    expect(put.body).toEqual({ sha: "abc123", merge_method: "squash" });
    expect(put.body).not.toHaveProperty("force");
  });

  it("does not merge twice when the pull request is already merged", async () => {
    const { fetchImpl, calls } = fakeFetch([
      (call) =>
        call.method === "GET" && call.url.includes("/pulls?")
          ? { status: 200, body: [{ ...PR, state: "closed", merged: true, merge_commit_sha: "merged123" }] }
          : { status: 0, body: {} },
    ]);
    const gate = new GitHubGateRemote({ repo: "o/r", token: "t", fetchImpl });

    const merged = await gate.merge({ branch: "feature", base: "main", sha: "abc123" });

    expect(merged.sha).toBe("merged123");
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });

  it("refuses without a token and names the scopes it needs", async () => {
    const { fetchImpl, calls } = fakeFetch([]);
    const gate = new GitHubGateRemote({ repo: "o/r", token: "", fetchImpl, env: {} });

    await expect(gate.open({ branch: "feature", base: "main" })).rejects.toMatchObject({
      code: "gate_adapter_unavailable",
    });
    await expect(gate.open({ branch: "feature", base: "main" })).rejects.toThrow(/repo scope/);
    expect(calls).toHaveLength(0);
  });

  it("parses the repository out of every remote url shape", () => {
    expect(repoFromRemoteUrl("git@github.com:colinqd/harness.git")).toBe("colinqd/harness");
    expect(repoFromRemoteUrl("https://github.com/colinqd/harness.git")).toBe("colinqd/harness");
    expect(repoFromRemoteUrl("https://github.com/colinqd/harness")).toBe("colinqd/harness");
    expect(repoFromRemoteUrl("https://ghe.example/git/colinqd/harness.git")).toBe("colinqd/harness");
    expect(repoFromRemoteUrl("file:///tmp/repo.git")).toBeUndefined();
  });
});
