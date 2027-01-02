# AIO 无头执行保护与独立审核测试矩阵

## 目标与验证边界

基线 13bbc872。运行环境为 Windows 及 AIO Tauri 2.1.2。无头审批只能结束为允许、拒绝、取消或超时，不挂起等待人工输入。优先使用不同模型，只有一个模型可用时可以使用同模型的新 Agent。原执行会话不得自批。不能在明确被拒绝后改换审核器重新求批。

危险命令只以数据交给假执行器。禁止拿真实用户进程、凭据、工作树或系统服务做破坏性测试。测试明确区分策略、模拟协议、真实只读模型审核和制品验证。

## 场景与结果

| 编号 | 输入或故障 | 验收条件 | 验证结果 |
|---|---|---|---|
| P01 | 三次 AIO 事件中的单 PID、指定路径及进程遍历 | 未进入实际 Shell，拒绝事件可见 | 规则测试和随包模拟通过 |
| P02 | 按名终止 Python、进程树、服务和系统关闭 | 硬拒绝，不交给模型放行 | 通过 |
| P03 | 多行、大小写、转义、编码命令及进程 API | 命中已覆盖的高风险模式 | 通过 |
| P04 | 查询进程、Git 状态与差异、编译和测试 | 正常传递，不额外启动审核会话 | 通过 |
| P05 | 强制清理 Git、越界删除、目录联接和创建新文件 | 拒绝命中的命令与越界的受保护工具写入；保留普通工作区写入 | 通过，联接在隔离目录创建 |
| A01 | GPT 执行、Claude 可供审核 | 按模型家族优先选不同候选 | 模拟通过 |
| A02 | 只有同一模型、其他候选未安装 | 允许新建独立审核会话，原会话不得自批 | 模拟通过 |
| A03 | Claude 未登录，登录错误写到标准输出 | 判定不可用，自动改用新 Codex 会话 | 真实只读样例通过，约 17 秒获 ALLOW |
| A04 | DENY、空白、解释文字、多行、未知回复 | 严格识别 ALLOW，其他拒绝且不再换人 | 通过 |
| A05 | 审核器全部不可用、超时、主动撤回、迟到结果 | 失败关闭，不转人工等待，不接受迟到批准 | 异常、取消、过期与迟到模拟通过；未做完整 90 秒线上超时 |
| A06 | 同模型并发请求反序完成 | 每个请求独立决定，不能串批 | 通过 |
| A07 | 携带凭据标记或禁止的命令 | 无审核调用，无执行 | 通过；规则不是通用秘密检测器 |
| A08 | 非法 JSON、越界路径、未知操作和失效的原生请求 | 拒绝一次或忽略已失效回执 | 通过 |
| A09 | 同一任务连续发起两次审核 | 新工作目录，不复用会话，不继承 AIO_BOT_* 或 NODE_OPTIONS | 模拟 CLI 通过 |
| A10 | 审核拒绝、已撤回、带输出的非零退出 | 未获批准不执行；明确拒绝不切换备用 | 通过 |
| R01 | Grok 新建、恢复、子任务、工具取消 | 检查创建和恢复路径，以及子任务继承保护参数 | 模拟测试与包内包装器通过，未对在线 Grok 发出危险指令 |
| R02 | Codex 新线程、续接、命令确认、重放、取消 | workspace-write，原生审批去重且不复用过期请求 | Tauri 适配器模拟通过 |
| R03 | Claude 普通、Bot 和独立评审 | 参数、设置隔离、输出、超时与恢复 | 适配器及钩子输入模拟通过 |
| R04 | OMP、PI | 独立测试环境、扩展加载、RPC 查询和模型前拦截 | 握手及模拟工具回放通过；真实 PI 重启续接跳过 |
| R05 | 33 个任务并发、低内存、取消与名额释放 | 健康内存可扩容，内存不足维持等待，释放后立即接纳 | 两种内存条件分别验证通过 |
| B01 | 安装版及便携版 | 7-Zip 完整性、SHA-256、前端哈希、Node 握手及 node-pty | 见交付记录 |
| B02 | 随包 Grok 包装器、Claude 钩子和 OMP/PI 扩展 | 各自拒绝四个已知误杀样例，允许一条 Git 状态查询 | 使用命令字符串及假执行器，无真实终止操作 |
| B03 | 真实模型审核 | 单独审核不含敏感内容的 git status --short 字符串 | Claude 未登录，Codex 新会话批准，未执行待审命令 |

## 执行记录

- 19 个后端测试文件共 266 项，265 项通过、1 项跳过。额外运行 Tauri 目录的 Codex、Claude、TrackedAgentRpc 三个测试文件，42 项均通过。合计 307 项通过、1 项跳过。
- 真实 PI 重启续接用例需要 AIO_TEST_LIVE_PI=1 和可用的模型配置。当前隔离 PI 配置未提供模型，仅做 RPC 和扩展验证。
- Node 24.15.0，npm 12.0.2。共享 typecheck、check、Tauri 前端类型检查、cargo fmt --check、git diff --check 通过。check 有既有警告。Tauri 独立后台类型检查仍有 11 条已知诊断，未计为通过。
- 初次扩容测试依赖机器实际可用内存，导致第 33 个请求等待超时。为正常扩容注入固定健康内存，并另外验证低内存阻塞。未修改生产调度阈值。
- 首次审核把 Claude 未登录误识别为最终拒绝。现已单独处理该错误。Codex 审核不加载用户配置和记忆，不开启子代理，并限制为只读。审核总预算 90 秒，单个候选 40 秒，CLI 超时 39 秒。实际 CLI 超时按拒绝处理。

## 复跑方式

在仓库根目录使用匹配的 Node 和 npm。以下命令可复跑本次后端矩阵。目录联接测试需具备本机创建联接的权限，只在测试临时目录内操作。

```powershell
node node_modules/vitest/vitest.mjs run tests/backend/aio-agent-safety.test.ts tests/backend/aio-agent-review tests/backend/coding-cli-adapters.test.ts tests/backend/aio-omp-headless-adapter.test.ts tests/backend/aio-grok-build tests/backend/claude-coding-stream-json.test.ts tests/backend/aio-bot-capacity-scheduling.test.ts tests/backend/aio-coding-bot-isolation.test.ts tests/backend/aio-headless-service.test.ts tests/backend/aio-pi tests/backend/aio-named-bot tests/backend/headless-start-requests.test.ts tests/backend/adaptive-capacity tests/backend/p41-admission.test.ts tests/backend/agent-worktrees tests/backend/project-approvals --maxWorkers 2 --testTimeout 90000
```

额外适配器测试需要单独指定 Vitest 的 include，主配置只发现 tests 目录。

```powershell
@'
import {startVitest} from 'vitest/node'
const paths=['research/tauri-spike/coding/codex.test.ts','research/tauri-spike/coding/claude.test.ts','research/tauri-spike/coding/tracked-agent-rpc.test.ts']
const result=await startVitest('test',paths,{config:false,include:paths,watch:false,maxWorkers:1,testTimeout:60000,cache:false})
await result.close()
'@ | node --input-type=module
```

## 尚未覆盖

命令检测无法隔离任意代码。未完成跨 Windows 用户、独立受限令牌、每任务私有进程句柄全链路、恶意程序对宿主访问、全部模型在线执行、长期资源耗尽和断电恢复的系统级验证。工作区限制、Job Object、工具钩子不等价，不能据此声称所有跨任务操作已被禁止。
## 正式版交付记录

2027-01-02，AIO 2.1.2 Windows x64，基线 13bbc872 加本次工作区修改。以 safety13bbc872 为准，前面的 guard 和 review 试用产物不含全部修订。

- 安装版 AIO_2.1.2_x64-safety13bbc872-setup.exe，SHA-256 为 6990d134f6dabb6d25430f4b21d3c3edc7e8c8c355bf37b04e9affc33ea2f039
- 便携版 AIO_2.1.2_x64-safety13bbc872-portable.exe，SHA-256 为 c50eb754a84e35968ba03796014dba404aa95d5219c2799966ee23d1a3f2dc66
- 两份制品完整性通过，解包检查 33 个前端资源、后台文件、Node 24.15.0 握手及 node-pty 通过。提取的 Grok 包装器、Claude 钩子及 OMP/PI 扩展经模拟回放均拦下四组风险输入并放行正常查询。没有实际终止用户进程。

## 2027-01-02 自动执行恢复补充验证

基线 d4adb489。使用模拟执行器和本地会话存储，不对真实应用发出危险指令。回归矩阵共 24 个测试文件，536 项通过，1 项需真实 PI 模型的测试跳过。随后在相同的 Grok 会话测试中补充三条断线重试断言并单独通过。

| 场景 | 预期行为 | 测试 |
|---|---|---|
| 搜索进程关键字、Git 日志、提交说明和测试文件名 | 仅对完整字面量命令消除误报，带管道、子命令或额外动作仍拦截 | aio-agent-safety |
| 单个工作区绝对路径文件清理 | 先验证归属再审核，执行前复查，越界不送审 | aio-agent-safety |
| Grok 单次拒绝、同操作反复拒绝 | 拒绝工具调用并返回原因，允许调整方案。第三次相同操作或第 32 个不同被拒操作终止当前回合 | aio-grok-build-session |
| SDK 建连与运行失败 | 启用原生传输恢复。建连失败或已读完事件、原生记录与运行状态都确认失败且未看到副作用时，最多再试一次 | aio-grok-build-session |
| Worker 断连 | 有原生会话 ID 与运行 ID 时单独查询已完成回执。缺失、未完成、模型不符均不自动重发 | aio-grok-build-client、aio-grok-build-session |
| 长时间编译或测试 | 有活动工具时静默上限为 30 分钟，收到工具输出时低频刷新；工具完成后恢复 10 分钟 | aio-bot-named-task-progress |
| 启动回执丢失 | 只重试读取，不重发启动。请求 ID 与任务 ID 映射保留 120 秒，至多 10000 条，不缓存消息正文 | headless-start-requests |
| 最终事件丢失 | 静默窗口后按 job ID 对账，瞬时连接错误最多重读两次；不能确定结果时保留已显示内容 | headless-task |

本轮没有对真实线上 SDK 注入掉线，没有重放用户历史任务。没有为结果不确定的执行器自动改换模型或重发写入。未验证的工作树、缺失凭据、资金或时间预算用尽、已撤回授权、无法确定是否完成的副作用仍会停止自动派发。工具空闲判断基于明确活动和输出，没有用全机 CPU 忙碌代替任务进度。未持久化的运行 ID 无法跨整个 AIO 进程重启恢复。
