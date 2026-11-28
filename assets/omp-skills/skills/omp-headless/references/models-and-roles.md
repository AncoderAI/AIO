# Model roles and routing

Verified against **omp 18.1.3** (`omp --help`, `docs/settings.md` and `docs/prewalk.md`
in the omp repo).

This is the main lever for controlling unattended-run cost: send planning/review to an
expensive model and execution to a cheap one, instead of running everything on one model.

## Role flags

| Flag | Overrides |
| --- | --- |
| `--model <selector>` | The active/default model for this session. Fuzzy match (`opus`, `gpt-5.2`, `openai/gpt-5.2`). |
| `--smol <selector>` | `modelRoles.smol` for this session; also `PI_SMOL_MODEL` env var. |
| `--slow <selector>` | `modelRoles.slow` for this session; also `PI_SLOW_MODEL` env var. |
| `--plan <selector>` | `modelRoles.plan` for this session; also `PI_PLAN_MODEL` env var. |
| `--thinking <level>` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `auto`. |

Roles resolve through `modelRoles` in config (`~/.omp/agent/config.yml`, or a project
`.omp/config.yml`). Built-in roles: `default`, `smol`, `slow`, `vision`, `plan`,
`commit`, `tiny`, `task`, `advisor`. A role value may carry a thinking suffix:
`anthropic/claude-opus-4-5:high`. Reference a role elsewhere with `@smol`, `@slow`, etc.

```yaml
# .omp/config.yml
modelRoles:
  default: anthropic/claude-sonnet-4-5
  smol: openai/gpt-4.1-mini
  slow: anthropic/claude-opus-4-5:high
  plan: anthropic/claude-opus-4-5
```

## Automatic handoff: prewalk

`--prewalk` starts the session on the active model and switches to a cheaper target
**once**, right after the first `edit`/`write` call that follows the plan's todo list
existing. The starting model does the planning/investigation (which benefits from more
capability); the target model does the mechanical implementation.

```sh
omp -p --prewalk "Refactor the cache layer to use the new interface"
omp -p --prewalk --prewalk-into @smol "..."          # explicit target (default: @smol)
omp -p --prewalk-into openai/gpt-5-mini "..."
```

The handoff is one-shot and self-disarms after firing. If the target model can't be
resolved (no credentials, unknown selector), omp warns and starts unarmed rather than
failing the run — don't assume `--prewalk` guarantees a cheaper model actually ran;
check which model produced the diff if that distinction matters to your automation.

Persist it instead of passing the flag every time: `omp config set prewalk.enabled true`.

## Forced plan-then-execute: plan-yolo

`--plan-yolo` forces read-only plan mode at session start, auto-approves the plan on
the model's first resolve call, then switches to `--plan-yolo-into` (default `@smol`)
to implement it. Use this when you want a hard plan/execute split with no human
approval step — which is exactly the shape of an unattended run.

```sh
omp -p --plan-yolo --plan-yolo-into @smol "Add pagination to the /users endpoint"
```

Contrast with `--prewalk`: prewalk's handoff point is *implicit* (first edit/write
after a todo list exists); plan-yolo's split is *explicit and forced* (plan phase is
read-only until auto-approved, then execution starts on the target model). Prefer
plan-yolo when you want a guaranteed planning phase before any file is touched; prefer
prewalk when the starting model should be free to plan and start implementing without
a hard phase boundary.

## Advisor (passive review, not blocking)

`--advisor` runs a second model that reviews each completed turn and can inject notes
into the primary session, without owning the primary loop. Configure its model with
`modelRoles.advisor`. For headless runs specifically, see
`references/print-mode.md`'s "Exit semantics" section — advisor delays process
disposal to let late reviews settle.

```sh
omp -p --advisor "Review this task."
```

## Cost model, one sentence

Input tokens (the resent conversation history) dominate agentic-loop spend, not output
tokens — so the two highest-leverage cost controls are (1) keeping sessions short-lived
per unit of work (see the top-level skill's rule 3) and (2) making sure the *expensive*
model only runs during the parts of the loop that actually need its capability
(planning, review, ambiguous judgment calls), while a cheap model does everything
mechanical. `--smol`/`--slow`/`--plan` plus `--prewalk`/`--plan-yolo` are how you wire
that split without hand-building a router.
