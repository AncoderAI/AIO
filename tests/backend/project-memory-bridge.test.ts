import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseBotCliArgs, runBotCli } from '../../research/tauri-spike/bots/bot-cli'
import { BotControlService } from '../../research/tauri-spike/bots/bot-control'

const active: BotControlService[] = []
afterEach(async () => { await Promise.all(active.splice(0).map((service) => service.stop())) })

async function fixture() {
  const projectMemory = vi.fn(async (_scope: { projectId: string; cwd: string }, data: Record<string, unknown>): Promise<Record<string, unknown>> => data)
  const service = new BotControlService(undefined, { directory: '', createWorkspace: vi.fn(), projectMemory })
  active.push(service)
  const project = await service.prepare('/repo', 'owner', undefined, undefined, undefined, { projectBot: true })
  return { service, project, projectMemory }
}

function request(env: Record<string, string>, method = 'POST', data: Record<string, unknown> = { action: 'list' }) {
  return fetch(`${env.AIO_BOT_API_URL}/v1/project-memory`, {
    method,
    headers: { authorization: `Bearer ${env.AIO_BOT_CAPABILITY}`, 'content-type': 'application/json' },
    body: method === 'POST' ? JSON.stringify(data) : undefined,
  })
}

describe('project-memory bridge', () => {
  it('shows focused memory help without a session', async () => {
    const help = await runBotCli(['project-memory', '--help'], {})
    expect(help).toContain('history --path <path> --version N')
    expect(help).toContain('put --path <path> --stdin')
    expect(help).not.toContain('task-start')
    expect(await runBotCli(['--help'], {})).toContain('project-memory --help')
  })

  it('limits history output to short summaries and pagination in both output modes', async () => {
    const { project, projectMemory } = await fixture()
    const items = [
      { version: 3, updatedAt: 30, content: null },
      { version: 2, updatedAt: 20, content: '  a\n b ' + '📑'.repeat(116) + 'hidden tail' },
    ]
    projectMemory.mockResolvedValue({ items, hasMore: true })
    for (const flags of [[], ['--json']]) {
      const result = await runBotCli(['project-memory', 'history', '--path', 'a', '--offset', '10', ...flags], project.env)
      expect(JSON.parse(result)).toEqual({
        items: [
          { version: 3, updatedAt: 30, deleted: true, summary: '' },
          { version: 2, updatedAt: 20, deleted: false, summary: 'a b ' + '📑'.repeat(116) },
        ],
        hasMore: true,
      })
      expect(projectMemory).toHaveBeenLastCalledWith({ projectId: 'owner', cwd: '/repo' }, { action: 'history', path: 'a', offset: 10 })
    }
  })

  it('reads one full revision across pages without changing the UI request', async () => {
    const { project, projectMemory } = await fixture()
    const deleted = { version: 2, updatedAt: 20, content: null }
    const first = { version: 1, updatedAt: 10, content: '  full\n'.repeat(50) }
    projectMemory.mockResolvedValueOnce({ items: [deleted], hasMore: true })
      .mockResolvedValueOnce({ items: [first], hasMore: false })
      .mockResolvedValue({ items: [deleted, first], hasMore: false })
    const read = (version: string) => runBotCli(['project-memory', 'history', '--path', 'a', '--version', version, '--json'], project.env)
    expect(JSON.parse(await read('1'))).toEqual(first)
    expect(projectMemory.mock.calls.map(([, data]) => data)).toEqual([
      { action: 'history', path: 'a' }, { action: 'history', path: 'a', offset: 1 },
    ])
    expect(JSON.parse(await read('2'))).toEqual(deleted)
    await expect(read('3')).rejects.toThrow(/version not found/)
  })

  it('posts CLI fields with numeric offsets and preserves UTF-8 across chunk boundaries', async () => {
    const { project, projectMemory } = await fixture()
    const path = 'notes/a b.md'
    const content = '中文 📝\r\n  '
    const bytes = Buffer.from(content)
    const cases: [string[], Record<string, unknown>][] = [
      [['list'], { action: 'list' }],
      [['list', '--path', 'notes', '--offset', '12'], { action: 'list', path: 'notes', offset: 12 }],
      [['search', '--query', 'two words', '--offset', '0'], { action: 'search', query: 'two words', offset: 0 }],
      [['read', '--path', path], { action: 'read', path }],
      [['put', '--stdin', '--path', path], { action: 'put', path, content }],
      [['put', '--stdin', '--path', path, '--expected-version', '4'], { action: 'put', path, content, expectedVersion: 4 }],
      [['delete', '--path', path, '--expected-version', '4'], { action: 'delete', path, expectedVersion: 4 }],
      [['restore', '--path', path, '--version', '2', '--expected-version', '4'], { action: 'restore', path, version: 2, expectedVersion: 4 }],
      [['delete', '--path', path], { action: 'delete', path }],
      [['restore', '--path', path, '--version', '2'], { action: 'restore', path, version: 2 }],
      [['sync'], { action: 'sync' }],
    ]
    for (const [args, expected] of cases) {
      const stdin = Readable.from([bytes.subarray(0, 1), bytes.subarray(1)])
      const result = await runBotCli(['project-memory', ...args, '--json'], project.env, stdin)
      expect(JSON.parse(result)).toEqual(expected)
      expect(projectMemory).toHaveBeenLastCalledWith({ projectId: 'owner', cwd: '/repo' }, expected)
    }
  })

  it('rejects invalid CLI syntax, interactive input and malformed UTF-8 before dispatch', async () => {
    const { project, projectMemory } = await fixture()
    for (const args of [
      [], ['unknown'], ['put'], ['put', 'inline'], ['list', '--stdin'], ['read', '--path'],
      ['list', '--offset', '1.5'], ['search', '--query', 'a', '--query', 'b'], ['delete', '--projectId', 'other'],
      ['history'], ['history', '--path', 'a', '--offset', '-1'], ['history', '--path', 'a', '--version', '1', '--offset', '0'],
      ...['0', '-1', '1.5', '9007199254740992'].map((value) => ['history', '--path', 'a', '--version', value]),
      ['restore', '--version', '1'], ['restore', '--path', 'a'], ['restore', '--path', 'a', '--version', '1', '--offset', '0'],
      ...['0', '-1', '1.5', '9007199254740992'].map((value) => ['restore', '--path', 'a', '--version', value]),
      ['sync', '--path', 'a'], ['sync', '--stdin'], ['list', '--version', '1'],
    ]) expect(() => parseBotCliArgs(['project-memory', ...args])).toThrow()
    const put = ['project-memory', 'put', '--path', 'note.md', '--stdin']
    await expect(runBotCli(put, project.env, Object.assign(Readable.from([]), { isTTY: true }))).rejects.toThrow(/UTF-8/)
    await expect(runBotCli(put, project.env, Readable.from([Buffer.from([0xe4])]))).rejects.toThrow(/utf-8/i)
    expect(projectMemory).not.toHaveBeenCalled()
  })

  it('denies ordinary, input-only, child and revoked tokens and requires POST', async () => {
    const { project, service, projectMemory } = await fixture()
    const ordinary = await service.prepare('/repo', 'owner')
    const inbox = await service.prepare('/repo', 'owner', undefined, undefined, undefined, { inputsOnly: true })
    const child = service.restoreNamedTaskEnvironment({ ownerId: 'owner', cwd: '/repo', projectId: 'owner', task: 'child' })
    try {
      for (const env of [ordinary.env, inbox.env, child.environment]) expect((await request(env)).status).toBe(403)
    } finally {
      child.release()
    }
    expect((await request(project.env, 'GET')).status).toBe(403)
    await service.close(project.id)
    expect((await request(project.env)).status).toBe(401)
    expect(projectMemory).not.toHaveBeenCalled()
  })

  it('keeps host scope separate from untrusted fields and propagates storage validation errors', async () => {
    const { project, projectMemory } = await fixture()
    const data = { action: 'list', projectId: 'other', cwd: '/other' }
    projectMemory.mockRejectedValueOnce(new TypeError('Unexpected fields'))
    expect((await request(project.env, 'POST', data)).status).toBe(400)
    expect(projectMemory).toHaveBeenCalledWith({ projectId: 'owner', cwd: '/repo' }, data)
  })
})
