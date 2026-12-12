import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { HarnessError } from "../errors.js";
import type { ToolContext, ToolDefinition, ToolResult, ToolSpec } from "../types.js";
import { toDisplayPath } from "./path.js";

export interface ToolRegistryOptions {
  maxOutputChars?: number;
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition<never>>();
  private readonly maxOutputChars: number;

  constructor(options: ToolRegistryOptions = {}) {
    this.maxOutputChars = options.maxOutputChars ?? 12_000;
  }

  register<Input>(tool: ToolDefinition<Input>): this {
    if (this.tools.has(tool.name)) throw new HarnessError(`tool already registered: ${tool.name}`, "tool_duplicate");
    this.tools.set(tool.name, tool as unknown as ToolDefinition<never>);
    return this;
  }

  get(name: string): ToolDefinition<unknown> | undefined {
    return this.tools.get(name) as ToolDefinition<unknown> | undefined;
  }

  list(): ToolDefinition<unknown>[] {
    return [...this.tools.values()] as ToolDefinition<unknown>[];
  }

  specs(): ToolSpec[] {
    return this.list().map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: toJsonSchema(tool),
    }));
  }

  async execute(
    name: string,
    rawInput: unknown,
    ctx: ToolContext,
    callId: string,
  ): Promise<ToolResult> {
    const tool = this.get(name);
    if (!tool) return { content: `unknown tool: ${name}`, isError: true };

    const parsed = tool.inputSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`)
        .join("; ");
      return { content: `invalid input for ${name}: ${details}`, isError: true };
    }

    let result: ToolResult;
    try {
      result = await tool.execute(parsed.data, ctx);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result = { content: `tool ${name} failed: ${message}`, isError: true };
    }

    return this.applyOutputBudget(result, ctx, callId);
  }

  private applyOutputBudget(result: ToolResult, ctx: ToolContext, callId: string): ToolResult {
    if (result.content.length <= this.maxOutputChars) return result;

    const headSize = Math.floor(this.maxOutputChars * 0.7);
    const tailSize = Math.floor(this.maxOutputChars * 0.2);
    mkdirSync(ctx.overflowDir, { recursive: true });
    const overflowPath = join(ctx.overflowDir, `${callId}.txt`);
    writeFileSync(overflowPath, result.content, "utf8");
    const relative = toDisplayPath(ctx.workspace, overflowPath);
    const marker = `[output truncated: ${result.content.length} chars total; full output saved to ${relative}]`;
    return {
      ...result,
      content: `${result.content.slice(0, headSize)}\n\n${marker}\n\n${result.content.slice(-tailSize)}`,
      metadata: { ...result.metadata, truncated: true, overflowPath: relative, originalChars: result.content.length },
    };
  }
}

function toJsonSchema(tool: ToolDefinition<unknown>): Record<string, unknown> {
  try {
    const schema = z.toJSONSchema(tool.inputSchema, { io: "input", target: "draft-7" }) as Record<string, unknown>;
    delete schema.$schema;
    return schema;
  } catch {
    return { type: "object", additionalProperties: true };
  }
}
