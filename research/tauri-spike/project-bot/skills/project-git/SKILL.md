---
name: project-git
description: 需要从项目任务追踪工作树、分支、改动、拉取请求、审查或 CI 状态时使用。
---

# Git、Worktree、Diff、PR 与 CI 管理

从项目工作树清单定位已授权目录。用 git status --short --branch、git diff --stat、git diff --cached --stat 和目标基线差异区分未提交改动与分支成果。按仓库、分支、提交标识关联可用的 PR 和 CI 工具。

逐项列出改动、冲突、失败检查和可核验证据。旧提交的成功检查不代表当前提交通过。离线时注明未知。写操作限于已授权目标，托管工作树交由宿主管理，不自动合并。
