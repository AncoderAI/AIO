import { bracketedSubmission, type CodingCliAdapter } from '../adapter'

const systemPromptArgs = (prompt: string) => [`--append-system-prompt=${prompt}`]

export const ompAdapter: CodingCliAdapter = {
  id: 'omp',
  label: 'OMP',
  headless: { transport: 'omp-rpc' },
  executable: {
    configurable: false,
    preferCached: true,
  },
  sessionDirectoryRequired: true,
  supportsInitialPrompt: false,
  interaction: {
    bracketedPasteExpected: true,
    readyTexts: [],
    busyTexts: [],
    formatSubmission: bracketedSubmission,
  },
  createSessionIdentity: () => ({}),
  restoreSelectionRequired: () => false,
  detectExecutable: (options, host) => host.detectOmp(options),
  launch: ({ sessionDirectory, restoring, model }) => ({
    args: [...(model ? ['--model', model] : []), ...(sessionDirectory ? ['--session-dir', sessionDirectory, ...(restoring ? ['--continue'] : [])] : [])],
  }),
  systemPromptArgs,
  workerArgs: ({ model, systemPrompt, initialPrompt }) => {
    if (initialPrompt !== undefined) throw new TypeError('Initial prompt is supported only for Codex')
    return [...(model ? ['--model', model] : []), ...(systemPrompt ? systemPromptArgs(systemPrompt) : [])]
  },
}
