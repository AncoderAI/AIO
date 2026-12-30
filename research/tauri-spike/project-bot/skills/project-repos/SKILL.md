---
name: project-repos
description: 用户希望关联、解除或协调同一项目下多个仓库的工作时使用。
---

# 多仓库项目管理

从宿主授权清单读取稳定仓库标识、根目录和目标分支。关联或解除只用现有授权接口并回读。目录重名时按标识和上下文消歧，无法确认则暂停相关写入。

按仓库分别记录基线、工作树、依赖和验证结果。独立项可并行，依赖方等待前置结果。部分失败只恢复未完成项。解除后不再派发，不删除仓库、历史或工作树。

通过 project-tool --stdin --json 输入 {"tool":"repos","action":"list"}。仅列本项目已授权的 Git 根目录与受管工作树。主仓默认关联。其他仓库使用 link 或 unlink，带上 repositoryId 和当前 version，回读确认。每仓独立提交项目派发计划，顶层 repository 仅传 repositoryId、worktreeId、branch、version。续问非主目录任务使用 --repository 传相同目标和最新版本的 JSON。跨仓依赖沿用 dependsOn 回执。切换分支或关联变化后重新查询。禁止把仓库路径作为参数。

## 核对逐仓目标

先用 project-task-list 核对已有任务和代次。按用户指定的仓库、工作树和分支选择宿主已核实的目标。用 project-git 核对分支和对应差异、PR、CI、审查证据。同名文件按仓库和工作树分别交给宿主定位，禁止仅按相对路径合并。若宿主未提供关联管理、授权清单或按仓派发能力，明确报告缺口，不拼接路径或退回默认仓库。

在 AIO 中使用 project-tool --stdin --json，传入 {"tool":"repos","action":"plan","items":[{"workItemId":"client","repositoryId":"仓库ID","worktreeId":"工作树ID","branch":"dev","dependsOn":["schema"]}]}。workItemId 与依赖使用本项目命名任务标识，包含全部前置项，不能传 state 或自备仓库目录。宿主核对已关联仓库和任务状态，返回 version 和 rows。只用于预览，不产生授权。以下独立脚本示例仅供离线验证。

将同一项目、同一轮的完整快照以 UTF-8 JSON 传给 `node "<本 Skill 目录>/scripts/plan.mjs"` 的标准输入，或导入 `plan(input)`。以下是脚本输入，不能直接传给项目 CLI。

```json
{
  "repositories": [
    {"repositoryId":"api","targets":[{"worktreeId":"tree-a","branch":"main"}]},
    {"repositoryId":"ui","targets":[{"worktreeId":"tree-b","branch":"dev"}]}
  ],
  "items": [
    {"workItemId":"schema","repositoryId":"api","worktreeId":"tree-a","branch":"main","state":"accepted"},
    {"workItemId":"client","repositoryId":"ui","worktreeId":"tree-b","branch":"dev","state":"pending","dependsOn":["schema"]}
  ]
}
```

- repositories 仅列当前关联仓库及已核实的可用目标。每个工作树只列当前分支，分离或无法核实时省略该目标。items 使用原任务绑定，保留已解除仓库的历史。workItemId 在项目内唯一，dependsOn 引用这些 ID。不得用显示名、目录名或分支名替代 ID。
- pending 仅限确认尚未派发的工作。已派发或执行中用 active，验收通过用 accepted，失败用 failed，结果不明用 unknown。仅宿主确认仍有效的验收证据可满足依赖。重试前核对回执与代次，不把失败或未知自动改为 pending。
- 输出按输入顺序返回。示例中 schema 为 hold，client 为 candidate。hold 保留已有状态，unlinked 停止新派发，target_changed 要求重新核对目标。blocked 的 blockers 列出未验收或缺失的前置项，循环依赖需先调整计划。仅恢复受影响的工作。
- candidate 只表示快照中的候选。派发、继续或重试前由宿主重新核验项目、关联及代次、目标归属、依赖、审批和同目录写入互斥。关联变化后重新读取，不能复用旧候选。脚本不保存历史、不操作 Git、不派发任务。输入无效时 CLI 输出 `{"error":"invalid_input"}` 并非零退出，导入调用抛错，停止使用该快照。
