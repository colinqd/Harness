import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { explainProviderFailure, modelFromArgv, providerForE2E } from "../scripts/lib/e2e-provider.mjs";

const SCRIPTS = "scripts";

describe("e2e scripts share one provider factory", () => {
  it("never hardcodes a default model id and always goes through the helper", () => {
    const offenders: string[] = [];
    for (const name of readdirSync(SCRIPTS)) {
      if (!name.endsWith(".mjs")) continue;
      const source = readFileSync(join(SCRIPTS, name), "utf8");
      if (source.includes("gpt-4o-mini")) offenders.push(`${name}: bare default model`);
      const buildsProvider = /new OpenAIProvider\(/.test(source);
      if (buildsProvider && !source.includes("./lib/e2e-provider.mjs")) {
        offenders.push(`${name}: builds an OpenAIProvider without the shared factory`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("imports the same setupProvider the CLI uses", () => {
    const helper = readFileSync(join(SCRIPTS, "lib", "e2e-provider.mjs"), "utf8");
    expect(helper).toContain('from "@harness/cli/runtime"');
    expect(helper).toContain("setupProvider");
  });

  it("refuses --real without a key instead of falling back to mock", async () => {
    await expect(providerForE2E({ real: true, workspace: process.cwd(), env: {} })).rejects.toThrow(
      /OPENAI_API_KEY is not set/,
    );
  });

  it("refuses --real when the model cannot be resolved instead of using the default", async () => {
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    await expect(
      providerForE2E({
        real: true,
        workspace: process.cwd(),
        env: { OPENAI_API_KEY: "k", OPENAI_BASE_URL: "https://gateway.invalid/v1" } as NodeJS.ProcessEnv,
        fetchImpl: offline,
      }),
    ).rejects.toThrow(/cannot pick a model/);
  });

  it("turns a provider denial into one recognizable line", () => {
    expect(
      explainProviderFailure('provider HTTP 403: {"error":{"message":"无权访问 deepseek日卡 分组"}}'),
    ).toContain("账号分组或额度不足");
    expect(explainProviderFailure("provider HTTP 401: unauthorized")).toContain("令牌无效或过期");
    expect(explainProviderFailure("fetch failed — gave up after 4 attempts")).toContain("provider network");
    expect(explainProviderFailure("provider HTTP 500: boom")).toBe("provider HTTP 500: provider HTTP 500: boom");
    // the message core builds for a 403 the gateway ties to an account group
    expect(
      explainProviderFailure(
        '网关拒绝模型 "x"：当前令牌无权访问它。运行 `harness models` …（网关原文：{"error":{"message":"无权访问 deepseek日卡 分组"}}）',
      ),
    ).toContain("账号分组或额度不足");
  });

  it("reads --model from the argv shapes people actually type", () => {
    expect(modelFromArgv(["node", "x.mjs", "--model", "abc"])).toBe("abc");
    expect(modelFromArgv(["node", "x.mjs", "--model=abc"])).toBe("abc");
    expect(modelFromArgv(["node", "x.mjs", "--real"])).toBeUndefined();
  });
});

describe("every e2e script is wired where it runs", () => {
  it("is listed in package.json and run by CI with the mock provider", () => {
    const pkg = readFileSync(join(process.cwd(), "package.json"), "utf8");
    const ci = readFileSync(join(process.cwd(), ".github", "workflows", "ci.yml"), "utf8");
    const scripts = readdirSync(SCRIPTS).filter((name) => /^e2e-.+\.mjs$/.test(name));
    expect(scripts.length).toBeGreaterThanOrEqual(3);
    for (const name of scripts) {
      expect(pkg).toContain(`scripts/${name}`);
      expect(ci).toContain(`scripts/${name}`);
    }
  });
});
