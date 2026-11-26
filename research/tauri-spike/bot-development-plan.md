# AIO Bot 方案与开发计划

用户在底部选择无 Bot（默认）、OMP、Claude Code 或 Codex。选择后启动独立 PTY，标签使用 CLI 名称加 _Bot。输入通过该 PTY 的标识路由，即使用户正在查看工作终端也应送达 Bot。

## 设计

复用 App.tsx 的工作区状态、TerminalDrawer.tsx 的终端展示与 Tauri workbench-service.ts 的终端生命周期。Bot 与工作终端以实例 ID 关联。同一个 CLI 可同时承担两种角色。Bot 通过脚本创建、输入和关闭自己在当前工作区创建的终端。接收执行反馈后自行决定后续动作。Skill 描述计划、执行、验收的模型选择原则，具体执行顺序由 Bot 决定。

## 实施和验收

1. 实现四项选择、终端角色和按实例投递的输入路径。验证切换标签、关闭 Bot、切换项目和启动失败。
2. 实现受当前 Bot 会话约束的脚本入口，复用终端生命周期，在 AIO 中显示工作终端。
3. 关联工作终端的进度、完成和异常退出事件，投递到所属 Bot，区分 CLI 进程退出与一次任务完成。
4. 添加操作说明和回归覆盖，运行类型检查、定向测试并按 Windows Tauri 交付流程构建和验证。

## 实验记录

本机已安装三个 CLI。OMP 和 Claude Code 的帮助均提供追加系统提示的参数，Codex 支持按次覆盖配置。在 Windows ConPTY 上连续投递两条需要 shell 展开环境变量的命令，两条均收到执行结果，随后显式退出得到退出码 0。这个实验验证了终端可复用，以及 PTY 的退出不能作为每一轮任务的完成信号。真实模型的执行结果仍需独立验证。

## 使用流程

在已打开的项目底部选择 Bot，再输入目标。选择不同的终端标签可以观察执行过程；底部输入继续送往选定的 Bot。关闭 Bot 会结束它拥有的工作终端，普通终端按原有方式使用。

随包控制脚本提供 create、list、send、close、events 和 report。Bot 可以等待最多 25 秒获取新事件。工作 CLI 可主动报告进展、阻塞或完成，也可通过自己的 hook 调用 report。宿主自动记录终端生命周期，每条工作报告由宿主关联工作终端 ID。模型是否实际执行 report 取决于该轮任务执行情况，用户可在标签中查看工作终端。

## 复验入口

- Windows 随包链路：运行 `node research/tauri-spike/verify-cli-plugins.mjs --bot-only`。使用随包 sidecar、控制脚本、真实 Windows PTY 和模拟 CLI，无需模型账户。
- WebView2 界面：现有 debug `--smoke-ui` 测试覆盖 Bot 选择、标签、跨标签输入和关闭。

## 模型选择与反馈

Bot 可以用 `create <cli> --model <model-id>` 为工作终端指定模型。模型 ID 采用对应 CLI 支持的名称，省略时使用其默认配置。技能会随启动提示提供给三种 Bot。工作终端每次新开会话，凭证仅可向所属 Bot 上报。任务完成后，工作终端可继续接收下一条指令。

## 验证范围

Tauri 前后端 TypeScript 检查及 Rust 格式检查通过；Bot 选择、终端重放与输入相关前端定向测试通过。全仓 Vitest 的一次运行有 169 项失败；在独立 HEAD 快照中重现了至少 35 项，包括子进程、已有文案、文档缺失及换行符检查问题。其余失败未逐项归因。

## 试用反馈与追加验收

试用时 Bot 发往 Codex 和 Claude Code 的文本已进入输入框，但未执行。Windows shell 的回显和命令执行均不足以证明交互式 CLI 已提交任务。追加验证要求是区分输入、提交、进入任务运行状态，并确保仅提交一次。实际交互测试优先使用隔离配置和本地反馈，避免依赖模型账户或计费。

实测真实 Codex 和 Claude Code 时，将模型地址指向隔离的本机端口。旧序列下，两者都只显示普通提示文本；改为粘贴正文、等待 100ms、单独输入 Enter 后，两者均进入可用 Esc 中断的运行态。独立的 /status 对照也打开了状态面板。该实验检验提交动作，未产生真实模型回复。

正式验收使用真实 TerminalService.create 和 submitTask 路径驱动两款交互式 CLI，普通指令均进入运行状态。WebView2 工作台与桌面桥接 smoke 通过。随包控制脚本验证了创建、发送、工作终端上报、Bot 读取事件及关闭。Windows 正式安装包、便携版和 SHA-256 清单发布于 release 根目录。

## 长多行任务的二次修正

截图对应运行中的便携版确实使用拆分写入和 100 ms 延时。Claude Code 的 Bash 工具把 PowerShell 字符串定界符传进了任务，且多行文本仍可能在 Codex 启动重绘期间进入编辑区。新增 UTF-8 标准输入。对新 Codex，技能优先使用 `create codex --stdin`，将首任务作为 Codex 原生位置参数传入。已有工作终端继续用 `send`。技能分别给出 Bash、PowerShell 示例。

本机真实 Codex 0.172.0 的模型地址指向本地模拟 Responses 接口。原生首任务包含 581 字符、中文、6 项列表、空行、首尾单独的 @ 及末尾换行。接口只收到一次请求，用户正文字段与源文本 581/581 一致。已就绪终端经粘贴、右方向键、Enter 提交时同样收到一次请求；Codex 编辑器裁掉最后一个换行，其余字符一致。

## 手工输入的独立验收

用户补充，直接在 AIO 的 Codex 终端手工输入再按 Enter 也会留下草稿。该操作走 xterm 键盘输入及 terminal:input，不经过 Bot send 或底部 Composer。新增验收应在真实 WebView2 中聚焦终端、逐键输入、按 Enter，并用本地模型接口断言收到恰好一个用户请求。同时覆盖中文输入法的候选确认与实际提交、Shift+Enter 换行，避免重复发送。

## Codex 手工回车修正与复验

AIO 启动的交互式 Codex 使用 `disable_paste_burst=true`，避免终端键盘经异步 IPC 到达时被识别为粘贴连击。终端组件将按键交给 xterm 处理，避免提前取消 Enter 的默认行为。可运行 `node research/tauri-spike/verify-codex-terminal-enter.mjs <Codex 可执行文件绝对路径>` 复验。它启动独立的调试工作台和本地模拟接口，在聚焦的 WebView2 终端逐键输入英文，提交中文输入法文本，再按一次 Enter，断言 Codex 0.172.0 发出恰好一次、正文完全一致的请求。

随包 Bot 生命周期、WebView2 工作台 smoke、TypeScript 和 38 项定向回归均通过。模型提交验证使用本地接口。
