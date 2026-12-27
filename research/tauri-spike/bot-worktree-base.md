# Bot 新标签的工作树来源

## 使用效果

在 Bot 工作区新建标签并选择创建独立工作树时，AIO 从该项目 Git 主工作目录当前检出的提交创建会话分支。每次创建都重新读取该仓库的状态，无需约定分支名称。

例如，项目的默认分支为 `trunk`，主工作目录检出 `release/current`，打开项目的关联工作树检出 `linked-topic`。新 Bot 的起点是 `release/current` 已提交的版本。创建成功后，输入区显示“已从 release/current 创建工作树”。主工作目录处于分离 HEAD 时，提示显示提交号前 8 位。未提交的文件改动不会复制到新工作树。

## 实现要点

- `agent-worktrees.ts` 先校验当前项目所属的工作树。对新建的无头 Bot，读取 Git 工作树列表首项的分支和提交。原项目继续负责目录位置及访问授权。普通会话仍从所在工作树创建。
- 创建前记录、Git 创建命令、注册失败时的回滚和最终记录使用同一个提交号，避免分支在创建过程中移动导致记录不一致。
- `HeadlessWorkspaceTabs.tsx` 从创建结果获取来源，交给 `HeadlessBotWorkspace.tsx` 显示。文案由 `src/lib/i18n.tsx` 提供。恢复历史标签时不重复显示创建成功提示。

## 合并和回归过程

1. 在功能提交 `d6544d28` 的基础上合并远端 `main` 的 `21c3d670`。处理工作树管理、输入区、翻译和后端测试四处冲突，保留主分支的恢复提示和创建前检查，得到 `935c8cb4`。
2. 在独立测试仓库中让主工作目录和关联工作树分别指向不同提交，核对普通会话和 Bot 的实际起点，再覆盖分离 HEAD。
3. 使用前端测试模拟创建成功前后和重新打开标签，核对中英文提示。连同已有工作树恢复、注册失败和清理测试一起运行。

```powershell
npm test -- tests/backend/aio-agent-worktrees.test.ts tests/frontend/headless-workspace-worktrees.test.tsx --testTimeout=90000 --hookTimeout=30000
npm run typecheck
npm run check
```

## 复核和验证结果

复核时发现，若主工作目录处于分离 HEAD，恢复逻辑可能把关联工作树的分支设为合并目标。`4fa2f035` 修正了这个问题。恢复带有基准提交、没有目标分支的 Bot 时，继续保留无目标状态。恢复后清除旧创建提示，原目录被占用且新来源分离时，用 HEAD 和提交号说明来源。

- 两轮工作树回归均通过，每轮 2 个测试文件、92 个用例。第二轮新增断言，验证从分离 HEAD 创建后删除并恢复工作树，合并目标仍为空，基准提交保持不变。
- TypeScript 检查通过。全仓库检查在使用 Git 原始 LF 换行的副本上通过，651 个文件的 lint 有 6 条警告，25 个文件的格式检查通过。Windows 自动转换的 CRLF 副本首次格式检查未通过。
- Windows x64 Tauri 试用包通过随包网关启动、身份验证、Claude 路由及追踪检查。未执行完整 WebView2 交互测试或全仓库 Vitest。
