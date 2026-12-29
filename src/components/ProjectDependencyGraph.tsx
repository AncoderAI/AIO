import './ProjectDependencyGraph.css'

// One project-scoped snapshot. IDs survive retries. Only the host confirms acceptance.
import type { ProjectDependencyTask } from '../types/api'
export type { ProjectDependencyTask } from '../types/api'

export interface ProjectDependencyGraphProps {
  tasks: readonly ProjectDependencyTask[]
  locale: string
  onLocate: (id: string) => void
  onEditDependencies?: (id: string) => void
}

function layout(tasks: readonly ProjectDependencyTask[]) {
  const byId = new Map(tasks.map(task => [task.id, task]))
  if (byId.size !== tasks.length || tasks.some(task => !task.id.trim())) return 'invalid'

  const remaining = new Map<string, number>()
  const successors = new Map<string, string[]>()
  for (const task of tasks) {
    const parents = new Set(task.dependsOn)
    remaining.set(task.id, parents.size)
    for (const parent of parents) {
      if (!byId.has(parent)) return 'missing'
      const children = successors.get(parent) ?? []
      children.push(task.id)
      successors.set(parent, children)
    }
  }

  const levels: string[][] = []
  let ready = tasks.filter(task => !task.dependsOn.length).map(task => task.id)
  const unmet = new Set<string>()
  while (ready.length) {
    levels.push(ready.sort())
    const next: string[] = []
    for (const id of ready) {
      const accepted = byId.get(id)?.status === 'accepted' && !unmet.has(id)
      for (const child of successors.get(id) ?? []) {
        if (!accepted) unmet.add(child)
        const count = (remaining.get(child) ?? 0) - 1
        remaining.set(child, count)
        if (!count) next.push(child)
      }
      remaining.delete(id)
    }
    ready = next
  }
  if (remaining.size) return 'cycle'
  return { levels, byId, unmet }
}

export function ProjectDependencyGraph({
  tasks, locale, onLocate, onEditDependencies,
}: ProjectDependencyGraphProps) {
  const zh = locale === 'zh-CN'
  const graph = layout(tasks)
  if (typeof graph === 'string') {
    const errors = {
      invalid: zh ? '任务标识为空或重复' : 'Missing or duplicate task ID',
      missing: zh ? '缺少前置任务' : 'Missing prerequisite',
      cycle: zh ? '检测到循环依赖' : 'Dependency cycle detected',
    }
    return <p role="alert">{errors[graph]}</p>
  }
  if (!tasks.length) return <p>{zh ? '暂无任务' : 'No tasks yet'}</p>

  const labels = zh
    ? { pending: '未启动', running: '运行中', review: '待验收', accepted: '已验收', failed: '失败', cancelled: '已取消' }
    : { pending: 'Pending', running: 'Running', review: 'Awaiting acceptance', accepted: 'Accepted', failed: 'Failed', cancelled: 'Cancelled' }
  const title = zh ? '任务依赖图' : 'Task dependencies'
  const edit = zh ? '在对话中修改依赖' : 'Edit dependencies in chat'
  return (
    <section className="project-dependency-graph" aria-label={title}>
      <strong>{title}</strong>
      {graph.levels.map(level => (
        <div className="project-dependency-level" key={level[0]}>
          {level.length > 1 && <small>{zh ? '同层无相互依赖，可并行' : 'Independent at this level · potentially parallel'}</small>}
          {level.map(id => {
            const node = graph.byId.get(id)
            if (!node) return null
            const pending = node.status === 'pending'
            const blocked = pending && graph.unmet.has(id)
            return (
              <article key={id} data-task-id={id} data-state={blocked ? 'blocked' : node.status}>
                {node.dependsOn.length > 0 && (
                  <div className="project-dependency-parents">
                    <span>{zh ? '前置' : 'Requires'}</span>
                    {Array.from(new Set(node.dependsOn)).sort().map(parent => (
                      <button type="button" key={parent} onClick={() => onLocate(parent)}>
                        {graph.byId.get(parent)?.task}
                      </button>
                    ))}
                    <span aria-hidden="true">↓</span>
                  </div>
                )}
                <button type="button" onClick={() => onLocate(id)}>{node.task}</button>
                <span>{blocked ? (zh ? '已阻塞' : 'Blocked') : labels[node.status]}</span>
                {pending && onEditDependencies && (
                  <button type="button" aria-label={`${edit} · ${node.task}`} onClick={() => onEditDependencies(id)}>
                    {edit}
                  </button>
                )}
              </article>
            )
          })}
        </div>
      ))}
    </section>
  )
}
