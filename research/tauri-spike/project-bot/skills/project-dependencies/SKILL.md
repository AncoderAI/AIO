---
name: project-dependencies
description: 在主对话声明和修改命名任务的前置关系。
---

通过 project-tool --stdin --json 调用 {"tool":"dependencies","action":"list"}。将已知前置关系在派发前逐项登记，按用户要求修改未启动任务时用 {"tool":"dependencies","action":"set","task":"test","parents":["build"]}，parents 是完整前置任务名列表，空数组清除前置。只使用本项目命名任务，先复核回读结果再派发。同层独立任务可并行，前置失败时等待重试及最新代次验收。不要绕过拒绝另起同义任务。
