# 项目 Bot 功能说明

当前阶段为 PB05。修改前同时阅读[模块架构](ARCHITECTURE.md)。以下区分可用行为与计划，勾选进度以[实施计划](../../../docs/plans/project-bot-plan.md)为准。

## 当前能做什么

| 用户意图 | 预期行为 | 出错时 |
| --- | --- | --- |
| 查看项目进度 | 按需查询状态、看板、会话、工作树和终端，不启动新任务 | 增量游标失效时重新读取看板 |
| 让已有的前端 Bot 继续排查问题 | 从项目会话中选取对应普通 Bot，恢复原会话并返回运行回执 | 自身、其他项目及无有效恢复点的目标被拒绝 |
| 让指定 Agent 检查项目，再请它继续 | 查询可用 Agent 和模型，按任务名派发，等待结果，续问沿用原生会话 | 拒绝伪造目录、其他项目任务与任意恢复点 |
| 查询刚才派发的结果 | 按原 job 标识查看状态与输出，区分已接收和已完成 | 投递不明时先核对看板，不盲目重发 |

示例：用户说“让前端 Bot 检查登录页”，可在原会话继续处理。随后询问“检查完了吗”，应读取该次执行结果。其他会话的文字不能授权新的派发。

## 尚待交付

- PB06、PB07 规划对话总览、接管和执行隔离。PB08 使用仓库开发技能 [project-release](../../../.codex/skills/project-release/SKILL.md) 验证并交付 Windows 版本。当前项目令牌对普通命名任务入口仍返回拒绝。
- PB09 至 PB22 涵盖项目设置、审批、Git、产品定时任务、用量、多仓库、智能选择、交接、审查、跨项目授权、远程资源、预算与依赖图。PB23 做完整验收。

## 迭代记录

- PB01 基线补录。tests/backend/project-bot-scope.test.ts 与 tests/backend/aio-bot-control.test.ts 覆盖同项目派发、拒绝自身和跨项目目标、拒绝时不启动执行器。测试使用模拟执行器，未据此认定真实 Agent 调用已交付。

## 用户体验验收（规划）

用户说“查一下登录失败的原因，修好并跑相关测试”。在已有权限内，项目 Bot 自选执行者、复用或创建任务、验证修复并回传证据。用户无需选择模型、切换会话或打开总览。用户仍可主动查看详情、停止或接管。

如需额外授权，先完成能独立执行的检查，明确缺少的权限及影响。能在主对话处理时不要求跳转。只有原执行器强制要求时才打开对应审批入口。

- 本次补充常规路径与审批例外，尚待功能实现和实机验收。

## 项目 Skill 清单（待接入）

| 计划 | 主对话能力 | Skill |
| --- | --- | --- |
| PB06 | 汇报进度、定位待办与协调接管 | [project-overview](skills/project-overview/SKILL.md) |
| PB07 | 选择项目规则、记忆与依赖证据 | [project-context](skills/project-context/SKILL.md) |
| PB09 | 初始化或重扫仓库，保留人工编辑 | [project-init](skills/project-init/SKILL.md) |
| PB10 | 项目级模型与 Agent 策略 | [project-policy](skills/project-policy/SKILL.md) |
| PB11 | 统一权限审批中心 | [project-approvals](skills/project-approvals/SKILL.md) |
| PB12 | Git、Worktree、Diff、PR 与 CI 管理 | [project-git](skills/project-git/SKILL.md) |
| PB13 | Agent 原生定时任务与自动化 | [project-automation](skills/project-automation/SKILL.md) |
| PB14 | 项目用量统计与成本分析 | [project-usage](skills/project-usage/SKILL.md) |
| PB15 | 多仓库项目管理 | [project-repos](skills/project-repos/SKILL.md) |
| PB16 | 基于价格、额度和延迟的智能调度 | [project-routing](skills/project-routing/SKILL.md) |
| PB17 | Agent 故障恢复与上下文交接 | [project-handoff](skills/project-handoff/SKILL.md) |
| PB18 | 多 Agent 并行审查与结果汇总 | [project-review](skills/project-review/SKILL.md) |
| PB19 | 跨项目 Bot 通信与授权 | [project-messaging](skills/project-messaging/SKILL.md) |
| PB20 | 本地与远程执行资源统一管理 | [project-resources](skills/project-resources/SKILL.md) |
| PB21 | 并发上限与预算控制 | [project-limits](skills/project-limits/SKILL.md) |

本次已建立以上指令文件。功能是否可用取决于项目 Bot 实际加载情况及所选执行端提供的工具。定时任务以原生回执为准，不能创建时直接说明原因。各项仍需按实施计划联调验收。

## PB02 项目内 Agent 任务

项目主对话加载 [project-agent](skills/project-agent/SKILL.md)。可用 project-agent-list 和 project-agent-models 查询目录，project-task-plan 派发，project-task-list 查询进度，project-task-wait 等待结果，project-task-continue 续问。普通任务与队列管理入口继续拒绝项目令牌。既有 Bot 的会话派发仍走 project-send。

聚焦回归 105 项通过。工作台进程测试以模拟 Codex 完成首次启动、重启和同线程续问，验证项目提示可见。控制路由测试确认伪造请求零启动，跨项目任务不可读，子任务不能使用项目入口。尚未验证在线模型响应或 PB03 自主管理能力。

## PB03 从主对话管理执行者

可直接提出“持续跟进迁移，另找人抽检旧账单，验收后把两边收起来”。项目 Bot 可复用空闲的普通 Bot 或创建新会话，并为独立工作创建命名 Agent 任务。明确点名时沿用指定目标与模型，重名且无法消歧时询问，不可用时说明原因。只问进度时不派发。

project-bot-manage 支持创建和列出普通 Bot。它与 project-task-manage 都支持按最新代次停止、关闭、恢复和调序。位置从 1 开始，调序不打断正在运行的任务。待确认的停止需再查状态。关闭保留历史，恢复后可通过 project-send 或 project-task-continue 继续。

验证包括独立模型读取 Skill 后对六类改写和两组混合目标做决策，候选目录为模拟数据。162 项聚焦测试通过，工作台进程用模拟 Codex 验证创建、关闭、恢复和原会话续问。普通 Bot 与项目记忆的权限边界不变。未连接真实云端执行器。

## PB04 回执关联与幂等

重复提交同一任务计划或传输重试时，不会再次启动已接纳的任务；控制路由返回已有回执并标记重放。相同请求标识对应不同计划时拒绝执行。部分任务启动失败后，重试只补发未启动项，已接纳任务保持一份运行。

宿主中断后未能确认的遗留任务会显示为失败并带未确认标记，项目任务列表、看板和读取结果均可看到该标记，不会自动重发。恢复对账确认后清除未确认状态。CLI 计划命令自动带上请求标识并在传输失败时用同一标识重试一次，也可通过 --request-id 显式重试。

聚焦回归 21 个文件 223 项测试通过，覆盖并发重复、持久化失败、回执丢失重试、重启恢复和部分失败，断言未确认项可见且已接纳任务不重发。typecheck、check 与差异检查通过。普通命名任务权限、项目隔离和授权边界不变。未连接真实云端执行器。

## PB05 主对话中的执行结果

例如“让前端 Bot 查登录，同时请 Agent 核对接口，最后汇总”。主对话分别显示执行者、任务、状态和摘要，展开可查看目录、更新时间及结果。成功和失败分别计数，Bot 空闲表示本轮结束、仍待验收。协调器按回执核对证据、分歧与待办，出现失败、中断或未确认项时不能宣称全部成功。

读取失败时保留已显示的结果，可重试。再次读取会从上次成功的游标补齐，游标失效时重新读取当前项目。切换项目不会混用旧结果。重启后仍可查看有权限的近期 Bot 终态摘要和已保存的 Agent 结果。Bot 摘要最多保留最近 256 条，运行中断前未落盘的 Bot 结果需要另行核查。不会自动重发任务或批准操作。

PB05 验证覆盖晚绑定、跨项目并发、终态恢复、损坏文件、乱序重复、断线重读、游标重置和混合成败。15 个文件共 303 项测试通过，类型检查及规范检查通过。进程测试使用模拟执行器，未验证在线模型的自然语言汇总或完整 WebView2 交互。

本轮四份 Skill 通过格式校验，文档链接与 23 项进度核对通过。只读模拟覆盖重复失败和接管不可用、记忆关闭及前置失败、重扫取消、缺少 WebView2 证据时阻止正式交付。尚未验证产品按需加载或执行 PB08 发布。
