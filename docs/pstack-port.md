# pstack → omp 移植记录

`assets/omp-skills/skills/` 下的 34 个技能与 `assets/omp-skills/agents/` 下的 2 个子代理
改编自 [cursor/plugins](https://github.com/cursor/plugins) 的 **pstack** 插件
（作者 Lauren Tan / poteto，MIT）。

- 上游基点：`9bd4a8289f1c3fe870d518051772762a78b66ea0`（2026-09-09）
- 上游路径：`pstack/skills/`、`pstack/agents/`

这份文档记录**改了什么、为什么改**，用途有二：从上游 re-sync 时能复现这些改动，
以及说明哪些上游能力在 omp 下没有对等物。

---

## 为什么要移植而不是直接放进去

pstack 是 Cursor 插件。格式层面它和 omp 几乎完全兼容——`SKILL.md` 的
`name` / `description` / `disable-model-invocation` 三个字段一致，目录布局
`skills/<name>/SKILL.md` 正好是 omp 非递归发现的形状。断掉的是**运行时语义**：
子代理的调度方式、模型的命名方式、以及一批只存在于 Cursor 的内置命令和姊妹插件。

## 分发机制

不走 `omp plugin install`，也不写 `~/.omp/skills`。应用把
`assets/omp-skills/` 这个**目录**作为 `--extension` 参数传给 omp
（`electron/main/agent-rpc/harness-adapter.ts` 的 `buildStartArgs`），omp 的
`omp-plugins` provider（优先级 90）会拾取它的 `skills/` 和 `agents/` 子树。

后果有三条，都是有意的：

1. **零安装**。用户装上 AncoderWork 就有，不需要任何额外操作。
2. **只在 AncoderWork 启动的会话里生效**。用户在终端裸跑 `omp` 看不到这些技能。
3. **用户的同名技能永远赢**。native `.omp` 技能是优先级 100，压过我们的 90。

## 内置了哪些

| 组 | 数量 | 说明 |
|---|---|---|
| `principle-*` | 23 | 原子原则技能，一条原则一个文件，原样搬运未改内容 |
| `poteto-mode` | 1 | 路由技能。20 个 playbook + 1 个 reference |
| 工作流技能 | 10 | `architect` `arena` `swarm` `how` `interrogate` `no-comments` `show-me-your-work` `technical-writing` `unslop` `figure-it-out` |
| 子代理 | 2 | `poteto-agent`、`comment-sicko` |

## 触发模型

**只有 `poteto-mode` 开放模型调用**，其余 33 个都保留
`disable-model-invocation: true`。这是刻意的：pstack 是一个**被路由的系统**，
`poteto-mode` 把任务匹配到 playbook，再通过 `skill://` 逐个拉起需要的技能。
放开第二个入口就等于让 30 多个技能争抢同一个触发时机。

`poteto-mode` 的 `description` 为此重写过——上游写的是
「Use for poteto, /poteto-mode, or requests to work in this style」，
以斜杠命令为触发词；omp 需要靠 description 语义匹配，所以改成按任务形态描述
（缺陷、特性、重构、性能、投产等）。

这条规则由 `tests/backend/bundled-skills.test.ts` 锁定。

---

## 改动清单

### 1. 子代理调度

| 上游（Cursor） | 本仓库（omp） |
|---|---|
| `subagent_type: generalPurpose` | agent: `task`（omp 内置通用子代理） |
| `subagent_type: "poteto-agent"` | agent: `poteto-agent`（随包分发） |
| `subagent_type: "Comment Sicko"` | agent: `comment-sicko`（随包分发） |
| `readonly: true` | 只读 `tools` allow-list |
| `run_in_background: true` | 去掉，omp 的 `task` 自行决定 |

`poteto-agent.md` 用 omp 的 `autoloadSkills: poteto-mode` 替换了上游那句
「读 SKILL.md 全文再开工」的散文指令——把约束编码进结构而不是文字，
正好是这个包自己的 `principle-encode-lessons-in-structure`。

### 2. 模型路由

上游用具体 slug（`grok-4.6-fast-xhigh`、`claude-fable-5-1-thinking-max` 等），
并由 `/setup-pstack` 写一份 Cursor `.mdc` always-apply 规则。omp 有原生的
角色间接层，直接用它，`/setup-pstack` 因此**没有内置**。

| 上游 | 本仓库 |
|---|---|
| `grok-4.6-fast-xhigh`（快速机械代码） | `@smol` |
| `claude-fable-5-1-thinking-max`（判断与散文） | `@slow` |
| `~/.cursor/rules/pstack-models.mdc` | `modelRoles`（`~/.omp/agent/config.yml`） |

`interrogate` 的四模型对抗评审面板映射为 `@slow` / `@default` / `@advisor` / `@smol`。
这个面板的价值来自**模型多样性**，而 omp 的角色可能全部指向同一个模型，
所以技能里明确写了：若角色未分化，跑三个评审员并在报告里声明是单一模型家族。

### 3. 云端 fan-out

上游 `swarm` 用 Cursor 云端代理（`environment: "cloud"`、`cloud_base_branch`）。
omp 没有对等物，改为本地 `task` 子代理 + git worktree 隔离。

**因此没有内置**三个 playbook：`orchestrate.md`、`autopilot-full.md`、
`autopilot-stack.md`。它们整体建立在「一个协调者 + 几十到几百个云端代理」
之上，本地进程 fan-out 撑不起来，硬改会得到一个看着像但跑不通的东西。

### 4. 指向 Cursor 生态的引用

| 上游引用 | 处理 |
|---|---|
| `/deslop`、`control-cli`、`control-ui`（`cursor-team-kit` 插件） | 改写：unslop 技能 / 在真实界面上验证 |
| `/create-skill`（Cursor 内置） | 改写为「先通读一个已有的 SKILL.md 对齐house shape」 |
| `/loop`（Cursor 内置） | 改写为 `playbooks/autonomous-run.md` |
| Cursor 内置 babysit 的消歧段落 | 删除（omp 下不存在同名技能） |
| `~/.cursor/projects/*/` 会话记录 | 改为 `~/.omp/agent/sessions/` |
| Bugbot | 泛化为「自动化评审机器人」 |

### 5. 未内置的上游技能

`why` `reflect` `recall` `tdd` `teach` `bro` `blast-radius` `typescript-best-practices`
`automate-me` `make-bot-ui` `setup-pstack` `create-verification-skill`
`maintain-verification-skill`。

指向它们的引用已全部改写为等价的行内指令（例如 `why` → 从 commit / PR 历史
重建来龙去脉，`tdd` → `principle-test-behavior-not-implementation`）。

### 6. 删掉的工具链

上游 `poteto-mode/scripts/`（244K、20 个文件的 Bun/TS 工具：`watch-pr`、
`orch`、`check-plan.mjs`、`worktree-audit.sh`）**没有内置**。往 Electron
资源里塞需要 Bun 运行时的可执行脚本是另一个量级的注入面，而且
`worktree-audit.sh` 读的是 `~/.cursor/projects/`。6 处引用改写成了散文描述
（例如 `watch-pr` → `gh pr view --json ...` 轮询）。

---

## Re-sync 指引

从上游拉新版时：

1. 对 `pstack/skills/` 做 diff，只取内容变更，跳过上面表格里已知的改写点。
2. 跑 `npx vitest run tests/backend/bundled-skills.test.ts`。这套契约测试会挡住：
   - 缺 `description` 的技能（omp 会**静默丢弃**，不报错）
   - `name` 与目录名不一致（`/skill:<name>` 会对不上）
   - 多于一个技能开放模型调用
   - 悬空的技能互引与 `playbooks/*.md` / `references/*.md` 链接
   - 重新混入的 Cursor 专有引用
3. 这套检查是有牙的：当前锁住 151 处技能互引和 89 处文件链接。
