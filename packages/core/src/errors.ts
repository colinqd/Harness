export class HarnessError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "HarnessError";
  }
}

export class ToolInputError extends HarnessError {
  constructor(message: string) {
    super(message, "tool_input");
    this.name = "ToolInputError";
  }
}

export class PathEscapeError extends HarnessError {
  constructor(target: string) {
    super(`path escapes workspace: ${target}`, "path_escape");
    this.name = "PathEscapeError";
  }
}

export class ProviderError extends HarnessError {
  constructor(message: string, code = "provider_error") {
    super(message, code);
    this.name = "ProviderError";
  }
}
