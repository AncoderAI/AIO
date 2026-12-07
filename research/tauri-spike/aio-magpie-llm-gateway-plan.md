# AIO × Magpie：LLM 网关与路由集成方案

- 日期：2026-12-06
- 版本：v2（三轮评审后）
- 状态：Phase 1 已实现；类型检查、聚焦测试与界面截图验证通过
- 目标仓库：`D:/Github/Ancoder/AIO`
- 参考仓库：`E:/github/多合一/magpie`
- 文档位置：`research/tauri-spike/aio-magpie-llm-gateway-plan.md`

## 1. 背景与目标

把 Magpie 的本地 LLM 网关与路由能力做进 AIO，并在 AIO 设置面板中提供可用的管理 GUI。

Magpie 的核心组成：

| 模块 | Magpie 位置 | 关键能力 |
| --- | --- | --- |
| 网关 | `internal/gateway` | 本地 HTTP 网关，兼容 OpenAI Chat/Responses、Anthropic Messages、Gemini；流式、工具调用、reasoning 转换 |
| 路由 | `internal/routes` | 路由组、多候选、失败切换、会话粘滞、配额/权重/速度/价格策略 |
| 服务商 | `internal/provider` | API Key、订阅账号、模型列表、配额窗口 |
| 预置目录 | `internal/catalog/bundled/api.json.gz` | 235 个服务商条目与模型目录 |
| GUI | `internal/gui/assets` | Providers、Routing、Requests、Settings 页面 |

Magpie 用户可见路由策略：

- `smart`：默认，按配额续期时间选择。
- `order`：按列表顺序故障转移。
- `rotate`：轮询。
- `usage`：最少使用优先。
- `pace`：按每周剩余额度/续期时间。
- `weight`：加权分摊。
- `fast`/`fastest`/`speed`：最近首 token 延迟与输出速度。
- `cheap`：价格优先。
- 插件/内核另有 `free`、`drain`、`expiring`、`small-first` 等策略。

其中 `smart/usage/pace/fast/cheap` 依赖订阅账号、配额窗口、延迟与价格遥测。AIO 当前没有这套账号体系，不能在不具备数据的情况下伪造这些策略。

## 2. AIO 现状

工作区已有未提交的网关基础：

- `research/tauri-spike/gateway-service.ts`：启动/停止 `aio gateway`，读写配置与 trace。
- `src/pages/settings/GatewaySettings.tsx`：已有 Routing / Groups / Providers / Settings 四个页签，但 Providers 与 Groups 只读，配置只能编辑 JSON。
- `src/types/api.ts`：已有 `LlmGateway*` 类型。
- AIO-SDK 网关入口：OpenAI Chat、OpenAI Responses、Anthropic Messages 三种；没有 Gemini 入口。
- AIO-SDK 上游驱动：`openai-compatible`、`anthropic-compatible` 两种。
- AIO-SDK 路由策略：`order`、`rotate`。错误分类：401/403/429 换下一个候选；408/5xx 重试；其余 4xx 终止。
- 当前缺口：服务商 CRUD、Key 管理、路由组编辑、模型探测、预设目录、可用性检查。

### 2.1 AIO Phase 1 的协议边界

| 能力 | Magpie | AIO Phase 1 |
| --- | --- | --- |
| OpenAI Chat 入口 | 支持 | 支持 `/v1/chat/completions` |
| OpenAI Responses 入口 | 支持 | 支持 `/v1/responses` |
| Anthropic Messages 入口 | 支持 | 支持 `/v1/messages` |
| Gemini 原生入口 | 支持 | 不支持；Google 通过 OpenAI 兼容上游接入 |
| OpenAI 兼容上游 | 支持 | 支持 |
| Anthropic 兼容上游 | 支持 | 支持 |
| Gemini 原生上游 | 支持 | 不直接支持 |

> GUI 与接入引导不得暗示 AIO 支持 Gemini 原生入口。

## 3. 范围

### 3.1 Phase 1：本次做进 AIO

1. 服务商管理
   - 从 Magpie 的 MIT 许可目录提取精选预设：DeepSeek、OpenAI、Anthropic、Gemini（OpenAI 兼容）、OpenRouter、Kimi、Z.AI、Qwen、SiliconFlow、Groq、xAI、MiniMax、LM Studio 等。
   - 支持新增、编辑、删除。
   - 字段：ID、名称、Base URL、驱动、Key、Key 环境变量、模型列表。
   - 服务商 ID 创建后不可修改，避免破坏路由组引用。
2. Key 管理
   - Key 存入 `llm-gateway.json`；POSIX 使用 0600，Windows 依赖用户目录 ACL。
   - 保存与启动时编译成运行时配置，通过独立环境变量传给 SDK。
   - 支持 `apiKeyEnv` 引用外部环境变量；AIO 不负责设置该变量。
   - 同时填写 `apiKey` 与 `apiKeyEnv` 时，生成的环境变量优先，`apiKeyEnv` 仅作为未保存 Key 时的回退。
   - Key、`tokenEnv`、端口变更后提示需要重启。
3. 路由组
   - 创建、重命名、删除。
   - 成员增删与排序。
   - 跨服务商组合。
   - 自动失败切换。
   - 全局策略：`order`（顺序故障转移）与 `rotate`（轮询）。
   - 模板：永不卡住（首个模型依次后备）、均匀分担（共同模型轮转）；难题/便宜/计划/最快模板在缺少分类器、价格、套餐、延迟数据时明确禁用。
   - 自动创建路由组：两家及以上服务商共同提供的模型自动合并；支持排除服务商与命名模式。
   - 重命名组时同步更新 `routes` 键；组名必须唯一；删除服务商时清理所有引用；禁止删除组内最后一个成员。
4. 路由观测
   - 请求卡片、尝试链、结果与错误、成功率、切换次数。
   - 清空 trace。
   - trace 读取上限沿用现有实现：4 MiB、最多 500 条；仅在网关运行且面板可见时轮询。
5. 路由默认设置
   - 被限流时：保持原位 / 排到最后。
   - 迟迟不出字：一直等 / 30 秒 / 1 分钟 / 2 分钟。
   - 成员全都忙：关闭 / 1 / 2 / 4 分钟。
   - 这些默认值随运行时配置传给网关，由 SDK 路由层执行。
6. 模型探测
   - 调用服务商 `/models` 拉取模型列表并填入编辑器。
   - 超时 20 秒；失败时显示可读错误，手动输入始终可用。
   - 服务商模型列表为空时，仍允许直接输入任意模型 ID。
7. 接入引导
   - 一键复制 OpenAI、Responses、Anthropic 环境变量与网关地址。
8. Agent 接入
   - Claude Code：改写 `CLAUDE_CONFIG_DIR/settings.json`（否则 `~/.claude/settings.json`）的 `env.ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`、`model` 和 tier 变量。
   - OMP：改写 `~/.omp/agent/models.yml` 的 `providers.magpie` 与 `config.yml` 的 `modelRoles`/`enabledModels`。
   - 保存原值到 `gateway-agent-wiring.json`，断开时恢复；网关运行即可接入。
   - 端口固定为 3425；被占用时自动换用下一个空闲端口并写回配置，网关重启后自动刷新已接入的 Agent。
   - 网关 token 持久化，保证重启后 Agent 配置仍然有效。
9. 前置校验
   - 服务商 ID、URL 协议与凭据、Key 环境变量名、路由成员引用、空组、策略、端口。
   - 旧配置迁移：引用缺失服务商的候选被移除；空组给出明确提示，不静默写入运行时配置。

### 3.2 非目标（Phase 1 不做）

- Gemini 原生入口。
- 订阅账号登录、配额窗口、账号 rests/affinity。
- `smart/usage/pace/weight/fast/cheap` 策略（模板中明确禁用）。
- Masking、PII 脱敏。
- 自动改写各 Agent 的模型配置。

### 3.3 Phase 2：后续排期，需要扩展 AIO-SDK

- 每组独立策略。
- `weight` 加权路由。
- `fast/cheap` 需要延迟与价格表。
- `smart/usage/pace` 需要订阅账号与配额。
- 订阅登录、配额面板、Masking。

> Phase 1 不伪造无法真实工作的策略。

## 4. 架构

```mermaid
flowchart LR
  UI[GatewaySettings GUI] -->|saveConfig / start / trace| SVC[LlmGatewayService]
  SVC --> CFG[llm-gateway.json<br/>用户配置 + Key]
  SVC -->|编译| RUN[llm-gateway.runtime.json<br/>仅含 apiKeyEnv]
  SVC -->|spawn + 注入 Key| SDK[aio gateway]
  SDK -->|OpenAI / Anthropic / Responses| P[Providers]
  SDK --> TRACE[llm-gateway-trace.jsonl]
  TRACE -->|增量读取| UI
```

配置分两层：

- 用户配置 `llm-gateway.json`：包含服务商、模型、路由组、Key。
- 运行时配置 `llm-gateway.runtime.json`：去掉明文 Key，注入 `apiKeyEnv`，供 SDK 监听热重载。

Key 传递：

1. AIO 为每个配置了 Key 的服务商生成 `AIO_GATEWAY_KEY_<ID>`。
2. 启动 SDK 时把 Key 放入子进程环境变量。
3. 运行时配置只写环境变量名，不写 Key。
4. Key 变更无法热更新环境变量，因此标记 `restartRequired`。

### 4.1 热重载与重启矩阵

| 变更 | 运行中生效方式 |
| --- | --- |
| 服务商 Base URL、模型列表 | 写入运行时配置，SDK 监听热重载 |
| 路由组、成员、顺序 | 写入运行时配置，SDK 监听热重载 |
| 全局策略 | 写入运行时配置，SDK 监听热重载 |
| Key | 需要重启 SDK 进程 |
| `tokenEnv` | 需要重启 SDK 进程 |
| 端口 | 需要重启 SDK 进程 |

## 5. GUI 设计

### 5.1 Routing

- 网关状态、地址、启动/停止/重启。
- 请求汇总：总请求、成功、失败、切换次数。
- 请求卡片：组名、协议、结果、时间、每次尝试链。
- 清空 trace。
- 空状态展示已配置的路由组与成员。

### 5.2 Routing groups

- 顶部：路由模式（顺序故障转移 / 轮询）与“作用于所有路由组”的说明。
- 组卡片：名称、成员数、有效策略。
- 成员编辑：服务商下拉 + 模型输入（带候选）、上移/下移/删除。
- 新建组：名称 + 首个成员；禁止空组。
- 删除组二次确认。

### 5.3 Providers

- 预设选择器：自动填充名称、Base URL、驱动、默认模型。
- 编辑表单：ID（新建后可改、保存后锁定）、名称、Base URL、驱动、Key、Key 环境变量、模型多行。
- “探测模型”按钮。
- Key 状态：已保存 / 环境变量就绪 / 缺失 / 无需 Key。
- 删除服务商时自动清理路由组引用。

### 5.4 Settings

- 端口、`tokenEnv`。
- 配置文件、运行时配置、trace 路径。
- Token 显示/复制。
- 接入片段复制：

```text
OPENAI_BASE_URL=http://127.0.0.1:<port>/v1
OPENAI_API_KEY=<token>
ANTHROPIC_BASE_URL=http://127.0.0.1:<port>
ANTHROPIC_API_KEY=<token>
```

- 高级 JSON 编辑器保留。
- SDK 不可用时显示检测路径与 `AIO_SDK_CLI` / `AIO_SDK_ROOT` 设置提示。

## 6. 数据模型

```ts
interface LlmGatewayUpstream {
  id: string
  baseURL: string
  driver?: 'openai-compatible' | 'anthropic-compatible'
  label?: string
  apiKey?: string        // 仅存用户配置
  apiKeyEnv?: string     // 或引用环境变量
  models?: string[]
}

interface LlmGatewayCandidate {
  provider: string
  model: string
}

interface LlmGatewayConfig {
  tokenEnv?: string
  port?: number
  strategy?: 'order' | 'rotate'
  upstreams: LlmGatewayUpstream[]
  routes: Record<string, LlmGatewayCandidate[]>
}
```

运行时状态新增：

```ts
interface LlmGatewayStatus {
  // 现有字段...
  runtimeConfigPath: string
  sdkAvailable: boolean
  sdkPath?: string
}
```

## 7. 文件与实施步骤

| 阶段 | 内容 | 文件 |
| --- | --- | --- |
| A | 类型与配置 schema | `src/types/api.ts`、`research/tauri-spike/gateway-service.ts` |
| B | Key 注入、运行时配置、模型探测、清空 trace | `research/tauri-spike/gateway-service.ts`、`research/tauri-spike/workbench-service.ts` |
| C | 服务商预设目录 | 新增 `src/lib/gateway-presets.ts` |
| D | 服务商 GUI | 新增 `src/pages/settings/GatewayProviders.tsx` |
| E | 路由组 GUI | 新增 `src/pages/settings/GatewayGroups.tsx` |
| F | 观测、设置、接入片段 | `src/pages/settings/GatewaySettings.tsx`、新增 `src/pages/settings/GatewayConfigPanel.tsx` |
| G | 样式与中英文文案 | `src/styles/gateway-settings.css`、`src/lib/i18n.tsx` |
| H | 测试与验证 | 后端/前端测试、手动联调 |

当前状态：

- A/B 已完成：类型扩展、Key 编译、运行时配置、旧配置迁移、`probeModels`、`clearTrace`。
- C-G 已完成：预设目录、服务商编辑器、路由组模板与设置、观测/设置面板、中英文文案与样式。
- SDK 路由层新增 `groupDefaults`：限流排后、首事件超时、全员忙重试；70 个 SDK 网关/路由测试通过。
- 新增 Agent 接入：Claude Code settings.json 与 OMP config/models YAML 改写、备份/恢复、Agents 页签。
- 网关生成 token 现在写入配置；默认端口为 3425（固定），被占用时自动换用空闲端口。
- H 已完成聚焦测试：22 个后端/前端用例通过；完整 `npm run check` 仍受仓库既有 lint 诊断影响。

## 8. 验证计划

### 8.1 自动检查

```powershell
npm run typecheck
npm run check
node research/tauri-spike/prepare-workbench.mjs
npx vitest run tests/backend/llm-gateway-service.test.ts tests/frontend/gateway-settings.test.tsx
```

### 8.2 新增测试

后端：

- 配置校验：非法 URL、未知服务商、空组、非法端口、非法策略、重复 ID。
- 现有 `LlmGatewayStatus` 测试随新增 `runtimeConfigPath`、`sdkAvailable`、`sdkPath` 更新。
- 旧配置迁移：缺失服务商引用被移除，空组不被写入运行时配置。
- Key 注入：运行时配置不包含明文 Key，子进程环境变量包含 Key。
- `restartRequired`：运行中修改 Key、`tokenEnv`、端口；修改路由不触发。
- `probeModels`：本地假 HTTP 服务返回模型列表、超时、非 200。
- `clearTrace`：文件删除与不存在两种路径。

前端：

- 通过预设新增服务商并保存。
- 新建路由组、添加/排序/删除成员。
- 删除服务商后路由组引用被清理。
- Key 变更后显示重启提示。
- 空组、重复组名、非法端口显示错误。
- SDK 不可用时显示检测路径与设置提示。

### 8.3 手动联调

1. 添加两个服务商，其中一个指向本地假上游。
2. 创建路由组并启动网关。
3. 使用 `curl` 调用 `/v1/chat/completions`。
4. 让首候选返回 429，确认自动切换并显示 trace。
5. 修改 Key，确认提示重启。
6. 修改组顺序，确认热重载。
7. 关闭并重启 AIO，确认配置与路由组保留。

### 8.4 打包验证

- 按 `research/tauri-spike/windows-packaging.md` 打包。
- 试用包已发布：`AIO_2.0.13_x64-gateway-trial-setup.exe`、`AIO_2.0.13_x64-gateway-trial-portable.exe`、`SHA256SUMS-gateway-trial.txt`。
- 安装包已包含 `probe-sidecar/sdk/aio.mjs`；`7z t`、前端资源哈希检查、随包 Node + SDK 网关冒烟均通过。

## 9. 风险与待确认

1. AIO-SDK 随包问题
   - 已实现 `stage-gateway-sdk.mjs`：从 `AIO_SDK_CLI`、`AIO_SDK_ROOT` 或兄弟目录 `AIO-SDK` 复制 `apps/aio/dist/aio.mjs` 到 `sidecar/sdk/aio.mjs`。
   - `prepare-workbench.mjs` 会调用该脚本；`tauri.conf.json` 将该目录打包到 `probe-sidecar/sdk/`。
   - 打包机缺少 SDK 时只告警，装包后网关显示 SDK 未找到。
2. Key 存储
   - 当前方案为配置文件；POSIX 权限 0600，Windows 依赖用户目录 ACL。
   - 若要求系统凭据库，需要新增 Windows Credential Manager / macOS Keychain 抽象。
3. 路由策略范围
   - Phase 1 只做 `order`/`rotate`。
   - Magpie 的 `smart/usage/weight/fast/cheap` 不在本次实现，除非补齐账号与遥测。
4. 密钥暴露面
   - 渲染进程读取配置时会拿到 Key。
   - 如需更严格隔离，应改为 write-only Key 接口，配置读取只返回 `hasKey`。
5. 预设数据来源
   - 预设与模型 ID 取自 Magpie 的 MIT 许可目录；需要在 `NOTICE.md` 或预设文件头保留来源与许可说明。
6. Gemini 入口缺口
   - AIO Phase 1 不支持 Gemini 原生入口，Google 模型只能通过 OpenAI 兼容上游使用。

## 10. 验收标准

- 设置面板可完成服务商与路由组的全量 CRUD，无需编辑 JSON。
- Key 可通过 UI 保存并在网关启动时生效。
- 运行时配置不包含明文 Key。
- 网关启动后能看到实时路由 trace。
- 首候选失败时自动切换，并在 trace 中显示尝试链。
- 配置校验覆盖非法 URL、未知服务商、空组、非法端口与策略。
- Key、`tokenEnv`、端口变更后正确提示重启。
- 类型检查、Lint、相关 Vitest 全部通过。
- 打包版本能正确找到 SDK，或给出可操作的错误提示。

## 11. 三轮评审记录

### 第一轮：技术准确性

- 修正 Magpie 目录数量：200+ → 235。
- 明确 AIO-SDK 只有 OpenAI Chat、OpenAI Responses、Anthropic Messages 三种入口，不支持 Gemini 原生入口。
- 明确上游驱动只有 `openai-compatible` 和 `anthropic-compatible`。
- 修正 0600 权限在 Windows 上不生效的表述。
- 补充服务商 ID 不可变、组重命名同步、删除服务商清理引用。
- 补充 trace 4 MiB / 500 条上限。

### 第二轮：完整性与可执行性

- 增加非目标，避免“完整 GUI”的过度承诺。
- 增加热重载/重启矩阵。
- 增加旧配置迁移策略。
- 增加模型探测失败与手动输入兜底。
- 增加后端/前端测试清单。
- 增加预设数据许可与 `NOTICE.md` 归属要求。

### 第三轮：一致性与验收

- 统一路径、接口路径、环境变量示例。
- 明确全局 `order`/`rotate` 作用于所有路由组。
- 明确 `apiKeyEnv` 由用户环境提供，AIO 不负责设置。
- 补充 SDK 查找顺序与不可用提示。
- 验收标准增加“运行时配置不含明文 Key”和“变更后正确提示重启”。
- 增加 `prepare-workbench.mjs` 重建步骤，避免只改 TypeScript 而未更新随包 sidecar。
- 明确错误分类、Key 优先级、组名唯一性与模型自由输入。
- 实现 SDK CLI 随包：复制 `aio.mjs` 到 `sidecar/sdk/` 并加入 Tauri resources。