# Task subagents

Verified against **omp 18.1.3** (`docs/task-agent-discovery.md` in the omp repo).

Subagents are omp's native way to fan work out *inside one session* — a running omp
agent spawns child agents via its `task` tool. This is different from the pattern in
`references/patterns.md`, where an external script spawns entirely separate `omp`
processes; use subagents when the parent should stay in control and read structured
results back, use process-level fan-out when workers need real isolation (their own
worktree, no shared session state, survivable if one crashes).

## Where agent definitions come from

`omp agents unpack` exports the bundled agents to disk so you can read or fork them:

```sh
omp agents unpack --user      # -> ~/.omp/agent/agents
omp agents unpack --project   # -> ./.omp/agents
```

Discovery precedence (first-wins by exact `name`, case-sensitive):

1. Nearest project `.omp/agents/*.md`
2. User `~/.omp/agent/agents/*.md`
3. `<extension-root>/agents/*.md` for every enabled OMP extension package (CLI
   `--extension` roots first, then project `extensions:` settings, then user
   `extensions:` settings, then installed plugins)
4. Claude marketplace plugin `agents/` dirs (only if that provider is enabled)
5. Bundled agents (`scout`, `reviewer`, `security-reviewer`, `librarian`, `task`, `sonic`)

One malformed custom agent file is skipped with a warning; it doesn't fail discovery
of the others. Bundled agents use fatal-level parsing, so a broken *bundled* definition
can fail discovery entirely — not a concern for definitions you author.

## Writing a custom agent

```md
---
name: reviewer
description: Review a change for correctness.
model: "@review"
tools: read, grep, bash
---

Review the assigned change and report concrete findings.
```

Map `@review` to a concrete model in config:

```yaml
# ~/.omp/agent/config.yml
modelRoles:
  review: openai/gpt-5.4:high
```

Changing the role mapping later affects subsequent dispatches without touching the
agent file — the same role-indirection pattern as `references/models-and-roles.md`.

## Frontmatter fields that matter for automation

| Field | Effect |
| --- | --- |
| `name`, `description` | Required. Missing either fails parsing for that file. |
| `tools` | CSV or array allow-list. If set, `yield` (return-to-parent) is auto-added. |
| `spawns` | `*`, CSV, or array — which agents this one may itself spawn. If omitted but `tools` includes `task`, defaults to `*` (backward-compat). |
| `model` | One selector, CSV, or array; entries tried in order after role aliases expand. |
| `thinking-level` / `thinking` | Effort for this agent's calls (subject to `task.enableEffort`/`task.maxEffort` ceilings). |
| `blocking: true` | Parent waits for this agent even when async task execution is otherwise enabled. |
| `autoloadSkills` | Skill names from the parent session to inject before the child's first prompt. |
| `output` | Opaque structured-output schema — the parent gets typed data back, not just prose. Use this for a fan-out/verifier pattern where you need a machine-checkable verdict rather than a free-text handoff. |
| `prewalk` | Same one-shot cheap-model handoff as session-level `--prewalk` (see `references/models-and-roles.md`), scoped to this subagent. |
| `advisor` | Pairs this subagent with a passive-review advisor model. |

## Dispatching

From inside a session, the model calls the `task` tool with the agent name and a task
description; from a headless script driving the SDK, see `references/sdk.md` for the
equivalent programmatic surface. There is no CLI flag to dispatch a named subagent
directly from outside a session — dispatch happens through the running agent's own
`task` tool use, which means subagent fan-out is something you prompt for (or wire via
`autoloadSkills`/agent frontmatter), not something you invoke from a shell script.

## Watching what's running

Inside an interactive session, `Alt+A` opens Agent Hub: live roster, status, model,
age, usage per spawned agent; select one to read its transcript or steer it directly.
Not applicable to a pure `-p` headless run (there's no interactive surface to press a
key in) — for headless fan-out visibility, rely on `--mode json`'s event stream
(`references/print-mode.md`) or structured `output` schemas instead.
