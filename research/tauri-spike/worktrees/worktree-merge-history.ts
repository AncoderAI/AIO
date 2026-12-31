import { runWorktreeGit } from '../../../electron/main/git'
import type { AgentWorktreeRecord } from '../../../src/types/api'

const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

export async function worktreeMergeHistory(repositoryPath: string, record: AgentWorktreeRecord): Promise<string | undefined> {
  const deadline = performance.now() + 3000
  const git = async (args: string[], optionalCode?: number) => {
    const timeoutMs = Math.floor(deadline - performance.now())
    if (timeoutMs <= 0) throw new Error('History lookup expired')
    const result = await runWorktreeGit(repositoryPath, args, { timeoutMs, maxBytes: 256 * 1024 })
    if (result.timedOut || result.outputExceeded || result.signal) throw new Error('Incomplete history')
    if (result.code === optionalCode) return ''
    if (result.code !== 0) throw new Error('History unavailable')
    return result.stdout.trimEnd()
  }

  try {
    const { baseCommit, branch, targetBranch, automation } = record
    if (!repositoryPath || !branch || !targetBranch || branch === targetBranch || !commitId.test(baseCommit)) return
    const sourceRef = `refs/heads/${branch}`
    const targetRef = `refs/heads/${targetBranch}`
    await git(['check-ref-format', sourceRef])
    await git(['check-ref-format', targetRef])
    const target = await git(['rev-parse', '--verify', targetRef])
    if (!commitId.test(target) || target === baseCommit) return
    await git(['merge-base', '--is-ancestor', baseCommit, target])

    // Only commits in this target snapshot can be displayed. A delivery may
    // already be published even if the session has since advanced.
    const history = await git(['log', '--topo-order', '-512', '--format=%H %P%x09%h %s', `${baseCommit}..${target}`, '--'])
    const entries = history.split('\n').map(line => {
      const tab = line.indexOf('\t')
      const [hash, ...parents] = line.slice(0, tab).split(' ')
      return { hash, parents, title: line.slice(tab + 1).trim() }
    })
    const published = new Map(entries.map(entry => [entry.hash, entry]))
    const source = await git(['rev-parse', '--verify', '--quiet', sourceRef], 1)
    const candidates = new Set([source, automation?.deliveryCommit])
    const matched = new Set<string>()
    for (const tip of candidates) {
      if (!tip || !commitId.test(tip) || tip === baseCommit) continue
      if (tip !== source && !published.has(tip)) continue
      await git(['merge-base', '--is-ancestor', baseCommit, tip])
      const commits = await git(['rev-list', '--first-parent', '--no-merges', '-128', `${baseCommit}..${tip}`, '--'])
      for (const hash of commits.split('\n')) matched.add(hash)
    }

    // A deleted branch can still be identified by a standard two-parent
    // merge on the target's first-parent chain. Exclude the prior target.
    let current = published.get(target)
    while (current) {
      const [prior, delivery] = current.parents
      const subject = current.title.slice(current.title.indexOf(' ') + 1)
      if (current.parents.length === 2 && (subject === `Merge branch '${branch}'` || subject === `Merge branch '${branch}' into ${targetBranch}`)) {
        await git(['merge-base', '--is-ancestor', baseCommit, delivery])
        const commits = await git(['rev-list', '--first-parent', '--no-merges', '-128', delivery, `^${prior}`, `^${baseCommit}`, '--'])
        for (const hash of commits.split('\n')) matched.add(hash)
      }
      current = published.get(prior)
    }
    return entries.filter(entry => matched.has(entry.hash)).slice(0, 12)
      .map(entry => entry.title.replace(/\p{Cc}/gu, ' ').slice(0, 160)).join('\n') || undefined
  } catch {
    return undefined
  }
}
