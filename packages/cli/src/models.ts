import { formatPrice, listRemoteModels, loadPricing } from "@harness/core";
import { EXIT, describeError, exitCodeFor, hasJsonFlag, writeJsonLine } from "./exit.js";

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
  const json = hasJsonFlag(argv);
  let baseUrl: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--help" || token === "-h") {
      process.stdout.write(MODELS_USAGE);
      return 0;
    }
    if (token === "--json") {
      continue;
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
    process.stderr.write(
      "error: OPENAI_API_KEY is not set — export OPENAI_API_KEY=sk-... (optional: OPENAI_BASE_URL=https://your-gateway/v1), then run harness models\n",
    );
    return EXIT.environment;
  }
  const url = baseUrl ?? env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
  const pricing = loadPricing(deps.cwd ?? process.cwd());

  try {
    const models = await listRemoteModels({
      apiKey,
      baseUrl: url,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
    if (json) {
      writeJsonLine({
        gateway: url,
        models: models.map((id) => {
          const price = pricing.priceFor(id);
          return { id, price: price ? formatPrice(price) : null };
        }),
        count: models.length,
        ...(pricing.warning ? { warning: pricing.warning } : {}),
      });
      return 0;
    }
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
    process.stderr.write(`error: ${describeError(error)}\n`);
    return exitCodeFor(error);
  }
}
