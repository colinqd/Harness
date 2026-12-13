import { HarnessError } from "../errors.js";

export type ModelSource = "explicit" | "env" | "detected" | "default";

export interface ResolvedModel {
  model: string;
  source: ModelSource;
}

export interface ResolveModelInput {
  explicit?: string;
  envModel?: string;
  apiKey?: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
}

export interface ListModelsInput {
  apiKey?: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
}

export const DEFAULT_MODEL = "gpt-4o-mini";

const detectedCache = new Map<string, string>();

export function isModelForbiddenError(status: number, body: string): boolean {
  if (status !== 403) return false;
  return /无权访问模型|无权访问|model.*(?:not allowed|forbidden|access)|does not have access/i.test(body);
}

export function modelForbiddenMessage(model: string, detail?: string): string {
  const tail = detail && detail.trim() !== "" ? `（网关原文：${detail.trim().slice(0, 200)}）` : "";
  return (
    `网关拒绝模型 "${model}"：当前令牌无权访问它。` +
    "运行 `harness models` 查看可用模型，再用 `--model <id>` 指定。" +
    tail
  );
}

export async function listRemoteModels(input: ListModelsInput): Promise<string[]> {
  if (!input.apiKey) {
    throw new HarnessError(
      "未配置 OPENAI_API_KEY，无法列出远端模型；设置 key 与 OPENAI_BASE_URL 后再试",
      "model_no_key",
    );
  }
  const url = `${input.baseUrl.replace(/\/$/, "")}/models`;
  const fetchImpl = input.fetchImpl ?? fetch;
  const response = await fetchImpl(url, {
    headers: { authorization: `Bearer ${input.apiKey}` },
  });
  const text = await response.text();
  if (!response.ok) {
    if (isModelForbiddenError(response.status, text)) {
      throw new HarnessError(modelForbiddenMessage("(模型列表)", text), "model_forbidden");
    }
    throw new HarnessError(
      `获取模型列表失败：HTTP ${response.status} ${text.trim().slice(0, 200)}`,
      "model_list_failed",
    );
  }
  let parsed: { data?: Array<{ id?: unknown }> };
  try {
    parsed = JSON.parse(text) as { data?: Array<{ id?: unknown }> };
  } catch {
    throw new HarnessError("模型列表不是合法 JSON", "model_list_failed");
  }
  const models = (parsed.data ?? [])
    .map((item) => (typeof item.id === "string" ? item.id : undefined))
    .filter((id): id is string => id !== undefined && id !== "");
  if (models.length === 0) {
    throw new HarnessError("模型列表为空，网关没有返回任何模型 id", "model_list_empty");
  }
  return models;
}

/** --model > MODEL > first /models entry (cached in memory) > gpt-4o-mini. */
export async function resolveModel(input: ResolveModelInput): Promise<ResolvedModel> {
  const explicit = input.explicit?.trim();
  if (explicit) return { model: explicit, source: "explicit" };

  const envModel = input.envModel?.trim();
  if (envModel) return { model: envModel, source: "env" };

  if (input.apiKey) {
    const cacheKey = `${input.baseUrl.replace(/\/$/, "")}|${input.apiKey}`;
    const cached = detectedCache.get(cacheKey);
    if (cached) return { model: cached, source: "detected" };
    try {
      const models = await listRemoteModels({
        apiKey: input.apiKey,
        baseUrl: input.baseUrl,
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      });
      const first = models[0]!;
      detectedCache.set(cacheKey, first);
      return { model: first, source: "detected" };
    } catch {
      // a broken /models endpoint must not block the run; fall back to the default
    }
  }

  return { model: DEFAULT_MODEL, source: "default" };
}
