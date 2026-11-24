# Windows 编码 CLI 插件测试与版本对照

基线为开发前的 `c8be068`，对照对象为本工作区的插件实现。测试使用临时项目和独立应用配置。浏览器验收运行实际构建的 React 页面，通过测试桥替代原生 IPC。桌面回归另外运行真实的 Electron 进程和 PTY。

## 用户行为对照

| 场景 | 原版 | 插件版 | 验证方式 |
| --- | --- | --- | --- |
| 零插件 | 菜单固定列出 OMP、Claude Code、Codex | 显示插件管理入口 | 同一浏览器与项目夹具 |
| 单插件 | 菜单包含三个名称 | 分别只启用 OMP、Claude Code、Codex 时，各只显示一个名称 | 同一浏览器与项目夹具 |
| 安装、启用、禁用 | 缺少独立生命周期操作 | 安装并启用 Claude Code 后出现；禁用最后一个可用插件后回到管理入口 | 管理界面操作 |
| 项目切换 | 已打开项目位置固定 | 已打开项目位置固定 | 浏览器验证 |
| Electron 项目隔离、会话正文按需加载、同项目 9 个终端 | 3 项通过 | 3 项通过 | 两份源码各自构建，运行相同 Playwright 用例 |

## 复现入口

- `node research/tauri-spike/verify-coding.mjs` 运行原生协议适配器和会话服务测试。默认模式使用模拟子进程。
- `node research/tauri-spike/verify-cli-plugin-ui.mjs` 测试已构建的工作台界面。对照旧版时传入 `--baseline` 和 `--dist=<原版构建目录>`。
- `node research/tauri-spike/verify-cli-plugins.mjs` 对已编译 sidecar 执行插件生命周期、任务执行、事件、续接和取消测试。
- `npm test` 运行仓库默认的 Vitest 套件。Windows 原生验证入口位于 [verify-windows.ps1](verify-windows.ps1)。

验证不使用付费模型账号。协议夹具和本地进程验证运行时行为，真实供应商模型响应属于独立的联网验收。

## 协议、持久化与发布物

| 测试对象 | 已验证行为 |
| --- | --- |
| 安装状态 | 写入各自的清单包，重启后读取启用状态。拒绝未知插件、无效操作和异常清单。验证并发安装/卸载、持久化失败回滚和重新安装修复。 |
| 首次启动与升级 | 生产模式新配置默认零插件，仍能添加 Git 项目并查询仓库状态。旧配置首次升级迁移已检测到的 CLI，用户随后卸载的插件在下次启动时继续保持卸载。 |
| 左栏与恢复 | 禁用或卸载 CLI 后，退出并重开 sidecar，历史条目及其 ID 保留。重装后仍能找到原条目，明确恢复并关闭后才消费休眠记录。项目移除时清理其记录。 |
| 零终端标签的任务 | 三个 provider 均用模拟运行器核对了多段输出、最终文本、取消、重复取消和冷启动续接。拒绝跨项目及跨 provider 续接。前端还验证了早于启动应答的完成事件和不同任务之间的事件隔离。 |
| 已安装的厂商 CLI | 本机 Claude Code 2.1.302 的 stream-json 控制握手和 Codex 0.172.0 的 app-server 初始化握手通过。Windows 原生验证器通过 OMP RPC v2 握手和状态读取。均未提交模型提示词。 |
| Windows 桌面与发布包 | WebView2、资源管理器打开目录、拖放目录、PTY、终端焦点和快捷键、三个 CLI 的终端路由及子进程回收检查通过。最终便携 EXE 经完整性校验，使用其实际内置 Node 和 sidecar 再次通过插件集成验证。 |

两版独立 sidecar 在完成一轮代理终端创建和关闭后都出现了优雅退出超时，测试需要终止进程。原生应用验证另外确认其退出清理后无遗留的随包 Node 或 OMP 进程。

旧版便携包的 SHA-256 为 `FDA1911A1A78D339116C1F3E2AE652938AB6945ED2F2FFDFC594DB21DFDC7C3D`。新版便携包的 SHA-256 为 `34DAEB9735C042B0D3E041EE3ABF32A5ECFC68BB590BD526E927B9279974BD03`，大小为 26,196,735 字节。用 `node research/tauri-spike/verify-cli-plugin-baseline.mjs [旧版便携包路径]` 可对比实际 sidecar。

## 全量 Vitest 逐项对照

两版均使用 Windows、Node 24.15.0、同一锁文件依赖和 4 个 worker。按测试文件相对路径及用例全名匹配。测试期间曾出现意外的依赖改写；已按锁文件恢复并核对 663 个包的版本，以下结果只取修复后的两次完整运行。

| 版本 | 文件数 | 用例总数 | 通过 | 失败 | 跳过 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 原版 `c8be068` | 138 | 1,355 | 1,191 | 163 | 1 |
| 最终插件版 | 142 | 1,380 | 1,217 | 162 | 1 |

原有 1,355 个用例全部保留，原版通过而新版失败的用例为 0。新增 25 项全部通过，覆盖注册表 10 项、无头服务 5 项、任务句柄 3 项、休眠恢复记录 4 项、菜单及管理界面 2 项、左栏恢复 1 项。两版共有一项测试从失败变为通过，位于 `backend/security.test.ts` 的推断项目 Git 授权场景。这一变化只记录观测结果。

两版各有 26 个测试文件失败，文件集合相同。共同问题包括 Windows 下部分测试辅助程序启动失败、文件权限与目录同步断言，以及两个未能加载用例的套件（`release-scripts.test.ts` 和 `security-policy-documentation.test.ts`）。全量套件仍未全绿。

本机证据包括[原版 Vitest JSON](../../.omx/baselines/c8be068/.baseline-vitest-final.json)、[最终新版 Vitest JSON](../../test-results/cli-plugin-full-final.json) 和 [Windows 原生验证报告](src-tauri/target/verification/197d874294a44698855c99ac1b75b62a/verification.json)。最终便携包使用其中实际随包的 Node 与 sidecar 另外复验了休眠恢复和所有插件的无头生命周期。
