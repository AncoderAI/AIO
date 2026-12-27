# Bot 工作树恢复与回归检查

## 故障与处理原则

Windows 上执行 Git 工作树删除时，目录被占用可能导致 Git 已解除关联，但目录中仍留有 `.omx`。之前主 Bot 只检查目录是否存在，子任务则校验实际 Git 仓库与分支。两者不一致时，主 Bot 可以启动，子任务随后被拒绝。

再次启动受管 Bot 时，AIO 检查所属仓库、工作树路径与会话分支。正常签出保留原有修改。遇到其他分支、重定向路径或无关文件时，不覆盖现有内容，也不把另一个分支当作原会话授权。Bot 不自行移除工作树或另建分支绕过授权。

## 恢复版本

1. 优先使用本地 Git 中原会话分支的提交。若有基线，先核对祖先关系。
2. 原分支已删除时，检查清理前记录的提交、交付记录和集成记录。再从目标分支的第一父链查找对应的双亲合并，使用当时被合并的会话提交。
3. 有可信的原始基线时可从该提交恢复。若无法确认历史版本，使用本地目标分支或源仓库当前提交，并在对话中提示实际使用的版本。恢复不依赖远端拉取。
4. 仓库不可访问、没有可用提交或工作树身份冲突时，保留原文件并报告具体错误。未提交且已删除的文件无法仅凭 Git 提交还原。

## 执行过程与复测方法

在临时 Git 仓库中创建独立 Bot，提交后删除工作树，再推进主分支。分别保留会话分支、仅保留交付记录、仅保留合并记录、移除全部历史线索。恢复后对比实际 HEAD、目录、项目 ID 和分支，并检查提示及消息发送次数。

在 Windows 下运行以下命令。服务测试使用隔离的临时项目和配置，不会关闭用户正在使用的 AIO。

```powershell
npm.cmd run typecheck
npm.cmd test -- tests/backend/aio-agent-worktrees.test.ts tests/backend/aio-headless-worktree-recovery.test.ts tests/backend/aio-bot-workspace-identity.test.ts tests/frontend/headless-workspace-worktrees.test.tsx --maxWorkers=1
```
