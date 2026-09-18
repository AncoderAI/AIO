// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AboutSettings } from '../../src/pages/settings/AboutSettings'
import type { AppMeta, DiagnosticsExportResult, DiagnosticsSummary } from '../../src/types/api'

let root: Root
let container: HTMLDivElement

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

const meta: AppMeta = { version: '0.4.6', platform: 'darwin', homeDir: '/Users/dev', harnesses: { omp: { path: '/usr/local/bin/omp', version: '1.2.3' } } }

function findButton(text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent?.includes(text))
  if (!button) throw new Error(`button "${text}" not found`)
  return button
}

function render(overrides: {
  onDiagnosticsSummary?(): Promise<DiagnosticsSummary>
  onExportDiagnostics?(): Promise<DiagnosticsExportResult>
  onRevealDiagnostics?(): Promise<boolean>
} = {}) {
  const onOpenDocs = vi.fn()
  const onDiagnosticsSummary = vi.fn(overrides.onDiagnosticsSummary ?? (async () => ({ directory: '/Users/dev/Library/AncoderWork/logs', files: [{ name: 'ancoderwork.log', bytes: 2048 }], totalBytes: 2048 })))
  const onExportDiagnostics = vi.fn(overrides.onExportDiagnostics ?? (async () => ({ ok: true, path: '/Users/dev/Desktop/out.log' }) as const))
  const onRevealDiagnostics = vi.fn(overrides.onRevealDiagnostics ?? (async () => true))
  act(() => root.render(
    <AboutSettings meta={meta} onOpenDocs={onOpenDocs} onDiagnosticsSummary={onDiagnosticsSummary} onExportDiagnostics={onExportDiagnostics} onRevealDiagnostics={onRevealDiagnostics} />,
  ))
  return { onOpenDocs, onDiagnosticsSummary, onExportDiagnostics, onRevealDiagnostics }
}

describe('AboutSettings', () => {
  it('shows app metadata and loads the diagnostics summary on mount', async () => {
    render()
    expect(container.textContent).toContain('darwin')
    expect(container.textContent).toContain('/Users/dev')
    await act(async () => { await Promise.resolve() })
    expect(container.textContent).toContain('/Users/dev/Library/AncoderWork/logs')
    expect(container.textContent).toContain('2.0 KB')
  })

  it('exports the diagnostics log and shows the saved path', async () => {
    const { onExportDiagnostics } = render()
    await act(async () => { await Promise.resolve() })
    await act(async () => findButton('Export log').click())
    expect(onExportDiagnostics).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('/Users/dev/Desktop/out.log')
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('shows nothing extra when the export dialog is canceled', async () => {
    render({ onExportDiagnostics: async () => ({ ok: false, canceled: true }) })
    await act(async () => { await Promise.resolve() })
    await act(async () => findButton('Export log').click())
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.querySelector('[role="status"]')).toBeNull()
  })

  it('surfaces an export failure as an inline alert', async () => {
    render({ onExportDiagnostics: async () => ({ ok: false, reason: 'disk is full' }) })
    await act(async () => { await Promise.resolve() })
    await act(async () => findButton('Export log').click())
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('disk is full')
  })

  it('surfaces a reveal failure as an inline alert', async () => {
    render({ onRevealDiagnostics: async () => false })
    await act(async () => { await Promise.resolve() })
    await act(async () => findButton('Open log folder').click())
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('could not open the log folder')
  })

  it('surfaces a thrown error from either diagnostics action', async () => {
    render({ onExportDiagnostics: async () => { throw new Error('bridge unavailable') } })
    await act(async () => { await Promise.resolve() })
    await act(async () => findButton('Export log').click())
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('bridge unavailable')
  })
})
