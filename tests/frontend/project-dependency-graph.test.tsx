// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectDependencyGraph, type ProjectDependencyTask } from '../../src/components/ProjectDependencyGraph'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

function task(id: string, dependsOn: string[] = [], status: ProjectDependencyTask['status'] = 'pending'): ProjectDependencyTask {
  return { id, task: `Task ${id}`, dependsOn, status }
}

describe('ProjectDependencyGraph', () => {
  let container: HTMLDivElement
  let root: Root
  const locate = vi.fn()
  const edit = vi.fn()

  beforeEach(() => {
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    locate.mockClear()
    edit.mockClear()
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  function render(tasks: ProjectDependencyTask[], locale = 'en') {
    act(() => root.render(
      <ProjectDependencyGraph tasks={tasks} locale={locale} onLocate={locate} onEditDependencies={edit} />,
    ))
  }

  function card(id: string) {
    const element = container.querySelector<HTMLElement>(`article[data-task-id="${id}"]`)
    if (!element) throw new Error(`Missing task ${id}`)
    return element
  }

  it('keeps parallel branches and join edges stable across reordered refreshes', () => {
    const tasks = [task('d', ['c', 'b', 'b']), task('c', ['a']), task('a'), task('b', ['a'])]
    render(tasks)
    expect(card('b').parentElement).toBe(card('c').parentElement)
    expect(card('b').parentElement).not.toBe(card('a').parentElement)
    expect(container.textContent).toContain('parallel')
    const parents = card('d').querySelectorAll<HTMLButtonElement>('.project-dependency-parents button')
    expect(Array.from(parents, button => button.textContent)).toEqual(['Task b', 'Task c'])
    const original = container.innerHTML
    render([...tasks].reverse())
    expect(container.innerHTML).toBe(original)
  })

  it('blocks descendants on failure and through retry until all parents are accepted', () => {
    for (const status of ['failed', 'running', 'review', 'accepted'] as const) {
      render([task('a', [], status), task('b', ['a', 'c']), task('c', [], 'accepted'), task('d', ['b']), task('e')])
      expect(card('b').dataset.state).toBe(status === 'accepted' ? 'pending' : 'blocked')
      expect(card('d').dataset.state).toBe('blocked')
      expect(card('e').dataset.state).toBe('pending')
    }
    render([task('a', [], 'accepted'), task('b', ['a'], 'accepted'), task('d', ['b'])])
    expect(card('d').dataset.state).toBe('pending')
  })

  it('locates exact IDs and requests chat edits only for unstarted tasks without changing edges', () => {
    render([task('A', [], 'failed'), task('a', ['A']), task('running', [], 'running')], 'zh-CN')
    expect(card('a').textContent).toContain('已阻塞')
    expect(container.querySelectorAll('button[aria-label]')).toHaveLength(1)
    const buttons = card('a').querySelectorAll('button')
    act(() => {
      buttons[0].click()
      buttons[1].click()
      buttons[2].click()
    })
    expect(locate.mock.calls).toEqual([['A'], ['a']])
    expect(edit.mock.calls).toEqual([['a']])
    expect(card('a').dataset.state).toBe('blocked')
    render([task('a')])
    expect(card('a').dataset.state).toBe('pending')
    expect(card('a').textContent).not.toContain('Task A')
  })

  it('withholds actions for malformed snapshots, including cycles alongside valid roots', () => {
    for (const invalid of [
      [task('a', ['a'])],
      [task('a', ['b']), task('b', ['a']), task('c')],
      [task('a', ['missing'])],
      [task('a'), task('a')],
      [task(' ')],
    ]) {
      render(invalid)
      expect(container.querySelector('[role="alert"]')).not.toBeNull()
      expect(container.querySelector('button')).toBeNull()
    }
    render([])
    expect(container.textContent).toBe('No tasks yet')
  })
})
