# AIO SDK 与 CLI

同一个 npm 包提供 Node.js ESM 客户端、TypeScript 声明和 `aio` 命令。需要 Node.js 24.15.0 或更新版本，无第三方运行时依赖。

## 安装

在使用方项目中安装本地包，路径按实际位置调整。

```sh
npm install ./ancoder-aio-sdk-0.2.2.tgz
npx aio --help
```

也可以在 AIO 仓库根目录执行 `npm pack ./packages/aio-sdk` 生成上述文件。只需要命令行时，用 `npm install -g ./ancoder-aio-sdk-0.2.2.tgz` 后直接运行 `aio`。

## 在普通终端配对

在 AIO 桌面端的项目菜单中打开「CLI 访问」，选择「生成一次性配对码」并复制。配对码在 5 分钟内只能使用一次。配对成功后，持有凭据的程序可在该项目的主目录运行智能体任务，有效期为 24 小时。桌面退出后需重新配对。可在同一菜单撤销该项目的所有 CLI 访问权限。

在普通 PowerShell 终端运行以下命令。只在剪贴板中是刚复制的配对码时执行第一行。

```powershell
Get-Clipboard -Raw | npx aio connect --stdin
npx aio status
npx aio agent list --json
npx aio task list --json
```

以下示例使用 Bash。

```sh
read -rs code
printf '%s' "$code" | npx aio connect --stdin --json
unset code
npx aio status --json
npx aio agent list
npx aio model list codex
npx aio task list
npx aio task start review codex --stdin --timeout-ms 30000 < prompt.txt
npx aio task wait review --timeout-ms 30000
npx aio task continue review "列出最重要的一项"
npx aio disconnect
```

外部连接只能查询 Agent 和模型、列出和读取任务、启动、继续和等待任务。是否恢复已有任务由桌面端在配对时选择。SDK 对应方法为 `await aio.connect(code)`、`await aio.status()`、`await aio.disconnect()`。配对和状态返回 `{ connected, mode, expiresAt?, projectId? }`，不输出令牌。状态通过查询 Agent 验证连接。旧版桌面端可能省略项目 ID。

每个 SDK 实例在显式配对或首次读取有效凭据时绑定连接。其他进程重新配对后，即使项目相同，原实例也会拒绝使用或撤销新凭据。需要切换时请显式调用 `connect` 或创建新实例。每次 CLI 调用都是新实例。脚本可用 `createAioClient({ expectedProjectId: 'my-project' })` 或 `aio task list --expected-project-id my-project` 限定项目。配对时 SDK 会把预期项目 ID 发给桌面端，并再次检查返回值。指定项目后，ID 缺失或不匹配会报错并保留原凭据。

从 0.2.2 开始，SDK 请求分阶段配对。待确认令牌在 2 分钟内仅可用于确认。SDK 先将其写入受保护的 `credentials-v1.json.pending`，再请求桌面端确认，成功后原子替换原凭据。写入失败或确认被拒绝时保留原凭据。若确认响应丢失，SDK 会重试一次；结果仍不明确时保留两个文件，下次读取会再次确认。可运行 `aio status` 恢复，无需重复提交一次性码。进程退出时系统会释放 SQLite 独占锁，请勿手动删除锁文件。

旧版桌面端未返回 `pending` 时，配对立即生效，无法保证本地写入失败时回滚远端变更。新版桌面端允许旧客户端新建连接，转移历史任务时则要求升级到 0.2.2 或更高版本。

`disconnect` 仅在桌面端确认撤销时返回 `remoteRevoked: true`。令牌过期、收到 HTTP 401、发现文件缺失、桌面端端口变化或本机拒绝连接时，SDK 清理对应的本地凭据，断开操作返回 `remoteRevoked: false`。本地没有凭据时也返回 false。如需确认撤销，请在原项目的「CLI 访问」中撤销授权。其他服务错误会保留凭据供重试。

客户端只接受 `~/.aio/control-v1.json` 中的 `{"url":"http://127.0.0.1:端口"}`，不跟随重定向。令牌、项目 ID（如有）、到期时间和原始 URL 保存在独立的 `~/.aio/credentials-v1.json`，仅文件所有者可访问（Unix 0600，Windows 使用 ACL）。地址变化或凭据过期后请重新配对。请勿共享凭据或把它们放入发现文件。

## Bot 会话

检测到 `AIO_BOT_*` 环境变量时，只使用当前会话的 `AIO_BOT_API_URL` 和 `AIO_BOT_CAPABILITY`，不会使用外部配对凭据。会话内不能配对或撤销外部连接。旧的任务、Agent 和模型命令也直接调用 HTTP。仅 Bot 支持的计划、事件、队列等命令仍通过 `AIO_BOT_CLI` 和 `AIO_BOT_NODE` 执行。

## JSON 输入

`--json` 指定 JSON 输出。任务命令带位置参数时，`--stdin` 原样读取 UTF-8 提示词。省略位置参数时，使用 `--json-stdin`、`--stdin-json` 或 `--stdin` 读取完整 JSON 对象。命令行的模型和超时参数优先。

```sh
echo '{"task":"review","agent":"codex","prompt":"检查 README","timeoutMs":30000}' | npx aio task start --json-stdin --json
echo '{"task":"review","prompt":"给出建议"}' | npx aio task continue --json-stdin --json
echo '{"task":"review","timeoutMs":30000}' | npx aio task wait --json-stdin --json
```

## 查询与运行

```sh
npx aio agent-list --json
npx aio agent-models codex --json
npx aio task-list --json
```

将以下内容保存为 `demo.mjs`，配对后或在 Bot 会话中执行 `node demo.mjs`。运行任务会使用所选模型的额度，请先确认 Agent 已就绪且模型在目录中。

```js
import { createAioClient } from '@ancoder/aio-sdk'

const aio = createAioClient()
console.log(await aio.listAgents())
const result = await aio.startTask({
  task: 'readme-review',
  agent: 'codex',
  model: 'gpt-6-luna',
  prompt: '只读检查 README 的安装步骤，指出遗漏。',
  timeoutMs: 30000,
})
console.log(result)
```

同一任务可通过命令行查看或继续。请等任务结束后再追加指令。

```sh
npx aio task-wait readme-review --timeout-ms 30000 --json
npx aio task-continue readme-review "列出最重要的一项" --json
```

## SDK 与旧命令

续接任务可指定 `--request-id review-2`。同一任务重试时保留原 ID 和完全相同的输入，新一轮换新 ID。默认每次调用生成一个 ID。传输失败时，SDK 仅在确认桌面端支持去重后自动重试一次。旧代请求或同 ID 不同输入返回 409。

旧命令 `task-start` 和 `task-continue` 会用空格连接多个提示词参数。如需保留原始空白或换行，请用 `--stdin`。

| SDK | CLI | 用途 |
| --- | --- | --- |
| `listAgents()` | `agent-list` | 查询就绪状态和默认模型 |
| `listModels(agent)` | `agent-models <agent>` | 查询模型 ID |
| `listTasks()` | `task-list` | 列出会话任务 |
| `startTask(input)` | `task-start <task> <agent> --stdin` | 从标准输入读取提示词并启动 |
| `continueTask({ task, prompt, timeoutMs, requestId })` | `task-continue <task> --stdin` | 复用任务上下文 |
| `waitTask(task, timeoutMs)` | `task-wait <task>` | 等待已有任务 |
| `planTasks(tasks)`（仅 Bot） | `task-plan --stdin` | SDK 接收数组，CLI 接收 `{"tasks":[...]}`，每项包含 task、agent、prompt、reason，可指定 model |
| `runTeam(tasks)`（仅 Bot） | `task-team --stdin` | 输入同 `task-plan`，并行启动成员并等待，按回执顺序返回 `tasks` |
| `events()`（仅 Bot） | `events` | 取出当前待处理事件，会消耗事件队列 |

团队结果中的 `dispatchStatus` 表示派发是否成功（`started` 或 `failed`）。`status` 表示整体状态（`completed`、`running` 或 `failed`）。派发或任一成员失败时整体为 `failed`。任一成员等待输入时，顶层也会返回 `inputPending: true`。

SDK 返回 Promise，保留控制端 JSON 结构。命令执行出错时 SDK 拒绝 Promise，CLI 将错误写入标准错误并返回非零退出码。任务本身可能返回 `failed`，批量提交时请检查回执中的已启动任务，避免重复提交。

使用 `getTask(task)` 可以直接读取当前快照。启动和继续只提交一次，再按回执中的 generation 等待。网络中断后请先查看任务状态，避免重复提交。等待默认没有截止时间（0），最大为 86400000 毫秒。`timedOut` 表示等待超时，任务仍可继续运行。`inputPending` 表示有新输入，请先用 `aio input-list --json` 查看。更多队列和输入管理命令见 `aio --help`。

在源码仓库根目录运行 `node --test packages/aio-sdk/test.mjs` 可用本地模拟服务测试接口，不消耗模型额度。
