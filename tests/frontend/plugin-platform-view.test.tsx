// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PluginPlatformView } from '../../src/components/PluginPlatformView'
import { I18nProvider } from '../../src/lib/i18n'
import type { PluginArtifactDetail, PluginArtifactListItem, PrimeWorkApi } from '../../src/types/api'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/main', () => ({}))

const artifact: PluginArtifactListItem = {
  artifactId: 'report-1',
  revision: '2',
  digest: 'a1b2c3d4e5f6' + '0'.repeat(52),
  createdAt: '2027-01-01T00:00:00.000Z',
  signoff: { state: 'unsigned', count: 0, validCount: 0 },
}

const detail: PluginArtifactDetail = {
  ...artifact,
  projectId: 'p1',
  content: { summary: 'Reviewed' },
  contentJson: '{"summary":"Reviewed"}',
  exportFormats: ['json', 'text'],
  source: 'workflow',
  author: 'alice',
  tool: 'workbench',
  environment: 'local',
  inputs: {},
  inputsJson: '{}',
  classification: 'internal',
}

function changeInput(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('PluginPlatformView read-only panel', () => {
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

  async function render(zh: boolean, props: Parameters<typeof PluginPlatformView>[0]) {
    await act(async () => {
      root.render(
        <I18nProvider preference={zh ? 'zh-CN' : 'en'}>
          <PluginPlatformView {...props} />
        </I18nProvider>,
      )
      await Promise.resolve()
    })
  }

  it('renders artifact revisions with signoff summary, read-only export, and workflow node state', async () => {
    const artifacts = vi.fn<NonNullable<PrimeWorkApi['plugins']['artifacts']>>(async (input) => {
      if (input.action === 'list') return [artifact]
      if (input.action === 'get') return detail
      if (input.action === 'export') {
        return {
          projectId: 'p1',
          artifactId: 'report-1',
          revision: '2',
          digest: artifact.digest,
          format: input.format,
          mediaType: input.format === 'json' ? 'application/json' : 'text/plain',
          content: input.format === 'json' ? '{"summary":"Reviewed"}' : 'Reviewed',
        }
      }
      return { projectId: 'p1', artifactId: 'report-1', revision: '2', storedDigest: artifact.digest, computedDigest: artifact.digest, valid: true, signoffs: [] }
    })
    const workflows = vi.fn<NonNullable<PrimeWorkApi['plugins']['workflows']>>(async () => ({
      runId: 'run-1',
      name: 'Release',
      state: 'active',
      nodes: [{ nodeId: 'node-a', state: 'executing', pluginVersion: 'acme.tool@1.2.3', agent: 'omp', model: 'model-a', attempt: 2 }],
    }))
    await render(true, { artifacts, workflows, projectId: 'p1', projectPath: '/repo' })
    expect(container.textContent).toContain('report-1')
    expect(container.textContent).toContain('版本 2')
    expect(container.textContent).toContain('a1b2c3d4e5f6')
    expect(container.textContent).toContain('尚未签名')
    expect(artifacts).toHaveBeenCalledWith({ projectId: 'p1', projectPath: '/repo', action: 'list' })

    const select = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('report-1'))
    if (!select) throw new Error('artifact item missing')
    await act(async () => {
      select.click()
      await Promise.resolve()
    })
    expect(container.textContent).toContain('{"summary":"Reviewed"}')
    expect(container.textContent).toContain('摘要')
    expect(container.textContent).toContain(artifact.digest)

    const exportJson = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('导出 JSON'))
    await act(async () => {
      exportJson?.click()
      await Promise.resolve()
    })
    expect(artifacts).toHaveBeenCalledWith({
      projectId: 'p1',
      projectPath: '/repo',
      action: 'export',
      artifactId: 'report-1',
      revision: '2',
      format: 'json',
    })
    expect(container.querySelector('pre[aria-label="导出预览"]')?.textContent).toBe('{"summary":"Reviewed"}')

    const runInput = container.querySelector<HTMLInputElement>('input[aria-label="流程运行 ID"]')
    if (!runInput) throw new Error('workflow run input missing')
    await act(async () => {
      changeInput(runInput, 'run-1')
    })
    const form = container.querySelector('form')
    if (!form) throw new Error('workflow form missing')
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    expect(workflows).toHaveBeenCalledWith({ projectId: 'p1', projectPath: '/repo', action: 'status', runId: 'run-1' })
    for (const expected of ['Release', 'run-1', 'node-a', 'executing', 'acme.tool@1.2.3', 'omp', 'model-a', '2']) {
      expect(container.textContent).toContain(expected)
    }
    const labels = [...container.querySelectorAll('button')].map((button) => button.textContent ?? '')
    expect(labels.some((label) => /签核|执行|编辑/.test(label))).toBe(false)
  })

  it('shows the execution-binding hint for authorization failures and keeps the panel read-only', async () => {
    const artifacts = vi.fn<NonNullable<PrimeWorkApi['plugins']['artifacts']>>().mockRejectedValue(new Error('Platform session is not bound to this project'))
    const workflows = vi.fn<NonNullable<PrimeWorkApi['plugins']['workflows']>>().mockRejectedValue(new Error('Platform session is not bound to this project'))
    await render(true, { artifacts, workflows, projectId: 'p1', projectPath: '/repo' })
    expect(container.textContent).toContain('需先绑定执行目标')
    expect(container.textContent).not.toContain('暂无成果')
    const runInput = container.querySelector<HTMLInputElement>('input[aria-label="流程运行 ID"]')
    if (!runInput) throw new Error('workflow run input missing')
    await act(async () => {
      changeInput(runInput, 'run-1')
    })
    const form = container.querySelector('form')
    if (!form) throw new Error('workflow form missing')
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    expect(container.textContent).toContain('需先绑定执行目标')
    expect([...container.querySelectorAll('button')].some((button) => /签核|执行|编辑/.test(button.textContent ?? ''))).toBe(false)

    const rejected = vi.fn<NonNullable<PrimeWorkApi['plugins']['artifacts']>>().mockRejectedValue(new Error('Project path rejected'))
    await render(false, { artifacts: rejected, projectId: 'p1', projectPath: '/repo' })
    expect(container.textContent).toContain('Bind an execution target first')
  })

  it('renders empty states without a project or without data', async () => {
    const artifacts = vi.fn<NonNullable<PrimeWorkApi['plugins']['artifacts']>>(async () => [])
    await render(true, { artifacts, projectId: 'p1', projectPath: '/repo' })
    expect(artifacts).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('暂无成果')
    expect(container.textContent).toContain('暂无流程运行')

    const unused = vi.fn<NonNullable<PrimeWorkApi['plugins']['artifacts']>>(async () => [])
    await render(true, { artifacts: unused, workflows: vi.fn(), projectPath: '/repo' })
    expect(unused).not.toHaveBeenCalled()
    expect(container.textContent).toContain('请先选择或添加项目')
  })

  it('forwards plugin platform methods through the Tauri desktop bridge', async () => {
    const invoke = vi.fn().mockResolvedValue([])
    vi.stubGlobal('window', { __TAURI__: { core: { invoke } } })
    vi.stubGlobal('navigator', { platform: 'Win32' })
    try {
      await import('../../research/tauri-spike/workbench-renderer')
      const listInput = { projectId: 'p1', projectPath: '/repo', action: 'list' as const }
      await expect(window.prime.plugins.artifacts?.(listInput)).resolves.toEqual([])
      expect(invoke).toHaveBeenCalledWith('desktop_request', { channel: 'plugins:artifacts', args: [listInput] })
      const statusInput = { projectId: 'p1', projectPath: '/repo', action: 'status' as const, runId: 'run-1' }
      await window.prime.plugins.workflows?.(statusInput)
      expect(invoke).toHaveBeenCalledWith('desktop_request', { channel: 'plugins:workflows', args: [statusInput] })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
