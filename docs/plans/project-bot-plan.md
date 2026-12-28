# AIO 项目 Bot 实施计划

[开发方案](project-bot-design.md) · 以远端 main 中的勾选及对应提交为完成依据。按编号串行，每项可跨多个周期。

## 里程碑一 · 两类执行者均可调用

- [x] PB01 固定权限边界。后端在现有测试中补齐项目令牌与普通令牌对照，覆盖同项目 Bot、拒绝自身及跨项目、现有普通任务入口被拒绝。用真实控制路由和模拟执行器断言拒绝时零启动。
- [x] PB02 按[模块边界](../../research/tauri-spike/project-bot/README.md)集中项目 Bot 核心代码，开放受限 Agent 调用。先用 PB01 锁定行为，优先打通一次真实派发和续问。仅迁移本项涉及的专属实现，有调用方依赖时保留旧导出。验证新旧入口一致、无循环依赖、普通 Bot 及 Tauri 服务打包加载正常。后端在 bot-control、bot-cli 与命名任务服务接入项目专属目录、派发、读取、等待、继续。验证一次启动、一次原会话续问，伪造目录、跨项目读取和队列管理均失败。
- [x] PB03 实现同项目 Bot 和 Agent 的创建、调用、状态查询、调序、停止、关闭与恢复，接通主对话路由。更新 workbench-service 的项目指令与能力提示，使用同义改写和未预设的任务组合验证决策，不限定工具调用顺序。覆盖指定 Bot、指定 Agent、续问、重名、不可用及只问进度六例。验证目标和模型符合用户要求，无静默替换。另测无人点名时主动创建、复用、关闭两类执行者，拒绝跨项目、自身、过期代次，重复关闭保留历史。

## 里程碑二 · 可恢复、可追踪

- [x] PB04 复用现有任务记录与回执，补齐缺失的关联信息和幂等保护。后端模拟并发重复、持久化失败、回执丢失、重启及部分失败，断言已接纳的任务不重发，未确认项可见。
- [x] PB05 复用 [project-agent](../../research/tauri-spike/project-bot/skills/project-agent/SKILL.md) 核对并汇总证据。接入结果事件和汇总。服务端及 Tauri 桥接合并两类回执，覆盖乱序、重复、断线、游标重置及切换项目。验收两项一成一败时各显示一次，主对话不误报全部成功。
- [ ] PB06 [project-overview](../../research/tauri-spike/project-bot/skills/project-overview/SKILL.md) · 对话总览与接管。只问进度零派发，按工作项去重分组计数，区分空闲和已解决，展示决策依据、原会话定位、继续任务与审批入口。验证关闭、恢复、刷新和项目切换。宿主拦截暂停后的新派发，接管后拒绝旧停止请求。无需打开面板，保留 Tauri 主对话与窄屏证据。

## 里程碑三 · 协作与交付

- [ ] PB07 [project-context](../../research/tauri-spike/project-bot/skills/project-context/SKILL.md) · 项目规则、记忆和执行隔离。复用 project-memory，测试关闭、切换项目、版本冲突与最小上下文，禁止传递其他项目内容和控制凭证。直接调用宿主验证同目录写入串行、独立工作树并行、前置失败阻断依赖项。
- [ ] PB08 [project-release](../../.codex/skills/project-release/SKILL.md) · 仅在 AIO 开发环境执行核心 Tauri 联调与发布。演练自主创建、调度、改派、关闭与恢复，验证开发方案首段场景、失败恢复和重启续问。执行全量回归、Windows WebView2 冒烟，核验试用及正式安装版、便携版和 SHA-256，记录版本、证据和回退方式。缺少必验结果禁止正式交付。

PB06、PB07、PB09 至 PB21 以对应项目 Skill 为交付入口。逐项复用现有工具，验收实际加载、成功路径、能力缺失与权限边界。仅编写文件不算完成。

## 里程碑四 · 项目管理增强（P1）

- [ ] PB09 [project-init](../../research/tauri-spike/project-bot/skills/project-init/SKILL.md) · 项目初始化。验证宿主首次打开触发与对话重扫，仅读取授权仓库的结构、构建入口和规则，生成标明来源的可编辑草稿。验证敏感文件与越界链接过滤、取消后不提交、记忆关闭不落盘、重扫保留人工修改与版本冲突保护。
- [ ] PB10 [Skill](../../research/tauri-spike/project-bot/skills/project-policy/SKILL.md) · 项目模型策略。分别配置协调器和执行者的 Agent、模型、推理强度。验证重启保留、单次指定优先、不可用时提示，已有会话不被改写。
- [ ] PB11 [Skill](../../research/tauri-spike/project-bot/skills/project-approvals/SKILL.md) · 统一审批中心。按项目汇总各 Agent 的待审批动作、资源和风险，支持批准、拒绝与跳转。验证过期或重复审批无效，其他项目不可操作，不支持远程审批的执行器回到原会话。
- [ ] PB12 [Skill](../../research/tauri-spike/project-bot/skills/project-git/SKILL.md) · Git 与 PR 跟踪。工作项关联工作树、分支、差异、PR、CI 和审查状态。验证切换分支、CI 失败、冲突、合并和离线刷新，不自动合并。
- [ ] PB13 [Skill](../../research/tauri-spike/project-bot/skills/project-automation/SKILL.md) · 原生自动化。仅调用所选 Agent 实际提供的定时操作。验证原生回执、能力缺失、重复请求与状态未知，不自建调度器，不改变开发用 Windows 任务。
- [ ] PB14 [Skill](../../research/tauri-spike/project-bot/skills/project-usage/SKILL.md) · 项目用量与成本。按项目、任务、Agent、模型和时间汇总用量及费用。以固定样本核对总数，验证重复事件不重复计费，缺少价格时显示未知。
- [ ] PB15 [Skill](../../research/tauri-spike/project-bot/skills/project-repos/SKILL.md) · 多仓库项目。允许关联和解除多个仓库，逐仓选择目标、分支及工作树。验证同名文件隔离、跨仓依赖、部分失败和解除后停止新派发，保留历史。

## 里程碑五 · 多 Agent 协作与资源管理（P2）

- [ ] PB16 [Skill](../../research/tauri-spike/project-bot/skills/project-routing/SKILL.md) · 智能路由。向项目 Bot 提供可核实的候选数据，不硬编码厂商排名或固定权重。结合 PB10、PB14 的策略与数据，按任务能力、价格、可用额度和同类实测延迟选取执行者。验证用户指定优先、缺少数据时不虚构排名、额度耗尽时解释候选变化。
- [ ] PB17 [Skill](../../research/tauri-spike/project-bot/skills/project-handoff/SKILL.md) · 故障交接。原执行者不可用时移交目标、已验收成果、变更和剩余检查。模拟断连、迟到结果和接替失败，验证不重复执行已生效动作，可追溯前后任务。
- [ ] PB18 [Skill](../../research/tauri-spike/project-bot/skills/project-review/SKILL.md) · 多 Agent 独立审查。至少两名执行者只读审查同一提交，独立提交结果后按位置与问题去重。验证保留分歧、来源及超时项，单方失败不能判定全体通过。
- [ ] PB19 [Skill](../../research/tauri-spike/project-bot/skills/project-messaging/SKILL.md) · 跨项目 Bot 通信。默认关闭，授权后按方向发送消息、接收关联回复。验证单次授权、拒绝、撤销、循环防护和越权读取被拒绝，消息不授予远程管理权限。
- [ ] PB20 [Skill](../../research/tauri-spike/project-bot/skills/project-resources/SKILL.md) · 本地与远程执行。登记已授权节点，根据工具链、资源和数据范围分配任务。验证本地限定、远端掉线、取消与重连对账，未授权文件及凭证不得外传。
- [ ] PB21 [Skill](../../research/tauri-spike/project-bot/skills/project-limits/SKILL.md) · 强制并发与预算。调用现有平台准入能力核验并发槽和预算，不能保证硬限制时停止受限派发。验证并发争抢不超限、硬预算无法估算时阻止派发、达到上限停止新增消耗、重启后核对释放。
- [ ] PB22 任务依赖图。根据已知依赖自动生成，支持对话修改，无需手工连线。以有向无环图展示前置、并行和阻塞状态，支持定位任务和修改未启动依赖。验证拒绝成环、失败阻断后继、重试恢复和刷新一致性。

## 里程碑六 · 最终验收

- [ ] PB23 完整集成测试与最终发布。增加仅从主对话提出目标的验收，验证已授权常规流程无需额外点击或决策，越权请求仍被拒绝。逐项核对 P0、P1、P2 共 25 项能力的测试证据。演练多仓并行、跨项目授权、远端中断交接、审批和预算阻断。全量回归、Tauri/WebView2 冒烟及 Windows 最终交付通过后，记录版本、校验值和回退步骤。

## 每轮执行约定

每次改动先读[模块架构](../../research/tauri-spike/project-bot/ARCHITECTURE.md)和[功能说明](../../research/tauri-spike/project-bot/FEATURES.md)。优先用现有工具和 Skill 实现，验证项目 Bot 实际加载的指令。每轮提交前同步更新两份文档及验证结论，明确尚未交付的行为。

每项先验证主对话能否借助 Skill 和现有工具直接完成任务。已授权且目标明确的常规路径以零额外 GUI 操作、零非必要追问为验收条件。界面用于查看和接管，强制审批除外。每项先明确一个用户能验证的结果，复用现有接口完成最短可运行路径。23 项是验收清单，不要求建立 23 个模块。避免预建空目录、占位接口、通用调度框架或第二套任务存储。提交前检查新增抽象是否有实际调用方，能否用已有能力替代。验收关注结果和安全边界，不把模型的某一种执行顺序写死在测试里。

1. 每 30 分钟检查一次。上一轮未退出则跳过。核验授权工作树和分支，获取 origin/main。检查未推送提交、上轮日志和运行中的任务，优先恢复同一项。远端已包含的提交不重复推送。
2. 仅处理首个未完成编号。修改前确认基线，增加回归覆盖。按 AGENTS.md 和 research/tauri-spike/windows-packaging.md 执行代码变更的试用包、验证及最终包流程。使用 Node ≥24.15、npm ≥12.0.2，运行针对性 npm test、npm run typecheck、npm run check 和 git diff --check。桥接变更补充 Tauri 验证。
3. 测试通过后勾选本项，在 docs/record 和 docs/user 分别保存验证记录与用户原文，用 git check-ignore 确认本地归档被忽略。只暂存本项文件，提交标题包含 PB 编号。检查待推送历史，不夹带无关提交。
4. 在授权分支执行 git push origin HEAD:main，重新获取远端并确认包含该提交。推送失败时本地勾选仍属待发布，下轮先处理该提交。遇冲突、保护规则或凭证问题保留现场，禁止强推、切换分支或跳项。
5. 每轮记录编号、结果、测试、提交和阻塞。下一周期推进下一项。远端 main 中 PB01 至 PB23 全部验收完成后停用定时任务。发布回退使用独立修复或回退提交，保留已有会话及工作树。
