import { describe, expect, it, vi } from 'vitest'
import { dispatchProjectTool, type ProjectToolHost } from '../../research/tauri-spike/project-bot/dispatch'
import { projectGitRefresh } from '../../research/tauri-spike/project-bot-adapter'
import { repositoryLinks } from '../../research/tauri-spike/project-bot/repos'
import { writeProjectState } from '../../research/tauri-spike/project-bot/state'
import { runSkill } from '../../research/tauri-spike/project-bot/tools'

vi.mock('../../research/tauri-spike/project-bot/tools', () => ({ runSkill: vi.fn(), metadata: vi.fn() }))
vi.mock('../../research/tauri-spike/project-bot/state', () => ({ writeProjectState: vi.fn() }))

function fixture() {
  const controller = new AbortController()
  const result = { decision: 'unsupported' }
  const host = {
    authorize: vi.fn(async () => {}),
    resolveExecutor: vi.fn(async (_changes: Record<string, unknown>) => ({})),
    evidence: vi.fn(async () => ({ agents: [], models: async () => [], available: () => true, exhausted: async () => undefined })),
    approvals: vi.fn(async () => ({
      requests: [{ target: 'covered' }],
      rows: ['covered', 'other'].map(id => ({ id, task: id, agent: 'codex', generation: 1, status: 'running', cwd: 'private' })),
    })),
    repository: vi.fn(async () => result),
    plan: vi.fn(async (build: Parameters<ProjectToolHost['plan']>[0]) => build({
      version: 7, targets: [true, false].map(linked => ({ linked, repositoryId: 'repo', worktreeId: 'tree', branch: 'main' })),
    }, [{ task: 'task', status: 'running', dependsOn: ['a'] }])),
    automation: vi.fn(async () => result),
    refresh: vi.fn(async () => result),
  } satisfies ProjectToolHost
  const dispatch = (tool: string, action: unknown, data = {}) =>
    dispatchProjectTool({ tool, action, ...data }, 'guide', 'p', '/project', controller.signal, host)
  return { dispatch, host, controller, result }
}

describe('restricted project tools', () => {
  it.each(['routing', 'approvals', 'repos', 'automation', 'git'])('checks %s before calling the host', async tool => {
    const { dispatch, host } = fixture()
    expect(await dispatch(tool, 'help')).toEqual({ instructions: 'guide' })
    await expect(dispatch(tool, 'help', { projectId: 'foreign' })).rejects.toThrow('Invalid project tool fields')
    await expect(dispatch(tool, 'constructor')).rejects.toThrow(
      tool === 'repos' ? 'Invalid repository or stale version' : tool === 'automation' ? 'invalid_input' : 'Unavailable project tool action')
    for (const capability of Object.values(host)) expect(capability).not.toHaveBeenCalled()
  })

  it('resolves only explicit executor overrides and withholds revoked recommendations', async () => {
    const { dispatch, host } = fixture()
    vi.mocked(runSkill).mockResolvedValueOnce({ candidate: 'private' })
    host.authorize.mockRejectedValueOnce(new Error('revoked'))
    await expect(dispatch('routing', 'recommend', { task: 'build', model: 'm' })).rejects.toThrow('revoked')
    expect(host.resolveExecutor).toHaveBeenCalledWith({ model: 'm' })
    expect(host.authorize).toHaveBeenCalledTimes(1)
  })

  it('projects only uncovered running sessions', async () => {
    vi.mocked(runSkill).mockResolvedValueOnce({ pending: 1 })
    expect(await fixture().dispatch('approvals', 'list')).toEqual({
      pending: 1, coverage: 'Codex project tasks only. User decisions in project conversation. Check other original sessions.',
      sessions: [{ id: 'other', task: 'other', agent: 'codex', generation: 1 }],
    })
  })

  it('validates plan items and combines linked targets with the dependency snapshot', async () => {
    const { dispatch, host } = fixture()
    await expect(dispatch('repos', 'plan', { items: [{ workItemId: 'task', cwd: '/' }] })).rejects.toThrow('Invalid repository item')
    expect(host.plan).not.toHaveBeenCalled()
    vi.mocked(runSkill).mockResolvedValueOnce({ ok: true })
    expect(await dispatch('repos', 'plan', { items: [{ workItemId: 'task', dependsOn: ['a', 'b'] }] }))
      .toEqual({ version: 7, rows: { ok: true } })
    expect(runSkill).toHaveBeenLastCalledWith('plan', {
      repositories: [{ repositoryId: 'repo', targets: [{ worktreeId: 'tree', branch: 'main' }] }],
      items: [{ workItemId: 'task', state: 'active', dependsOn: ['a', 'b'] }],
    }, '/project', expect.any(AbortSignal))
    expect(host.authorize).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['repos', 'link', 'repository'], ['repos', 'unlink', 'repository'],
    ['automation', 'create', 'automation'], ['git', 'refresh', 'refresh'],
  ] as const)('runs %s %s once and propagates the original failure', async (tool, action, operation) => {
    const { dispatch, host, result, controller } = fixture()
    expect(await dispatch(tool, action)).toBe(result)
    expect(host[operation]).toHaveBeenCalledTimes(1)
    const failure = new Error('Worktree changed')
    host[operation].mockRejectedValueOnce(failure)
    await expect(dispatch(tool, action)).rejects.toBe(failure)
    controller.abort(failure)
    await expect(dispatch(tool, action)).rejects.toBe(failure)
    expect(host[operation]).toHaveBeenCalledTimes(2)
  })

  it('rechecks the owned worktree during refresh and before exposing the report', async () => {
    for (const replaceAt of [2, 3]) {
      let reads = 0
      const read = async () => ({ cwd: ++reads === replaceAt ? '/replacement' : '/original' })
      const track = vi.fn(async (_row: { cwd: string }, verify: () => Promise<void>) => {
        await verify()
        return { private: true }
      })
      await expect(projectGitRefresh(read, track)).rejects.toThrow('Worktree changed')
      expect(track).toHaveBeenCalledTimes(1)
    }
  })

  it('does not persist a link after revocation and writes an authorized link once', async () => {
    const repositoryId = 'a'.repeat(64)
    const link = (authorize: () => Promise<void>) => repositoryLinks('links', '/primary', [
      { repositoryId, cwd: '/other', worktreeId: 'tree', branch: 'main', projectId: 'p' },
    ], { action: 'link', version: 0, repositoryId }, authorize)
    await expect(link(async () => { throw new Error('revoked') })).rejects.toThrow('revoked')
    expect(writeProjectState).not.toHaveBeenCalled()
    await link(async () => {})
    expect(writeProjectState).toHaveBeenCalledTimes(1)
    expect(writeProjectState).toHaveBeenCalledWith('links', { version: 1, linked: [repositoryId] })
  })

  it('discards a result cancelled during the operation', async () => {
    const { dispatch, controller, host, result } = fixture()
    host.refresh.mockImplementationOnce(async () => {
      controller.abort(new Error('cancelled'))
      return result
    })
    await expect(dispatch('git', 'refresh')).rejects.toThrow('cancelled')
    expect(host.refresh).toHaveBeenCalledTimes(1)
  })
})

it('accepts previously allowed tool options on help and repository list', async () => {
  const { dispatch, host } = fixture()
  expect(await dispatch('routing', 'help', { task: 'existing' })).toEqual({ instructions: 'guide' })
  await dispatch('repos', 'list', { version: 1 })
  expect(host.repository).toHaveBeenCalledTimes(1)
})
