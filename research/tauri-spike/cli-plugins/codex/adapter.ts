import { delimiter, isAbsolute, join } from 'node:path'

import { bracketedSubmission, type CodingCliAdapter } from '../adapter'

const withInteractiveConfig = (args: readonly string[]) => ['-c', 'disable_paste_burst=true', ...args]
const systemPromptArgs = (prompt: string) => ['-c', `developer_instructions=${JSON.stringify(prompt)}`]

export const codexAdapter: CodingCliAdapter = {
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
      const directories = (env.PATH ?? '').split(delimiter).filter(isAbsolute)
      if (platform === 'win32' && env.LOCALAPPDATA && isAbsolute(env.LOCALAPPDATA)) {
        directories.push(join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'))
        directories.push(join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'))
      }
      return directories.map((directory) => join(directory, name))
    },
    async createRunner(onLaunch) {
      return (await import('./coding')).createCodexRunner({ onLaunch })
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
  launch: ({ session, restoring }) => ({
    args: withInteractiveConfig(restoring ? ['resume', ...(session?.sessionId ? [session.sessionId] : [])] : []),
  }),
  systemPromptArgs,
  workerArgs: ({ model, systemPrompt, initialPrompt }) => [
    ...(model ? ['--model', model] : []),
    ...(systemPrompt ? systemPromptArgs(systemPrompt) : []),
    ...(initialPrompt !== undefined ? ['--', initialPrompt] : []),
  ],
}
