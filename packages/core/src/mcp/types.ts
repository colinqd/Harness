import { z } from "zod";

export const mcpTransportSchema = z.enum(["stdio", "http"]);

export const mcpServerSchema = z
  .object({
    name: z.string().min(1),
    transport: mcpTransportSchema,
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    url: z.string().min(1).optional(),
    env: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().default(true),
    /** Per-server request timeout; defaults to HARNESS_MCP_TIMEOUT_MS or 30s. */
    timeoutMs: z.number().int().min(100).optional(),
  })
  .superRefine((server, ctx) => {
    if (server.transport === "stdio" && !server.command) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["command"], message: "stdio servers need a command" });
    }
    if (server.transport === "http" && !server.url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["url"], message: "http servers need a url" });
    }
  });

export const mcpConfigSchema = z.object({
  servers: z.array(mcpServerSchema).default([]),
});

export type McpTransport = z.infer<typeof mcpTransportSchema>;
export type McpServerConfig = z.infer<typeof mcpServerSchema>;
export type McpConfig = z.infer<typeof mcpConfigSchema>;

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type McpServerState = "ok" | "failed" | "disabled";

export interface McpServerStatus {
  name: string;
  transport: McpTransport;
  status: McpServerState;
  /** Why the server is unusable; only set when status is `failed`. */
  error?: string;
  tools: McpToolInfo[];
  /** `mcp__<server>__*` prefix for permission rules. */
  prefix: string;
}
