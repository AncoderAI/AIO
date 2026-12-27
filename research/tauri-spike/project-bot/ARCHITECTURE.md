# 项目 Bot 模块架构

当前基线为 PB01。修改前同时阅读[功能说明](FEATURES.md)，核对本次涉及的源码入口。此处记录实际结构与决策，任务排期见[实施计划](../../../docs/plans/project-bot-plan.md)。

## 当前调用链

1. 渲染端 src/lib/project-bot.ts 的 isProjectBot 同时检查角色和项目会话标识。此判断用于显示，授权由宿主完成。
2. 上级目录 workbench-service.ts 装配项目上下文，使用 PROJECT_BOT_SYSTEM_PROMPT 提供按需查询和派发说明。普通 Bot 的 BOT_SYSTEM_PROMPT 才直接包含 AIO_BOT_SKILL_TEXT。prepare-workbench.mjs 从 assets/aio-skills/aio-bot/SKILL.md 读取该文本。只改普通 Bot 的 Skill 不能保证项目 Bot 收到新指令。
3. bot-cli.ts 解析命令，bot-control.ts 依据令牌和会话绑定限制可用操作。project-bot-commands.ts 校验查询参数。project-bot-service.ts 解析项目范围，projectBotTarget 复核目标身份、原生恢复点、工作目录和工作树归属。project-bot-terminal-view.ts 处理终端视图。
4. 发送成功返回 job 标识，项目 Bot 据此读取运行状态与输出。工作树和执行器仍由现有服务持有。未确认投递时先查原记录，不重复启动。

## 后续改动如何落位

先用现有工具走通一个真实场景。工具已具备能力时，将可复用的操作方法写成简短 Skill，优先复用已有内容。项目专属流程通过已有构建方式注入项目提示，验证最终提示可见且没有普通 Bot 专属权限说明。保持单一内容来源，不另建加载器或路由引擎。

| 需求 | 归属 | 验证 |
| --- | --- | --- |
| 分解目标、选择执行者、续问、交接、归纳多方意见 | Skill 与模型 | 改写用户说法，检查实际目标、结果来源和失败说明 |
| 验证身份、创建或停止运行、限制资源、持久化回执 | 现有宿主服务与本目录内必要的项目逻辑 | 绕过提示直接调用仍能拒绝越权、重复和过期请求 |
| 总览、审批定位、交互反馈 | React 和既有 Tauri 桥接 | 切换项目无串用，回到原会话可继续 |

新增宿主代码前说明现有工具缺少哪项能力。PB02 的缺口是项目令牌无法直接使用普通命名任务入口。保留隔离，复用执行器，避免复制队列。迁移遵循[模块边界](README.md)。

## 迭代记录

- PB01 基线补录。已有控制路由与项目范围测试，尚未迁移上级目录实现。当前只新增文档约定。
