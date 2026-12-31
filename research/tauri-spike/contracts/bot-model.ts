import type { HeadlessProvider } from '../../../src/types/api'

export function defaultBotModel(agent: HeadlessProvider): string | undefined {
  return agent === 'codex' ? 'gpt-6.3-astra' : undefined
}
