# AncoderWork 从 Electron 迁移到 Tauri 2

方案基线为仓库提交 `3a22bb6`，应用版本 0.4.1。目标是交付可安装、可升级、可回退的 Tauri 2 桌面客户端，覆盖现有 OMP 工作流。本轮交付迁移设计，文中的验证项均为实施阶段的放行条件。[当前构建定义](../../package.json) · [桌面服务装配](../../electron/main/index.ts)

执行记录见[现有客户端基线](tauri2-baseline.md)与[原型及复验命令](../../research/tauri-spike/README.md)。

Windows 原型选用随包 Node 的 `node-pty` 承载终端。它通过了本机输入、输出、resize 和正常退出，Rust `portable-pty` 对照仍超时。正式终端协议仍由 Rust 负责路由和所有权检查，最终 Unix 实现以目标系统验收为准。

## 架构决策

**首版采用 Tauri 2 + React/Vite + 随应用分发的 Node 辅助进程（sidecar）。** Rust 管桌面窗口、WebView 权限、原生终端、更新与进程监督。把已经过测试的 OMP、会话、Git、技能与长任务 TypeScript 逻辑抽成一个独立本地服务。用户只需安装桌面客户端，OMP 继续支持本机发现和首启安装。首版的代价是仍需维护、签名和更新 Node 运行时，以及一层本机进程通信。一次性将这些服务全部改写成 Rust，会同时改变协议处理、权限校验和旧数据恢复逻辑。包体与运行内存的收益待实测，后续可按测量结果逐模块替换。[OMP 运行时](../../electron/main/agent-rpc/runtime.ts) · [桌面状态存储](../../electron/main/store.ts) · [Tauri 的 Node sidecar 指南](https://v2.tauri.app/learn/sidecar-nodejs/)

```text
本地 React 工作台 → 类型化桌面接口 → Tauri 命令 / 定向 Channel
                                      │
                                      ├─ Rust：窗口、受限浏览器、PTY、更新、生命周期
                                      └─ 私有 stdio → Node 服务 → omp --mode rpc
                                                         ├─ Git、项目授权、会话目录
                                                         └─ 插件、技能运行、长任务、状态写入
```

此前讨论的 Codex CLI、Claude Code 可在后续接入上述服务。第一版先用 OMP 验证整条链。保留 `runtimeId`、原生会话标识和能力差异的表达空间，新增 CLI 单独立项，避免把桌面迁移与多种 Agent 的协议兼容绑在一次发布中。[当前运行时类型](../../src/types/api.ts) · [OMP 适配器](../../electron/main/agent-rpc/harness-adapter.ts)

## 模块如何迁移

| 现有边界 | 目标实现及应保留的行为 |
| --- | --- |
| React 与 preload | 复用 React、样式、xterm、操作与事件类型。在 React 挂载前安装 Tauri 实现的 `PrimeWorkApi`，过渡期兼容 `window.prime`。逐项覆盖 preload 的所有域，尤其是同步返回的取消订阅函数、无返回值的终端输入、窗口重载后的订阅清理。浏览器专属的 `webContentsId` 改成宿主分配的标识。给普通 Vite 增加独立构建入口。[桥接契约](../../electron/preload/index.ts) · [React 入口](../../src/main.tsx) |
| 业务服务 | 建议新增 `desktop-service/`，先提取纯 Node 模块。项目目录选择、通知、防休眠、浏览器数据清除、资源路径通过窄接口交给 Rust。服务是桌面状态的唯一写者。Rust 收到需要项目权限的本地操作时，通过同一授权服务取得规范路径，撤销项目时同步清理 PTY 和 OMP 进程。[项目服务](../../electron/main/projects.ts) · [长任务](../../electron/main/long-run/service.ts) · [技能运行](../../electron/main/skill-run/service.ts) · [设置](../../electron/main/settings-schedules.ts) |
| OMP | 保留发现顺序、托管安装及哈希校验、模型目录、RPC v2 协商、分片重组、审批、流式事件、取消与按文件恢复。随安装包分发扩展、技能和现有样例资源，通过受控绝对路径传给 OMP。应用私有辅助进程和用户安装的 OMP 分别定位、分别升级。[可执行文件发现](../../electron/main/harness-discovery.ts) · [首启安装](../../electron/main/omp-installer.ts) · [参数与事件映射](../../electron/main/agent-rpc/harness-adapter.ts) |
| 终端 | 保留 xterm 界面。Rust 在 Windows 使用 ConPTY，Unix 使用 PTY；原型验证后确定 Rust 实现或依赖。沿用 shell 白名单、授权 cwd、所属窗口和会话、输入/resize 顺序、输出限流、退出码和进程树清理。终端上下文仍可供对应会话读取。[终端宿主](../../electron/main/terminal.ts) · [终端组件](../../src/components/TerminalDrawer.tsx) |
| 浏览器与预览 | 单列原型。保留用户预览和 Agent 标签页各自的所有权、会话切换后存活、后台截图、坐标输入、页面读取、下载及资料清除。浏览器扩展继续使用现有会话绑定与撤销机制。Rust 为浏览器操作提供有限接口，Node 通过私有协议调用；远程页面没有桌面命令权限。[浏览器组件](../../src/components/AgentBrowserLayer.tsx) · [预览面板](../../src/components/inspector/BrowserPanel.tsx) · [浏览器控制](../../electron/main/browser/agent-service.ts) · [下载策略](../../electron/main/browser-downloads.ts) |
| 桌面与分发 | 新增 `src-tauri/` 管窗口、原生菜单、标题栏、单实例、macOS 菜单栏/登录启动、通知、防休眠、下载与 updater。补齐 macOS 关窗后台运行、重新打开和显式退出三种生命周期。资源使用应用资源目录，持久数据使用显式迁移后的目录。[后台模式](../../electron/main/background.ts) · [启动与退出](../../electron/main/index.ts) · [现有更新器](../../electron/main/updates.ts) |

## 两条通信边界

- **React ↔ Rust。** 类型化命令做启动、查询、取消和写入。Agent 与 PTY 的高频输出用定向 Channel，低频状态通知定向到主界面。主界面重载时先重新订阅，再按序号和快照对齐；在关闭订阅与建立订阅交错时也只能收到一份事件。浏览器远程内容独立 WebView，不嵌入拥有桌面权限的页面。使用应用命令清单、精确 WebView 标签、CSP 与后端调用方检查；前端不获得通用文件系统或 shell 执行权。[现有 IPC 校验](../../electron/main/ipc.ts) · [Tauri 权限](https://v2.tauri.app/security/capabilities/) · [Tauri Channel](https://v2.tauri.app/develop/calling-frontend/)
- **Rust ↔ Node。** 由 Rust 从安装包私有资源启动固定 sidecar，按目标架构构建并锁定运行时版本，清除可影响 Node 加载的外部环境项。双方先协商协议版本，使用带请求 ID 的有界帧，区分响应、事件、取消和反向宿主请求；stdout 专用于协议，诊断写脱敏 stderr。限制队列、单帧大小和等待时间。断连后拒绝悬挂请求并重建快照，已发出的 prompt、Git 写入和技能安装须核对结果后才能重试。对 Rust、Node 或 OMP 意外退出分别验证子进程树归属与回收，包含现有 Unix detached 子进程。浏览器 broker 的会话令牌不进入页面。[现有传输](../../electron/main/agent-rpc/transport.ts) · [进程清理](../../electron/main/process-utils.ts) · [浏览器授权](../../electron/main/browser/agent-bridge.ts) · [侧载二进制打包](https://v2.tauri.app/develop/sidecar/)

## 分阶段交付

| 阶段 | 交付物 | 通过条件 |
| --- | --- | --- |
| M0　冻结基线 | 从 0.4.1 导出 API 方法、订阅、错误、现有发布格式和启用的功能清单。保存脱敏的旧状态、模拟 OMP 事件和同机性能基线。 | 每个公开方法都对应一条行为测试或明确的实施项。Electron 测试结果、已知失败和安装包哈希可追溯。[现有 E2E](../../tests/e2e/app.spec.ts) · [发布验证](../../scripts/release/verify-package.mjs) |
| M1　验证最大风险 | Windows、macOS、Linux 分别验证 WebView、PTY 和可独立运行的 sidecar。使用真实系统 WebView 与无系统 Node 的干净机器。 | 浏览器、终端和安装包分别通过下方探针；不满足的平台留在 Electron 渠道。原型结果决定浏览器实现和最终工期。[浏览器底层操作](../../electron/main/browser/agent-service.ts) · [三端 WebView 引擎](https://v2.tauri.app/reference/webview-versions/) |
| M2　打通真实会话 | 引入 Tauri 外壳、独立 Vite 配置和首批类型化桥接。用独立测试资料目录跑「选项目 → 找到或安装 OMP → 发消息 → 审批 → 流式输出 → 停止 → 重开历史」。 | 同一组模拟 OMP 帧分别通过两套宿主；真实已配置 OMP 完成一次对话、中断和恢复。杀掉辅助进程后 UI 给出可恢复状态，退出后无本次启动的孤儿进程。[OMP 测试](../../tests/backend/omp-agent-rpc.test.ts) |
| M3　补齐产品工作流 | 并行移植项目与 worktree、Git、模型设置、技能库、插件/MCP、技能运行、长任务、终端、浏览器和系统集成。每个模块通过契约测试后进入 Tauri 预览。 | 首启登录引导、技能发现和安装、项目撤权、终端、浏览器、长任务中断与恢复、macOS 后台运行均通过。Linux 和 Windows 测原生输入法、文件选择、缩放和快捷键。[插件服务](../../electron/main/plugins.ts) · [技能运行](../../electron/main/skill-run/service.ts) · [原生菜单](../../electron/main/application-menu.ts) |
| M4　迁移与候选发布 | 完成下方旧数据导入、故障恢复演练、签名、升级与回退。每个平台独立出候选安装包。 | 从已发布旧版升级、全新安装、Tauri 连续两版升级和退回 Electron 均留下安装日志与数据比对。生产包检查无测试驱动、无 Electron 运行时。[当前发行流水线](../../.github/workflows/release.yml) |
| M5　切换默认桌面端 | 按平台切换下载入口与默认开发/打包命令。保留最后可安装的 Electron 版本及对应源码标签。 | 对应平台的 M0–M4 项目全部关闭，完成一个正常更新周期和一次回退演练，再移除 Electron 入口、preload、专属依赖与打包脚本。 |

**M1 浏览器探针决定能否保持现有交互。** 现实现使用 Electron guest 的 `capturePage` 和 Chromium 调试接口注入输入。Windows WebView2、macOS WKWebView 与 Linux WebKitGTK 须分别验证。优先验证单窗口布局的 child webview，锁定 Tauri 版本并记录其 `unstable` 依赖。测试两会话多标签切换、隐藏页截图、高 DPI 点击、中文输入、滚动、下载确认/取消、弹窗和远程页面对本地命令的隔离。若内嵌方案受阻，再验证独立受限窗口并记录功能差异。改成独立窗口属于可见的产品变化，需要产品确认后才可计入正式版验收。[现有截图与输入实现](../../electron/main/browser/agent-service.ts) · [Tauri WebView API](https://v2.tauri.app/reference/javascript/api/namespacewebview/)

**M1 终端与安装探针。** 在真实 PowerShell 和 Unix shell 运行交互程序，验证方向键、Ctrl+C、中文及跨帧 UTF-8、连续 resize、高输出、关闭窗格和退出应用。三端分别验证 sidecar 资源寻址、签名后启动、含空格和中文的安装路径，OMP 路径发现与子孙进程回收。保留 xterm 录制的可比输出和进程清单。[终端契约](../../electron/main/terminal.ts) · [OMP 进程启动](../../electron/main/agent-rpc/runtime.ts)

**状态兼容须在 M2 前确定。** M0 决定哪些浏览器偏好需要旧客户端导出；M1 明确各端新旧路径、受支持的状态版本和逐文件迁移清单，同时确定 sidecar 的 target triple、Node 与 JS 包版本及完整性校验。M2 使用一份脱敏的真实 0.4.1 资料副本执行两次导入，验证结果一致、原资料哈希一致，再开放 M3 的服务写入。M4 负责正式安装包和跨版本演练。

## 已有用户、升级与回退

1. **分开处理三类数据。** 应用数据来自旧 Electron `userData`，实施时在实际安装包记录各平台绝对路径。覆盖 `prime-work-state-v4.json`、legacy 文件及迁移标记、项目和授权身份、归档、设置、`bin/` 托管 OMP、`long-run-active.json`、`skill-run-active.json` 和 `skill-runs/`。OMP 原生会话保留在 `~/.omp/agent/sessions`，认证交给 OMP。浏览器 Cookie/登录态属于第三类，按 WebView 引擎单独验收；若需重新登录，在安装前说明。布局、提醒状态用白名单导出旧 origin 的 localStorage，草稿在退出前提示保存。[桌面状态](../../electron/main/store.ts) · [任务与目录装配](../../electron/main/index.ts) · [面板状态](../../src/hooks/usePanelLayout.ts) · [原生会话](../../electron/main/sessions/omp.ts)
2. **单写者、可重入。** 预览版用独立应用标识、目录、测试项目与 OMP 会话。正式迁移前退出旧版并停止或挂起活动任务。导入新目录时先创建只读备份、记录源版本与校验值，在临时目录重放既有 v1–v4 兼容规则，核验后原子提交并写完成标记。重跑时识别中断位置与未知更高版本，沿用既有 Windows 防恢复陈旧授权逻辑。重映射指向旧应用目录的绝对路径，逐一复核项目真实路径与身份。恢复任务先展示状态，收到明确继续操作后才重新执行。[状态恢复逻辑](../../electron/main/store.ts) · [技能任务指针](../../electron/main/skill-run/service.ts)
3. **更新渠道分开演练。** 现有 electron-updater 使用 Electron 发布元数据。首轮选择独立 Tauri 预览包，正式切换用最后一版 Electron 提示迁移并打开官方安装包；也提供直接手动安装入口。进入 Tauri 后使用独立签名更新清单、验证公钥、按平台/架构的包和签名，保留桌面系统的签名/公证。按渠道明确 NSIS、macOS 与 AppImage 的自更新验证，系统包管理器/商店走对应路径。比较现有 DMG/ZIP、NSIS/ZIP/AppX/MSIX、AppImage/deb/rpm/pacman，给每种格式记载继承、额外打包或单独批准的退出安排。[原有打包目标](../../package.json) · [发布渠道](../../.github/workflows/release.yml) · [Tauri 更新器](https://v2.tauri.app/plugin/updater/)
4. **回退演练。** 下架有问题的平台更新，停止 Tauri 并留存新状态和报告，重新安装已验证的 Electron 包并指向旧版数据。原生 OMP 会话按原目录核对，Tauri 期间新增的项目授权仅允许重新确认，新增技能产物与任务记录提供导出。Git 工作区与用户文件不随应用回滚。验证数据导入中断、目录只读、取消升级、更新签名错误、旧进程仍在运行时均可恢复到可解释状态。[现有版本保护](../../electron/main/store.ts) · [原更新状态机](../../electron/main/updates.ts)

**安装身份与覆盖安装。** 现有应用 ID 为 `ai.ancoder.work`。M0 从已发行包提取 macOS bundle ID、签名团队、Windows 安装范围、卸载项、商店身份和 Linux 包名。预览版取独立标识，正式版按渠道验证替换安装与卸载。旧版没有导出入口时，直接安装路径以可访问的应用状态文件为准，单独报告仅存在于旧浏览器 origin 的偏好；需要保留这些偏好的渠道先分发带导出功能的 Electron 过渡版。从旧客户端发起迁移时，让旧进程先释放资料目录，再由新客户端导入。[应用标识与安装包配置](../../package.json) · [当前发布验证流程](../../scripts/release/package.mjs)

**回退时的授权与任务。** 切回前在旧资料的工作副本上对账，将 Tauri 期间已撤销的项目授权从副本中清除；无法可靠对账时，从空授权列表重新选择项目。原始备份保留供核查。活动任务对照 runId、实际工作目录和状态文件，确认单一宿主持有任务，防止旧指针重复续跑。演练包含“升级前已授权、升级后撤权、回退后仍拒绝访问”和“同一长任务只恢复一次”。[项目授权](../../electron/main/projects.ts) · [长任务恢复](../../electron/main/long-run/service.ts)

**迁移互斥与差异清单。** 过渡版 Electron 和 Tauri 使用同一迁移锁；直接从旧版升级时，安装器检查旧应用及其所属任务是否退出，检测到占用便推迟导入。测试两款客户端同时启动和导入中途断电。暂存目录与目标同卷，写入、同步和原子改名采用各平台支持的持久化顺序。回退工具只向旧资料工作副本写入 Electron 可读的字段，并输出差异清单：设置与归档按旧 schema 白名单校验，托管 OMP 采用已验证的兼容版本，新增报告及技能结果单独导出。验证遇到高于 v4 的目标状态时，0.4.1 仍只打开旧资料副本。[状态版本与持久化](../../electron/main/store.ts)

## 验证与排期

- **自动化。** 现有 Vitest 前端、协议、状态与业务测试继续执行，将 Electron mock 换成宿主接口夹具。新增 Rust 命令及授权测试、sidecar 通信故障测试。保留 Electron Playwright 套件作为过渡基准；Tauri 的真机 E2E 可用 WebdriverIO 的 Tauri 服务，嵌入式驱动仅编入测试构建，另用正式安装包做签名、启动、升级、退出冒烟。[现有测试入口](../../package.json) · [Tauri WebDriver 指南](https://v2.tauri.app/develop/tests/webdriver/)
- **性能与发布。** 同机同项目各测至少 20 次冷启动，记录到可输入的 p50/p95、空闲与流式时全进程树内存、磁盘及下载体积、OMP 首事件和终端吞吐；系统 WebView、sidecar 及首次下载安装分别列账。M0 锁定基准，建议以冷启动和模拟 OMP 首事件 p95 相对基线退化不超过 10% 作为初始门槛，其他指标按平台基线定预算。报告包括 OS、架构和 WebView 版本。业务、安全、迁移或恢复失败均阻止该平台切换。[已有体积门槛](../../scripts/release/size-budgets.mjs)
- **实施顺序。** 按一人负责 Rust/系统集成、一人负责 TS/OMP、可使用三端构建机的假设，建议给 M0/M1 留出 1–2 周验证窗口。首次技术评审展示可在无系统 Node 的机器上运行的样包、三端浏览器能力表、终端和进程树退出记录。根据实际缺口估算 M2–M5，再确定各平台切换日期。
