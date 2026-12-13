import {
  Agent,
  MockProvider,
  OpenAIProvider,
  PermissionEngine,
  createDefaultRegistry,
  createSafetyPolicy,
  type AgentEvent,
  type ApprovalHandler,
  type HarnessConfig,
  type Provider,
  type Session,
} from "@harness/core";

export interface ProviderBundle {
  provider: Provider;
  notice?: string;
}

export function createProvider(config: HarnessConfig): ProviderBundle {
  if (process.env.HARNESS_FORCE_MOCK === "1") {
    return { provider: new MockProvider() };
  }
  if (config.provider === "openai") {
    if (!config.apiKey) {
      return {
        provider: new MockProvider(),
        notice: "[harness] OPENAI_API_KEY is not set; falling back to the mock provider",
      };
    }
    return {
      provider: new OpenAIProvider({
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        model: config.model,
        timeoutMs: config.timeoutMs,
        stream: config.stream,
      }),
    };
  }
  return { provider: new MockProvider() };
}

export interface CreateAgentOptions {
  config: HarnessConfig;
  provider: Provider;
  session: Session;
  onEvent?: (event: AgentEvent) => void;
  approval?: ApprovalHandler;
  autoApprove?: boolean;
}

export function createAgent(options: CreateAgentOptions): Agent {
  const tools = createDefaultRegistry({ maxOutputChars: options.config.toolOutputLimit });
  const approval: ApprovalHandler | undefined =
    options.approval ?? (options.autoApprove ? async () => true : undefined);
  const permissions = new PermissionEngine({
    policy: createSafetyPolicy({ mode: options.config.safety.mode }),
    ...(approval ? { approval } : {}),
  });

  return new Agent({
    config: options.config,
    provider: options.provider,
    tools,
    permissions,
    session: options.session,
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
  });
}

export function describeTools(registry = createDefaultRegistry()): string {
  return registry
    .list()
    .map((tool) => `  ${tool.name.padEnd(6)} ${tool.risk.padEnd(6)} ${tool.description}`)
    .join("\n");
}

