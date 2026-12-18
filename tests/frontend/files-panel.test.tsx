// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  FilesPanel,
  buildTreeFromEntries,
  buildProjectTree,
  filterFileTree,
  flattenVisibleTree,
  collectDirectoryIds,
} from '../../src/components/inspector/FilesPanel'
import type { GitStatus, ProjectFileEntry, ProjectRecord } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  Reflect.deleteProperty(window, 'prime')
  vi.restoreAllMocks()
})

async function enter(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

// Lets pending IPC-mock promises (and the state updates chained after them) settle.
async function flush() {
  await Promise.resolve()
  await Promise.resolve()
}

function findTreeItem(el: HTMLElement, name: string): HTMLButtonElement {
  const match = [...el.querySelectorAll<HTMLButtonElement>('.file-tree__item')].find(
    (item) => item.querySelector('.file-tree__name')?.textContent === name,
  )
  if (!match) throw new Error(`no tree item named ${name}`)
  return match
}

// Simulates the backend's non-recursive listDirectory by slicing a flat, fully-recursive
// entries fixture down to the immediate children of whichever directory is requested.
function makeListDirectory(entries: ProjectFileEntry[]) {
  return vi.fn(async (root: string, directory: string) => {
    const prefix = directory === root ? '' : `${directory.slice(root.length + 1)}/`
    const seen = new Set<string>()
    const children: ProjectFileEntry[] = []
    for (const entry of entries) {
      if (prefix && !entry.path.startsWith(prefix)) continue
      const rest = prefix ? entry.path.slice(prefix.length) : entry.path
      if (!rest || rest.includes('/') || seen.has(rest)) continue
      seen.add(rest)
      children.push(entry)
    }
    return { entries: children, skipped: 0, truncated: false }
  })
}

const sampleEntries: ProjectFileEntry[] = [
  { path: 'src', type: 'directory' },
  { path: 'src/components', type: 'directory' },
  { path: 'src/components/chat', type: 'directory' },
  { path: 'src/components/chat/AgentProgress.tsx', type: 'file' },
  { path: 'src/components/chat/ChatPanel.tsx', type: 'file' },
  { path: 'src/components/layout', type: 'directory' },
  { path: 'src/components/layout/AppLayout.tsx', type: 'file' },
  { path: 'src/components/terminal', type: 'directory' },
  { path: 'package.json', type: 'file' },
  { path: 'README.md', type: 'file' },
]

const sampleProject: ProjectRecord = {
  id: 'test-project',
  harness: 'omp',
  name: 'test-project',
  path: '/workspace/test-project',
  folders: ['/workspace/test-project'],
  primaryFolder: '/workspace/test-project',
  pinned: false,
  createdAt: new Date().toISOString(),
  lastOpenedAt: new Date().toISOString(),
  sessionCount: 1,
}

const emptyGit: GitStatus = { isRepo: true, files: [] }

describe('FilesPanel tree building logic', () => {
  it('builds a hierarchical tree with proper depths and ordering', () => {
    const tree = buildTreeFromEntries(sampleEntries, '/workspace/test-project', 0)

    // Top-level should have 'src' (dir), 'package.json' (file), 'README.md' (file)
    // Directories first, then files sorted alphabetically
    expect(tree.map((n) => ({ name: n.name, type: n.type, depth: n.depth }))).toEqual([
      { name: 'src', type: 'directory', depth: 0 },
      { name: 'package.json', type: 'file', depth: 0 },
      { name: 'README.md', type: 'file', depth: 0 },
    ])

    // Inside 'src'
    const srcNode = tree[0]
    expect(srcNode.children.map((n) => ({ name: n.name, type: n.type, depth: n.depth }))).toEqual([
      { name: 'components', type: 'directory', depth: 1 },
    ])

    // Inside 'src/components'
    const componentsNode = srcNode.children[0]
    expect(
      componentsNode.children.map((n) => ({ name: n.name, type: n.type, depth: n.depth })),
    ).toEqual([
      { name: 'chat', type: 'directory', depth: 2 },
      { name: 'layout', type: 'directory', depth: 2 },
      { name: 'terminal', type: 'directory', depth: 2 },
    ])

    // Inside 'src/components/chat'
    const chatNode = componentsNode.children[0]
    expect(
      chatNode.children.map((n) => ({ name: n.name, type: n.type, depth: n.depth })),
    ).toEqual([
      { name: 'AgentProgress.tsx', type: 'file', depth: 3 },
      { name: 'ChatPanel.tsx', type: 'file', depth: 3 },
    ])
  })

  it('creates ancestor directory placeholders if missing from listing', () => {
    const entries: ProjectFileEntry[] = [
      { path: 'a/b/c/deep.txt', type: 'file' },
    ]
    const tree = buildTreeFromEntries(entries, '/root', 0)
    expect(tree.length).toBe(1)
    expect(tree[0].name).toBe('a')
    expect(tree[0].type).toBe('directory')
    expect(tree[0].children[0].name).toBe('b')
    expect(tree[0].children[0].children[0].name).toBe('c')
    expect(tree[0].children[0].children[0].children[0].name).toBe('deep.txt')
    expect(tree[0].children[0].children[0].children[0].depth).toBe(3)
  })

  it('normalizes slashes while preserving backslashes in POSIX filenames', () => {
    const entries: ProjectFileEntry[] = [
      { path: '/src///components/chat/', type: 'directory' },
      { path: '/src///components/chat/AgentProgress.tsx', type: 'file' },
      { path: 'weird\\name.txt', type: 'file' },
    ]
    const tree = buildTreeFromEntries(entries, '/workspace', 0)
    expect(tree.length).toBe(2)
    expect(tree[0].name).toBe('src')
    expect(tree[0].children[0].name).toBe('components')
    expect(tree[0].children[0].children[0].name).toBe('chat')
    expect(tree[0].children[0].children[0].children[0].name).toBe('AgentProgress.tsx')
    expect(tree[0].children[0].children[0].children[0].depth).toBe(3)
    expect(tree[1]).toMatchObject({
      name: 'weird\\name.txt',
      path: 'weird\\name.txt',
      fullPath: '/workspace/weird\\name.txt',
      type: 'file',
      depth: 0,
    })
  })

  it('filters tree nodes keeping matching files and their ancestors', () => {
    const tree = buildTreeFromEntries(sampleEntries, '/workspace/test-project', 0)
    const filtered = filterFileTree(tree, 'AgentProgress')

    expect(filtered.length).toBe(1)
    expect(filtered[0].name).toBe('src')
    expect(filtered[0].children.length).toBe(1)
    expect(filtered[0].children[0].name).toBe('components')
    expect(filtered[0].children[0].children[0].name).toBe('chat')
    expect(filtered[0].children[0].children[0].children[0].name).toBe('AgentProgress.tsx')
  })

  it('flattens visible nodes respecting expanded directories', () => {
    const tree = buildTreeFromEntries(sampleEntries, '/workspace/test-project', 0)
    const allDirIds = collectDirectoryIds(tree)

    // All collapsed by default
    const allCollapsed = flattenVisibleTree(tree, new Set(), false)
    expect(allCollapsed.map((n) => n.name)).toEqual([
      'src',
      'package.json',
      'README.md',
    ])

    // Expand only 'src'
    const srcId = '/workspace/test-project\0src'
    const srcExpanded = flattenVisibleTree(tree, new Set([srcId]), false)
    expect(srcExpanded.map((n) => n.name)).toEqual([
      'src',
      'components',
      'package.json',
      'README.md',
    ])

    // Expand all
    const allVisible = flattenVisibleTree(tree, allDirIds, false)
    expect(allVisible.map((n) => n.name)).toEqual([
      'src',
      'components',
      'chat',
      'AgentProgress.tsx',
      'ChatPanel.tsx',
      'layout',
      'AppLayout.tsx',
      'terminal',
      'package.json',
      'README.md',
    ])
  })

  it('builds multi-root tree with top-level root folders', () => {
    const groups = [
      {
        root: '/workspace/client',
        listing: {
          entries: [{ path: 'App.tsx', type: 'file' as const }],
          skipped: 0,
        },
      },
      {
        root: '/workspace/server',
        listing: {
          entries: [{ path: 'index.ts', type: 'file' as const }],
          skipped: 0,
        },
      },
    ]
    const tree = buildProjectTree(groups, '/workspace/client')
    expect(tree.length).toBe(2)
    expect(tree[0].name).toBe('client')
    expect(tree[0].depth).toBe(0)
    expect(tree[0].children[0].name).toBe('App.tsx')
    expect(tree[0].children[0].depth).toBe(1)
    expect(tree[1].name).toBe('server')
    expect(tree[1].depth).toBe(0)
    expect(tree[1].children[0].name).toBe('index.ts')
    expect(tree[1].children[0].depth).toBe(1)
  })
})

describe('FilesPanel component', () => {
  it('renders empty state when no project is provided', async () => {
    await act(async () => {
      root.render(<FilesPanel git={emptyGit} onReveal={vi.fn()} />)
    })
    expect(container.textContent).toContain('No project files')
    expect(container.textContent).toContain('Choose a local project to inspect files.')
  })

  it('renders files in a hierarchical tree, lazily fetching each folder on click', async () => {
    const listDirectory = makeListDirectory(sampleEntries)
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { projects: { listDirectory } },
    })

    const onReveal = vi.fn()
    await act(async () => {
      root.render(<FilesPanel project={sampleProject} git={emptyGit} onReveal={onReveal} />)
      await flush()
    })

    expect(listDirectory).toHaveBeenCalledWith('/workspace/test-project', '/workspace/test-project', 'omp')

    // Root button should show project name
    const treeRoot = container.querySelector('.tree-root')
    expect(treeRoot?.textContent).toContain('test-project')

    // Initially collapsed by default: top-level files and folders only, none fetched yet
    const initialItems = [...container.querySelectorAll<HTMLButtonElement>('.file-tree__item')]
    const initialNames = initialItems.map((el) => el.querySelector('.file-tree__name')?.textContent)

    expect(initialNames).toEqual([
      'src',
      'package.json',
      'README.md',
    ])

    // Indentation depth feeds the CSS calc for top-level rows
    const srcButton = initialItems[0]
    expect(srcButton.style.getPropertyValue('--file-tree-depth')).toBe('0')
    expect(srcButton.querySelector('.file-tree__icon svg')).not.toBeNull()
    expect(initialItems.slice(1).every((item) => !item.querySelector('svg'))).toBe(true)

    // Clicking 'src' fetches and expands it -> 'components' appears
    await act(async () => {
      srcButton.click()
      await flush()
    })
    expect(listDirectory).toHaveBeenCalledWith('/workspace/test-project', '/workspace/test-project/src', 'omp')

    const afterSrcItems = [...container.querySelectorAll<HTMLButtonElement>('.file-tree__item')]
    const afterSrcNames = afterSrcItems.map((el) => el.querySelector('.file-tree__name')?.textContent)
    expect(afterSrcNames).toEqual([
      'src',
      'components',
      'package.json',
      'README.md',
    ])

    const componentsButton = afterSrcItems[1]
    expect(componentsButton.style.getPropertyValue('--file-tree-depth')).toBe('1')

    // Clicking 'components' fetches and expands it -> chat, layout, terminal appear
    await act(async () => {
      componentsButton.click()
      await flush()
    })

    const afterComponentsItems = [...container.querySelectorAll<HTMLButtonElement>('.file-tree__item')]
    const afterComponentsNames = afterComponentsItems.map((el) => el.querySelector('.file-tree__name')?.textContent)
    expect(afterComponentsNames).toEqual([
      'src',
      'components',
      'chat',
      'layout',
      'terminal',
      'package.json',
      'README.md',
    ])

    const chatButton = afterComponentsItems[2]
    expect(chatButton.style.getPropertyValue('--file-tree-depth')).toBe('2')

    // Clicking 'chat' fetches and expands it -> AgentProgress.tsx, ChatPanel.tsx appear
    await act(async () => {
      chatButton.click()
      await flush()
    })

    const afterChatItems = [...container.querySelectorAll<HTMLButtonElement>('.file-tree__item')]
    const agentProgressButton = afterChatItems[3]
    expect(agentProgressButton.querySelector('.file-tree__name')?.textContent).toBe('AgentProgress.tsx')
    expect(agentProgressButton.style.getPropertyValue('--file-tree-depth')).toBe('3')
    expect(agentProgressButton.querySelector('svg')).toBeNull()

    // Double clicking file reveals it in the system file manager. A single click is reserved for preview.
    act(() => agentProgressButton.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
    expect(onReveal).toHaveBeenCalledWith('/workspace/test-project/src/components/chat/AgentProgress.tsx')

    // Double clicking folder reveals folder
    act(() => {
      componentsButton.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    expect(onReveal).toHaveBeenCalledWith('/workspace/test-project/src/components')
  })

  it('keeps the tree visible while opening, switching, and closing a read-only preview', async () => {
    const listDirectory = makeListDirectory(sampleEntries)
    const onPreviewVisibilityChange = vi.fn()
    const openCodeFile = vi.fn(async (_root: string, path: string) => path.endsWith('README.md')
      ? { id: 'file-2', fileName: 'README.md', byteLength: 8, totalLines: 1, kind: 'markdown' as const }
      : { id: 'file-1', fileName: 'package.json', byteLength: 40, totalLines: 3, kind: 'json' as const })
    const readCodeLines = vi.fn(async (id: string) => ({
      start: 0,
      lines: id === 'file-2' ? ['# Readme'] : ['x'.repeat(5_000), '  "name": "test"', '}'],
    }))
    const closeCodeFile = vi.fn(async () => undefined)
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { projects: { listDirectory, openCodeFile, readCodeLines, closeCodeFile } },
    })

    const renderPane = (visible: boolean) => act(async () => {
      root.render(<FilesPanel project={sampleProject} git={emptyGit} visible={visible} onPreviewVisibilityChange={onPreviewVisibilityChange} onReveal={vi.fn()} />)
      await flush()
    })
    await renderPane(true)
    await act(async () => {
      findTreeItem(container, 'package.json').click()
      await flush()
    })

    expect(openCodeFile).toHaveBeenCalledWith('/workspace/test-project', '/workspace/test-project/package.json')
    expect(readCodeLines).toHaveBeenCalledWith('file-1', 0, 96)
    expect(container.querySelector('[data-testid="read-only-code-viewer"][data-ready="true"]')).not.toBeNull()
    const tree = container.querySelector('.file-tree')
    expect(tree).not.toBeNull()
    expect(findTreeItem(container, 'package.json').getAttribute('aria-current')).toBe('true')
    expect(container.querySelector('[data-testid="code-viewer-scroll"]')?.textContent).toContain('"name": "test"')
    expect(container.querySelector('[data-testid="code-viewer-scroll"]')?.textContent).toContain('904 columns omitted')

    expect(container.querySelector('.code-viewer__modes')).toBeNull()
    expect(container.querySelector('.code-viewer__toolbar small')).toBeNull()

    await act(async () => {
      findTreeItem(container, 'README.md').click()
      await flush()
    })
    expect(closeCodeFile).toHaveBeenCalledWith('file-1')
    expect(container.querySelector('.file-tree')).toBe(tree)
    expect(findTreeItem(container, 'package.json').hasAttribute('aria-current')).toBe(false)
    expect(findTreeItem(container, 'README.md').getAttribute('aria-current')).toBe('true')
    expect(container.querySelector('[data-testid="code-viewer-scroll"]')?.textContent).toContain('# Readme')

    await renderPane(false)
    expect(container.querySelector('[data-testid="read-only-code-viewer"]')).toBeNull()
    expect(closeCodeFile).toHaveBeenCalledWith('file-2')
    await renderPane(true)
    expect([...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual(['package.json', 'README.md'])
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('README.md')
    expect(container.querySelector('[data-testid="code-viewer-scroll"]')?.textContent).toContain('# Readme')
    const restoredTree = container.querySelector('.file-tree')
    await act(async () => { container.querySelector<HTMLButtonElement>('.file-preview-tab.is-active .file-preview-tab__close')!.click(); await flush() })
    expect(closeCodeFile).toHaveBeenCalledWith('file-2')
    expect(container.querySelector('.file-tree')).toBe(restoredTree)
    expect(container.querySelector('[data-testid="code-viewer-scroll"]')?.textContent).toContain('"name": "test"')
    await act(async () => container.querySelector<HTMLButtonElement>('.file-preview-tab.is-active .file-preview-tab__close')!.click())
    expect(closeCodeFile).toHaveBeenCalledWith('file-1')
    expect(container.querySelector('[data-testid="read-only-code-viewer"]')).toBeNull()
    expect(onPreviewVisibilityChange.mock.calls).toEqual([[false], [true], [false], [true], [false]])
  })

  it('renders Markdown as paged source without creating image or link elements', async () => {
    const listDirectory = makeListDirectory(sampleEntries)
    const markdown = '# Guide\n\n[external](https://example.test)\n\n![image](https://example.test/image.png)\n\n<img src="https://example.test/raw.png">'
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { projects: {
        listDirectory,
        openCodeFile: vi.fn(async () => ({ id: 'readme', fileName: 'README.md', byteLength: markdown.length, totalLines: 7, kind: 'markdown' as const })),
        readCodeLines: vi.fn(async () => ({ start: 0, lines: markdown.split('\n') })),
        closeCodeFile: vi.fn(async () => undefined),
      } },
    })
    await act(async () => {
      root.render(<FilesPanel project={sampleProject} git={emptyGit} onReveal={vi.fn()} />)
      await flush()
    })
    await act(async () => {
      findTreeItem(container, 'README.md').click()
      await flush()
    })
    const preview = container.querySelector('[data-testid="code-viewer-scroll"]')!
    expect(preview.textContent).toContain('Guide')
    expect(preview.textContent).toContain('external')
    expect(preview.querySelector('img')).toBeNull()
    expect(preview.querySelector('a')).toBeNull()
  })

  it('keeps large Markdown on the bounded paged source path', async () => {
    const listDirectory = makeListDirectory(sampleEntries)
    const readCodeText = vi.fn(async () => '# should not be read')
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { projects: {
        listDirectory,
        openCodeFile: vi.fn(async () => ({ id: 'large-readme', fileName: 'README.md', byteLength: 17 * 1024, totalLines: 600, kind: 'markdown' as const })),
        readCodeLines: vi.fn(async () => ({ start: 0, lines: ['# Guide'] })),
        closeCodeFile: vi.fn(async () => undefined),
      } },
    })
    await act(async () => {
      root.render(<FilesPanel project={sampleProject} git={emptyGit} onReveal={vi.fn()} />)
      await flush()
    })
    await act(async () => {
      findTreeItem(container, 'README.md').click()
      await flush()
    })

    expect(readCodeText).not.toHaveBeenCalled()
    expect(container.querySelector('[data-testid="code-viewer-scroll"]')?.textContent).toContain('# Guide')
    expect(container.querySelector('[data-viewer-mode]')).toBeNull()
  })

  it('does not refetch a folder that is collapsed and re-expanded', async () => {
    const listDirectory = makeListDirectory(sampleEntries)
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { projects: { listDirectory } },
    })

    await act(async () => {
      root.render(<FilesPanel project={sampleProject} git={emptyGit} onReveal={vi.fn()} />)
      await flush()
    })

    await act(async () => {
      findTreeItem(container, 'src').click() // expand + fetch
      await flush()
    })
    expect(listDirectory).toHaveBeenCalledTimes(2) // root + src

    act(() => { findTreeItem(container, 'src').click() }) // collapse, no fetch
    act(() => { findTreeItem(container, 'src').click() }) // re-expand, already loaded
    expect(listDirectory).toHaveBeenCalledTimes(2)

    expect([...container.querySelectorAll('.file-tree__name')].map((el) => el.textContent)).toEqual([
      'src',
      'components',
      'package.json',
      'README.md',
    ])
  })

  it('reconciles additions, removals and renames only while the tree is open', async () => {
    vi.useFakeTimers()
    try {
      const entries = [...sampleEntries]
      const listDirectory = makeListDirectory(entries)
      const openCodeFile = vi.fn(async () => ({ id: 'readme', fileName: 'README.md', byteLength: 12, totalLines: 1, kind: 'markdown' as const }))
      const readCodeLines = vi.fn(async () => ({ start: 0, lines: ['# Readme'] }))
      const closeCodeFile = vi.fn(async () => undefined)
      Object.defineProperty(window, 'prime', {
        configurable: true,
        value: { projects: { listDirectory, openCodeFile, readCodeLines, closeCodeFile } },
      })
      const renderPane = (visible: boolean) => act(async () => {
        root.render(<FilesPanel project={sampleProject} git={emptyGit} visible={visible} onReveal={vi.fn()} />)
        await flush()
      })
      const advanceRefresh = () => act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      const names = () => [...container.querySelectorAll('.file-tree__name')].map((node) => node.textContent)

      await renderPane(false)
      await advanceRefresh()
      expect(listDirectory).not.toHaveBeenCalled()
      await renderPane(true)
      await act(async () => findTreeItem(container, 'src').click())
      await act(async () => findTreeItem(container, 'README.md').click())
      listDirectory.mockClear()
      entries.push({ path: 'src/new.html', type: 'file' }, { path: 'created.txt', type: 'file' })
      entries.splice(entries.findIndex(({ path }) => path === 'package.json'), 1, { path: 'renamed.json', type: 'file' })
      await act(async () => { await vi.advanceTimersByTimeAsync(2_999) })
      expect(listDirectory).not.toHaveBeenCalled()
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })

      expect(listDirectory.mock.calls.map(([, directory]) => directory)).toEqual([sampleProject.primaryFolder, sampleProject.primaryFolder + '/src'])
      expect(names()).toEqual(expect.arrayContaining(['new.html', 'created.txt', 'renamed.json']))
      expect(names()).not.toContain('package.json')
      expect(findTreeItem(container, 'src').getAttribute('aria-expanded')).toBe('true')
      expect(findTreeItem(container, 'README.md').getAttribute('aria-current')).toBe('true')
      expect(openCodeFile).toHaveBeenCalledTimes(1)

      await renderPane(false)
      listDirectory.mockClear()
      entries.splice(entries.findIndex(({ path }) => path === 'src/new.html'), 1)
      entries.push({ path: 'src/added-while-closed.html', type: 'file' })
      await act(async () => { await vi.advanceTimersByTimeAsync(12_000) })
      expect(listDirectory).not.toHaveBeenCalled()

      await renderPane(true)
      expect(names()).toContain('added-while-closed.html')
      expect(names()).not.toContain('new.html')
      expect(findTreeItem(container, 'src').getAttribute('aria-expanded')).toBe('true')
      expect(findTreeItem(container, 'README.md').getAttribute('aria-current')).toBe('true')
      await act(async () => findTreeItem(container, 'src').click())
      listDirectory.mockClear()
      await advanceRefresh()
      expect(listDirectory.mock.calls.map(([, directory]) => directory)).toEqual([sampleProject.primaryFolder])
    } finally {
      vi.useRealTimers()
    }
  })

  it('displays git modification status for changed files as their folders are expanded', async () => {
    const listDirectory = makeListDirectory(sampleEntries)
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { projects: { listDirectory } },
    })

    const git: GitStatus = {
      isRepo: true,
      files: [
        { path: 'src/components/chat/AgentProgress.tsx', status: 'M', staged: false, additions: 5, deletions: 2 },
        { path: 'package.json', status: 'A', staged: true, additions: 10, deletions: 0 },
      ],
    }

    await act(async () => {
      root.render(<FilesPanel project={sampleProject} git={git} onReveal={vi.fn()} />)
      await flush()
    })

    // Root-level changed file is visible initially
    let statuses = [...container.querySelectorAll('.file-tree__status')].map((el) => el.textContent)
    expect(statuses).toEqual(['A'])

    // Drill down to the nested changed file, fetching each level on the way
    await act(async () => {
      findTreeItem(container, 'src').click()
      await flush()
    })
    await act(async () => {
      findTreeItem(container, 'components').click()
      await flush()
    })
    await act(async () => {
      findTreeItem(container, 'chat').click()
      await flush()
    })

    statuses = [...container.querySelectorAll('.file-tree__status')].map((el) => el.textContent)
    expect(statuses).toEqual(['M', 'A'])
  })

  it('searches files and opens path:line:column results in the preview', async () => {
    const listDirectory = makeListDirectory(sampleEntries)
    const searchProjectFiles = vi.fn(async () => ({ paths: ['src/components/chat/AgentProgress.tsx'], truncated: false }))
    const searchProjectCode = vi.fn(async () => ({ matches: [], truncated: false }))
    const openCodeFile = vi.fn(async () => ({ id: 'match', fileName: 'AgentProgress.tsx', byteLength: 30, totalLines: 50, kind: 'source' as const }))
    const readCodeLines = vi.fn(async () => ({ start: 16, lines: ['line 17', 'target value', 'line 19'] }))
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { projects: { listDirectory, searchProjectFiles, searchProjectCode, openCodeFile, readCodeLines, closeCodeFile: vi.fn(async () => undefined) } },
    })

    await act(async () => {
      root.render(<FilesPanel project={sampleProject} git={emptyGit} onReveal={vi.fn()} />)
      await flush()
    })
    expect(searchProjectFiles).not.toHaveBeenCalled()

    const searchInput = container.querySelector<HTMLInputElement>('[data-testid="project-search-input"]')!
    await enter(searchInput, 'src/components/chat/AgentProgress.tsx:18:4')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220))
      await flush()
    })

    expect(searchProjectFiles).toHaveBeenCalledWith('/workspace/test-project', 'src/components/chat/AgentProgress.tsx', expect.any(String))
    const result = container.querySelector<HTMLButtonElement>('[data-testid="project-search-result"]')!
    expect(result.textContent).toContain('AgentProgress.tsx')
    await act(async () => {
      result.click()
      await flush()
    })
    expect(openCodeFile).toHaveBeenCalledWith('/workspace/test-project', '/workspace/test-project/src/components/chat/AgentProgress.tsx')
    expect(readCodeLines).toHaveBeenCalledWith('match', 0, 96)
    await vi.waitFor(() => expect(container.querySelector('.code-viewer__line[aria-current="true"]')).not.toBeNull())
  })

  it('searches repository content, navigates to a match, and flags truncated results', async () => {
    const listDirectory = makeListDirectory(sampleEntries)
    const searchProjectFiles = vi.fn(async () => ({ paths: [], truncated: false }))
    const searchProjectCode = vi.fn(async () => ({ matches: [{ path: 'src/App.tsx', line: 42, column: 7, preview: 'const targetValue = true' }], truncated: true }))
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { projects: {
        listDirectory,
        searchProjectFiles,
        searchProjectCode,
        openCodeFile: vi.fn(async () => ({ id: 'code-match', fileName: 'App.tsx', byteLength: 80, totalLines: 80, kind: 'source' as const })),
        readCodeLines: vi.fn(async (_id: string, start: number) => ({ start, lines: Array.from({ length: 60 }, (_, index) => index === 24 ? 'const targetValue = true' : `line ${start + index + 1}`) })),
        closeCodeFile: vi.fn(async () => undefined),
      } },
    })

    await act(async () => {
      root.render(<FilesPanel project={sampleProject} git={emptyGit} onReveal={vi.fn()} />)
      await flush()
    })

    const searchInput = container.querySelector<HTMLInputElement>('[data-testid="project-search-input"]')!
    await enter(searchInput, 'targetValue')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220))
      await flush()
    })
    expect(searchProjectCode).toHaveBeenCalledWith('/workspace/test-project', 'targetValue', expect.any(String))
    const result = container.querySelector<HTMLButtonElement>('[data-testid="project-search-result"]')!
    expect(result.textContent).toContain('src/App.tsx:42:7')
    expect(result.textContent).toContain('targetValue')
    expect(container.textContent).toContain(
      'Search results are incomplete — this project has too many files to search in full.',
    )
    await act(async () => { result.click(); await flush() })
    await vi.waitFor(() => expect(container.querySelector('.code-viewer__line[aria-current="true"]')).not.toBeNull())
  })

  it('displays skipped folder message when skipped > 0', async () => {
    const listDirectory = vi.fn(async () => ({
      entries: [{ path: 'App.tsx', type: 'file' as const }],
      skipped: 2,
      truncated: false,
    }))
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { projects: { listDirectory } },
    })

    await act(async () => {
      root.render(<FilesPanel project={sampleProject} git={emptyGit} onReveal={vi.fn()} />)
      await flush()
    })

    expect(container.textContent).toContain('2 folders could not be read and were skipped.')
  })

  it('shows an inline error and leaves the tree intact when expanding one folder fails', async () => {
    const listDirectory = vi.fn(async (_root: string, directory: string) => {
      if (directory.endsWith('/src')) throw new Error('Permission denied')
      return { entries: sampleEntries.filter((entry) => !entry.path.includes('/')), skipped: 0, truncated: false }
    })
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { projects: { listDirectory } },
    })

    await act(async () => {
      root.render(<FilesPanel project={sampleProject} git={emptyGit} onReveal={vi.fn()} />)
      await flush()
    })

    await act(async () => {
      findTreeItem(container, 'src').click()
      await flush()
    })

    // The failed folder collapses back and shows an inline error; the rest of the tree survives.
    expect(container.querySelector('.file-tree__status--deleted')?.textContent).toBe('!')
    expect(findTreeItem(container, 'src').getAttribute('aria-expanded')).toBe('false')
    expect([...container.querySelectorAll('.file-tree__name')].map((el) => el.textContent)).toEqual([
      'src',
      'package.json',
      'README.md',
    ])
  })

  it('keeps bulk folder and refresh controls out of the file toolbar', async () => {
    const listDirectory = makeListDirectory(sampleEntries)
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { projects: { listDirectory } },
    })

    await act(async () => {
      root.render(<FilesPanel project={sampleProject} git={emptyGit} onReveal={vi.fn()} />)
      await flush()
    })

    expect(container.querySelector('button[aria-label="Expand all folders"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Collapse all folders"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Refresh project files"]')).toBeNull()
  })

  it('renders multi-root project folders in component', async () => {
    const multiProject: ProjectRecord = {
      ...sampleProject,
      folders: ['/workspace/frontend', '/workspace/backend'],
    }

    const listDirectory = vi.fn(async (root: string) => {
      if (root.includes('frontend')) {
        return { entries: [{ path: 'App.tsx', type: 'file' as const }], skipped: 0, truncated: false }
      }
      return { entries: [{ path: 'server.ts', type: 'file' as const }], skipped: 0, truncated: false }
    })
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { projects: { listDirectory } },
    })

    await act(async () => {
      root.render(<FilesPanel project={multiProject} git={emptyGit} onReveal={vi.fn()} />)
      await flush()
    })

    expect(container.querySelector('.tree-root')?.textContent).toContain('2 project folders')

    // Multi-root starts with root folders collapsed
    const initialNames = [
      ...container.querySelectorAll<HTMLButtonElement>('.file-tree__item'),
    ].map((el) => el.querySelector('.file-tree__name')?.textContent)
    expect(initialNames).toEqual(['frontend', 'backend'])
  })

  it('renders error banner if the initial listDirectory call fails', async () => {
    const listDirectory = vi.fn(async () => {
      throw new Error('Permission denied')
    })
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { projects: { listDirectory } },
    })

    await act(async () => {
      root.render(<FilesPanel project={sampleProject} git={emptyGit} onReveal={vi.fn()} />)
      await flush()
    })

    expect(container.textContent).toContain('Unable to list project files: Permission denied')
  })

  it('displays message when search query does not match any file', async () => {
    const listDirectory = makeListDirectory(sampleEntries)
    const searchProjectFiles = vi.fn(async () => ({ paths: [], truncated: false }))
    const searchProjectCode = vi.fn(async () => ({ matches: [], truncated: false }))
    Object.defineProperty(window, 'prime', {
      configurable: true,
      value: { projects: { listDirectory, searchProjectFiles, searchProjectCode } },
    })

    await act(async () => {
      root.render(<FilesPanel project={sampleProject} git={emptyGit} onReveal={vi.fn()} />)
      await flush()
    })

    const searchInput = container.querySelector<HTMLInputElement>('.files-search input')!
    await enter(searchInput, 'non-existent-file-name')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220))
    })

    expect(container.textContent).toContain('No files match “non-existent-file-name”.')
  })
})
