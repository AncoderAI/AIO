# Isolation, approvals, and verification for unattended runs

Not omp-specific API reference — this is the set of guardrails every unattended-omp
automation needs regardless of which invocation surface (`references/print-mode.md`,
`references/sdk.md`) you use. Skipping any of these turns "runs while I'm away" into
"ran something I didn't authorize while I was away."

## Approval mode: know what you're granting

`--approval-mode <always-ask|write|yolo>` overrides `tools.approvalMode` for one
session. An unattended run with nobody watching **cannot answer an approval prompt**,
so `always-ask` (the safe interactive default) will simply hang. Unattended runs need
either `write` (auto-approve file writes, still gate riskier operations) or `yolo`
(auto-approve everything) — pick the narrowest one that actually lets the run make
progress, and never let that choice leak into the user's normal interactive default.
If you're building this into an app rather than a one-off script, pass the override at
the call site that spawns the unattended process, not by mutating persisted settings —
a temporary in-memory override that can't survive a restart or bleed into an unrelated
interactive session is much cheaper to get wrong safely.

## Isolate the working tree

Give unattended work its own git worktree/branch, not the user's active checkout. Two
concrete reasons, not just hygiene: (1) auto-approved writes plus a wrong turn compound
across many iterations before anyone looks, and (2) "discard everything and go back to
where I was" needs to be one action. If the workspace is a fresh worktree, that action
is deleting the worktree; if it's the user's main checkout, there's no clean undo.

## Verify from the caller, never trust the agent's self-report

An agent claiming "tests pass" or "task complete" is a claim, not a fact. Run the real
verification command yourself, from the process driving the loop:

- Parse the verification command into an **argv array**, never a shell string — no
  `&&`, `;`, `|`, backticks, or `$()`. If you need multi-step verification, define an
  npm/make/just script that does the chaining and invoke *that* as a single argv entry.
  This mirrors the argv-only rule this repo (AncoderWork) applies to every other
  process it spawns — see `docs/security.md`.
- Bound output size and execution time. An unattended verification step that hangs or
  floods stdout should fail closed, not hang your whole loop.
- Lock the verification command's cwd to the isolated worktree from the previous
  section — never let a user-supplied verification string escape to an arbitrary path.

## Stop conditions: budget failure explicitly, don't just hope

A wall-clock cap (`--max-time`) is necessary but not sufficient — it stops *late* by
definition. Combine it with conditions that catch a stuck loop before the clock runs
out: no commits/no working-tree changes for N iterations in a row, the same
verification failure repeating N times, or a run that only ever touches test files
without ever touching implementation (a "looks busy, isn't progressing" pattern). Treat
hitting any of these as a first-class outcome to report, not a silent process death —
whoever comes back to the run needs to know *why* it stopped, not just that it did.
AncoderWork's own long-run engine implements exactly this set of conditions; see
`docs/ancoder/long-run-plan.md` in this repo for the concrete thresholds and rationale
if you're extending or reusing that implementation rather than writing a new one.

## Keep the machine awake, deliberately

A run bounded by hours, not minutes, will outlive the OS's idle/sleep timers unless you
explicitly prevent that (e.g. a power-save blocker held for the run's duration and
released the moment it stops, success or failure). This is easy to forget precisely
because it only matters for long runs, which are the ones most worth protecting.
