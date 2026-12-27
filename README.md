# AIO

**All in One, 0 Friction**

[English](#english) · [简体中文](#简体中文) · [AIO SDK & CLI](packages/aio-sdk/README.md) · [架构方案](packages/aio-sdk/ARCHITECTURE.md) · [GitHub Releases](https://github.com/AncoderAI/AIO/releases)

## English

AIO's design philosophy is **All in One, 0 Friction**. The goal is to use any AI coding agent, personal agent, or LLM on any device, from desktop to mobile, without friction. The current desktop app is built with Tauri for a small memory footprint. It can run OMP, Claude Code, Codex, PI, and Grok Build. AIO includes an LLM gateway that connects models through their APIs and can switch between models automatically.

### What you can do

<table width="100%">
  <thead>
    <tr><th scope="col" width="26%" align="left">Area</th><th scope="col" width="74%" align="left">What it does</th></tr>
  </thead>
  <tbody>
    <tr><th scope="row" align="left">Projects and sessions</th><td>Open multiple repositories, group them into categories, search projects and conversations, and expand several project histories at once. Resume saved sessions and see blue dots for running agents. Open a project&#x27;s folder directly from its sidebar row.</td></tr>
    <tr><th scope="row" align="left">Bot workspace</th><td>Send messages, attach images with supported agents, and follow streaming replies and tool activity. Queue follow-up messages while a turn runs. Tiled cards are on by default and sort open sessions by recent activity. Switch between cards and a vertical list.</td></tr>
    <tr><th scope="row" align="left">Terminal workspace</th><td>Keep multiple interactive CLI tabs alongside the Bot workspace. Type directly in the CLI or send from the workbench composer. Cancel while the composer waits for the CLI, retry a confirmed unsent message, or inspect the terminal when delivery is uncertain. Resume supported terminals from session history.</td></tr>
    <tr><th scope="row" align="left">Agent plugins</th><td>Manage OMP, Claude Code, Codex, PI, and Grok Build independently. Review plugin readiness, re-detect installations, and choose a model or Bot where the plugin supports it.</td></tr>
    <tr><th scope="row" align="left">Bot delegation</th><td>Give a Bot a goal and acceptance criteria. It can delegate parallel tasks to named workers, choose an available model or gateway route for each assignment, track progress, and continue a saved worker session. Workers using a gateway route can benefit from automatic model switching during the task. <a href="assets/aio-skills/aio-bot/SKILL.md">Bot controls and examples</a></td></tr>
    <tr><th scope="row" align="left">Git review</th><td>Inspect project status, file diffs, the commit graph, and comparisons between commits. Stage, unstage, restore, or commit project changes from the workbench.</td></tr>
    <tr><th scope="row" align="left">Worktree isolation</th><td>Give supported coding sessions their own Git worktree. Review their changes and use the Worktree Trash panel to restore closed agent worktrees when available.</td></tr>
    <tr><th scope="row" align="left">Files, previews, and IDEs</th><td>Browse project files, search paths and code, and preview source or local HTML. Open the repository in a supported installed desktop editor from the toolbar.</td></tr>
    <tr><th scope="row" align="left">LLM gateway</th><td>Configure a local OpenAI- and Anthropic-compatible gateway, connect upstream providers, discover models, assign supported agent routes, and inspect request routing.</td></tr>
    <tr><th scope="row" align="left">Activity, skills, and commands</th><td>See CLI activity, browse available skills and their details, and use the command palette to reach common workspace actions. Skill availability depends on the runtime.</td></tr>
    <tr><th scope="row" align="left">Workspace preferences</th><td>Change the interface language, theme, text size, motion, and headless layout. The project sidebar opens by default and remembers the last manual choice.</td></tr>
  </tbody>
</table>

### Worktrees and the recycle bin

1. **Create a worktree automatically.** Open a Git project and start a new headless Agent or Bot tab. AIO prepares a separate Git worktree and branch for the tab. For terminal sessions, select **Edit in worktree** before starting the task.
2. **Move a worktree to the recycle bin.** Close its headless tab or card using **×**. AIO saves the tab in the **Worktree recycle bin** and keeps the associated worktree available for recovery.
3. **Restore a worktree.** Click the trash icon in the left toolbar, find the entry under its original project, and select **Restore** to reopen the tab.
4. **Clean up safely.** Select **Clean up all** in the recycle bin. AIO removes entries that pass its safety checks and keeps entries with active tasks, local changes, or commits that still need to be merged. Restore those entries to review the work before trying cleanup again. Removed entries can no longer be restored from AIO's recycle bin.

### LLM gateway and automatic model switching

Open **LLM Gateway** to start or stop the local OpenAI- and Anthropic-compatible endpoint, configure upstream endpoints and credentials, and discover available models. Group candidate models under one route name so supported agents can use the same route as its candidates change.

- **Routing groups** support ordered failover and round robin. Ordered failover tries candidates in the configured order; round robin rotates their priority across requests.
- **Automatic LLM switching** uses recent gateway results to reorder routes with at least two candidates. Choose Health first, Balanced, or Rotate, and set the evaluation interval and look-back window. The new order applies to subsequent requests.
- **Automatic switching for Bot workers** applies when the Bot assigns a worker to a gateway route with multiple candidates and auto switch is enabled. As the task runs, later requests can use another upstream model while the worker keeps the same route and session.
- **Agent integration and tracing** let you apply and restore gateway settings for supported agents and see which upstream and model handled each request. The gateway page also exposes its local endpoint, access token, and last automatic reorder.

### Adaptive parallel agent dispatch

One AIO instance shares its headless task slots across projects. When running and queued work across projects exceeds 32 tasks, automatic dispatch uses CPU capacity, current CPU usage, total memory, and available memory to decide how many more tasks to start in batches. AIO queues the remaining work and pauses new starts under resource pressure.

Under **Settings → Agent**, view the effective limit and running and queued counts, or switch off automatic dispatch to use the fixed limit, which defaults to 100. The scheduler accepts a configured ceiling of up to 10,000. Sustainable parallelism depends on the machine, the CLI, and provider limits.

### Install

Choose an artifact from the release assets. Published packages and the checksum manifest are listed on the [GitHub Releases page](https://github.com/AncoderAI/AIO/releases).

| Platform | File | How to start |
| --- | --- | --- |
| Windows x64 | `AIO_<version>_x64-setup.exe` | Run the installer, then open AIO from the Start menu. The app uses Microsoft Edge WebView2 Runtime. |
| Windows x64 portable | `AIO_<version>_x64-portable.exe` | Run the executable directly. AIO stores settings in the current Windows user's app data. |
| macOS 13.5+ | `AIO_<version>_macos_arm64.dmg` or `AIO_<version>_macos_x64.dmg` | Choose arm64 for Apple Silicon or x64 for Intel. Open the image and move AIO to Applications. Packages use ad-hoc signing and may trigger a first-launch verification prompt. |

Compare the downloaded file's hash with `SHA256SUMS.txt`. Use `Get-FileHash -Algorithm SHA256 <file>` on Windows or `shasum -a 256 <file>` on macOS.

### Get started

1. Open a folder from **Projects**. The Windows installer also adds **Open with AIO** to File Explorer.
2. In **Plugins** or **Settings → Harness**, click **Install agent** beside an agent whose CLI is missing. AIO runs the official installer and checks for the CLI when it finishes. For manual installation and first-time sign-in, use the commands below. Use **Redetect** after a manual installation.

   | Agent | Install command | First use | Official instructions |
   | --- | --- | --- | --- |
   | OMP (Oh My Pi) | Windows PowerShell `irm https://omp.sh/install.ps1 \| iex`<br>macOS / Linux `curl -fsSL https://omp.sh/install \| sh` | Run `omp` and use `/login` for providers that require sign-in. | [Oh My Pi installation](https://github.com/can1357/oh-my-pi#install) |
   | Claude Code | Windows `winget install --id Anthropic.ClaudeCode --exact`<br>macOS / Linux `curl -fsSL https://claude.ai/install.sh \| bash` | Run `claude` and follow the sign-in prompts. | [Claude Code setup](https://code.claude.com/docs/en/setup#install-claude-code) |
   | Codex CLI | `npm install -g @openai/codex` | Run `codex` and follow the sign-in prompts. | [Codex CLI installation](https://github.com/openai/codex#installing-and-running-codex-cli) |
   | Pi | `npm install -g --ignore-scripts @earendil-works/pi-coding-agent` | Run `pi`, then use `/login` to connect a provider. | [Pi installation](https://github.com/earendil-works/pi#getting-started) |
   | Grok Build | Optional standalone CLI `npm install -g @xai-official/grok` | In AIO, go to **Settings → Providers → Grok Build** and sign in with your browser. The standalone CLI uses its own `grok` sign-in. | [Grok CLI installation](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/npm/grok/README.md#install) |

   Manual `npm` commands require Node.js and npm in your terminal. Pi's manual npm installation requires Node.js 22.19 or later. AIO can prepare a temporary, checksum-verified Node.js toolchain for Pi when needed. If a newly installed command is missing, reopen your terminal and verify it is on `PATH`, then restart AIO and use **Redetect** again.

   **CLI installation troubleshooting**

   | Symptom | What to do |
   | --- | --- |
   | Install button is missing | Check the plugin status. If the CLI is already detected, enable the plugin if necessary. If the plugin is incompatible, update AIO and detect again. |
   | Installing or timed out | Wait for the current installation to finish. Switching pages does not require another click. After a timeout, detect again before retrying. |
   | Download, network, or certificate error | Check the official download site, system proxy, and trusted certificates. Retry when the connection is restored or use the documented manual install. Keep certificate verification enabled. |
   | Installer exits, permission denied, or disk full | Read the error, then check that the user install and temporary directories are writable and have free space. If managed policy blocks installation, use the method approved by your administrator. |
   | Installed but not detected | In a new terminal, run `omp --version`, `claude --version`, `codex --version`, or `pi --version` as applicable. If the command is missing, check `PATH`. If it runs, fully quit and reopen AIO, then detect again. |
   | Invalid Claude Code path or launcher script only | On Windows, select the actual `claude.exe`, save the path, and detect again. If an old override is stale, restore automatic detection. |
   | CLI found but version check failed | Run the CLI with `--version` in a terminal to identify missing dependencies, an architecture mismatch, or an OS restriction. Follow the official fix, then detect again. |
   | Pi reports missing Node.js or npm, or a checksum failure | For a manual Pi install, use Node.js 22.19 or newer and check `npm --version`. If the temporary toolchain fails verification, restore access to the official source and retry, or use the official manual steps. Keep the checksum check enabled. |
   | Ready but sign-in, 401/403, or model access fails | Sign in as described above and check your account, subscription, or API access. If using the AIO gateway, also check its upstream key, model ID, and route using the LLM troubleshooting table. |
   | Standalone Grok CLI is missing | For use inside AIO, sign in from Settings → Providers → Grok Build. Install `grok` separately for standalone terminal use. |

3. Choose an agent in the headless or terminal workspace. Send a task to a single agent, or choose a supported **Bot** when you want it to coordinate several workers. [Bot commands and reporting](assets/aio-skills/aio-bot/SKILL.md)
4. Review the results in the conversation and inspect edits in the Git or file panels. Use an isolated worktree for tasks that should run in their own checkout.

Change the conversation layout under **Settings → Appearance → Tiled card layout**. The interface supports English and Simplified Chinese and follows the system language by default.

### Configure an LLM

1. Open **LLM Gateway → Quick Add**. Paste the API base URL from your model provider, such as `https://api.example.com/v1` for an OpenAI-compatible service. Use the base URL from the provider's documentation and leave out individual endpoint paths such as `/chat/completions`.
2. Enter the exact **Model ID** and paste the provider's **API key** if required. Choose the matching **API format** or leave it on automatic detection. The display name is optional.
3. Select **Add and connect**. AIO creates the provider and route and tries to connect OMP and Claude Code. Make sure the gateway is running, then send a short test message and check which provider and model the gateway selected.

For manual setup, open **Providers → Add provider**. Choose the driver, enter the base URL, and enter the API key or the name of its environment variable. Use **Get models** to populate the list, or enter model IDs manually. Save the configuration, then use **Route groups** and **Agent integration** to configure routing and connect supported agents.

#### Verify the connection and troubleshoot

The upstream **API key** authenticates AIO to your provider. The **gateway token** authenticates a client to the local gateway. Keep both out of screenshots, logs you share, and Git commits. When testing, note whether the request appears in the gateway trace and which upstream and model were selected. If no request appears, check the agent connection before changing the upstream configuration.

| Symptom | What to check |
| --- | --- |
| Connection refused or port in use | Check that the gateway is running. If the port is in use, change it, restart the gateway, and reconnect the agent. |
| 401 / 403 | Check whether the error comes from the local gateway token or the upstream API key. Check expiry, environment variable visibility in AIO, and model access. A stored key takes precedence over the environment variable. |
| 404 / model not found | Check the base URL, API format, and model ID. Keep `/v1` where required and omit the endpoint path. Select the gateway route name in the agent and set the upstream model ID on the route member. |
| 400 / unsupported request | Check the API format. Test with a short text message, then check the model’s support for images, tools, and the requested context length. |
| Model discovery is empty or fails | Some providers do not expose a model list or restrict listing permissions. Enter the documented model ID manually, save, and test with a real message. |
| 429 / quota exceeded | Check upstream rate limits, balance, and quota. Reduce concurrency or wait for the limit window to reset. A route can include a backup provider. |
| Timeout / 502 / 503 / TLS error | Check DNS, proxy, certificates, and upstream availability. Use a short request to distinguish connectivity from a long-request timeout. Keep certificate verification enabled. |
| Agent connection fails or still uses old settings | Check that the plugin is installed, the gateway is running, and a route exists. Quit the agent, reconnect it under Agents, then relaunch and check the gateway trace. |
| No automatic switching | Enable automatic switching and check that the selected route has at least two usable candidates. Inspect the routing trace. Switching applies to subsequent requests. |

### Develop

Use Node.js 24.15.0 or newer and npm 12.0.2 or newer, plus the Rust toolchain for your target. If npm needs updating, run `npm run toolchain:bootstrap` to install the verified npm archive under the invoked npm's configured global prefix with install-time lifecycle scripts disabled. From the repository root, run

```sh
npm ci
npm run typecheck
npm test
npm run check
```

Use the Tauri build instructions to stage the bundled Node runtime and build the desktop app. The Windows packaging guide covers the installer, portable executable, and checksum verification. The GitHub release workflow defines the published platform matrix. [Tauri build and verification](research/tauri-spike/README.md#本机编译) · [Windows packaging](research/tauri-spike/windows-packaging.md) · [Release workflow](.github/workflows/release-aio-tauri.yml)

## 简体中文

AIO 设计理念是 **All in One, 0 Friction**，在任何端（PC端、移动端），调用任何 AI coding Agent、任何 Personal agent、使用任何 LLM，消除任何摩擦。当前桌面版基于 Tauri，以低内存占用为设计目标，可以调用 OMP、Claude Code、Codex、PI 和 Grok Build。AIO提供LLM网关，可将任何LLM API 接入模型，该网关支持智能切换LLM。

### 主要功能

<table width="100%">
  <thead>
    <tr><th scope="col" width="26%" align="left">功能</th><th scope="col" width="74%" align="left">用途</th></tr>
  </thead>
  <tbody>
    <tr><th scope="row" align="left">项目与会话</th><td>同时打开和分类多个项目，搜索项目与会话，独立展开多个项目的历史列表。可以恢复已保存的会话，蓝点显示正在运行的 Agent，项目行可直接打开对应目录。</td></tr>
    <tr><th scope="row" align="left">Bot 工作区</th><td>发送消息、使用支持图像的 Agent 上传图片附件，查看流式回复与工具活动，并在当前回合执行时排队追加消息。默认使用平铺卡片，最近活动的会话排在前面，可切换为纵向列表。</td></tr>
    <tr><th scope="row" align="left">终端工作区</th><td>多个 CLI 标签可与 Bot 工作区并排使用。支持直接输入或通过底部输入框提交。底部输入框等待就绪时可以取消，确认尚未发送时可以重试，状态不明时先检查终端。支持的终端会话可从历史恢复。</td></tr>
    <tr><th scope="row" align="left">Agent 插件</th><td>独立管理 OMP、Claude Code、Codex、PI 和 Grok Build。可以查看插件就绪状态并重新检测 CLI，已就绪的插件按支持范围提供模型和 Bot 选项。</td></tr>
    <tr><th scope="row" align="left">Bot 派工</th><td>向 Bot 描述目标和验收条件。Bot 可以并行派发命名任务，为每项任务选择可用模型或网关路由，汇总进度并继续已有 Agent 会话。使用网关路由的 Agent 可在任务执行期间自动切换模型。 <a href="assets/aio-skills/aio-bot/SKILL.md">Bot 操作说明</a></td></tr>
    <tr><th scope="row" align="left">Git 审阅</th><td>查看项目状态、文件差异、提交图和提交之间的对比。在工作台中暂存、取消暂存、还原和提交改动。</td></tr>
    <tr><th scope="row" align="left">Worktree 隔离</th><td>支持的编程会话可以在独立 Git worktree 中执行。可以审阅改动，并在 Worktree 回收站中恢复可恢复的已关闭 worktree。</td></tr>
    <tr><th scope="row" align="left">文件、预览与 IDE</th><td>浏览项目目录，搜索文件和代码，预览源文件或本地 HTML。通过工具栏在已安装且受支持的桌面编辑器中打开仓库。</td></tr>
    <tr><th scope="row" align="left">LLM 网关</th><td>配置本地 OpenAI、Anthropic 兼容网关，接入上游服务、检测模型、为支持的 Agent 配置路由，并查看请求路由过程。</td></tr>
    <tr><th scope="row" align="left">活动、技能与命令</th><td>查看 CLI 活动，浏览可用技能及详情，通过命令面板进入常用工作区操作。可用技能因运行时而异。</td></tr>
    <tr><th scope="row" align="left">工作区设置</th><td>调整界面语言、主题、字体大小、动效和会话布局。项目侧栏默认展开，并记住上次手动选择的状态。</td></tr>
  </tbody>
</table>

### Worktree 与回收站

1. **自动创建。** 打开 Git 项目，新建无头 Agent 或 Bot 标签。AIO 会为该标签准备独立的 Git worktree 和分支。使用终端会话时，在开始任务前勾选 **在 Worktree 中编辑**。
2. **移入回收站。** 点击无头会话标签或卡片上的 **×**。AIO 将标签存入 **Worktree 回收站**，保留关联的 worktree 供恢复。
3. **恢复。** 点击左侧工具栏的垃圾桶图标，在原项目分组下找到对应条目，点击 **恢复** 即可重新打开标签。
4. **安全清理。** 在回收站中点击 **一键清理**。AIO 只移除通过安全检查的条目，并释放 **历史集成 Worktree** 中干净的检出目录；历史集成区域也提供 **一键释放**，可批量释放其中的干净目录。仍有任务运行、存在本地改动或还有待合并提交的条目会保留。可以先恢复这些条目，检查和处理改动后再清理。清理成功的条目无法再通过 AIO 的回收站恢复。

### LLM 网关与自动切换模型

打开「LLM 网关」即可启动或停止本机 OpenAI、Anthropic 兼容端点，配置上游地址和凭据，并探测可用模型。一个路由组可以包含多个候选模型，支持网关的 Agent 可以使用同一个路由名。

- **路由组**支持顺序故障转移和轮询。顺序故障转移按配置顺序尝试候选，轮询在请求间轮换候选的优先顺序。
- **自动切换 LLM**根据近期网关调用结果重排至少有两个候选的路由。可以选择健康优先、均衡或轮换，并设置检查间隔与回溯窗口。重排结果用于后续请求。
- **Bot 派工期间自动切换模型**。Bot 把任务派给使用多候选网关路由的 Agent 后，若网关开启自动切换，该 Agent 的后续请求可以切到其他上游模型，继续使用同一路由和会话。
- **Agent 接入与路由追踪**支持对兼容的 Agent 应用和恢复网关配置，并查看每次请求所选的上游和模型。网关页面也提供本机端点、访问令牌和最近一次自动重排状态。

### 自适应派发并行 Agent 的数量

同一个 AIO 实例内，所有项目共享无头任务的并发额度。当运行和排队任务合计超过 32 个时，自动调度根据 CPU 核心数、CPU 占用率、总内存和可用内存决定每批能增加多少任务。其余任务继续排队，资源紧张时暂停新增启动。

在「设置 → 智能体」可以查看有效上限、运行数和排队数，也可以关闭自动调度，使用默认值为 100 的固定上限。调度器的配置上限为 10,000，实际能稳定运行多少取决于电脑、CLI 和模型服务的限制。

### 安装与上手

1. 从发布页选择 Windows x64 安装版或便携版。macOS 用户根据芯片选择 Apple Silicon 的 arm64 或 Intel 的 x64。Windows 需要 WebView2 Runtime。发布页提供 SHA-256 校验清单。 [GitHub Releases](https://github.com/AncoderAI/AIO/releases)
2. 在「项目」中打开仓库目录。Windows 安装版还支持从资源管理器右键菜单选择 **Open with AIO**。
3. 在「插件」或「设置 → 运行环境」中，点击缺少 CLI 的 Agent 旁边的「一键安装 Agent」。AIO 会运行官方安装程序，并在结束后自动检测。手动安装和首次登录可参考下表。手动安装后，点击「重新检测」确认可用。

   | Agent | 安装命令 | 首次使用 | 官方说明 |
   | --- | --- | --- | --- |
   | OMP（Oh My Pi） | Windows PowerShell `irm https://omp.sh/install.ps1 \| iex`<br>macOS / Linux `curl -fsSL https://omp.sh/install \| sh` | 运行 `omp`，对需要登录的服务商使用 `/login`。 | [Oh My Pi 官方安装](https://github.com/can1357/oh-my-pi#install) |
   | Claude Code | Windows `winget install --id Anthropic.ClaudeCode --exact`<br>macOS / Linux `curl -fsSL https://claude.ai/install.sh \| bash` | 运行 `claude`，按提示登录。 | [Claude Code 官方安装](https://code.claude.com/docs/en/setup#install-claude-code) |
   | Codex CLI | `npm install -g @openai/codex` | 运行 `codex`，按提示登录。 | [Codex CLI 官方安装](https://github.com/openai/codex#installing-and-running-codex-cli) |
   | Pi | `npm install -g --ignore-scripts @earendil-works/pi-coding-agent` | 运行 `pi`，用 `/login` 接入模型服务商。 | [Pi 官方安装](https://github.com/earendil-works/pi#getting-started) |
   | Grok Build | 可选的独立 CLI `npm install -g @xai-official/grok` | 在 AIO 内使用时，到「设置 → 服务商 → Grok Build」点击「浏览器登录」，无需单独安装 CLI。独立 CLI 则运行 `grok` 登录。 | [Grok CLI 官方安装](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/npm/grok/README.md#install) |

   手动执行 `npm` 命令需安装 Node.js 和 npm。手动通过 npm 安装 Pi 需要 Node.js 22.19 或更新版本。通过 AIO 安装 Pi 时，缺少依赖会自动准备经过校验的临时 Node.js 工具链。如果新命令无法找到，请重新打开终端并确认命令已在 `PATH` 中，再重启 AIO 并点击「重新检测」。

   **插件 CLI 安装常见异常**

   | 现象 | 解决方法 |
   | --- | --- |
   | 安装按钮未显示 | 先看插件状态。CLI 已检测到时无需重复安装，插件已禁用时点「启用」。若提示版本不兼容，先更新 AIO，再重新检测。 |
   | 正在安装或安装超时 | 等待当前安装结束，切换页面后无需再次点击。超时后先点「重新检测」，确认未安装成功再重试。 |
   | 下载失败、连接超时或证书错误 | 检查能否访问表中的官方站点，以及系统代理和证书配置。网络恢复后重试，或使用官方手动安装命令。不要关闭证书校验。 |
   | 安装程序退出、权限不足或磁盘空间不足 | 先查看报错，再检查用户安装目录和临时目录是否可写、磁盘空间是否足够。企业策略拦截时请管理员确认允许的安装方式。 |
   | 安装完成但 AIO 未检测到 | 在新终端运行对应的 `omp --version`、`claude --version`、`codex --version` 或 `pi --version`。命令找不到时检查 `PATH`。命令能运行时彻底退出并重新打开 AIO，再点「重新检测」。 |
   | Claude Code 路径无效或仅检测到启动脚本 | Windows 下用「选择文件」选中实际的 `claude.exe`，保存后重新检测。旧手动路径失效时，可先点击「恢复自动检测」。 |
   | 找到了 CLI，但版本检查失败 | 在终端直接运行该 CLI 的 `--version`，查看缺失依赖、架构不匹配或系统拦截的具体提示。按官方说明修复后再检测。 |
   | Pi 缺少 Node.js 或 npm，或临时工具链校验失败 | 手动安装需 Node.js 22.19 或更新版本并确认 `npm --version` 可运行。若临时工具链校验失败，恢复官方源连接后重试，或按表中官方步骤手动安装。不要跳过校验。 |
   | 已就绪但提示未登录、401/403 或无模型权限 | 先按表中的方式登录对应厂商，核对账号、订阅或 API 权限。使用 AIO 网关时，还要核对上游密钥、模型 ID 和路由，见前面的 LLM 排错表。 |
   | Grok Build 找不到独立 CLI | 在 AIO 内使用时到「设置 → 服务商 → Grok Build」点「浏览器登录」。只有独立终端使用才需要安装 `grok`。 |

4. 在 Bot 工作区或终端工作区选择 Agent 并发送任务。需要跨 Agent 协作时，选择支持的 Bot 并说明目标和验收条件。 [Bot 命令与进度汇报](assets/aio-skills/aio-bot/SKILL.md)
5. 项目侧栏默认展开，并恢复上次手动收起或展开的状态。可在「设置 → 外观 → 平铺卡片模式」更改会话布局。界面语言默认跟随系统，也可手动选择简体中文或 English。

### LLM 填写步骤

1. 打开「LLM 网关 → 快速添加」。在「API URL」填写模型服务商提供的 API 基础地址，例如 OpenAI 兼容服务可填写 `https://api.example.com/v1`。以服务商文档为准，地址末尾不用附加 `/chat/completions` 等具体接口路径。
2. 在「模型 ID」填写服务商提供的完整模型标识。服务商要求鉴权时，在「API Key」粘贴对应密钥。「API 格式」可选自动识别，也可手动选择 OpenAI 兼容或 Anthropic 兼容。显示名称选填。
3. 点击「添加并接入」。AIO 会创建服务商和路由，并尝试接入 OMP 与 Claude Code。确认网关正在运行后，发送一条简短测试消息，在网关中查看实际使用的服务商和模型。

如需手动配置，在「服务商 → 添加服务商」选择驱动并填写基础 URL。密钥可填写在「API 密钥」，也可通过「密钥环境变量」填写变量名。点击「获取模型」导入模型列表，服务商未返回列表时可手动填写模型 ID。保存配置后，可在「路由组」和「Agent 接入」中指定路由并接入支持的 Agent。

#### 验证与常见异常

上游 **API 密钥**用于 AIO 访问模型服务商，**网关令牌**用于客户端访问本机网关。两种凭据都不要贴到截图、共享日志或 Git 提交中。测试时先在网关里确认是否有请求记录，再查选中的服务商、模型及错误。如果没有请求记录，先检查 Agent 接入。

| 现象 | 检查与处理 |
| --- | --- |
| 连接被拒绝或端口占用 | 先确认网关显示运行中。端口被占用时换一个可用端口，重启网关并重新接入 Agent。 |
| 401 / 403 | 区分本机网关令牌和上游 API 密钥。核对密钥是否过期、变量是否对 AIO 进程可见，以及账号是否有模型权限。同时填写密钥和环境变量时，本机保存的密钥优先。 |
| 404 / 找不到模型 | 核对基础 URL、API 格式和模型 ID。保留服务商要求的 `/v1`，去掉具体接口路径。Agent 使用网关路由名，路由成员才填写上游模型 ID。 |
| 400 / 参数不支持 | 核对兼容格式。先用纯文本短消息测试，再检查模型是否支持图片、工具调用或相应的上下文长度。 |
| 获取模型为空或失败 | 有些服务商不提供模型列表，或密钥没有查询权限。按服务商文档手动填写完整模型 ID，保存后实际发一条消息验证。 |
| 429 / 额度不足 | 核对上游限流、余额和套餐额度。降低并发或等待限流窗口恢复。多候选路由可配置可用的备用服务商。 |
| 超时 / 502 / 503 / TLS 错误 | 检查 DNS、代理、证书和上游服务状态。先用短请求区分连通问题和长请求超时。保留证书校验。 |
| Agent 接入失败或仍走旧配置 | 确认 Agent 插件已安装、网关运行中且已有路由。退出 Agent 后，在「Agent 接入」重新接入，再启动 Agent 并查看网关请求记录。 |
| 没有自动切换 | 确认已开启自动切换，所选路由至少有两个可用候选，并查看路由追踪。切换作用于后续请求，正在执行的请求不会因此迁移。 |

### 开发与反馈

使用 Node.js 24.15.0 或更新版本、npm 12.0.2 或更新版本和目标平台的 Rust 工具链。执行 `npm ci` 安装依赖。使用 `npm run typecheck`、`npm test` 和 `npm run check` 验证改动。桌面启动和打包请按 Tauri 指南准备原生资源。 [Tauri 构建与验证](research/tauri-spike/README.md#本机编译) · [Windows 打包](research/tauri-spike/windows-packaging.md)

安全问题请按项目安全政策报告。 [安全政策](.github/SECURITY.md)

## License · 许可证

MIT. [LICENSE](LICENSE) · [NOTICE](NOTICE.md)
