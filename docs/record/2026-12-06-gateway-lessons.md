# LLM 网关接入：要点、经验、教训

日期：2026-12-06

## 最终要点

### 用户只需三个字段

服务商页的“快速添加”只要求：

- API URL
- 模型 ID
- API Key

AIO 自动完成：

- 生成 provider id、名称、模型列表
- 创建路由
- 保存密钥
- 重启网关
- 接入 OMP 和 Claude Code

### 一个上游同时服务两种协议

- OMP 使用 OpenAI Chat。
- Claude Code 使用 Anthropic Messages。
- 已知厂商（Aliyun、DeepSeek）由 AIO 自动派生另一种协议的端点。
- 同一个 provider、同一个 route 同时服务两种客户端。
- 不做请求体格式转换，直接请求厂商对应的原生端点。

### 厂商地址保持原样

Aliyun 正确地址：

```text
https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic
```

网关内部自动请求 `/v1/messages`。不需要用户手动补 `/v1`；已带 `/v1` 的旧配置也兼容。

### Claude Code 兼容

- 接受 Claude Code 的 `/v1/messages?beta=true`。
- 移除上游已解压响应上的 `content-encoding`。
- Bot 的 `--settings` 不再覆盖全局网关 `env`：
  - 合并全局 env
  - 保持 `hooks: {}`
  - 使用 0600 临时文件，子进程退出后删除。

### 启动与端口

- AIO 打开时自动启动已配置的网关。
- 默认端口 0，自动选择空闲端口。
- 固定端口被占用时自动切换。
- 网关重启换端口后，自动刷新 OMP/Claude 配置。
- Windows Tauri 的 `\\?\` 扩展路径在启动 Node 前移除。

## 经验

1. **用真实客户端验证，不只 curl**
   - Claude Code 会自动追加 `?beta=true`。
   - 只有跑真实 `claude` CLI 才暴露这个 404。

2. **区分客户端协议与上游协议**
   - 网关同时开放 OpenAI 和 Anthropic 入口，不等于会自动转换格式。
   - 一个上游 provider 只能服务其端点支持的方言。

3. **优先改实现，不要让用户理解内部约定**
   - 曾错误要求用户给厂商 URL 补 `/v1`。
   - 正确做法是网关按厂商语义自动构造 `/v1/messages`。

4. **自动刷新必须覆盖所有启动路径**
   - 自动启动、手动启动、重启都要刷新 Agent 配置。
   - 端口 0 时尤其重要，否则 Agent 会指向旧端口。

5. **先测量再判断性能**
   - 实测网关本地转发只增加几十毫秒。
   - 直连与经网关的 Claude CLI 总耗时接近，模型推理和上下文占主导。

6. **清理要区分构建产物与已跟踪文件**
   - target、workbench-dist、sidecar 生成文件可以删。
   - 已跟踪的日志文件不能直接删；误删后应从 Git 恢复。

## 教训

- 不要把 provider id、driver、apiKeyEnv、双路由这些内部概念暴露给普通用户。
- 不要让用户为同一个厂商建两个 provider 才能同时支持 OMP 和 Claude。
- 不要假设所有 Anthropic 兼容地址都以 `/v1` 结尾。
- 不要拒绝所有带查询参数的请求；Claude Code 的 `beta=true` 是正常请求。
- 不要在解压响应正文后继续转发 `content-encoding: gzip`。
- 不要只改 Agent 全局配置而不重启或刷新会话。
- 不要根据 UI 的“模型不存在”直接判断模型问题；先看 HTTP 层真实状态。
- 不要在磁盘紧张时让打包继续；先清理旧安装包和构建目录。
- 清理后要确认 release 中的最终安装包和 SHA-256 仍然完整。

## 验证与交付

- AIO 测试：36 个通过。
- Claude Code 测试：13 个通过。
- AIO-SDK 网关 HTTP 测试：12 个通过。
- AIO-SDK Anthropic provider 测试：8 个通过。
- 单 provider 同时请求 Anthropic / OpenAI：均返回 200。
- 真实 Claude Code 经网关返回正常文本。
- 安装包、便携版、SHA-256：通过。
- 最终 Trial：`agent-routing-fix12`。

## 提交

- AIO：
  - `cf36d765 feat: add a three-field provider setup`
  - `761a0a9f fix: require a matching provider dialect for agents`
  - `edd18ad0 fix: pass gateway settings to Claude Code bots`
  - `4c44e177 fix: append /v1 to Anthropic-compatible endpoints`
  - 更早：`2707461b`、`3e7890d5`、`2a313409`、`fd3c8339`
- AIO-SDK：
  - `387525cb feat: serve OpenAI and Anthropic from one upstream`
  - `3a4bdb12 fix: accept Claude Code beta queries and strip stale encodings`
  - `132d0ce9 fix: accept vendor Claude base URLs`
  - `786d4a41 fix: include upstream error details in gateway responses`

## 当前限制

- 只有已知厂商能自动派生双协议端点；任意自定义厂商如果只提供一个协议，只能服务对应客户端。
- 模型推理速度由上游决定，网关不缓存模型输出。
- 修改 Agent 配置后，已打开的会话仍需重启。
- 当前 DeepSeek key 余额不足，Aliyun key 正常。
