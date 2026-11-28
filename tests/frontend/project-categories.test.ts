import { describe, expect, it } from 'vitest'
import type { ProjectRecord } from '../../src/types/api'
import {
  buildProjectCategoryTree,
  categoryDescendantIds,
  deleteProjectCategory,
  filterProjectCategoryTree,
  sanitizeProjectCategoryState,
  type ProjectCategoryState,
} from '../../src/lib/project-categories'

const project = (id: string): ProjectRecord => ({
  id, harness: 'omp', name: id, path: `C:\\${id}`, folders: [`C:\\${id}`], primaryFolder: `C:\\${id}`,
  pinned: false, createdAt: '2026-01-01T00:00:00.000Z', lastOpenedAt: '2026-01-01T00:00:00.000Z', sessionCount: 0,
})

describe('project categories', () => {
  const state: ProjectCategoryState = {
    categories: [
      { id: 'coding', name: 'AI Coding' },
      { id: 'agents', name: 'Agents', parentId: 'coding' },
      { id: 'research', name: 'Research', parentId: 'coding' },
    ],
    projectCategoryIds: { alpha: 'agents', beta: 'research' },
    collapsedIds: ['research'],
  }

  it('builds a nested file-tree structure while preserving project order', () => {
    const tree = buildProjectCategoryTree([project('beta'), project('alpha'), project('root')], state)
    expect(tree.roots.map(({ name }) => name)).toEqual(['AI Coding'])
    expect(tree.roots[0].children.map(({ name }) => name)).toEqual(['Agents', 'Research'])
    expect(tree.roots[0].children[0].projects.map(({ id }) => id)).toEqual(['alpha'])
    expect(tree.uncategorized.map(({ id }) => id)).toEqual(['root'])
  })

  it('promotes child categories and unassigns projects when deleting a category', () => {
    const next = deleteProjectCategory(state, 'coding')
    expect(next.categories.map(({ parentId }) => parentId)).toEqual([undefined, undefined])
    expect(next.projectCategoryIds).toEqual({ alpha: 'agents', beta: 'research' })
    expect(categoryDescendantIds(state.categories, 'coding')).toEqual(new Set(['agents', 'research']))
  })

  it('keeps matching category ancestors when filtering', () => {
    const tree = buildProjectCategoryTree([project('alpha')], state)
    const filtered = filterProjectCategoryTree(tree.roots, 'Agents')
    expect(filtered.map(({ name }) => name)).toEqual(['AI Coding'])
    expect(filtered[0].children.map(({ name }) => name)).toEqual(['Agents'])
    expect(filtered[0].children[0].projects.map(({ id }) => id)).toEqual(['alpha'])
  })

  it('sanitizes malformed and cyclic persisted data', () => {
    const next = sanitizeProjectCategoryState({
      categories: [
        { id: 'a', name: '  A  ', parentId: 'b' },
        { id: 'b', name: 'B', parentId: 'a' },
        { id: 'a', name: 'duplicate' },
        { id: 'empty', name: '   ' },
      ],
      projectCategoryIds: { p: 'a', missing: 'nope' },
      collapsedIds: ['a', 'nope', 'a'],
    })
    expect(next.categories).toEqual([{ id: 'a', name: 'A' }, { id: 'b', name: 'B', parentId: 'a' }])
    expect(next.projectCategoryIds).toEqual({ p: 'a' })
    expect(next.collapsedIds).toEqual(['a'])
  })
})
