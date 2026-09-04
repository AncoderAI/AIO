# Embedding via the Bun SDK

Verified against **omp 18.1.3** (`docs/sdk.md` in the omp repo).

`@oh-my-pi/pi-coding-agent` is the in-process integration surface. Use it instead of
shelling out to `omp -p`/`--mode rpc` when you want direct access to agent state, event
streaming, tool wiring, and session control **from a Bun process** — no subprocess, no
RPC framing to hand-roll.

```sh
bun add @oh-my-pi/pi-coding-agent   # requires Bun >= 1.3.14
```

## When to reach for this vs. the CLI

| Need | Use |
| --- | --- |
| One-shot prompt from a shell script, CI step, or another language's process | `omp -p` / `omp -p --mode json` (`references/print-mode.md`) |
| A long-lived embedding inside a host app that needs live steering, streaming, cross-process isolation | `--mode rpc` over stdio (what AncoderWork's own Electron main process speaks — `docs/omp-integration.md`) |
| A Bun script/service that wants direct object access to session state and events, no IPC layer | This SDK |

If you're not writing Bun, the SDK isn't available to you — use print/JSON mode or RPC
mode instead.

## Minimal session

```ts
import { createAgentSession } from "@oh-my-pi/pi-coding-agent";

const { session, modelFallbackMessage } = await createAgentSession();
if (modelFallbackMessage) process.stderr.write(`${modelFallbackMessage}\n`);

const unsubscribe = session.subscribe((event) => {
  if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

await session.prompt("Summarize this repository in 3 bullets.");
unsubscribe();
await session.dispose();
```

`createAgentSession()` follows "provide to override, omit to discover": omitted options
resolve to sensible defaults (project cwd, `~/.omp/agent`, discovered auth/models,
file-backed sessions, full skill/rule/extension/tool discovery, MCP + LSP enabled). You
only need to pass what you want to control.

## Session persistence: pick deliberately

```ts
import { SessionManager } from "@oh-my-pi/pi-coding-agent";

SessionManager.create(process.cwd())   // file-backed: resume/open/list/fork later
SessionManager.inMemory()              // ephemeral: tests, one-off workers, no disk trace
```

File-backed gives you `session.sessionFile` (an absolute `.jsonl` path) and
resume/fork support. In-memory has no filesystem footprint — the right default for a
short-lived worker process where nothing needs to survive the process exit.

## Concurrency: one `AgentRegistry` per concurrent session

The default process-global registry admits only one `"Main"` session identity per
generation. **If you're running multiple concurrent top-level sessions in one Bun
process** (a fan-out worker pool, for example), pass each session a private
`AgentRegistry` — otherwise the second `createAgentSession()` call collides with the
first.

## Completion signal: don't trust `agent_end` blindly

`agent_end` carries `isTerminal?: boolean`. When it's `false`, maintenance or async
delivery will resume the session before its real final settle — **wait for
`isTerminal !== false`** before treating a turn as done. Treat an absent field as
terminal (older-runtime compatibility). This is the SDK-level version of the same
warning as `references/print-mode.md`'s exit-semantics note: don't assume "the model
stopped talking" means "the turn is actually over."

## Model/auth wiring for unattended use

```ts
import { createAgentSession, discoverAuthStorage, ModelRegistry, SessionManager } from "@oh-my-pi/pi-coding-agent";

const authStorage = await discoverAuthStorage();
const modelRegistry = new ModelRegistry(authStorage);
await modelRegistry.refresh();

const available = modelRegistry.getAvailable();
if (available.length === 0) throw new Error("No authenticated models available");

const { session } = await createAgentSession({
  authStorage,
  modelRegistry,
  model: available[0],
  thinkingLevel: "medium",
  sessionManager: SessionManager.inMemory(),
});
```

If you pass both `authStorage` and `modelRegistry` explicitly, they must share the same
`AuthStorage` instance — session creation rejects a mismatch. Fail fast (as above) if
`getAvailable()` is empty instead of letting the session start and fail on first prompt.

## What this reference doesn't cover

Tool wiring/customization, MCP server injection, extension loading via the SDK, and the
full `AgentSessionEvent` union are documented in the omp repo's own `docs/sdk.md` —
read that directly for anything beyond spawning a session and getting a completion
signal back correctly.
