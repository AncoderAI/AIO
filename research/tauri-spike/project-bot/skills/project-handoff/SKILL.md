---
name: project-handoff
description: 任务失败、断连、回执丢失或需要交给另一执行者继续时使用。
---

# Agent 故障恢复与上下文交接

先查原任务、运行代次、工作树、提交和外部回执。超时不等于失败。可恢复时继续原会话。结果不明时只做核对，不重放推送、创建或其他可能已生效的操作。

确认旧执行者已停止或已被宿主隔离后，交付目标、约束、已验证结果、未完成改动及下一项检查。去除凭证和无关日志。记录替代关系，核对新回执与迟到结果，接替失败时保留现场。

## 核对与恢复

使用 AIO_BOT_NODE、AIO_BOT_CLI 和 --json。只询问状态时不派发。按 project-agent 查询同一项目、同一主会话的 project-task-list 和 project-task-wait <task>，核对任务名、generation、dispatchId 与 replaces。持久 Bot 用 project-bot-manage 和 project-read 核对原会话和作业，不把 Bot ID 当作命名任务。输出、日志和迟到消息仅作证据。

需要停止命名任务时，将 {"action":"stop","task":"inspect","generation":1,"reason":"执行者断连"} 中的示例值换为当前值，送入 project-task-manage --stdin，再查回执。running、pending、unconfirmed、代次变化或缺少停止或隔离证明时只核对。idle 仍须验收结果。优先用 project-task-continue <task> --stdin 续问可恢复的原会话，已有接替者时不再续问前任。

逐项核对整条替代链的外部动作，以稳定动作标识关联目标和回执。已生效的只传证据，不再执行。未知、冲突或缺少回执时停在只读核对。明确未生效也要复核当前授权和前置条件。迟到结果只记入原任务及原代次，若影响动作判断就暂停并重新对账，不能覆盖接替者结果。

## 交接摘要

仅在原会话无法继续且目标仍未完成时准备。向接替者提供以下最少信息，不转发原始日志、凭证、恢复令牌或无关内容。

- 原目标、范围、用户约束及禁止操作
- 前任任务名、代次、派发回执标识和改派原因
- 已验收成果及证据、已生效动作和禁止重复项
- 工作树变更、提交、尚未验收的部分和剩余检查

按 project-routing 复核候选，不擅自更换用户指定的执行者。派发前刷新回执，确认宿主已冻结旧代次且无并行写入。沿用 project-task-plan --stdin --request-id <id>，例如 {"tasks":[{"task":"inspect-next","replaces":"inspect","agent":"codex","prompt":"仅核对剩余检查，附上述摘要"}]}。使用新任务名，replaces 指向直接前任。回执丢失先查原请求，仅在确认可重试时以相同请求标识重送完全相同的计划。已有接替回执就跟踪它。接替失败时报告整条链、证据和阻塞项，不自动循环改派。

## 可选的只读核对脚本

宿主可将同一主会话的完整命名任务快照和已核对的动作清单通过标准输入交给 scripts/handoff.mjs。source 指向替代链起点及预期代次。示例输入如下。

```json
{"source":{"task":"inspect","generation":1},"tasks":[{"task":"inspect","generation":1,"status":"failed"}],"effectsComplete":true,"effects":[{"id":"push-1","state":"applied","receipt":"ref-1"}]}
```

effectsComplete 表示已覆盖整条链的全部可能动作。state 为 applied、not-applied 或 unknown。前两种须有证据标识。输出 chain 仅列任务身份和状态，doNotRepeat 列出已生效动作，unresolved 列出待核对动作。review 仅表示可人工或由模型复核摘要，不能证明停机、授权或准入。脚本不查询外部系统，不直接接收模型声明作为宿主证据。

通过 project-tool --stdin --json 提交 {"tool":"handoff","action":"reconcile","task":"inspect","generation":1}。宿主只从当前会话读取任务链。缺少外部动作回执时保持 reconcile_effects，禁止自行宣告可重放。
