import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Which manifest a verify command was inferred from, so the UI can say where it came from. */
export type VerifySource = 'package.json' | 'cargo' | 'go' | 'python' | 'make'

export interface DetectedVerify {
  /** Always a plain argv-shaped command — never anything `parseVerifyCommand` would reject. */
  command: string
  source: VerifySource
}

const MAX_MANIFEST_BYTES = 512 * 1024

/**
 * npm scripts worth trusting as an unattended pass/fail gate, best first. A
 * test suite is the strongest signal; a type check or build still fails loudly
 * on broken code; a linter is last because it happily passes code that cannot
 * run. Anything outside this list is too project-specific to guess at.
 */
const SCRIPT_PRIORITY = ['test', 'check', 'typecheck', 'type-check', 'build', 'lint'] as const

/** Lockfile → the runner that owns it. `<runner> run <script>` is valid for all four. */
const LOCKFILE_RUNNERS: ReadonlyArray<readonly [string, string]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
]

const MAKE_TEST_TARGET = /^(test|check)\s*:/m
const PYTHON_MANIFESTS = ['pyproject.toml', 'pytest.ini', 'tox.ini']

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function readManifest(path: string): Promise<string | null> {
  try {
    const text = await readFile(path, 'utf8')
    return Buffer.byteLength(text) > MAX_MANIFEST_BYTES ? text.slice(0, MAX_MANIFEST_BYTES) : text
  } catch {
    return null
  }
}

async function packageRunner(cwd: string): Promise<string> {
  for (const [lockfile, runner] of LOCKFILE_RUNNERS) {
    if (await exists(join(cwd, lockfile))) return runner
  }
  return 'npm'
}

async function fromPackageJson(cwd: string): Promise<DetectedVerify | null> {
  const text = await readManifest(join(cwd, 'package.json'))
  if (text === null) return null
  let scripts: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(text) as { scripts?: unknown }
    if (parsed && typeof parsed.scripts === 'object' && parsed.scripts !== null) {
      scripts = parsed.scripts as Record<string, unknown>
    }
  } catch {
    return null
  }
  for (const name of SCRIPT_PRIORITY) {
    const script = scripts[name]
    if (typeof script === 'string' && script.trim()) {
      return { command: `${await packageRunner(cwd)} run ${name}`, source: 'package.json' }
    }
  }
  return null
}

async function fromMakefile(cwd: string): Promise<DetectedVerify | null> {
  for (const name of ['Makefile', 'makefile']) {
    const text = await readManifest(join(cwd, name))
    if (text !== null && MAKE_TEST_TARGET.test(text)) {
      return { command: `make ${MAKE_TEST_TARGET.exec(text)?.[1] ?? 'test'}`, source: 'make' }
    }
  }
  return null
}

async function fromMarkerFile(cwd: string, markers: readonly string[], command: string, source: VerifySource): Promise<DetectedVerify | null> {
  for (const marker of markers) {
    if (await exists(join(cwd, marker))) return { command, source }
  }
  return null
}

/**
 * Best-effort guess at how this project proves itself, so an unattended run can
 * have a pass/fail gate without asking the user for one. Returns null when the
 * project shape is unrecognised — the caller degrades to a budget-only run
 * rather than inventing a command that would fail every iteration.
 *
 * Detection is deliberately shallow: only a command the project itself already
 * declares (an npm script, a make target, a language's standard test runner) is
 * ever proposed. Whether that command can actually execute is settled by
 * running it, not guessed at here.
 */
export async function detectVerifyCommand(cwd: string): Promise<DetectedVerify | null> {
  return (await fromPackageJson(cwd))
    ?? (await fromMarkerFile(cwd, ['Cargo.toml'], 'cargo test', 'cargo'))
    ?? (await fromMarkerFile(cwd, ['go.mod'], 'go test ./...', 'go'))
    ?? (await fromMarkerFile(cwd, PYTHON_MANIFESTS, 'pytest', 'python'))
    ?? (await fromMakefile(cwd))
}
