import type { CapabilityLock, Contribution, ProjectPackages } from '../../contracts/plugins/packages'

type Binding = ProjectPackages['packages'][number]

export function packageId({ manifest }: Binding) {
  return manifest.publisher + '/' + manifest.id
}

function checkCycles(edges: Map<string, string[]>) {
  const done = new Set<string>()
  const path = new Set<string>()
  function visit(id: string) {
    if (done.has(id)) return
    if (path.has(id)) throw Error('Dependency cycle ' + [...path, id].join(' -> '))
    path.add(id)
    for (const child of edges.get(id) ?? []) visit(child)
    path.delete(id)
    done.add(id)
  }
  for (const id of edges.keys()) visit(id)
}

export function resolvePackages(
  packages: Binding[],
  previous: ProjectPackages,
  select: Readonly<Record<string, string>> = {},
): ProjectPackages {
  packages.sort((a, b) => packageId(a).localeCompare(packageId(b), 'en'))
  const nodes = new Map<string, { binding: Binding; part: Contribution }>()
  const offers = new Map<string, string[]>()
  const retained = new Set(previous.packages.map(row => row.digest))
  const pins = new Map(previous.locks.map(lock => [lock.consumer + ':' + lock.name, lock]))
  const choices = new Map(Object.entries(select))
  for (const binding of packages) {
    for (const part of binding.manifest.contributions) {
      const id = packageId(binding) + '#' + part.id
      nodes.set(id, { binding, part })
      for (const cap of part.provides) {
        const key = cap.name + '@' + cap.version
        const list = offers.get(key) ?? []
        list.push(id)
        offers.set(key, list)
      }
    }
  }

  const locks: CapabilityLock[] = []
  const edges = new Map<string, string[]>()
  for (const [consumer, { binding, part }] of nodes) {
    const dependencies: string[] = []
    edges.set(consumer, dependencies)
    for (const cap of [...part.requires, ...part.optional]) {
      const optional = part.optional.includes(cap)
      const edge = consumer + ':' + cap.name
      const key = cap.name + '@' + cap.version
      const candidates = offers.get(key) ?? []
      const pin = retained.has(binding.digest) ? pins.get(edge) : undefined
      let provider: string
      if (choices.has(edge)) {
        provider = choices.get(edge) as string
        choices.delete(edge)
        if (!candidates.includes(provider)) throw Error('Invalid selection ' + edge + ' -> ' + provider)
      } else if (pin) {
        provider = pin.provider
        if (nodes.get(provider)?.binding.digest !== pin.digest || !candidates.includes(provider)) {
          if (optional) continue
          throw Error('Provider required by ' + edge + ' -> ' + provider)
        }
      } else {
        // A degraded binding stays offline until the host explicitly opts in.
        if (optional && (retained.has(binding.digest) || !candidates.length)) continue
        if (!candidates.length) throw Error('Missing dependency ' + consumer + ' -> ' + key)
        if (candidates.length > 1) throw Error('ambiguous ' + edge + ' -> ' + candidates.join(', '))
        provider = candidates[0]
      }
      const target = nodes.get(provider)?.binding
      if (!target) throw Error('Missing provider ' + provider)
      dependencies.push(provider)
      locks.push({ ...cap, consumer, provider, optional, digest: target.digest, versionOfPackage: target.manifest.version })
    }
  }
  if (choices.size) throw Error('Unknown selection ' + [...choices.keys()].join(', '))
  checkCycles(edges)
  return { packages, locks }
}
