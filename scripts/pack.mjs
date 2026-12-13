#!/usr/bin/env node
/**
 * Builds a self-contained installable package out of the compiled workspace.
 *
 * `npm pack` is the acceptance test of a package: it must run with `npx harness`
 * on a machine that never saw this repo. The workspace layout (pnpm links,
 * workspace protocol, a shared `@harness/core`) does not survive packing, so we
 * assemble a flat copy where every cross-package import is relative and `zod` is
 * vendored — that keeps the tarball dependency-free and installable offline.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "..");
const out = join(root, "dist-pkg");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

for (const pkg of ["core", "cli"]) {
  if (!existsSync(join(root, "packages", pkg, "dist"))) {
    throw new Error(`packages/${pkg}/dist is missing; run the build first`);
  }
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

copyDir(join(root, "packages", "core", "dist"), join(out, "core"));
copyDir(join(root, "packages", "cli", "dist"), join(out, "cli"));
const zodDir = dirname(createRequire(join(root, "packages", "core", "package.json")).resolve("zod"));
copyDir(zodDir, join(out, "vendor", "zod"));

const vendorEntry = join(out, "vendor", "zod", "index.js");
let rewritten = 0;
for (const file of walk(join(out, "core"))) {
  rewritten += rewriteSpecifier(file, "zod", relativeSpecifier(file, vendorEntry));
}
for (const file of walk(join(out, "cli"))) {
  rewritten += rewriteSpecifier(file, "@harness/core", relativeSpecifier(file, join(out, "core", "index.js")));
}

const binDir = join(out, "bin");
mkdirSync(binDir, { recursive: true });
writeFileSync(join(binDir, "harness.js"), '#!/usr/bin/env node\nimport "../cli/index.js";\n', { mode: 0o755 });

const manifest = {
  name: "harness",
  version,
  private: false,
  description: "Terminal coding agent skeleton with an event-sourced session log, permissions and local change gate",
  type: "module",
  bin: { harness: "./bin/harness.js" },
  files: ["bin", "cli", "core", "vendor", "README.md"],
  engines: { node: ">=22.12" },
  keywords: ["agent", "cli", "coding-agent", "llm"],
  license: "MIT",
};
writeFileSync(join(out, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
if (existsSync(join(root, "README.md"))) cpSync(join(root, "README.md"), join(out, "README.md"));

process.stdout.write(`packed ${out} (${rewritten} import specifiers rewritten)\n`);

function copyDir(from, to) {
  cpSync(from, to, { recursive: true, dereference: true });
}

/** Every `.js`/`.d.ts` under a directory, recursively. */
function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* walk(path);
    else if (name.endsWith(".js")) yield path;
  }
}

/** `from "../vendor/zod/index.js"` needs a path relative to the importing file. */
function relativeSpecifier(file, target) {
  const rel = relative(dirname(file), target).split(sep).join("/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

function rewriteSpecifier(file, specifier, replacement) {
  const source = readFileSync(file, "utf8");
  const next = source.replaceAll(`"${specifier}"`, `"${replacement}"`);
  if (next === source) return 0;
  writeFileSync(file, next);
  return 1;
}
