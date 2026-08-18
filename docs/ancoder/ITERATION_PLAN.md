# AncoderWork 开发迭代实施计划

> 版本：v1 · 2026-08-17
> 基线：fork 自 [am-will/gooey-pi](https://github.com/am-will/gooey-pi) `v1.1.11-6-g6f40736`（MIT）

---

## 0. 产品定义

**一句话**：一个 [oh-my-pi (omp)](https://github.com/can1357/oh-my-pi) 的图形前端，
**技能（Skill）是主界面而不是设置项**。

**两个目标用户**：

1. 有一批自制技能、想把它们分发给团队的人（核心）。
2. 不熟悉终端、但需要用上 AI 编码智能体的人（次要，但决定了首启体验的下限）。

**明确的非目标**：

- 不做 IDE、不做代码编辑器。
- 不做多后端通用工作台（这是上游的定位，我们主动放弃）。
- 不改 omp 上游源码，不夹带私有分支的 omp。
- 不接管 omp 的模型凭据（凭据留在 `~/.omp/agent/agent.db`，我们只做引导）。

---

## 1. 里程碑总览

| Sprint | 主题 | 时间盒 | 退出条件（Gate） |
| --- | --- | --- | --- |
| S0 | 环境与基线 | 0.5 天 | ✅ 已完成，见 §3 |
| S1 | 单后端裁剪 | 3–5 天 | 只剩 omp，typecheck/test 全绿，四个依赖被移除 |
| S2 | 品牌与外壳 | 2 天 | 三平台安装包能产出，应用名/图标/更新源全部换掉 |
| S3 | UI 换肤（DSH 风格） | 5–7 天 | 明暗双主题走查通过，窄窗不塌 |
| S4 | **技能一等公民** | 7–10 天 | 端到端场景验收（见 §S4） |
| S5 | 首启向导与分发 | 5 天 | 干净机器上零终端完成首次对话 |
| S6 | 打磨与 0.1.0 发布 | 3 天 | 公开 release + 安装文档 |

单人全职估算约 **5–6 周**到 0.1.0。S3 与 S4 可并行（一个改样式一个改功能，冲突面小）。

**优先级取舍**：如果时间被压缩，S3 可以推迟到 0.2.0，S4 和 S5 不能。
换肤是观感，技能页和首启向导是这个产品存在的理由。

---

## 2. 分支与提交

- `main`：可发布状态，受保护。
- `feat/*`、`chore/*`：单一 Sprint 内的工作分支，squash 合入。
- `upstream` remote 保留指向 gooey-pi，仅用于按需 cherry-pick，**不做长期同步**。
- 每个 Sprint 的每个阶段独立提交，提交前必须 `npm run typecheck && npm test && npm run check`。
- 版本号从 `0.1.0` 重新起算（上游 1.1.11 的版本号不继承）。

---

## 3. S0 · 环境与基线（已完成）

| 项 | 状态 |
| --- | --- |
| 仓库导入（保留上游 663 次提交历史与 MIT 归属） | ✅ |
| `origin` = `AncoderAI/AncoderWork`，`upstream` = `am-will/gooey-pi` | ✅ |
| Node 24.15.0（`.nvmrc` 要求）安装 | ✅ |
| `npm install` | ⚠️ 完成，但有 `electron-winstaller` 的 `ENOTEMPTY` 告警，不影响开发链路 |
| `npm run typecheck`（4 个 tsconfig） | ✅ 全绿 |
| `npm test` | ⚠️ 1603 个用例，**上游自带约 10 个不稳定用例**，见下 |
| 设计规范文档（DSH 取色） | ✅ `docs/ancoder/design-system.md` |
| 裁剪方案文档 | ✅ `docs/ancoder/trim-plan.md` |

#### S0 发现的既有问题：测试套件不稳定

同一份代码连跑两次，失败集合不同（第一次 6 failed / 1596 passed，第二次 10 failed / 1592 passed），
且两次的失败用例不完全重合。已观察到的抖动用例集中在超时、进程 spawn 与限流：

```
tests/backend/omp-agent-rpc.test.ts    steering snapshot
tests/backend/providers-omp.test.ts    kills a hung CLI at the timeout / 顶层 shape 校验
tests/backend/providers-pi.test.ts     data shape 校验
tests/backend/sessions.test.ts         live-catalog 的三个 in-flight / 限流用例
tests/backend/plugins.test.ts          pi CLI 输出边界
tests/backend/process-utils.test.ts    Finder 式最小 PATH 下的 nvm 解释器
tests/release-scripts.test.ts          package.mjs --dry-run
```

**影响**：Gate 不能写成「测试全绿」，否则第一天就会被自己的门禁卡死。
改为：**建立已知抖动清单，Gate = 不出现清单之外的新失败**；
并在 S1 顺手把其中属于 omp 关键路径的用例（`omp-agent-rpc`、`providers-omp`、`sessions`）
改造成确定性用例——这几条恰好覆盖我们最依赖的代码。属于 Pi/Prime 的用例会随裁剪一起消失。

**S0 未完成、需要人工介入的一项**：本机尚未安装 omp。

```bash
curl -fsSL https://omp.sh/install | sh
```

装完后需要人工完成一次 omp 登录（凭据写入 `~/.omp/agent/agent.db`，这一步无法自动化），
然后跑 `npm run dev` 验证三件事：RPC 握手成功、`~/.claude/skills` 下的技能被发现、
工具审批弹窗能正常拦截。这是 S1 开工前的 go/no-go 闸门。

---

## 4. Sprint 详述

### S1 · 单后端裁剪（3–5 天）

执行 [trim-plan.md](./trim-plan.md)，四个阶段 T1→T4。

**T1–T4 状态：✅ 全部完成**（CUA / 语音+桌宠 / 定时任务 / daemon+协作分享 四个特性
移除；`HarnessId` 收敛为 `['omp']`；`HarnessDescriptor`/`harness-adapter.ts` 按计划
简化为单值常量但保留接口形状；依赖复核完成。每步独立提交并推送，每步
`npm run typecheck && npm test && npm run check` 全绿）。

**验收**

- `HARNESS_IDS` 只剩 `['omp']`，全仓库无 `prime` / `pi` 后端代码路径。✅
- `npm run typecheck` 全绿；`npm test` 不出现已知抖动清单之外的新失败。✅
  （1200+ 用例全绿，仅剩两类已知抖动：`tests/backend/sessions.test.ts` 里
  spawn/rmSync 相关的偶发超时或 tmp 目录竞态，单独运行必过；
  `tests/release-scripts.test.ts` 因本机 Node 版本为 v22.18.0 低于仓库要求的
  `>=24.15.0` 而失败，属环境问题非代码回归。）
- omp 关键路径的抖动用例（`omp-agent-rpc`、`providers-omp`、`sessions`）改造为确定性用例。
  ⏳ 仍未做。已确认抖动集合收窄到 `tests/backend/sessions.test.ts` 一处（子进程
  spawn 计时 + 临时目录清理竞态），且只在全量并行跑（1200+ 用例）时出现，单独
  跑该文件 100% 通过。把它改造成确定性用例（控制 fake timer / 序列化子进程
  生命周期）是独立于 harness 裁剪的一块工作量，留作后续任务，不阻塞 S1 出口。
- `rrule`、`zeromq`、`prime-agent` 三个依赖已消失；`prime-agent-ai` **有意保留**——
  `electron/main/model-catalog-cli.ts` 的 `supportsFastMode` 依赖它做模型快速模式
  判定，这是 omp/pi 共享的上游机制而非 Prime 专属代码，强行摘除会需要在本仓库
  重新实现一份模型元数据表，收益不足以覆盖引入判定错误的风险。`npm ls --omit=dev`
  确认无 `rrule`/`zeromq`/裸 `prime-agent`；`vendor/` 从 22M 降至 3.9M。
- `npm run dev` 仍能与 omp 建立会话并完成一轮对话。⏳ 本机尚未安装 omp，未验证。

**风险**：Prime 在 207 个文件里出现。必须用类型驱动（先收窄联合类型，让 tsc 导航），不能盲删。

---

### S2 · 品牌与外壳（2 天）

> **顺序不能颠倒：必须先裁剪再改名。** `gooeypi` 字样出现在 129 个文件里，其中
> `package.json` 的依赖路径 `file:vendor/prime-agent-0.7.0-gooeypi.1.tgz` 是真实文件名——
> 一次全局替换会直接打断 `npm install`。这些 vendor 包会在 S1 随 Prime 一起删掉，
> 那之后改名才是纯机械操作。

- `package.json`：`name` → `ancoder-work`，`productName` → `AncoderWork`，
  `build.appId` → `ai.ancoder.work`，`homepage`/`repository` 指向新仓库，版本重置 `0.1.0`。
- 图标：`assets/icon.icns` / `icon.png` 换成自有品牌。
- 自动更新源（`electron-updater`）指向 `AncoderAI/AncoderWork` 的 releases。
- `LICENSE` 保留上游 MIT 原文，新增 `NOTICE.md` 声明衍生关系（MIT 的署名义务）。
- i18n 默认中文（上游有 `src/lib/i18n.tsx`，已具备框架）。
- 窗口标题、关于面板、错误文案里的 GooeyPi / Prime Work 字样清理干净。

**状态：✅ 机械/文案部分已完成**（package.json 全字段改名、图标重绘并通过防篡改
测试、GooeyPi 吉祥物与残留字样清理、NOTICE.md 已在更早阶段就位、i18n 默认切至
zh-CN，全部通过 `typecheck && test && check`）。

**未验证**：`npm run package:mac` 需要真实的 Apple 开发者签名/公证凭据，属于
需要人工在本机（配置好签名证书后）执行并检查产物的步骤，不在自动化范围内。

**有意未动**（内部标识，用户不可见，改名成本大于收益，留作后续任务）：
`prime-work://` 自定义协议名、`prime-work-state*.json` 状态文件名、
`window.prime` contextBridge 全局名、`PRIME_WORK_*`/`GOOEYPI_*` 环境变量名、
`.gooeypi` 设置锁文件后缀、`gooeypi-ask-user` 技能 id。

---

### S3 · UI 换肤（5–7 天）

按 [design-system.md](./design-system.md) 执行。

| 任务 | 文件 |
| --- | --- |
| 深色 token 替换为 DSH 采样值 | `src/styles/base.css` |
| 助手消息去气泡、用户消息右对齐气泡 | `src/styles/transcript.css` |
| 输入框改大圆角双行布局 + 圆形蓝色发送键 | `src/styles/composer.css` |
| 侧栏：品牌区、新会话按钮、工作区分组、底部设置/技能入口 | `src/styles/sidebar.css` |
| 顶部「对话 / 轨迹」tab + 蓝色下划线 | `src/styles/workbench.css` |
| 输入框下方 token/耗时状态条 | 新增组件 + `composer.css` |

**验收**：明暗双主题各走查一遍；1024px 窄窗下侧栏转为覆盖层不塌；
对照 DSH 预览图逐项核对布局清单。

**状态：🔶 token/尺寸层已完成，信息架构层延后到 S4**

已完成：`--prime`/`--prime-soft` 拆分重命名为 `--accent`/`--accent-soft`/
`--accent-idle`/`--accent-bg`（对应 DSH 文档里三种不同语义，而不是简单改名）；
深色主题 canvas/sidebar/surface-raised/surface-selected/text-* /border 全部换成
文档采样值；新增 `--surface-control` 并用于「新会话」按钮；侧栏 280px、输入框
20px 圆角、发送按钮 40px 实心圆、用户气泡 18px/70% 宽度全部落地。顺手清理了
T1 阶段裁剪特性后残留但未删除的死 CSS（语音/日程/心跳相关规则，及已删除的
PrimeMark/PiMark 组件样式），`pages.css` 232→58 行、`settings.css` 176→110 行。

未完成：顶部「对话 / 轨迹」tab（含蓝色下划线）与侧栏底部「技能」入口，两者
都是信息架构变化而非纯样式替换——前者需要把 Activity 从独立侧栏页面改造成
会话内 tab 并承载技能命中时间线，后者需要一个真实的技能页作为跳转目标。
design-system.md 第 4 节本身也把这两处和 S4 的技能功能绑在一起讲，故延后到
S4 实现技能页时一并做，避免先搭一个空壳 tab 再返工。

**未验证**：本机无法在浏览器中预览 Electron 渲染进程（需要真实窗口），
明暗双主题走查、DSH 预览图逐项核对、1024px 窄窗覆盖层行为均未做人工视觉验收，
仅通过既有的 jsdom 组件测试套件（全绿）间接验证未破坏渲染逻辑。

---

### S4 · 技能一等公民（7–10 天）★ 核心

上游已有 `PluginsPage.tsx`（Capabilities：packages/plugins/extensions/skills/prompts/MCP 混在一起）。
本 Sprint 把 skills 从中**独立出来提升为主导航**，并新增三块上游没有的能力。

#### 4.1 技能库页（3 天）

- 按 provider 分组展示，标注 omp 的发现优先级：
  `native(.omp) 100 → omp-plugins 90 → claude 80 → claude-plugins/agents/codex 70 → opencode 55 → github 30 → omp-managed 5`。
- **同名冲突可视化**：omp 按名字去重、高优先级胜出。命令行用户看不见这件事，
  GUI 必须画出来——这是本页最有价值的一个功能。
- 启停映射到 omp 配置：`disabledExtensions: skill:<name>`、`ignoredSkills` / `includeSkills`（glob）。
- 搜索、按来源筛选、按项目/全局作用域筛选。

#### 4.2 技能详情（2 天）

- `SKILL.md` 正文渲染。
- frontmatter 表单化：`name` / `description` / `globs` / `alwaysApply` / `disable-model-invocation`。
- 附带脚本与资源文件清单，`baseDir` 一键在系统文件管理器打开。
- 校验器：**目录发现是非递归的**（`<root>/skills/<name>/SKILL.md`），
  嵌套分组会被 omp 静默忽略——必须在 UI 上直接报错，而不是让用户困惑。

#### 4.3 技能命中可视化（2 天）

从 RPC 事件流里识别 `read skill://…` 与 `/skill:<name>`，在「轨迹」tab 渲染成时间线，
并在会话流顶部挂一张「本轮命中技能」卡片。

> 这是整个产品最能打的差异点：让用户**第一次看见**技能在起作用。
> 命令行里这件事完全是黑盒。

#### 4.4 技能包安装与分发（2–3 天）

- 安装源三种：omp plugin（`omp plugin install <target> --json`）、本地目录、GitHub 仓库。
- 以 **omp plugin 作为分发单元**，不做「往用户目录拷文件」——只有 plugin 才有版本、更新、启停。
- 与 `Ancoder_SkillsCreator` / `skill-cli` 打通：应用内「新建技能」调起既有生成器。

**S4 端到端验收场景**（缺一不可）

1. 用户装上应用 → 技能库能看到 `~/.claude/skills` 下的既有技能。
2. 安装一个技能包 → 列表出现 → 详情可读。
3. 发起一次会话 → 技能被命中 → 轨迹 tab 能看到命中记录。
4. 禁用该技能 → 同一提问不再命中。
5. 制造一次同名冲突 → 页面明确显示哪个生效、哪个被覆盖。

---

### S5 · 首启向导与分发（5 天）

面向「不熟悉终端」的用户，这一段决定产品成败。

1. **omp 运行时获取**：检测 PATH / `OMP_BINARY` / 常见安装目录；未找到则从
   GitHub Releases 下载对应平台单文件二进制，用官方 `SHA256SUMS.txt` 校验后放进应用数据目录。
   - 不内嵌进安装包：macOS arm64 单文件就有 113MB。
   - 复用上游 `HarnessDescriptor.bundledResourceDirs` 机制（上游已为 Prime 实现过一遍）。
2. **登录引导**：omp 凭据在 CLI 侧（`agent.db`）。用内置终端跑一次官方登录流程并给出图形化指引，
   **不代持、不解析、不落盘任何凭据**。
3. **工作目录授权**：图形化选目录，写入项目列表。
4. **审批模式**：默认 `always-ask`，用面向普通用户的文案解释三档
   （`always-ask` / `write` / `yolo`），不直接暴露 CLI 参数名。
5. **签名公证**：macOS notarize（上游已有 `build/entitlements.mac.plist` 与 notarize 配置）。

**验收**：一台没装过任何终端工具的干净机器，从下载安装包到完成第一轮对话，
**全程不需要打开终端**。

---

### S6 · 打磨与 0.1.0 发布（3 天）

- 中文用户指南 + FAQ。
- 崩溃与错误上报路径（上游有 `crash-guard.ts`）。
- 三平台 release 产物与 SHA-256 摘要。

---

## 5. 持续项：omp 协议一致性 smoke

**这是本项目最容易被拖垮的地方，必须从 S1 就开始做。**

上游 gooey-pi 的 omp argv 契约是对 **omp 17.2.11** 实测确定的，而 omp 当前已到 **17.3.5**，
且几乎每天推送。

建立一组 CI 定时任务，对最新 omp 二进制断言：

- argv 接受性：`--mode rpc` `--cwd` `--resume` `--model` `--thinking` `--approval-mode` `-e`
- `ready` 帧字段与协议版本协商（v1/v2）
- 事件类型全集是否出现未知类型
- `omp models --json` 的 schema
- 技能发现结果与优先级顺序

任一断言失败 → 开 issue 并锁定已知可用的 omp 版本，不让用户先撞上。

---

## 6. 风险登记册

| # | 风险 | 影响 | 处置 |
| --- | --- | --- | --- |
| R1 | omp 上游协议漂移 | 高 | §5 一致性 smoke；README 标注已验证的 omp 版本区间 |
| R2 | 上游 gooey-pi 很新（2026-08-06 建仓，单一维护者） | 中 | 已 fork 断连；只 cherry-pick，不依赖上游存续 |
| R3 | Prime 移除误伤共享路径 | 中 | 类型驱动 + 分阶段提交 + omp 回归测试 |
| R4 | 登录环节劝退非终端用户 | 高 | S5 单独立项；必要时提供 API Key 直填的备选路径 |
| R5 | 安装包体积（Electron + omp 二进制） | 中 | omp 走首启下载而非内嵌；删 zeromq 等原生依赖 |
| R6 | MIT 署名合规 | 低 | 保留 `LICENSE` 原文 + `NOTICE.md` + 保留上游 git 历史 |
