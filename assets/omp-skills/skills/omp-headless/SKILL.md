---
name: omp-headless
description: Reference for driving omp (oh-my-pi) unattended — headless print/JSON mode, model-role routing (smol/slow/plan), task subagents, the Bun SDK, and skill/extension packaging. Use before writing any script, hook, or automation that spawns omp without a human watching, before designing a multi-iteration or multi-agent loop on top of omp, or when asked how to keep an unattended omp run's token cost down.
---

# omp-headless

Reference for building automation on top of `omp` (oh-my-pi). Read this before writing
any code that spawns `omp` unattended, and read the linked reference before touching the
specific surface it covers — this page alone is not enough for any non-trivial task.

All facts below are verified against **omp 18.1.3** on this machine. Flags and behavior
drift between releases; re-verify with `omp <command> --help` before relying on anything
here in a different version.

## Four rules that apply to every unattended omp automation

1. **The loop belongs in code, not in the model.** A model asked to "keep going until X"
   will drift, declare victory early, or burn context re-deriving state it already had.
   Drive iteration from a script or the main process; let the model do one bounded unit
   of work per invocation and stop.
2. **State lives in files and git, not in a growing transcript.** Passing the same
   conversation forward every turn means every turn re-pays for the whole history in
   input tokens — this is where most unattended-loop cost actually goes. Write progress
   to disk (a plan file, `git log`, a status file) and let each invocation read it fresh.
3. **Prefer a new session per unit of work over one long-lived session.** A fresh
   `omp -p` call (or a fresh `createAgentSession()`) starts with an empty transcript;
   it reads only what it needs from disk. Reusing one runtime across many turns means
   paying for cumulative history on every turn, relying on auto-compaction to bound it.
4. **The caller verifies, not the agent.** Never treat an agent's claim that it "finished"
   or "tests pass" as ground truth. Run the actual verification command yourself, from the
   calling process, against argv (not a shell string) — see `references/isolation-and-safety.md`.

## Where the money goes

Agentic loops spend most of their tokens on **input**, not output — every turn resends
the accumulated context. Two levers matter more than any prompt-engineering trick:

- **Keep transcripts short-lived** (rule 3 above) instead of letting one session run for
  hours.
- **Route the expensive model to planning/review and a cheap model to execution** —
  `--smol`/`--slow`/`--plan`, `--prewalk`, `--plan-yolo`. See `references/models-and-roles.md`.

## Routing table

| You're about to... | Read |
| --- | --- |
| Call `omp -p`/`--mode json` from a script, pipe stdin, bound a run with `--max-time` | [`references/print-mode.md`](references/print-mode.md) |
| Pick which model does what (planner vs. executor), wire `--smol`/`--slow`/`--prewalk`/`--plan-yolo` | [`references/models-and-roles.md`](references/models-and-roles.md) |
| Fan work out to `omp agents`/task subagents, write a custom agent file, read structured `output` | [`references/subagents.md`](references/subagents.md) |
| Embed omp in a Bun process instead of shelling out (`@oh-my-pi/pi-coding-agent`) | [`references/sdk.md`](references/sdk.md) |
| Ship a skill/extension/agent bundle that omp discovers, or understand how AncoderWork's own bundled skills get found | [`references/skills-and-extensions.md`](references/skills-and-extensions.md) |
| Build a verification/approval boundary around an unattended run | [`references/isolation-and-safety.md`](references/isolation-and-safety.md) |
| Design a multi-agent fan-out (planner/worker/verifier) on top of omp | [`references/patterns.md`](references/patterns.md) |

## What this skill doesn't cover

- AncoderWork's own long-run engine (`electron/main/long-run/service.ts`) — that's app
  source, not an omp surface; read the code and `docs/ancoder/long-run-plan.md` directly.
- omp's interactive TUI, keybindings, or theme system — this skill is unattended-only.
- Provider auth/credential setup — see omp's own `docs/providers.md`; this skill assumes
  a working, authenticated `omp` install.
