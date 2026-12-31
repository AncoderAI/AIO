// Pure data shared by the renderer and host. Installation and readiness belong to the host.
export interface ProviderDescriptor {
  id: string
  name: string
  transport: 'omp-rpc' | 'coding-service' | 'pi-rpc' | 'sdk'
  minHostApi: number
  maxHostApi?: number
  menu: number
  handoff: number
}

const providers = [
  { id: 'omp', name: 'OMP', transport: 'omp-rpc', minHostApi: 1, menu: 1, handoff: 2 },
  { id: 'claude', name: 'Claude Code', transport: 'coding-service', minHostApi: 1, menu: 2, handoff: 1 },
  { id: 'codex', name: 'Codex', transport: 'coding-service', minHostApi: 1, menu: 3, handoff: 4 },
  { id: 'pi', name: 'PI', transport: 'pi-rpc', minHostApi: 1, menu: 5, handoff: 3 },
  { id: 'grok-build', name: 'Grok Build', transport: 'sdk', minHostApi: 1, menu: 4, handoff: 5 },
] as const satisfies readonly ProviderDescriptor[]

function positive(value: number) {
  return Number.isSafeInteger(value) && value > 0
}

export function createProviderDirectory<const P extends ProviderDescriptor>(entries: readonly P[], hostApi = 1) {
  if (!positive(hostApi)) throw new TypeError('Invalid host API version')
  type Id = P['id']
  type Cli = Exclude<P, { transport: 'sdk' }>['id']
  const known = new Set<string>()
  const versions = new Map<Id, number>()
  const terminal: Cli[] = []
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(entry.id)
      || entry.id.endsWith('-bot') || known.has(entry.id)
      || typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 80
      || !['omp-rpc', 'coding-service', 'pi-rpc', 'sdk'].includes(entry.transport)
      || !positive(entry.menu) || !positive(entry.handoff) || !positive(entry.minHostApi)
      || (entry.maxHostApi !== undefined && (!positive(entry.maxHostApi) || entry.maxHostApi < entry.minHostApi))) {
      throw new TypeError('Invalid or duplicate provider')
    }
    known.add(entry.id)
    const version = Math.min(hostApi, entry.maxHostApi ?? hostApi)
    if (version < entry.minHostApi) continue
    versions.set(entry.id, version)
    if (entry.transport !== 'sdk') terminal.push(entry.id as Cli)
  }
  const ordered = (key: 'menu' | 'handoff') => Object.freeze(entries.filter(row => versions.has(row.id))
    .sort((a, b) => a[key] - b[key]).map((row): Id => row.id))
  return Object.freeze({
    has: (value: unknown): value is Id => typeof value === 'string' && known.has(value),
    version: (id: Id) => versions.get(id),
    names: Object.freeze(Object.fromEntries(entries.map(row => [row.id, row.name])) as Record<Id, string>),
    history: Object.freeze(entries.map((row): Id => row.id)),
    terminal: Object.freeze(terminal),
    menu: ordered('menu'),
    handoff: ordered('handoff'),
  })
}

export const officialProviders = createProviderDirectory(providers)
export const TERMINAL_AGENTS = officialProviders.terminal
export const HEADLESS_PROVIDERS = officialProviders.history
export const isHeadlessProvider = officialProviders.has
export type TerminalAgent = (typeof TERMINAL_AGENTS)[number]
export type HeadlessProvider = (typeof HEADLESS_PROVIDERS)[number]
export type CodingProvider = Extract<(typeof providers)[number], { transport: 'coding-service' }>['id']
export type CodingSessionProvider = Exclude<(typeof providers)[number], { transport: 'omp-rpc' }>['id']

export function parseWorktreeName(name: string) {
  const match = /^([a-z][a-z0-9-]*?)(-bot)?-[0-9a-f]{8}$/.exec(name)
  if (match && isHeadlessProvider(match[1])) return { agent: match[1], bot: Boolean(match[2]) }
}
