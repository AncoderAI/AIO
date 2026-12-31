import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ProjectResource } from '../../../../src/types/api'
import { openPackages, packageDigest } from './packages'

// The host owns both the payload and its identity. No code, paths or permissions from the renderer.
const resources = [
  { id: 'review-checklist', title: 'Code review · 代码审查', text: '检查需求覆盖、权限边界、失败恢复及回归测试。\nCheck requirements, permission boundaries, recovery and regression tests.' },
  { id: 'handoff-checklist', title: 'Task handoff · 任务交接', text: '记录目标、改动文件、验证结果和未决事项。\nRecord the goal, changed files, verification results and open issues.' },
].map(resource => {
  const version = '1.0.0'
  const json = JSON.stringify({
    publisher: 'aio', id: resource.id, version, hostApi: 1,
    contributions: [{
      id: resource.id, kind: 'skill', entry: resource.text, activation: 'manual',
      permissions: [], provides: [], requires: [], optional: [],
    }],
  })
  return { ...resource, version, json, digest: packageDigest(json) }
})
const trusted = new Set(resources.map(item => item.digest))

export async function projectResources(
  root: string, input: unknown, authorize: (id: string, path: string) => Promise<void>,
): Promise<ProjectResource[]> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Invalid resource request')
  const { projectId, projectPath, action, id } = input as Record<string, unknown>
  const target = resources.find(item => item.id === id)
  if (typeof projectId !== 'string' || !projectId || typeof projectPath !== 'string' || !projectPath
    || (action === 'list' ? id !== undefined : !target || (action !== 'bind' && action !== 'unbind'))
    || Object.keys(input).some(key => !['projectId', 'projectPath', 'action', 'id'].includes(key))) {
    throw new TypeError('Invalid resource request')
  }
  await authorize(projectId, projectPath)
  const db = new DatabaseSync(join(root, 'project-resources.sqlite3'))
  try {
    const catalog = openPackages(db, trusted)
    if (catalog.readOnly) throw Error('Resource catalog needs a compatible host')
    const state = target
      ? catalog.apply(projectId, action === 'bind' ? { bind: [target.json] } : { unbind: [target.digest] })
      : catalog.project(projectId)
    const bindings = new Set(state.packages.map(item => item.digest))
    return resources.map(({ id, title, version, digest, text }) => {
      const bound = bindings.has(digest)
      return { id, title, version, bound, ...(bound && { text }) }
    })
  } finally {
    db.close()
  }
}
