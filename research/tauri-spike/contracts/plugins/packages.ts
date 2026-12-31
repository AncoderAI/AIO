export interface Capability {
  name: string
  version: number
}

export interface Contribution {
  id: string
  kind: 'query' | 'skill' | 'command' | 'panel'
  entry: string
  activation: 'manual'
  permissions: 'symbols.read'[]
  provides: Capability[]
  requires: Capability[]
  optional: Capability[]
}

export interface ResourcePackage {
  publisher: string
  id: string
  version: string
  hostApi: 1
  contributions: Contribution[]
}

export interface PackageChange {
  /** Trusted JSON strings. Install and bind together, in any order. */
  bind?: readonly string[]
  /** Exact bound digests. */
  unbind?: readonly string[]
  /** publisher/package#consumer:capability -> publisher/package#provider */
  select?: Readonly<Record<string, string>>
}

export interface PackageTicket {
  digest: string
  generation: string
}

export interface CapabilityLock extends Capability {
  consumer: string
  provider: string
  versionOfPackage: string
  digest: string
  optional: boolean
}

export interface ProjectPackages {
  packages: Array<{ digest: string; manifest: ResourcePackage }>
  locks: CapabilityLock[]
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new TypeError('Invalid static resource package')
}

function exact(value: unknown, keys: string): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value))
  const fields = keys.split(' ')
  check(Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key)))
}

function identifier(value: unknown) {
  check(typeof value === 'string' && /^[a-z][a-z0-9.-]{0,63}$/.test(value))
}

function capabilities(value: unknown, seen = new Set<string>()) {
  check(Array.isArray(value) && value.length <= 32)
  for (const item of value) {
    exact(item, 'name version')
    identifier(item.name)
    check(typeof item.version === 'number' && Number.isSafeInteger(item.version) && item.version > 0)
    check(typeof item.name === 'string' && !seen.has(item.name))
    seen.add(item.name)
  }
}

// JSON only. Entries are inert text or one host operation identifier, never paths.
export function parsePackage(json: string): ResourcePackage {
  check(typeof json === 'string' && json.length <= 262144)
  const data: unknown = JSON.parse(json)
  exact(data, 'contributions hostApi id publisher version')
  identifier(data.publisher)
  identifier(data.id)
  check(data.hostApi === 1 && typeof data.version === 'string' && /^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(data.version))
  check(Array.isArray(data.contributions) && data.contributions.length > 0 && data.contributions.length <= 64)
  const ids = new Set<string>()
  for (const part of data.contributions) {
    exact(part, 'activation entry id kind optional permissions provides requires')
    identifier(part.id)
    check(typeof part.id === 'string' && !ids.has(part.id))
    ids.add(part.id)
    check(part.activation === 'manual' && Array.isArray(part.permissions))
    check(!part.permissions.length || (part.permissions.length === 1 && part.permissions[0] === 'symbols.read'))
    check(typeof part.entry === 'string' && part.entry.trim() && part.entry.length <= 16384)
    if (part.kind === 'query') check(part.entry === 'symbols.lookup' && part.permissions.length === 1)
    else check(part.kind === 'command' || part.kind === 'panel' || part.kind === 'skill')
    capabilities(part.provides)
    const needs = new Set<string>()
    capabilities(part.requires, needs)
    capabilities(part.optional, needs)
  }
  return data as unknown as ResourcePackage
}
