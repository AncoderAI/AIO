import type { ProjectRecord } from '@/types/api'

export interface ProjectCategory {
  id: string
  name: string
  parentId?: string
}

export interface ProjectCategoryState {
  categories: ProjectCategory[]
  projectCategoryIds: Record<string, string>
  collapsedIds: string[]
}

export interface ProjectCategoryNode extends ProjectCategory {
  children: ProjectCategoryNode[]
  projects: ProjectRecord[]
}

export type ProjectCategoryDisplayRow =
  | { kind: 'category'; category: ProjectCategoryNode; depth: number }
  | { kind: 'project'; project: ProjectRecord; depth: number }

export const PROJECT_CATEGORIES_STORAGE_KEY = 'aio.project-categories.v1'

export const EMPTY_PROJECT_CATEGORY_STATE: ProjectCategoryState = {
  categories: [],
  projectCategoryIds: {},
  collapsedIds: [],
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function normalizeProjectCategoryName(value: string): string {
  return value.trim().replace(/\s+/g, ' ').slice(0, 80)
}

export function sanitizeProjectCategoryState(value: unknown): ProjectCategoryState {
  if (!isRecord(value)) return EMPTY_PROJECT_CATEGORY_STATE
  const rawCategories = Array.isArray(value.categories) ? value.categories : []
  const categories: ProjectCategory[] = []
  const ids = new Set<string>()
  for (const item of rawCategories) {
    if (!isRecord(item) || typeof item.id !== 'string' || ids.has(item.id) || typeof item.name !== 'string') continue
    const name = normalizeProjectCategoryName(item.name)
    if (!item.id || !name) continue
    ids.add(item.id)
    categories.push({ id: item.id, name, parentId: typeof item.parentId === 'string' ? item.parentId : undefined })
  }
  const parents = new Map(categories.map((category) => [category.id, category.parentId]))
  for (const category of categories) {
    if (!category.parentId || !ids.has(category.parentId) || category.parentId === category.id) {
      delete category.parentId
      continue
    }
    const visited = new Set([category.id])
    let current: string | undefined = category.parentId
    while (current) {
      if (visited.has(current)) {
        delete category.parentId
        parents.set(category.id, undefined)
        break
      }
      visited.add(current)
      current = parents.get(current)
    }
  }
  const projectCategoryIds: Record<string, string> = {}
  if (isRecord(value.projectCategoryIds)) {
    for (const [projectId, categoryId] of Object.entries(value.projectCategoryIds)) {
      if (typeof categoryId === 'string' && ids.has(categoryId)) projectCategoryIds[projectId] = categoryId
    }
  }
  const collapsedIds = Array.isArray(value.collapsedIds)
    ? [...new Set(value.collapsedIds.filter((id): id is string => typeof id === 'string' && ids.has(id)))]
    : []
  return { categories, projectCategoryIds, collapsedIds }
}

export function readProjectCategoryState(storage: Pick<Storage, 'getItem'> = window.localStorage): ProjectCategoryState {
  try {
    return sanitizeProjectCategoryState(JSON.parse(storage.getItem(PROJECT_CATEGORIES_STORAGE_KEY) ?? 'null'))
  } catch {
    return EMPTY_PROJECT_CATEGORY_STATE
  }
}

export function writeProjectCategoryState(
  state: ProjectCategoryState,
  storage: Pick<Storage, 'setItem'> = window.localStorage,
): void {
  try {
    storage.setItem(PROJECT_CATEGORIES_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // A restricted WebView may disable local storage. The current session still keeps the structure.
  }
}

export function buildProjectCategoryTree(
  projects: ProjectRecord[],
  state: ProjectCategoryState,
): { roots: ProjectCategoryNode[]; uncategorized: ProjectRecord[] } {
  const nodes = new Map<string, ProjectCategoryNode>(state.categories.map((category) => [category.id, { ...category, children: [], projects: [] }]))
  const roots: ProjectCategoryNode[] = []
  for (const category of state.categories) {
    const node = nodes.get(category.id)!
    const parent = category.parentId ? nodes.get(category.parentId) : undefined
    if (parent) parent.children.push(node)
    else roots.push(node)
  }
  const uncategorized: ProjectRecord[] = []
  for (const project of projects) {
    const category = nodes.get(state.projectCategoryIds[project.id])
    if (category) category.projects.push(project)
    else uncategorized.push(project)
  }
  return { roots, uncategorized }
}

export function flattenProjectCategoryTree(
  roots: ProjectCategoryNode[],
  uncategorized: ProjectRecord[],
  collapsedIds: ReadonlySet<string>,
  expandAll = false,
): ProjectCategoryDisplayRow[] {
  const rows: ProjectCategoryDisplayRow[] = []
  const append = (node: ProjectCategoryNode, depth: number) => {
    rows.push({ kind: 'category', category: node, depth })
    if (!expandAll && collapsedIds.has(node.id)) return
    for (const child of node.children) append(child, depth + 1)
    for (const project of node.projects) rows.push({ kind: 'project', project, depth: depth + 1 })
  }
  for (const root of roots) append(root, 0)
  for (const project of uncategorized) rows.push({ kind: 'project', project, depth: 0 })
  return rows
}

export function filterProjectCategoryTree(roots: ProjectCategoryNode[], query: string): ProjectCategoryNode[] {
  const normalized = query.trim().toLocaleLowerCase()
  if (!normalized) return roots
  const filter = (node: ProjectCategoryNode): ProjectCategoryNode | undefined => {
    const children = node.children.map(filter).filter((child): child is ProjectCategoryNode => Boolean(child))
    if (!node.projects.length && !children.length && !node.name.toLocaleLowerCase().includes(normalized)) return undefined
    return { ...node, children }
  }
  return roots.map(filter).filter((node): node is ProjectCategoryNode => Boolean(node))
}

export function categoryDescendantIds(categories: ProjectCategory[], categoryId: string): Set<string> {
  const result = new Set<string>()
  let changed = true
  while (changed) {
    changed = false
    for (const category of categories) {
      if (category.id !== categoryId && (category.parentId === categoryId || (category.parentId && result.has(category.parentId))) && !result.has(category.id)) {
        result.add(category.id)
        changed = true
      }
    }
  }
  return result
}

export function deleteProjectCategory(state: ProjectCategoryState, categoryId: string): ProjectCategoryState {
  const category = state.categories.find((candidate) => candidate.id === categoryId)
  if (!category) return state
  const categories = state.categories
    .filter((candidate) => candidate.id !== categoryId)
    .map((candidate) => candidate.parentId === categoryId ? { ...candidate, parentId: category.parentId } : candidate)
  const projectCategoryIds = Object.fromEntries(
    Object.entries(state.projectCategoryIds).filter(([, assignedId]) => assignedId !== categoryId),
  )
  return {
    categories,
    projectCategoryIds,
    collapsedIds: state.collapsedIds.filter((id) => id !== categoryId),
  }
}
