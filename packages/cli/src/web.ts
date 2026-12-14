import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { startBoardServer } from "./web/server.js";

export const WEB_USAGE = [
  "usage: harness web [--port 7788] [--host 127.0.0.1] [--cwd <dir>] [--allow-write]",
  "",
  "  Starts a local board for the threads, automations and memory of <dir>",
  "  (default: the current directory). Read-only by default: every non-GET",
  "  request answers 403, there are no file routes, and log text is escaped.",
  "",
  "  --allow-write  enable cancel / message / answer-ask. Generates a one-time",
  "                 token, prints http://127.0.0.1:<port>/?token=… and requires",
  "                 that token in X-Harness-Token on every write. Writes are",
  "                 refused from any Origin that is not this board, and the",
  "                 command refuses a non-loopback --host.",
  "",
  "  --host defaults to 127.0.0.1; pass another address only when you really",
  "  want the board reachable from the network. --port 0 picks any free port.",
  "",
].join("\n");

export interface WebCommandDeps {
  cwd?: string;
  /** Hard override for tests; the command otherwise binds until you stop it. */
  stopSignal?: AbortSignal;
  onListen?: (info: { host: string; port: number; url: string; token?: string }) => void;
}

/** A URL-safe secret with 192 bits of entropy; nobody can guess it in one session. */
export function createWriteToken(): string {
  return randomBytes(24).toString("base64url");
}

export async function runWebCommand(argv: string[], deps: WebCommandDeps = {}): Promise<number> {
  let port = 7788;
  let host = "127.0.0.1";
  let cwd = deps.cwd ?? process.cwd();
  let allowWrite = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--help" || token === "-h") {
      process.stdout.write(WEB_USAGE);
      return 0;
    }
    if (token === "--allow-write") {
      allowWrite = true;
      continue;
    }
    if (token === "--port" || token.startsWith("--port=")) {
      const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : argv[(index += 1)];
      if (!value) {
        process.stderr.write(`error: --port requires a number\n\n${WEB_USAGE}`);
        return 2;
      }
      port = Number(value);
      if (!Number.isInteger(port) || port < 0 || port > 65_535) {
        process.stderr.write(`error: --port must be an integer between 0 and 65535, got ${value}\n`);
        return 2;
      }
      continue;
    }
    if (token === "--host" || token.startsWith("--host=")) {
      const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : argv[(index += 1)];
      if (!value) {
        process.stderr.write(`error: --host requires an address\n\n${WEB_USAGE}`);
        return 2;
      }
      host = value;
      continue;
    }
    if (token === "--cwd" || token.startsWith("--cwd=")) {
      const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : argv[(index += 1)];
      if (!value) {
        process.stderr.write(`error: --cwd requires a path\n\n${WEB_USAGE}`);
        return 2;
      }
      cwd = value;
      continue;
    }
    process.stderr.write(`error: unknown option ${token}\n\n${WEB_USAGE}`);
    return 2;
  }

  const writeToken = allowWrite ? createWriteToken() : undefined;

  let board;
  try {
    board = await startBoardServer({
      workspace: resolve(cwd),
      host,
      port,
      ...(writeToken ? { writeToken } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`error: ${message}\n`);
    return 3; // environment error: a busy port, an address we cannot bind, or a write console off loopback
  }

  const url = writeToken ? `${board.url}/?token=${writeToken}` : board.url;
  process.stdout.write(
    [
      `harness web  ${url}`,
      `workspace    ${resolve(cwd)}`,
      board.host === "127.0.0.1" || board.host === "localhost"
        ? "binding      loopback only"
        : `binding      ${board.host} — reachable from the network`,
      board.writable
        ? "mode         read + write (token in the URL; X-Harness-Token required on every POST)"
        : "mode         read-only (no write route exists; --allow-write enables cancel/message/decision)",
      "routes       GET /  GET /t/<id>  GET /api/threads  GET /api/threads/<id>  GET /api/automations  GET /api/memory",
      ...(board.writable
        ? [
            "write        POST /api/threads/<id>/cancel · /message · /decision",
            "audit        every write appends .harness/web-actions.jsonl (action, threadId, ip, ok)",
            "token        printed once above; the page keeps it in memory and never renders it into HTML",
          ]
        : []),
      "stop         Ctrl+C",
      "",
    ].join("\n"),
  );
  deps.onListen?.({
    host: board.host,
    port: board.port,
    url: board.url,
    ...(writeToken ? { token: writeToken } : {}),
  });

  if (deps.stopSignal) {
    await new Promise<void>((resolveStop) => {
      if (deps.stopSignal!.aborted) resolveStop();
      else deps.stopSignal!.addEventListener("abort", () => resolveStop(), { once: true });
    });
    await board.close();
    return 0;
  }

  await new Promise<void>((resolveStop) => {
    const stop = (): void => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolveStop();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
  await board.close();
  return 0;
}
