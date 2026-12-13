import { resolve } from "node:path";
import { startBoardServer } from "./web/server.js";

export const WEB_USAGE = [
  "usage: harness web [--port 7788] [--host 127.0.0.1] [--cwd <dir>]",
  "",
  "  Starts a read-only local board for the threads, automations and memory of",
  "  <dir> (default: the current directory). Nothing is written: every non-GET",
  "  request answers 405, there are no file routes, and log text is escaped.",
  "",
  "  --host defaults to 127.0.0.1; pass another address only when you really",
  "  want the board reachable from the network. --port 0 picks any free port.",
  "",
].join("\n");

export interface WebCommandDeps {
  cwd?: string;
  /** Hard override for tests; the command otherwise binds until you stop it. */
  stopSignal?: AbortSignal;
  onListen?: (info: { host: string; port: number; url: string }) => void;
}

export async function runWebCommand(argv: string[], deps: WebCommandDeps = {}): Promise<number> {
  let port = 7788;
  let host = "127.0.0.1";
  let cwd = deps.cwd ?? process.cwd();

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--help" || token === "-h") {
      process.stdout.write(WEB_USAGE);
      return 0;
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

  let board;
  try {
    board = await startBoardServer({ workspace: resolve(cwd), host, port });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`error: ${message}\n`);
    return 3; // environment error: a busy port or an address we cannot bind
  }

  process.stdout.write(
    [
      `harness web  ${board.url}`,
      `workspace    ${resolve(cwd)}`,
      board.host === "127.0.0.1" || board.host === "localhost"
        ? "binding      loopback only (read-only board)"
        : `binding      ${board.host} — reachable from the network; the board is read-only but still exposes thread contents`,
      "routes       GET /  GET /t/<id>  GET /api/threads  GET /api/threads/<id>  GET /api/automations  GET /api/memory",
      "stop         Ctrl+C",
      "",
    ].join("\n"),
  );
  deps.onListen?.({ host: board.host, port: board.port, url: board.url });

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
