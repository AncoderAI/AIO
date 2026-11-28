import type { GitHistoryCommit } from '@/types/api'

export const GIT_GRAPH_LANE_WIDTH = 14
export const GIT_GRAPH_MAX_LANES = 8

export interface GitGraphEdge {
  from: number
  to: number
  color: number
}

export interface GitGraphRow {
  hash: string
  lane: number
  laneCount: number
  incoming: number[]
  edges: GitGraphEdge[]
}

/**
 * Assigns stable, bounded lanes to a topologically ordered `git log` result.
 * The first parent continues the current lane. Additional parents are inserted
 * beside it so merges remain readable without retaining the whole repository.
 */
export function layoutGitGraph(commits: readonly GitHistoryCommit[]): GitGraphRow[] {
  const visible = new Set(commits.map(({ hash }) => hash))
  const lanes: string[] = []
  const rows: GitGraphRow[] = []

  for (const commit of commits) {
    const incoming = lanes.map((_hash, index) => index)
    let lane = lanes.indexOf(commit.hash)
    if (lane < 0) {
      lane = Math.min(lanes.length, GIT_GRAPH_MAX_LANES - 1)
      if (lanes.length < GIT_GRAPH_MAX_LANES) lanes.push(commit.hash)
      else lanes[lane] = commit.hash
    }

    const previousLanes = [...lanes]
    const parents = commit.parents.filter((parent) => visible.has(parent))
    const firstParent = parents[0]
    if (!firstParent || lanes.includes(firstParent)) lanes.splice(lane, 1)
    else lanes[lane] = firstParent

    for (const parent of parents.slice(1)) {
      if (lanes.includes(parent)) continue
      if (lanes.length < GIT_GRAPH_MAX_LANES) lanes.splice(Math.min(lane + 1, lanes.length), 0, parent)
    }

    const edges = parents.map((parent, index) => {
      const target = lanes.indexOf(parent)
      return { from: lane, to: target < 0 ? lane : target, color: index === 0 ? lane : target < 0 ? lane : target }
    })
    for (let index = 0; index < previousLanes.length; index += 1) {
      if (index === lane || !lanes.includes(previousLanes[index])) continue
      edges.push({ from: index, to: lanes.indexOf(previousLanes[index]), color: index })
    }
    rows.push({ hash: commit.hash, lane, laneCount: Math.max(1, lanes.length, previousLanes.length), incoming, edges })
  }
  return rows
}
