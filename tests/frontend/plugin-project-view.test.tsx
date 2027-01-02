// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PluginPlatformView } from '../../src/components/PluginPlatformView'
import { PluginProjectView } from '../../src/components/PluginProjectView'
import { I18nProvider } from '../../src/lib/i18n'
import type { PluginArtifactDetail, PluginArtifactListItem, PrimeWorkApi } from '../../src/types/api'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/main', () => ({}))

const DIGEST = 'a'.repeat(64)
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const VERSION = { artifactId: 'rep-1', revision: 'v1', digest: DIGEST }
const VERSION2 = { artifactId: 'rep-2', revision: 'v1', digest: DIGEST }
const SCOPE = { v: 1, projectId: 'p1', projectPath: '/repo', grantId: 'grant-1' }

function setValue(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(element, value)
  element.dispatchEvent(new Event('input', { bubbles: true }))
  element.dispatchEvent(new Event('change', { bubbles: true }))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

const artifactItem: PluginArtifactListItem = {
  artifactId: 'rep-1',
  revision: 'v1',
  digest: DIGEST,
  createdAt: '2027-01-01T00:00:00.000Z',
  signoff: { state: 'unsigned', count: 0, validCount: 0 },
}

const artifactDetail: PluginArtifactDetail = {
  ...artifactItem,
  projectId: 'p1',
  content: { summary: 'Reviewed' },
  contentJson: '{"summary":"Reviewed"}',
  exportFormats: ['json', 'text'],
  source: 'manual',
  author: 'host',
  tool: 'AIO',
  environment: 'desktop',
  inputs: [],
  inputsJson: '[]',
  classification: 'internal',
}

const verification = {
  projectId: 'p1',
  artifactId: 'rep-1',
  revision: 'v1',
  storedDigest: DIGEST,
  computedDigest: DIGEST,
  valid: true,
  signoffs: [],
}

const staticItem = (kind: 'panel' | 'command' | 'skill', key: string) => ({
  sourceId: 'aio' as const,
  publisher: 'publisher',
  id: 'pack',
  version: '1.0.0',
  digest: 'b'.repeat(64),
  handle: `handle-${kind}`,
  key,
  kind,
  contributionId: `${kind}-id`,
  degraded: [],
})

const distributionItem = {
  sourceId: 'lab', publisher: 'pub', id: 'pack', version: '1.0.0', digest: 'f'.repeat(64),
  handle: 'dist-handle', key: 'pub/pack#dist-panel-id', kind: 'panel' as const,
  contributionId: 'dist-panel-id', degraded: [],
}
const distributionPlan = (planId = 'dist-plan-1') => ({
  planId, epoch: 2, diff: { bound: [DIGEST], removed: [], retained: [] },
  stamp: {
    domain: 'main', rootRevision: 1, sequence: 1, policyDigest: DIGEST,
    denyGeneration: 0, authEpoch: 0, epoch: 2, expiresAt: Date.now() + 60_000,
  },
  digest: DIGEST, expiresAt: Date.now() + 60_000, proofs: [], locks: [],
})
const distributionReceipt = (opId: string) => ({
  opId, epoch: 3, auditId: 'audit-dist', bound: [DIGEST], removed: [], retained: [],
})
const distributionIntent = (opId: string, action: 'apply' | 'promote' | 'rollback' | 'repair' = 'apply') => ({
  v: 1, identityDomain: 'main', projectInstance: 'project-1', subjectId: 'subject-1', binding: 'pub/pack',
  action, opId, requestKey: 'dist-plan-1', parameterDigest: DIGEST,
  target: { os: 'windows', arch: 'x64', abi: 'msvc' }, expectedEpoch: 2, sourceId: 'lab', publisher: 'pub',
})
const distributionOp = (opId: string) => ({
  intent: distributionIntent(opId), state: 'committed' as const, receipt: distributionReceipt(opId),
})
const distributionProof = (overrides: Record<string, unknown> = {}) => ({
  sourceId: 'lab', publisher: 'pub', id: 'pack', target: { os: 'windows', arch: 'x64', abi: 'msvc' },
  version: '1.0.0', sha256: 'b'.repeat(64), domain: 'main', releaseDigest: 'c'.repeat(64),
  keyId: 'd'.repeat(64), sequence: 1, policyDigest: DIGEST, originalRef: 'lab/pack',
  manifest: {
    publisher: 'pub', id: 'pack', version: '1.0.0', hostApi: 1,
    contributions: [{
      id: 'dist-panel-id', kind: 'panel', entry: 'panel.html', activation: 'manual', permissions: [],
      provides: [{ name: 'panel.show', version: 1 }], requires: [], optional: [],
    }],
  },
  compatibility: {
    compatible: true, hostApi: 1, blocked: [], contributions: {
      'dist-panel-id': { methods: { openPanel: 2 }, events: { changed: 1 }, blocked: [], degraded: [] },
    },
  },
  ...overrides,
})
const distributionLock = (overrides: Record<string, unknown> = {}) => ({
  name: 'panel.show', version: 1, consumer: 'pub/pack#dist-panel-id', provider: 'pub/core#panel',
  versionOfPackage: '1.0.0', digest: 'd'.repeat(64), optional: false,
  consumerProof: distributionProof(), providerProof: distributionProof({ id: 'core' }),
  ...overrides,
})
const distributionListValue = () => ({
  epoch: 2,
  items: [{ ...distributionItem, degraded: [{ name: 'panel.show', version: 1, consumer: 'pub/pack#dist-panel-id' }] }],
  next: 'dist-next',
})
const distributionText = (kind: 'panel' | 'command' | 'skill') => ({
  kind, key: 'pub/pack#dist-panel-id', digest: 'e'.repeat(64), text: `${kind}-text`, epoch: 2,
  ...(kind === 'command' ? { auditId: 'audit-1' } : {}),
})

describe('PluginProjectView project plugins', () => {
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
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function buttons(): HTMLButtonElement[] {
    return [...container.querySelectorAll<HTMLButtonElement>('button')]
  }

  function button(text: string): HTMLButtonElement {
    const match = buttons().find((item) => item.textContent?.trim() === text) ?? buttons().find((item) => item.textContent?.includes(text))
    if (!match) throw new Error(`Missing button: ${text}`)
    return match
  }

  function control(text: string): HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
    const label = [...container.querySelectorAll('label')].find((item) => item.textContent?.includes(text))
    if (!label) throw new Error(`Missing control label: ${text}`)
    const element = label.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input,textarea,select')
    if (!element) throw new Error(`Missing control: ${text}`)
    return element
  }

  function checkbox(text: string): HTMLInputElement {
    const label = [...container.querySelectorAll('label')].find((item) => item.querySelector('input[type="checkbox"]') && item.textContent?.includes(text))
    if (!label) throw new Error(`Missing checkbox: ${text}`)
    return label.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  }

  async function click(element: HTMLElement): Promise<void> {
    await act(async () => {
      element.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  async function change(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): Promise<void> {
    await act(async () => {
      setValue(element, value)
      await Promise.resolve()
    })
  }

  async function renderProject(overrides: Record<string, unknown>): Promise<void> {
    const props = { projectId: 'p1', projectPath: '/repo', ...overrides }
    await act(async () => {
      root.render(
        <I18nProvider preference="en">
          <PluginProjectView {...(props as unknown as Parameters<typeof PluginProjectView>[0])} />
        </I18nProvider>,
      )
      await Promise.resolve()
    })
  }

  async function resetProject(): Promise<void> {
    await act(async () => {
      root.render(null)
      await Promise.resolve()
    })
  }

  function eventBus() {
    const listeners: Record<string, Array<(event?: unknown) => void>> = {}
    const subscribe = (name: string) =>
      vi.fn((callback: (event?: unknown) => void) => {
        listeners[name] = [...(listeners[name] ?? []), callback]
        return () => {
          listeners[name] = (listeners[name] ?? []).filter((item) => item !== callback)
        }
      })
    const fire = async (name: string, event?: unknown) => {
      await act(async () => {
        for (const callback of [...(listeners[name] ?? [])]) callback(event)
        await Promise.resolve()
      })
    }
    return {
      listeners,
      fire,
      handlers: {
        onProjectGrantsInvalidated: subscribe('grants'),
        onStaticPackagesChanged: subscribe('staticChanged'),
        onStaticPackagesInvalidated: subscribe('staticInvalidated'),
        onProjectArtifactsChanged: subscribe('artifactChanged'),
        onProjectArtifactsInvalidated: subscribe('artifactInvalidated'),
        onDistributionChanged: subscribe('distributionChanged'),
        onDistributionInvalidated: subscribe('distributionInvalidated'),
      },
    }
  }

  function grantMock() {
    return vi.fn(async (input: Record<string, unknown>) =>
      input.action === 'request' ? { ok: true, value: { grantId: 'grant-1', expiresAt: Date.now() + 60_000 } } : { ok: true, value: { revoked: true } },
    )
  }

  async function authorize(operations: string[], options: { objects?: string; format?: 'json' | 'text'; existing?: boolean } = {}): Promise<void> {
    for (const op of operations) {
      const box = checkbox(op)
      if (!box.checked)
        await act(async () => {
          box.click()
        })
    }
    if (options.objects !== undefined) await change(control('Objects'), options.objects)
    if (options.format) await change(control('Export format'), options.format)
    if (options.existing) {
      const existing = control('Append to an existing')
      if (!(existing as HTMLInputElement).checked)
        await act(async () => {
          existing.click()
        })
    }
    await click(button('Request access'))
  }

  it('shows no-project and unavailable states without exposing a fake action, while the legacy platform view still works', async () => {
    await renderProject({ projectId: '', projectPath: '' })
    expect(container.textContent).toContain('Select a project first.')

    await renderProject({})
    expect(container.textContent).toContain('Unavailable or unsupported by this desktop version')
    expect(buttons().some((item) => item.textContent?.includes('Request access'))).toBe(false)

    const artifacts = vi.fn(async (input: { action: string; format?: string }) => {
      if (input.action === 'list') return [artifactItem]
      if (input.action === 'get') return artifactDetail
      if (input.action === 'export') {
        return { projectId: 'p1', artifactId: 'rep-1', revision: 'v1', digest: DIGEST, format: input.format, mediaType: 'application/json', content: '{"legacy":true}' }
      }
      return verification
    })
    await act(async () => {
      root.render(
        <I18nProvider preference="en">
          <PluginPlatformView artifacts={artifacts as unknown as NonNullable<PrimeWorkApi['plugins']['artifacts']>} projectId="p1" projectPath="/repo" />
        </I18nProvider>,
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.textContent).toContain('rep-1')
    await click(button('rep-1'))
    expect(container.textContent).toContain('{"summary":"Reviewed"}')
    await click(button('Export JSON'))
    expect(container.querySelector('pre[aria-label="Export preview"]')?.textContent).toBe('{"legacy":true}')
    expect(artifacts).toHaveBeenCalledWith({ projectId: 'p1', projectPath: '/repo', action: 'list' })
    expect(artifacts).toHaveBeenCalledWith({ projectId: 'p1', projectPath: '/repo', action: 'get', artifactId: 'rep-1', revision: 'v1' })
  })

  it('requests access only on explicit click with the strict contract, sends revoke, and omits artifactScope for static-only grants', async () => {
    const grants = grantMock()
    const events = eventBus()
    await renderProject({ projectGrants: grants, staticPackages: vi.fn(), ...events.handlers })
    expect(grants).not.toHaveBeenCalled()

    await authorize(['manage'])
    expect(grants).toHaveBeenCalledTimes(1)
    const request = grants.mock.calls[0][0]
    expect(request).toEqual({ v: 1, projectId: 'p1', projectPath: '/repo', action: 'request', operations: ['manage'] })
    expect(Object.hasOwn(request, 'artifactScope')).toBe(false)
    expect(container.textContent).toContain('grant-1')

    await click(button('Revoke access'))
    expect(grants.mock.calls[1][0]).toEqual({ ...SCOPE, action: 'revoke' })
    expect(container.textContent).toContain('Access ended. Request a new grant to continue.')

    const second = grantMock()
    await renderProject({ projectGrants: second, projectArtifacts: vi.fn(), ...eventBus().handlers })
    await authorize(['artifact.read'])
    const artifactRequest = second.mock.calls[0][0]
    expect(artifactRequest).toEqual({
      v: 1,
      projectId: 'p1',
      projectPath: '/repo',
      action: 'request',
      operations: ['artifact.read'],
      artifactScope: { classifications: ['internal'], objects: '*' },
    })
  })

  it('clears an expiring grant automatically without issuing follow-up requests', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'))
    const grants = vi.fn(async (input: Record<string, unknown>) =>
      input.action === 'request' ? { ok: true, value: { grantId: 'grant-1', expiresAt: Date.now() + 1000 } } : { ok: true, value: { revoked: true } },
    )
    await renderProject({ projectGrants: grants, staticPackages: vi.fn(), ...eventBus().handlers })
    await authorize(['manage'])
    expect(container.textContent).toContain('grant-1')
    expect(grants).toHaveBeenCalledTimes(1)
    await act(async () => {
      vi.advanceTimersByTime(1001)
      await Promise.resolve()
    })
    expect(container.textContent).not.toContain('grant-1')
    expect(container.textContent).toContain('Access ended. Request a new grant to continue.')
    expect(grants).toHaveBeenCalledTimes(1)
  })

  it('renders strict static preview, apply, status, pagination, and safe contribution text only for authorized matching kinds', async () => {
    const events = eventBus()
    const grants = grantMock()
    const api = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'preview') {
        return { ok: true, value: { planId: 'plan-1', epoch: 3, diff: { bound: [], removed: [], retained: [] }, repair: false, locks: [], degraded: [], expiresAt: Date.now() + 60_000 } }
      }
      if (input.action === 'apply') return { ok: false, code: 'timeout', requestId: 'req-timeout' }
      if (input.action === 'status') return { ok: true, value: { state: 'committed', epoch: 4 } }
      if (input.action === 'list') {
        if (input.cursor === 'cursor-1') return { ok: true, value: { epoch: 4, items: [staticItem('skill', 'skill-added')] } }
        return { ok: true, value: { epoch: 4, items: [staticItem('panel', 'panel-mark'), staticItem('command', 'command-mark'), staticItem('skill', 'skill-mark')], next: 'cursor-1' } }
      }
      if (input.action === 'openPanel') return { ok: true, value: { kind: 'panel', key: 'panel-mark', digest: 'c'.repeat(64), text: '<img src=x onerror="window.__xss=1">', epoch: 4 } }
      if (input.action === 'runCommand')
        return { ok: true, value: { kind: 'command', key: 'command-mark', digest: 'c'.repeat(64), text: 'manual <img onerror="window.__xss=1">', epoch: 4, auditId: 'audit-77' } }
      if (input.action === 'readSkill') return { ok: true, value: { kind: 'skill', key: 'skill-mark', digest: 'c'.repeat(64), text: 'skill <script>window.__xss=1</script>', epoch: 4 } }
      return { ok: false, code: 'invalid', requestId: 'other' }
    })
    await renderProject({ projectGrants: grants, staticPackages: api, ...events.handlers })
    await authorize(['manage', 'discover', 'openPanel', 'runCommand', 'readSkill'])
    expect(container.querySelectorAll('button').length).toBeGreaterThan(0)

    // Empty preview refreshes the list rather than fabricating a preview change.
    await click(button('Preview changes'))
    expect(api.mock.calls[0][0]).toEqual({ ...SCOPE, action: 'list' })
    expect(api.mock.calls.some((call) => (call[0] as Record<string, unknown>).action === 'preview')).toBe(false)
    expect(container.textContent).toContain('panel-mark')
    expect(container.textContent).toContain('handle-panel')
    expect(container.textContent).toContain('handle-command')
    expect(container.textContent).toContain('handle-skill')

    const raw = '{"hostApi":1}'
    await change(control('Strict package JSON'), raw)
    await click(button('Preview changes'))
    expect(api).toHaveBeenCalledWith({ ...SCOPE, action: 'preview', sourceId: 'aio', rawJson: raw })

    await click(button('Confirm apply'))
    const applyCall = api.mock.calls.find((call) => (call[0] as Record<string, unknown>).action === 'apply')![0] as Record<string, unknown>
    expect(applyCall).toMatchObject({ ...SCOPE, action: 'apply', planId: 'plan-1', expectedEpoch: 3 })
    const opId = applyCall.opId
    expect(typeof opId).toBe('string')
    expect(opId).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('timed out')
    const applyCallsAfterFailure = api.mock.calls.filter((call) => (call[0] as Record<string, unknown>).action === 'apply')
    expect(applyCallsAfterFailure).toHaveLength(1)
    await act(async () => {
      await Promise.resolve()
    })
    expect(api.mock.calls.filter((call) => (call[0] as Record<string, unknown>).action === 'apply')).toHaveLength(1)
    expect(container.textContent).toContain('Pending verification')

    await click(button('Check apply status'))
    expect(api).toHaveBeenCalledWith({ ...SCOPE, action: 'status', opId })
    expect(container.textContent).toContain('committed')

    await click(button('Refresh packages'))
    const listCalls = api.mock.calls.filter((call) => (call[0] as Record<string, unknown>).action === 'list')
    expect(listCalls[listCalls.length - 1][0]).toEqual({ ...SCOPE, action: 'list' })
    await click(button('Load more'))
    expect(api).toHaveBeenCalledWith({ ...SCOPE, action: 'list', cursor: 'cursor-1' })
    expect(container.textContent).toContain('skill-added')
    expect(container.textContent).not.toContain('skill-added</')
    expect(container.querySelector('img')).toBeNull()
    expect((globalThis as { __xss?: number }).__xss).toBeUndefined()

    // Matching static.changed keeps the grant but clears handles and command output.
    await click(button('Open panel'))
    expect(api).toHaveBeenCalledWith({ ...SCOPE, action: 'openPanel', handle: 'handle-panel' })
    expect(container.querySelector('img')).toBeNull()
    await events.fire('staticChanged', { projectId: 'other', epoch: 5 })
    expect(container.textContent).toContain('panel-mark')
    await events.fire('staticChanged', { projectId: 'p1', epoch: 5 })
    expect(container.textContent).not.toContain('panel-mark')
    expect(container.textContent).not.toContain('handle-panel')
    expect(container.textContent).toContain('grant-1')
  })

  it('calls contribution actions only when both the action and contribution kind match and renders command text verbatim', async () => {
    const events = eventBus()
    const grants = grantMock()
    const api = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'list') {
        return { ok: true, value: { epoch: 1, items: [staticItem('panel', 'panel-mark'), staticItem('command', 'command-mark'), staticItem('skill', 'skill-mark')] } }
      }
      if (input.action === 'runCommand') {
        return { ok: true, value: { kind: 'command', key: 'command-mark', digest: 'c'.repeat(64), text: 'MANUAL-TEXT <img src=x onerror="window.__xss=1">', epoch: 1, auditId: 'audit-99' } }
      }
      if (input.action === 'openPanel') return { ok: true, value: { kind: 'panel', key: 'panel-mark', digest: 'c'.repeat(64), text: 'panel', epoch: 1 } }
      if (input.action === 'readSkill') return { ok: true, value: { kind: 'skill', key: 'skill-mark', digest: 'c'.repeat(64), text: 'skill', epoch: 1 } }
      return { ok: false, code: 'invalid', requestId: 'other' }
    })
    await renderProject({ projectGrants: grants, staticPackages: api, ...events.handlers })
    await authorize(['discover', 'runCommand'])
    await click(button('Refresh packages'))
    expect(container.textContent).toContain('panel-mark')
    expect(container.textContent).toContain('command-mark')
    expect(container.textContent).toContain('skill-mark')
    expect(buttons().filter((item) => item.textContent === 'Open panel')).toHaveLength(0)
    expect(buttons().filter((item) => item.textContent === 'Read skill')).toHaveLength(0)
    expect(buttons().filter((item) => item.textContent === 'View manual instructions')).toHaveLength(1)

    await click(button('View manual instructions'))
    expect(api).toHaveBeenLastCalledWith({ ...SCOPE, action: 'runCommand', handle: 'handle-command' })
    expect(container.textContent).toContain('Manual instructions from host, no execution')
    expect(container.textContent).toContain('auditId audit-99')
    expect(container.textContent).toContain('MANUAL-TEXT <img src=x onerror="window.__xss=1">')
    expect(container.querySelector('img')).toBeNull()
    expect((globalThis as { __xss?: number }).__xss).toBeUndefined()

    const noAction = vi.fn(async (_input: Record<string, unknown>) => ({ ok: true, value: { epoch: 1, items: [staticItem('panel', 'panel-mark')] } }))
    await resetProject()
    await renderProject({ projectGrants: grantMock(), staticPackages: noAction, ...eventBus().handlers })
    await authorize(['discover'])
    await click(button('Refresh packages'))
    expect(buttons().filter((item) => ['Open panel', 'Read skill', 'View manual instructions'].includes(item.textContent ?? ''))).toHaveLength(0)
    expect(noAction.mock.calls.every((call) => (call[0] as Record<string, unknown>).action === 'list')).toBe(true)
  })

  it('reads project artifacts only without read access, and paginates, verifies, and exports exact scope content as text', async () => {
    const events = eventBus()
    const grants = grantMock()
    const appendOnly = vi.fn(async () => ({ ok: false, code: 'invalid', requestId: 'unused' }))
    await renderProject({ projectGrants: grants, projectArtifacts: appendOnly, ...events.handlers })
    await authorize(['artifact.append'])
    expect(container.textContent).toContain('Append draft')
    expect(buttons().some((item) => item.textContent?.includes('Refresh artifacts'))).toBe(false)
    expect(appendOnly).not.toHaveBeenCalled()

    const grantsRead = grantMock()
    const api = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'list') {
        if (input.cursor === 'next-1') {
          return { ok: true, value: { items: [{ ...VERSION2, createdAt: '2027-01-02T00:00:00.000Z' }] } }
        }
        return { ok: true, value: { items: [artifactItem], cursor: 'next-1' } }
      }
      if (input.action === 'get') return { ok: true, value: artifactDetail }
      if (input.action === 'verify') return { ok: true, value: verification }
      if (input.action === 'export') {
        return { ok: true, value: { projectId: 'p1', ...VERSION, format: 'json', mediaType: 'application/json', content: '<img src=x onerror="window.__xss=1">' } }
      }
      return { ok: false, code: 'invalid', requestId: 'other' }
    })
    await resetProject()
    await renderProject({ projectGrants: grantsRead, projectArtifacts: api, ...events.handlers })
    await authorize(['artifact.read', 'artifact.export'], { objects: JSON.stringify([VERSION, VERSION2]), format: 'json' })
    expect(api).not.toHaveBeenCalled()
    expect(grantsRead.mock.calls[0][0]).toMatchObject({ artifactScope: { classifications: ['internal'], objects: [VERSION, VERSION2], export: { ...VERSION, format: 'json' } } })
    expect(container.textContent).toContain('rep-1')

    await click(button('Refresh artifacts'))
    expect(api.mock.calls[0][0]).toEqual({ ...SCOPE, action: 'list' })
    expect(container.textContent).toContain('rep-1 · v1')
    expect(api.mock.calls.some((call) => (call[0] as Record<string, unknown>).action === 'get')).toBe(false)
    await click(button('Load more'))
    expect(api).toHaveBeenCalledWith({ ...SCOPE, action: 'list', cursor: 'next-1' })
    expect(container.textContent).toContain('rep-2 · v1')

    const readButtons = buttons().filter((item) => item.textContent === 'Read details')
    await click(readButtons[0])
    expect(api).toHaveBeenCalledWith({ ...SCOPE, action: 'get', artifactId: 'rep-1', revision: 'v1' })
    expect(container.textContent).toContain('{"summary":"Reviewed"}')
    expect(api.mock.calls.some((call) => (call[0] as Record<string, unknown>).action === 'verify')).toBe(false)
    expect(button('Confirm read-only export').disabled).toBe(true)

    await click(button('Verify integrity'))
    expect(api).toHaveBeenCalledWith({ ...SCOPE, action: 'verify', artifactId: 'rep-1', revision: 'v1' })
    expect(button('Confirm read-only export').disabled).toBe(false)
    await change(control('Export format'), 'text')
    expect(button('Confirm read-only export').disabled).toBe(true)
    await change(control('Export format'), 'json')
    expect(api.mock.calls.some((call) => (call[0] as Record<string, unknown>).action === 'export')).toBe(false)
    await click(button('Confirm read-only export'))
    expect(api).toHaveBeenCalledWith({ ...SCOPE, action: 'export', artifactId: 'rep-1', revision: 'v1', expectedDigest: DIGEST, format: 'json' })
    expect(container.textContent).toContain('<img src=x onerror="window.__xss=1">')
    expect(container.querySelector('img')).toBeNull()
    expect((globalThis as { __xss?: number }).__xss).toBeUndefined()
    expect(button('Confirm read-only export').disabled).toBe(true)
  })

  it('appends with a legal draft, keeps the stable opId on timeout for manual appendStatus, and drops late responses after changes, revoke, and switches', async () => {
    const events = eventBus()
    const grants = grantMock()
    const receipt = { artifactId: 'rep-new', revision: 'v1', digest: DIGEST, createdAt: '2027-01-01T00:00:00.000Z' }
    const appendReply: () => Promise<unknown> = async () => ({ ok: false, code: 'timeout', requestId: 'req-1' })
    const api = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'previewAppend')
        return { ok: true, value: { planId: 'plan-a', digest: DIGEST, summary: { artifactId: 'new', revision: 'v1', classification: 'internal', source: 'manual' } } }
      if (input.action === 'append') return appendReply()
      if (input.action === 'appendStatus') return { ok: true, value: receipt }
      return { ok: false, code: 'invalid', requestId: 'other' }
    })
    await renderProject({ projectGrants: grants, projectArtifacts: api, ...events.handlers })
    await authorize(['artifact.append'])
    expect(api).not.toHaveBeenCalled()

    const draft = JSON.parse(
      JSON.stringify({
        artifactId: 'new',
        revision: 'v1',
        classification: 'internal',
        source: 'manual',
        tool: 'AIO',
        environment: 'desktop',
        exportFormats: ['json', 'text'],
        content: { summary: 'new' },
        inputs: [],
      }),
    )
    await change(control('Append draft'), JSON.stringify(draft))
    await click(button('Preview append'))
    const previewCall = api.mock.calls[0][0] as Record<string, unknown>
    expect(previewCall).toEqual({ ...SCOPE, action: 'previewAppend', draft })
    expect(Object.hasOwn(previewCall.draft as object, 'projectId')).toBe(false)

    await click(button('Confirm append'))
    const appendCall = api.mock.calls.find((call) => (call[0] as Record<string, unknown>).action === 'append')![0] as Record<string, unknown>
    expect(appendCall).toMatchObject({ ...SCOPE, action: 'append', planId: 'plan-a' })
    const opId = appendCall.opId
    expect(typeof opId).toBe('string')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('timed out')
    expect(api.mock.calls.filter((call) => (call[0] as Record<string, unknown>).action === 'append')).toHaveLength(1)
    expect(container.textContent).toContain('Pending verification')
    await act(async () => {
      await Promise.resolve()
    })
    expect(api.mock.calls.filter((call) => (call[0] as Record<string, unknown>).action === 'append')).toHaveLength(1)

    await click(button('Check append status'))
    expect(api).toHaveBeenCalledWith({ ...SCOPE, action: 'appendStatus', opId })
    expect(container.textContent).toContain('Committed')
    expect(container.textContent).toContain('rep-new')

    // Revoking while a read response is pending discards the late response.
    await resetProject()
    const late = deferred<{ ok: true; value: { items: (typeof artifactItem)[] } }>()
    const grantsRead = grantMock()
    const readApi = vi.fn((input: Record<string, unknown>) => (input.action === 'list' ? late.promise : Promise.resolve({ ok: false, code: 'invalid', requestId: 'x' })))
    await renderProject({ projectGrants: grantsRead, projectArtifacts: readApi, ...events.handlers })
    await authorize(['artifact.read'])
    await click(button('Refresh artifacts'))
    await click(button('Revoke access'))
    await act(async () => {
      late.resolve({ ok: true, value: { items: [artifactItem] } })
      await late.promise
      await Promise.resolve()
    })
    expect(container.textContent).not.toContain('rep-1')

    // A late response from an old project or grant does not pollute the new selection.
    const old = deferred<{ ok: true; value: { items: (typeof artifactItem)[] } }>()
    const readApi2 = vi.fn((input: Record<string, unknown>) => (input.action === 'list' ? old.promise : Promise.resolve({ ok: false, code: 'invalid', requestId: 'x' })))
    await renderProject({ projectGrants: grantMock(), projectArtifacts: readApi2, ...eventBus().handlers })
    await authorize(['artifact.read'])
    await click(button('Refresh artifacts'))
    const nextGrants = grantMock()
    const nextApi = vi.fn(async () => ({ ok: true, value: { items: [] } }))
    await renderProject({ projectId: 'p2', projectPath: '/other', projectGrants: nextGrants, projectArtifacts: nextApi, ...eventBus().handlers })
    await act(async () => {
      old.resolve({ ok: true, value: { items: [artifactItem] } })
      await old.promise
      await Promise.resolve()
    })
    expect(container.textContent).not.toContain('rep-1')
    expect(nextGrants).not.toHaveBeenCalled()
  })

  it('drops an append receipt that arrives after a matching artifact change event while keeping the opId', async () => {
    const events = eventBus()
    const grants = grantMock()
    const receipt = { artifactId: 'rep-new', revision: 'v1', digest: DIGEST, createdAt: '2027-01-01T00:00:00.000Z' }
    const pendingAppend = deferred<{ ok: true; value: typeof receipt }>()
    const api = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'previewAppend')
        return { ok: true, value: { planId: 'plan-a', digest: DIGEST, summary: { artifactId: 'new', revision: 'v1', classification: 'internal', source: 'manual' } } }
      if (input.action === 'append') return pendingAppend.promise
      return { ok: false, code: 'invalid', requestId: 'other' }
    })
    await renderProject({ projectGrants: grants, projectArtifacts: api, ...events.handlers })
    await authorize(['artifact.append'])
    await click(button('Preview append'))
    await click(button('Confirm append'))
    const appendCall = api.mock.calls.find((call) => (call[0] as Record<string, unknown>).action === 'append')![0] as Record<string, unknown>
    const opId = appendCall.opId
    await events.fire('artifactChanged', { projectId: 'p1' })
    await act(async () => {
      pendingAppend.resolve({ ok: true, value: receipt })
      await pendingAppend.promise
      await Promise.resolve()
    })
    expect(container.textContent).not.toContain('Committed')
    expect(container.textContent).not.toContain('rep-new')
    expect(container.textContent).toContain(String(opId))
    expect(container.textContent).toContain('Pending verification')
  })

  it('clears grants, handles, details, and exports on invalidation events and on project or path switches', async () => {
    const events = eventBus()
    const grants = grantMock()
    const staticApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'list') return { ok: true, value: { epoch: 2, items: [staticItem('panel', 'panel-mark')] } }
      if (input.action === 'openPanel') return { ok: true, value: { kind: 'panel', key: 'panel-mark', digest: 'c'.repeat(64), text: 'PANEL-OUTPUT', epoch: 2 } }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    const artifactApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'list') return { ok: true, value: { items: [artifactItem] } }
      if (input.action === 'get') return { ok: true, value: artifactDetail }
      if (input.action === 'verify') return { ok: true, value: verification }
      if (input.action === 'export') return { ok: true, value: { projectId: 'p1', ...VERSION, format: 'json', mediaType: 'application/json', content: 'EXPORTED-BODY' } }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    const setup = async () => {
      await renderProject({ projectGrants: grants, staticPackages: staticApi, projectArtifacts: artifactApi, ...events.handlers })
      await authorize(['discover', 'openPanel', 'artifact.read', 'artifact.export'], { objects: JSON.stringify([VERSION]), format: 'json' })
      await click(button('Refresh packages'))
      await click(button('Open panel'))
      await click(button('Refresh artifacts'))
      await click(button('Read details'))
      await click(button('Verify integrity'))
      await click(button('Confirm read-only export'))
      expect(container.textContent).toContain('panel-mark')
      expect(container.textContent).toContain('PANEL-OUTPUT')
      expect(container.textContent).toContain('EXPORTED-BODY')
    }
    await setup()

    await events.fire('grants', { projectId: 'other' })
    expect(container.textContent).toContain('grant-1')
    expect(container.textContent).toContain('EXPORTED-BODY')
    await events.fire('artifactChanged', { projectId: 'other' })
    expect(container.textContent).toContain('EXPORTED-BODY')
    await events.fire('staticInvalidated')
    expect(container.textContent).toContain('grant-1')
    expect(container.textContent).toContain('EXPORTED-BODY')
    expect(container.textContent).not.toContain('panel-mark')
    expect(container.textContent).not.toContain('PANEL-OUTPUT')
    await events.fire('artifactChanged', { projectId: 'p1' })
    expect(container.textContent).not.toContain('EXPORTED-BODY')
    expect(container.textContent).not.toContain('{"summary":"Reviewed"}')
    expect(container.textContent).toContain('grant-1')

    await resetProject()
    await setup()
    await renderProject({ projectId: 'p2', projectPath: '/repo-b', projectGrants: grants, staticPackages: staticApi, projectArtifacts: artifactApi, ...events.handlers })
    expect(container.textContent).not.toContain('grant-1')
    expect(container.textContent).not.toContain('PANEL-OUTPUT')
    expect(container.textContent).not.toContain('EXPORTED-BODY')

    await setup()
    await renderProject({ projectId: 'p1', projectPath: '/other-root', projectGrants: grants, staticPackages: staticApi, projectArtifacts: artifactApi, ...events.handlers })
    expect(container.textContent).not.toContain('grant-1')
    expect(container.textContent).not.toContain('panel-mark')
    expect(container.textContent).not.toContain('EXPORTED-BODY')
    expect(grants.mock.calls.filter((call) => (call[0] as Record<string, unknown>).action === 'request')).toHaveLength(3)
  })

  it('invalidates grants only for the matching project and discards pending work', async () => {
    const events = eventBus()
    const grants = grantMock()
    const pendingList = deferred<{ ok: true; value: { items: (typeof artifactItem)[] } }>()
    const artifactApi = vi.fn((input: Record<string, unknown>) =>
      input.action === 'list' ? pendingList.promise : Promise.resolve({ ok: false, code: 'invalid', requestId: 'x' }),
    )
    await renderProject({ projectGrants: grants, projectArtifacts: artifactApi, ...events.handlers })
    await authorize(['artifact.read'])
    await click(button('Refresh artifacts'))
    expect(container.textContent).toContain('Waiting for the host')

    await events.fire('grants', { projectId: 'other' })
    expect(container.textContent).toContain('grant-1')
    expect(container.textContent).toContain('Waiting for the host')

    await events.fire('grants', { projectId: 'p1' })
    expect(container.textContent).not.toContain('grant-1')
    expect(container.textContent).not.toContain('Waiting for the host')
    expect(container.textContent).toContain('Access ended. Request a new grant to continue.')
    await act(async () => {
      pendingList.resolve({ ok: true, value: { items: [artifactItem] } })
      await pendingList.promise
      await Promise.resolve()
    })
    expect(container.textContent).not.toContain('rep-1')
    expect(container.textContent).not.toContain('grant-1')
  })

  it('invalidates artifact state by project while keeping the grant, static panel, and manual append status', async () => {
    const events = eventBus()
    const grants = grantMock()
    const receipt = { artifactId: 'rep-new', revision: 'v1', digest: DIGEST, createdAt: '2027-01-01T00:00:00.000Z' }
    const pendingStatus = deferred<{ ok: true; value: typeof receipt }>()
    let previewCount = 0
    let statusCount = 0
    const staticApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'list') return { ok: true, value: { epoch: 2, items: [staticItem('panel', 'panel-mark')] } }
      if (input.action === 'openPanel') return { ok: true, value: { kind: 'panel', key: 'panel-mark', digest: 'c'.repeat(64), text: 'PANEL-OUTPUT', epoch: 2 } }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    const artifactApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'list') return { ok: true, value: { items: [artifactItem] } }
      if (input.action === 'get') return { ok: true, value: artifactDetail }
      if (input.action === 'verify') return { ok: true, value: verification }
      if (input.action === 'export') return { ok: true, value: { projectId: 'p1', ...VERSION, format: 'json', mediaType: 'application/json', content: 'EXPORTED-BODY' } }
      if (input.action === 'previewAppend')
        return { ok: true, value: { planId: `plan-${++previewCount}`, digest: DIGEST, summary: { artifactId: 'new', revision: 'v1', classification: 'internal', source: 'manual' } } }
      if (input.action === 'append') return { ok: true, value: receipt }
      if (input.action === 'appendStatus') {
        statusCount += 1
        return statusCount === 1 ? pendingStatus.promise : { ok: true, value: receipt }
      }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    await renderProject({ projectGrants: grants, staticPackages: staticApi, projectArtifacts: artifactApi, ...events.handlers })
    await authorize(['discover', 'openPanel', 'artifact.read', 'artifact.export', 'artifact.append'], { objects: JSON.stringify([VERSION]), format: 'json' })
    await click(button('Refresh packages'))
    await click(button('Open panel'))
    await click(button('Preview append'))
    await click(button('Confirm append'))
    await click(button('Preview append'))
    await click(button('Refresh artifacts'))
    await click(button('Read details'))
    await click(button('Verify integrity'))
    await click(button('Confirm read-only export'))
    const appendCall = artifactApi.mock.calls.find((call) => (call[0] as Record<string, unknown>).action === 'append')![0] as Record<string, unknown>
    const opId = appendCall.opId
    await click(button('Check append status'))
    expect(container.textContent).toContain('plan-2')
    expect(container.textContent).toContain('rep-new')
    expect(container.textContent).toContain('EXPORTED-BODY')
    expect(container.textContent).toContain('{"summary":"Reviewed"}')
    expect(container.textContent).toContain('PANEL-OUTPUT')
    expect(container.textContent).toContain('panel-mark')
    expect(container.textContent).toContain('Waiting for the host')

    await events.fire('artifactInvalidated', { projectId: 'other' })
    expect(container.textContent).toContain('plan-2')
    expect(container.textContent).toContain('rep-new')
    expect(container.textContent).toContain('EXPORTED-BODY')
    expect(container.textContent).toContain('PANEL-OUTPUT')
    expect(container.textContent).toContain('grant-1')
    expect(container.textContent).toContain('Waiting for the host')

    await events.fire('artifactInvalidated', { projectId: 'p1' })
    expect(container.textContent).not.toContain('plan-2')
    expect(container.textContent).not.toContain('rep-new')
    expect(container.textContent).not.toContain('EXPORTED-BODY')
    expect(container.textContent).not.toContain('{"summary":"Reviewed"}')
    expect(container.textContent).not.toContain('Waiting for the host')
    expect(container.textContent).toContain('grant-1')
    expect(container.textContent).toContain('PANEL-OUTPUT')
    expect(container.textContent).toContain('panel-mark')
    expect(container.textContent).toContain('Pending verification')
    expect(container.textContent).toContain(String(opId))

    await act(async () => {
      pendingStatus.resolve({ ok: true, value: { ...receipt, artifactId: 'late-receipt' } })
      await pendingStatus.promise
      await Promise.resolve()
    })
    expect(container.textContent).not.toContain('late-receipt')
    expect(container.textContent).not.toContain('Committed')

    await click(button('Check append status'))
    expect(artifactApi.mock.calls.filter((call) => (call[0] as Record<string, unknown>).action === 'appendStatus')).toHaveLength(2)
    expect(artifactApi).toHaveBeenCalledWith({ ...SCOPE, action: 'appendStatus', opId })
    expect(container.textContent).toContain('Committed')
    expect(container.textContent).toContain('rep-new')

    // A missing projectId is fail-closed for artifact state but keeps grant and static panel state.
    await click(button('Read details'))
    await click(button('Preview append'))
    expect(container.textContent).toContain('plan-3')
    expect(container.textContent).toContain('{"summary":"Reviewed"}')
    await events.fire('artifactInvalidated')
    expect(container.textContent).not.toContain('plan-3')
    expect(container.textContent).not.toContain('rep-new')
    expect(container.textContent).not.toContain('{"summary":"Reviewed"}')
    expect(container.textContent).toContain('grant-1')
    expect(container.textContent).toContain('PANEL-OUTPUT')
    expect(container.textContent).toContain('panel-mark')
  })

  it('does not fall back to the old static package channel when distributionV1 is missing', async () => {
    const staticApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'list') return { ok: true, value: { epoch: 1, items: [staticItem('panel', 'static-only')] } }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    await renderProject({ projectGrants: grantMock(), staticPackages: staticApi, ...eventBus().handlers })
    await authorize(['manage', 'discover'])
    const distribution = [...container.querySelectorAll('section')]
      .find(section => section.querySelector('h3')?.textContent?.trim() === 'Distribution')
    expect(distribution?.textContent).toContain('Unavailable or unsupported by this desktop version')
    expect(distribution?.querySelector('button')).toBeNull()
    expect(staticApi).not.toHaveBeenCalled()

    const distApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'preview') return { ok: true, value: distributionPlan() }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    await resetProject()
    await renderProject({ projectGrants: grantMock(), staticPackages: staticApi, distributionV1: distApi, ...eventBus().handlers })
    await authorize(['manage'])
    await change(control('Distribution source'), 'lab')
    await change(control('Release digest'), DIGEST)
    await click(button('Preview distribution'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'preview', sourceId: 'lab', releaseDigest: DIGEST })
    expect(staticApi).not.toHaveBeenCalled()
  })

  it('runs distribution actions on the new channel and clears each panel domain independently', async () => {
    const events = eventBus()
    const staticApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'list') return { ok: true, value: { epoch: 2, items: [staticItem('panel', 'panel-mark')] } }
      if (input.action === 'openPanel') return { ok: true, value: { kind: 'panel', key: 'panel-mark', digest: 'c'.repeat(64), text: 'PANEL-OUTPUT', epoch: 2 } }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    const artifactApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'list') return { ok: true, value: { items: [artifactItem] } }
      if (input.action === 'get') return { ok: true, value: artifactDetail }
      if (input.action === 'verify') return { ok: true, value: verification }
      if (input.action === 'export') return { ok: true, value: { projectId: 'p1', ...VERSION, format: 'json', mediaType: 'application/json', content: 'EXPORTED-BODY' } }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    const distApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'preview' || input.action === 'confirm' || input.action === 'repair') {
        return { ok: true, value: distributionPlan() }
      }
      if (input.action === 'apply' || input.action === 'promote' || input.action === 'rollback') {
        return { ok: true, value: distributionReceipt(String(input.opId)) }
      }
      if (input.action === 'status' || input.action === 'reconcile') {
        return { ok: true, value: distributionOp(String(input.opId)) }
      }
      if (input.action === 'list') {
        if (input.cursor === 'dist-next') return { ok: true, value: { epoch: 2, items: [{ ...distributionItem, handle: 'dist-handle-2', key: 'pub/pack#skill-id', kind: 'skill', contributionId: 'skill-id' }] } }
        return { ok: true, value: { epoch: 2, items: [distributionItem], next: 'dist-next' } }
      }
      if (input.action === 'openPanel') return { ok: true, value: { kind: 'panel', key: 'pub/pack#dist-panel-id', digest: 'e'.repeat(64), text: 'DIST-OUTPUT', epoch: 2 } }
      if (input.action === 'runCommand') return { ok: true, value: { kind: 'command', key: 'pub/pack#dist-panel-id', digest: 'e'.repeat(64), text: 'DIST-MANUAL', epoch: 2, auditId: 'audit-88' } }
      if (input.action === 'readSkill') return { ok: true, value: { kind: 'skill', key: 'pub/pack#skill-id', digest: 'e'.repeat(64), text: 'DIST-SKILL', epoch: 2 } }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    await renderProject({
      projectGrants: grantMock(), staticPackages: staticApi, projectArtifacts: artifactApi,
      distributionV1: distApi, ...events.handlers,
    })
    await authorize(['manage', 'discover', 'openPanel', 'artifact.read', 'artifact.export'], {
      objects: JSON.stringify([VERSION]), format: 'json',
    })
    await change(control('Distribution source'), 'lab')
    await change(control('Release digest'), DIGEST)
    await click(button('Preview distribution'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'preview', sourceId: 'lab', releaseDigest: DIGEST })
    expect(container.textContent).toContain('dist-plan-1')
    await click(button('Confirm plan'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'confirm', planId: 'dist-plan-1' })
    await click(button('Apply distribution'))
    const applyCall = distApi.mock.calls.find((call) => (call[0] as Record<string, unknown>).action === 'apply')![0] as Record<string, unknown>
    expect(applyCall).toMatchObject({ ...SCOPE, action: 'apply', planId: 'dist-plan-1', expectedEpoch: 2 })
    expect(applyCall.opId).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(container.textContent).toContain('audit-dist')
    await click(button('Check distribution status'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'status', opId: applyCall.opId })
    expect(container.textContent).toContain('committed')
    await click(button('Reconcile'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'reconcile', opId: applyCall.opId })

    await click(button('Refresh distribution'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'list' })
    expect(container.textContent).toContain('dist-handle')
    await click(button('Load more distribution'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'list', cursor: 'dist-next' })
    expect(container.textContent).toContain('dist-handle-2')
    await click(button('Open distribution panel'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'openPanel', handle: 'dist-handle' })
    expect(container.textContent).toContain('DIST-OUTPUT')

    await click(button('Refresh packages'))
    await click(button('Open panel'))
    await click(button('Refresh artifacts'))
    await click(button('Read details'))
    await click(button('Verify integrity'))
    await click(button('Confirm read-only export'))
    expect(container.textContent).toContain('PANEL-OUTPUT')
    expect(container.textContent).toContain('EXPORTED-BODY')

    await events.fire('distributionChanged', { projectId: 'other', epoch: 9 })
    expect(container.textContent).toContain('DIST-OUTPUT')
    expect(container.textContent).toContain('EXPORTED-BODY')
    await events.fire('distributionChanged', { projectId: 'p1', epoch: 9 })
    expect(container.textContent).not.toContain('DIST-OUTPUT')
    expect(container.textContent).not.toContain('dist-handle')
    expect(container.textContent).toContain('PANEL-OUTPUT')
    expect(container.textContent).toContain('EXPORTED-BODY')

    await click(button('Refresh distribution'))
    await click(button('Open distribution panel'))
    expect(container.textContent).toContain('DIST-OUTPUT')
    await events.fire('distributionInvalidated')
    expect(container.textContent).not.toContain('DIST-OUTPUT')
    expect(container.textContent).not.toContain('dist-handle')
    expect(container.textContent).not.toContain('dist-plan-1')
    expect(container.textContent).toContain('PANEL-OUTPUT')
    expect(container.textContent).toContain('EXPORTED-BODY')
    expect(container.textContent).toContain('grant-1')

    await click(button('Refresh distribution'))
    await click(button('Open distribution panel'))
    await events.fire('staticInvalidated')
    expect(container.textContent).not.toContain('PANEL-OUTPUT')
    expect(container.textContent).not.toContain('panel-mark')
    expect(container.textContent).toContain('DIST-OUTPUT')
    expect(container.textContent).toContain('EXPORTED-BODY')
    expect(container.textContent).toContain('grant-1')

    await events.fire('artifactInvalidated', { projectId: 'p1' })
    expect(container.textContent).not.toContain('EXPORTED-BODY')
    expect(container.textContent).not.toContain('{"summary":"Reviewed"}')
    expect(container.textContent).toContain('DIST-OUTPUT')
    expect(container.textContent).toContain('grant-1')
  })

  it('reuses the same opId when retrying a distribution apply after an unknown result and keeps it for status and reconcile', async () => {
    const events = eventBus()
    let applyAttempts = 0
    const distApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'preview' || input.action === 'confirm') return { ok: true, value: distributionPlan() }
      if (input.action === 'apply') {
        applyAttempts += 1
        if (applyAttempts === 1) return { ok: false, code: 'timeout', requestId: 'req-timeout' }
        return { ok: true, value: distributionReceipt(String(input.opId)) }
      }
      if (input.action === 'status' || input.action === 'reconcile') return { ok: true, value: distributionOp(String(input.opId)) }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    await renderProject({ projectGrants: grantMock(), distributionV1: distApi, ...events.handlers })
    await authorize(['manage'])
    await change(control('Distribution source'), 'lab')
    await change(control('Release digest'), DIGEST)
    await click(button('Preview distribution'))
    await click(button('Confirm plan'))
    await click(button('Apply distribution'))
    const applyCalls = () => distApi.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((input) => input.action === 'apply')
    expect(applyCalls()).toHaveLength(1)
    const firstApply = applyCalls()[0]
    expect(firstApply).toMatchObject({ ...SCOPE, action: 'apply', planId: 'dist-plan-1', expectedEpoch: 2 })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('timed out')
    expect(container.textContent).toContain('dist-plan-1')
    expect(button('Apply distribution').disabled).toBe(false)

    await click(button('Apply distribution'))
    expect(applyCalls()).toHaveLength(2)
    const secondApply = applyCalls()[1]
    expect(secondApply).toMatchObject({ ...SCOPE, action: 'apply', planId: 'dist-plan-1', expectedEpoch: 2 })
    expect(secondApply.opId).toBe(firstApply.opId)
    expect(container.textContent).toContain('audit-dist')
    expect(container.textContent).toContain(String(firstApply.opId))

    await click(button('Check distribution status'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'status', opId: firstApply.opId })
    expect(container.textContent).toContain('committed')
    await click(button('Reconcile'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'reconcile', opId: firstApply.opId })
  })

  it('maps runCommand and readSkill without legacy static packages and keeps ordinary manage on apply', async () => {
    const events = eventBus()
    const distApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'preview' || input.action === 'confirm') {
        return { ok: true, value: distributionPlan() }
      }
      if (input.action === 'apply' || input.action === 'promote' || input.action === 'rollback') {
        return { ok: true, value: distributionReceipt(String(input.opId)) }
      }
      if (input.action === 'list') {
        return { ok: true, value: { epoch: 2, items: [
          { ...distributionItem, handle: 'cmd-handle', key: 'pub/pack#cmd-id', kind: 'command', contributionId: 'cmd-id' },
          { ...distributionItem, handle: 'skill-handle', key: 'pub/pack#skill-id', kind: 'skill', contributionId: 'skill-id' },
        ] } }
      }
      if (input.action === 'runCommand') {
        return { ok: true, value: { kind: 'command', key: 'pub/pack#cmd-id', digest: 'e'.repeat(64), text: 'DIST-MANUAL', epoch: 2, auditId: 'audit-77' } }
      }
      if (input.action === 'readSkill') {
        return { ok: true, value: { kind: 'skill', key: 'pub/pack#skill-id', digest: 'e'.repeat(64), text: 'DIST-SKILL', epoch: 2 } }
      }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    await renderProject({ projectGrants: grantMock(), distributionV1: distApi, ...events.handlers })
    expect(container.textContent).toContain('Unavailable or unsupported by this desktop version')
    const manageLabel = [...container.querySelectorAll('label')].find(label => label.textContent?.includes('manage'))
    expect(manageLabel?.textContent).toContain('Manage distribution')
    await authorize(['manage', 'discover', 'openPanel', 'runCommand', 'readSkill'])
    expect(buttons().some(item => item.textContent?.includes('Repair'))).toBe(false)
    expect([...container.querySelectorAll('label')].some(label => label.textContent?.includes('Repair unbind'))).toBe(false)

    await click(button('Refresh distribution'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'list' })
    await click(button('View distribution instructions'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'runCommand', handle: 'cmd-handle' })
    expect(container.textContent).toContain('DIST-MANUAL')
    expect(container.textContent).toContain('audit-77')
    await click(button('Read distribution skill'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'readSkill', handle: 'skill-handle' })
    expect(container.textContent).toContain('DIST-SKILL')
    expect(container.textContent).not.toContain('DIST-MANUAL')

    await change(control('Distribution source'), 'lab')
    await change(control('Release digest'), DIGEST)
    await click(button('Preview distribution'))
    expect(container.textContent).toContain('dist-plan-1')
    await click(button('Confirm plan'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'confirm', planId: 'dist-plan-1' })
    expect(button('Apply distribution')).toBeInstanceOf(HTMLButtonElement)
    expect(buttons().some(item => item.textContent?.includes('Promote'))).toBe(false)
    expect(buttons().some(item => item.textContent?.includes('Rollback'))).toBe(false)
    await click(button('Apply distribution'))
    const applyCall = distApi.mock.calls.find((call) => (call[0] as Record<string, unknown>).action === 'apply')![0] as Record<string, unknown>
    expect(applyCall).toMatchObject({ ...SCOPE, action: 'apply', planId: 'dist-plan-1', expectedEpoch: 2 })
    expect(applyCall.opId).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(container.textContent).toContain('audit-dist')
    expect(distApi.mock.calls.some(([input]) => ['repair', 'promote', 'rollback'].includes((input as Record<string, unknown>).action as string))).toBe(false)
  })

  it('shows repair controls only for the host-trusted repair capability and commits only apply', async () => {
    const events = eventBus()
    const distApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'repair' || input.action === 'confirm') return { ok: true, value: distributionPlan() }
      if (input.action === 'apply' || input.action === 'promote' || input.action === 'rollback') {
        return { ok: true, value: distributionReceipt(String(input.opId)) }
      }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    Object.assign(distApi, { capabilities: { repair: true, mode: 'repair' } })
    await renderProject({ projectGrants: grantMock(), distributionV1: distApi, ...events.handlers })
    await authorize(['manage'])
    expect(buttons().some(item => item.textContent?.includes('Repair distribution'))).toBe(true)
    expect(buttons().some(item => item.textContent?.includes('Preview distribution'))).toBe(false)
    expect(buttons().some(item => item.textContent?.includes('Preview unbind'))).toBe(false)
    expect([...container.querySelectorAll('label')].some(label => label.textContent?.includes('Release digest'))).toBe(false)
    expect([...container.querySelectorAll('label')].some(label => label.textContent?.includes('Unbind digests'))).toBe(false)

    await change(control('Distribution source'), 'lab')
    await change(control('Repair unbind digests'), DIGEST)
    await click(button('Repair distribution'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'repair', sourceId: 'lab', unbind: [DIGEST] })
    expect(container.textContent).toContain('dist-plan-1')

    await click(button('Confirm plan'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'confirm', planId: 'dist-plan-1' })
    expect(button('Apply distribution')).toBeInstanceOf(HTMLButtonElement)
    expect(buttons().some(item => item.textContent?.includes('Promote'))).toBe(false)
    expect(buttons().some(item => item.textContent?.includes('Rollback'))).toBe(false)
    await click(button('Apply distribution'))
    const applyCall = distApi.mock.calls.find((call) => (call[0] as Record<string, unknown>).action === 'apply')![0] as Record<string, unknown>
    expect(applyCall).toMatchObject({ ...SCOPE, action: 'apply', planId: 'dist-plan-1', expectedEpoch: 2 })
    expect(distApi.mock.calls.some(([input]) => ['preview', 'promote', 'rollback'].includes((input as Record<string, unknown>).action as string))).toBe(false)
  })

  it('renders only the commit action selected by the host plan mode for promote and rollback', async () => {
    const events = eventBus()
    const promoteApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'preview' || input.action === 'confirm') return { ok: true, value: distributionPlan() }
      if (input.action === 'promote') return { ok: true, value: distributionReceipt(String(input.opId)) }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    Object.assign(promoteApi, { capabilities: { repair: false, mode: 'promote' } })
    await renderProject({ projectGrants: grantMock(), distributionV1: promoteApi, ...events.handlers })
    await authorize(['manage'])
    expect(buttons().some(item => item.textContent?.includes('Repair'))).toBe(false)
    expect(buttons().some(item => item.textContent?.includes('Preview unbind'))).toBe(false)
    expect([...container.querySelectorAll('label')].some(label => label.textContent?.includes('Unbind digests'))).toBe(false)
    await change(control('Distribution source'), 'lab')
    await change(control('Release digest'), DIGEST)
    await click(button('Preview distribution'))
    await click(button('Confirm plan'))
    expect(button('Promote')).toBeInstanceOf(HTMLButtonElement)
    expect(buttons().some(item => item.textContent?.includes('Apply distribution'))).toBe(false)
    expect(buttons().some(item => item.textContent?.includes('Rollback'))).toBe(false)
    await click(button('Promote'))
    const promoteCall = promoteApi.mock.calls.find((call) => (call[0] as Record<string, unknown>).action === 'promote')![0] as Record<string, unknown>
    expect(promoteCall).toMatchObject({ ...SCOPE, action: 'promote', planId: 'dist-plan-1', expectedEpoch: 2 })
    expect(promoteCall.opId).toMatch(/^[A-Za-z0-9_-]+$/)

    await resetProject()
    const rollbackApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'preview' || input.action === 'confirm') return { ok: true, value: distributionPlan() }
      if (input.action === 'rollback') return { ok: true, value: distributionReceipt(String(input.opId)) }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    Object.assign(rollbackApi, { capabilities: { repair: false, mode: 'rollback' } })
    await renderProject({ projectGrants: grantMock(), distributionV1: rollbackApi, ...events.handlers })
    await authorize(['manage'])
    await change(control('Distribution source'), 'lab')
    await change(control('Release digest'), DIGEST)
    await click(button('Preview distribution'))
    await click(button('Confirm plan'))
    expect(button('Rollback')).toBeInstanceOf(HTMLButtonElement)
    expect(buttons().some(item => item.textContent?.includes('Apply distribution'))).toBe(false)
    expect(buttons().some(item => item.textContent?.includes('Promote'))).toBe(false)
    await click(button('Rollback'))
    const rollbackCall = rollbackApi.mock.calls.find((call) => (call[0] as Record<string, unknown>).action === 'rollback')![0] as Record<string, unknown>
    expect(rollbackCall).toMatchObject({ ...SCOPE, action: 'rollback', planId: 'dist-plan-1', expectedEpoch: 2 })
    expect(rollbackCall.opId).toMatch(/^[A-Za-z0-9_-]+$/)
  })

  it('drops late distribution results after invalidation or a matching change event', async () => {
    const events = eventBus()
    const latePanel = deferred<{ ok: true; value: { kind: 'panel'; key: string; digest: string; text: string; epoch: number } }>()
    const latePreview = deferred<{ ok: true; value: ReturnType<typeof distributionPlan> }>()
    let previewCount = 0
    const distApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'list') return { ok: true, value: { epoch: 2, items: [distributionItem] } }
      if (input.action === 'openPanel') return latePanel.promise
      if (input.action === 'preview') {
        previewCount += 1
        return previewCount === 1 ? latePreview.promise : { ok: true, value: { ...distributionPlan(), planId: 'dist-plan-2' } }
      }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    await renderProject({ projectGrants: grantMock(), staticPackages: vi.fn(), distributionV1: distApi, ...events.handlers })
    await authorize(['manage', 'discover', 'openPanel'])
    await click(button('Refresh distribution'))
    await click(button('Open distribution panel'))
    expect(container.textContent).toContain('Waiting for the host')
    await events.fire('distributionInvalidated')
    expect(container.textContent).not.toContain('Waiting for the host')
    expect(container.textContent).not.toContain('dist-handle')
    await act(async () => {
      latePanel.resolve({ ok: true, value: { kind: 'panel', key: 'pub/pack#dist-panel-id', digest: 'e'.repeat(64), text: 'LATE-DIST-OUTPUT', epoch: 2 } })
      await latePanel.promise
      await Promise.resolve()
    })
    expect(container.textContent).not.toContain('LATE-DIST-OUTPUT')
    expect(container.textContent).toContain('grant-1')

    await change(control('Distribution source'), 'lab')
    await change(control('Release digest'), DIGEST)
    await click(button('Preview distribution'))
    expect(container.textContent).toContain('Waiting for the host')
    await events.fire('distributionChanged', { projectId: 'p1', epoch: 3 })
    expect(container.textContent).not.toContain('Waiting for the host')
    await act(async () => {
      latePreview.resolve({ ok: true, value: { ...distributionPlan(), planId: 'late-plan' } })
      await latePreview.promise
      await Promise.resolve()
    })
    expect(container.textContent).not.toContain('late-plan')
    await click(button('Preview distribution'))
    expect(container.textContent).toContain('dist-plan-2')
  })

  it('previews ordinary unbind separately without exposing repair to ordinary manage', async () => {
    const events = eventBus()
    const unbindPlan = () => ({
      ...distributionPlan('unbind-plan'), diff: { bound: [], removed: [DIGEST], retained: [] },
    })
    const distApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'preview') return { ok: true, value: unbindPlan() }
      if (input.action === 'confirm') return { ok: true, value: unbindPlan() }
      if (input.action === 'apply') return { ok: true, value: distributionReceipt(String(input.opId)) }
      if (input.action === 'repair') return { ok: true, value: { ...distributionPlan('repair-plan'), proofs: [], locks: [] } }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    await renderProject({ projectGrants: grantMock(), distributionV1: distApi, ...events.handlers })
    await authorize(['manage'])
    expect(buttons().some(item => item.textContent?.includes('Repair'))).toBe(false)
    expect([...container.querySelectorAll('label')].some(label => label.textContent?.includes('Repair unbind'))).toBe(false)
    await change(control('Distribution source'), 'lab')
    await change(control('Release digest'), DIGEST)
    await change(control('Unbind digests'), DIGEST)
    await click(button('Preview unbind'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'preview', sourceId: 'lab', unbind: [DIGEST] })
    const previewCall = distApi.mock.calls.at(-1)![0] as Record<string, unknown>
    expect(previewCall).not.toHaveProperty('releaseDigest')
    expect(previewCall).not.toHaveProperty('select')
    expect(distApi.mock.calls.some(([input]) => (input as Record<string, unknown>).action === 'repair')).toBe(false)
    expect(container.textContent).toContain('unbind-plan')
    expect(container.textContent).toContain('Impact')
    expect(container.textContent).toContain('removed 1')
    expect(container.textContent).toContain(DIGEST)

    await click(button('Confirm plan'))
    expect(distApi).toHaveBeenCalledWith({ ...SCOPE, action: 'confirm', planId: 'unbind-plan' })
    await click(button('Apply distribution'))
    const applyCall = distApi.mock.calls.find((call) => (call[0] as Record<string, unknown>).action === 'apply')![0] as Record<string, unknown>
    expect(applyCall).toMatchObject({ ...SCOPE, action: 'apply', planId: 'unbind-plan', expectedEpoch: 2 })
    expect(applyCall.opId).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(distApi.mock.calls.some(([input]) => (input as Record<string, unknown>).action === 'repair')).toBe(false)
    expect(buttons().some(item => item.textContent?.includes('Repair'))).toBe(false)
    expect(distApi.mock.calls.some(([input]) => (input as Record<string, unknown>).action === 'repair')).toBe(false)
  })

  it('rejects malformed distribution success responses in the UI without applying them', async () => {
    const events = eventBus()
    const previewApi = vi.fn(async () => ({
      ok: true as const,
      value: { ...distributionPlan(), stamp: { ...distributionPlan().stamp, epoch: 9 } },
    }))
    await renderProject({ projectGrants: grantMock(), distributionV1: previewApi, ...events.handlers })
    await authorize(['manage'])
    await change(control('Distribution source'), 'lab')
    await change(control('Release digest'), DIGEST)
    await click(button('Preview distribution'))
    expect(container.textContent).toContain('Unavailable or unsupported by this desktop version.')
    expect(container.textContent).not.toContain('dist-plan-1')
    expect(container.textContent).not.toContain('Confirm plan')

    await resetProject()
    const commitApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'preview' || input.action === 'confirm') return { ok: true, value: distributionPlan() }
      if (input.action === 'apply') return { ok: true, value: { ...distributionReceipt(String(input.opId)), epoch: 9 } }
      if (input.action === 'status') return { ok: true, value: { intent: distributionIntent(String(input.opId)), state: 'committed' } }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    await renderProject({ projectGrants: grantMock(), distributionV1: commitApi, ...events.handlers })
    await authorize(['manage'])
    await change(control('Distribution source'), 'lab')
    await change(control('Release digest'), DIGEST)
    await click(button('Preview distribution'))
    await click(button('Confirm plan'))
    await click(button('Apply distribution'))
    expect(container.textContent).toContain('Unavailable or unsupported by this desktop version.')
    expect(container.textContent).not.toContain('audit-dist')
    await click(button('Check distribution status'))
    expect(container.textContent).toContain('Unavailable or unsupported by this desktop version.')
    expect(container.textContent).not.toContain('committed')
  })

  it('clears static panel state and pending work on invalidation without touching grant or artifact panel', async () => {
    const events = eventBus()
    const grants = grantMock()
    const pendingPanel = deferred<{ ok: true; value: { kind: 'panel'; key: string; digest: string; text: string; epoch: number } }>()
    const staticApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'list') return { ok: true, value: { epoch: 2, items: [staticItem('panel', 'panel-mark')] } }
      if (input.action === 'openPanel') return pendingPanel.promise
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    const artifactApi = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'list') return { ok: true, value: { items: [artifactItem] } }
      if (input.action === 'get') return { ok: true, value: artifactDetail }
      if (input.action === 'verify') return { ok: true, value: verification }
      if (input.action === 'export') return { ok: true, value: { projectId: 'p1', ...VERSION, format: 'json', mediaType: 'application/json', content: 'EXPORTED-BODY' } }
      return { ok: false, code: 'invalid', requestId: 'x' }
    })
    await renderProject({ projectGrants: grants, staticPackages: staticApi, projectArtifacts: artifactApi, ...events.handlers })
    await authorize(['manage', 'discover', 'openPanel', 'artifact.read', 'artifact.export'], { objects: JSON.stringify([VERSION]), format: 'json' })
    await click(button('Refresh packages'))
    await click(button('Refresh artifacts'))
    await click(button('Read details'))
    await click(button('Verify integrity'))
    await click(button('Confirm read-only export'))
    await change(control('Strict package JSON'), '{"hostApi":1}')
    await click(button('Open panel'))
    expect(container.textContent).toContain('panel-mark')
    expect(container.textContent).toContain('Waiting for the host')
    expect((control('Strict package JSON') as HTMLTextAreaElement).value).toBe('{"hostApi":1}')

    await events.fire('staticInvalidated')
    expect(container.textContent).not.toContain('Waiting for the host')
    expect(container.textContent).not.toContain('panel-mark')
    expect(container.textContent).not.toContain('PANEL-OUTPUT')
    expect(container.textContent).toContain('grant-1')
    expect(container.textContent).toContain('EXPORTED-BODY')
    expect(container.textContent).toContain('{"summary":"Reviewed"}')
    expect((control('Strict package JSON') as HTMLTextAreaElement).value).toBe('')

    await act(async () => {
      pendingPanel.resolve({ ok: true, value: { kind: 'panel', key: 'panel-mark', digest: 'c'.repeat(64), text: 'LATE-PANEL-OUTPUT', epoch: 2 } })
      await pendingPanel.promise
      await Promise.resolve()
    })
    expect(container.textContent).not.toContain('LATE-PANEL-OUTPUT')
    expect(container.textContent).toContain('grant-1')
    expect(container.textContent).toContain('EXPORTED-BODY')
  })
})

type RendererInvokeArgs = { channel: string; args: unknown[] }

async function loadRenderer(options: { caps?: unknown; confirm?: () => unknown; channel?: (channel: string, input: unknown, requestId: string) => unknown }) {
  let confirm = options.confirm ?? (() => null)
  let channel = options.channel ?? (() => ({ ok: true, value: { dummy: true } }))
  const invoke = vi.fn(async (_command: string, args: RendererInvokeArgs) => {
    if (args.channel === 'plugins:project-capabilities') return options.caps
    if (args.channel === 'plugins:project-confirm') return confirm()
    return channel(args.channel, args.args[0], args.args[1] as string)
  })
  const listeners: Array<(event: { payload: { event: string; payload: unknown } }) => void> = []
  const listen = vi.fn(async (_event: string, callback: (event: { payload: { event: string; payload: unknown } }) => void) => {
    listeners.push(callback)
    return () => undefined
  })
  const win = {
    __TAURI__: { core: { invoke }, event: { listen } },
    location: { origin: 'http://tauri.localhost' },
    setTimeout,
    clearTimeout,
  }
  vi.stubGlobal('window', win)
  vi.stubGlobal('navigator', { platform: 'Win32' })
  vi.resetModules()
  await import('../../research/tauri-spike/workbench-renderer')
  await new Promise((resolve) => setTimeout(resolve, 0))
  return {
    invoke,
    listen,
    listeners,
    prime: (win as unknown as { prime: PrimeWorkApi }).prime,
    setConfirm: (next: () => unknown) => {
      confirm = next
    },
    setChannel: (next: (channel: string, input: unknown, requestId: string) => unknown) => {
      channel = next
    },
  }
}

describe('workbench renderer project capabilities', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('exposes project methods only when v1, nativeBridge, projectGrants, and per-method caps are true', async () => {
    const full = await loadRenderer({ caps: { v: 1, nativeBridge: true, projectGrants: true, staticPackages: true } })
    expect(typeof full.prime.plugins.projectGrants).toBe('function')
    expect(typeof full.prime.plugins.staticPackages).toBe('function')
    expect(full.prime.plugins.projectArtifacts).toBeUndefined()
    expect(full.prime.plugins.distributionV1).toBeUndefined()
    expect(full.listen).not.toHaveBeenCalled()

    const distribution = await loadRenderer({ caps: { v: 1, nativeBridge: true, projectGrants: true, distributionV1: true } })
    expect(typeof distribution.prime.plugins.distributionV1).toBe('function')
    expect(distribution.prime.plugins.staticPackages).toBeUndefined()

    const legacy = await loadRenderer({ caps: {} })
    expect(legacy.prime.plugins.projectGrants).toBeUndefined()
    expect(legacy.prime.plugins.staticPackages).toBeUndefined()
    expect(legacy.prime.plugins.projectArtifacts).toBeUndefined()
    expect(legacy.prime.plugins.distributionV1).toBeUndefined()

    const noBridge = await loadRenderer({ caps: { v: 1, nativeBridge: false, projectGrants: true, staticPackages: true, projectArtifacts: true, distributionV1: true } })
    expect(noBridge.prime.plugins.projectGrants).toBeUndefined()
    expect(noBridge.prime.plugins.projectArtifacts).toBeUndefined()
    expect(noBridge.prime.plugins.distributionV1).toBeUndefined()
  })

  it('negotiates host distribution capabilities and fails closed without them', async () => {
    const defaults = await loadRenderer({ caps: { v: 1, nativeBridge: true, projectGrants: true, distributionV1: true } })
    expect(defaults.prime.plugins.distributionV1?.capabilities).toEqual({ repair: false, mode: 'apply' })

    const promote = await loadRenderer({ caps: { v: 1, nativeBridge: true, projectGrants: true, distributionV1: true, distributionMode: 'promote' } })
    expect(promote.prime.plugins.distributionV1?.capabilities).toEqual({ repair: false, mode: 'promote' })

    const rollback = await loadRenderer({ caps: { v: 1, nativeBridge: true, projectGrants: true, distributionV1: true, distributionMode: 'rollback' } })
    expect(rollback.prime.plugins.distributionV1?.capabilities).toEqual({ repair: false, mode: 'rollback' })

    const repair = await loadRenderer({ caps: { v: 1, nativeBridge: true, projectGrants: true, distributionV1: true, distributionRepair: true } })
    expect(repair.prime.plugins.distributionV1?.capabilities).toEqual({ repair: true, mode: 'repair' })
    expect(Object.isFrozen(repair.prime.plugins.distributionV1?.capabilities)).toBe(true)

    const repairMode = await loadRenderer({ caps: { v: 1, nativeBridge: true, projectGrants: true, distributionV1: true, distributionMode: 'repair' } })
    expect(repairMode.prime.plugins.distributionV1?.capabilities).toEqual({ repair: true, mode: 'repair' })

    const invalid = await loadRenderer({ caps: { v: 1, nativeBridge: true, projectGrants: true, distributionV1: true, distributionMode: 'unexpected' } })
    expect(invalid.prime.plugins.distributionV1?.capabilities).toEqual({ repair: false, mode: 'apply' })

    const missingMethod = await loadRenderer({ caps: { v: 1, nativeBridge: true, projectGrants: true, distributionMode: 'repair' } })
    expect(missingMethod.prime.plugins.distributionV1).toBeUndefined()
  })

  it('requires native confirmation before request/apply/export/append and preserves failure codes', async () => {
    const expiresAt = Date.now() + 60_000
    const renderer = await loadRenderer({
      caps: { v: 1, nativeBridge: true, projectGrants: true, staticPackages: true, projectArtifacts: true },
      channel: (channel) => {
        if (channel === 'plugins:project-grants') return { ok: true, value: { grantId: 'g1', expiresAt } }
        return { ok: true, value: { epoch: 1 } }
      },
    })
    renderer.invoke.mockClear()
    const grants = renderer.prime.plugins.projectGrants!
    const statics = renderer.prime.plugins.staticPackages!
    const artifacts = renderer.prime.plugins.projectArtifacts!
    const requestInput = { v: 1 as const, projectId: 'p1', projectPath: '/repo', action: 'request' as const, operations: ['manage' as const] }
    await expect(grants(requestInput)).resolves.toEqual({ ok: true, value: { grantId: 'g1', expiresAt } })
    expect(renderer.invoke.mock.calls.map((call) => (call[1] as RendererInvokeArgs).channel)).toEqual(['plugins:project-confirm', 'plugins:project-grants'])
    const grantCalls = renderer.invoke.mock.calls.map((call) => call[1] as RendererInvokeArgs)
    expect(grantCalls[0].args).toEqual(['plugins:project-grants', requestInput, expect.any(String)])
    const grantRequestId = grantCalls[0].args[2]
    expect(grantRequestId).toMatch(REQUEST_ID)
    expect(grantCalls[1].args).toEqual([requestInput, grantRequestId])

    const actions: Array<[string, () => Promise<unknown>]> = [
      ['plugins:static-packages', () => statics({ v: 1, projectId: 'p1', projectPath: '/repo', grantId: 'g1', action: 'apply', planId: 'plan1', expectedEpoch: 0, opId: 'op1' })],
      [
        'plugins:project-artifacts',
        () => artifacts({ v: 1, projectId: 'p1', projectPath: '/repo', grantId: 'g1', action: 'export', artifactId: 'rep-1', revision: 'v1', expectedDigest: DIGEST, format: 'json' }),
      ],
      ['plugins:project-artifacts', () => artifacts({ v: 1, projectId: 'p1', projectPath: '/repo', grantId: 'g1', action: 'append', planId: 'plan1', opId: 'op1' })],
    ]
    for (const [target, call] of actions) {
      renderer.invoke.mockClear()
      await expect(call()).resolves.toEqual({ ok: true, value: { epoch: 1 } })
      const calls = renderer.invoke.mock.calls.map((item) => item[1] as RendererInvokeArgs)
      expect(calls.map((item) => item.channel)).toEqual(['plugins:project-confirm', target])
      expect(calls[0].args[0]).toBe(target)
      const requestId = calls[0].args[2]
      expect(requestId).toMatch(REQUEST_ID)
      expect(calls[1].args).toEqual([calls[0].args[1], requestId])
    }

    renderer.setConfirm(() => ({ approved: false }))
    for (const [target, call] of actions) {
      renderer.invoke.mockClear()
      const reply = (await call()) as { ok: false; code: string; requestId: string }
      expect(reply).toMatchObject({ ok: false, code: 'denied', requestId: expect.any(String) })
      expect(reply.requestId).toMatch(REQUEST_ID)
      const calls = renderer.invoke.mock.calls.map((item) => item[1] as RendererInvokeArgs)
      expect(calls.map((item) => item.channel)).toEqual(['plugins:project-confirm'])
      expect(calls[0].args[0]).toBe(target)
      expect(calls[0].args[2]).toBe(reply.requestId)
      expect(calls.some((item) => item.channel === target)).toBe(false)
    }

    renderer.setConfirm(() => null)
    let failedRequestId = ''
    renderer.setChannel((channel, _input, requestId) => {
      if (channel === 'plugins:static-packages') {
        failedRequestId = requestId
        return { ok: false, code: 'timeout', requestId }
      }
      return { ok: true, value: {} }
    })
    renderer.invoke.mockClear()
    const listInput = { v: 1 as const, projectId: 'p1', projectPath: '/repo', grantId: 'g1', action: 'list' as const }
    await expect(statics(listInput)).resolves.toEqual({ ok: false, code: 'timeout', requestId: failedRequestId })
    expect(failedRequestId).toMatch(REQUEST_ID)
    const listCalls = renderer.invoke.mock.calls.map((item) => item[1] as RendererInvokeArgs)
    expect(listCalls.map((item) => item.channel)).toEqual(['plugins:static-packages'])
    expect(listCalls[0].args).toEqual([listInput, failedRequestId])

    const applyInput = { v: 1 as const, projectId: 'p1', projectPath: '/repo', grantId: 'g1', action: 'apply' as const, planId: 'plan1', expectedEpoch: 0, opId: 'op1' }
    renderer.invoke.mockClear()
    const failedApply = (await statics(applyInput)) as { ok: false; code: string; requestId: string }
    expect(failedApply).toMatchObject({ ok: false, code: 'timeout', requestId: expect.any(String) })
    expect(failedApply.requestId).toMatch(REQUEST_ID)
    const applyCalls = renderer.invoke.mock.calls.map((item) => item[1] as RendererInvokeArgs)
    expect(applyCalls.map((item) => item.channel)).toEqual(['plugins:project-confirm', 'plugins:static-packages'])
    expect(applyCalls[0].args.slice(0, 2)).toEqual(['plugins:static-packages', applyInput])
    expect(applyCalls[0].args[2]).toBe(failedApply.requestId)
    expect(applyCalls[1].args).toEqual([applyInput, failedApply.requestId])
  })

  it('subscribes to the exact desktop event names and validates payloads', async () => {
    const renderer = await loadRenderer({
      caps: { v: 1, nativeBridge: true, projectGrants: true, staticPackages: true, projectArtifacts: true, distributionV1: true },
    })
    const cases: Array<[keyof PrimeWorkApi['plugins'], string, unknown, unknown]> = [
      ['onProjectGrantsInvalidated', 'plugins:project-grants-invalidated', { projectId: 'p1' }, { projectId: 'p1' }],
      ['onStaticPackagesChanged', 'plugins:static-packages-changed', { projectId: 'p1', epoch: 4 }, { projectId: 'p1', epoch: 4 }],
      ['onStaticPackagesInvalidated', 'plugins:static-packages-invalidated', {}, undefined],
      ['onProjectArtifactsChanged', 'plugins:project-artifacts-changed', { projectId: 'p1' }, { projectId: 'p1' }],
      ['onProjectArtifactsInvalidated', 'plugins:project-artifacts-invalidated', { projectId: 'p1' }, { projectId: 'p1' }],
      ['onDistributionChanged', 'plugins:distribution-changed', { projectId: 'p1', epoch: 3 }, { projectId: 'p1', epoch: 3 }],
      ['onDistributionInvalidated', 'plugins:distribution-invalidated', {}, undefined],
    ]
    for (const [method, eventName, payload, expected] of cases) {
      const callback = vi.fn()
      const subscribe = renderer.prime.plugins[method] as unknown as (cb: (event: unknown) => void) => () => void
      const unsubscribe = subscribe(callback)
      await Promise.resolve()
      expect(renderer.listen).toHaveBeenLastCalledWith('desktop-event', expect.any(Function))
      const listener = renderer.listeners.at(-1)!
      listener({ payload: { event: 'plugins:unrelated', payload } })
      expect(callback).not.toHaveBeenCalled()
      listener({ payload: { event: eventName, payload } })
      if (expected === undefined) expect(callback).toHaveBeenCalledWith(undefined)
      else expect(callback).toHaveBeenCalledWith(expected)
      unsubscribe()
    }

    const invalid = vi.fn()
    const unsubscribe = renderer.prime.plugins.onDistributionChanged!(invalid)
    await Promise.resolve()
    const listener = renderer.listeners.at(-1)!
    listener({ payload: { event: 'plugins:distribution-changed', payload: { projectId: 'p1' } } })
    listener({ payload: { event: 'plugins:distribution-changed', payload: { projectId: ' ', epoch: 1 } } })
    listener({ payload: { event: 'plugins:distribution-changed', payload: { projectId: 'p1', epoch: -1 } } })
    expect(invalid).not.toHaveBeenCalled()
    unsubscribe()
  })

  it('strictly parses distribution v1 requests, gates native confirmation, and keeps host-only credentials', async () => {
    const plan = { ...distributionPlan('plan-1'), proofs: [distributionProof()], locks: [distributionLock()] }
    const repairPlan = distributionPlan('plan-1')
    const renderer = await loadRenderer({
      caps: { v: 1, nativeBridge: true, projectGrants: true, distributionV1: true },
      channel: (_channel, raw) => {
        const input = raw as Record<string, unknown>
        if (input.action === 'preview' || input.action === 'confirm') return { ok: true, value: plan }
        if (input.action === 'repair') return { ok: true, value: repairPlan }
        if (input.action === 'apply' || input.action === 'promote' || input.action === 'rollback') {
          return { ok: true, value: distributionReceipt(String(input.opId)) }
        }
        if (input.action === 'status' || input.action === 'reconcile') {
          return { ok: true, value: distributionOp(String(input.opId)) }
        }
        if (input.action === 'list') return { ok: true, value: distributionListValue() }
        if (input.action === 'openPanel') return { ok: true, value: distributionText('panel') }
        if (input.action === 'runCommand') return { ok: true, value: distributionText('command') }
        if (input.action === 'readSkill') return { ok: true, value: distributionText('skill') }
        return { ok: false, code: 'invalid', requestId: 'x' }
      },
    })
    const distribution = renderer.prime.plugins.distributionV1!
    const scope = { v: 1 as const, projectId: 'p1', projectPath: '/repo', grantId: 'g1' }
    renderer.invoke.mockClear()
    const preview = { ...scope, action: 'preview' as const, sourceId: 'lab', releaseDigest: DIGEST }
    await expect(distribution(preview)).resolves.toEqual({ ok: true, value: plan })
    expect(renderer.invoke.mock.calls.map((item) => (item[1] as RendererInvokeArgs).channel))
      .toEqual(['plugins:distribution-v1'])
    await expect(distribution({ ...scope, action: 'preview', sourceId: 'lab', unbind: [DIGEST] }))
      .resolves.toEqual({ ok: true, value: plan })

    const gated = [
      { input: { ...scope, action: 'confirm' as const, planId: 'plan-1' }, value: plan },
      { input: { ...scope, action: 'apply' as const, planId: 'plan-1', opId: 'op-1', expectedEpoch: 2 }, value: distributionReceipt('op-1') },
      { input: { ...scope, action: 'promote' as const, planId: 'plan-1', opId: 'op-2', expectedEpoch: 2 }, value: distributionReceipt('op-2') },
      { input: { ...scope, action: 'rollback' as const, planId: 'plan-1', opId: 'op-3', expectedEpoch: 2 }, value: distributionReceipt('op-3') },
      { input: { ...scope, action: 'repair' as const, sourceId: 'lab', unbind: [DIGEST] }, value: repairPlan },
    ]
    for (const { input, value } of gated) {
      renderer.invoke.mockClear()
      await expect(distribution(input)).resolves.toEqual({ ok: true, value })
      const calls = renderer.invoke.mock.calls.map((item) => item[1] as RendererInvokeArgs)
      expect(calls.map((item) => item.channel)).toEqual(['plugins:project-confirm', 'plugins:distribution-v1'])
      expect(calls[0].args[0]).toBe('plugins:distribution-v1')
      expect(calls[0].args[1]).toEqual(input)
      expect(calls[1].args).toEqual([input, calls[0].args[2]])
    }

    renderer.invoke.mockClear()
    const forged = (await distribution({
      ...scope, action: 'apply', planId: 'plan-1', opId: 'op-1', expectedEpoch: 2,
      confirmation: { nonce: 'forged' },
    } as never)) as { ok: false; code: string; requestId: string }
    expect(forged).toMatchObject({ ok: false, code: 'invalid', requestId: expect.any(String) })
    expect(renderer.invoke).not.toHaveBeenCalled()

    renderer.setConfirm(() => ({ approved: false }))
    renderer.invoke.mockClear()
    const denied = (await distribution({ ...scope, action: 'confirm', planId: 'plan-1' })) as { ok: false; code: string }
    expect(denied).toMatchObject({ ok: false, code: 'denied' })
    expect(renderer.invoke.mock.calls.map((item) => (item[1] as RendererInvokeArgs).channel))
      .toEqual(['plugins:project-confirm'])
    renderer.setConfirm(() => null)

    let failedRequestId = ''
    renderer.setChannel((_channel, _input, requestId) => {
      failedRequestId = requestId
      return { ok: false, code: 'incompatible', requestId }
    })
    await expect(distribution({ ...scope, action: 'status', opId: 'op-1' }))
      .resolves.toEqual({ ok: false, code: 'incompatible', requestId: failedRequestId })
    expect(failedRequestId).toMatch(REQUEST_ID)
    renderer.setChannel((_channel, _input, requestId) => ({ ok: false, code: 'unexpected', requestId }))
    await expect(distribution({ ...scope, action: 'list' }))
      .resolves.toMatchObject({ ok: false, code: 'unavailable' })
  })

  it('validates every distribution v1 success shape and rejects malformed replies as unavailable', async () => {
    const plan = { ...distributionPlan('plan-1'), proofs: [distributionProof()], locks: [distributionLock()] }
    const repairPlan = { ...distributionPlan('plan-1') }
    const renderer = await loadRenderer({
      caps: { v: 1, nativeBridge: true, projectGrants: true, distributionV1: true },
    })
    const distribution = renderer.prime.plugins.distributionV1!
    const scope = { v: 1 as const, projectId: 'p1', projectPath: '/repo', grantId: 'g1' }
    const preview = { ...scope, action: 'preview' as const, sourceId: 'lab', releaseDigest: DIGEST }
    const previewUnbind = { ...scope, action: 'preview' as const, sourceId: 'lab', unbind: [DIGEST] }
    const confirm = { ...scope, action: 'confirm' as const, planId: 'plan-1' }
    const apply = { ...scope, action: 'apply' as const, planId: 'plan-1', opId: 'op-1', expectedEpoch: 2 }
    const promote = { ...scope, action: 'promote' as const, planId: 'plan-1', opId: 'op-2', expectedEpoch: 2 }
    const rollback = { ...scope, action: 'rollback' as const, planId: 'plan-1', opId: 'op-3', expectedEpoch: 2 }
    const repair = { ...scope, action: 'repair' as const, sourceId: 'lab', unbind: [DIGEST] }
    const status = { ...scope, action: 'status' as const, opId: 'op-1' }
    const reconcile = { ...scope, action: 'reconcile' as const, opId: 'op-1' }
    const list = { ...scope, action: 'list' as const }
    const openPanel = { ...scope, action: 'openPanel' as const, handle: 'dist-handle' }
    const runCommand = { ...scope, action: 'runCommand' as const, handle: 'dist-handle' }
    const readSkill = { ...scope, action: 'readSkill' as const, handle: 'dist-handle' }
    const pendingOp = { intent: distributionIntent('op-1'), state: 'pending' }
    const proofWithCompatibility = (methods: unknown, events: unknown = {}) => ({
      ...distributionProof(),
      compatibility: {
        compatible: true, hostApi: 1, blocked: [],
        contributions: { 'dist-panel-id': { methods, events, blocked: [], degraded: [] } },
      },
    })

    const valid: Array<[Record<string, unknown>, unknown]> = [
      [preview, plan],
      [previewUnbind, plan],
      [confirm, plan],
      [apply, distributionReceipt('op-1')],
      [promote, distributionReceipt('op-2')],
      [rollback, distributionReceipt('op-3')],
      [repair, repairPlan],
      [status, distributionOp('op-1')],
      [reconcile, pendingOp],
      [list, distributionListValue()],
      [openPanel, distributionText('panel')],
      [runCommand, distributionText('command')],
      [readSkill, distributionText('skill')],
    ]
    for (const [input, value] of valid) {
      renderer.setChannel(() => ({ ok: true, value }))
      await expect(distribution(input as never)).resolves.toEqual({ ok: true, value })
    }

    const malformed: Array<[Record<string, unknown>, unknown]> = [
      [preview, { planId: 'plan-1' }],
      [preview, { ...plan, forged: true }],
      [preview, { ...plan, epoch: 3 }],
      [preview, { ...plan, stamp: { ...plan.stamp, epoch: 3 } }],
      [preview, { ...plan, digest: 'bad' }],
      [preview, { ...plan, expiresAt: 'soon' }],
      [preview, { ...plan, proofs: [{ ...distributionProof(), keyId: 'short' }] }],
      [preview, { ...plan, proofs: [{ ...distributionProof(), unexpected: true }] }],
      [preview, { ...plan, proofs: [proofWithCompatibility({ openPanel: [2] })] }],
      [preview, { ...plan, proofs: [proofWithCompatibility({ openPanel: 0 })] }],
      [preview, { ...plan, proofs: [proofWithCompatibility({ openPanel: 1.5 })] }],
      [preview, { ...plan, proofs: [proofWithCompatibility({ openPanel: '2' })] }],
      [preview, { ...plan, proofs: [proofWithCompatibility({}, { changed: [1] })] }],
      [preview, { ...plan, proofs: [proofWithCompatibility({}, { changed: 0 })] }],
      [preview, { ...plan, proofs: [proofWithCompatibility({}, [])] }],
      [preview, { ...plan, proofs: [proofWithCompatibility({ 'bad name': 2 })] }],
      [preview, { ...plan, locks: [{ ...distributionLock(), consumer: 'bad' }] }],
      [preview, { ...plan, locks: [{ ...distributionLock(), optional: 'no' }] }],
      [preview, { ...plan, ['__proto__']: { forged: true } }],
      [confirm, distributionPlan('other-plan')],
      [apply, distributionReceipt('op-2')],
      [apply, { ...distributionReceipt('op-1'), epoch: 4 }],
      [apply, { ...distributionReceipt('op-1'), auditId: '' }],
      [apply, { ...distributionReceipt('op-1'), bound: ['lab'] }],
      [promote, { ...distributionReceipt('op-2'), extra: true }],
      [rollback, { ...distributionReceipt('op-3'), opId: '' }],
      [repair, { ...repairPlan, diff: { ...repairPlan.diff, retained: ['lab'] } }],
      [status, { ...distributionOp('op-1'), state: 'mystery' }],
      [status, { intent: distributionIntent('op-1'), state: 'committed' }],
      [status, { intent: distributionIntent('op-1'), state: 'pending', receipt: distributionReceipt('op-1') }],
      [status, { ...distributionOp('op-1'), intent: distributionIntent('op-2') }],
      [status, { ...distributionOp('op-1'), receipt: { ...distributionReceipt('op-1'), epoch: 4 } }],
      [reconcile, { intent: { ...distributionIntent('op-1'), extra: true }, state: 'pending' }],
      [list, { epoch: 2, items: [{ ...distributionItem, key: 'dist-panel' }] }],
      [list, { epoch: 2, items: [{ ...distributionItem, degraded: [{ name: 'panel.show', version: 1, consumer: 'pub/pack:panel.show' }] }] }],
      [list, { epoch: 2, items: [distributionItem], next: 'bad next' }],
      [list, { epoch: 2, items: [distributionItem], extra: true }],
      [openPanel, distributionText('command')],
      [runCommand, { ...distributionText('command'), auditId: '' }],
      [readSkill, { ...distributionText('skill'), text: ' ' }],
      [readSkill, { ...distributionText('skill'), key: 'pub/pack' }],
    ]
    for (const [input, value] of malformed) {
      renderer.setChannel(() => ({ ok: true, value }))
      const reply = await distribution(input as never)
      expect(reply).toMatchObject({ ok: false, code: 'unavailable', requestId: expect.any(String) })
    }

    const validValue = distributionPlan('plan-1')
    for (const reply of [
      { ok: true, value: validValue, extra: true },
      { ok: true },
      { ok: true, value: validValue, requestId: 'x' },
      { ok: false, code: 'busy' },
      { ok: false, code: 'busy', requestId: 'wrong' },
      { ok: false, code: 'busy', requestId: 'x', extra: true },
      Object.assign(Object.create({ ok: true, value: validValue }), {}),
    ]) {
      renderer.setChannel(() => reply)
      await expect(distribution(preview as never))
        .resolves.toMatchObject({ ok: false, code: 'unavailable', requestId: expect.any(String) })
    }

    renderer.setChannel(() => new Proxy({}, {
      ownKeys() { throw new Error('boom') },
    }))
    await expect(distribution(preview as never))
      .resolves.toMatchObject({ ok: false, code: 'unavailable', requestId: expect.any(String) })
    renderer.setChannel(() => { throw new Error('boom') })
    await expect(distribution(preview as never))
      .resolves.toMatchObject({ ok: false, code: 'unavailable', requestId: expect.any(String) })
  })
})
