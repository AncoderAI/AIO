# AIO

[简体中文](#zh) · [English](#en) · [GitHub Releases](https://github.com/AncoderAI/AIO/releases)

<a id="zh"></a>

## 简体中文

AIO 是一个基于 Tauri 的桌面编程工作台。你可以在同一个界面里打开项目、切换 OMP、Claude Code 和 Codex，或让其中一个 CLI 作为 Bot，协调其他 CLI 完成任务。

### 下载和安装

打开 [GitHub 最新正式版](https://github.com/AncoderAI/AIO/releases/latest)，在 **Assets** 中按系统和架构选文件。

| 平台 | 下载文件 | 操作 |
| --- | --- | --- |
| Windows x64 安装版 | `AIO_<版本>_x64-setup.exe` | 运行安装程序，再从开始菜单打开 AIO。需要 Microsoft Edge WebView2 Runtime。 |
| Windows x64 便携版 | `AIO_<版本>_x64-portable.exe` | 双击直接运行。界面设置保存在当前 Windows 用户的数据目录。 |
| macOS 13.5 或更新版本 | `AIO_<版本>_macos_arm64.dmg` 或 `AIO_<版本>_macos_x64.dmg` | 在「关于本机」查看芯片类型。Apple Silicon 选 arm64，Intel 选 x64。打开映像，将 AIO 拖到「应用程序」。 |

有需要时可用发布页的 `SHA256SUMS.txt` 检查下载。Windows 使用 `Get-FileHash -Algorithm SHA256 <文件>`，macOS 使用 `shasum -a 256 <文件>`。将输出与清单中的同名条目比较。

当前 macOS 包使用临时签名，尚未通过 Apple 公证。macOS 可能在首次打开时提示验证开发者身份。

### 快速上手

1. **准备 CLI。** 在本机安装并登录你要用的 OMP、Claude Code 或 Codex。三者可独立使用。安装 AIO 插件和安装厂商 CLI 是两个步骤。
2. **打开项目。** 在 AIO 中使用「项目」页面或文件夹选择器添加工作目录。Windows 安装版也可在资源管理器里用 **Open with AIO** 打开文件夹。
3. **启用插件。** 在「插件」页安装并启用需要的插件。CLI 未就绪时点「重新检测」，并检查终端中能否运行对应命令。Claude Code 的插件卡片还可选择原生可执行文件。
4. **选择 CLI 并运行。** 打开项目，在底部输入区域的运行时菜单选择插件。可以从输入框发送任务，也可以在终端标签内直接交互。隐藏终端面板会保留运行中的任务，关闭终端标签会结束该终端的进程。
5. **切换语言。** 进入「设置 → 外观 → 界面语言」，选择「跟随系统」「简体中文」或「English」。新配置默认跟随系统。

**macOS 的 CLI 路径。** 从 Finder 启动的 AIO 会检查 `PATH`、`~/.local/bin`、Apple Silicon 的 `/opt/homebrew/bin`、Intel Mac 常用的 `/usr/local/bin`，以及 Bun、Volta 和 pnpm 的常见位置。CLI 安装在自定义目录时，可在 Claude Code 插件卡片选择可执行文件，在智能体设置中填写 OMP 可执行文件路径，或在启动 AIO 的环境中用 `AIO_CODEX_BINARY` 指定 Codex 的绝对路径。

### 当前功能

- **独立 CLI 插件**。OMP、Claude Code 和 Codex 分别管理安装、启用、禁用和卸载。各插件负责自己的启动、交互和会话恢复规则。
- **项目和会话工作台**。可切换项目、查看会话历史、使用多个终端标签，以及查看 Git 状态、差异和已有 worktree。终端恢复使用对应 CLI 的原生会话能力。
- **Bot 派工**。在底部选择某个 CLI 作为 Bot 后，底部输入会发给 Bot。Bot 可在同一项目下创建工作终端、选择支持的模型、发送任务、收取进度和结果，再决定复查、继续派工或结束。并行写入的 worktree 分配目前属于设计。
- **技能界面**。工作台提供技能浏览、详情和生成入口。实际发现和执行能力随桌面平台及运行时而异。命令行输出、模型回复和项目文件使用各自的内容语言。

### 使用 Bot

在底部的 Bot 选择器选 **OMP Bot**、**Claude Code Bot** 或 **Codex Bot**，然后输入目标和验收要求。工作终端会在标签中出现，可随时查看。工作 CLI 或其 hook 可主动汇报进度、阻塞或完成，Bot 据此验收或继续派工。结束时可关闭 Bot 及其创建的工作终端。控制命令、Bash 和 PowerShell 示例见 [Bot 技能](assets/aio-skills/aio-bot/SKILL.md)。

### 开发和反馈

- 需要 Node.js 24.15.0 或更新版本和 npm 12.0.2 或更新版本。用 `npm ci` 安装依赖，再按 [Tauri 构建与验证说明](research/tauri-spike/README.md) 准备桌面资源及工具链。
- 运行 `npm run typecheck`、`npm test` 和 `npm run check`。插件架构和独立启停验收见 [CLI 插件设计](research/tauri-spike/coding-cli-plugin-design.md)。
- 安全问题请按 [安全政策](.github/SECURITY.md) 报告。

<a id="en"></a>

## English

AIO is a Tauri desktop workspace for coding with OMP, Claude Code, and Codex. Open a project, switch between the CLIs, or select one CLI as a Bot to coordinate work across the others.

### Download and install

Open the [latest GitHub release](https://github.com/AncoderAI/AIO/releases/latest) and choose a file under **Assets** for your platform and architecture.

| Platform | File | What to do |
| --- | --- | --- |
| Windows x64 installer | `AIO_<version>_x64-setup.exe` | Run the installer, then launch AIO from the Start menu. Requires Microsoft Edge WebView2 Runtime. |
| Windows x64 portable | `AIO_<version>_x64-portable.exe` | Run the executable directly. AIO stores its settings in your Windows user data directory. |
| macOS 13.5 or later | `AIO_<version>_macos_arm64.dmg` or `AIO_<version>_macos_x64.dmg` | Check **About This Mac** for your chip type. Choose arm64 for Apple Silicon or x64 for Intel, open the disk image, and drag AIO to **Applications**. |

To verify a download against `SHA256SUMS.txt`, run `Get-FileHash -Algorithm SHA256 <file>` on Windows or `shasum -a 256 <file>` on macOS. Compare the result with the line for the downloaded filename.

The current macOS builds use ad-hoc signing and have no Apple notarization. macOS may show a developer verification prompt on first launch.

### Quick start

1. **Set up a CLI.** Install and sign in to OMP, Claude Code, or Codex on your machine. You can use any one independently. Installing an AIO plugin and installing its vendor CLI are separate steps.
2. **Open a project.** Use the **Projects** page or the folder picker to add a working directory. The Windows installer also adds **Open with AIO** to the File Explorer context menu.
3. **Enable the plugin.** Install and enable it on the **Plugins** page. If the CLI is unavailable, refresh detection and confirm that the command works in a terminal. The Claude Code plugin also lets you select its native executable.
4. **Choose and run a CLI.** Use the runtime menu beside the composer. Send a task from the composer or interact directly in a terminal tab. Hiding the terminal panel keeps its tasks running. Closing a tab ends that terminal's process.
5. **Choose your language.** Go to **Settings → Appearance → Interface language** and select **System default**, **Simplified Chinese**, or **English**. New profiles follow the system language.

**CLI paths on macOS.** When launched from Finder, AIO checks `PATH`, `~/.local/bin`, `/opt/homebrew/bin` on Apple Silicon, `/usr/local/bin` commonly used on Intel Macs, and standard Bun, Volta, and pnpm locations. For a custom installation, select the executable on the Claude Code plugin card, set the OMP executable path in agent settings, or set `AIO_CODEX_BINARY` to the absolute path in the environment that launches AIO.

### Current features

- **Independent CLI plugins.** Install, enable, disable, and uninstall OMP, Claude Code, and Codex separately. Each adapter owns its CLI's launch, interaction, and session recovery rules.
- **Project and session workspace.** Switch projects, browse session history, open multiple terminal tabs, and view Git status, diffs, and existing worktrees. Terminal recovery uses each CLI's native session capabilities.
- **Bot delegation.** Select a CLI as a Bot to route composer input to it. The Bot can start workers in the same project, select supported models, send tasks, receive progress and results, and decide whether to review, delegate further, or finish. Worktree allocation for parallel edits is documented as a design.
- **Skills interface.** Browse skills, inspect details, and open the skill generation form. Skill discovery and execution depend on the desktop platform and runtime. CLI output, model replies, and project files keep their own content languages.

### Use a Bot

Choose **OMP Bot**, **Claude Code Bot**, or **Codex Bot** at the bottom of the workspace, then describe the goal and acceptance criteria. You can inspect the resulting worker tabs. A worker CLI or its hook can report progress, blockers, or completion so the Bot can review or continue the work. You can close the Bot and its worker terminals when finished. See the [AIO Bot skill](assets/aio-skills/aio-bot/SKILL.md) for control commands and Bash and PowerShell examples.

### Development and feedback

- Install Node.js 24.15.0 or later and npm 12.0.2 or later. Run `npm ci`, then follow the [Tauri build and verification guide](research/tauri-spike/README.md) for native tooling and bundled resources.
- Run `npm run typecheck`, `npm test`, and `npm run check`. See the [CLI plugin design](research/tauri-spike/coding-cli-plugin-design.md) for adapter boundaries and plugin isolation checks.
- Follow the [security policy](.github/SECURITY.md) to report security issues.

## 许可证 · License

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE.md).
