import { expect, it, vi } from 'vitest'
import type { PrimeWorkApi } from '../../src/types/api'

vi.mock('../../src/main', () => ({}))

it('forwards workflow lifecycle requests through the Tauri desktop bridge', async () => {
  const run = {
    id: '61cab1f0-67ae-4cf4-9ca5-27c066ac925c',
    projectId: 'project-a',
    cwd: 'C:\\repo',
    workspace: 'C:\\repo-worktree',
    prompt: 'Ship the workflow',
    agent: 'codex' as const,
    status: 'running' as const,
    updatedAt: 1,
    stages: [],
  }
  const invoke = vi.fn()
    .mockResolvedValueOnce([run])
    .mockResolvedValueOnce(run)
    .mockResolvedValueOnce({ ...run, status: 'completed' })
  const desktop = { __TAURI__: { core: { invoke } }, prime: undefined as PrimeWorkApi | undefined }
  vi.stubGlobal('window', desktop)
  try {
    await import('../../research/tauri-spike/workbench-renderer')
    const api = desktop.prime?.workflows
    const tools = desktop.prime?.projectTools
    expect(tools).toBeDefined()
    await expect(api?.list('project-a', 'C:\\repo')).resolves.toEqual([run])
    await expect(api?.start('project-a', 'C:\\repo', { prompt: 'Ship the workflow', agent: 'codex' })).resolves.toEqual(run)
    await expect(api?.resume('project-a', 'C:\\repo', run.id, {
      action: 'continue', attemptId: '6e3b465a-47b4-4376-92b4-d0ce4d072613',
    })).resolves.toMatchObject({ status: 'completed' })
    expect(invoke.mock.calls).toEqual([
      ['desktop_request', { channel: 'workflows:list', args: ['project-a', 'C:\\repo'] }],
      ['desktop_request', { channel: 'workflows:start', args: ['project-a', 'C:\\repo', {
        prompt: 'Ship the workflow', agent: 'codex',
      }] }],
      ['desktop_request', { channel: 'workflows:resume', args: ['project-a', 'C:\\repo', run.id, {
        action: 'continue', attemptId: '6e3b465a-47b4-4376-92b4-d0ce4d072613',
      }] }],
    ])
    await api?.page?.('project-a', run.cwd, { revision: 'v1' })
    await api?.report?.('project-a', run.cwd, 'attempt')
    await api?.resolveIssue?.('project-a', run.cwd, 'issue', 'acknowledge')
    expect(invoke.mock.calls.slice(-3)).toEqual([
      ['desktop_request', { channel: 'workflows:page', args: ['project-a', run.cwd, { revision: 'v1' }] }],
      ['desktop_request', { channel: 'workflows:report', args: ['project-a', run.cwd, 'attempt'] }],
      ['desktop_request', { channel: 'workflows:resolve-issue', args: ['project-a', run.cwd, 'issue', 'acknowledge'] }],
    ])
    for (const tool of ['acp', 'remote'] as const) {
      await tools?.request('project-a', 'C:\\repo', tool, 'status', {})
      expect(invoke).toHaveBeenLastCalledWith('desktop_request', {
        channel: 'project-tools:request', args: ['project-a', 'C:\\repo', tool, 'status', {}],
      })
    }
  } finally {
    vi.unstubAllGlobals()
  }
})
