import { describe, expect, it } from 'vitest'
import type { SavedTerminalRestore } from '../../electron/main/store'
import { reconcileTerminalRestores } from '../../research/tauri-spike/terminal/terminal-restore'

const disabled: SavedTerminalRestore = {
  id: '00000000-0000-4000-8000-000000000001', projectId: 'project', cwd: '/project', agent: 'claude',
}
const available: SavedTerminalRestore = {
  id: '00000000-0000-4000-8000-000000000002', projectId: 'project', cwd: '/project', agent: 'omp',
}

describe('terminal restore reconciliation', () => {
  it('preserves unavailable plugin entries across shutdowns and keeps running entries authoritative', () => {
    const firstShutdown = reconcileTerminalRestores({
      saved: [disabled, available], running: [], unavailablePlugins: new Set(['claude']),
      restored: new Set(), projects: new Set(['project']),
    })
    expect(firstShutdown).toEqual([{ ...disabled, dormant: true }])
    const secondShutdown = reconcileTerminalRestores({
      saved: firstShutdown, running: [disabled], unavailablePlugins: new Set(),
      restored: new Set([disabled.id]), projects: new Set(['project']),
    })
    expect(secondShutdown).toEqual([disabled])
  })

  it('keeps a dormant entry after reinstall until the user restores it', () => {
    const dormant = { ...disabled, dormant: true }
    expect(reconcileTerminalRestores({
      saved: [dormant], running: [], unavailablePlugins: new Set(),
      restored: new Set(), projects: new Set(['project']),
    })).toEqual([dormant])
    expect(reconcileTerminalRestores({
      saved: [dormant], running: [], unavailablePlugins: new Set(),
      restored: new Set([dormant.id]), projects: new Set(['project']),
    })).toEqual([])
  })

  it('marks a running terminal dormant when its plugin is unavailable at shutdown', () => {
    expect(reconcileTerminalRestores({
      saved: [], running: [disabled], unavailablePlugins: new Set(['claude']),
      restored: new Set(), projects: new Set(['project']),
    })).toEqual([{ ...disabled, dormant: true }])
  })

  it('drops a restored entry after its terminal closes and drops entries for removed projects', () => {
    expect(reconcileTerminalRestores({
      saved: [disabled], running: [], unavailablePlugins: new Set(),
      restored: new Set([disabled.id]), projects: new Set(['project']),
    })).toEqual([])
    expect(reconcileTerminalRestores({
      saved: [disabled], running: [], unavailablePlugins: new Set(['claude']),
      restored: new Set(), projects: new Set(),
    })).toEqual([])
  })
})
