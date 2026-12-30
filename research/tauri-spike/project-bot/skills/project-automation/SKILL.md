---
name: project-automation
description: 用户要求在项目内创建、查询、修改、暂停、恢复或取消定时任务时使用所选 Agent 的原生自动化能力。
---

# Agent 原生定时任务与自动化

先核实所选 Agent 在当前会话实际提供的原生操作、时区、持续时间和离线限制。仅查询时使用原生只读工具。创建或修改前明确目标、项目范围、周期和时区。对已有任务按原生 ID 核对归属，不能凭同名任务操作。触发、时区处理、重启恢复和历史均由原生平台负责。

使用 project-tool --stdin --json，传 tool 为 automation、action、agentId、requestId，可选 nativeId 和字符串字段组成的 parameters。当前适配器没有暴露原生接口时报告 unsupported，不得调用 AIO 长任务或系统计划任务替代。

## 请求与回执核对

宿主可导入 scripts/automation.mjs 的 decide，或用 node 运行该脚本并从标准输入传入一份 JSON。以下仅为格式示例，不能作为能力或授权证据。

```json
{"request":{"projectId":"p","agentId":"a","requestId":"r","action":"create","fingerprint":"f"},"operations":["create","query"],"record":null}
```

- operations 取自该会话的原生能力发现。action 取 create、query、update、pause、resume、cancel。除创建和列表查询外带 nativeId。宿主按项目和原始请求 ID 查重，重试沿用原 ID。fingerprint 由宿主按完整规范化参数生成，包含目标、周期、时区等。
- 仅确认无记录时传 record 为 null。读取失败时省略。已有记录传 {"request":原请求,"receipt":原生回执}，尚无回执时省略 receipt。仅由宿主将已核实关联的原生响应归一为 {"outcome":"confirmed","nativeId":"n","state":"active","nextRunAt":"…"}。明确拒绝用 rejected。仅接纳、超时、断线或无法关联均不能标为 confirmed。
- 仅 invoke 可进入原生调用流程。宿主重新核验授权和能力，写操作先原子登记意图，竞争失败时重读记录。调用后保存回执再核对。confirmed 只报告已核实的原生 ID、状态及可见的下次运行时间。列表查询直接展示原生只读结果。rejected 报告拒绝，conflict 停止并核对原请求。
- unknown 时仅在 canQuery 为真时用原生只读查询核对原请求或原生 ID，不能唯一关联时保留未知，禁止重发。unsupported 说明缺少的操作。脚本错误或宿主缺少可信证据时停止。脚本不保存记录、不执行调度。禁止自行切换 Agent、轮询、模拟定时器或创建和修改 Windows 计划任务。
