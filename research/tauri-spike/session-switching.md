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
npm.cmd test -- tests/backend/project-access.test.ts tests/backend/aio-coding-bot-isolation.test.ts tests/backend/aio-omp-headless-history.test.ts tests/backend/aio-headless-worktree-recovery.test.ts tests/frontend/app-headless-navigation.test.tsx tests/frontend/sidebar-terminal-restore.test.tsx tests/frontend/headless-bot-workspace.test.tsx
```
