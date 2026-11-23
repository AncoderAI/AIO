# AIO 接入 Codex 和 Claude Code

会话工作区提供 OMP、Claude Code 和 Codex 三个明确选项。运行时选择适用于当前发送操作，每个会话固定为创建它的运行时。OMP 沿用现有会话工作流。其余 CLI 使用已安装的程序和原生登录，AIO 持久化本地会话标识、原生会话 ID 和界面记录。

| 参考产品 | Codex | Claude Code | 对 AIO 的启发 |
| --- | --- | --- | --- |
| Cindy | App Server，JSON-RPC 请求与线程分别关联，本地与远程使用可替换的 transport | Agent SDK 持有 Query、输入队列和原生 session | 将启动和事件解析留在 adapter，AIO 会话 ID 与原生 ID 分开。 |
| T3 Code | App Server，按 thread 创建、恢复和分叉 | Agent SDK，按 thread 选择 provider 和原生 session | 在会话工作区显式选择运行时，避免跨运行时恢复。 |
| Orca | 结构化模式用 App Server，终端模式沿用原生 TUI | SDK 结构化流和终端路径分开 | 结构化会话从协议读取文本与终态，终端保留用户直接接管价值。 |
| Paseo | daemon 持有 App Server 并关联请求、线程和回合 | daemon 管理 Agent SDK Query 与流 | AIO 的常驻 Node 服务负责运行状态，UI 切换时不销毁会话。 |

协议选用 Codex App Server 和 Claude Code CLI 的 headless 流式接口。延迟优化目标是在同一项目和会话内保留活跃进程。Claude 在同一输入流上发送后续消息；重启时用 `--resume` 恢复。Codex 保留已初始化的 App Server 和 thread；后续消息只需新建 turn。进程退出后的恢复分别使用两种 CLI 的原生 ID。交互式工具批准仍需单独设计。 [Codex App Server](https://developers.openai.com/codex/app-server/) · [Claude Code CLI](https://code.claude.com/docs/en/cli-reference) · [Claude Code headless](https://code.claude.com/docs/en/headless)

### 实现依据

- **Cindy，本地 `2c501339e3`。** `apps/host/src/agent/runtime.ts` 实例化独立的 Claude 与 Codex runtime。Codex 获得二进制、`CODEX_HOME`、审批策略与进程注册表。产品层的会话记录保存 `agentKind`，切换引擎时仍需分别维护原生会话。参见 `apps/host/src/agent/create-runtime-session.ts` 和 `apps/web/shim.js`。
- **T3 Code，本地 `630de36779`。** `packages/effect-codex-app-server/src/client.ts` 使用 ChildProcess、类型化协议和请求关联。Claude 的 `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` 使用 SDK Query。前端 `apps/web/src/components/chat/ComposerControlsBar.tsx` 把 `selectedProvider`、实例与模型交给 `ComposerModelPicker`。AIO 采用同一工作区内的明确运行时选项，并在切换时保留 OMP 编写中的消息。
- **Orca，本地 `beac2a35b57`。** 下载完成后复核了报告中的三个位置。Codex 的结构化启动参数使用 `app-server`。Claude 的连接文件导入 Agent SDK，回合恢复记录保留 `providerSessionId`。终端模式另有可接管的 CLI 路径。 [Codex 启动](https://github.com/stablyai/orca/blob/fa270235927e42a7c656daee7a8ed5d6e8e4c288/src/main/codex/structured/launch/codex-structured-launch-resolution.ts#L202) · [Claude SDK](https://github.com/stablyai/orca/blob/fa270235927e42a7c656daee7a8ed5d6e8e4c288/src/main/claude/claude-stream-json-connection.ts#L4) · [恢复记录](https://github.com/stablyai/orca/blob/fa270235927e42a7c656daee7a8ed5d6e8e4c288/src/main/claude/structured/turns/claude-structured-resume-point.ts#L75)
- **Paseo，本地 `182c1aa19`。** `packages/server/src/server/agent/providers/codex/app-server-startup.ts` 与 `app-server-transport.ts` 分开处理握手和走线，`providers/claude/agent.ts` 管理 SDK 流、会话及 `canUseTool`。ACP 由 `packages/plugin/src/server/acp.ts` 另行注册。AIO 首版保持同样的协议分工，通用 ACP 留待后续扩展。

## 实施与验收

1. 在现有 React 工作台加入选择框，并保留 OMP 的常用入口。两个新选项显示 CLI 可用状态和对应项目的会话。验证能切回 OMP，并且每个选择只调用对应的后端。
2. 新增两个 adapter 和统一 CLI 会话服务。在主 WebView 现有命令口注册状态、发送、列表和取消。按 AIO 已授权项目验证 cwd，同会话一次只运行一轮。首版默认只读。Codex 使用自身沙箱，Claude 使用受限的 CLI 工具集；界面如实显示能力范围。
3. 用本地协议夹具验证首轮、流式输出、按 ID 恢复、取消、工具请求拒绝、CLI 失败和非法项目。检查刷新或重启后，恢复仍使用同一原生 ID。真实 CLI 至少验证安装发现与协议能力，真实模型回合单独记录登录和服务可用性。
4. 构建 Windows Tauri 包，在解包后验证三选项、项目条件、窗口与现有 OMP 冒烟检查。记录自动验证结果和下一阶段的写入、审批及平台验收范围。

## 复验入口

### Claude 接入的取舍

| 产品 | 任务输入、子进程与回复 | 优点和代价 |
| --- | --- | --- |
| Cindy | 本地 `sdkQuery(queryArgs)` 接收异步输入队列，指定 CLI 路径和 `includePartialMessages`；需要观测进程时才注入 `spawnClaudeCodeProcess`。可以按原生 ID、消息位置恢复或分叉。 | 同一会话可承接后续输入，宿主可跟踪工具批准、进程和恢复点。不同执行主机和重建 Query 会增加状态管理工作。 |
| T3 Code | ClaudeAdapter 将每个线程的用户消息放入队列，转换成异步输入流交给 SDK `query()`，并注入进程启动回调。适配器管理 SDK 消息和运行中的 Query。 | 对话与线程设置、工具和权限共用生命周期，交互丰富。需要协调队列、中断、原生 session 和失效后的恢复。 |
| Orca | 结构化窗口的 `openClaudeStreamJsonConnection` 调用 SDK `query({prompt: inbox.messages, options})`，注入可执行文件、环境、受管子进程和工具批准回调。另提供原生终端入口。 | 结构化界面可以订阅回复，终端可供用户直接操作。维持两条入口和各自的恢复点需要额外的测试。 |
| Paseo | daemon 的 `claudeQuery` 包装 SDK Query，传入 `input.iterable`，保存子进程句柄。新会话给 `sessionId`，恢复给 `resume`，同时开启部分消息、权限回调和文件检查点。 | 关闭或更换前端后 daemon 仍可持有会话，适合多端接入。要维护 daemon、权限转发以及客户端重连。 |
| AIO | Node 服务直接与已安装 CLI 的 stdin/stdout 通信。Claude 的 `stream-json` 帧提供文本增量和会话 ID，Codex 通过 App Server 提供线程和回合。 | 复用当前进程可节省下一轮的启动与重连。AIO 自行维护分帧、进程关闭、会话恢复和权限策略；SDK 中的交互式审批、rewind 等功能需单独接入。 |

这些是实现上的成本比较。模型、网络、上下文长度、工具执行以及宿主钩子都会影响首次可见文字时间；比较速度须在同一账号、模型、项目和输入下实测。单次委派中的 `persistSession: false` 适合临时任务。需要跨进程续聊的会话须保留 CLI 原生历史和对应 ID。

- `node research/tauri-spike/verify-coding.mjs` 运行会话持久化、协议夹具和前端选择框测试。Windows 打包验证在构建前执行同一组测试，解包后用 WebView 检查三个选项、默认 OMP 及桌面桥接。
- `node research/tauri-spike/verify-coding.mjs --live <Codex 绝对路径> <Claude 绝对路径>` 使用临时空目录和本机 CLI 登录，验证首轮和按原生 ID 恢复。可以用 `-` 跳过单路测试。
- 下一阶段用实际授权交互验证 Codex 的 server request 和 Claude SDK 的工具回调，再启用工作区写入模式。跨工作区、账号切换和多平台验收各自保留独立的测试场景。

## 本机验证结果

- 离线回归覆盖同一进程的连续两轮、进程失效后的原生会话恢复、跨运行时恢复拒绝、长回复与历史保存、流式增量去重与补齐、选项切换、原生退出状态及取消时的子进程回收。
- Windows x64 NSIS 验证通过。解包运行确认三个选项存在、OMP 默认选中，现有 OMP RPC v2 和原型 PTY 冒烟检查通过。
- 实机 Codex 0.171.0 已从已打包 WebView 收到真实回复。独立协议探针观测到回合已接受后多次重连，接着收到 `item/agentMessage/delta` 与成功终态。AIO 展示连接、等待和重连状态。
- 实机 Claude Code 2.1.302 的默认启动可识别当前登录。只加 `--restricted` 会忽略用户设置；现在在受限模式下把用户的设置路径显式交给 CLI 读取。本机首轮与 `--resume` 续聊均通过。安装探测只确认可执行文件存在。

### Windows 安装包两轮实测

测试从解包的 AIO 工作台选择 CLI 并点击发送。第一轮要求返回包含随机标记的八行文字，第二轮只说明如何改写上一轮，保留原生会话。两轮均检查 WebView 在结束前出现了部分正文，并核对界面最终文本与保存的完整历史。安装包 SHA-256 为 `A550CE811E40928AA1C53C8F2384926B02709D6D75D991E2B5F10AAE514B641F`。

| 本机样本 | 新会话点击至首段可见 | 同会话第二次点击至首段可见 |
| --- | ---: | ---: |
| Claude Code 2.1.302 | 4.720 秒 | 1.175 秒 |
| Codex 0.171.0 | 127.245 秒 | 4.520 秒 |

每路各测一组。这个数据包含 CLI、网络、模型和渲染耗时，不能单独归因于进程复用。两套适配器的协议测试另行验证了热回合复用进程。当前环境下，Codex 首轮仍可能有明显等待。
