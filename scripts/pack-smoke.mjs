#!/usr/bin/env node
/**
 * Package smoke test: proves the packed tarball is installable and runnable
 * without the workspace, a network, or an API key.
 *
 * Run after `pnpm build` (or via `pnpm pack:smoke`, which does it all).
 */
import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const npx = process.platform === "win32" ? "npx.cmd" : "npx";

const work = mkdtempSync(join(tmpdir(), "harness-pack-smoke-"));
const tarballDir = join(work, "tarball");
const appDir = join(work, "app");
mkdirSync(tarballDir, { recursive: true });
mkdirSync(appDir, { recursive: true });

// Empty strings would override the defaults and fail config validation, so the
// provider-related variables are removed instead of blanked.
const clean = { ...process.env, CI: "true", HARNESS_FORCE_MOCK: "1" };
for (const key of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "MODEL", "HARNESS_MODEL", "HARNESS_PROVIDER"]) delete clean[key];
Object.assign(clean, {
  npm_config_offline: "true",
  npm_config_yes: "true",
  npm_config_audit: "false",
  npm_config_fund: "false",
});

try {
  step("build (tsc -b)");
  const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(tsc)) throw new Error("typescript is not installed; run pnpm install first");
  run(process.execPath, [tsc, "-b"], root, clean);

  step("pack workspace into dist-pkg");
  run(process.execPath, [join(root, "scripts", "pack.mjs")], root, clean);

  step("npm pack");
  run(npm, ["pack", join(root, "dist-pkg"), "--pack-destination", tarballDir, "--silent"], root, clean);
  const tarball = readdirSync(tarballDir).find((name) => name.endsWith(".tgz"));
  if (!tarball) throw new Error(`npm pack produced no tarball in ${tarballDir}`);
  say(`${tarball}`);

  step("install the tarball offline into a clean project");
  run(npm, ["install", join(tarballDir, tarball), "--no-audit", "--no-fund", "--offline", "--loglevel=error"], appDir, clean);

  step('npx harness --headless "say hi" --provider mock');
  const output = run(npx, ["harness", "--headless", "say hi", "--provider", "mock"], appDir, clean);
  const text = output.stdout.trim();
  say(text);
  if (!/^hi$/m.test(text)) throw new Error(`expected "hi" in the output, got: ${JSON.stringify(text)}`);

  process.stdout.write("\npack smoke ok\n");
} finally {
  rmSync(work, { recursive: true, force: true });
}

function step(name) {
  process.stdout.write(`\n[pack-smoke] ${name}\n`);
}

function say(message) {
  process.stdout.write(`  ${message.replace(/\n/g, "\n  ")}\n`);
}

function run(command, args, cwd, env) {
  try {
    // npm/npx ship as .cmd shims on Windows, which need a shell; quote spaced args then.
    const viaShell = process.platform === "win32" && command.endsWith(".cmd");
    const stdout = viaShell
      ? execSync([command, ...args.map((arg) => (arg.includes(" ") ? `"${arg}"` : arg))].join(" "), {
          cwd,
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        })
      : execFileSync(command, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { stdout };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const stderr = typeof error === "object" && error !== null && "stderr" in error ? String(error.stderr) : "";
    throw new Error(`${command} ${args.join(" ")} failed: ${detail}${stderr ? `\n${stderr}` : ""}`);
  }
}
