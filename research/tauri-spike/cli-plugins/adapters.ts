import { TERMINAL_AGENTS, type TerminalAgent } from '../contracts/plugins/providers'
import type { CodingProvider } from '../../../src/types/coding'
import type { CodingCliAdapter, CodingServiceHeadless } from './adapter'
import { claudeAdapter } from './claude/adapter'
import { codexAdapter } from './codex/adapter'
import { ompAdapter } from './omp/adapter'
import { piAdapter } from './pi/adapter'

const ADAPTERS: Record<TerminalAgent, CodingCliAdapter> = {
  omp: ompAdapter,
  claude: claudeAdapter,
  codex: codexAdapter,
  pi: piAdapter,
}

export const CODING_CLI_IDS = TERMINAL_AGENTS

export function isTerminalAgent(value: unknown): value is TerminalAgent {
  return typeof value === 'string' && CODING_CLI_IDS.some(id => id === value)
}

export function codingCliAdapter(value: unknown): CodingCliAdapter {
  if (!isTerminalAgent(value)) throw new TypeError('Invalid terminal agent')
  return ADAPTERS[value]
}

export type CodingServiceAdapter = CodingCliAdapter & { headless: CodingServiceHeadless }

export function codingServiceAdapter(value: unknown): CodingServiceAdapter {
  const adapter = codingCliAdapter(value)
  if (adapter.headless.transport !== 'coding-service') throw new TypeError('Plugin does not use the coding service')
  return adapter as CodingServiceAdapter
}

export function isCodingServiceProvider(value: unknown): value is CodingProvider {
  return isTerminalAgent(value) && ADAPTERS[value].headless.transport === 'coding-service'
}

export type {
  CodingCliAdapter,
  CodingCliExecutableDetection,
  CodingCliExecutableHost,
  CodingCliExecutableIssue,
  CodingCliExecutableOptions,
  CodingCliExecutablePolicy,
  CodingCliInteraction,
  CodingCliLaunch,
  CodingCliLaunchOptions,
  CodingCliSessionIdentity,
  CodingCliWorkerOptions,
  CodingServiceHeadless,
} from './adapter'

export const nativeDispatchGuide = CODING_CLI_IDS.map((id) => codingCliAdapter(id).native.guide).join('\n')
