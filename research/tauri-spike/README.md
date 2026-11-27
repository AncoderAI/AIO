# AIO 2.0.2 · Tauri 2 Windows 预览版

安装包 `AIO_1.0.0_x64-setup.exe` 的默认入口是 React 工作台。编程智能体菜单位于输入框底部 `+` 的右侧。早期名为 `AncoderWork Tauri Spike` 的安装包打开的是诊断页。诊断探针现在通过调试参数运行。

会话工作区的运行时选择框提供 OMP、Claude Code 和 Codex。Claude Code 和 Codex 使用本机已安装的 CLI 和对应账号。Windows 下 AIO 会为 Claude Code 检查进程与系统保存的 PATH、原生安装目录 `%USERPROFILE%\.local\bin`、WinGet 和 npm 包的原生入口。打开「能力」中的 Claude Code 插件卡片，可以重新检测、选择 `claude.exe` 或恢复自动检测。卡片显示检测到的路径、版本及失败原因。`AIO_CLAUDE_BINARY` 仍可提供优先自动候选。Codex 可用 `AIO_CODEX_BINARY` 指定绝对路径后重启 AIO。Codex 使用读沙箱，Claude Code 的首版工具范围为 Read、Glob、Grep。 [设计与开发计划](coding-clis-plan.md)

原型的应用标识为 `ai.ancoder.work.spike`。它使用固定的外部页面和终端命令，覆盖迁移计划 M1 的三个起点。通过私有标准输入输出与随包 Node 握手，在原生 PTY 上读取输出并调整尺寸，以及在主窗口内创建和隐藏独立 WebView。

终端工具栏的向下箭头会隐藏面板，当前任务继续运行。点击标签页或工具栏上的 `×` 会关闭该终端，结束它启动的 OMP、Claude Code、Codex 及其子进程。其他终端标签可以继续使用。

## 本机编译

准备与构建机系统及架构相符的 Node 可执行文件。下载制品使用可信来源的 SHA-256。Windows 的预备脚本也从仓库已安装的依赖中复制与本机构建架构匹配的 `node-pty` 和许可证。以下命令在仓库根目录执行：

```text
node research/tauri-spike/stage-node.mjs <node executable> <trusted SHA-256>
node research/tauri-spike/prepare-workbench.mjs
cargo build --locked --manifest-path research/tauri-spike/src-tauri/Cargo.toml --features custom-protocol
```

打开 `src-tauri/target/debug/` 下的 `ancoder-tauri-spike`（Windows 为 `.exe`）。调试版可传入 `--smoke`，由程序依次执行三个检查并自动退出。检查随包 Node 时应显示协议 1 和实际 Node 版本。终端探针应返回输出、resize 和退出检查通过。浏览器探针应能加载、隐藏和重新显示同一子 WebView。远程页面使用单独的 WebView 标签，应用命令仅授予本地主 WebView。

调试版支持 `--smoke-omp <OMP 可执行文件绝对路径> <空测试目录绝对路径>`。为隔离环境设置 `ANCODER_OMP_PROBE_MODEL` 指定 OMP 支持的模型标识。本机使用 `deepseek/deepseek-flash` 验证 OMP 19.0.1。握手通过时 JSON 中的 `omp` 应包含 `protocol: 2`、`ready: true`、`state: true`、`ephemeral: true`，以及已确认退出的 OMP 进程 PID。此探针从临时状态目录读取 RPC 状态，未发送 prompt。

安装打包可在 `research/tauri-spike` 目录通过 Tauri 2 CLI 运行 `tauri build`。M1 仍需在干净机器上验证安装、签名和启动。浏览器还须验证截图、输入、下载和多会话切换。PTY 还须验证交互式输入、连续 resize、大量输出和子孙进程回收。完整放行条件见[迁移方案](tauri2-migration.md)。

## Windows 安装包和绿色版

每次打包请按 [Windows Tauri 打包手册](windows-packaging.md) 执行构建、验收和清理。

## 编程 CLI 插件隔离验证

OMP、Claude Code 和 Codex 是三个独立插件。每次修改任一插件的安装、启动、恢复、终端交互或任务执行逻辑时，运行以下 Windows 验证：

```powershell
node research/tauri-spike/prepare-workbench.mjs
$node = (Get-Command node.exe).Source
$service = (Resolve-Path research/tauri-spike/sidecar/workbench-service.cjs).Path
$resources = (Resolve-Path research/tauri-spike/sidecar).Path
& $node research/tauri-spike/verify-cli-plugins.mjs --isolation-only $node $service $resources
```

矩阵依次卸载并重装三个插件。每一轮都会确认另外两个插件的状态不变、已运行终端继续接收输入、新终端可以启动、新任务可以完成，并确认目标插件重装后恢复终端与任务能力。验证使用隔离的临时配置和 smoke CLI，不读取或修改用户插件状态。Windows CI 会执行同一入口。

准备好上节所需的 Node 和 `node-pty` 资源后，从仓库根目录运行 `powershell -NoProfile -File .\research\tauri-spike\package-windows.ps1`。需要在 PATH 中提供 `7z.exe`。构建会在 `src-tauri/target/release/bundle/nsis/` 同时生成 `AIO_<版本>_<架构>-setup.exe` 和 `AIO_<版本>_<架构>-portable.exe`。

双击绿色版 EXE 即可启动。它会把程序和 Node 终端组件解包到临时目录，在 AIO 退出后清理。应用设置仍保存在 Windows 用户数据目录。系统需要安装 WebView2 Runtime。已生成安装包时，可以用 `-Installer <安装包路径>` 单独生成同一构建的绿色版。旧绿色版正在运行并锁定文件时，新版会以带后缀的文件名生成。

## Windows 自动验证

Windows NSIS 安装器为当前用户注册 `Open with AIO`。在资源管理器中右键文件夹或文件夹内的空白区域即可打开对应项目。Windows 11 可从「显示更多选项」找到该命令。已运行的 AIO 窗口也能接收新目录。卸载时会移除这两项菜单。自动验证会启动解包后的程序，确认带空格和中文的目录能导入并切换为活动项目。

同一项目内的连续提问会复用活跃的 Claude CLI 或 Codex App Server。第一段正文立即通过专用事件传给工作台，随后在约 16 毫秒的窗口内合并连续的小片段。窗口大小是 AIO 的刷新策略，模型生成和网络重连仍会影响实际响应时间。界面会显示公开回复正文、运行状态与错误。单条正文最多 8 MiB，超过容量会报错。之前版本的 16,000 字符及 16 条消息静默截断已移除。

需要真实模型验收时，在本机 CLI 已登录后运行以下命令。测试使用单独的临时项目和 AIO 配置，向所选模型实际发送两轮短请求。测试从安装包解出的 WebView 点击发送，要求两轮都在回合结束前显示部分正文，并验证第二轮能引用第一轮的随机标记。结果写入本轮的 `live-ui.json`，其中 `firstVisibleTextMs` 为两次点击到首段可见正文的延迟。对应的 `verification.json` 必须先通过下方常规打包验证。

```powershell
.\research\tauri-spike\verify-live-cli-ui.ps1 -VerificationDirectory <本次打包验证目录> -Provider claude
.\research\tauri-spike\verify-live-cli-ui.ps1 -VerificationDirectory <本次打包验证目录> -Provider codex
```

在有 WebView2 的 Windows 桌面会话中运行。准备 Rust MSVC 工具链、Node/npm、7-Zip、已安装的仓库依赖和本机 OMP。以下命令从仓库根目录运行，将示例哈希与模型标识替换为实际值。提供绝对路径时，可用 `-NodeExecutable` 或 `-OmpExecutable` 覆盖 PATH 的选择。

```powershell
.\research\tauri-spike\verify-windows.ps1 -NodeSha256 '<可信 SHA-256>' -OmpModel 'deepseek/deepseek-flash'
```

脚本使用 Tauri CLI 2.12.6 和 Cargo 锁定的依赖构建 NSIS，将其解包到带中文与空格的目录，并在 PATH 排除系统 Node 后运行解包的程序。它核对随包 Node 哈希、`node-pty` 文件清单及内容、子 WebView 加载和显隐、PTY 的输入输出和 resize，以及真实 OMP 的 RPC v2 状态。最后检查临时目录没有持久会话，核对该次 OMP PID 和解包目录内的 Node 进程均已退出。每次运行将 `verification.json`、原始日志和构建成功后的安装包副本写入 `src-tauri/target/verification/<运行 ID>/`。失败时报告保留触发阶段，`qualification` 和 `untested` 标注验证范围。

预览包增加 `workbenchUi` 验证。它启动解包后的实际程序，在隔离资料目录等待 React 工作台初始化，检查旧诊断控件缺席，并通过桌面桥接读取应用信息、设置、项目、会话和运行时列表。它还验证语言设置读写，并确认无效语言和绕过原生目录选择框的请求均被拒绝。

目前的工作台连接了设置、项目目录选择、会话历史、OMP 模型目录与运行时以及基础 Git 操作。应用使用 Tauri 预览版自己的桌面状态目录。OMP 登录与原生会话仍由现有 OMP 管理。正式更新、生产浏览器与终端、技能运行、长任务及旧桌面状态导入仍属于迁移计划。

## 本机执行记录

| 检查 | Windows x64 |
| --- | --- |
| Rust 编译与 NSIS 调试包 | 通过。Tauri 2.12.7、CLI 2.12.6。NSIS 解包到包含中文与空格的目录后，移除 PATH 上的系统 Node，组合冒烟检查通过。安装包 25,831,490 字节，SHA-256 `CB9C6DA320CB5D7809B498C4F32D7C1439D6FD49553E54DDB10993CF41344C98`。 |
| Node 握手 | 通过。Rust 从应用资源目录启动 Node v24.12.0 并收到协议 1。最初 Windows 路径解析出现 `EISDIR`，切换为资源工作目录和相对脚本入口后通过。该版本 Node 仅用于原型。 |
| 子 WebView | WebView2 148.0.3967.96 下收到本地测试页的加载完成事件，隐藏后重新显示。后台截图、鼠标和键盘输入、下载和多会话仍待验收。 |
| Windows PTY | 随包 `node-pty` 通过交互输入、输出标记、resize 和正常退出。Rust `portable-pty` 对照仍超时，调试版可用 `--pty-only` 复现。Unix 探针依然使用 `portable-pty`，等待目标系统验证。 |
| OMP RPC | 用解包后的应用和 OMP 19.0.1 验证 ready、RPC v2 协商及 `get_state`。OMP 在隔离的 `omp-agent` 中初始化本地数据库与缓存，使用 `--no-session` 运行。 |
| 独立安装及其他系统 | Windows NSIS 解包验证通过。干净系统安装、签名及 macOS/Linux 实机验收尚待执行。本机 WSL 无已安装发行版。 |

M1 的全量放行仍取决于浏览器功能、目标系统安装和三端测试。M2 的真实 OMP 对话、停止与恢复，以及旧用户数据导入仍待验收。Electron 的现有基线见[基线记录](tauri2-baseline.md)。
