import { runProcess } from '../process-utils'

/**
 * Characters that only make sense to a shell (chaining, redirection,
 * substitution). Rejected outright rather than interpreted: this command
 * never runs through a shell, so honoring these would either silently do
 * nothing or require adding shell interpolation, which the rest of the app
 * deliberately never does (see docs/security.md).
 */
const FORBIDDEN_CHARACTERS = /[&|;`$<>\n\r\0]/

const MAX_COMMAND_LENGTH = 2_000
const MAX_ARGV_LENGTH = 64

/** Quote-aware whitespace split — not shell grammar. No expansion, no globbing, no substitution. */
function tokenize(input: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | '\'' | null = null
  let hasToken = false
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]
    if (quote) {
      if (char === quote) { quote = null; continue }
      if (char === '\\' && quote === '"' && (input[index + 1] === '"' || input[index + 1] === '\\')) {
        current += input[index + 1]
        index += 1
        continue
      }
      current += char
      continue
    }
    if (char === '"' || char === '\'') { quote = char; hasToken = true; continue }
    if (char === '\\' && index + 1 < input.length) { current += input[index + 1]; index += 1; hasToken = true; continue }
    if (char === ' ' || char === '\t') {
      if (hasToken) { tokens.push(current); current = ''; hasToken = false }
      continue
    }
    current += char
    hasToken = true
  }
  if (quote) throw new TypeError('verify command has an unterminated quote')
  if (hasToken) tokens.push(current)
  return tokens
}

/**
 * Parses a user-supplied verify command into a fixed executable + argv array,
 * never a shell string. Multi-step verification (`&&`, `|`, …) is refused —
 * the caller-facing error tells the user to define an npm script instead.
 */
export function parseVerifyCommand(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed) throw new TypeError('verify command must not be empty')
  if (trimmed.length > MAX_COMMAND_LENGTH) throw new TypeError(`verify command must not exceed ${MAX_COMMAND_LENGTH} characters`)
  if (FORBIDDEN_CHARACTERS.test(trimmed)) {
    throw new TypeError('verify command cannot use shell operators (& | ; ` $ < >); define an npm script for multi-step verification and run it with "npm run <script>"')
  }
  const argv = tokenize(trimmed)
  if (!argv.length) throw new TypeError('verify command must not be empty')
  if (argv.length > MAX_ARGV_LENGTH) throw new TypeError(`verify command must not exceed ${MAX_ARGV_LENGTH} arguments`)
  return argv
}

export interface VerifyResult {
  ok: boolean
  output: string
  timedOut: boolean
  /**
   * The command never ran at all — missing binary, not executable. Distinct
   * from a command that ran and reported failure, which is the normal state of
   * a task that still has work left. Nobody types this command any more, so a
   * command that cannot execute is the app's own bad guess to recover from.
   */
  spawnFailed: boolean
}

const VERIFY_OUTPUT_LIMIT = 1024 * 1024
/** Kept for progress-signal comparisons (same-error streak); the full output is not persisted. */
const VERIFY_OUTPUT_TAIL = 8_000

export async function runVerifyCommand(cwd: string, argv: readonly string[], timeoutMs: number): Promise<VerifyResult> {
  let result: Awaited<ReturnType<typeof runProcess>>
  try {
    result = await runProcess(argv[0], argv.slice(1), { cwd, timeoutMs, maxBytes: VERIFY_OUTPUT_LIMIT })
  } catch (error) {
    return { ok: false, output: error instanceof Error ? error.message : String(error), timedOut: false, spawnFailed: true }
  }
  const ok = result.code === 0 && !result.timedOut && !result.outputExceeded
  const output = `${result.stdout}${result.stderr}`.slice(-VERIFY_OUTPUT_TAIL)
  return { ok, output, timedOut: result.timedOut, spawnFailed: false }
}
