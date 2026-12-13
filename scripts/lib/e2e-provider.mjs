/**
 * One provider factory for the e2e scripts, shared with the CLI's own
 * `setupProvider` so a script can never disagree with the command it proves.
 *
 * `--model` > `MODEL` > `/models` detection. In `--real` mode a silent fall back
 * to the built-in default is refused: that default is how a run ends up reporting
 * `gpt-4o-mini` against a gateway that has never heard of it.
 */
import { setupProvider } from "@harness/cli/runtime";

export async function providerForE2E({ real, model, workspace, env, fetchImpl } = {}) {
  const setup = await setupProvider({
    workspace,
    ...(model ? { model } : {}),
    ...(env ? { env } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
    onNotice: () => {},
  });
  if (!real) return setup;
  if (!setup.config.apiKey) {
    throw new Error("provider: OPENAI_API_KEY is not set, and --real needs a real key");
  }
  if (setup.modelSource === "default") {
    throw new Error(
      "provider: cannot pick a model for --real (the /models probe failed); pass --model <id> or set MODEL",
    );
  }
  return setup;
}

export function providerLine(setup, real) {
  return real
    ? `provider: openai (${setup.model}, ${setup.modelSource})`
    : "provider: mock (scripted read → edit → bash → done)";
}

/** Turns provider noise into one recognizable line for the e2e output. */
export function explainProviderFailure(text) {
  const value = String(text ?? "");
  const first = value.split(/\r?\n/).find((line) => line.trim() !== "") ?? "unknown error";
  if (/分组|额度|欠费|余额|quota|balance|insufficient|group/i.test(value)) {
    const gatewayText = /网关原文：(.+)$/.exec(value.replace(/\r?\n/g, " "));
    const detail = (gatewayText ? gatewayText[1] : first.replace(/^provider /, "")).replace(/[）)]+$/, "").slice(0, 80);
    return `provider 403: 账号分组或额度不足（网关侧账号问题；网关原文：${detail}）`;
  }
  if (/(HTTP )?401/.test(value)) return `provider 401: 令牌无效或过期（${first}）`;
  const status = /HTTP (\d{3})/.exec(value);
  if (status) return `provider HTTP ${status[1]}: ${first}`;
  if (/fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN/i.test(value)) return `provider network: ${first}`;
  return first;
}

/** Reads `--model <id>` / `--model=<id>` out of a script's argv. */
export function modelFromArgv(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--model") return argv[index + 1];
    if (token.startsWith("--model=")) return token.slice("--model=".length);
  }
  return undefined;
}
