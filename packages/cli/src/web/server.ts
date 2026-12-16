import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { HarnessError } from "@harness/core";
import {
  appendWebAction,
  answerAsk,
  cancelThread,
  sendMessage,
  type WebActionKind,
} from "./actions.js";
import { readAutomations, readBoard, readMemory, readOverview, readThreadDetail, readThreads } from "./board.js";
import { renderApp, renderBoardPage, renderNotFoundPage } from "./html.js";

export interface BoardServerOptions {
  workspace: string;
  host?: string;
  port?: number;
  /** Present only with `--allow-write`: every write must echo it in X-Harness-Token. */
  writeToken?: string;
}

export interface BoardServer {
  server: Server;
  host: string;
  port: number;
  url: string;
  /** False for the default read-only board. */
  writable: boolean;
  close(): Promise<void>;
}

const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_BODY_BYTES = 64 * 1024;

export async function startBoardServer(options: BoardServerOptions): Promise<BoardServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 7788;
  const workspace = options.workspace;
  const writeToken = options.writeToken;

  if (writeToken !== undefined && !isLoopbackHost(host)) {
    throw new HarnessError(
      `--allow-write requires a loopback --host (got ${host}); a write console must not be reachable from the network`,
      "web_write_host",
    );
  }

  const server = createServer((request, response) => {
    void handle(request, response, { workspace, host, port: currentPort, writeToken }).catch((error: unknown) => {
      sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });

  let currentPort = port;
  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off("listening", onListening);
      if (error.code === "EADDRINUSE") {
        reject(
          new HarnessError(
            `${host}:${port} is already in use — stop the other process or pass --port <n> (try --port 0 for any free port)`,
            "web_port_in_use",
          ),
        );
        return;
      }
      reject(new HarnessError(`cannot listen on ${host}:${port}: ${error.message}`, "web_listen_failed"));
    };
    const onListening = (): void => {
      server.off("error", onError);
      const address = server.address();
      currentPort = typeof address === "object" && address ? address.port : port;
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  return {
    server,
    host,
    port: currentPort,
    url: `http://${host}:${currentPort}`,
    writable: writeToken !== undefined,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

interface RouteContext {
  workspace: string;
  host: string;
  port: number;
  writeToken?: string;
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function isLoopbackOrigin(origin: string, host: string, port: number): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  const name = parsed.hostname;
  if (!(name === "127.0.0.1" || name === "localhost" || name === "::1" || name === "[::1]")) return false;
  // A page served by another local port is still another origin: only this board may write.
  return parsed.port === String(port) || (parsed.port === "" && port === 80);
}

async function handle(request: IncomingMessage, response: ServerResponse, context: RouteContext): Promise<void> {
  const method = request.method ?? "GET";
  const url = new URL(request.url ?? "/", `http://${context.host}:${context.port}`);
  const path = url.pathname;

  if (method !== "GET" && method !== "HEAD") {
    await handleWrite(request, response, context, method, path);
    return;
  }

  if (path === "/") {
    const overview = readOverview(context.workspace);
    const requested = url.searchParams.get("thread") ?? overview.threads[0]?.id;
    const selected = requested ? readThreadDetail(context.workspace, requested) : undefined;
    sendHtml(
      response,
      200,
      renderApp({ overview, ...(selected ? { selected } : {}) }, { ...context, writable: context.writeToken !== undefined }),
    );
    return;
  }

  if (path === "/api/threads") {
    const overview = readOverview(context.workspace);
    const body = {
      threads: overview.threads,
      needsYou: overview.needsYou,
      daemon: overview.daemon,
      workspace: overview.workspace,
      total: overview.total.text,
      generatedAt: new Date().toISOString(),
    };
    sendJson(response, 200, context.writeToken === undefined ? body : { ...body, writable: true });
    return;
  }

  if (path === "/board") {
    const board = readBoard(context.workspace);
    sendHtml(response, 200, renderBoardPage(board, { ...context, writable: context.writeToken !== undefined }));
    return;
  }

  if (path === "/api/board") {
    // Same reader as the page, so the JSON and the HTML can never disagree about a group.
    sendJson(response, 200, readBoard(context.workspace));
    return;
  }

  if (path === "/api/automations") {
    sendJson(response, 200, { automations: readAutomations(context.workspace) });
    return;
  }

  if (path === "/api/memory") {
    sendJson(response, 200, { entries: readMemory(context.workspace) });
    return;
  }

  const threadApi = /^\/api\/threads\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.exec(path);
  if (threadApi) {
    const detail = readThreadDetail(context.workspace, decodeURIComponent(threadApi[1]!));
    if (!detail) {
      sendJson(response, 404, { error: `no such thread: ${threadApi[1]}` });
      return;
    }
    sendJson(response, 200, context.writeToken === undefined ? detail : { ...detail, writable: true });
    return;
  }

  const threadPage = /^\/t\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.exec(path);
  if (threadPage) {
    const id = decodeURIComponent(threadPage[1]!);
    if (!THREAD_ID.test(id)) {
      sendHtml(response, 404, renderNotFoundPage(path));
      return;
    }
    const detail = readThreadDetail(context.workspace, id);
    if (!detail) {
      sendHtml(response, 404, renderNotFoundPage(path));
      return;
    }
    sendHtml(
      response,
      200,
      renderApp({ overview: readOverview(context.workspace), selected: detail }, { ...context, writable: context.writeToken !== undefined }),
    );
    return;
  }

  // No static files and no downloads: everything else is simply not a page.
  if (path.startsWith("/api/")) sendJson(response, 404, { error: `no such endpoint: ${path}` });
  else sendHtml(response, 404, renderNotFoundPage(path));
}

const WRITE_ROUTES: Array<{ pattern: RegExp; action: WebActionKind }> = [
  { pattern: /^\/api\/threads\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/cancel$/, action: "cancel" },
  { pattern: /^\/api\/threads\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/message$/, action: "message" },
  { pattern: /^\/api\/threads\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/decision$/, action: "decision" },
];

async function handleWrite(
  request: IncomingMessage,
  response: ServerResponse,
  context: RouteContext,
  method: string,
  path: string,
): Promise<void> {
  const route = WRITE_ROUTES.map((entry) => ({ entry, match: entry.pattern.exec(path) })).find(
    (item) => item.match !== null,
  );

  if (context.writeToken === undefined) {
    // The default board keeps its old contract: no write route exists at all.
    response.setHeader("allow", "GET, HEAD");
    sendJson(response, 403, {
      error: `${method} is not allowed; this board is read-only (start it with --allow-write)`,
    });
    return;
  }

  if (method !== "POST") {
    response.setHeader("allow", "POST");
    sendJson(response, 405, { error: `${method} is not allowed; write endpoints accept POST` });
    return;
  }

  const origin = request.headers.origin;
  if (origin !== undefined && typeof origin === "string" && !isLoopbackOrigin(origin, context.host, context.port)) {
    sendJson(response, 403, { error: `origin ${origin} is not this board; cross-origin writes are refused` });
    return;
  }

  const token = request.headers["x-harness-token"];
  if (typeof token !== "string" || !safeEqual(token, context.writeToken)) {
    sendJson(response, 403, { error: "missing or wrong X-Harness-Token" });
    return;
  }

  if (!route || route.match === null) {
    sendJson(response, 404, { error: `no such write endpoint: ${path}` });
    return;
  }

  const threadId = decodeURIComponent(route.match[1]!);
  const action = route.entry.action;
  const ip = request.socket.remoteAddress ?? "unknown";

  let body: Record<string, unknown> = {};
  if (action !== "cancel") {
    const parsed = await readJsonBody(request);
    if (!parsed.ok) {
      appendWebAction({ workspace: context.workspace, action, threadId, ip, ok: false, detail: parsed.error });
      sendJson(response, parsed.status, { error: parsed.error });
      return;
    }
    body = parsed.body;
  }

  try {
    const result =
      action === "cancel"
        ? cancelThread(context.workspace, threadId, typeof body.reason === "string" ? body.reason : undefined)
        : action === "message"
          ? sendMessage(context.workspace, threadId, requireString(body.text, "text"))
          : answerAsk(context.workspace, threadId, requireString(body.askId, "askId"), requireString(body.answer, "answer"));
    appendWebAction({
      workspace: context.workspace,
      action,
      threadId,
      ip,
      ok: true,
      ...(result.detail ? { detail: result.detail } : {}),
    });
    sendJson(response, 200, { ok: true, action, thread: result.thread, ...(result.detail ? { detail: result.detail } : {}) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = (error as { code?: unknown } | null)?.code;
    appendWebAction({ workspace: context.workspace, action, threadId, ip, ok: false, detail: message });
    const status = code === "thread_not_found" ? 404 : code === "thread_archived" ? 409 : 400;
    sendJson(response, status, { error: message, ...(typeof code === "string" ? { code } : {}) });
  }
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new HarnessError(`field ${field} must be a non-empty string`, "web_write_body");
  }
  return value;
}

async function readJsonBody(
  request: IncomingMessage,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: `request body is larger than ${MAX_BODY_BYTES} bytes` };
    }
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text === "") return { ok: true, body: {} };
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "request body must be a JSON object" };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch (error) {
    return { ok: false, status: 400, error: `request body is not JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Length-safe comparison: a token guess should not leak its prefix through timing. */
function safeEqual(given: string, expected: string): boolean {
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let index = 0; index < given.length; index += 1) diff |= given.charCodeAt(index) ^ expected.charCodeAt(index);
  return diff === 0;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
    "x-content-type-options": "nosniff",
  });
  response.end(payload);
}

function sendHtml(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}
