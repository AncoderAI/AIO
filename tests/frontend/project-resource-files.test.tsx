// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../src/lib/i18n'
import { PluginsPage } from '../../src/pages/PluginsPage'
import type { PrimeWorkApi } from '../../src/types/api'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/main', () => ({}))

type Resources = NonNullable<PrimeWorkApi['plugins']['resources']>
type Resource = Awaited<ReturnType<Resources>>[number]

const wiki = {
  id: 'wiki-search',
  title: 'Wiki search · Wiki 检索',
  version: '1.0.0',
  text: 'Wiki resource text',
}
const trace = {
  id: 'trace-summary',
  title: 'Trace summary · Trace 摘要',
  version: '1.0.0',
  text: 'Trace resource text',
}

function item(resource: typeof wiki | typeof trace, bound: boolean): Resource {
  return { ...resource, bound, ...(bound ? { text: resource.text } : {}) }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

function fileFrom(name: string, content: string, options: { size?: number; read?: () => Promise<ArrayBuffer> } = {}) {
  const bytes = new TextEncoder().encode(content)
  const file = new File([bytes], name)
  Object.defineProperty(file, 'arrayBuffer', { value: options?.read ?? (async () => bytes.buffer) })
  if (options?.size !== undefined) Object.defineProperty(file, 'size', { configurable: true, value: options.size })
  return file
}

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))

describe('project resource local file panels', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })
  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  const renderPage = async (resources: Resources, zh = false, projectId = 'a', path = '/repo') => act(async () => {
    root.render(<I18nProvider preference={zh ? 'zh-CN' : 'en'}>
      <PluginsPage resources={resources} projectId={projectId} activeProjectPath={path} harness="omp"
        skills={[]} warnings={[]} loading={false}
        askUserEnabled browserEnabled onSetAskUserEnabled={vi.fn()} onSetBrowserEnabled={vi.fn()}
        onOpenExternal={vi.fn()} onRefresh={vi.fn()} onInstall={vi.fn()} onInstallExtension={vi.fn()}
        onConnectMcp={vi.fn()} onSetMcpEnabled={vi.fn()}
      />
    </I18nProvider>)
  })

  function articleButton(title: string, label: string) {
    const article = [...container.querySelectorAll('.directory-list article')]
      .find(node => node.querySelector('h3')?.textContent === title)
    const target = [...(article?.querySelectorAll('button') ?? [])].find(button => button.textContent === label)
    if (!target) throw new Error(`Missing ${label} for ${title}`)
    return target as HTMLButtonElement
  }

  async function choose(input: HTMLInputElement, files: File[]) {
    Object.defineProperty(input, 'files', { configurable: true, value: files })
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }))
      await flush()
    })
  }

  it('imports a manual Markdown snapshot, searches Chinese and English, and clears on unbind', async () => {
    const bound = new Set<string>()
    const resources = vi.fn<Resources>(async ({ projectId, action, id }) => {
      if (action === 'bind' && id) bound.add(`${projectId}:${id}`)
      if (action === 'unbind' && id) bound.delete(`${projectId}:${id}`)
      return [item(wiki, bound.has(`${projectId}:wiki-search`)), item(trace, bound.has(`${projectId}:trace-summary`))]
    })
    await renderPage(resources)
    expect(container.querySelector('input[type="file"]')).toBeNull()
    await act(async () => { articleButton(wiki.title, 'Bind to project').click() })
    expect(container.querySelector('.wiki-snapshot')).not.toBeNull()
    expect(container.querySelector('.wiki-snapshot')?.textContent).toContain('No project disk access, upload, persistence, file paths or command execution')
    expect(container.querySelector('.wiki-snapshot')?.textContent).not.toContain('Imported snapshot for this session')

    const input = container.querySelector<HTMLInputElement>('.wiki-snapshot input[type="file"]')!
    await choose(input, [
      fileFrom('cache.md', '---\ntitle: 缓存策略 Cache Guide\n---\n# Heading\n项目隔离的中文内容，**只读**搜索，缓存策略。 [link](https://private.example/path)\n'),
      fileFrom('ops.markdown', '# 运维 Runbook\n使用 Claude Code trace 重启检查。\n'),
    ])
    const snapshot = container.querySelector('.wiki-snapshot')
    expect(snapshot?.textContent).toContain('Imported snapshot for this session: 2 Markdown files')
    expect(snapshot?.textContent).toContain('Searches only this in-memory snapshot')

    const search = container.querySelector<HTMLInputElement>('.wiki-search-input')!
    await act(async () => { setInputValue(search, '缓存 cache') })
    expect(container.querySelector('.wiki-results')?.textContent).toContain('缓存策略 Cache Guide')
    expect(container.querySelector('.wiki-results')?.textContent).toContain('缓存策略')
    expect(container.querySelector('.wiki-results')?.textContent).not.toContain('**')
    expect(container.querySelector('.wiki-results')?.textContent).not.toContain('https://private.example')

    await act(async () => { setInputValue(search, '项目隔离') })
    expect(container.querySelector('.wiki-results')?.textContent).toContain('缓存策略 Cache Guide')
    await act(async () => { setInputValue(search, '运维 Claude') })
    expect(container.querySelector('.wiki-results')?.textContent).toContain('运维 Runbook')
    await act(async () => { setInputValue(search, 'missing-term') })
    expect(container.querySelector('.wiki-snapshot')?.textContent).toContain('No matching results')

    await act(async () => { articleButton(wiki.title, 'Unbind').click() })
    expect(container.querySelector('.wiki-snapshot')).toBeNull()
    expect(JSON.stringify(resources.mock.calls)).not.toContain('private.example')
    expect(JSON.stringify(resources.mock.calls)).not.toContain('cache.md')
  })

  it('clears a wiki snapshot immediately on unbind and ignores stale or replaced reads', async () => {
    const unbind = deferred<Resource[]>()
    let bound = false
    const resources = vi.fn<Resources>(async ({ action, id }) => {
      if (action === 'bind' && id === 'wiki-search') bound = true
      if (action === 'unbind' && id === 'wiki-search') return unbind.promise
      return [item(wiki, bound)]
    })
    await renderPage(resources)
    await act(async () => { articleButton(wiki.title, 'Bind to project').click() })
    const input = container.querySelector<HTMLInputElement>('.wiki-snapshot input[type="file"]')!

    const firstRead = deferred<ArrayBuffer>()
    const stale = 'STALE-SECRET-TITLE 内容'
    await choose(input, [fileFrom('first.md', stale, { read: () => firstRead.promise })])
    expect(container.querySelector('.wiki-snapshot')?.textContent).toContain('Reading this imported snapshot')
    await choose(input, [fileFrom('second.md', '# Fresh Snapshot\nfresh 内容')])
    expect(container.querySelector('.wiki-snapshot')?.textContent).toContain('Imported snapshot for this session: 1 Markdown files')
    await act(async () => {
      firstRead.resolve(new TextEncoder().encode(stale).buffer)
      await flush()
    })
    expect(container.querySelector('.wiki-snapshot')?.textContent).not.toContain('STALE-SECRET-TITLE')
    await act(async () => {
      setInputValue(container.querySelector<HTMLInputElement>('.wiki-search-input')!, 'fresh')
    })
    expect(container.querySelector('.wiki-results')?.textContent).toContain('fresh 内容')

    await choose(input, [fileFrom('not-markdown.txt', 'ignored')])
    expect(container.querySelector('.wiki-snapshot')?.textContent).toContain('Only .md and .markdown files are supported')
    expect(container.querySelector('.wiki-snapshot')?.textContent).not.toContain('Fresh Snapshot')

    await choose(input, [fileFrom('third.md', '# Third Snapshot\nthird 内容')])
    await act(async () => {
      setInputValue(container.querySelector<HTMLInputElement>('.wiki-search-input')!, 'third')
    })
    expect(container.querySelector('.wiki-results')?.textContent).toContain('Third Snapshot')
    await act(async () => { articleButton(wiki.title, 'Unbind').click() })
    expect(container.querySelector('.wiki-snapshot')).toBeNull()
    await act(async () => {
      unbind.resolve([item(wiki, false)])
      await flush()
    })
    expect(container.querySelector('.wiki-snapshot')).toBeNull()
  })

  it('drops a late wiki read after switching projects and never leaks read errors', async () => {
    const bound = new Set(['a:wiki-search', 'b:wiki-search'])
    const resources = vi.fn<Resources>(async ({ projectId }) => [item(wiki, bound.has(`${projectId}:wiki-search`))])
    await renderPage(resources, false, 'a', '/repo-a')
    const input = container.querySelector<HTMLInputElement>('.wiki-snapshot input[type="file"]')!
    const pending = deferred<ArrayBuffer>()
    await choose(input, [fileFrom('late.md', '# LATE-SECRET-TITLE\nhidden', { read: () => pending.promise })])
    await renderPage(resources, false, 'b', '/repo-b')
    expect(container.querySelector('.wiki-snapshot')?.textContent).not.toContain('LATE-SECRET-TITLE')
    await act(async () => {
      pending.resolve(new TextEncoder().encode('# LATE-SECRET-TITLE\nhidden').buffer)
      await flush()
    })
    expect(container.textContent).not.toContain('LATE-SECRET-TITLE')
    expect(container.querySelector('.wiki-search-input')).toBeNull()

    const leak = fileFrom('secret.md', '# Secret', {
      read: async () => { throw new Error('RAW-SECRET-PATH /private/secret.md') },
    })
    await choose(container.querySelector<HTMLInputElement>('.wiki-snapshot input[type="file"]')!, [leak])
    const alert = container.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('Could not read the selected Markdown snapshot')
    expect(container.textContent).not.toContain('RAW-SECRET-PATH')
    expect(container.textContent).not.toContain('/private/secret.md')
  })

  it('enforces wiki file count, size and total limits', async () => {
    const resources: Resources = vi.fn(async ({ action }) => [item(wiki, action === 'bind')])
    await renderPage(resources)
    await act(async () => { articleButton(wiki.title, 'Bind to project').click() })
    const input = container.querySelector<HTMLInputElement>('.wiki-snapshot input[type="file"]')!

    await choose(input, [
      fileFrom('a.md', 'x', { size: 262_145 }),
    ])
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('256 KiB')

    const files = Array.from({ length: 5 }, (_, index) => fileFrom(`${index}.md`, 'x', { size: 262_144 }))
    await choose(input, files)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('1 MiB')

    const tooMany = Array.from({ length: 33 }, (_, index) => fileFrom(`${index}.md`, 'x', { size: 0 }))
    await choose(input, tooMany)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('1 to 32 Markdown files')
  })

  it('parses trace JSONL counts with deduplication, boundaries and privacy', async () => {
    const resources: Resources = vi.fn(async ({ action }) => [item(trace, action === 'bind')])
    await renderPage(resources)
    expect(container.querySelector('.trace-summary')).toBeNull()
    await act(async () => { articleButton(trace.title, 'Bind to project').click() })
    const panel = container.querySelector('.trace-summary')
    expect(panel?.textContent).toContain('Supported boundary')
    expect(panel?.textContent).toContain('Claude Code assistant message.usage')
    expect(panel?.textContent).toContain('step/error events')
    expect(panel?.textContent).toContain('never displays or logs raw line text')

    const secret = 'TRACE-SECRET-RAW-PAYLOAD'
    const lines = [
      JSON.stringify({ type: 'step', text: secret, usage: { inputTokens: 2, outputTokens: 3 } }),
      JSON.stringify({ type: 'error', message: secret }),
      JSON.stringify({ type: 'assistant', message: { id: 'msg-1', usage: { input_tokens: 4, output_tokens: 1 } } }),
      JSON.stringify({ type: 'assistant', message: { id: 'msg-1', usage: { input_tokens: 4, output_tokens: 1 } } }),
      JSON.stringify({ type: 'assistant', message: { id: 'msg-2', usage: { input_tokens: 2, output_tokens: 2, cache_read_input_tokens: 1 } } }),
      `{broken ${secret}`,
      JSON.stringify({ type: 'system', content: secret }),
    ].join('\n')
    await choose(container.querySelector<HTMLInputElement>('.trace-summary input[type="file"]')!, [fileFrom('trace.jsonl', lines)])
    const metrics = Object.fromEntries([...container.querySelectorAll('.trace-summary__stats li')]
      .map(node => [node.getAttribute('data-metric'), node.querySelector('strong')?.textContent]))
    expect(metrics).toEqual({
      steps: '3',
      errors: '1',
      'known-tokens': '15',
      'unknown-usage': '1',
      malformed: '1',
      unsupported: '1',
    })
    expect(container.textContent).not.toContain(secret)
    expect(container.querySelector('.trace-summary')?.textContent).not.toContain('msg-1')

    await choose(container.querySelector<HTMLInputElement>('.trace-summary input[type="file"]')!, [fileFrom('trace.txt', lines)])
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Only .jsonl files are supported')
    expect(container.querySelector('.trace-summary__stats')).toBeNull()
    await choose(container.querySelector<HTMLInputElement>('.trace-summary input[type="file"]')!, [
      fileFrom('big.jsonl', '', { size: 262_145 }),
    ])
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('256 KiB')
    await choose(container.querySelector<HTMLInputElement>('.trace-summary input[type="file"]')!, [
      fileFrom('broken.jsonl', '', { read: async () => { throw new Error('RAW-TRACE-SECRET') } }),
    ])
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not parse the selected JSONL file')
    expect(container.textContent).not.toContain('RAW-TRACE-SECRET')
  })

  it('clears trace state on unbind and ignores a late trace read', async () => {
    let bound = false
    const resources = vi.fn<Resources>(async ({ action, id }) => {
      if (action === 'bind' && id === 'trace-summary') bound = true
      if (action === 'unbind' && id === 'trace-summary') bound = false
      return [item(trace, bound)]
    })
    await renderPage(resources)
    await act(async () => { articleButton(trace.title, 'Bind to project').click() })
    const pending = deferred<ArrayBuffer>()
    await choose(container.querySelector<HTMLInputElement>('.trace-summary input[type="file"]')!, [
      fileFrom('late.jsonl', '{"type":"step"}', { read: () => pending.promise }),
    ])
    expect(container.querySelector('.trace-summary')?.textContent).toContain('Parsing the local JSONL file')
    await act(async () => {
      articleButton(trace.title, 'Unbind').click()
      await flush()
    })
    expect(container.querySelector('.trace-summary')).toBeNull()
    await act(async () => {
      pending.resolve(new TextEncoder().encode('{"type":"step"}').buffer)
      await flush()
    })
    expect(container.querySelector('.trace-summary')).toBeNull()
  })

  it('renders Chinese labels, limits and boundaries', async () => {
    const bound = new Set<string>()
    const resources: Resources = vi.fn(async ({ action, id }) => {
      if (action === 'bind' && id) bound.add(id)
      if (action === 'unbind' && id) bound.delete(id)
      return [item(wiki, bound.has('wiki-search')), item(trace, bound.has('trace-summary'))]
    })
    await renderPage(resources, true)
    await act(async () => { articleButton(wiki.title, '绑定到项目').click() })
    expect(container.querySelector('.wiki-snapshot')?.textContent).toContain('仅处理手动选择的本地 Markdown 文件')
    await choose(container.querySelector<HTMLInputElement>('.wiki-snapshot input[type="file"]')!, [
      fileFrom('guide.md', '# 中文指南\n内容检索'),
    ])
    expect(container.querySelector('.wiki-snapshot')?.textContent).toContain('本次导入快照：1 个 Markdown 文件')
    expect(container.querySelector('.wiki-snapshot')?.textContent).toContain('搜索标题与正文（中英文）')
    await choose(container.querySelector<HTMLInputElement>('.wiki-snapshot input[type="file"]')!, [fileFrom('bad.txt', 'x')])
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('仅支持 .md 与 .markdown 文件')

    await act(async () => { articleButton(trace.title, '绑定到项目').click() })
    expect(container.querySelector('.trace-summary')?.textContent).toContain('支持边界')
    expect(container.querySelector('.trace-summary')?.textContent).toContain('Claude Code assistant 的 message.usage')
    expect(container.querySelector('.trace-summary')?.textContent).toContain('损坏或超长行计入损坏')
    await choose(container.querySelector<HTMLInputElement>('.trace-summary input[type="file"]')!, [
      fileFrom('trace.jsonl', `${JSON.stringify({ type: 'step' })}\n{broken`),
    ])
    expect(container.querySelector('.trace-summary')?.textContent).toContain('步骤')
    expect(container.querySelector('.trace-summary')?.textContent).toContain('已知用量（令牌）')
    expect(container.querySelector('.trace-summary')?.textContent).toContain('损坏行')
  })
})
