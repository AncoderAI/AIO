---
name: project-review
description: 同一变更需要由多个 Agent 独立复核并合并审查意见时使用。
---

# 多 Agent 并行审查与结果汇总

锁定仓库、基线和目标提交。通过可用的并行任务工具一次派发至少两个独立只读审查，使用相同范围，避免预先共享结论。无法满足数量或权限时说明限制。

按文件、位置和问题根因合并意见，保留来源、影响、复现证据和分歧。对争议点核对源码或测试。未返回或失败的审查明确标记，不宣称一致通过。

## 固定范围与独立回执

仅询问状态时不派发。按 project-agent 的约定用 project-agent-list 和 project-agent-models 核对可用能力。由宿主核验同一项目内的仓库 ID、基线和目标完整提交 ID，审查两提交之间的完整差异。禁止用可移动分支、工作区内容或当前 HEAD 替代。宿主须能强制只读、隔离会话并限制工具，提示词不能提供这些保证。缺少保证时停止并说明。

仅使用下述专用审查接口，不得用普通可写任务代替。

## 汇总

宿主将以下 JSON 经标准输入传给 `node "<本 Skill 目录>/scripts/review.mjs"`，或导入 `review(input)`。示例中第二人等待超时。

```json
{
  "repositoryId": "repo",
  "base": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "head": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "reviewers": [
    {"task":"one","generation":2,"executorId":"session-one","readOnly":true},
    {"task":"two","generation":2,"executorId":"session-two","readOnly":true}
  ],
  "results": [
    {
      "task":"one","generation":2,"executorId":"session-one","status":"completed",
      "repositoryId":"repo","base":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","head":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "verdict":"changes_requested",
      "findings":[{"file":"src/a.ts","side":"head","line":5,"issue":"缺少空值检查","position":"reported","impact":"崩溃","evidence":"空输入触发解引用"}]
    },
    {"task":"two","generation":2,"executorId":"session-two","status":"timeout"}
  ]
}
```

- 名单、只读权限、身份、代次、实际范围和状态由宿主提供，不能从模型声明推断。executorId 指独立会话的稳定标识。每个任务只传一份核实后的回执。未收到的保留名单项并省略回执。非完成状态为 pending、timeout、failed、interrupted、cancelled 或 missing。
- 每位审查者独立返回 verdict 和 findings。结论取 pass、changes_requested 或 uncertain。无意见时传空数组。位置使用 Git 相对路径、base 或 head 侧和从 1 开始的行号。issue 简述根因，position 取 reported（提出）或 disputed（明确反驳）。保留影响和复现证据。
- 仅精确合并相同文件、侧、行和根因，按名单顺序保留 opinions。不同措辞由汇总者核对证据后说明关联。未提及不算反对。reviews 记录逐人结果，disagreement 标出结论或立场分歧。scope_mismatch 和 invalid_report 不计入完成，需核对原回执。
- complete 只表示全部报告有效，passed 要求全部明确通过。脚本成功退出仅表示汇总成功。名单或回执关联无效时 CLI 输出 invalid_input 并非零退出，导入调用抛错。停止判定并向宿主核对，禁止据此自动合并或写入。

通过 project-tool --stdin --json 提交 {"tool":"review","action":"run","agent":"claude","base":"完整基线提交","head":"完整目标提交"}。仅在用户授权两名独立 Claude 执行者读取当前仓库提交差异时使用。每人独立空目录，无工具权限。其他指定执行者、二进制或超限差异暂不支持，禁止替换。失败或超时核对后再决定是否重新审查。
