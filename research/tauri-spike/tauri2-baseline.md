# Tauri 2 迁移 M0 基线

本基线记录于 2026-11-23，源码提交为 `3a22bb6101f4f119ce781372e48c1edf2b643443`，`package.json` 版本为 0.4.1。工作区处于 detached HEAD。采集过程没有读取用户资料目录，也没有启动真实 OMP 会话。迁移的实施方案见 [tauri2-migration.md](tauri2-migration.md)。

## 前端桌面接口

当前 React 只通过 `window.prime` 使用桌面能力。preload 共暴露 13 个域、86 个入口，其中 70 个请求/响应调用、4 个单向终端写入和 12 个事件订阅。所有订阅必须返回同步的取消函数。迁移适配器须保持参数、返回值、拒绝行为和订阅生命周期，直到调用方迁移完毕。[preload 实现](../../electron/preload/index.ts) · [接口类型](../../src/types/api.ts)

| 域 | 入口数 | M0 行为清单 |
| --- | ---: | --- |
| `app` | 9 | 元数据、重新发现 OMP、外链、显示文件、弹出菜单、标题栏主题、打开设置事件、安装 OMP、安装进度 |
| `updates` | 4 | 状态、检查、下载并安装、状态事件 |
| `projects` | 10 | 项目与文件列表、目录展开、worktree 列表/打开/创建、添加/授权/移除/触达 |
| `sessions` | 5 | 列表、读取、重命名、归档、变化事件 |
| `agent` | 5 | 启动、命令、停止、列表、流式事件 |
| `longRun` | 7 | 启动、停止、状态、检测验证命令、继续、丢弃、变化事件 |
| `skillRuns` | 7 | 启动、状态、停止、继续、报告、安装、变化事件 |
| `providers` | 4 | 模型目录、启用 provider、批量禁用 provider、启用模型 |
| `terminal` | 9 | 创建、绑定会话、输入、调整大小、设置/清除上下文、终止、数据/退出事件 |
| `git` | 6 | 状态、diff、暂存、取消暂存、恢复、提交 |
| `plugins` | 8 | 列表、安装包/扩展、连接/启停 MCP、变更能力、刷新、读取技能文档 |
| `settings` | 3 | 获取、更新、清除浏览器数据 |
| `browser` | 9 | 状态、绑定/选择/关闭标签、绑定预览、导航、状态/指针/活动事件 |

已启用的产品工作流包括单一 OMP harness、OMP 模型目录与安装器、项目授权、原生会话回放、Agent RPC、审批、技能与插件/MCP、Git/worktree、内嵌终端、Agent 浏览器和用户预览、长任务、技能候选生成、更新、单实例及 macOS 后台运行。[应用装配](../../electron/main/index.ts) · [OMP 适配器](../../electron/main/agent-rpc/harness-adapter.ts)

## 数据与运行时边界

应用状态 schema 为 v4，权威文件名是 `prime-work-state-v4.json`，兼容输入文件是 `prime-work-state.json`。未来版本会被拒绝且原文件保持不变。应用数据目录还承载托管 OMP、长任务指针和技能任务数据。OMP 原生会话位于 OMP 自己的会话目录，迁移时继续由 OMP 拥有。[状态存储](../../electron/main/store.ts) · [OMP 会话目录](../../electron/main/sessions/omp.ts)

当前只有 `omp` 一个 harness。Agent 子进程通过 NDJSON stdio RPC 通信，支持协议 v2 协商、分片帧、请求关联、写入限额、停止和会话恢复。终端由 `node-pty` 管理。浏览器依赖 Electron `<webview>`、`webContentsId`、后台截图、脚本执行和 Chromium 调试输入。后两项是 M1 原型的放行点。[harness 类型](../../src/types/api.ts) · [Agent RPC](../../electron/main/agent-rpc/runtime.ts) · [终端](../../electron/main/terminal.ts) · [浏览器](../../electron/main/browser/agent-service.ts)

## 发布基线

当前应用 ID 为 `ai.ancoder.work`，Windows AppX identity 为 `AncoderWork`。发布流水线按平台原生构建。macOS 目标为 DMG 和 ZIP，Linux 目标为 AppImage、deb、rpm 和 pacman，Windows 目标为 NSIS、ZIP、AppX，并在发布脚本中复制为 MSIX。资源包包含 extensions、vault samples 和 omp skills。自动更新使用 Electron 发布元数据。[打包配置](../../package.json) · [发布流水线](../../.github/workflows/release.yml)

本机 `release/win/x64` 只有 0.2.8 的旧 Windows x64 产物。它们用于体积和可重复识别基线，不能代表当前 0.4.1 发布包。

| 文件 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `AncoderWork-0.2.8-win-x64.exe` | 112,366,063 | `04E82B35A22AC303DBF0C1AEB3DD999B60A80B5A95BC217CD93EC29EDF6A7877` |
| `AncoderWork-0.2.8-win-x64.zip` | 148,319,934 | `A3B96E40BD8163491BADF6FEB4C49A25F8A570AA0DB59F20B5A52D1E9683BE2F` |
| `AncoderWork-0.2.8-win-x64.appx` | 159,566,415 | `3BF395A79438C70D4B50CBF4B7BD2A49A1BF51430E588F4AC6038CBCE6EC9261` |
| unpacked `AncoderWork.exe` | 225,533,440 | `9D6E43CBFE0BE749BD03832CBC88D946C9F248C0D5C3CC46B4638AD31F2C6CE4` |
| unpacked `resources/app.asar` | 109,235,430 | `996CBBEC73AF8B58C54083DE565B91826AF1F4551D25E72A55463722088B7EAF` |

当前 `out/` 的文件总量为 2,714,171 字节。仓库的 Electron 预算为 main 640 KiB、preload 16 KiB、首屏 renderer 1,280 KiB、最大 renderer chunk 600 KiB、renderer JS/CSS 合计 2.25 MiB。macOS 包预算为 ASAR 220 MiB、应用 480 MiB、DMG 190 MiB、ZIP 185 MiB。Tauri 产物应使用同一台机器、同一提交和相同业务功能重新采样后再设正式门槛。[体积预算](../../scripts/release/size-budgets.mjs)

## 工具链与验证证据

| 项目 | 实测结果 |
| --- | --- |
| OS / target | Windows x64，Rust target `x86_64-pc-windows-msvc` |
| Node | 24.12.0。仓库 `.nvmrc` 和 engines 要求至少 24.15.0，因此不符合声明的下限 |
| npm | 12.0.2，与仓库锁定版本一致；因 Node 版本不匹配而发出兼容性警告 |
| Rust | `rustc 1.99.1`，`cargo 1.99.1` |
| OMP | 19.0.1 |
| TypeScript | `npm run typecheck` 通过，覆盖四个 tsconfig |
| 测试发现 | 92 个 `*.test.ts` 和 1 个 `*.spec.ts`，源码中共有 1,420 个 `describe`/`test`/`it` 声明匹配；E2E 文件含 50 个 `test` 声明 |
| Vitest | 沙箱首次因 esbuild `spawn EPERM` 无法加载配置；升级执行后 125 个 suite 中 102 通过、23 失败，1,093 个测试通过、153 失败、1 跳过，并有 4 个错误 |

失败并非单一原因。可见类别包括 Windows 对目录 `fsync` 返回 EPERM、临时文件 rename 竞态、Unix `verify.sh` 在 Windows 无法执行、模拟 CLI/Agent 子进程启动失败，以及 bundled skills 内容断言失败。`omp-agent-rpc`、store、sessions、providers、browser service 和 process utilities 均存在失败。该结果是当前机器基线，不能作为 Tauri 改动引入回归的证据。M1 前应先在仓库声明的 Node 24.15.0 或更新版本、与 CI 等价的三端环境取得干净基线，或把既有失败逐项登记为允许列表。

## M0 关闭条件

- 已完成桌面 API 的 86 个入口清单。实施时为每个入口关联现有测试或新增契约测试，状态栏需显示 `covered`、`planned` 或 `unsupported`。
- 已记录数据 schema、Agent RPC、PTY、浏览器和更新边界。M1 原型必须保持工作目录授权、进程归属、消息限额、订阅取消和退出清理。
- 已记录本机旧安装包哈希和体积。当前缺少 0.4.1 的三平台已签名产物及哈希，须从正式发布资产或各平台构建机补齐。
- 当前缺少冷启动、首事件 p50/p95、进程树内存、终端吞吐和浏览器能力的可靠测量。M1 应使用固定项目和模拟 OMP 脚本采样至少 20 次。
- 当前 Vitest 基线有大量环境相关及内容断言失败。迁移比较只能使用后续固定工具链建立的干净结果或逐项确认的既有失败集合。
