# AIO Bot 等待 OMP 任务终态

## 目标

Claude Code Bot 派发 OMP 开发任务后，只调用一次本地等待命令。由 AIO 在本地持续等待，直到 OMP 完成、失败、提前退出或达到总时限，再把一条结构化结果交回 Claude。这样可以减少等待期间反复读取日志和执行 `git status` 所产生的模型调用。

## 命令接口

以下是拟新增的用法。终端 ID 来自创建回执，派发 ID 来自发送回执。

```powershell
& $env:AIO_BOT_NODE $env:AIO_BOT_CLI wait `
  --terminal-id $ompTerminalId --dispatch-id $dispatchId --timeout-ms 600000 --json
```

成功示例：

```json
{"status":"completed","summary":"实现完成，测试通过"}
```

终态包括 `completed`、`failed`、`exited` 和 `timeout`。超时仅结束本次等待，OMP 仍可继续运行。再次等待同一派发时，应能取得此前已记录的终态。

## 实现

1. 扩展现有 [Bot 控制服务](../../research/tauri-spike/bots/bot-control.ts)，按 Bot 会话、终端 ID 和派发 ID 查询事件。复用本地事件唤醒机制。保留目标任务的终态，避免重复等待时丢失结果。其他任务的事件继续留给原消费者。
2. 在 [Bot CLI](../../research/tauri-spike/sidecar/aio-bot-cli.cjs) 增加 `wait`。同一个本地 Node 进程按剩余时间发起最多 25 秒的长轮询。空结果和进度事件继续等待。收到终态或达到总时限后，只向 stdout 输出一条 JSON。
3. 更新 [Bot 执行指南](../../assets/aio-skills/aio-bot/SKILL.md)，让 OMP 完成时上报本次派发的终态。Claude 收到完成结果后再派发 Codex 审核。审核要求修改时重新派发 OMP 并等待，通过后提交 Git，再处理下一项。

Claude 外层命令工具的超时要大于 `wait` 的总时限，并留出返回结果的时间。若外层工具不能阻塞足够久，可由 AIO 后端持有等待，在收到终态后只唤醒 Claude 一次。

## 验收

- OMP 运行超过 25 秒时，本地 CLI 自行续等，Claude 只发起一次等待调用。
- 成功、失败、提前退出和超时各返回一条结果。超时后重新等待，可以读取同一次派发的最终结果。
- 同一终端的旧报告和其他 worker 的事件不能结束当前等待，其他消费者仍能收到各自事件。
- Claude 只在 OMP 完成后派发 Codex 审核。控制日志可以核对本地续等次数，Claude 会话日志可以核对等待期间的模型调用次数。
