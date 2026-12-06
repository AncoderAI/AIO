# Agent 接入与网关修复记录

日期：2026-12-06

## 目标

把 Magpie 风格的 LLM 网关、路由配置接入 AIO，并让 OMP、Claude Code 通过该网关请求模型。

## 修改要点

### 1. Agent 配置改写

- 新增 `research/tauri-spike/gateway-agent-config.ts`。
- Claude Code：改写 `CLAUDE_CONFIG_DIR/settings.json`（默认 `~/.claude/settings.json`）。
  - `ANTHROPIC_BASE_URL`
  - `ANTHROPIC_AUTH_TOKEN`
  - `model`、Opus/Sonnet/Haiku/Fable、子代理模型变量
- OMP：改写 `~/.omp/agent/models.yml` 与 `config.yml`。
  - 新增 `providers.magpie`
  - `modelRoles` 指向 `magpie/<路由>`
  - `enabledModels` 加入 `magpie/**`
- 原值保存到 `gateway-agent-wiring.json`，断开时恢复。
- 网关 token 持久化，避免重启后 Agent 配置失效。

### 2. 默认端口与动态端口

- 默认端口改为 `0`，由系统自动选择空闲端口。
- Agent 接入直接使用当前实际监听地址，不要求固定端口。
- 网关重启更换端口后，自动刷新已接入的 OMP/Claude Code 配置。
- 手动指定固定端口但被占用时，自动改用下一个空闲端口。
- 状态栏显示端口回退提示。

### 3. 修复 Windows 扩展路径启动失败

- Tauri 传给 sidecar 的资源路径带 `\\?\` 前缀。
- Node 24 不能直接执行该前缀下的入口脚本，会报：
  `EISDIR: illegal operation on a directory, lstat 'C:'`
- 启动网关前统一去掉 `\\?\` / `\\?\UNC\`，并规范化 app data 与资源根路径。

### 4. DeepSeek Anthropic 端点修正

- Anthropic 兼容上游直接接受云厂商给的 Claude Base URL，例如：
  `https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic`
- 网关自动构造 `/v1/messages`；已带 `/v1` 的地址也不会重复添加。
- DeepSeek 的 Anthropic Base URL 使用 `https://api.deepseek.com/anthropic`。
- 配置迁移按驱动自动修正：
  - `anthropic-compatible`：`/`、`/v1` → `/anthropic`
  - `openai-compatible`：`/anthropic` → `/v1`
- 新增 `DeepSeek (Anthropic)` 预设。

### 5. 上游错误正文

- 网关 HTTP 错误现在附带上游 JSON 的 `error.message`。
- 例如余额不足显示为：
  `HTTP 402: Insufficient Balance`
- 不再只显示 HTTP 状态或让 Claude Code 误报“模型不存在”。

### 6. 自定义供应商模型 ID

- 服务商编辑器的模型列表改为可增删的输入行。
- 支持手工输入任意数量、任意 ID 的模型。
- 不再依赖“获取模型”接口；探测失败也可以手工填写。
- 选择“自定义供应商”时清空预设模型，避免把预设 ID 误当成自定义值。
- API 密钥环境变量不是必填项：可填环境变量名、直接填 API key，或两者都留空（无鉴权服务）。

### 7. AIO 启动自动启动网关

- 每次打开 AIO 时自动启动已配置的网关。
- 没有 provider 或路由时保持关闭，不报错、不阻塞启动。
- smoke 模式不自动启动。
- 启动失败只写诊断日志，不阻塞 workbench；界面显示失败状态。
- 启动成功后自动刷新已接入的 OMP/Claude Code 配置。

### 8. Claude Code `?beta=true` 查询

- Claude Code 请求 `/v1/messages?beta=true`，旧网关把任何查询都当作 404。
- 网关现在接受 `?beta=true`，其余查询仍拒绝。
- 同时移除上游已解压响应上的 `content-encoding`，避免下游重复解压失败。
- 实测 `claude -p --model aliyun` 经网关返回正常文本。

### 9. Claude Code Bot 的网关环境

- AIO 的 Claude Code Bot 原本用 `--settings '{"hooks":{}}'`，会覆盖 `~/.claude/settings.json` 中的网关 `env`。
- 现在 Bot 启动时把全局 `env` 合并到私有临时 settings 文件，同时保持 `hooks: {}`。
- 临时文件权限 0600，子进程关闭后删除。
- 这样 AIO Bot 使用 `--model <路由>` 时也会走网关，而不是直连 Anthropic。

### 10. OMP 与 Anthropic 路由的方言限制

- OMP 使用 OpenAI Chat 方言，Claude Code 使用 Anthropic Messages 方言。
- 一个上游 provider 只能服务其驱动对应的方言；把 OMP 指向 Anthropic 上游会返回 502。
- 新增 `Alibaba Token Plan (OpenAI)` 预设，Base URL 为 `.../compatible-mode/v1`。
- Agent 接入时校验路由是否包含对应方言的 provider；不匹配会直接提示，而不是运行时 502。
- 同一个 Aliyun 账号可配置两个 provider 和两个路由：OMP 用 OpenAI 路由，Claude 用 Anthropic 路由。

### 11. 三字段快速添加

- 服务商页新增快速添加，只要求：API URL、模型 ID、API Key。
- AIO 自动生成 provider id、名称、模型列表和路由。
- 已知厂商自动补齐另一协议端点：例如 Aliyun 的 Anthropic 地址会自动派生 OpenAI 地址。
- 一个 provider/route 同时服务 OMP（OpenAI Chat）和 Claude Code（Anthropic Messages）。
- 保存后自动重启网关，并自动接入 OMP 与 Claude Code。
- 删除“必须建两个 provider/route”的要求。

### 12. 设置面板

- 新增 **Agent 接入** 页签。
- 可选择 OMP/Claude Code 的路由、接入、更新、断开。
- 端口 0 时显示自动端口说明。
- 网关运行中才允许接入。
- Agent 配置写入后需要重启对应的 Agent 会话。

## 主要文件

- `research/tauri-spike/gateway-service.ts`
- `research/tauri-spike/gateway-agent-config.ts`
- `research/tauri-spike/workbench-service.ts`
- `src/pages/settings/GatewayAgents.tsx`
- `src/pages/settings/GatewaySettings.tsx`
- `src/lib/gateway-presets.ts`
- `src/types/api.ts`
- `src/lib/i18n.tsx`
- `tests/backend/gateway-agent-config.test.ts`
- `tests/backend/llm-gateway-service.test.ts`
- `tests/frontend/gateway-settings.test.tsx`
- AIO-SDK `plugins/gateway/src/http.js`

## 验证

- `npm run typecheck`：通过。
- 网关 / Agent 配置 / 设置页测试：28 个用例通过。
- AIO-SDK 网关 HTTP 测试：11 个用例通过。
- 扩展路径资源根启动网关：通过。
- 固定端口占用自动切换：通过。
- 端口 0 接入与重启自动刷新：通过。
- DeepSeek 修正后的 Anthropic 路由：实测返回 402 余额不足，错误正文正确。
- Windows Trial 安装包 / 便携版 7z 完整性：通过。
- 前端资源校验：27 个资源通过。
- SHA-256：通过。

## 发布

- 最终 Trial：`agent-routing-fix4`
  - `release/AIO_2.0.13_x64-agent-routing-fix4-trial-setup.exe`
  - `release/AIO_2.0.13_x64-agent-routing-fix4-trial-portable.exe`
  - `release/SHA256SUMS-agent-routing-fix4-trial.txt`
- AIO 提交：
  - `2707461b feat: route OMP and Claude Code through the gateway`
  - `3e7890d5 fix: start the gateway from Tauri's extended path`
  - `2a313409 feat: route agents through an automatic gateway port`
  - `fd3c8339 fix: migrate DeepSeek to the Anthropic endpoint`
- AIO-SDK 提交：
  - `786d4a41 fix: include upstream error details in gateway responses`

## 已知限制

- 只有点击 **Agent 接入** 并重启对应会话后，OMP/Claude Code 才会走网关。
- 网关停止不会影响仍直连其他供应商的 Agent 会话。
- AIO 中显式选择模型会通过 `--model` 覆盖 OMP 的 `modelRoles`，此时不会走网关默认路由。
- 当前 DeepSeek key 余额不足；需要充值或改用其他供应商。