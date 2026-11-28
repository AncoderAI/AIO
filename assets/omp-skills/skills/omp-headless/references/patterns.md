# Fan-out patterns: PTC (Program-driven Tool Calling)

This reference is a **contract draft**, not documented omp behavior — it describes how
to structure a multi-worker automation on top of the primitives in the other reference
files. Nothing here is an omp API; it's a pattern for code you write around omp.

## The core idea

A single long-lived agent session driving a multi-step, multi-worker task tends to
drift: it loses track of what it already decided, re-derives state it already had, and
every step re-pays the accumulated transcript in input tokens (see the top-level
skill's cost-model note). The fix used by tools like Cursor's `orchestrate` plugin:
**move the loop out of the model and into a script.**

The model's job shrinks to: read the current state from disk, decide the next batch of
work, write that decision to a file. The script's job: read that file, actually spawn
the workers (each a fresh, isolated `omp -p` process or SDK session — never a shared
one), wait for them, collect their results, and hand the *aggregated* result back to
the model for the next decision. The model never sees a worker's live transcript,
only its final structured output.

```text
      writes plan.json                reads plan.json,
   ┌─────────────────┐   spawns/waits/collects   ┌──────────────────┐
   │  planning model  │ ───────────────────────▶ │  driver script    │
   │ (one short call) │ ◀─────────────────────── │ (owns the loop)   │
   └─────────────────┘   reads handoffs.json      └──────────────────┘
                                                          │  spawn (per task)
                                                          ▼
                                              fresh, isolated omp worker
                                              (own worktree, own session,
                                               no channel to siblings)
```

## Contract sketch

- **Planner writes, never codes.** The planning call's only tool surface is "write a
  plan file describing tasks." It does not touch the repository directly — if it wants
  something changed, that becomes a task for a worker.
- **Workers are isolated and one-shot.** Each task gets its own worktree/branch (see
  `references/isolation-and-safety.md`), a fresh session (`references/print-mode.md` or
  `references/sdk.md`), and no communication channel to sibling workers. One task, one
  result, back to the driver — not to the planner directly.
- **State lives on disk, not in the model's memory of the conversation.** A `plan.json`
  (or equivalent) describing tasks and their status; a per-task handoff artifact
  (structured `output`, see `references/subagents.md`, or a plain markdown file under
  something like `.ancoder/handoffs/`) describing what a worker actually did. The driver
  script reconciles state from these files and git, not from anything it remembers.
- **The driver owns retries, timeouts, and stall detection.** Apply the same stop
  conditions as `references/isolation-and-safety.md` per-worker, not just at the
  overall-run level — one stuck worker shouldn't be able to hang the whole fan-out.
- **Propagation, not synchronization.** No shared mutable state between concurrent
  workers. A worker that needs another worker's output depends on it explicitly (wait
  for its handoff file to exist) rather than polling shared state.

## When this is overkill

A single bounded task that one worker can finish in one pass doesn't need any of this —
just call `omp -p` once (`references/print-mode.md`) and verify the result
(`references/isolation-and-safety.md`). Reach for the fan-out shape only when the work
genuinely decomposes into independent pieces that would otherwise force one session to
hold too much context, or would otherwise serialize work that could run in parallel.
