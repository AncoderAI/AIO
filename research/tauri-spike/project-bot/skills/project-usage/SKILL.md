---
name: project-usage
description: 用户询问项目、任务、Agent 或模型在某时间段的消耗、花费和成本来源时使用。
---

# 项目用量统计与成本分析

查询下一页时将首页返回的 snapshot 原样传回。版本失效时从第一页重新读取，禁止拼接不同版本的结果。

使用 project-tool --stdin --json，输入 {"tool":"usage","action":"query","range":"7d","page":1,"pageSize":50}。range 支持 24h、7d、30d、all，可选 task 指定命名任务。只使用宿主返回的统计，不提供会话标识、价格或归属。

overview 是整个时间窗的已关联请求，project.tasks 和 project.agents 按任务与执行者分组，models 与 trend 按模型和时间汇总。requests 仅为当前页。非缓存输入、输出、缓存读和缓存写分列，命中率与用量页一致。costUsd 为美元已知小计，null 未知，0 可以是真实零费用。按 costSource 区分原始、估算和未知，说明 estimatedRequests、unpricedRequests 及 project.partialRequests，部分计价不能当成完整账单。禁止再次计价或据此推断单价和额度。

明确说明覆盖不足。续问沿用会话，合并统计，不将全部历史归为最后一代。未关联、归属冲突、缺少可信会话标识时不推测，不能以全局用量代替。
