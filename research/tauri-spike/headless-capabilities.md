# AIO 无头能力与终端操作清单

## 插件职责与派发规则

用户明确指定 Agent 或高级功能时，Bot 优先遵循指定组合。不支持时应说明限制，不能将普通调用标为已使用该功能。用户未指定时，由 Bot 按任务语义选择，简单任务默认普通调用。该选择由 Bot 指令引导，适配器校验最终收到的指令。

| 层次 | 负责内容 |
|---|---|
| [Bot 指令](../../assets/aio-skills/aio-bot/SKILL.md) | 通用选择原则、任务依赖、有限轮次和显式要求优先 |
| [已有插件注册表](cli-plugins/adapters.ts) | 从已注册插件汇总原生操作说明，供主 Bot 和嵌套任务使用 |
| [Claude](cli-plugins/claude/adapter.ts)、[PI](cli-plugins/pi/adapter.ts)、[OMP](cli-plugins/omp/adapter.ts)、[Codex](cli-plugins/codex/adapter.ts) | 每个插件独立定义 native.guide、queries、describe。Claude、PI、Codex 还提供 run，OMP 通过会话文件和受控 RPC 管理器执行 |
| [命名任务服务](named-bot-tasks.ts) | 校验指令所属 Agent，控制并发、轮次、间隔、恢复。原生查询只允许插件声明的只读操作进入循环 |
| [派发服务](bot-control.ts) | 在请求受理后记录一次已派发的子任务和功能标签，批量派发只列成功受理的成员 |

卡片表示派发配置，不能证明每个成员已开始执行或已用完计划轮次。Team 数量表示同批已受理成员数，不包括 CLI 自行启动的内部代理。没有实时计数和 Token 用量展示。PI、Codex 的 think 可以随首次派发发送；会话查询仍要求已有任务。

## 第四轮：会话控制与重复查询

使用已有任务名，通过 `task-continue` 的标准输入发送下表指令。所有操作都走无头协议，不解析终端画面。示例中的 JSON 直接作为文本传入，无需添加 shell 引号。

| 指令示例 | 作用与限制 |
|---|---|
| `/claude --max-turns 4 --json-schema {"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]} -- 检查测试结果` | 限制本次 Claude 执行轮次并请求结构化结果。上限和任务验收分开判断 |
| `/omp get_available_models`、`/omp get_available_thinking_levels`、`/omp get_last_assistant_text` | 查询模型、推理等级或最后一条助手文本 |
| `/omp compact` | 请求原生压缩，会修改上下文 |
| `/pi set_session_name 构建检查`、`/pi get_entries` | 设置会话名或查看条目元数据。get_entries 可附带起始条目 ID |
| `/codex think high 检查测试结果` | 在原线程按指定推理等级执行新一轮工作，不切换模型 |
| `/codex experimentalFeature/list`、`/codex account/rateLimits/read` | 查询实验功能或用量窗口，结果依赖本机版本及账号支持 |

### 轮询策略

1. 选用命名任务已有的有界循环。发送 `/loop 3 5m /omp goal get` 后先查一次，之后每轮结束等待五分钟，等待期间释放容量。最终返回最后一次结果。查询列表见 [nativeLoopQuery](named-bot-tasks.ts)。
2. 每个厂商各自调度可以保留原生事件，但不同 CLI 对退出、续跑及取消的支持不一致。
3. 外部定时器反复创建命名任务容易丢失会话归属，且需要额外维护取消和去重状态。

只有明确列入白名单的原生查询能在已有会话内轮询。修改类指令、原生目标和推理任务不允许嵌套执行。普通自然语言循环仍由模型处理。

## 第三轮：四种 CLI 的原生操作

以下指令是 AIO 命名任务的输入。创建任务用 `task-start`，续接用 `task-continue`，均从标准输入传入指令。任务名确定所属工作区、Agent 和原生会话，不能通过指令切换到别人的会话。指令写在输入开头，正文中提到命令不会触发操作。

| 输入 | 执行行为 |
|---|---|
| `/codex thread/read` | 读取已保存的命名任务线程摘要。核对线程和工作目录，不返回聊天记录 |
| `/codex skills/list` | 列出当前工作目录可用的技能及启用状态 |
| `/codex model/list` | 查询模型目录，不改变任务选用的模型 |
| `/pi get_available_models` | 仅返回模型标识，不透传供应商配置 |
| `/pi think high 检查最近修改` | 请求设置推理等级，得到成功回执后再发送任务。先用 `/pi get_available_thinking_levels` 核对模型支持的等级 |
| `/pi compact 保留验证结论` | 将可选说明作为原生压缩请求的 customInstructions 参数 |
| `/claude --agent Explore --effort high -- 检查最近变更` | 本次调用选择已配置的代理和推理等级。代理名称及等级需由当前 CLI 和模型支持 |
| `/claude --max-budget-usd 1 -- /goal 修复测试并验证` | 原生目标，预算传给本次 Claude 进程。先核对完成证据，不能将进程结束视为目标达成 |
| `/claude /context`、`/claude /list-agents` | 请求上下文或代理信息 |
| `/claude /compact 保留测试进度` | 请求压缩当前上下文，可省略保留说明 |
| `/omp get_available_commands`、`/omp get_session_stats`、`/omp get_tree` | 在已有 OMP 任务上查询命令清单、会话统计或树结构。树摘要不返回对话正文 |
| `/omp goal get`、`/omp goal pause`、`/omp goal drop` | 查询、暂停或删除已有目标。drop 会移除目标 |
| `/omp get_subagents` | 查询当前运行时可见的子代理 |
| `/omp steer_subagent ID 新指令`、`/omp cancel_subagent ID` | 只对仍存活且匹配的无人值守会话有效。普通命名任务运行中拒绝并发续接，结束后通常已关闭运行时，因此不能用它控制已退出的子代理 |

优先复用原生协议。Claude 用参数数组和 Stream JSON，OMP 走单独的无人值守 RPC 白名单。另一种方案是统一用 AIO 任务模拟所有高级操作，但无法读取原生会话树。第三种方案是长期保留每个 CLI 进程，适合实时子代理控制，但需要额外的并发、取消和孤儿进程管理。当前采用第一种，跨 Agent 协作与定时循环仍由 AIO 管理。

原生目标与 AIO 的 `/goal N` 分开使用。Claude 的 `--agent` 只选择当前代理，多人派发使用 `task-team`。OMP 的 `--goal` 不能配合 `-p`，RPC 中创建和恢复目标可能引发后续回合，当前入口不接受这两项。参见 [Claude CLI](https://code.claude.com/docs/en/cli-reference)、[Claude 目标](https://code.claude.com/docs/en/goal) 和 [OMP 19.7.1 目标处理](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/modes/rpc/rpc-goal.ts)。

本轮新增的 Codex 入口使用 codex-cli 0.180.0 的 app-server。与 PI 和 OMP 一样，先创建普通命名任务，待任务结束后通过 task-continue 在原会话查询。选用只读操作是为了避免查询启动额外模型回合。线程压缩和分叉还需要处理异步完成与会话归属，暂未接入。

下表按 Windows Claude Code 2.1.302、PI 1.8.0、OMP 19.7.1 的用户操作归类。附录列出本机帮助中的长选项及上游文档中的命令索引。插件、技能、账号、平台和项目配置会动态改变菜单，索引包含别名和条件功能，不代表本机全部启用，也不代表可直接发送给无头进程。

| 用户操作 | Claude Code | PI | OMP | AIO 路径与边界 |
|---|---|---|---|---|
| 多人协作、派工、收集结果 | Agent Teams、子代理、工作流、批处理 | 通过扩展或外部编排 | task、wait、子代理事件 | task-team 并行派发独立命名任务并汇总。无成员间原生邮箱 |
| 重复执行、定时、目标 | loop、schedule、goal | 扩展或外部编排 | 原生目标可配置 RPC 续跑 | /loop N 支持轮间延迟，/goal N 按证据标记结束。勿叠加原生调度 |
| 暂停、继续、切换、分叉、回滚、压缩 | resume、branch、rewind、compact | resume、tree、fork、clone、compact | resume、restore、checkpoint、rewind、上下文管理 | task-continue 使用原生标识或会话文件。分叉、回滚未统一接入 |
| 排队、插话、中止、后台任务 | 后台会话、任务列表 | steering、follow-up、abort | 子代理引导、后台任务 | input-list 供 Bot 处理追加输入。底层中断与恢复语义不同 |
| 计划、代码审查、验证、隔离 | plan、review、worktree、sandbox | 扩展、工具白名单 | plan、prewalk、worktree、LSP、AST | 可派审查任务。提示词不能保证只读权限 |
| 选择模型、推理强度、开销、上下文 | model、effort、usage、budget | provider、model、thinking、session | preset、模型角色、stats | agent-list、agent-models 和任务 model 已有。单独预算和思考参数未统一 |
| 扩展工具与知识 | MCP、hooks、插件、skills、memory | MCP、包、扩展、技能、模板 | 插件、技能、记忆、检索、工具 | 原生加载取决于启动配置。无头端不自动授权或安装插件 |
| 文件、图片、执行命令、浏览器、外部服务 | 文件引用、Chrome、IDE、远程会话 | 文件引用、shell、图片、编辑器 | bash、eval、搜索、浏览器、Git 集成 | 可用工具由实际会话决定。命名任务文本入口不等于完整媒体和桌面控制 |
| 键盘、菜单、审批、语音、主题、导出、登录 | 快捷键、权限弹窗、voice、vim | hotkeys、扩展对话框、主题、导出 | TUI、rpc-ui、语音、配置 | 纯界面操作不支持。PI select/confirm/input/editor 当前会报错，不能静默确认 |

## 使用与恢复

在 Bot 控制台用 `task-team --stdin --json` 提交与 `task-plan` 相同的 JSON。成员并行执行，父任务按顺序取回同一代的结果。遇到追加输入或等待错误，先查 `task-list`，再对未完成的任务用 `task-wait`。重复提交可能重复执行工作。

将 `/loop 3 检查当前测试结果并报告变化` 或 `/goal 5 修复失败测试并列出验证结果` 作为命名任务的 prompt。由服务端 NamedBotTaskService 解析，需同时更新工作台。N 为 1 到 100 的整数。最后一轮结果保存在 lastResult。Goal 依赖模型末行的 AIO_GOAL_COMPLETE 标记和非空说明，调用方还需核对证据。中间轮被打断后若不能证明整个任务完成，服务会报告中断。先核对已发生的操作，再用 task-continue 指定剩余轮数，避免重复写入。

## 无头执行边界

| 入口 | 原生支持与 AIO 接入 |
|---|---|
| [Claude Code 打印模式](https://code.claude.com/docs/en/headless) | [AIO](cli-plugins/claude/coding.ts) 使用 `-p` 和双向 `stream-json`。可调用用户技能、自定义命令，带值的 `/model /effort /fast /color /rename`、无参数的 `/mcp`、`/config key=value`、`/output-style [style]` 有文本形式。终端登录菜单和 MCP 服务器提供的技能不可用。 |
| [PI RPC](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/rpc-commands.md) | `get_commands` 枚举扩展、模板和技能，原记录中还出现 llama、mcp。TUI 内置命令不会经 `prompt` 执行。[AIO 的 PI 适配器](cli-plugins/pi/adapter.ts) 对已有会话另允许 `get_session_stats`、`get_commands`、`get_tree`、`get_fork_messages`、`get_last_assistant_text`、`get_available_thinking_levels`、`compact`。 |
| [OMP 打印模式](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/modes/print-mode.ts) | 仅命令行位置参数或 `-p` 参数中的 `/compact`、`/handoff`、`/retry`、`/mcp reauth` 走内置命令分派。合并的 stdin、@文件内容不走此路径。其他内置命令文本可能发送给模型。 |
| [OMP RPC](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/modes/rpc/rpc-mode.ts) | 用 `{"type":"get_available_commands"}` 查询，PI 的 `get_commands` 在此版本返回 Unknown command。[AIO](cli-plugins/omp/headless.ts) 使用 `prompt`、`steer`、`abort` 等。RPC 的 `goal`、`branch`、`fork`、`navigate_tree`、`btw`、`steer_subagent`、`cancel_subagent` 等是独立请求，不能由同名斜杠命令推断接入情况。 |

## 终端快捷操作（Windows 默认）

按键由当前界面解释。Claude Code 在空输入框按 `?`，PI 和 OMP 用 `/hotkeys` 核对实际绑定。终端可能拦截组合键，发送按键名称不会触发操作。

| 操作 | [Claude Code](https://code.claude.com/docs/en/interactive-mode) | [PI 1.8.0](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/keybindings.md) | [OMP 19.7.1](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/config/keybindings/app-keybindings.ts) |
|---|---|---|---|
| 中断与退出 | Esc 或 Ctrl+C 中断，双 Esc 清草稿或回退，Ctrl+D 退出 | Esc 中断，Ctrl+C 清空、再按退出，空输入 Ctrl+D 退出 | 同 PI，Alt+L 重绘 |
| 队列与后台 | Ctrl+Enter 或 Ctrl+X 后 Ctrl+S 立即发送队列，Ctrl+B 转后台，Ctrl+X 后 Ctrl+K 停止后台子代理 | 运行时 Enter 引导，Ctrl+Q 追加后续，Alt+Q 取回（其他平台常用 Alt+Enter、Alt+↑） | Ctrl+Q 或 Ctrl+Enter 追加后续，Alt+↑ 或 Shift+↑ 取回，F5 或 Alt+R 重试，Alt+I 注入旁问结果 |
| 模型与推理 | Alt+P 模型，Alt+T 深度思考，Alt+O 快速模式，Shift+↑/↓ 调强度 | Ctrl+L 选模型，Ctrl+P / Alt+P 前后切换，Shift+Tab 调强度，Ctrl+T 展开思考 | Alt+M 设角色模型，Alt+P 临时选择，Ctrl+P / Ctrl+Shift+P 前后切换，Shift+Tab 调强度，Ctrl+T 展开思考 |
| 计划与交互 | Shift+Tab 或 Alt+M 切权限模式，Ctrl+T 任务清单，Ctrl+S 暂存或恢复草稿 | 模型或思考选择器中 Ctrl+S 保存 | Alt+Shift+P 计划，Alt+A 或 Ctrl+S 代理中心，Alt+H 隐藏提问，N 或 Alt+N 备注。**审批框内 Ctrl+Q 或 Ctrl+Enter 会批准** |
| 编辑与剪贴板 | Ctrl+G 或 Ctrl+X 后 Ctrl+E 外部编辑，Ctrl+R 搜历史，Alt+V 粘图，Ctrl+J 换行，Ctrl+L 重绘 | Ctrl+G 外部编辑，Ctrl+V 或 Alt+V 粘贴，Ctrl+X 复制回复或选中内容 | Ctrl+G 外部编辑，Alt+G 打开本地文件，Ctrl+R 搜历史，Ctrl+V 或 Alt+V 粘图，Ctrl/Alt+Shift+V 原文粘贴，Alt+Shift+L/C 复制行或草稿 |
| 输出与导航 | Ctrl+O 查看记录，{ / } 跳转提问，Ctrl+E 展开，v 外部查看，q 退出 | Ctrl+O 展开工具结果 | Ctrl+O 展开工具结果，Ctrl+Shift+O 切显隐。全屏 PgUp/PgDn 翻页，加 Alt 跳提问，Ctrl+↑/↓ 滚行，Ctrl+Home/End 到首尾，Alt+/ 搜索，Alt+C 复制，Alt+O 选链接 |
| 快速输入 | ! 执行 shell，@ 引用文件，启用语音后长按空格 | ! 执行 shell，!! 不把输出加入上下文，@ 引用文件 | ! / !! 同 PI，$ / $$ 对应 Python，#数字 引用议题或 PR，长按空格听写，Ctrl+L 实时语音 |

- PI 与 OMP 的恢复列表中，Ctrl+P 切路径，Ctrl+S 切排序，Ctrl+R 重命名，Ctrl+Backspace 删除。PI 还可用 Ctrl+N 筛选命名会话、Ctrl+D 删除。OMP 用 Backspace 或 Delete 删除，Alt+K 固定，Alt+Shift+K 取消固定，Alt+E 展开关联会话，树中 Alt+B 切换图形与列表。
- PI 树中 Ctrl/Alt+←/→ 折叠或展开，Shift+L 编辑标签，Shift+T 切时间戳，Ctrl+D/T/U/L/A 分别切默认、隐藏工具、仅用户、仅标签、全部，Ctrl+O / Ctrl+Shift+O 循环筛选。模型范围中 Ctrl+A 全选、Ctrl+X 清空、Ctrl+P 切供应商、Alt+↑/↓ 排序。
- 逐键参考见 [OMP 输入与特殊前缀](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/ui/keys/hotkeys.ts)、[OMP 编辑与选择](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/config/keybindings/tui-keybindings.ts) 和 [Claude Vim 模式](https://code.claude.com/docs/en/interactive-mode#vim-editor-mode)。

## 设计取舍

1. 复用命名任务。共享任务名、容量限制、等待和原生恢复，改动小，适合跨 CLI 协作和有限轮次。选择此路径。
2. 原生协议分别实现。原生协作保真度高，但 PI 核心没有统一的团队接口，OMP 的目标续跑取决于配置。适合单项增强。
3. 每轮通过独立无头进程重放历史。进程隔离清晰，但会丢失原生工具状态，增加上下文成本和重复执行风险。未采用。

只使用无头指令。下面的终端操作用于对照，不启动隐藏终端、不模拟按键、不切换到人工操作。

## 第二轮无头指令

- SDK 的 `runTeam(tasks)` 与 `task-team --stdin --json` 共用同一入口。
- `/loop 3 5m 检查构建结果` 首轮立即开始，后两轮分别在上一轮完成五分钟后开始。间隔为正整数加 s、m 或 h，最多 24 小时，等待时释放执行名额。
- 向中断的任务发送 `task-continue`，标准输入为 `/resume-rounds`。仅在已保存上一轮完成状态且还有剩余轮次时立即接续。进行中的轮次若无法核对，拒绝重放。
- 向已建立会话的 PI 命名任务发送 `task-continue`，标准输入为 `/pi get_session_stats`。也可将操作替换成 `get_commands`、`get_tree`、`get_fork_messages`、`get_last_assistant_text`、`get_available_thinking_levels` 或 `compact`。前六项查询返回原生 JSON，最后一项会改变会话上下文。适配器先核对会话标识，再执行白名单内的 RPC。

## 命令索引

[Claude Code 命令参考](https://code.claude.com/docs/en/commands) 中的命令及相关入口

/access /add-dir /adddir /advisor /agents /allowed-tools /android /app /artifact-capabilities /artifact-diagramming /artifacts /auto-mode-setup /autocompact /autofix-pr /background /bashes /batch /bg /big-bets /branch /btw /buddy /bug /cd /changelog /checkpoint /checkup /chrome /claude-api /claude-approvals /claude-in-chrome /clear /code-review /color /compact /config /context /continue /copy /cost /dataviz /debug /deep-research /design /design-login /design-sync /desktop /diff /doctor /effort /eval-builder /exit /export /extra-usage /fast /feedback /fewer-permission-prompts /focus /fork /goal /heapdump /help /hooks /ide /import /init /insights /install-github-app /install-slack-app /ios /keybindings /list-agents /login /logout /loop /mcp /memory /mobile /model /motion /new /notifications /output-style /passes /peers /permissions /plan /plugin /plugin-authoring /powerup /pr-comments /privacy-settings /proactive /project /quit /radio /rate-limit-options /rc /recap /release-notes /reload-plugins /reload-skills /remote-control /remote-env /rename /reset /restart /resume /review /rewind /routines /run /run-skill-generator /sandbox /schedule /scroll-speed /security-review /settings /setup-bedrock /setup-vertex /share /ship /simplify /skill-a /skill-doctor /skills /slides /stats /status /statusline /steward /stickers /stop /subtask /tags /tasks /team-onboarding /teleport /terminal-setup /theme /tp /tui /ultraplan /ultrareview /undo /update /update-config /upgrade /usage /usage-credits /verify /vim /voice /web-setup /whiteboard /workflow-authoring /workflows

[PI 1.8.0 内置命令](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/slash-commands.ts) 与[操作指南](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/usage.md)（含诊断入口）

/bug /changelog /clone /compact /copy /debug /export /fork /hotkeys /import /login /logout /model /name /new /quit /reload /resume /scoped-models /session /settings /share /thinking /tree /trust

### OMP 19.7.1 内置斜杠命令

按[注册表](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/slash-commands/builtin-registry.ts)分组，括号内为别名。两列均为终端入口。中列有[非交互处理函数](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/slash-commands/acp-builtins.ts)，具体参数、权限与可用功能仍需检查。处理结果可能包含要发给模型的文本。右列仅有终端处理函数，勿用普通提示测试。下表不适用于打印模式。

| 来源 | RPC / ACP 可分派 | 仅 TUI 斜杠入口 |
|---|---|---|
| [模式与模型](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/slash-commands/builtin-modes.ts) | /security /model (/models) /switch /slow /skillful /extended-context /computer /ratchet /prewalk /modelpreset /sampling /effort /fast /ultrafast | /settings /setup (/providers) /plan /plan-review /vibe /precise /goal /guided-goal /loop /queue |
| [会话与诊断](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/slash-commands/builtin-session.ts) | /todo /session /jobs /usage /stats /perf /changelog /tools /context /mcp | /secrets /schedule /wrapped /hotkeys /extensions (/status) /agents /git /local /hub (/subagents) /branch (/rewind) /fork /tree /login /logout |
| [生命周期与目录](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/slash-commands/builtin-lifecycle.ts) | /ssh /fresh /compact /reload (/refresh) /shake /handoff /pin /unpin /retry /memory /rename /move (/cd) /wt (/worktree) /add-dir /remove-dir /dirs | /new /clear /delete /resume /btw /tan /omfg /cleanse /debug /exit /restart |
| [协作与导出](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/slash-commands/builtin-collaboration.ts) | /advisor /export /trace /dump /share /browser | /collab /join /leave /copy /open |
| [运行控制](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/slash-commands/builtin-control.ts) | /force (/force:) /forget-approvals | /live /record /pause /quit (/q) |
| [提交](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/slash-commands/builtin-commit.ts) | /commit | — |
| [插件](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/slash-commands/builtin-marketplace.ts) | /marketplace /plugins (/plugin) | — |
| [技能](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/slash-commands/builtin-skills.ts) | — | /skills |

[会话命令清单](https://github.com/can1357/oh-my-pi/blob/v19.7.1/packages/coding-agent/src/slash-commands/available-commands.ts)还会合并技能、扩展、自定义命令、MCP 提示和文件命令。查看返回项的 `source`、`aliases`、`input` 和 `subcommands` 确认来源及语法。终端中的 `/goal set|show|pause|resume|drop|budget` 与 AIO 命名任务的 `/goal N` 分开使用。

## claude 启动选项（省略双连字符）

add-dir · agent · agents · allow-dangerously-skip-permissions · allowed · append-system-prompt · autocompact · ax-screen-reader · bare · betas · bg · brief · chrome · cloud · continue · dangerously-skip-permissions · debug · debug-file · desktop · disable-slash-commands · disallowed · effort · environment · exclude-dynamic-system-prompt-sections · fallback-model · file · fork-session · forward-subagent-text · from-pr · help · ide · include-hook-events · include-partial-messages · input-format · json-schema · max-budget-usd · mcp-config · model · name · no-chrome · no-session-persistence · output-format · permission-mode · permission-prompts · permission-prompt-tool · plugin-dir · plugin-url · print · prompt-suggestions · remote-control · remote-control-session-name-prefix · replay-user-messages · restricted · resume · safe-mode · session-id · settings · setting-sources · strict-mcp-config · system-prompt · system-prompt-snapshot · teleport · tmux · tools · verbose · version · worktree

## pi 启动选项（省略双连字符）

agent-dir · api-key · append-system-prompt · approve · continue · exclude-tools · export · extension · fork · help · list-models · mode · model · models · name · no-approve · no-builtin-tools · no-context-files · no-extensions · no-mcp · no-prompt-templates · no-session · no-skills · no-themes · no-tools · offline · print · prompt-template · provider · resume · session · session-dir · session-id · skill · system-prompt · theme · thinking · tools · tui-mode · use-theme · verbose · version

## omp 启动选项（省略双连字符）

add-dir · advisor · agent-name · alias · allow-home · api-key · append-system-prompt · approval-mode · auto-approve · config · continue · cwd · export · extension · external-thinking · from-agy · from-claude · from-codex · goal · hide-thinking · hook · max-cost · max-fps · max-time · mode · model · models · motion · no-context-files · no-extensions · no-judge · no-lsp · no-prewalk · no-pty · no-rules · no-session · no-skills · no-spotlight · no-title · no-tools · no-ui · offline · only-mcp · output-schema · output-schema-mode · plan · plan-yolo · plan-yolo-into · plugin-dir · prepaint · preset · prewalk · prewalk-into · print · print-thoughts · profile · provider · restore · resume · service-tier · session-dir · session-id · skill · skills · slow · smol · spinner-interval · system-prompt · system-prompt-template · thinking · tools · wait-async · warn-cost

OMP 子命令：acp · agents · anonymize · auth · auth-broker · auth-gateway · bash · bench · browser-relay · cleanse · clip · collab · commit · completions · compress · config · debug · dry-balance · find · gallery · gc · git · grep · grievances · if-bench · images · install · join · login · models · mv · play · plugin · predict · ps · read · render · render-system · say · search · secrets · session · setup · sh · share · shell · size-bench · skill · spot · ssh · stats · stream · tiny-models · token · toks · ttsr · update · usage · wm-bench · worktree · wrapped · zsh
