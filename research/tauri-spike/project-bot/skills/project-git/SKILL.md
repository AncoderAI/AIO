---
name: project-git
description: 需要从项目任务追踪工作树、分支、改动、拉取请求、审查或 CI 状态时使用。
---

# Git、Worktree、Diff、PR 与 CI 管理

在 AIO 中使用 project-tool --stdin --json，传 {"tool":"git","action":"refresh","id":"回执 ID","generation":1}。后续刷新带上首次返回的 expectedBranch 作为 branch。宿主运行下述脚本，仅按 GitHub origin 查询同仓唯一候选。

从宿主清单确认授权工作树，以其根目录为 cwd，运行 `node "<本 Skill 目录>/scripts/status.mjs"`，不传参数。只读本地 JSON 状态，统计暂存、未暂存、未跟踪和冲突项。分离时 branch 为 null，首次提交前 head 为 null。非仓库或失败时查看 error，不能视为干净。

脚本不输出路径或正文，不主动联网。Git 判定修改时可能比较文件内容。忽略子模块内部改动。需要逐文件差异时使用宿主已有的授权差异工具。改动计数只描述本地工作树，不代表整个 PR 的差异。

## 关联工作项

由宿主核验项目、工作项、仓库和工作树归属，固定本次刷新代次。从已授权工具读取对应 PR，不猜测同名分支或多个候选。将以下 JSON 通过标准输入交给 `node "<本 Skill 目录>/scripts/track.mjs"`，也可直接导入 `track(input)`。示例仅说明格式。

```json
{
  "target": {"workItemId":"task-1","repositoryId":"repo-1","worktreeId":"tree-1","branch":"feature"},
  "local": {"branch":"feature","head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","detached":false,"dirty":false,"changes":{"staged":0,"unstaged":0,"untracked":0,"conflicts":0}},
  "remote": {
    "status":"found","repositoryId":"repo-1","branch":"feature","head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "number":17,"state":"open","mergeable":true,
    "review":{"head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","state":"approved"},
    "checks":[{"head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","name":"build","state":"passed"}]
  }
}
```

- target 使用宿主登记的稳定 ID 和预期分支。local 原样使用该工作树的 status.mjs 成功结果。读取失败时报告错误，禁止复用上次结果。
- remote 使用独立核实的源仓库、源分支和完整提交 ID。宿主另行保留目标仓库和 PR 链接以定位跨仓 PR。仅在确认无对应 PR 时传同一查询范围及 status=none。离线传 {"status":"offline"}，未查询或候选不明确时省略 remote。
- PR 状态取 open、closed 或 merged。mergeable 仅在工具明确说明有无合并冲突时传布尔值。审查取 approved、changes_requested、required。检查取 passed、pending、failed。传完整的当前检查集，缺失项标为 unknown。审查和检查分别使用各自证据的提交 ID，不得用本地 HEAD 补齐。
- 仅 matched 展示 PR。branch_changed、detached、unborn、mismatch 时重新核实关联。offline 和 unknown 时保留本地摘要，清除当前远端结论。宿主丢弃过期响应。输入无效时 CLI 返回 invalid_input 并以非零退出，导入调用抛出异常。

逐项列出改动、冲突、失败检查和可核验证据。旧提交的成功检查不代表当前提交通过。离线时注明未知。写操作限于已授权目标，托管工作树交由宿主管理，不自动合并。
