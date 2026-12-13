import { formatPrice, listRemoteModels, loadPricing } from "@harness/core";

export const MODELS_USAGE = [
  "usage: harness models [--base-url <url>]",
  "",
  "  Lists the model ids the configured gateway allows for this token.",
  "  Needs OPENAI_API_KEY; OPENAI_BASE_URL selects the gateway.",
  "",
].join("\n");

export interface ModelsCommandDeps {
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** Workspace whose .harness/pricing.json applies; defaults to the process cwd. */
  cwd?: string;
}

export async function runModelsCommand(argv: string[], deps: ModelsCommandDeps = {}): Promise<number> {
  let baseUrl: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--help" || token === "-h") {
      process.stdout.write(MODELS_USAGE);
      return 0;
    }
    if (token === "--base-url") {
      baseUrl = argv[index + 1];
      index += 1;
      if (!baseUrl) {
        process.stderr.write("error: --base-url requires a URL\n");
        return 2;
      }
      continue;
    }
    if (token.startsWith("--base-url=")) {
      baseUrl = token.slice("--base-url=".length);
      continue;
    }
    process.stderr.write(`error: unknown option ${token}\n\n${MODELS_USAGE}`);
    return 2;
  }

  const env = deps.env ?? process.env;
  const apiKey = env.OPENAI_API_KEY;
  if (!apiKey) {
    process.stdout.write(
      "未配置 OPENAI_API_KEY：设置 key（可选 OPENAI_BASE_URL 指向网关）后再运行 harness models。\n",
    );
    return 1;
  }
  const url = baseUrl ?? env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
  const pricing = loadPricing(deps.cwd ?? process.cwd());

  try {
    const models = await listRemoteModels({
      apiKey,
      baseUrl: url,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
    process.stdout.write(`gateway ${url}\n`);
    if (pricing.warning) process.stderr.write(`[harness] ${pricing.warning}\n`);
    for (const id of models) {
      const price = pricing.priceFor(id);
      const cost = price ? formatPrice(price) : "unknown (no price entry; costs show unknown)";
      process.stdout.write(`${id}  ${cost}\n`);
    }
    process.stdout.write(`(${models.length} model${models.length === 1 ? "" : "s"}; pass --model <id> to use one)\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
