# Skills, extensions, and how omp discovers them

Verified against **omp 18.1.3** (`docs/skills.md`, `docs/extension-loading.md`, and
`src/discovery/omp-extension-roots.ts` in the omp repo).

Read this when packaging a skill/extension/agent bundle for omp to discover, or when
you need to understand how *this skill itself* got in front of you.

## Skill directory layout

Non-recursive, one level under `skills/`:

```text
<root>/skills/
  postgres/
    SKILL.md      ✅ discovered
  team/
    internal/
      SKILL.md    ❌ not discovered — nested one level too deep
```

`SKILL.md` frontmatter fields: `name` (defaults to directory name), `description`,
`globs`, `alwaysApply`, `hide` (loaded but hidden from the system-prompt list; still
reachable via `skill://<name>` and `/skill:<name>`), `disableModelInvocation` (kebab
`disable-model-invocation` also accepted). Extra keys are preserved as unknown metadata.

`description` is **required** for native `.omp` skills and for `omp-plugins`
extension-package skills (see below) — an undescribed skill in either of those two
locations is silently not discovered. Claude/Codex/Agents/OpenCode-format skills can
omit it.

## Provider precedence (first-wins by name, higher priority wins ties)

| Priority | Provider | Root |
| --- | --- | --- |
| 100 | `native` | `.omp` user/project skills |
| 90 | `omp-plugins` | `skills/` next to any extension package loaded via `extensions:` settings, `--extension`/`-e`, or an installed plugin |
| 80 | `claude` | Claude-format skill dirs |
| 70 | `claude-plugins`, `agents`, `codex` | (registration order among this tier) |
| 55 | `opencode` | |
| 30 | `github` | `.github/skills/<name>/SKILL.md`, project-only |
| 5 | `omp-managed` | auto-learn skills; always defers to a same-named authored skill |

A user's own `.omp` skill always beats an app-bundled or installed one with the same
name — nothing you package can shadow a user's native skill.

## `-e`/`--extension <path>` sibling discovery — how app-bundled packages get found

When `--extension`/`-e` (or a configured `extensions:` entry) names a **directory**,
omp treats it as an extension-package root and picks up its standard sub-directories:
`skills/`, `hooks/pre|post/`, `tools/`, `commands/`, `rules/`, `prompts/`,
`.mcp.json` — all wired into normal discovery via the `omp-plugins` provider (priority
90, above). **A path that names a file instead of a directory is used only as that one
module entry point** — it has no sibling tree, so nothing else in that location is
picked up.

This is the mechanism AncoderWork itself uses to ship this skill: the app passes
`--extension <path-to-a-package-root-directory>` (in addition to the single-file
extension paths it already used for its own capability bridges), and the package's
`skills/omp-headless/SKILL.md` is what you're reading now. It only takes effect in
sessions AncoderWork itself starts — a user running bare `omp` in a terminal, with no
`-e` pointed at that directory, won't see it. See `docs/capability-integrations.md` in
this repo for the product-level statement of that scoping.

Directory resolution order for a configured/extension path in general (not specific to
the sibling-skill case above):

1. `package.json` with `omp.extensions` (or legacy `pi.extensions`) → declared entries
2. `index.ts`
3. `index.js`
4. Otherwise, scan one level for `*.ts`/`*.js`, subdir `index.ts`/`index.js`, or subdir
   `package.json` with an extensions manifest — no recursion beyond one subdirectory.

## Turning skills off selectively

| Flag / setting | Effect |
| --- | --- |
| `--no-skills` | Disable skill discovery/loading entirely for the session |
| `--skills <glob,glob>` | Allow-list filter, e.g. `git-*,docker` |
| `ignoredSkills` (config) | Exclude-list, glob patterns |
| `includeSkills` (config) | Allow-list, glob patterns (empty = include all) |
| `disabledExtensions: ["skill:<name>"]` | Disable one specific skill by name |
| `--no-extensions` | Explicit-only: only `-e`/`--hook`-named paths and their sibling roots load; configured `extensions:` settings and installed packages are excluded from contributing sibling capabilities |

## `skill://` addressing

A skill's body and any file inside its directory are readable via the `read` tool at
`skill://<name>` (→ that skill's `SKILL.md`) and `skill://<name>/<relative-path>` (→ a
file inside the skill directory, e.g. `skill://omp-headless/references/sdk.md`). This
is why a `SKILL.md` can stay short and route to reference files by relative path — the
router table in this skill's top-level `SKILL.md` relies on exactly this.

## Task-agent packages, briefly

Extension-package roots also contribute an `agents/` sibling directory to task-subagent
discovery, using the same CLI-root-first precedence as skills. See
`references/subagents.md` for the agent frontmatter contract — the discovery mechanism
is the same package-root pattern documented above.
