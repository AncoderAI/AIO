# 无头 Bot 连续输入与终端 Steering 行为对比

日期：2026-12-08

分支：`aio/session/claude-steer-fallback`

基线提交：`284ce6b7`（`fix: remove immediate-send button from headless queue`）

## 背景

用户报告：在 Bot 工作区的无头模式下连续发送两条输入时，第一条会被丢弃；而在 Claude Code、OMP 的终端里连续输入请求不会出现这个问题。

需要回答两件事：

1. AIO 无头模式与 OMP / Claude Code 终端在“连续追加输入”上的行为到底差在哪里。
2. 按“持久队列为 source of truth + 尽力原生 steer + 失败回落 inbox”的方案修改后，两者是否一致。

## 结论摘要

- **投递语义一致**：Claude Code 和 OMP 的终端都不会用追加输入抢占正在进行的模型响应。追加输入会等当前响应结束后的下一轮才送入模型；AIO 无头模式的原生 steer 行为相同（两侧 `steerBeforeFirstFinish` 均为 `false`）。
- **合并语义一致**：两次快速追加的输入，在终端和 AIO 无头路径里都会被合并进同一个 provider 请求，而不是各占一轮。
- **差异只在 UI 提示**：Claude 终端显示 `Press up to edit queued messages` / `ctrl+x ctrl+s to send now`；OMP 终端只显示 `⎋ Working…`；AIO 显示“已并入当前轮，正在处理。”
- **差异只在持久性**：终端队列只存在进程内存中，进程退出即丢失；AIO 的持久队列会跨重启恢复，原生 steer 失败时会回落到 inbox/next-turn。
- **发现并修复一个真实 bug**：`runClaude` 原先按“每次 steer 多等一个 root `result`”记账，但真实 Claude CLI 会把多条追加输入合并成一个 follow-up `result`，导致连续 steer 两次时 turn 永久挂起。已改为 `outstandingTurns` + `queuedSteers` 建模。

## 实现方案

### 1. 持久队列仍是 source of truth

`src/components/HeadlessBotWorkspace.tsx` 保留既有的 durable localStorage 待投递队列。界面上的 `queued` 条目、重启恢复、失败后重试都继续以它为准，原生 steer 只是“尽力提前投递”，不会替代持久化。

### 2. 原生 steer 优先，失败回落 inbox

- `headless.steer(id, text, images?)` 由后端路由：
  - OMP：`steerOmp` → `OmpHeadlessExecution.steer`（OMP RPC）。
  - 其他 coding provider：`steerCoding`（Claude stream-json stdin user frame、Codex `turn/steer`、Grok-build `steer`）。
  - 实现位置：`research/tauri-spike/headless-service.ts:316`、`research/tauri-spike/workbench-service.ts:1301`。
- 前端投递顺序：
  1. 对可投递的排队输入先调用 `headless.steer`。
  2. steer 返回 `false` 或抛错 → 记入 `declined`，回落到 `offerBotInput`（inbox 协议，由模型通过 `input-list` 拉取）。
  3. 不支持 steer 的 provider 直接走 inbox。
- `inputOffers` 结构扩展为 `{ jobId, steering, declined, offered, attempts }`：
  - `steering` 防止同一输入重复发起 steer。
  - `declined` 保证某个输入失败后只走 inbox，不反复重试 steer。
  - `offered` 继续负责 inbox 的去重与重试（最多 30 次，每次间隔 1s）。
- 原生 steer 成功的输入记录到 `steeredDeliveries: Map<jobId, Set<inputId>>`，并且只在 **turn 成功** 时才从持久队列中移除。失败时 `steered` 标记会被清除，输入重新回到队列，可再次投递。
- inbox 文本上限仍为 4096 字符；更长的输入不截断，留在队列里作为下一轮的完整 prompt。

### 3. 前端状态与恢复

- `QueuedMessage` 新增 `steered?: boolean`。
- 持久化状态：`steered` 的条目按 `uncertain` 写入，避免重启后误判为“尚未投递”而重复发送。
- 成功 turn 的 handled 集合 = `final.handledInputIds` ∪ `steeredDeliveries.get(final.id)`，随后清理 localStorage、`inputOffers` 与 `steeredDeliveries` 中对应 job 的条目。
- 失败 turn：队列中的 `steered` 条目恢复为未投递状态，交给下一轮。
- UI：
  - 消息状态与队列条目显示“已并入当前轮，正在处理。”/“Sent into the current turn.”。
  - `deliveryUncertain` 的原有提示保持不变。

### 4. Claude 多 steer 合并记账修复

文件：`research/tauri-spike/cli-plugins/claude/coding.ts`

原实现：

- `ActiveTurn.pendingResults` 初始为 1。
- 每次 `steer()` 执行 `pendingResults += 1`。
- 每个 root `result` 执行 `pendingResults -= 1`，减到 0 才 `complete()`。

真实 Claude CLI 的行为：

- 初始 prompt 产生一个 root `result`。
- 在同一个 CLI 进程内快速追加两条输入时，它们会被合并成一个 follow-up turn，只产生 **一个** root `result`。
- 因此 `pendingResults` 从 3 只能减到 1，`runClaude` 永不返回。

修复：

- 用两个计数区分“轮”和“追加帧”：
  - `outstandingTurns`：尚未收到 `result` 的 root turn 数。
  - `queuedSteers`：已被接受、但尚未归属到某个 turn 的追加输入数。
- `steer()` 增加 `queuedSteers`；若 CLI 处于两轮之间的空闲状态（`outstandingTurns <= 0`），把 `outstandingTurns` 置为 1。
- 收到 `result`：
  - `outstandingTurns -= 1`。
  - 失败则立即完成。
  - 仍有 `outstandingTurns > 0` 则等待。
  - 若 `queuedSteers > 0`，把这些追加输入归并为一个 follow-up turn：`queuedSteers = 0`、`outstandingTurns = 1`，继续等待。
  - 否则完成。
- stdin 写入失败时回退 `queuedSteers`。

关键行：`coding.ts:45`、`coding.ts:51`、`coding.ts:352-354`、`coding.ts:438-449`。

## 测试用例

### 用例 1：Claude Code 终端 vs AIO 无头 stream-json

文件：`tests/backend/aio-steering-terminal-comparison-live.test.ts`

- 环境开关：`AIO_RUN_STEERING_COMPARISON=1`；找不到 `claude` 可执行文件时跳过。
- 使用真实 Claude Code CLI（测试时版本 `2.1.302`）和 `node-pty` 启动交互式终端。
- 无头侧调用 `runClaude()`，走 `--input-format stream-json --output-format stream-json --include-partial-messages --verbose`。
- 两侧都打到同一个 loopback HTTP fixture，fixture 提供 Anthropic Messages SSE。
- 用两套隔离的 `CLAUDE_CONFIG_DIR` 和 cwd；终端的 `.claude.json` 预置 onboarding/trust，避免交互弹窗。
- fixture 行为：
  - 收到 `TASK-MARKER` 请求时，先流式输出 `INITIAL-STREAM`，然后 **保持连接不结束**。
  - 收到含 `STEER-MARKER` / `STEER2-MARKER` 的请求时，立即返回 `STEER-SEEN`。
  - 记录每个请求是否在第一个响应结束前到达（`steerBeforeFirstFinish`）。
- 操作序列：
  1. 写入 TASK。
  2. 等第一个请求出现，延迟 350ms。
  3. 写入 STEER，延迟 300ms。
  4. 写入 STEER2。
  5. 等 steer 请求出现后释放第一个响应。
- 断言：
  - 两侧都看到 TASK 请求。
  - 两侧都看到“TASK + STEER”出现在同一个请求里（追加输入并入当前 turn 后续）。
  - 两侧都看到 STEER2。
  - 无头侧两次 `send()` 都返回 `true`。
  - 无头 receipt 包含 `STEER-SEEN`。
  - 两侧 `steerBeforeFirstFinish` 相等。

隔离要点：

- 清除宿主模型凭据与代理变量。
- 设置 `CLAUDE_CONFIG_DIR`、`ANTHROPIC_BASE_URL`、`ANTHROPIC_API_HOST`、`ANTHROPIC_API_KEY=loopback-only`。
- `CLAUDE_CODE_TEST_ALLOW_REAL_NETWORK=1` 允许访问 loopback。
- 关闭 telemetry / 非必要流量 / startup work gate，避免真实网络请求。
- 测试结束后恢复 `CLAUDE_CONFIG_DIR`，有界关闭 PTY、HTTP server 并删除临时目录。

### 用例 2：OMP 终端 vs AIO 无头 RPC

文件：`tests/backend/aio-steering-terminal-comparison-omp-live.test.ts`

- 环境开关同上；找不到 `omp` 可执行文件时跳过。
- 使用真实 OMP（测试时版本 `19.4.8`）和 `node-pty` 启动 TUI：
  `--model aio-loopback/steering-model --no-extensions --no-session --no-title --offline --no-lsp --prepaint=off`。
- 无头侧使用 `AgentRpcManager` + `OmpHeadlessExecution`：
  - `startUnattended(...)`
  - `runPromptWithOutcome(...)`
  - `execution.steer(runtimeId, STEER)` / `steer(runtimeId, STEER2)`
- 两侧各用独立的 `PI_CODING_AGENT_DIR`，写入：
  - `models.yml`：provider `aio-loopback`，`api: openai-completions`，指向 loopback fixture。
  - `config.yml`：`lsp.shared: false`、`mcp.shared: false`。
- fixture 提供 OpenAI Chat Completions SSE；分类逻辑与 Claude 用例相同。
- 断言：
  - 两侧都看到 TASK 请求、steer 请求、STEER2。
  - 两侧都产生 `STEER-SEEN`。
  - 无头 RPC 两次 steer 都返回 `true`。

清理要点：

- OMP worker daemon 会在 RPC 客户端退出后继续存活，并锁住隔离 profile 的 `daemon.db` / 原生 `.node` 文件。
- 清理时用 PowerShell 只停止“已加载模块路径位于本测试唯一临时根目录下”的 `omp` 进程，再删除临时目录。
- 该处理把用例总耗时从约 150s 降到约 24s，且不再留下锁文件。

### 用例 3：确定性合并 result 回归

文件：`tests/backend/claude-coding-stream-json.test.ts`（新增用例）

用例名：`completes when several appended inputs share one root result`

- 用 mock `spawn` 模拟真实 CLI：初始 turn 无输出，后续只产生一个包含初始与合并回答的 root `result` 序列。
- 连续调用两次 steer，断言 `runClaude` 在 2s 内完成，receipt 为：
  `{ nativeId, text: 'initial answer\n\ncombined answer', finalText: 'combined answer' }`。
- 修复前该用例失败（`runClaude did not complete after coalesced append`），修复后通过。

### 用例 4：前端多合并投递

文件：`tests/frontend/headless-bot-workspace.test.tsx`（新增用例）

用例名：`consumes several queued follow-ups that native steering merged into one turn`

- 依次发送 `original task`、`first follow-up`、`second follow-up`。
- 断言：
  - `headless.steer` 被调用 2 次，文本顺序正确。
  - 不调用 `offerBotInput`（原生 steer 成功）。
  - turn 成功后只 dispatch 了 1 次 job。
  - 三条用户消息都保留在界面中。
  - localStorage 中该对话的待投递队列被清空。
  - 不出现“Sent into the current turn”的错误残留提示。

## 实测结果

两个 live 用例并发运行（`AIO_RUN_STEERING_COMPARISON=1`），约 25s：

```json
{"terminal":{"mode":"terminal","requests":3,"firstRequestSeen":true,"steerRequestSeen":true,"steer2RequestSeen":true,"steerBeforeFirstFinish":false},
 "headless":{"mode":"headless","requests":2,"firstRequestSeen":true,"steerRequestSeen":true,"steer2RequestSeen":true,"steerBeforeFirstFinish":false}}
```

```json
{"terminal":{"mode":"terminal","requests":4,"firstRequestSeen":true,"steerRequestSeen":true,"steer2RequestSeen":true,"steerBeforeFirstFinish":false},
 "headless":{"mode":"headless","requests":3,"firstRequestSeen":true,"steerRequestSeen":true,"steer2RequestSeen":true,"steerBeforeFirstFinish":false}}
```

说明：

- 上面的 `requests` 包含 token 计数、标题生成等辅助请求，两侧数量不完全相等是正常的；关键看 marker 请求。
- 两个 provider 的终端与无头路径都满足：任务请求出现、steer 请求出现、第二个 steer 出现、追加输入没有抢占未完成的响应。

## 行为差异

| 维度 | Claude Code 终端 | OMP 终端 | AIO 无头 |
|---|---|---|---|
| 追加输入是否抢占当前响应 | 否 | 否 | 否（`steerBeforeFirstFinish=false`） |
| 两条快速追加是否合并为一个请求 | 是 | 是 | 是 |
| 排队 UI 提示 | `Press up to edit queued messages` / `ctrl+x ctrl+s to send now` | 仅 `Working…` | “已并入当前轮，正在处理。” |
| 队列持久性 | 进程内存，退出即丢 | 进程内存，退出即丢 | localStorage 持久化，可跨重启恢复 |
| 原生 steer 失败时 | 无（终端自己排队） | 无（终端自己排队） | 回落 inbox/next-turn，保留持久队列 |

## 验证

- 两个 live 对比用例：`2 passed`（约 25s）。
- 定向回归：
  - `tests/backend/claude-coding-stream-json.test.ts`：6 个用例通过。
  - OMP headless adapter 测试通过。
  - `tests/frontend/headless-bot-workspace.test.tsx`：51 个用例通过。
  - 合计 `69 passed`。
- 类型检查：
  - `tsc --noEmit -p tsconfig.tests.json`
  - `tsc --noEmit -p tsconfig.node.json`
  - `tsc --noEmit -p tsconfig.web.json`
  - 均通过。
- Biome 对改动文件：无 error（1 条既有 warning，若干 style info）。

## 已知的无关失败

- `claude-coding-stream-json.test.ts` 中一条既有用例依赖宿主 `~/.claude/settings.json` 的 `env`；在空的 `CLAUDE_CONFIG_DIR` 下 6/6 通过。与本次改动无关。
- `tests/backend/agent-rpc.test.ts` 有 6 条环境相关失败（例如伪造 OMP 认证消息比较、运行时终止/启动失败、空闲退休等），涉及文件均不在本次 diff 内，按既有/环境问题处理。

## 改动文件

未提交前的状态：

```text
 M research/tauri-spike/cli-plugins/claude/coding.ts
 M src/components/HeadlessBotWorkspace.tsx
 M tests/backend/claude-coding-stream-json.test.ts
 M tests/frontend/headless-bot-workspace.test.tsx
?? tests/backend/aio-steering-terminal-comparison-live.test.ts
?? tests/backend/aio-steering-terminal-comparison-omp-live.test.ts
```

文档：

```text
?? docs/record/2026-12-08-steering-terminal-comparison.md
?? docs/user/2026-12-08-steering-terminal-comparison.md
```

## 复现命令

```bash
# 两个真实终端对比用例（需要本机安装 claude / omp）
AIO_RUN_STEERING_COMPARISON=1 npx vitest run \
  tests/backend/aio-steering-terminal-comparison-live.test.ts \
  tests/backend/aio-steering-terminal-comparison-omp-live.test.ts

# 确定性回归 + 前端
npx vitest run \
  tests/backend/claude-coding-stream-json.test.ts \
  tests/frontend/headless-bot-workspace.test.tsx
```

## 后续

- live 对比用例默认跳过，避免 CI 依赖本机 CLI 与 PTY；需要在有 `claude` / `omp` 的环境显式开启。
- 原生 steer 的覆盖范围取决于各 provider 的能力：OMP RPC、Claude stream-json、Codex `turn/steer`、Grok-build `steer`；不支持的 provider 自动走 inbox。

## 补充：更复杂的三组对比用例（2026-12-08 追加）

在基础用例之上，又增加了三组更接近真实使用方式的对比：

1. **多阶段 steering**：第一轮响应被挂起时输入第一条追加，第一轮结束后再输入第二条追加，验证两条输入是否按阶段进入后续 turn。
2. **工具执行期间 steering**：模型发起真实 `Bash` 工具调用（`sleep 3`），在工具执行期间输入追加内容，验证追加内容最终是否送达并被执行。
3. **确定性缓冲回归**：用 mock `spawn` 固定复现“工具执行期间追加输入”的帧序列，保护修复不被回退。

### 执行过程数据

以下数据由测试内的 loopback fixture 记录，包含请求顺序、请求类型、是否携带 marker、`model`、`max_tokens`、`tools` 数量与 `system` 前 80 字符。`toolsCount` 用来区分真实对话 turn 与终端自动发起的辅助请求（标题/摘要等）。

#### Claude Code：多阶段

```text
terminal  capture kind=task    tools=0  hasSteer1=false hasSteer2=false   (辅助请求)
terminal  capture kind=task    tools=2  hasSteer1=false hasSteer2=false   (真实第 1 轮)
terminal  capture kind=phase2  tools=0  hasSteer1=true  hasSteer2=false   (辅助请求)
terminal  capture kind=phase2  tools=2  hasSteer1=true  hasSteer2=false   (真实第 2 轮)
terminal  capture kind=phase3  tools=0  hasSteer1=false hasSteer2=true    (辅助请求)
terminal  capture kind=phase3  tools=2  hasSteer1=true  hasSteer2=true    (真实第 3 轮)
headless  capture kind=task    tools=8  hasSteer1=false hasSteer2=false
headless  capture kind=phase2  tools=8  hasSteer1=true  hasSteer2=false
headless  capture kind=phase3  tools=8  hasSteer1=true  hasSteer2=true
```

结论：

- 终端真实 turn 序列为 `task → phase2(含 steer1) → phase3(含 steer1+steer2)`；无头路径完全相同。
- 终端每条用户消息会额外产生一个 `tools=0` 的辅助请求（同一模型、同一 `system` 前缀），这是数量差异的来源，不参与 steering。
- 两侧都看到 `PHASE3-STREAM`，两次 steer 都返回 `true`。

#### Claude Code：工具执行期间

```text
terminal  capture kind=task       tools=2  hasSteer=false hasToolResult=false
terminal  capture kind=post-tool  tools=2  hasSteer=true  hasToolResult=true
headless  capture kind=task       tools=8  hasSteer=false hasToolResult=false
headless  capture kind=post-tool  tools=8  hasSteer=false hasToolResult=true
headless  capture kind=steer      tools=8  hasSteer=true  hasToolResult=true
```

结果：

```json
{"terminalInPostTool":true,"headlessInPostTool":false}
```

- 终端会把工具执行期间输入的文本合并进 **工具结果之后的同一个请求**。
- Claude Code 的 stream-json 通道会静默丢弃工具执行期间写入的 user frame。专项探针（真实 CLI + loopback SSE）显示：
  - 在 `Bash sleep 3` 执行中（约 1.7s）写入的 frame，既没有出现在 post-tool 请求里，也没有出现在其后的任何 turn；
  - 在 root `result` 之后写入的 frame 会立即开启 follow-up turn；
  - 在 post-tool 响应流进行中写入的 frame 会被处理；
  - 在 tool_result 事件时写入的 frame 会被处理。
- 因此 AIO 采用缓冲策略：`pendingTools.size > 0` 时把 steer 放进 `bufferedSteers`，root `result` 到达后立即冲刷，作为一个合并的 follow-up turn 重新送入。输入不会丢失，最终答案仍为 `TOOL-STEER-FINAL`，只是投递点从“post-tool 请求”变为“post-tool 之后的独立 turn”。
- 确定性用例 `buffers appended input while a root tool runs and flushes it after the result` 断言：
  - 工具执行期间 `steer()` 返回 `true`，但 50ms 内第二帧尚未写入 stdin；
  - 释放工具后 receipt 为 `tool answer\n\nsteer answer`；
  - stdin 帧顺序为 `['initial request', 'during tool']`。

#### OMP：三组用例

```text
baseline   terminal requests=4  headless requests=3
multiphase terminal: task=true phase2=true phase3=true steer1InPhase2=true steer2InPhase3=true
           headless: task=true phase2=true phase3=true steer1InPhase2=true steer2InPhase3=true
tool       {"terminalInPostTool":true,"headlessInPostTool":true}
```

结论：

- 基础追加、多阶段追加、工具执行期间追加三种场景，OMP 终端与 OMP RPC 无头路径的投递语义一致。
- 工具执行期间的追加输入在两侧都会进入 post-tool 请求，没有 Claude stream-json 的丢弃问题。

### 差异汇总（补充）

| 场景 | Claude Code 终端 | Claude Code stream-json（AIO） | OMP 终端 | OMP RPC（AIO） |
|---|---|---|---|---|
| 响应进行中追加 | 本地排队，当前轮结束后合并送入 | 同左 | 同左 | 同左 |
| 多阶段追加 | steer1 进入下一轮，steer2 进入再下一轮 | 相同 | 相同 | 相同 |
| 工具执行期间追加 | 合并进 post-tool 请求 | 原 frame 会被静默丢弃；AIO 缓冲后作为 post-tool 之后的合并 turn 送入 | 合并进 post-tool 请求 | 相同 |
| 输入是否丢失 | 否 | 修复前会丢失，修复后不会 | 否 | 否 |
| 最终答案 | `TOOL-STEER-FINAL` | `TOOL-STEER-FINAL` | `TOOL-STEER-FINAL` | `TOOL-STEER-FINAL` |

也就是说：

- **Claude Code 的真实差异在投递点，不在最终结果**。终端能“就地”并入 post-tool 请求；stream-json 协议没有这个能力，AIO 只能安全地延后到下一个合并 turn。
- **OMP 没有差异**，三种场景均与终端一致。

### 本轮验证

- Claude live：`3 passed`，约 70s。
- OMP live：`3 passed`，约 47s。
- `tests/backend/claude-coding-stream-json.test.ts`：`7 passed`。
- `tests/frontend/headless-bot-workspace.test.tsx`：`51 passed`。
- 类型检查：`tsconfig.node.json`、`tsconfig.web.json`、`tsconfig.tests.json`、`tsconfig.scripts.json` 全部通过。
- Biome 对改动文件：exit 0（1 条既有 warning、37 条 style info，无 error）。

### 本轮改动（未提交）

```text
 M research/tauri-spike/cli-plugins/claude/coding.ts
 M tests/backend/claude-coding-stream-json.test.ts
 M tests/backend/aio-steering-terminal-comparison-live.test.ts
 M tests/backend/aio-steering-terminal-comparison-omp-live.test.ts
 M docs/record/2026-12-08-steering-terminal-comparison.md
 M docs/user/2026-12-08-steering-terminal-comparison.md
```

`coding.ts` 的核心变化：`ActiveTurn` 增加 `pendingTools: Set<string>` 与 `bufferedSteers: string[]`；从 assistant `tool_use` / user `tool_result` 帧维护未完成的 root 工具集合；工具未结束时 steer 只入缓冲，root `result` 后用 `writeSteer` 冲刷。

### 复现命令（补充）

```bash
# Claude 三组 live 对比
AIO_RUN_STEERING_COMPARISON=1 npx vitest run \
  tests/backend/aio-steering-terminal-comparison-live.test.ts --disableConsoleIntercept

# OMP 三组 live 对比
AIO_RUN_STEERING_COMPARISON=1 npx vitest run \
  tests/backend/aio-steering-terminal-comparison-omp-live.test.ts --disableConsoleIntercept
```