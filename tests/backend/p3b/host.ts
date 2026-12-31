// Test-only host. No renderer, agents, worker, network or project filesystem.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type { PackageTicket, ProjectPackages } from '../../../research/tauri-spike/contracts/plugins/packages'
import { openPackages, packageDigest } from '../../../research/tauri-spike/platform/plugins/packages'
import { packageId } from '../../../research/tauri-spike/platform/plugins/resolve'

// Reviewed raw UTF-8 bytes, pinned for LF and Windows CRLF checkouts.
const trusted = new Set([
  // index.json
  '85d87ed570a9c821a4c386c288732bab6debf7f6a8a7824299bee42cea1b50c1',
  'bdeba237736059f2be90af8912d4ee5a0d18adf9dc4ba4667f1599347a965a15',
  // tools.json
  '089f0ef341c7ee36ac012d84fac35cb61d4303c28c96f95d2a545120decbb61b',
  '03b0133fd4f1f607f6ef9ae644f3388cbfc74546c6b953f6c9474d96f171bf08',
  // view.json
  '4b0eb008d7e73f4575056b79fe39b342fb5290e40f1f20f98dad22c097010dfa',
  '602aa93fa1a80a4b0a38b11eda8ec567be69f0f76c96e570d376468ddab929a7',
])

export function readResources() {
  return {
    index: readFileSync(new URL('./index.json', import.meta.url), 'utf8'),
    tools: readFileSync(new URL('./tools.json', import.meta.url), 'utf8'),
    view: readFileSync(new URL('./view.json', import.meta.url), 'utf8'),
  }
}

const symbols = { alpha: ['Alpha.run', 'Alpha.stop'], beta: ['Beta.run'] }
type Project = keyof typeof symbols

function authorize(state: ProjectPackages, kind: 'command' | 'panel') {
  const id = kind === 'command' ? 'aio/tools#find' : 'aio/view#list'
  const [pkg, contribution] = id.split('#')
  const consumer = state.packages.find(row => packageId(row) === pkg)
  const part = consumer?.manifest.contributions.find(item => item.id === contribution)
  const locks = state.locks.filter(lock => lock.consumer === id && lock.name === 'symbols')
  const lock = locks[0]
  const provider = state.packages.find(row => packageId(row) === 'aio/index')
  const query = provider?.manifest.contributions.find(item => item.id === 'index')
  if (
    !consumer || !part || part.kind !== kind || !part.permissions.includes('symbols.read') ||
    !part.requires.some(cap => cap.name === 'symbols' && cap.version === 1) ||
    locks.length !== 1 || lock.version !== 1 || lock.optional !== false ||
    !provider || lock.provider !== 'aio/index#index' || lock.digest !== provider.digest ||
    lock.versionOfPackage !== provider.manifest.version ||
    query?.kind !== 'query' || query.entry !== 'symbols.lookup' || !query.permissions.includes('symbols.read') ||
    !query.provides.some(cap => cap.name === 'symbols' && cap.version === 1)
  ) throw Error('Unavailable symbol lookup')
  return [consumer.digest, provider.digest] as const
}

export function openPrototype(db: DatabaseSync) {
  const store = openPackages(db, trusted)
  const cache = new Map<string, Map<string, string>>()

  function snapshot(project: Project) {
    if (store.readOnly) throw Error('Package catalog is read-only')
    if (!Object.hasOwn(symbols, project)) throw Error('Unknown project')
    return store.project(project)
  }

  function lookup(project: Project, kind: 'command' | 'panel', name: string) {
    const digests = authorize(snapshot(project), kind)
    const tickets = store.installed()
    const held: PackageTicket[] = []
    const owner = randomUUID()
    let result: string | undefined
    const failures: unknown[] = []
    try {
      for (const digest of digests) {
        const ticket = tickets.find(row => row.digest === digest)
        if (!ticket) throw Error('Missing ticket')
        store.hold(ticket, owner)
        held.push(ticket)
      }
      const [consumer, provider] = authorize(snapshot(project), kind)
      if (consumer !== digests[0] || provider !== digests[1]) throw Error('Binding changed')
      const key = project + ':' + provider
      let index = cache.get(key)
      if (!index) {
        index = new Map(symbols[project].map(value => [value.split('.')[1], value]))
        cache.set(key, index)
      }
      result = index.get(name)
    } catch (error) {
      failures.push(error)
    } finally {
      for (const ticket of held) {
        try {
          store.release(ticket, owner)
        } catch (error) {
          failures.push(error)
        }
      }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Lookup or release failed')
    return result
  }

  return {
    install: store.install,
    collect: store.collect,
    cacheSize: () => cache.size,
    entries(project: Project) {
      return snapshot(project).packages.flatMap(row =>
        row.manifest.contributions.filter(part => part.kind !== 'query').map(part => part.entry),
      )
    },
    bind(project: Project, bind: readonly string[]) {
      snapshot(project)
      store.preview(project, { bind })
      store.apply(project, { bind })
    },
    remove(project: Project, json: string) {
      snapshot(project)
      const after = store.apply(project, { unbind: [packageDigest(json)] })
      for (const key of cache.keys()) {
        if (key.startsWith(project + ':') && !after.locks.some(lock => key === project + ':' + lock.digest)) {
          cache.delete(key)
        }
      }
    },
    command(project: Project, name: string) {
      return lookup(project, 'command', name) ?? 'No match'
    },
    panel(project: Project, name: string) {
      const hit = lookup(project, 'panel', name)
      return hit ? [hit] : []
    },
  }
}
