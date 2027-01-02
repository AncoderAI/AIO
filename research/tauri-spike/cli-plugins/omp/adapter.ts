import { bracketedSubmission, type CodingCliAdapter } from '../adapter'

const systemPromptArgs = (prompt: string) => [`--append-system-prompt=${prompt}`]

export const ompAdapter: CodingCliAdapter = {
  native: {
    guide: 'Use /omp goal get or /omp get_subagents for existing task status. Other /omp operations: get_session_stats, get_tree, get_available_commands, get_last_assistant_text, get_available_models, get_available_thinking_levels, compact. Only on explicit request: goal pause, goal drop, steer_subagent ID message, cancel_subagent ID. Child controls require a live unattended session.',
    queries: ['get_session_stats', 'get_available_commands', 'get_tree', 'get_subagents', 'goal get', 'get_available_models', 'get_available_thinking_levels', 'get_last_assistant_text'],
    describe(command) {
      if (/^goal (get|pause|drop)$/.test(command)) return [command]
      const [name] = command.split(/\s/, 1)
      return this.queries.includes(name) || ['compact', 'steer_subagent', 'cancel_subagent'].includes(name) ? [name] : []
    },
  },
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
    // OMP enables bracketed paste during startup, before its composer can take
    // Enter. The composer prompt is the first point where a submission sticks.
    readyTexts: ['╰─'],
    busyTexts: [],
    formatSubmission: bracketedSubmission,
  },
  createSessionIdentity: () => ({}),
  restoreSelectionRequired: () => false,
  detectExecutable: (options, host) => host.detectOmp(options),
  launch: ({ sessionDirectory, restoring, model }) => ({
    args: ['--approval-mode', 'write', ...(model ? ['--model', model] : []), ...(sessionDirectory ? ['--session-dir', sessionDirectory, ...(restoring ? ['--continue'] : [])] : [])],
  }),
  systemPromptArgs,
  workerArgs: ({ model, systemPrompt, initialPrompt }) => {
    if (initialPrompt !== undefined) throw new TypeError('Initial prompt is supported only for Codex')
    return [...(model ? ['--model', model] : []), ...(systemPrompt ? systemPromptArgs(systemPrompt) : [])]
  },
}
