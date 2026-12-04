# PI 无头 Bot 接入方案

## 目标与范围

用户可在 AIO 无头工作区的普通任务菜单选择 PI，或在 Bot 菜单选择 PI Bot。两个入口均支持发送消息、查看流式回复、停止运行和重启后续聊。PI 的执行范围为无头工作区。

## 接入设计

1. **菜单和会话路由。** 在普通任务菜单使用 `openTab('pi')`，在 Bot 菜单使用 `openTab('pi', 'bot')`。输入、输出和停止操作均按当前标签页和任务 ID 路由。 [HeadlessWorkspaceTabs](../../src/components/HeadlessWorkspaceTabs.tsx)
2. **插件与服务。** 在 [插件注册表](cli-plugins/registry.ts) 注册 PI，在 [无头任务服务](headless-service.ts) 增加 PI 分派与参数校验，沿用 Bot 上下文准备、任务状态和错误展示。Windows 上解析本机 PI 启动入口，以隐藏子进程和标准管道运行 `pi --mode rpc`。默认使用 PI 已配置的模型和凭据。
3. **协议与停止。** 先订阅 stdout 事件，再经 stdin 发送 JSONL 命令。按请求 ID 匹配响应，将文本增量推送到对应任务。已启动的运行等待 `agent_settled`，结合错误和取消状态结算。若 prompt 返回 `handled`，直接结束该请求的等待。用户停止时先 `clear_queue` 再 `abort`，防止已排队的消息继续执行。进程异常退出或扩展请求无法交互时，向对应标签页回报原因并释放资源。
4. **历史与恢复。** 复用 [Bot 会话索引](bot-conversation-index.ts) 和 AIO 的编码会话存储，将项目、AIO 对话和 PI 返回的原生 `sessionId` 关联。恢复时通过 `--session` 传入完整 ID，并核对 PI 返回的会话身份。不同项目、同一项目的不同对话分别保存映射。
5. **Git worktree 与输入队列。** Git 项目沿用无头 Bot 的会话 worktree，新消息继续使用原会话的 worktree。后续提交等待上一轮的交付收尾完成，避免输入队列在两轮之间因 worktree 暂时繁忙而中断。

## 实施顺序与验收

- 用本机 PI 1.8.0 验证 Windows 管道启动、`get_state` 握手和正常退出。已用隔离配置完成握手。
- 在 Windows Tauri 的普通无头任务和 Bot 菜单各启动一次 PI，确认回复流式显示，且全程没有创建终端标签或弹出控制台。
- 运行中停止任务，确认排队输入不会继续执行；模拟子进程退出和模型鉴权失败，确认任务结束并显示对应错误。
- 在同一项目打开两个 PI Bot 对话，再切换项目并重启 AIO，逐一核对回复归属及历史恢复。
- 运行 `node research/tauri-spike/prepare-workbench.mjs` 构建工作台服务，再以 `AIO_TEST_LIVE_PI=1` 运行 `tests/backend/aio-pi-plugin.test.ts`。该集成测试实际退出并重启工作台进程，通过真实 PI、临时 Git worktree 和本机回环模型服务验证三轮历史上下文。
- 为菜单范围、RPC 完成与取消、会话映射添加针对性回归测试，运行相关测试和 TypeScript 检查。

协议依据为 [PI 官方 RPC 文档](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md)。实现时以本机安装版本的协议行为为准。

在 AIO「设置 → 编程智能体插件」安装 PI 插件后，从无头工作区的任务菜单启动 PI，或从 Bot 菜单启动 PI Bot。AIO 检测并调用本机已经安装的 PI。
