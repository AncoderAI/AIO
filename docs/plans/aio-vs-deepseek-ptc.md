# AIO Bot 脚本编排与 deepseek-harness PTC 对比

2026-12-03。本文对照 AIO 2.0.11 本地已打包的 Bot 编排实现与 deepseek-harness 的 Programmatic Tool Calling（PTC）。两者都允许模型生成一段程序，在程序内并行、传递和筛选结果，从而减少模型往返。

| 维度 | AIO Bot 脚本编排 | deepseek-harness PTC |
| --- | --- | --- |
| 调用方式 | 主 Bot 写 JavaScript，通过随包的 `createBotClient()` 调用 worker 或批次队列。OMP、Codex、Claude Code、Grok Build 均可充当主 Bot 或 worker。 | 模型提交 TypeScript，通过 `await tools.<name>(args)` 调用当前会话可见的工具。参数和结果类型来自注册表中的 schema。 |
| 执行权限 | 脚本继承主 Bot 工具环境。AIO 控制服务校验凭证和 worker 归属。脚本自身的文件、网络等权限取决于启动环境。 | 宿主按会话策略启动沙箱进程，注入可见工具。程序内的工具调用经过注册表的权限、审批和执行流程。运行时可限制时间、输出量和堆内存。 |
| 长任务 | 每批最多 1000 项，支持分阶段限流、持久化、暂停、恢复和按任务查询 worktree。重启时将结果不确定的在途任务标记为阻塞，避免重复派发。 | 工作流提供子 Agent、并行、流水线和取消清理。PTC 也支持按 Agent 保留内存状态；本次核对的工作流文档未展示与 AIO 批次队列等价的跨重启恢复机制。 |
| 扩展成本 | 编排异构 Agent 有现成接口。要让新工具以函数形式供所有脚本调用，需扩展客户端及宿主接口。 | 注册的可见工具可自动进入 PTC，宿主复用同一套类型和策略。部署时需要提供工具注册表、执行进程、沙箱和策略服务。 |

## 对 AIO 的取舍

跨 Agent 的长批次适合保留 AIO 持久化队列。脚本可直接处理少量任务，也可按需要提交批次并等待汇总。对于搜索、读取、编辑和 Agent 调度混合的工作流，PTC 的类型化工具绑定、执行隔离和结果限额值得借鉴。队列可以作为这个执行环境可调用的一组工具。

两种方式都能让本地程序完成空轮询，实际 token 节省量取决于原先的模型往返次数和回传内容。本次没有用同一工作负载对两套系统做 token 对照实验。

## 核对依据

- AIO 工作区的 `research/tauri-spike/bots/bot-cli.ts`、`bots/bot-task-queue.ts` 和 `bots/bot-control.ts`。此前 31 项定向测试通过，1000 项使用模拟 worker；真实账号验证了 Grok Build 主 Bot 通过 JavaScript 派发 Grok Build worker、收到完成报告和汇总。
- deepseek-harness 的 `packages/ptc-runtime/ptc-runtime-node/README.md`、`packages/workflow/workflow-ptc/README.md` 和 `docs/cookbook/adding-a-tool.md`。对 PTC 的判断依据本地仓库文档。
