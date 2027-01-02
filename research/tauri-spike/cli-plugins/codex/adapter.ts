import { isAbsolute, join } from 'node:path'

import { bracketedSubmission, codingCliExecutableCandidates, type CodingCliAdapter } from '../adapter'
import { codingCliResourceLimits } from '../resource-limits'

const withInteractiveConfig = (args: readonly string[]) => ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request', '-c', 'disable_paste_burst=true', ...args]
const systemPromptArgs = (prompt: string) => ['-c', `developer_instructions=${JSON.stringify(prompt)}`]

export const codexAdapter: CodingCliAdapter = {
  native: {
    guide: 'Use /codex think high <work> for complex diagnosis. Existing session queries: thread/read, skills/list, model/list, experimentalFeature/list, account/rateLimits/read. Prefix each with /codex .',
    queries: ['thread/read', 'skills/list', 'model/list', 'experimentalFeature/list', 'account/rateLimits/read'],
    describe(command) {
      const think = /^think\s+(none|minimal|low|medium|high|xhigh)\s/.exec(command)
      if (think) return [`Thinking · ${think[1]}`]
      const [name] = command.split(/\s/, 1)
      return this.queries.includes(name) ? [name] : []
    },
    async run(turn, command, decorate) {
      const { runCodexCommand } = await import('./coding')
      return runCodexCommand(turn, command, decorate)
    },
  },
  id: 'codex',
  label: 'Codex',
  headless: {
    transport: 'coding-service',
    provider: 'codex',
    unavailableMessage: 'Codex CLI is not installed',
    executableCandidates(env, platform) {
      const override = env.AIO_CODEX_BINARY
      if (override) return [override]
      const name = platform === 'win32' ? 'codex.exe' : 'codex'
      const candidates = codingCliExecutableCandidates(name, env, platform)
      if (platform === 'win32' && env.LOCALAPPDATA && isAbsolute(env.LOCALAPPDATA)) {
        candidates.push(join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', name))
        candidates.push(join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin', name))
      }
      return candidates
    },
    async createRunner(onLaunch) {
      return (await import('./coding')).createCodexRunner({
        onLaunch,
        maxRuntimes: () => codingCliResourceLimits().codexMaxRuntimes,
        maxStderrBytes: () => codingCliResourceLimits().cliDiagnosticRetentionMiB * 1024 * 1024,
      })
    },
  },
  executable: {
    configurable: false,
    preferCached: true,
  },
  sessionDirectoryRequired: false,
  supportsInitialPrompt: true,
  interaction: {
    bracketedPasteExpected: true,
    readyTexts: ['Ask Codex to do anything', 'esc to edit previous message'],
    busyTexts: ['esc to interrupt'],
    formatSubmission: bracketedSubmission,
  },
  createSessionIdentity: () => ({}),
  restoreSelectionRequired: (session) => !session.sessionId,
  detectExecutable: (options, host) => host.detectCoding('codex', options),
  launch: ({ session, restoring, model }) => ({
    args: withInteractiveConfig([...(model ? ['--model', model] : []), ...(restoring ? ['resume', ...(session?.sessionId ? [session.sessionId] : [])] : [])]),
  }),
  systemPromptArgs,
  workerArgs: ({ model, systemPrompt, initialPrompt }) => [
    ...(model ? ['--model', model] : []),
    ...(systemPrompt ? systemPromptArgs(systemPrompt) : []),
    ...(initialPrompt !== undefined ? ['--', initialPrompt] : []),
  ],
}
