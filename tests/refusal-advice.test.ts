import { describe, expect, it } from "vitest";
import { suggestCommandAdvice } from "@harness/core";

/**
 * A refusal is only useful if its advice is safe to follow. The two dangerous
 * shapes are the ones a model produces while exploring: a file operation (delete,
 * move, redirect) and inline code. Telling someone to allowlist either of those
 * hands them a config entry that does far more than unblock one command.
 */
describe("refusal advice", () => {
  it("never invites allowlisting a command that deletes or moves files", () => {
    for (const command of [
      "del tests\\_parent_verify.test.js",
      "rm -rf build",
      "rmdir old",
      "mv a.txt b.txt",
      "format d:",
      "git reset --hard",
      "git clean -fd",
    ]) {
      const advice = suggestCommandAdvice(command);
      expect(advice.kind, command).toBe("destructive");
      expect(advice.hint, command).not.toContain("allowedCommands");
      expect(advice.hint, command).toContain("write/edit tools");
    }
  });

  it("treats shell redirection as a file operation, not a command to allow", () => {
    const advice = suggestCommandAdvice("echo hello > notes.txt");
    expect(advice.kind).toBe("destructive");
    expect(advice.hint).not.toContain('add "echo hello" to allowedCommands');
  });

  it("warns that inline code equals arbitrary code, and says what to do instead", () => {
    for (const command of ['node -e "console.log(1)"', 'python -c "print(1)"', 'powershell -Command "Get-Item ."', "bash -c 'ls'"]) {
      const advice = suggestCommandAdvice(command);
      expect(advice.kind, command).toBe("code");
      expect(advice.hint, command).not.toContain("allowedCommands");
      expect(advice.hint, command).toContain("script file");
    }
  });

  it("still names the exact prefix for an ordinary project command", () => {
    expect(suggestCommandAdvice("node --test tests/")).toEqual({
      kind: "prefix",
      prefix: "node --test",
      hint: 'not allowlisted — add "node --test" to allowedCommands to run it unattended',
    });
    expect(suggestCommandAdvice("npm run build")).toMatchObject({ kind: "prefix", prefix: "npm run build" });
    // A script path is a normal command: this is the shape the code advice suggests.
    expect(suggestCommandAdvice("node scripts/migrate.mjs")).toMatchObject({ kind: "prefix", prefix: "node scripts/migrate.mjs" });
  });

  it("keeps the composition advice for commands an entry cannot cover", () => {
    const advice = suggestCommandAdvice("npm test | tee out.log");
    expect(advice.kind).toBe("composed");
    expect(advice.hint).toContain("split it into separate calls");
  });

  it("puts the split advice first when a chain also runs inline code", () => {
    // The command that provoked this: the split hint went missing because the
    // classifier answered first and "just add a prefix" was never the whole story.
    const advice = suggestCommandAdvice('node -e "console.log(1)" && node -e "console.log(2)"');
    expect(advice.kind).toBe("composed");
    expect(advice.hint).toContain("split it into separate calls");
    expect(advice.hint).toContain("arbitrary code");
    expect(advice.hint).not.toContain("allowedCommands");
  });

  it("keeps both cautions for a chain of file operations", () => {
    const advice = suggestCommandAdvice("rm -rf build && mv out dist");
    expect(advice.kind).toBe("composed");
    expect(advice.hint).toContain("split it into separate calls");
    expect(advice.hint).toContain("write/edit tools");
  });
});
