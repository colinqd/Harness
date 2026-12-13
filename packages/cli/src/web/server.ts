import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { HarnessError } from "@harness/core";
import { readAutomations, readMemory, readOverview, readThreadDetail, readThreads } from "./board.js";
import { renderNotFoundPage, renderOverviewPage, renderThreadPage } from "./html.js";

export interface BoardServerOptions {
  workspace: string;
  host?: string;
  port?: number;
}

export interface BoardServer {
  server: Server;
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
}

const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export async function startBoardServer(options: BoardServerOptions): Promise<BoardServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 7788;
  const workspace = options.workspace;

  const server = createServer((request, response) => {
    try {
      handle(request, response, { workspace, host, port: currentPort });
    } catch (error) {
      sendJson(response, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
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
}

function handle(request: IncomingMessage, response: ServerResponse, context: RouteContext): void {
  const method = request.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    // The board is read-only by construction: no write route exists at all.
    response.setHeader("allow", "GET, HEAD");
    sendJson(response, 405, { error: `${method} is not allowed; this board is read-only` });
    return;
  }

  const url = new URL(request.url ?? "/", `http://${context.host}:${context.port}`);
  const path = url.pathname;

  if (path === "/") {
    sendHtml(response, 200, renderOverviewPage(readOverview(context.workspace), context));
    return;
  }

  if (path === "/api/threads") {
    sendJson(response, 200, { threads: readThreads(context.workspace), generatedAt: new Date().toISOString() });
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
    sendJson(response, 200, detail);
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
    sendHtml(response, 200, renderThreadPage(detail, context));
    return;
  }

  // No static files and no downloads: everything else is simply not a page.
  if (path.startsWith("/api/")) sendJson(response, 404, { error: `no such endpoint: ${path}` });
  else sendHtml(response, 404, renderNotFoundPage(path));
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
