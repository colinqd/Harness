# 打包与安装形态

> 对应代码：`scripts/pack.mjs`、`scripts/pack-smoke.mjs`、`.github/workflows/ci.yml`。
> 目标：`npx harness …` 与 `npm i -g harness` 都能在一台没克隆过仓库的机器上跑起来。

## 1. 为什么需要一层「打包」而不是直接 `npm pack`

workspace 里有两个包：`@harness/core` 与 `@harness/cli`，二者用 pnpm 的 `workspace:*` 协议互相引用。这种引用只在仓库内成立：

- `workspace:*` 在安装时会被替换成本地目录，tarball 里没法保留；
- 即使写成 `file:`，`npm i <tgz>` 也找不到那个目录；
- pnpm 的 `node_modules/.pnpm` 布局在打包后不存在，符号链接更不会被 npm 处理。

所以 `scripts/pack.mjs` 生成一个**扁平的、自包含的** `dist-pkg/`：

```text
dist-pkg/
  package.json          name=harness, bin={harness:"./bin/harness.js"}, 无 dependencies
  bin/harness.js        #!/usr/bin/env node  →  import "../cli/index.js"
  cli/                  packages/cli/dist 的副本
  core/                 packages/core/dist 的副本
  vendor/zod/           从 workspace 里解析出来的 zod 包原样副本
  README.md
```

两处改写（共 27 个 import）：`cli/**` 里的 `"@harness/core"` → 指到 `../core/index.js` 的相对路径；`core/**` 里的 `"zod"` → `../vendor/zod/index.js`。路径按每个文件的目录深度计算，所以嵌套目录（`core/agent/`、`core/providers/`）也对。

**代价**：包体积 1.3MB（zod 占大头）；升级 zod 需要重新打包；`vendor/zod` 里的文件不参与我们的类型检查。**收益**：安装无网络依赖、无版本漂移、CI 可以完全离线验证。

没有引入打包器（esbuild/rollup）是刻意的：这项任务不值得再多一个构建依赖和一条构建管线，`tsc -b` + 一次路径改写已经足够，而且改写在打包脚本里是可读的十行代码。

## 2. shebang

`packages/cli/src/index.ts` 第一行就是 `#!/usr/bin/env node`，`tsc` 会保留它，因此 `packages/cli/dist/index.js` 本身可执行（`node packages/cli/dist/index.js --version` 可用），workspace 包的 `bin` 直接指向它。`dist-pkg/bin/harness.js` 也带 shebang，并用 `0o755` 写入，这样 `npm pack` 出的 tarball 在 Unix 上保留可执行位。

## 3. `pnpm pack:smoke` 做了什么

```text
[pack-smoke] build (tsc -b)                 # 用仓库内的 typescript，不需要全局 tsc/pnpm
[pack-smoke] pack workspace into dist-pkg
[pack-smoke] npm pack  →  harness-0.1.0.tgz
[pack-smoke] install the tarball offline into a clean project
[pack-smoke] npx harness --headless "say hi" --provider mock
  hi
pack smoke ok
```

细节：

- 临时目录用 `mkdtemp`，结束后删除；不污染仓库（`dist-pkg/`、`*.tgz` 已 gitignore）。
- 安装时带 `--offline` 与 `npm_config_offline=true`：**如果包偷偷依赖了没声明的包，这一步就会失败**，这正是它比「本地 `node dist` 跑一下」更有价值的地方。
- 子进程环境里删掉 `OPENAI_API_KEY`/`OPENAI_BASE_URL`/`MODEL`/`HARNESS_PROVIDER`，并设 `HARNESS_FORCE_MOCK=1`：空字符串会覆盖默认值并让配置校验失败（`baseUrl` 不是合法 URL），所以是删除而不是置空——这条是踩过一次的坑。
- 断言输出**整行**等于 `hi`（`/^hi$/m`），不是包含子串，避免版本号之类的输出混过去。
- Windows 上 `npm`/`npx` 是 `.cmd`，`execFileSync` 直接调用会 `EINVAL`，所以 `.cmd` 走 `execSync` + 给含空格的参数加引号；Unix 走 `execFileSync`，不经过 shell。

## 4. CI

`build-test` job 在 `test` 之后加一步：

```yaml
- name: Pack smoke
  run: npx --yes pnpm@10.18.3 pack:smoke
  env:
    CI: "true"
```

它不联网（离线安装）、不要 key（强制 mock），跑一次约 20 秒。为什么放在 CI 而不是只在本地跑：打包最容易在「没人本地打」的时候悄悄坏掉——改了个导入路径、把 `zod` 换成别的库、忘了构建——这些都是 PR 阶段就该失败的。

## 5. 边界

- 只发布 CLI；`@harness/core` 没有单独发包，也没有 `exports` 之外的 API 承诺。
- 没有签名、没有 provenance、没有自动发布流水线：`npm publish` 由人工执行（本仓库不配置 token）。
- 版本号目前由根 `package.json` 一处驱动，`pack.mjs` 读它写进 `dist-pkg/package.json`；两个子包版本号不参与发布。
