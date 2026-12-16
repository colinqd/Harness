# `harness desktop`：把控制台做成桌面应用

一句话：`harness web` 是一个网页，`harness desktop` 是**同一套服务 + 一个应用窗口**——用 Edge/Chrome 的 `--app=` 打开，没有地址栏和标签页，Ctrl+C 退出时连窗口带服务一起收。

```bash
harness desktop                       # 起服务并在 app 窗口里打开
harness desktop --allow-write         # 控制台模式（令牌机制与 harness web 完全一致）
harness desktop --no-open             # 只起服务，不开窗口（CI / 远程 / 自己用浏览器开）
harness desktop --port 0              # 任何空闲端口
```

启动输出：

```text
harness desktop  http://127.0.0.1:7801/?token=lyM_mwNVQAWFpZnGEelrFfq4_LqoSFuc
workspace        D:\tmp\v-demo
mode             read + write (token in the URL)
window           C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe --app=<url> --window-size=1280,860
stop             Ctrl+C closes the server and the window
```

## 1. 开窗顺序

1. **Edge**：`%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe`、`%ProgramFiles%\…`；
2. **Chrome**：`%ProgramFiles%\Google\Chrome\Application\chrome.exe`、`%ProgramFiles(x86)%\…`、`%LOCALAPPDATA%\…`；
3. macOS：`/Applications/Microsoft Edge.app/…`、`/Applications/Google Chrome.app/…`；
4. 都没有 → **默认浏览器**（Windows `cmd /c start "" <url>`、macOS `open`、Linux `xdg-open`），并在输出里写明 `could not launch a browser; open the URL above by hand`。

窗口参数固定 `--window-size=1280,860`，`--app=<url>` 让浏览器以无地址栏的应用模式打开。找不到 `msedge` 时不会静默失败：先试 chrome，再退到默认浏览器，**URL 永远打印**。

## 2. 生命周期

- 服务与 `harness web` 是同一个 `startBoardServer`（同样的只读/写模式、令牌、Origin 校验、审计）。
- 进程收到 `SIGINT`/`SIGTERM` 后先 `board.close()` 再退出，退出码 0。
- 关窗不等于停服务：窗口关掉后进程仍在跑，Ctrl+C 才停（浏览器无法回调我们「窗口已关闭」）。

## 3. 快捷方式

```bash
harness desktop shortcut                        # 只打印将要创建的两个路径与 .cmd 内容
harness desktop shortcut --name MyHarness --yes # 真写到桌面
harness desktop shortcut --force                # 覆盖已存在的同名文件
```

- 生成 `<桌面>\<name>.cmd`（先 `cd /d "%~dp0"` 保证双击时从快捷方式所在目录起步，再 `cd /d "<workspace>"` + `harness desktop --port <port> --cwd "<workspace>"`）与 `<桌面>\<name>.lnk`。
- `.lnk` 通过 PowerShell 的 `WScript.Shell` 创建（`TargetPath` 指向 .cmd，`WorkingDirectory` 是仓库路径，图标用 `shell32.dll,13`），不依赖任何第三方工具。
- 桌面目录：Windows 依次找 `%USERPROFILE%\Desktop`、`%USERPROFILE%\OneDrive\Desktop`、`%USERPROFILE%\OneDrive\桌面`（`OneDrive` 环境变量也参与），都没有就回落到 `Desktop`；macOS/Linux 用 `~/Desktop`。
- **默认不落盘**：只打印路径与 `.cmd` 内容，`--yes` 才写。已存在同名文件时不覆盖（输出 `kept the existing shortcut`），`--force` 才覆盖。
- `.lnk` 创建失败（没有 PowerShell、被策略拦）会打 warning、保留 `.cmd`，退出码 1——快捷方式没做成不应该报成功。

## 4. 测试

`tests/desktop.test.ts`（6 条，全部离线，注入 stub，不真开窗、不真跑 PowerShell）：

1. `--no-open` 只起服务：不调用 spawn、输出 `window not opened`、URL 是回环地址；
2. 开窗命令构造：Edge 路径命中时 `--app=<url>` + `--window-size=1280,860`，并真的调用 spawn 一次；
3. 找不到浏览器：`findBrowser` 为空、`buildOpenCommand` 回落到 `cmd.exe`，输出提示但仍打印 URL；
4. `shortcut` 默认只打印：路径与 `.cmd` 内容可见、`nothing written`、文件不存在、PowerShell 未被调用；
5. `--yes` 写 `.cmd`（含 `--port 7791` 与 `cd /d "<workspace>"`）并调用一次 PowerShell（脚本含 `WScript.Shell`、`.lnk`、`.cmd`）；再跑一次得到 `kept the existing shortcut`；
6. 桌面目录探测与 `planShortcut` 的 `existing` 列表（不覆盖判断的依据）。

## 5. 未做

- 不做托盘图标、通知、单实例锁：这些都需要额外运行时或原生绑定，超出「零依赖」的边界。
- 不做窗口内嵌（Electron/WebView）：`--app=` 已经去掉地址栏与标签页，代价是仍属于浏览器进程。
- 关窗不会停服务（见 §2）。
