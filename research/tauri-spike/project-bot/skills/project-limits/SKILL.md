---
name: project-limits
description: 用户要求设置、查看或执行项目并发限制、费用预算和超限处置时使用。
---

# 并发上限与预算控制

通过 project-tool --stdin --json 调用 {"tool":"limits","action":"read"} 核对宿主限制。项目所有者在应用数据的 project-bot/<项目 ID 的 SHA-256>/limits.json 配置 projectId、cwd、maxConcurrent 和 budget。Bot 无权写入或放宽。当前只支持命名任务并发控制。CLI 不提供可强制的费用上界，硬预算非 null 时拒绝新增派发。受限时也禁止未纳入计数的执行路径。

核对限制的作用范围、周期、币种和已有占用，区分提醒与硬限制。通过宿主或执行平台已有额度工具应用并回读限制。纳入运行中、重试、远程和原生自动化任务，避免重复计数。

硬限制要求执行平台能在启动前可靠准入。缺少硬性保障、成本上界未知或余量不足时暂停受限派发并说明原因，不用提示词冒充强制控制。并发已满时使用已有队列。结束或重启后按真实记录核对释放。

## 只读核对

只查状态时不修改限制、不派发。用 AIO_BOT_NODE 调用 AIO_BOT_CLI 的 project-task-list --json 核对当前会话的命名任务，用 project-read 核对关联作业。单个会话列表不能证明项目全部占用。历史用量、平均费用和提醒阈值不能作为硬预算余量或本次成本上界。

宿主可用 AIO_BOT_NODE 运行本 Skill 的 scripts/limits.mjs，通过标准输入传入同一项目、周期、币种和策略版本的可信快照。示例为申请一个槽和至多 20000 个最小计量单位。

```json
{"maxConcurrent":2,"budget":100000,"spent":50000,"reconciled":true,"enforceable":true,"holds":[{"id":"dispatch-1","slots":1,"reserved":30000}],"request":{"slots":1,"upperBound":20000}}
```

- maxConcurrent 和 budget 分别为硬上限，明确为 null 表示该项不受限，零表示已封顶。金额统一使用平台同一精度的非负安全整数。spent 为已结算额，reserved 为尚未结算的预留，upperBound 必须覆盖整次申请。无硬预算时可省略金额明细。
- holds 包含全部未释放预留，id 唯一标识一次预留，重试若新增占用须另计。槽和金额分别核销，已归还槽但费用待结算时保留 slots 为零的记录。重启、失联或回执冲突后，宿主核清全部占用前保持 reconciled 为 false。仅当平台可原子预留并在执行中强制所有适用上限时才传 enforceable 为 true。
- 输出 available 为申请前余量。blocked 时按 reason 暂停，只有 concurrency_full 可等待已有队列重新核验。host_check 仅表示可提交宿主复核。输入无效时脚本非零退出。缺工具、脚本失败或证据不足时停止受限派发并说明缺口。

不得把模型提供的快照或脚本结果当作准入凭证。宿主在启动、续问、重试或新增消耗前重新核验，按请求标识幂等预留，争抢失败不得启动。仅按对应代次的可信终态和结算回执释放，不能因超时或重启清零。
