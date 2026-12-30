---
name: project-release
description: 在 AIO 仓库执行项目 Bot 阶段联调、Windows Tauri 验证和本地交付。仅供 AIO 开发使用，普通项目发布或查询进度时不触发。
---

从仓库根目录读取 AGENTS.md、docs/plans/project-bot-plan.md、docs/tauri-spike 下的 README.md、windows-packaging.md 和 docs/project-bot 两份模块文档。缺少本地文档时查找本机 AIO 的 docs 归档。核实当前授权分支、源码提交及未提交差异、版本、工具链、既有交付物和可回退版本。只检查时不发布。缺少前置能力时列出阻塞，继续可独立完成的检查。

从仓库根目录运行 `node .codex/skills/project-release/scripts/progress.mjs`，读取 JSON 的 completed、total 和 next。next 为空仍需验证远端已包含交付提交。对试用和正式交付目录分别运行 `node .codex/skills/project-release/scripts/verify-delivery.mjs "<清单路径>"`，校验 AIO x64 安装版与便携版的版本、标签和 SHA-256。脚本失败时停止对应步骤并报告错误。校验通过仅说明文件与清单一致，仍需下述解包与运行验证。

按打包手册准备已校验的 Node 和 PTY。源码就绪后用 package-windows.ps1 -Trial 生成试用包，核对并直接交付至 D:\Github\Ancoder\AIO\release，立即通知用户。避免覆盖既有文件，必要时使用 -DeliveryTag。记录对应源码，后续修复影响产物时重建。

在隔离测试项目中演练未指定执行者的创建、调度、改派、关闭与恢复，以及前端 Bot 和接口 Agent 协作、一成一败、重启后原会话续问。核对回执、隔离与防重发证据，区分模拟和真实执行。运行 npm test 全量回归、npm run typecheck、npm run check、git diff --check。按 README 使用 verify-windows.ps1 和已核实的 NodeSha256、OmpModel 执行 Windows WebView2 冒烟。缺少凭证、授权或环境时明确未验证范围。

对试用和正式安装版、便携版分别运行 7z t 和 SHA-256 清单比对。按手册解包验证前端资源、随包服务、Node 握手和 PTY。任一必验项失败或缺失时停止正式发布，保留证据。全部通过后从相同已验证源码重新打包正式版，复验并交付。报告版本、提交、链接、校验值、测试结果和恢复到上个已验证版本的方法。只清理本轮临时输出。推送、外部发布和执行回退需要对应授权。
