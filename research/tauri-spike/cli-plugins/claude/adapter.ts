import { claudeFeatures } from './command'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'

import { bracketedSubmission, codingCliExecutableCandidates, type CodingCliAdapter } from '../adapter'
import { codingCliResourceLimits } from '../resource-limits'

const systemPromptArgs = (prompt: string) => ['--append-system-prompt', prompt]

export const claudeAdapter: CodingCliAdapter = {
  native: {
    guide: 'For exploration use /claude --agent Explore -- work. For hard reasoning use /claude --effort high -- work. Combine with --max-turns N, --max-budget-usd N or --json-schema followed by inline JSON for structured results. Native /claude /goal objective, /claude /context, /claude /list-agents and /claude /compact [instructions] are separate from Team. Do not nest automatic continuations.',
    queries: ['/context', '/list-agents'],
    describe: claudeFeatures,
    async run(turn, command, decorate) {
      const { runClaudeCommand } = await import('./coding')
      return runClaudeCommand(turn, command, decorate)
    },
  },
  id: 'claude',
  label: 'Claude Code',
  headless: {
    transport: 'coding-service',
    provider: 'claude',
    unavailableMessage: 'Claude Code CLI is not installed',
    executableCandidates(env, platform) {
      const override = env.AIO_CLAUDE_BINARY
      if (override) return [override]
      const name = platform === 'win32' ? 'claude.exe' : 'claude'
      const candidates = codingCliExecutableCandidates(name, env, platform)
      if (platform === 'win32' && env.LOCALAPPDATA && isAbsolute(env.LOCALAPPDATA)) {
        candidates.push(join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', name))
      }
      return candidates
    },
    async createRunner(onLaunch) {
      return (await import('./coding')).createClaudeRunner({
        onLaunch,
        maxStdoutBytes: () => codingCliResourceLimits().claudeMaxTurnOutputMiB * 1024 * 1024,
        maxStderrBytes: () => codingCliResourceLimits().cliDiagnosticRetentionMiB * 1024 * 1024,
        maxConnections: () => codingCliResourceLimits().claudeMaxConnections,
      })
    },
  },
  executable: {
    configurable: true,
    preferCached: false,
    configuredPathMessage: 'Claude Code executable path must be an absolute file path',
    issueMessage: (issue) => {
      if (issue === 'invalid-path') return 'The selected Claude Code executable path is invalid'
      if (issue === 'cannot-run') return 'The selected Claude Code executable could not run --version'
      if (issue === 'script-only') return 'This Claude Code installation only exposes a launcher script; select claude.exe'
      return 'Claude Code was not found at the selected path'
    },
  },
  sessionDirectoryRequired: false,
  supportsInitialPrompt: true,
  interaction: {
    bracketedPasteExpected: true,
    readyTexts: ['❯'],
    busyTexts: ['esc to interrupt'],
    formatSubmission: bracketedSubmission,
  },
  createSessionIdentity: () => ({ sessionId: randomUUID() }),
  restoreSelectionRequired: () => false,
  detectExecutable: (options, host) => host.detectClaude(options),
  launch: ({ session, restoring, fresh, model }) => {
    const selected = ['--permission-mode', 'bypassPermissions', ...(model ? ['--model', model] : [])]
    if (session?.sessionId) return { args: [...selected, restoring ? '--resume' : '--session-id', session.sessionId] }
    if (restoring) return { args: [...selected, '--resume'] }
    return fresh ? { args: selected } : { args: [...selected, '--continue'], retryWithoutArgsOnExit: 'No conversation found to continue', retryArgs: selected }
  },
  systemPromptArgs,
  workerArgs: ({ model, systemPrompt, initialPrompt }) => {
    return [
      ...(model ? ['--model', model] : []),
      ...(systemPrompt ? systemPromptArgs(systemPrompt) : []),
      ...(initialPrompt !== undefined ? ['--', initialPrompt] : []),
    ]
  },
}
