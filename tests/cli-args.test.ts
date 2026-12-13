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

  it("parses safety flags", () => {
    const { args, errors } = parseArgs(["--safety", "off", "--yes-off"]);
    expect(errors).toEqual([]);
    expect(args.safety).toBe("off");
    expect(args.yesOff).toBe(true);

    expect(parseArgs(["--safety=permissive"]).args.safety).toBe("permissive");
    expect(parseArgs(["--safety"]).errors[0]).toContain("--safety requires a mode");
    expect(parseArgs(["--safety", "yolo"]).errors[0]).toContain("--safety must be");
  });

  it("parses the streaming switch", () => {
    expect(parseArgs(["--no-stream"]).args.noStream).toBe(true);
    expect(parseArgs(["--headless", "hi"]).args.noStream).toBe(false);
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
    expect(usage()).toContain("--safety");
    expect(usage()).toContain("--yes-off");
    expect(usage()).toContain("HARNESS_SAFETY");
    expect(usage()).toContain("--no-stream");
  });
});
