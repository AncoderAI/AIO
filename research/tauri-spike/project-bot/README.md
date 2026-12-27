# 项目 Bot 模块边界

本目录集中存放项目 Bot 专属的后端代码。PB02 起按下列边界逐步迁移。目录建立时原实现仍在上级目录。

- 将 project-bot-commands.ts、project-bot-service.ts、project-bot-terminal-view.ts 的专属实现逐项移入本目录。随实际变更迁移，先检查引用，仅为仍需兼容的入口保留导出。内部模块直接引用具体文件，禁止反向导入兼容入口。
- 本目录只补齐项目专属的工具接入、任务关联和结果汇总。模型负责分工，宿主负责约束，不另建规则引擎或执行队列。workbench-service.ts 负责装配，bot-control.ts 负责认证和协议转换。通过现有依赖参数调用命名任务、记忆及工作树服务，模块不得反向导入宿主入口或复制共享实现。
- UI 仍由 src/components 和 src/hooks 承载，公共契约在 src/types，保留 src/lib/project-bot.ts 的渲染端职责。跨进程通过现有 Tauri 桥接，前端禁止直接引入 Node 服务。
- 每次迁移先验证公开导出、项目授权、普通会话和重启恢复，再检查服务构建是否包含子目录及打包后加载。不得顺带迁移 Electron 专属代码。兼容性失败时回退该次迁移，不删除会话或工作树。
