import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { JsonStateStore, type SavedTerminalRestore } from '../../electron/main/store'
import { terminalInteractiveArgs, terminalSessionArgs } from '../../research/tauri-spike/terminal-restore'

const terminalId = '00000000-0000-4000-8000-000000000001'
const nativeId = '00000000-0000-4000-8000-000000000002'

it('retains the 10 most recently opened projects and native terminal recovery IDs across startup', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aio-terminal-restore-'))
  const statePath = join(directory, 'state.json')
  try {
    const store = new JsonStateStore(statePath)
    const entry: SavedTerminalRestore = { id: terminalId, projectId: 'project-11', cwd: directory, agent: 'claude', sessionId: nativeId }
    await store.update((state) => {
      state.projects = Array.from({ length: 12 }, (_, index) => ({
        id: `project-${index}`, harness: 'omp', name: `Project ${index}`, path: directory,
        folders: [directory], primaryFolder: directory, pinned: false,
        createdAt: '2026-01-01T00:00:00.000Z', lastOpenedAt: new Date(Date.UTC(2026, 0, 1, index)).toISOString(),
      }))
      state.terminalRestores = [entry, { ...entry, id: '../invalid' }]
    })
    const reopened = new JsonStateStore(statePath)
    expect(reopened.getRecentProjects('omp', 10).map(({ id }) => id)).toEqual(
      Array.from({ length: 10 }, (_, index) => `project-${11 - index}`),
    )
    expect(reopened.getProjects()).toHaveLength(12)
    expect(reopened.getTerminalRestores()).toEqual([entry])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('targets the original terminal session rather than the most recently used CLI session', () => {
  const cwd = tmpdir()
  const sessionDirectory = join(cwd, terminalId)
  const claude: SavedTerminalRestore = { id: terminalId, projectId: 'project', cwd, agent: 'claude', sessionId: nativeId }
  expect(terminalSessionArgs(claude, sessionDirectory, false)).toEqual(['--session-id', nativeId])
  expect(terminalSessionArgs(claude, sessionDirectory, true)).toEqual(['--resume', nativeId])
  expect(terminalSessionArgs({ ...claude, agent: 'omp' }, sessionDirectory, true)).toEqual(['--session-dir', sessionDirectory, '--continue'])
  expect(terminalSessionArgs({ ...claude, agent: 'codex' }, sessionDirectory, true)).toEqual(['resume', nativeId])
  expect(terminalSessionArgs({ ...claude, agent: 'codex', sessionId: undefined }, sessionDirectory, true)).toEqual(['resume'])
})

it('disables paste-burst detection only for Codex terminal sessions', () => {
  expect(terminalInteractiveArgs('codex', ['resume', 'thread-id']))
    .toEqual(['-c', 'disable_paste_burst=true', 'resume', 'thread-id'])
  expect(terminalInteractiveArgs('claude', ['--resume', 'session-id']))
    .toEqual(['--resume', 'session-id'])
  expect(terminalInteractiveArgs('omp', ['--continue']))
    .toEqual(['--continue'])
})
