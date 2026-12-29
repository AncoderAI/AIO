---
name: project-routing
description: 为新任务选择执行 Agent 或模型，需要权衡能力、费用、剩余额度和同类任务延迟时使用。
---

# 基于价格、额度和延迟的智能调度

先尊重本次指定和项目策略，核对当前可用能力与资源限制。沿用已有任务的会话。只在合格候选间比较同单位价格、最新额度和同类任务的实测延迟。

按用户目标选择并简述依据。缺少可比数据时说明不确定性，不捏造排名或固定厂商权重。指定候选不可用时说明限制，未经授权不替换。实际派发仍需宿主准入。

使用 project-tool --stdin --json，输入 {"tool":"routing","action":"recommend","task":"review","prefer":"price"}。可选 prefer 为 price、quota 或 latency。仅在用户明确指定时传 agent 和 model。不得传入候选、准入状态、单价、额度或延迟。只问推荐不派发。只在同类任务与可比单位下说明最优者和并列项。未知时遵循原有 Bot 策略。价格比较仅指每百万非缓存输入 token 的美元单价。

新 Codex 任务默认 gpt-6.3-astra。其他 Codex 模型、其他 Astra 及 Grok Build 需用户明确指定。网关要核对实际候选。执行前复核可用性。续问沿用原任务、模型、推理强度及恢复点。改派用新任务名和 replaces，保留旧回执。
