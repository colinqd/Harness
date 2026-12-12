import { describe, expect, it } from "vitest";
import { parseArgs, usage } from "@harness/cli/args";

describe("CLI argument parsing", () => {
  it("parses headless prompts, resume ids and flags", () => {
    const { args, errors } = parseArgs(["--headless", "say hi", "--resume", "abc-123", "--yes", "--provider", "mock"]);
    expect(errors).toEqual([]);
    expect(args).toMatchObject({
      headless: "say hi",
      resume: "abc-123",
      yes: true,
      provider: "mock",
    });
  });

  it("supports inline values and positional prompts", () => {
    const inline = parseArgs(["--headless=say hi", "--model=gpt-test"]);
    expect(inline.args.headless).toBe("say hi");
    expect(inline.args.model).toBe("gpt-test");

    const positional = parseArgs(["say hi"]);
    expect(positional.args.headless).toBe("say hi");
  });

  it("reports invalid options and missing values", () => {
    expect(parseArgs(["--headless"]).errors).toContain("--headless requires a prompt");
    expect(parseArgs(["--provider", "other"]).errors).toContain("--provider must be openai or mock");
    expect(parseArgs(["--wat"]).errors[0]).toContain("unknown option");
  });

  it("documents the real flags", () => {
    expect(usage()).toContain("--headless");
    expect(usage()).toContain("OPENAI_API_KEY");
    expect(usage()).toContain("--resume");
  });
});
