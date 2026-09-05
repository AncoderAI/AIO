# 长程任务（Long-running Task）实施方案

> 版本：v1 · 2026-09-02
> 状态：待评审
> 相关：[`ITERATION_PLAN.md`](ITERATION_PLAN.md)（S0–S6 是 fork 裁剪的阶段编号，本文用 **L1–L3**，两者无关）

---

## 0. 一句话与范围

**一句话**：用户把一个任务交给 AncoderWork，关掉窗口去做别的事，回来时拿到一批已验证的
commit 和一张说明「跑了多久、花了多少、为什么停」的摘要卡。

**范围内**：单任务、有界预算、worktree 隔离、可一键丢弃。

**明确的非目标**：

- 不做多任务队列、不做 cron 重复调度。
- 不做「凌晨 2 点自动开始」——点了就跑，少一层状态机。
- 不重建上游被裁掉的跨会话协作 broker。
- 不引入容器隔离（会重做首启体验，与产品定位冲突）。

---

## 1. 选型决策记录

老板提出了三个方向，最终选第三个。前两个的否决理由记录如下，避免以后重复讨论。

### ❌ 方案 A：两个 Coding Agent（Hermes 监控 + PI 执行）

1. **它把钱花在最贵的地方。** agentic loop 的开销绝大部分在 input token——每步都要重发累积
   的历史。监控 Agent 要判断执行 Agent 干得如何就得读它的 transcript，等于把最贵的部分
   再买一遍。老板的顾虑正是 token，而这是三个方案里唯一让 token 翻倍的。
2. **代码现实不支持。** 已收敛为 OMP 单后端，跨会话协作 RPC 在 adapter 里是显式拒绝的：

   ```
   electron/main/agent-rpc/harness-adapter.ts:67
   const OMP_UNSUPPORTED_COMMANDS = new Set([
     'send_message', 'clone', 'set_heartbeat', 'update_heartbeat',
     'manage_heartbeat', 'observe', 'unobserve', ...
   ])
   ```

   上游的 `session_send`/`session_wait`/`observe` broker 已在 T1 裁剪时删除，只在
   [`src/lib/session-mentions.ts:60`](../../src/lib/session-mentions.ts) 留了一句失效提示词。
   走这条路 = 把删掉的东西重建一遍，且是最贵的那条。
3. **需要「监控」的东西九成是确定性的。** 测试过没过、git diff 有没有变化、todo 勾数涨没涨、
   预算剩多少——用代码判断，0 token。只有剩下一成（「方向是否跑偏」）才值得花模型钱。

### ❌ 方案 B：几个 skill 互相调用

skill 本质是提示词，做不到四件事：context 爆掉后自我重启、强制停止条件、扣预算、崩溃恢复。
**驱动循环的东西必须在模型之外。**

但 skill 在正确架构里有位置：**当每轮迭代的剧本**，而不是当引擎。

### ✅ 方案 C：循环引擎在主进程 + OMP 原生角色路由

见 §2。

---

## 2. 架构

| 层 | 谁负责 | 成本 |
| --- | --- | --- |
| **L0 循环驱动** | Electron 主进程：起停、预算、停止条件、崩溃恢复、摘要 | 0 token |
| **L1 单次迭代** | 一个**全新**的 OMP runtime，读盘上的计划 → 挑一个任务 → 做 → 验收 → commit → 退出 | 每轮 context 从零开始 |
| **L2 迭代内分工** | OMP 原生 `@plan` / `@smol` / `reviewer` | 单进程，不重复计费 |

**核心不变量**：状态存在文件和 git 里，不在 context 窗口里。每轮都是新进程——这不只解决
context 溢出，本身就是省钱手段（不让历史无限累积重发）。

**每轮注入的固定 prompt**：

```
读 .ancoder/plan.md（不存在就只做一件事：把任务拆成 plan.md 然后退出）
→ 挑最上面一个未完成项
→ 做
→ 跑 <验收命令>
→ 过了就 commit 并勾掉；没过就把失败原因写回 plan.md
→ 退出
```

**关键设计决定：验收命令由主进程在每轮结束后自己执行，不采信 agent 的自述。**
业界的教训是「agent 说自己做完了」不可信（见 §7 的双条件退出门）。

---

## 3. 用户流程（L1 交付形态）

设计原则：**不新建页面、不新建概念**。用户学到的新东西只有一个按钮和一个必填框。

### 开始前

① 正常开会话写任务——Composer 一个字不用改。

② 点发送按钮左侧的沙漏图标（lucide `Hourglass`），弹出贴着 Composer 的小面板：

| 字段 | 默认值 | 落到哪 |
| --- | --- | --- |
| 跑多久 | `30 分钟 / 2 小时 / 5 小时 / 自定义`，**默认 2 小时** | `omp --max-time` |
| 最多几轮 | 20 | 主进程计数 |
| 在哪跑 | 新建 worktree，分支 `longrun/<MMDD>-<任务名>` | `createGitWorktree()` |

面板底部：

> 约 6–9 轮，预计消耗 X–Y，最晚 16:40 停
> ⚠️ 长程任务期间工具调用自动批准，仅限 `longrun/0903-xxx` 这个 worktree

按钮：**「开始长程任务」**

> **验收命令不是字段，是推断结果。** 早期设计把它作为必填项，实践中站不住：用户既不理解
> 这个概念，也无法判断自己填的命令对不对，而填错的代价要等两小时后才显形（每轮验收都失败
> → 永远到不了「完成」→ 烧完预算或熔断在 `same-error`，且提示里看不出真正原因）。
>
> 改为主进程从项目自身的清单推断（`detect-verify.ts`：npm scripts 按 `test > check >
> typecheck > build > lint` 取第一个命中的，其次 `Cargo.toml` / `go.mod` / Python 清单 /
> Makefile 的 `test` 目标），面板只**只读展示**推断结果，不接受输入。两条兜底：
>
> - **推断不出来** → 不编造命令，退化成「计划做完或预算用尽才停」，面板如实写明。
> - **推断出来但跑不起来**（缺二进制）→ 首轮即降级为无验收，而不是让应用自己的错误猜测
>   连续失败五轮撞上 `same-error`。用户既然已经没有那个字段，就不该为它的失败买单。

③ 关窗做别的。应用进托盘，显示「长程任务 · 第 4 轮 · 已用 42m」。

**默认 2 小时而不是 5 小时**：无人值守 5 小时的心理门槛很高，「我出门开个会」容易得多。
用的人多，L2/L3 才有真实反馈。

### 运行中

用户看到的就是一个 `running` 状态的普通会话，transcript 正常滚动，随时可点现有停止按钮。

### 回来时

系统通知 + sidebar 🔔 角标。点进会话，顶部一张摘要卡（形态复用 `ChangesCard`）：

```
⏳ 长程任务结束 · 因「所有任务完成」停止
   跑了 7 轮 · 1h48m · 消耗 X
   5 个 commit  ·  npm test ✅ 通过
   plan.md  8/8 已完成

   [ 合并到 main ]   [ 接着跑 ]   [ 丢弃这个 worktree ]
```

**「丢弃这个 worktree」是安全底线**：跑歪了要能一键回到起点。这正是 L1 就必须强制
worktree 隔离、而不是留到后面的原因。

---

## 4. 停止条件与预算护栏

L1 必须全部实现。前四条是我们自己推导的，后三条来自 `frankbria/ralph-claude-code` 的实战阈值。

| # | 条件 | 阈值 | 结果 |
| --- | --- | --- | --- |
| 1 | plan.md 全勾 **且** 验收命令通过（无验收时退化为单条件） | 双条件 | ✅ 完成停 |
| 2 | 总时长 / 总轮数 | 用户设定 | ⏱ 预算停 |
| 3 | 连续无 git diff | 3 轮 | 🔁 停滞停 |
| 4 | runtime 起不来 / 连续崩溃 | 2 次 | ❌ 失败停 |
| 5 | 连续相同错误 | 5 轮 | 🔁 停滞停 |
| 6 | 连续只跑测试不改代码 | 3 轮 | 🔁 停滞停（「假装在工作」检测） |
| 7 | 单轮超时 | 15 分钟 | ⏱ 该轮中止，计入失败 |

第 3/5/6 条挡掉的是最贵的失败模式：卡住了还在重试。

**成本估算必须区分 cache read / cache write。** agentic loop 里 input token 占绝大部分，
其中缓存命中率直接决定账单；把 cache 当普通 input 计价会高估数倍，面板上的预估会离谱。

---

## 5. 代码落点

### 5.1 已有的接缝（比预想的多）

| 能力 | 位置 |
| --- | --- |
| 无 UI 运行时 | [`manager.ts:70`](../../electron/main/agent-rpc/manager.ts) `startUnattended()` |
| 跑完整轮并等待 | [`manager.ts:235`](../../electron/main/agent-rpc/manager.ts) `runPromptToCompletion()`（超时区间 1s–60min，超时自动 `abort`） |
| 非交互时不注入 ask-user 扩展 | [`index.ts:682`](../../electron/main/index.ts) `askUserEnabled && scope.interactive` |
| token 用量追踪 | [`agent-rpc/context-usage.ts`](../../electron/main/agent-rpc/context-usage.ts) |
| worktree 创建/枚举 | [`git.ts:360`](../../electron/main/git.ts) `listGitWorktrees()`、[`git.ts:377`](../../electron/main/git.ts) `createGitWorktree()` |
| 托盘常驻 + 开机自启 | [`background.ts`](../../electron/main/background.ts) |
| 变更卡片 / diff 面板 | `ChangesCard.tsx`、`inspector/ChangesPanel.tsx` |
| 通知与未读角标 | [`Sidebar.tsx:268`](../../src/components/Sidebar.tsx)、`app/session-attention.ts` |

> `startUnattended()` 与 `runPromptToCompletion()` **在生产代码里目前零调用点**，只有测试在用。
> 它们是上游定时任务被裁掉后留下的现成接缝——这是本方案成本估算的最大变量，也是选方案 C 的
> 直接理由之一。

### 5.2 需要新增

| 新增 | 说明 |
| --- | --- |
| `electron/main/long-run/service.ts` | 循环状态机：起停、轮次推进、七个停止条件 |
| `electron/main/long-run/budget.ts` | 预算护栏与 burn-rate 预估 |
| `electron/main/long-run/verify.ts` | 验收命令执行（见下方安全约束） |
| `electron/main/long-run/detect-verify.ts` | 从项目清单推断验收命令；推断不出返回 null |
| `.ancoder/status.json`（工作区内） | 程序可读的运行状态；摘要卡直接读它 |
| `.ancoder/plan.md`（工作区内） | 任务清单，agent 与引擎共享的唯一事实源 |
| `src/components/LongRunPanel.tsx` | Composer 上方的配置面板 |
| `src/components/LongRunSummary.tsx` | 摘要卡 |

> **状态落盘而非只放内存**：顺带解决「App 崩了重启后还能恢复」，不需要额外机制。

### 5.3 需要改动

| 改动 | 位置 | 理由 |
| --- | --- | --- |
| **`powerSaveBlocker`** | 主进程新增 | 全仓库没有。合盖/睡眠会把 2 小时任务变成 20 分钟——**这是最容易忽略也最致命的一个** |
| 审批模式单次覆盖 | [`index.ts:585`](../../electron/main/index.ts) | 现在 `ompApprovalMode` 取自全局设置。长程任务要 `yolo`/`write`，但不能因此改掉用户日常设置 |
| `DesktopState` 版本 | [`store.ts:20`](../../electron/main/store.ts) `version: 4` | 加持久化字段需升到 5 并写迁移 |
| i18n key | [`i18n.tsx`](../../src/lib/i18n.tsx) | 前缀用 `composer.longRun.*`，**不要用** `composer.night.*`——扁平 catalog，前缀选错以后全表重命名 |

### 5.4 安全约束（必须遵守）

`docs/security.md` 的既有承诺是「验证过的固定可执行文件 + argv 数组，从不做 shell 插值」。
验收命令**必须解析成 argv 后执行，不得走 shell**——推断出来的同样走这条路径（只有 npm
脚本的**名字**进入命令，脚本正文里的 `&&`、`$(...)` 永远不会），并且：

- 工作目录锁死在该次运行的 worktree 内，复用现有 `authorizeCwd` 路径校验。
- 输出有字节上限与超时，复用 `process-utils.ts` 的 `runProcess` 约定。
- 首次使用弹一次确认：「长程任务会在你不在场时自动批准工具调用，范围限于新建的 worktree」。

---

## 6. 分阶段

| 阶段 | 内容 | 退出条件 |
| --- | --- | --- |
| **L1** | 循环引擎 + 七个停止条件 + worktree 隔离 + 预算面板 + 摘要卡 + `powerSaveBlocker` + 审批单次覆盖 | 能安全跑满 2 小时不烧穿；跑歪了能一键丢弃回到起点 |
| **L2** | 规划/执行模型按轮分离 + 花费硬上限（部分完成：用现有 `--model` 与会话 JSONL，不接 `--plan-yolo-into` / `omp stats`） | 同一任务的 token 成本相对 L1 有可测量的下降 |
| **L3** | `--advisor` 或 `reviewer` agent 做每轮复核；摘要卡升级为可读的工作报告 | 停滞类停止的占比下降 |

L1 之外的都不做：多任务队列、cron 重复、定时启动。合盖 2 小时不中断、以及用便宜模型跑满 5 小时 / 40 轮对照摘要卡花费，仍须人工实测。

### 6.1 已落地决策（D1–D6）

- **D1** 每轮全新 runtime（`startUnattended → runPromptToCompletion → stop`），不是同一 runtime 内 `new_session`。进程崩溃可自愈；可按轮改 argv。
- **D2** 第 1 轮用 Composer 当前模型写 plan；第 ≥2 轮用面板「执行模型」（默认与当前相同）。不接 `--smol` / `--plan-yolo-into`。
- **D3** 成本来自各轮会话 JSONL 的 assistant `usage`/`cost`，不是 `omp stats`。
- **D4** 花费硬上限默认 $10，命中 → `stopReason: 'cost-budget'`；清空字段则不封顶。无定价模型计入 `unpricedRequests`，不按花费停。
- **D5** 剧本走 `--append-system-prompt` 指向 `assets/omp-skills/long-run/iteration-playbook.md`，不是 discovery skill。user prompt 只带任务 + 轮次。
- **D6** 恢复 = 接着跑：`status.json` + `userData/long-run-active.json` 指针；App 启动 `restore()` 标为 `interrupted`，摘要卡「接着跑」用盘上设置重新 `start()`。不做后台守护进程。

---

## 7. 开源参考

| 项目 | 借鉴什么 | 可用程度 |
| --- | --- | --- |
| [frankbria/ralph-claude-code](https://github.com/frankbria/ralph-claude-code) | 熔断阈值、双条件退出门、`status.json` 状态布局 | **阈值直接抄**；代码是 bash，不能用 |
| [stravu/crystal](https://github.com/stravu/crystal) → [nimbalyst/nimbalyst](https://github.com/nimbalyst/nimbalyst) | Electron + TS + 主进程管子进程 + worktree 生命周期（创建→跑→diff→合并/丢弃） | **同栈同架构，可代码级参考**。⚠️ Crystal 已于 2026-02 废弃，抄结构不要建依赖 |
| [claude-squad](https://github.com/smtg-ai/claude-squad) | 进程 detach 后关掉界面仍继续跑 | 思路参考（Go/tmux） |
| [ccusage](https://ccusage.com/) | 成本模型，尤其 cache read/write 分开计价 | 模型参考；我们用 OMP 原生 `omp stats --json` |
| [Claude-Code-Usage-Monitor](https://github.com/Maciek-roboblog/Claude-Code-Usage-Monitor) | burn rate 与剩余时间预测算法 | 面板底部预估直接需要 |
| [anthropics/claude-code](https://github.com/anthropics/claude-code) ralph-wiggum 插件 | Stop hook 在**同一 session 内**循环 | **反面参考**：复用同一 context，放弃了省 token 的核心机制 |
| `hev/ralph` | 自称「insane defaults」：无限迭代、无限时长、跳过全部权限 | **反面教材**，用来解释「不设护栏会怎样」 |
| [cursor/plugins](https://github.com/cursor/plugins)：`cursor-sdk`、`ralph-loop`、`orchestrate`、`cursor-team-kit` | 四个插件对应三层——无头调用参考 skill、同 session 回灌循环、**PTC**（AI 只写 plan.json，脚本拥有 spawn/wait/handoff 循环）、每轮迭代里的验收/发布小 skill | 见下方「Skill 套件路线图」，`ralph-loop` 是反面参考（同 §7 上面 anthropics/claude-code 那条同款问题） |

> ⚠️ 生态避坑：vibe-kanban 母公司 Bloop 已于 2026-04 宣布关停。

### 7.1 Skill 套件路线图

对齐 `cursor/plugins` 的分层，四批次顺序不能颠倒——`orchestrate` 自己写着
"Required reading: the cursor-sdk skill"，扇出脚本、迭代剧本、验收 skill 全部建立在
「无头调用契约」这块地基上：

| 批次 | 对应 cursor 插件 | 内容 | 状态 |
| --- | --- | --- | --- |
| 1 | `cursor-sdk` | `omp-headless` 参考 skill（无头 print/JSON 模式、模型角色路由、task 子代理、Bun SDK、skill/extension 打包），随应用分发 | ✅ 已交付，`assets/omp-skills/skills/omp-headless/` |
| 2 | — | 把 L1 每轮硬编码在 `service.ts` 里的固定 prompt 外置成剧本（`--append-system-prompt`，不是 discovery skill）；顺带把「所有迭代复用同一 runtime」改成「每轮全新 runtime」（D1，不是 `new_session`） | ✅ 已交付：`assets/omp-skills/long-run/iteration-playbook.md`，`LongRunService.runLoop` 每轮 spawn/stop |
| 3 | `orchestrate` | PTC 扇出脚本 + skill：AI 只写 `plan.json`，脚本拥有 spawn/wait/handoff 循环，中间过程不回流给模型 | 未开始 |
| 4 | `cursor-team-kit` | 每轮迭代里被调用的验收/发布小 skill（对标 `verify-this`/`fix-ci`/`review-and-ship`） | 未开始 |

批次 1 顺带打通的分发通道（`--extension <包根目录>` 触发 OMP 的 sibling 发现，见
`docs/omp-integration.md`「Bundled reference skill」一节）后续三批直接复用，不需要
重新设计。

---

## 8. OMP 侧的既有能力（omp 18.0.5，本机实测）

L2/L3 直接依赖这些，L1 只用到 `--max-time`：

| 能力 | 用途 |
| --- | --- |
| `--plan` / `--slow` / `--smol` | 模型按角色路由：贵模型规划，便宜模型执行 |
| `--prewalk` | 计划 todo 出现后，首次 edit/write 自动切便宜模型 |
| `--plan-yolo` + `--plan-yolo-into` | 只读规划 → 自动批准 → 切便宜模型实现 |
| `--max-time` | 原生墙钟停止条件（L1 就用） |
| `--advisor` | 每轮被动复核并注入笔记；`tier.advisor` 可单独配额 |
| `omp agents` | 7 个内置 task agent，支持 `model: ["@slow"]`、`tools` 白名单、`spawns` 限制、结构化 `output` |
| `omp stats --json` / `omp usage` | 真实成本读数 |

---

## 9. 风险登记册

| # | 风险 | 影响 | 处置 |
| --- | --- | --- | --- |
| L-R1 | 忘了 `powerSaveBlocker`，功能形同虚设 | 高 | L1 的 gate 条件之一，必须实测合盖 2 小时 |
| L-R2 | 审批覆盖泄漏到日常会话，用户在不知情下变成 yolo | 高 | 覆盖只存在于单次运行的内存作用域，不写入 `AppSettings`；加回归测试 |
| L-R3 | 验收命令成为 shell 注入面 | 高 | §5.4，argv 数组 + cwd 锁定 + 输出上限 |
| L-R4 | **omp 协议漂移**：`docs/omp-integration.md` 的 argv 契约是对 **17.2.11** 实测的，本机已是 **18.0.5**，本方案依赖的 flag 全是之后新增的 | 高 | `ITERATION_PLAN.md` §5 的一致性 smoke 至今未建。**建议与 L1 同步立项**，否则 L2 会踩空 |
| L-R5 | 成本预估偏差大，用户失去信任 | 中 | cache 分开计价；预估显示为区间而非单值；实际值与预估一起进摘要卡 |
| L-R6 | 长程任务产出大量低质 commit（业界称「过度烘焙」） | 中 | 停止条件 5/6；L3 加复核 |
