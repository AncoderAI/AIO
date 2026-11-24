# AIO 编码 CLI 插件开发计划

本计划对应[已确定的设计](coding-cli-plugin-design.md)，目标平台为交付给用户的 AIO Windows Tauri 工作台。

| 工作项 | 交付与验证 |
| --- | --- |
| 插件包和注册表 | 为 OMP、Claude Code、Codex 提供独立清单，验证接口版本、检测可执行文件，持久化安装及启用状态。验证并发修改、重启、禁用、卸载和缺失 CLI。 |
| 四个入口 | 下拉菜单与历史恢复使用注册表。终端和无头任务在宿主再次检查插件与项目权限。验证零插件和单插件启动，以及禁用插件后仍能看到旧恢复记录。 |
| 无头调用 | 复用各自的原生通信协议。统一提交、观察、查询、取消和续接。验证增量输出、错误、取消、跨项目访问与重启续接。 |
| 发布 | 运行 TypeScript、静态检查、单元和组件测试，用隔离配置运行 sidecar 集成测试，再构建并校验 Windows 安装包与便携版。 |

自动化测试使用本地模拟进程或适配器，避免依赖账号、模型配额及网络响应。

## 使用入口

在 AIO 的「能力」或设置的智能体页面管理官方 CLI 插件。安装插件后，AIO 检查本机的厂商 CLI。Claude Code 和 Codex 可通过 PATH 或分别通过 `AIO_CLAUDE_BINARY`、`AIO_CODEX_BINARY` 指定可执行文件。安装插件本身不需要供应商账号。实际调用沿用 CLI 自己的登录和授权。

全新配置从零个已安装插件开始。已有 AIO 配置首次升级时，将本机检测到的旧版 CLI 迁移为已安装、已启用。后续启动读取用户选择，包括禁用和卸载。宿主校验用户数据目录内的 `coding-cli-plugins/<id>/manifest.json`，清单缺失或内容异常时可在管理页重新安装。

工作台中的调用方可以用以下接口提交无头任务。将示例中的插件 ID 换成已就绪的 `claude`、`codex` 或 `omp`。回调收到的是该任务的累计文本快照。

```ts
const [project] = await window.prime.projects.listInitial!('omp', true)
const task = await window.prime.headless!.run({
  pluginId: 'codex',
  projectId: project.id,
  cwd: project.primaryFolder,
  prompt: '列出项目的测试入口。',
}, (job) => console.log(job.text))

const outcome = await task.result
```

任务运行期间调用 `await task.cancel()` 即可请求取消。终态为 `completed`、`failed` 或 `cancelled`。保存 `outcome.resume`，下一次在同一项目、工作目录和插件下将它作为 `resume` 提交。恢复值由宿主解释，调用方将它视为不透明字符串。需要分开提交和查询时可使用 `headless.start`、`headless.get`、`headless.cancel` 和 `headless.onEvent`。
