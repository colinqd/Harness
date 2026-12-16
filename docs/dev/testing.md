# 测试指南

## 1. 原则

- **离线**：`pnpm test` 不访问网络、不需要 API key、不读写用户真实目录。
- **行为优先**：断言“发生了什么”（事件、文件、退出码），不只断言最终字符串。
- **确定性**：MockProvider 脚本化；时间/随机 id 不作为断言目标；临时目录隔离。
- **快**：当前 38 个文件 / 259 条测试，全量约 40 秒（冷启动更慢）；bash 与 stdio 子进程是主要耗时，避免 sleep。

## 2. 测试分层

| 层 | 文件 | 关注点 |
| --- | --- | --- |
| 纯函数/策略 | `tests/context.test.ts`、`tests/permissions.test.ts` | 预算、压缩、allow/ask/deny |
| 工具集成 | `tests/tools.test.ts` | 文件读写、glob、bash、越界、截断 |
| 执行后端 | `tests/sandbox.test.ts` | realpath、taskkill 树回收、AbortSignal、64KB 中文截断、env 白名单；Windows Job Object 用例先给子进程 5 秒启动窗口、再用轮询等 pid 文件与进程消失（固定 1 秒在并发负载下会假失败） |
| 会话 | `tests/session.test.ts` | append、恢复、损坏行、fork、id 校验 |
| Agent 循环 | `tests/agent.test.ts` | 工具回传、拒绝、未知工具、maxSteps、中断、恢复 |
| Provider | `tests/openai-provider.test.ts` | 请求映射、响应解析、HTTP 错误 |
| Provider 稳定性 | `tests/provider-resilience.test.ts` | 429/5xx/网络重试、退避与 Retry-After、403/401 不重试、超时、`provider_retry` 事件 |
| Provider 流式 | `tests/provider-stream.test.ts` | SSE 拆帧、tool_call 聚合、断流保留部分文本、`--no-stream` 路径、Agent 的 `assistant_delta` |
| CLI 渲染 | `tests/render.test.ts` | 增量文本只打印一次、重试提示一行 |
| CLI 模型解析 | `tests/cli-model-paths.test.ts` | thread/crew 走同一工厂、检测模型写进事件、403 → failed |
| 自动化服务定义 | `tests/service.test.ts` | systemd/launchd/schtasks 关键字段、非支持平台报错、`--write` 不覆盖 |
| 并行 e2e | `scripts/e2e-parallel.mjs` | 3 线程并行各自 worktree、逐个门禁合并、同文件第二次合并必须被拒 |
| 轨迹回放与分叉 | `tests/trace.test.ts` | `replay` 输出 turn/step 与每步成败、`--step N` 只打该步（含完整输入输出）、`--json` 可解析、`fork` 复制到切点并在独立 worktree 里重建为 waiting（`forkedFrom` + `forked_from` 事件、源线程不动）、运行中的线程拒绝 fork、`diff` 找到首个分歧步 |
| 门禁路径白名单 | `tests/gate-paths.test.ts` | 只改白名单内文件可合并、多出 `_tmp_check.mjs` 被 `gate_path_not_allowed` 拒并列出该文件与其提交、`src/**` 不覆盖根文件也不覆盖 `srcx/`、被拒后 base 不动、`init` 模板带默认 `["src/**","tests/**","docs/**"]`；内建规则：空 `allowedPaths` 仍拒仓库根 `_*` 并在信息里标 `built-in rule`、子目录同名文件不动、普通配置/技能改动不拒、`allowRootScratchFiles: true` 放行、配置了 `allowedPaths`（含 `**`）时内建规则叠加生效 |
| 工作区残留 | `tests/workspace-dirty.test.ts` | run 前后对比未跟踪文件、事件带路径/字节数/来源（`write`/`edit`/`shell`）、write 与 edit 都算「工具创建」、bash 重定向算 `shell`、两类混合时顺序与计数正确、没有新增不写事件、非 git 目录跳过不报错、CLI 收尾行与 web 时间线（`shell` 类才进 `warn` 组）都能看到；scratch 名或 `allowedPaths` 之外的文件会额外打印「这些文件也会被合并」的 hint |
| 拒绝建议 | `tests/refusal-advice.test.ts` | 破坏性命令（`del`/`rm`/`mv`/重定向/`git reset`）不给白名单建议、任意代码（`node -e`/`python -c`/`powershell -Command`/`bash -c`）指向脚本文件、普通命令给精确前缀、组合命令给拆分提示且**优先**（链里含任意代码或文件操作时两条提示都给） |
| 硬任务 e2e | `scripts/e2e-hard.mjs` | crew 线程 + 冷上下文子代理跨文件改动（done_criteria 按文件）、**必需**三个文件必须变化、`read` 与 `bash` 成功且文件变更（`write` 或 `edit`，分别统计次数）、失败调用带完整原因、compaction 如实报告、门禁 ff 合并后仍绿；默认要求 crew 真的派子代理（`--no-delegate` 接受自己干完、仍验三文件与门禁）；额外文件按位置判：`tests/` 下的打印 warning 不判失败（真模型留下过 `tests/_tmp_check.test.js`），`src/` 下的直接失败，其他地方忽略；`allowedCommands` 含 `npm test`/`node --test`/`npx vitest run`，被拒时打印**完整命令**与「该往哪个配置项加哪一条」，失败汇总再重复一次并写 `<temp>/refusals.txt`（一行一条完整命令）；失败时保留临时仓库并打印路径，`--keep` 成功也保留；`HARNESS_E2E_HARD_SCENARIO=write-only` 是「三个 write、没有 edit、先失败一次 bash、再被拒一次」的真模型形状回归，`=extra-test-file` 是「留下临时测试文件」的那一种 |
| MCP | `tests/mcp.test.ts` + `tests/fixtures/fake-mcp-server.mjs` | stdio 全链路、默认 ask 与前缀规则、崩溃隔离、超时、http SSE、Agent 调用 |
| Hooks | `tests/hooks.test.ts` | preToolUse 改写/拒绝、postToolUse 改写、userPrompt 上下文、抛异常与超时的 fail-closed、failOpen 放行 |
| 技能 | `tests/skills.test.ts` + `tests/instructions.test.ts` | 三层优先级与来源、frontmatter 缺失报错、只注入索引、`when` 相关标注、`show` 正文、坏文件不牵连 |
| 初始化 | `tests/init.test.ts` | 生成七个骨架文件、已存在不覆盖、`--force` 覆盖、生成后 skills/plugins 可见、二次运行幂等、mock 真调 `plugin__example__word_count` |
| 插件 | `tests/plugins.test.ts` | 工具注册与 schema 校验、非法 schema 跳过、重名拒绝、high 默认 ask、allow/deny 前缀、异常与超时结构化 |
| Doctor | `tests/doctor.test.ts` | 全 ok 退出 0、缺 key 是 warn、worktree 失败 fail+建议、`--json` 字段 |
| CLI 契约 | `tests/cli-json-exit.test.ts` | 五类 `--json` 字段、0/1/2/3 退出码、无 stack、环境错误提示 |
| 桌面外壳 | `tests/desktop.test.ts` | `--no-open` 只起服务、开窗命令与窗口尺寸、找不到浏览器回落默认、shortcut 默认只打印、`--yes` 写 .cmd + 调 PowerShell 建 .lnk、不覆盖 |
| Web 控制台（写） | `tests/web-write.test.ts` | 默认只读 403 不写事件、令牌缺失/错误 403、cancel/message/decision 落现有事件并唤醒、外来 Origin 拒绝、令牌不进 HTML、`web-actions.jsonl` 审计 |
| 工具白名单 | `tests/allowed-tools.test.ts` | `spawn_subagent` 写进 `allowedTools` 后 standard + auto-read 下真派出子代理并拿到 Report、不写则被拒且文案指向 `allowedTools`、deny 规则命中仍然不批、interactive 不自动批、`mcp__`/`plugin__` 全名可写且不做前缀匹配、未知名字只 warn 不报错 |
| 命令白名单 | `tests/allowed-commands.test.ts` | `npm test` 命中并被批（审计记 `allowedBy`）、`npm test -- --watch` 前缀命中、`npm test; rm -rf x` / `npm test \| tee out` / `$(...)` / 重定向都不批、deny 规则优先、interactive 下不批、从 `.harness/config.json` 读出并生效 |
| 命令三分类 | `tests/bash-classify.test.ts` | `ls`/`git status`/`cat a \| grep b` 被判只读并批准、`echo hi > f`、`rm -rf x`、`cat a \| tee b`、`git commit`、`$(whoami)`、`./script.sh` 全部不批、`sudo`/绝对路径/`find -delete`/`npm test` 不判只读、`auto` 只在 `permissive` 下放行 high-risk bash |
| 审批策略 | `tests/approval-policy.test.ts` | interactive 下 ask 失败且文案带 `--approval auto-read` / `--yes`、四层优先级、auto-read 只放行只读、auto 放行写但仍拒绝 deny 规则、线程事件记录策略且子线程继承、离线 crew 在 auto 下能跑 bash、high-risk 在 standard 下即使 auto 也不批 |
| 换行 | `tests/eol.test.ts` | CRLF 文件用 LF 的 old_string 能命中并回写 CRLF、LF 保持 LF、孤立 `\r` 不被当换行、read 的 `originalEol` 元数据、worktree 写出 `core.autocrlf=false` / `core.eol=lf`、`workspace_config` 事件 |
| 平台 shell | `tests/bash-shell.test.ts` | Windows 上 `;` / `$(` 被执行前拒绝且文案含 `&&`、引号内的 `;` 不算语法、`&&` 两平台都能跑、工具描述含平台 shell 名、有 git-bash 时 `shell: "posix"` 能跑 POSIX 算术（没有则 skip） |
| Web 看板 | `tests/web.test.ts` | 列表/单线程接口字段、事件顺序、写入 405、HTML 转义、端口占用、空工作区 |
| 线程工作区 | `tests/thread-workspace.test.ts` | 仓库内默认 worktree 与新分支、crew 同样、非仓库退化+提示、`--workspace` 覆盖、`thread rm` 清理 |
| 记忆 | `tests/memory.test.ts` | 增删查、标签过滤、层优先级、预算截断标注、坏行跳过 |
| 价格 id | `tests/pricing.test.ts` | 两个 deepseek id 同价、aliases、models 标价 |
| 成本 | `tests/cost.test.ts` | token 三类累加、unknown 不显示 0、父子汇总、价格表回落与覆盖 |
| CLI 参数 | `tests/cli-args.test.ts` | 参数解析、帮助文本 |

## 3. MockProvider 用法

脚本化 turn：

```ts
const provider = new MockProvider({
  turns: [
    { message: { role: "assistant", content: [
      { type: "tool_call", id: "c1", name: "read", input: { path: "a.txt" } },
    ] } },
    { message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
  ],
});
```

- 队列按顺序消费；用完后走启发式。
- `provider.requests` 保留每次请求，可断言消息角色、工具 schema、system prompt。
- 不要用 Mock 验证模型智能；它只验证循环与协议。

## 4. 临时工作区

```ts
const workspace = createWorkspace();   // mkdtemp + realpath
afterEach(() => workspace.cleanup());
```

- 用 `realpath` 后的路径作为 workspace，避免 Windows 8.3 短路径导致比较失败。
- 所有文件操作在临时目录内；测试结束删除。
- 不要依赖仓库里的 `package.json` 内容，除非测试目标就是它。

## 5. Provider 测试

注入 fake fetch：

```ts
const fetchImpl = (async (_url, init) => {
  const body = JSON.parse(String(init?.body));
  return new Response(JSON.stringify({ choices: [...] }), { status: 200 });
}) as typeof fetch;

const provider = new OpenAIProvider({ baseUrl, apiKey: "test", model: "m", fetchImpl });
```

断言：

- URL 是否拼接正确（`/v1` 尾斜杠处理）。
- system 消息是否在首位；assistant tool_calls 的 arguments 是否为 JSON 字符串；tool 消息的 `tool_call_id`。
- 响应中的多个 tool_call、usage、finish_reason 映射。
- HTTP 错误 → `ProviderError`，code 稳定。

**不要**在测试里写真实 key 或请求真实端点。

## 6. 会话断言

- 读取 JSONL 行数，断言与内存事件数一致（append 的持久化承诺）。
- 恢复后断言消息角色序列与关键字段，而不是整段 JSON 全等（时间戳会变）。
- 损坏行：追加 `{not json}` 后恢复，断言事件数不丢、warning 被触发。
- fork：断言新 id、`parentId`、复制前缀的消息一致。

## 7. Windows 注意事项

- bash 工具在 Windows 用 `cmd.exe`；测试命令避免 `echo -e`、单引号、反斜杠路径。
- 路径比较统一小写（Windows 大小写不敏感），或使用 `realpath`。
- 长路径/空格路径：临时目录可能包含短名；用 `realpath` 归一。
- CI 上 Linux 与 Windows 行为差异：bash 测试只断言与平台无关的输出（`echo hello`、`node -p`）。

## 8. 执行后端测试

- `pnpm sandbox:poc` 是可读的 PoC；`tests/sandbox.test.ts` 是自动化断言，二者都真跑进程。
- 超时用例会启动一个写 PID 后死循环的 Node 子进程，断言 shell 与 node PID 都已消失；Windows 用 `taskkill /T /F`，测试不要 mock 这部分。
- 中文截断用例生成 144KB 输出，断言返回内容没有 `�`、spill 文件字节完整。
- junction/符号链接用例在 Windows 用 `symlinkSync(..., "junction")`；如果 CI 用户没有权限，应在 Linux job 用 `symlink` 覆盖同类断言。
- 这些测试会短暂占用 CPU（约 4–5 秒），不要放进 watch 模式的快速环路。

## 9. 录制-回放（M5）

目标：把一次真实轨迹变成可重复的测试。

1. 从 `session.jsonl` 导出：user/assistant/tool_result，脱敏（key、绝对路径、私有代码）。
2. 用 ReplayProvider 按顺序返回 assistant 消息；工具真实执行。
3. 断言：最终文件、turn_end、工具调用序列；不断言时间戳。
4. 存到 `tests/fixtures/trajectories/<name>.jsonl`；大文件用 Git LFS 或外部存储。

风险：真实模型轨迹含有不确定性；只用于“工具/权限回归”，不用于“模型能力评测”。

## 10. 评测（M5）

结构：

```
tests/evals/
  cases/*.json
  fixtures/<case-id>/
  runner.ts
```

运行：

```bash
pnpm eval                 # Mock，逻辑回归，CI 可跑
HARNESS_EVAL_PROVIDER=openai pnpm eval -- --max-cost 2
```

断言分级：硬断言（turnEnd、文件内容、工具必须出现）失败即失败；软断言（步数、token、文本相似度）只报告。

## 11. CI 建议

```bash
pnpm install --frozen-lockfile
pnpm check          # typecheck + test
pnpm build
pnpm cli --headless "say hi"
```

- Node 24 与 Windows/Linux 双矩阵；macOS 可后置。
- `pnpm test` 禁止真实网络；如果未来加入评测，单独 job、单独预算、默认不跑。
- `pnpm test` 之后跑三个 mock e2e：`scripts/e2e-task.mjs`（修红测试）、`e2e-parallel.mjs`（三线程并行 + 冲突合并被拒）、`e2e-hard.mjs`（crew + 冷上下文子代理跨文件改动）。三个脚本各自建临时仓库、写一份隔离的 git config 并通过 `GIT_CONFIG_GLOBAL` 让线程运行时也用它（`core.autocrlf=false`；否则 Windows 的 checkout 会把 fixture 换成 CRLF，`edit` 的 old_string 就匹配不上——这一条是 `e2e-hard` 第一次跑时踩到的），不读真实 `~/.harness`。`--real` 版本只在有 key 的机器上手动跑。
- 失败时上传 `.harness/sessions` 与临时工作区（注意脱敏）。
