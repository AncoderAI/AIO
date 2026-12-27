# Bot 工作区的普通 Agent 与 Bot 交接

## 需求和使用方式

只有用户主动选择接手方时才交接。普通 Agent 交给另一位普通 Agent，Bot 交给另一位 Bot。角色、项目和工作目录保持不变。普通 Agent 不会获得 Bot 的派发权限。

- 在输入区点击「交接」，选择另一位已就绪的 Agent，再发送消息。打开菜单后取消不会切换。
- 在对话框发送明确指令，例如「交接给 Claude」「请让 PI 接手」或 `/handoff omp`。可以同时提供后续任务。
- 提问、引用、目标不明确、新建会话和额度不足均不触发自动交接。选择当前或不可用的目标时，保留草稿供修改。
- 当前轮仍在运行时，交接等到轮次结束。交接首条消息被拒时，核对投递状态并点击重试，后续输入按队列顺序继续。

## 根因与实现要点

工作树初始化曾把空恢复对象当成交接，历史摘要又直接截取了内部提示，导致侧栏、悬浮提示和顶部标题显示交接模板。

1. `HeadlessWorkspaceTabs.tsx` 和 `HeadlessBotWorkspace.tsx` 统一按钮和指令入口。目标使用自己的原生会话，清除来源的续接令牌和模型选择。
2. `bot-handoff.ts` 分开处理普通 Agent、Bot 和工作树恢复。空恢复直接发送原文。交接历史按约 12,000 字符预算保留原始目标和近期进展，引用历史并隔离当前请求。长历史会截断。
3. `headless-pending-input.ts` 保存待交接目标、指令和必要上下文。恢复时核对项目、目录、会话及角色，防止重启后把消息发回来源。目标暂不可用时保留队列。
4. `headlessPrompt.ts` 和 Tauri 历史服务区分展示文本与原始记录。列表和预览显示用户请求，再次交接时仍能找回原始目标。

## 执行过程与回归范围

先复现同一 Codex 新建工作树时的标题污染，分离恢复路径，再取消额度自动交接。随后将显式交接扩展到普通标签页和默认输入区，补充前端、解析器和 Tauri 服务测试。

独立复查中修复了七类问题，包括普通 Agent 被拒后无法重试、忙时重启发错目标、Bot 历史仍绑定来源、默认输入区丢失目标或续接令牌、连续交接丢失原始目标、跨项目同令牌误匹配、OMP 摘要显示内部历史。

验证覆盖按钮与指令、编辑和附件、连续交接、目标暂不可用、多次重启、队列顺序、角色隔离及误触发。重启、网络和额度场景主要使用模拟宿主或隔离测试，未使用真实账号耗尽额度或强制终止用户的桌面进程。

2026-12-27 合入主分支 `c5fa847f` 后，类型、静态和格式检查通过。包含主分支任务续接和移动端连接改动的 24 个测试文件共 504 项测试通过。可在仓库根目录执行以下回归检查。

```powershell
npm run typecheck
npm run check
npm test -- tests/frontend/headless tests/frontend/grok-build-provider.test.tsx tests/frontend/project-bot-restore.test.tsx tests/backend/aio-coding-bot-isolation.test.ts tests/backend/aio-omp-headless-history.test.ts tests/backend/aio-headless tests/backend/coding-cli-processes.test.ts tests/unit/bot-handoff.test.ts tests/unit/headless tests/backend/aio-bot-cli.test.ts tests/backend/aio-bot-named-task-resume.test.ts tests/backend/remote-service.test.ts tests/frontend/remote-panel.test.tsx --maxWorkers=3
git diff --check
```
