# AIO 会话切换与历史恢复

## 用户可见的行为

- 点击跨项目或未缓存的主目录会话时，侧栏立即标出目标，加载期间旧会话不能接收输入。已缓存且仍有效的主目录会话可直接显示。
- 快速连续点击以最后一次选择为准。取消、导航到别处或收起 Bot 面板后，迟到的读取结果不能重新展开面板或切换项目。
- 工作树在历史读取期间可能被回收、释放或移除。恢复可写标签前需要核对最新状态。已回收或已释放的历史仅供阅读。
- 长会话先渲染最近 40 条历史消息，上滚时优先展开本地内容，之后按游标获取更早的历史。40 条是初始渲染窗口，不限制保存的消息总量。
- 每次激活会话最多自动向前读取 3 页来恢复阅读位置。更早的位置可通过加载较早消息逐页继续查找，返回最新消息会终止定位。尚未持久化的会话在标签保持挂载期间保留展开范围和滚动位置。

## 实现要点

工作树归属查询从真实目录向上查找，优先匹配最深的有效授权。显式使用已改指的目录别名时拒绝旧授权。通过真实路径访问时，必须有独立有效的授权。失效记录保留在磁盘上，避免误删离线项目与历史。

界面将待打开的目标与已激活的会话分开。异步读取返回时检查请求与工作区是否仍然有效。分页恢复按会话追踪阅读位置，避免每次刷新都重新获得自动翻页额度。

## 执行过程与回归方法

1. 在包含 461 个登记目录的 Windows 环境中定位逐目录解析开销，其中 298 个目录当时不存在。初次优化的五轮归属查询用时从 111–230 毫秒降至 1.00–1.83 毫秒。这个数据只衡量后台归属查询，不能用作点击到首帧耗时。
2. 分别修改目录授权、侧栏导航和消息渲染，补充快速切换、读取失败、收起面板、工作树状态变化、别名改指、流式输出及深层阅读位置测试。
3. 合并主分支已有的侧栏选择与会话恢复改动，复查同一交互是否触发重复加载，以及过期响应能否覆盖新的选择。
4. 在仓库根目录运行以下检查。Windows 制品的构建、解包、资源哈希和终端握手验证见 [打包手册](windows-packaging.md)。

```powershell
npm.cmd run typecheck
npm.cmd run check
npm.cmd test -- tests/backend/project-access.test.ts tests/backend/aio-coding-bot-isolation.test.ts tests/backend/aio-omp-headless-history.test.ts tests/backend/aio-headless-worktree-recovery.test.ts tests/frontend/app-headless-navigation.test.tsx tests/frontend/sidebar-terminal-restore.test.tsx tests/frontend/headless-bot-workspace.test.tsx tests/backend/aio-agent-worktrees.test.ts tests/backend/worktree-merge-history.test.ts tests/frontend/headless-workspace-worktrees.test.tsx tests/frontend/sidebar-expansion.test.tsx --maxWorkers=1 --testTimeout=120000 --hookTimeout=120000
```

## 2026-12-27 合并回归

- 合入主分支至 7d2f9fdb，保留缓存预览和已清理 Bot 工作树的按需恢复。恢复资格取自重新校验后的状态，不能通过过期列表重新启用写入。
- 在 Windows 上验证 87883ae0。初跑遇到 Git 长路径、临时目录清理和超时等问题。恢复常规临时目录，直接使用同一 Git 发行版的 mingw64/bin/git.exe，串行运行上述 11 个文件，276 项通过、2 项跳过，耗时 325.82 秒。未修改断言或用例内的 60 秒限制。
- TypeScript 类型检查、改动文件的 Biome lint、格式检查和 Git 空白检查通过。全仓 lint 仍报告两个原有错误，位于 aio-claude-compaction-comparison-live.test.ts 第 360 行和 omp-compaction-equivalence-live.test.ts 第 258 行。
- AIO 2.0.21 的 Windows 安装版和便携版通过归档检查与 SHA-256 核对。解包后核对了 32 项前端资源、工作台服务、Node 24.15.0 握手及 node-pty 组件。未实测真实桌面点击到首帧的耗时。
