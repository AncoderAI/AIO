# Headless / print mode

Verified against **omp 18.1.3** (`omp --help`, `docs/cli-reference.md` in the omp repo).

`-p` / `--print` runs omp non-interactively: it processes the prompt(s), streams the
result to stdout, and exits without entering the TUI. This is the entry point for
scripting and automation — everything else in this skill assumes you're using it.

## Minimal invocation

```sh
omp -p "Summarize the changes in the last commit"
```

Positional arguments are the initial message(s); prefix a path with `@` to attach a
file or image:

```sh
omp -p @prompt.md @diff.patch "Review this diff"
```

Non-TTY stdin is read automatically as the initial prompt — no `-` marker needed:

```sh
echo "review this diff" | omp -p
```

## Output modes (`--mode`)

| Mode | Use it for |
| --- | --- |
| `text` (default) | Human-readable output; fine for logs a person will read, brittle to parse programmatically |
| `json` | Structured event stream for a script that needs to parse what happened, not just the final text |
| `rpc` / `rpc-ui` | A long-lived stdio JSON-RPC server for an app embedding omp as a subprocess (this is what AncoderWork's own `electron/main/agent-rpc/` speaks — see `docs/omp-integration.md` in this repo) |
| `acp` | Agent Client Protocol server, for ACP-speaking hosts |

```sh
omp -p --mode json "List every TODO in src/" > todos.json
```

Pick `-p --mode json` for a one-shot script that parses the result. Pick `--mode rpc`
only if you're building a persistent embedding that needs live steering, streaming
tool-call events, and multi-turn control — it's a materially bigger integration surface
(see `references/sdk.md` for the alternative: the Bun SDK, which gives you the same
control without hand-rolling the RPC wire format).

## Bounding a run

| Flag | Effect |
| --- | --- |
| `--max-time <duration>` | Stop the session after this duration, e.g. `600`, `10m`, `1h`. This is the only *wall-clock* stop condition omp gives you natively — pair it with your own turn/iteration counting for anything more nuanced. |
| `--no-session` | Don't save a session file (ephemeral run; nothing to resume later) |
| `--no-title` | Skip title auto-generation (also `PI_NO_TITLE` env var) — saves a small amount of extra model work on every run |
| `--print-thoughts` | Include thinking blocks in the printed text output (off by default) |
| `--cwd <dir>` | Directory to start in (overrides launch cwd) |
| `--add-dir <dir>` | Add a workspace directory beyond the working directory (repeatable) |
| `--profile <name>` | Isolated profile for auth/sessions/settings/caches — use this to run automation under credentials separate from the user's interactive profile |

`--max-time` is a hard stop, not a graceful one: the run is aborted when the duration
elapses, whatever it was doing. If you need "stop after this unit of work completes,
not mid-work," bound the unit of work itself (a single bounded task per invocation),
not the wall clock.

## Exit semantics

A print-mode process exits after the prompt settles and the session disposes. If
`--advisor` is enabled, disposal is delayed — see `references/models-and-roles.md`
and omp's own `docs/advisor-watchdog.md#headless-runs` for the drain-budget details
(late advisor notes get up to 10 minutes to settle; error exits get a 30-second drain).
Don't assume instant process exit the moment the visible text output stops if advisor
is on.

## What print mode does *not* give you

- No mid-run steering — you can't send a follow-up into a running `-p` process. If you
  need that, either issue a new `-p` call that reads updated state from disk (the
  loop-in-code pattern from the top-level skill), or move to `--mode rpc` / the SDK.
- No built-in retry/backoff across invocations — that's the calling script's job.
- No cross-invocation memory beyond what you explicitly persist (session file, if not
  `--no-session`; or your own state file on disk).
