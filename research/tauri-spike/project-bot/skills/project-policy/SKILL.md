---
name: project-policy
description: 用户希望查看、设定或清除当前项目协调器、执行者的默认 Agent、模型或推理强度时使用。
---

# 项目级模型与 Agent 策略

在 AIO 中使用 project-tool --stdin --json，传 {"tool":"policy","action":"read"} 读取。update 另传 version、role、changes，resolve 只传 role、changes。宿主查询目录并执行脚本，禁止传入自备目录。

只处理当前项目。通过宿主授权的项目设置读取最新偏好和版本。查看时分别报告 coordinator（协调器）与 executor（执行者）的默认值，未设置的字段标明未设置。读取失败不能当成空策略。不改全局设置，不把项目记忆当作配置。

新建时按角色合并单次指定。已有会话续问、恢复、重试保留原 Agent、模型、强度与恢复点，不套用新策略。指定与原会话冲突时说明差异，未经授权不另建或切换。

## 校验与应用

清除 Agent 时若仍保留模型或强度，宿主返回 agent_required。清除模型时若仍保留强度，宿主返回 model_required。说明依赖关系，只有用户同时要求清除相关字段时才在同一次更新中将其一并设为 null。

用 AIO_BOT_NODE 和 AIO_BOT_CLI 查询 project-agent-list --json，按最终 Agent 查询 project-agent-models <agent> --json。将前者的 agents 和后者的 models 与查询时的 Agent ID 一起传入。只使用宿主实报的 supportedReasoningEfforts。通过受信 Skill 目录运行 `node scripts/policy.mjs`，标准输入为一份 UTF-8 JSON。例如：

```json
{"action":"resolve","role":"executor","policy":{"executor":{"agent":"pi"}},"changes":{"model":"example"},"agents":[{"id":"pi","ready":true}],"catalog":{"agent":"pi","models":[{"id":"example"}]}}
```

- resolve 返回 selection，仅供新建使用，不写回。changes 只放本次明确指定的字段。临时切换 Agent 时不继承原模型和强度，临时切换模型时不继承原强度。缺少 Agent 或模型时按项目上下文和真实目录选取候选后再校验，不能覆盖明确指定。空选择沿用现有新建流程。
- update 返回候选 policy，只修改指定角色的 changes，null 清除对应字段。保留未指定字段，切换后不兼容时说明冲突。仅清除时允许移除失效偏好，剩余字段在新建时重新核验。通过宿主按读取版本保存并回读核对，冲突时重读并重新应用用户变更。说明只影响后续新建。没有持久化工具时报告未保存。
- 非零退出或 error 时停止依赖该结果的操作。根据错误字段和目录中的 reason 说明不可用原因及可选项，不能静默替换。缺少目录、强度证据、受信脚本或宿主参数支持时明确说明缺口。脚本不写设置、不派发，权限、版本、运行代次和启动前复核由宿主负责。
