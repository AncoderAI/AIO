# 单后端裁剪方案（只保留 OMP）

上游 gooey-pi 是「Pi / OMP / Prime Agent 三后端通用工作台」。AncoderWork 只做 OMP。
本文件定义怎么把三后端收敛成一个，且**每一步都保持 typecheck 与测试为绿**。

## 0. 基线（2026-08-17 实测）

| 项 | 值 |
| --- | --- |
| fork 自 | `am-will/gooey-pi` `v1.1.11-6-g6f40736` |
| 源码规模 | `src/` + `electron/` 共 172 个 `.ts/.tsx`，32,672 行 |
| Node | 24.15.0（`.nvmrc`），npm 11.12.1 |
| `npm run typecheck` | ✅ 4 个 tsconfig 全绿 |

耦合面（`grep -ril` 命中文件数，含 `tests/`）：

| 关键词 | 命中文件 | 判断 |
| --- | --- | --- |
| `prime` | 207 | 深度耦合，必须类型驱动逐个收敛 |
| `schedule` | 69 | 中度，有独立目录 |
| `voice` | 42 | 低，独立文件为主 |
| `pet` | 33 | 低 |
| `cua-driver` | 5 | 极低 |

## 1. 核心手法：类型驱动收敛

上游的后端抽象是干净的判别联合：

```ts
// src/types/api.ts
export const HARNESS_IDS = ['omp', 'prime', 'pi'] as const
export type HarnessId = (typeof HARNESS_IDS)[number]
```

并且几乎所有分支都以 `Record<HarnessId, …>` 表达（`electron/main/harness.ts` 的
`HARNESSES`、`src/lib/harness.ts` 的三张名称表）。

因此裁剪的第一刀是**改一行类型**：

```ts
export const HARNESS_IDS = ['omp'] as const
```

然后 `npm run typecheck` 会把所有需要处理的位置全部报出来，逐个删。
**不要先手工删文件再跑类型检查**——那样会失去编译器的导航能力，变成盲删。

## 2. 分阶段执行

每个阶段结束都必须：`npm run typecheck && npm test && npm run check` 全绿，然后单独提交。

### T1 · 摘掉独立特性（低风险，先做）

这批有独立文件边界，删完只需要修少量调用点：

| 特性 | 主进程 | 渲染进程 | 样式 | 连带依赖 |
| --- | --- | --- | --- | --- |
| 语音听写 / 实时语音 | `electron/main/voice.ts`、`voice-permissions.ts` | `hooks/useDictation.ts`、`components/VoiceOrb.tsx`、`lib/voice.ts`、`lib/voice-options.ts` | `styles/voice.css` | 麦克风权限声明（`build.mac.extendInfo`） |
| 桌宠 | `electron/main/pets.ts` | `components/DesktopPet.tsx`、`components/PetAvatar.tsx` | `styles/pets.css` | `assets/pets/` |
| CUA 计算机控制 | `electron/main/cua-driver.ts` | — | — | — |
| 定时任务 | `electron/main/schedules/*`（6 文件） | `pages/ScheduledPage.tsx` | — | `rrule` |
| Prime daemon socket 与协作分享 | `electron/main/agent-daemon.ts`、`collaboration/*` | — | — | 无（见下） |

> 定时任务是唯一可能想留的。判断标准：它对「技能工作台」的价值 vs 维护成本。
> 当前决定是删，后续若需要，用 omp 注入扩展的方式重做，而不是继承上游的 Prime 心跳架构。

> **注意**：`electron/main/settings-schedules.ts` 尽管文件名带 schedules，实际是
> 整个 `AppSettings` 的通用校验服务（主题、语言、harness 选择、MCP 禁用列表等都在这里），
> **不能删除**，只能在对应特性被摘除后同步删掉该文件里属于那些特性的字段校验器
> （`petEnabled`/`petId`/`petSize`、`voice*`、`computerUseEnabled`）。

> **注意**：`zeromq` 未被任何源码 `import`，只出现在 `package.json` 的
> `build.*.asarUnpack`/`files` 排除规则与 `tests/release-scripts.test.ts` 里，
> 是已死配置，不依附于 daemon/collaboration 的删除，直接清理。

### T2 · 收敛 HarnessId（主刀）

1. 把 `HARNESS_IDS` 收敛为 `['omp']`。
2. 跑 typecheck，按报错逐个处理：
   - `Record<HarnessId, X>` 的字面量对象 → 删掉 `prime` / `pi` 两个键。
   - `harness === 'prime'` 分支 → 删分支，保留 omp 路径。
   - `providers-pi.ts`、`providers.ts`（Prime provider）、`sessions/pi.ts` → 整文件删。
3. 删除 `vendor/prime-agent*.tgz`（4 个包，22MB）与 `package.json` 里的
   `prime-agent` / `prime-agent-ai` 依赖。
4. 删除 `assets/prime-integrations/`。
5. `BROWSER_PARTITION = 'persist:prime-work-browser'` 等历史字符串一并改名。

**保留不动的核心资产**（这就是 fork 上游的全部理由，不要顺手重构）：

```
electron/main/agent-rpc/          RPC 传输、分块重组、事件归一化、命令 schema
electron/main/sessions/           会话目录、转录、元数据
electron/main/plugins/            插件/扩展/MCP 安装与目录
electron/main/{projects,git,terminal,store,ipc}.ts
electron/main/model-catalog*.ts   omp models --json
src/components/transcript/        会话流渲染
src/components/ExtensionUiModal.tsx   ★ omp 的工具审批弹窗载体，安全命门
```

### T3 · 后端抽象的去留

`HarnessDescriptor` / `harness-adapter.ts` 这层抽象在只剩一个后端后看似冗余，
**但不要拆掉**。理由有二：

- `HarnessDescriptor` 里的 `bundledResourceDirs` 正是我们后面「随包分发 / 首启下载 omp 二进制」
  要用的机制，上游已经为 Prime 实现过一遍。
- 保留一层薄抽象，未来若要接 DSH 或其他后端，成本从「重写」降到「新增一个 adapter」。

处理方式：把 `Record<HarnessId, …>` 简化为单值常量，但保留 `harness-adapter.ts` 的接口形状。

### T4 · 依赖与体积复核

删完后应当能移除：`rrule`（随定时任务）、`zeromq`（已死配置，与 daemon/collaboration 删除无关但顺手清）、`prime-agent`、`prime-agent-ai`（T2 阶段）。
`node-pty` 保留（内置终端，给高级用户的后门）。
验收：`npm ls --omit=dev` 中不再出现上述包；`.git` 之外的仓库体积较基线明显下降。

## 3. 风险与回退

| 风险 | 处置 |
| --- | --- |
| 删 Prime 时误伤共享代码路径（provider 目录、MCP 目录、会话目录三处最容易） | 每阶段独立提交；`tests/backend/` 里的 omp 用例是回归网 |
| 上游后续 bugfix 无法合入 | 保留 `upstream` remote，按需 cherry-pick；不做长期同步 |
| 测试基线本身依赖 Prime | T1 前先记录 baseline 测试通过数，删除后逐条核对减少的用例是否都属于被删特性 |
