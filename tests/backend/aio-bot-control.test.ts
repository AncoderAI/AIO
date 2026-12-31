import { ProjectBotControl } from '../../research/tauri-spike/project-bot/control'
import { projectContext } from '../../research/tauri-spike/project-bot/context'
import type { BotRecoveryResult } from '../../src/types/api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Readable } from 'node:stream'
import { createBotClient, runBotCli } from '../../research/tauri-spike/bots/bot-cli'
import { BotControlService, type BotTerminalCreate } from '../../research/tauri-spike/bots/bot-control'
import type { ContinueNamedBotTaskOptions, StartNamedBotTaskInput } from '../../research/tauri-spike/bots/named-bot-tasks'

const active: BotControlService[] = []
afterEach(async () => { await Promise.all(active.splice(0).map((service) => service.stop())) })

function fixture() {
  const service = new BotControlService({ create: vi.fn(), submit: vi.fn(), kill: vi.fn() })
  active.push(service)
  return service
}

async function request(env: Record<string, string>, path: string, init: RequestInit = {}) {
  return fetch(env.AIO_BOT_API_URL + path, {
    ...init,
    headers: { authorization: `Bearer ${env.AIO_BOT_CAPABILITY}`, 'content-type': 'application/json', ...init.headers },
  })
}

describe('BotControlService', () => {
  it('fails closed without the bundled context Skill', () => {
    expect(() => projectContext({
      enabled: true, strategy: 'recent', managerBudget: 100, botBudget: 0, turns: 0, totalTokens: 0, lastTokens: 0,
    })).toThrow(/unavailable/)
  })

  it('checks latest accepted dependencies and control credentials before dispatch', async () => {
    const sendProjectBot = vi.fn(async () => ({ id: 'job:started' }))
    const receipt: BotRecoveryResult = {
      id: 'job:build', generation: 1, status: 'completed', task: 'build', agent: 'codex',
      updatedAt: new Date().toISOString(), canContinue: false, accepted: true,
    }
    const rows: BotRecoveryResult[] = []
    const projectReceipts = vi.fn(async () => rows)
    const service = new BotControlService(undefined, {
      directory: '', createWorkspace: vi.fn(), sendProjectBot, projectReceipts,
      projectControl: new ProjectBotControl(join(tmpdir(), 'aio-control-' + crypto.randomUUID())),
    })
    active.push(service)
    const { env } = await service.prepare('/owner', 'owner', undefined, undefined, undefined, { projectBot: true })
    const send = (prompt = 'test') => runBotCli([
      'project-send', '--id', 'coding:original', '--depends-on', JSON.stringify([{ id: receipt.id, generation: 1 }]),
      '--stdin', '--json',
    ], env, Readable.from([prompt]))
    await expect(send()).rejects.toThrow(/dependency/)
    for (const change of [
      { status: 'failed' as const }, { accepted: undefined }, { unconfirmed: true as const }, { generation: 2 },
    ]) {
      rows.splice(0, rows.length, { ...receipt, ...change })
      await expect(send()).rejects.toThrow(/dependency/)
    }
    rows.unshift(receipt)
    await expect(send()).rejects.toThrow(/dependency/)
    rows.pop()
    await expect(send('leak ' + env.AIO_BOT_CAPABILITY)).rejects.toThrow(/credential/)
    expect(sendProjectBot).not.toHaveBeenCalled()
    await send()
    expect(projectReceipts).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'owner', cwd: '/owner' }))
    expect(sendProjectBot).toHaveBeenCalledTimes(1)
  })

  it('scopes workflow HTTP routes and dispatches stages through headless capacity', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-workflows-control-'))
    let notifyReleased!: () => void
    const released = new Promise<void>(resolve => { notifyReleased = resolve })
    const release = vi.fn(() => notifyReleased())
    const acquireCapacity = vi.fn(async () => ({ requestId: 'workflow', release, runYielded: async <T>(task: () => Promise<T>) => task() }))
    const runCodex = vi.fn(async () => 'AIO status: completed\nPlan verified')
    const service = new BotControlService(undefined, {
      directory: join(directory, 'queues'),
      workflowDatabase: join(directory, 'workflows.sqlite'),
      workflowIdentity: async (cwd, projectId) => [cwd, projectId, 'stable'],
      createWorkspace: async () => ({ cwd: directory, projectId: 'workflow-worktree' }),
      acquireCapacity,
      runCodex,
    })
    active.push(service)
    try {
      service.initializeWorkflows()
      const bot = await service.prepare(directory, 'owner-project')
      const withoutProject = await service.prepare(directory)
      expect((await request(withoutProject.env, '/v1/workflows')).status).toBe(400)
      const start = await request(bot.env, '/v1/workflows', {
        method: 'POST', body: JSON.stringify({ agent: 'codex', prompt: 'Deliver stage recovery' }),
      })
      expect(start.status).toBe(201)
      const started = await start.json() as { id: string }
      // Start acknowledges admission. Wait for the runner before polling its persisted receipt.
      await released
      await vi.waitFor(async () => {
        const listed = await (await request(bot.env, '/v1/workflows')).json() as { workflows: Array<Record<string, unknown>> }
        expect(listed.workflows[0]).toMatchObject({ id: started.id, status: 'ready' })
      })
      expect(runCodex).toHaveBeenCalledWith(expect.objectContaining({
        cwd: directory, projectId: 'workflow-worktree', environment: {},
        prompt: expect.stringContaining('Execute only this workflow stage: plan'),
      }))
      expect(acquireCapacity).toHaveBeenCalledWith(expect.objectContaining({
        projectId: 'workflow-worktree', ownerProjectId: 'owner-project', signal: expect.any(AbortSignal),
      }))
      expect(release).toHaveBeenCalledOnce()
    } finally {
      await service.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps uncertain workflow resolution on the desktop and scopes HTTP workflow authority', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-workflows-authority-'))
    const runCodex = vi.fn()
      .mockResolvedValueOnce('AIO status: failed\nCompile failed')
      .mockResolvedValue('AIO status: completed\nCompile repaired')
    const service = new BotControlService(undefined, {
      directory: join(directory, 'queues'),
      workflowDatabase: join(directory, 'workflows.sqlite'),
      workflowIdentity: async (cwd, projectId) => [cwd, projectId, 'stable'],
      createWorkspace: async () => ({ cwd: directory, projectId: 'workflow-worktree' }),
      runCodex,
    })
    active.push(service)
    try {
      const bot = await service.prepare(directory, 'owner-project')
      const other = await service.prepare(directory, 'other-project')
      const inbox = await service.prepare(directory, 'owner-project', undefined, undefined, undefined, { inputsOnly: true })
      const projectBot = await service.prepare(directory, 'owner-project', undefined, undefined, undefined, { projectBot: true })
      expect((await request(inbox.env, '/v1/workflows')).status).toBe(403)
      expect((await request(projectBot.env, '/v1/workflows')).status).toBe(403)

      const start = await request(bot.env, '/v1/workflows', {
        method: 'POST', body: JSON.stringify({ agent: 'codex', prompt: 'Repair compilation' }),
      })
      expect(start.status).toBe(201)
      const started = await start.json() as { id: string }
      let failed!: { stages: Array<{ status: string; attemptId?: string }> }
      await vi.waitFor(async () => {
        const body = await (await request(bot.env, '/v1/workflows')).json() as { workflows: Array<typeof failed> }
        failed = body.workflows[0]!
        expect(failed.stages[0]).toMatchObject({ status: 'failed', attemptId: expect.any(String) })
      })
      const attemptId = failed.stages[0]!.attemptId!
      expect((await request(bot.env, `/v1/workflows/${started.id}/resume`, {
        method: 'POST', body: JSON.stringify({ action: 'confirm', attemptId, summary: 'looks done' }),
      })).status).toBe(403)
      expect((await request(bot.env, `/v1/workflows/${started.id}/resume`, {
        method: 'POST', body: JSON.stringify({ action: 'retry', attemptId, verified: true }),
      })).status).toBe(403)
      expect((await request(other.env, `/v1/workflows/${started.id}/resume`, {
        method: 'POST', body: JSON.stringify({ action: 'retry', attemptId }),
      })).status).not.toBe(200)
      expect((await request(bot.env, `/v1/workflows/${started.id}/resume`, {
        method: 'POST', body: JSON.stringify({ action: 'retry', attemptId }),
      })).status).toBe(200)
      await vi.waitFor(() => expect(runCodex).toHaveBeenCalledTimes(2))

      runCodex.mockRejectedValueOnce(new Error('Connection dropped after dispatch'))
      const uncertainStart = await request(bot.env, '/v1/workflows', {
        method: 'POST', body: JSON.stringify({ agent: 'codex', prompt: 'Do not blindly replay' }),
      })
      const uncertainId = ((await uncertainStart.json()) as { id: string }).id
      let uncertainAttempt = ''
      await vi.waitFor(async () => {
        const body = await (await request(bot.env, '/v1/workflows')).json() as {
          workflows: Array<{ id: string; stages: Array<{ status: string; attemptId?: string }> }>
        }
        const run = body.workflows.find((candidate) => candidate.id === uncertainId)
        expect(run?.stages[0]).toMatchObject({ status: 'blocked', attemptId: expect.any(String) })
        uncertainAttempt = run!.stages[0]!.attemptId!
      })
      expect((await request(bot.env, `/v1/workflows/${uncertainId}/resume`, {
        method: 'POST', body: JSON.stringify({ action: 'retry', attemptId: uncertainAttempt }),
      })).status).not.toBe(200)
      expect((await request(bot.env, `/v1/workflows/${uncertainId}/resume`, {
        method: 'POST', body: JSON.stringify({ action: 'confirm', attemptId: uncertainAttempt, summary: 'checked' }),
      })).status).toBe(403)
      expect(runCodex).toHaveBeenCalledTimes(3)

      await service.close(bot.id)
      expect((await request(bot.env, '/v1/workflows')).status).toBe(401)
    } finally {
      await service.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('rechecks workflow authorization after capacity admission', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-workflows-revoke-'))
    const runCodex = vi.fn(async () => 'AIO status: completed\nUnexpected dispatch')
    const workflowAuthorize = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error('Workspace authorization revoked'))
    const service = new BotControlService(undefined, {
      directory: join(directory, 'queues'),
      workflowDatabase: join(directory, 'workflows.sqlite'),
      workflowIdentity: async (cwd, projectId) => [cwd, projectId, 'stable'],
      workflowAuthorize,
      createWorkspace: async () => ({ cwd: directory, projectId: 'workflow-worktree' }),
      acquireCapacity: async () => ({ requestId: 'workflow', release: vi.fn(), runYielded: async <T>(task: () => Promise<T>) => task() }),
      runCodex,
    })
    active.push(service)
    try {
      const bot = await service.prepare(directory, 'owner-project')
      expect((await request(bot.env, '/v1/workflows', {
        method: 'POST', body: JSON.stringify({ agent: 'codex', prompt: 'Do not dispatch after revocation' }),
      })).status).toBe(201)
      await vi.waitFor(() => expect(workflowAuthorize).toHaveBeenCalledTimes(2))
      expect(runCodex).not.toHaveBeenCalled()
    } finally {
      await service.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('refuses project dispatch when the host has no control service', async () => {
    const sendProjectBot = vi.fn()
    const service = new BotControlService(undefined, { directory: '', createWorkspace: vi.fn(), sendProjectBot })
    active.push(service)
    const project = await service.prepare('/owner', 'owner', undefined, undefined, undefined, { projectBot: true })
    const reply = await request(project.env, '/v1/project-send', {
      method: 'POST', body: JSON.stringify({ id: 'coding:original', prompt: 'continue' }),
    })
    expect(reply.status).toBe(403)
    expect(sendProjectBot).not.toHaveBeenCalled()
  })

  it('allows only the Project Bot to send a prompt, with scope supplied by the host', async () => {
    const sendProjectBot = vi.fn(async () => ({ id: 'job:started' }))
    const service = new BotControlService(undefined, { directory: '', createWorkspace: vi.fn(), sendProjectBot,
      projectControl: new ProjectBotControl(join(tmpdir(), 'aio-control-' + crypto.randomUUID())) })
    active.push(service)
    const project = await service.prepare('/owner', 'owner', undefined, undefined, undefined, { projectBot: true })
    const ordinary = await service.prepare('/owner', 'owner')
    const inbox = await service.prepare('/owner', 'owner', undefined, undefined, undefined, { inputsOnly: true })
    const child = service.restoreNamedTaskEnvironment({ ownerId: 'owner', cwd: '/owner', projectId: 'owner', task: 'child' })
    const data = { id: 'coding:original', prompt: 'first\nsecond' }
    const post = (env: Record<string, string>, body = data) =>
      request(env, '/v1/project-send', { method: 'POST', body: JSON.stringify(body) })
    for (const env of [ordinary.env, inbox.env, child.environment]) expect((await post(env)).status).toBe(403)
    child.release()
    for (const invalid of [{ ...data, projectId: 'other' }, { ...data, id: 'task:child' }, { ...data, prompt: ' ' }]) {
      expect((await post(project.env, invalid)).status).toBe(400)
    }
    expect(sendProjectBot).not.toHaveBeenCalled()
    const args = ['project-send', '--id', data.id, '--stdin', '--json']
    expect(JSON.parse(await runBotCli(args, project.env, Readable.from([data.prompt])))).toEqual({ id: 'job:started' })
    expect(sendProjectBot).toHaveBeenCalledWith({ projectId: 'owner', cwd: '/owner' }, data.id, data.prompt, expect.any(AbortSignal))
    await service.close(project.id)
    expect((await post(project.env)).status).toBe(401)
  })

  it('passes explicit attachment choices once and rejects invalid project-send input at both boundaries', async () => {
    const sendProjectBot = vi.fn(async () => ({ id: 'job:started' }))
    const service = new BotControlService(undefined, { directory: '', createWorkspace: vi.fn(), sendProjectBot,
      projectControl: new ProjectBotControl(join(tmpdir(), 'aio-control-' + crypto.randomUUID())) })
    active.push(service)
    const { env } = await service.prepare('/owner', 'owner', undefined, undefined, undefined, { projectBot: true })
    const id = 'coding:original'
    const first = crypto.randomUUID().toUpperCase()
    const args = ['project-send', '--id', id, '--stdin', '--json']
    const send = (...flags: string[]) => runBotCli([...args, ...flags], env, Readable.from(['hello']))
    for (const attachments of [null, first, {}, [1], [''], ['file.txt'], [' ' + first], [first, first], [first, first.toLowerCase()]]) {
      await expect(send('--attachments', JSON.stringify(attachments))).rejects.toThrow(/attachments/)
      expect((await request(env, '/v1/project-send', {
        method: 'POST', body: JSON.stringify({ id, prompt: 'hello', attachments }),
      })).status).toBe(400)
    }
    await expect(send('--attachments')).rejects.toThrow()
    await expect(send('--attachments', '[')).rejects.toThrow()
    await expect(send('--attachments', '[]', '--attachments', '[]')).rejects.toThrow(/Duplicate/)
    expect(sendProjectBot).not.toHaveBeenCalled()
    for (const ids of [[first, crypto.randomUUID()], []]) {
      await send('--attachments', JSON.stringify(ids))
      expect(sendProjectBot).toHaveBeenLastCalledWith(expect.anything(), id, 'hello', expect.any(AbortSignal), ids)
    }
    sendProjectBot.mockRejectedValueOnce(new Error('unconfirmed'))
    await expect(send('--attachments', '[]')).rejects.toThrow()
    expect(sendProjectBot).toHaveBeenCalledTimes(3)
  })

  it('isolates Project Bot queries from ordinary and input-only tokens and revokes pending reads', async () => {
    let finish!: (value: string) => void
    const readProject = vi.fn(() => new Promise<string>((resolve) => { finish = resolve }))
    const service = new BotControlService(undefined, { directory: '', createWorkspace: vi.fn(), readProject })
    active.push(service)
    const project = await service.prepare('/owner', 'owner', undefined, undefined, undefined, { projectBot: true })
    const ordinary = await service.prepare('/owner', 'owner')
    const inbox = await service.prepare('/owner', 'owner', undefined, undefined, undefined, { inputsOnly: true })
    for (const token of [ordinary, inbox]) {
      for (const path of ['project-status', 'project-overview', 'project-context']) expect((await request(token.env, '/v1/' + path)).status).toBe(403)
      for (const path of ['project-control', 'project-accept']) {
        expect((await request(token.env, '/v1/' + path, { method: 'POST', body: '{}' })).status).toBe(403)
      }
    }
    expect((await request(project.env, '/v1/tasks')).status).toBe(403)
    expect((await request(project.env, '/v1/project-status?projectId=other')).status).toBe(400)
    expect(readProject).not.toHaveBeenCalled()
    const pending = request(project.env, '/v1/project-status')
    await vi.waitFor(() => expect(readProject).toHaveBeenCalledOnce())
    await service.close(project.id)
    finish('private')
    expect((await pending).status).toBe(401)
    expect(readProject).toHaveBeenCalledWith({ projectId: 'owner', cwd: '/owner' }, 'project-status', expect.anything())
    await expect(service.prepare('/owner', 'owner', undefined, undefined, undefined, { inputsOnly: true, projectBot: true }))
      .rejects.toThrow(/scope/i)
  })

  it('pairs once into a dedicated workspace owner and limits the bearer to named tasks and catalog reads', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aio-pair-'))
    const discoveryFile = join(dir, '.aio', 'control-v1.json')
    const task = { task: 'demo', generation: 1 }
    const namedTasks = {
      list: vi.fn().mockResolvedValue([]), start: vi.fn().mockResolvedValue(task), get: vi.fn().mockResolvedValue(task),
      wait: vi.fn().mockResolvedValue(task), continue: vi.fn().mockResolvedValue(task), close: vi.fn(),
    }
    const catalog = { listAgents: vi.fn().mockResolvedValue([{ id: 'codex', ready: true }]), listModels: vi.fn().mockResolvedValue([]) }
    const service = new BotControlService(undefined, { directory: dir, discoveryFile, createWorkspace: vi.fn(), namedTasks, catalog })
    try {
      const bot = await service.prepare(dir, 'saved', 'existing-bot')
      await expect(readFile(discoveryFile)).rejects.toMatchObject({ code: 'ENOENT' })
      const { code } = await service.issuePairingCode(dir, 'saved')
      expect(code).toMatch(/^[\w-]{32}$/)
      const { url } = JSON.parse(await readFile(discoveryFile, 'utf8'))
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect(JSON.parse(await readFile(discoveryFile, 'utf8'))).toEqual({ url })
      const pair = (origin?: string) => fetch(`${url}/v1/pair`, {
        method: 'POST', headers: origin ? { origin } : {}, body: JSON.stringify({ code, cwd: '/other', ownerId: 'existing-bot' }),
      })
      expect((await pair('null')).status).toBe(403)
      const responses = await Promise.all([pair(), pair()])
      expect(responses.map(r => r.status).sort()).toEqual([200, 401])
      const success = responses.find(r => r.ok)
      if (!success) throw new Error('Pairing failed')
      const { token, expiresAt, projectId } = await success.json()
      expect(projectId).toBe('saved')
      expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now())
      const env = { AIO_BOT_API_URL: url, AIO_BOT_CAPABILITY: token }
      for (const path of ['agents', 'agents/codex/models', 'tasks']) expect((await request(env, `/v1/${path}`)).status).toBe(200)
      expect(catalog.listModels).toHaveBeenCalledWith('codex', dir, 'saved')
      const owner = namedTasks.list.mock.calls[0][0]
      expect(owner).toMatch(/^cli:/)
      expect(owner).not.toBe('existing-bot')
      const input = { task: 'demo', agent: 'codex', prompt: 'hello', cwd: '/other', projectId: 'other', ownerId: 'existing-bot' }
      const post = { method: 'POST', body: JSON.stringify(input) }
      expect((await request(env, '/v1/tasks', post)).status).toBe(202)
      expect(namedTasks.start).toHaveBeenCalledWith(owner, dir, 'saved', expect.objectContaining({ task: 'demo' }))
      expect((await request(env, '/v1/tasks/demo')).status).toBe(200)
      expect((await request(env, '/v1/tasks/demo?generation=1&waitMs=10')).status).toBe(200)
      expect(namedTasks.wait).toHaveBeenCalledWith(owner, 'demo', 1, 10, expect.any(AbortSignal))
      expect((await request(env, '/v1/tasks/demo/input', post)).status).toBe(202)
      expect(namedTasks.continue).toHaveBeenCalledWith(owner, 'demo', 'hello', expect.anything())
      for (const [method, path] of [['GET', 'events'], ['GET', 'inputs'], ['POST', 'task-plans'], ['POST', 'queues/demo'],
        ['GET', 'terminals'], ['POST', 'agents'], ['GET', 'tasks/demo/input'], ['DELETE', 'tasks/demo']]) {
        expect((await request(env, `/v1/${path}`, { method })).status).toBe(403)
      }
      const root = namedTasks.start.mock.calls[0][3]
      expect(namedTasks.continue.mock.calls[0][3].admissionSignal).toBe(root.admissionSignal)
      const child = root.trustedEnvironment
      expect(child.AIO_BOT_CONVERSATION_ID).toMatch(/^cli:child:/)
      expect((await request(child, '/v1/tasks', post)).status).toBe(202)
      const nested = namedTasks.start.mock.calls[1][3]
      expect(nested.admissionSignal.aborted).toBe(false)
      const grandchild = nested.trustedEnvironment
      expect(grandchild.AIO_BOT_CONVERSATION_ID).toMatch(/^cli:child:/)
      expect((await request(grandchild, '/v1/tasks/demo/input', post)).status).toBe(202)
      const continuation = namedTasks.continue.mock.calls[1][3]
      expect(continuation.admissionSignal.aborted).toBe(false)
      root.onSettled()
      expect((await request(child, '/v1/tasks')).status).toBe(401)
      expect(nested.admissionSignal.aborted).toBe(false)
      expect((await request(grandchild, '/v1/tasks')).status).toBe(200)
      nested.onSettled()
      expect((await request(grandchild, '/v1/tasks')).status).toBe(401)
      expect(continuation.admissionSignal.aborted).toBe(false)
      expect((await request(continuation.trustedEnvironment, '/v1/tasks')).status).toBe(200)
      const revoked = await request(env, '/v1/pair', { method: 'DELETE' })
      expect(revoked.status).toBe(200)
      expect(root.admissionSignal.aborted).toBe(true)
      expect(nested.admissionSignal.aborted).toBe(true)
      expect(continuation.admissionSignal.aborted).toBe(true)
      for (const delegated of [child, grandchild, continuation.trustedEnvironment, namedTasks.continue.mock.calls[0][3].trustedEnvironment]) {
        expect((await request(delegated, '/v1/tasks')).status).toBe(401)
      }
      expect(await revoked.json()).toEqual({ revoked: true })
      expect((await request(env, '/v1/tasks')).status).toBe(401)
      expect((await request(bot.env, '/v1/tasks')).status).toBe(200)

      const next = await service.issuePairingCode(dir, 'saved')
      const login = await fetch(url + '/v1/pair', { method: 'POST', body: JSON.stringify({ code: next.code }) })
      const credentials = await login.json()
      const now = vi.spyOn(Date, 'now')
      try {
        catalog.listAgents.mockImplementationOnce(async () => {
          now.mockReturnValue(Date.parse(credentials.expiresAt))
          return [{ id: 'codex', ready: true }]
        })
        const expired = { ...env, AIO_BOT_CAPABILITY: credentials.token }
        expect((await request(expired, '/v1/tasks', post)).status).toBe(401)
        expect(namedTasks.start).toHaveBeenCalledTimes(2)
      } finally {
        now.mockRestore()
      }
    } finally {
      await service.stop()
      try { await expect(readFile(discoveryFile)).rejects.toMatchObject({ code: 'ENOENT' }) }
      finally { await rm(dir, { recursive: true, force: true }) }
    }
  })

  it('runs the workflow CLI lifecycle through a standard project pairing without remote confirmation authority', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aio-paired-workflow-'))
    const discoveryFile = join(dir, '.aio', 'control-v1.json')
    const runCodex = vi.fn()
      .mockResolvedValueOnce('AIO status: failed\nCompilation failed')
      .mockResolvedValue('AIO status: completed\nCompilation repaired')
    const service = new BotControlService(undefined, {
      directory: join(dir, 'queues'), discoveryFile,
      workflowDatabase: join(dir, 'workflows.sqlite'),
      workflowIdentity: async (cwd, projectId) => [cwd, projectId, 'stable'],
      createWorkspace: async () => ({ cwd: dir, projectId: 'paired-worktree' }),
      runCodex,
    })
    active.push(service)
    try {
      const { code } = await service.issuePairingCode(dir, 'paired-project')
      const { url } = JSON.parse(await readFile(discoveryFile, 'utf8')) as { url: string }
      const pairing = await fetch(`${url}/v1/pair`, { method: 'POST', body: JSON.stringify({ code }) })
      expect(pairing.status).toBe(200)
      const { token } = await pairing.json() as { token: string }
      const env = { AIO_BOT_API_URL: url, AIO_BOT_CAPABILITY: token }

      const started = JSON.parse(await runBotCli(['workflow-start', 'codex', 'Repair', 'compilation', '--json'], env)) as { id: string }
      let attemptId = ''
      await vi.waitFor(async () => {
        const result = JSON.parse(await runBotCli(['workflow-list', '--json'], env)) as {
          workflows: Array<{ id: string; stages: Array<{ status: string; attemptId?: string }> }>
        }
        const run = result.workflows.find((candidate) => candidate.id === started.id)
        expect(run?.stages[0]).toMatchObject({ status: 'failed', attemptId: expect.any(String) })
        attemptId = run!.stages[0]!.attemptId!
      })

      const resumed = JSON.parse(await runBotCli(['workflow-resume', started.id, 'retry', attemptId, '--json'], env)) as { id: string }
      expect(resumed.id).toBe(started.id)
      await vi.waitFor(() => expect(runCodex).toHaveBeenCalledTimes(2))
      expect((await request(env, `/v1/workflows/${started.id}/resume`, {
        method: 'POST', body: JSON.stringify({ action: 'confirm', attemptId, summary: 'remote approval' }),
      })).status).toBe(403)
    } finally {
      await service.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('recovers only registered CLI histories in the same project and folder after restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aio-pair-'))
    const discoveryFile = join(dir, 'control-v1.json')
    const namedTasks = {
      list: vi.fn().mockResolvedValue([]), start: vi.fn().mockResolvedValue({ task: 'demo' }),
      continue: vi.fn(), get: vi.fn(), wait: vi.fn(), close: vi.fn(),
    }
    const create = () => new BotControlService(undefined, { directory: dir, discoveryFile, createWorkspace: vi.fn(), namedTasks })
    let service = create()
    const now = vi.spyOn(Date, 'now')
    const login = async (ownerId?: string) => {
      const { code } = await service.issuePairingCode(dir, 'saved', ownerId)
      const { url } = JSON.parse(await readFile(discoveryFile, 'utf8'))
      const response = await fetch(url + '/v1/pair', { method: 'POST', body: JSON.stringify({ code, staged: true, ownerId: 'bot' }) })
      const { token, expiresAt, pending } = await response.json()
      expect(pending).toBe(true)
      const env = { AIO_BOT_API_URL: url, AIO_BOT_CAPABILITY: token, expiresAt }
      expect((await request(env, '/v1/pair/confirm', { method: 'POST' })).status).toBe(200)
      return env
    }
    try {
      const first = await login()
      const post = { method: 'POST', body: JSON.stringify({ task: 'demo', agent: 'codex', prompt: 'hi' }) }
      expect((await request(first, '/v1/tasks', post)).status).toBe(202)
      const [owner, , , input] = namedTasks.start.mock.calls[0]
      now.mockReturnValue(Date.parse(first.expiresAt))
      expect((await request(input.trustedEnvironment, '/v1/tasks')).status).toBe(401)
      expect(input.admissionSignal.aborted).toBe(true)
      expect((await request(first, '/v1/tasks')).status).toBe(401)
      await service.stop()
      service = create()
      namedTasks.list.mockImplementation(async id => id === owner ? [{ task: 'demo', projectId: 'saved', cwd: dir }] : [])
      expect(await service.listPairingOwners(dir, 'saved')).toEqual([{ ownerId: owner, tasks: ['demo'] }])
      await expect(service.issuePairingCode(dir, 'other', owner)).rejects.toThrow()
      await expect(service.issuePairingCode(join(dir, 'other'), 'saved', owner)).rejects.toThrow()
      for (const id of ['bot', owner.slice(4), input.trustedEnvironment.AIO_BOT_CONVERSATION_ID]) {
        await expect(service.issuePairingCode(dir, 'saved', id)).rejects.toThrow()
      }
      const fresh = await login()
      expect(await (await request(fresh, '/v1/tasks')).json()).toEqual({ tasks: [] })
      const recovered = await login(owner)
      expect(await (await request(recovered, '/v1/tasks')).json()).toMatchObject({ tasks: [{ task: 'demo' }] })
      const replacement = await login(owner)
      expect((await request(recovered, '/v1/tasks')).status).toBe(401)
      expect((await request(fresh, '/v1/tasks')).status).toBe(200)
      await request(replacement, '/v1/tasks', post)
      const child = namedTasks.start.mock.calls[1][3]
      service.revokePairings('saved')
      expect(child.admissionSignal.aborted).toBe(true)
      expect((await request(child.trustedEnvironment, '/v1/tasks')).status).toBe(401)
    } finally {
      now.mockRestore()
      await service.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps the original owner until a current, persisted pairing is confirmed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aio-stage-'))
    const discoveryFile = join(dir, 'control-v1.json')
    const namedTasks = {
      list: vi.fn().mockResolvedValue([{ task: 'demo', projectId: 'saved', cwd: dir }]),
      start: vi.fn().mockResolvedValue({ task: 'demo' }), continue: vi.fn(), get: vi.fn(), wait: vi.fn(), close: vi.fn(),
    }
    const service = new BotControlService(undefined, { directory: dir, discoveryFile, createWorkspace: vi.fn(), namedTasks })
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    try {
      const first = await service.issuePairingCode(dir, 'saved')
      const { url } = JSON.parse(await readFile(discoveryFile, 'utf8'))
      const pair = (code: string, staged = true, expectedProjectId = 'saved') => fetch(url + '/v1/pair', {
        method: 'POST', body: JSON.stringify({ code, staged, expectedProjectId }),
      })
      const env = (token: string) => ({ AIO_BOT_API_URL: url, AIO_BOT_CAPABILITY: token })
      const confirm = (token: string) => request(env(token), '/v1/pair/confirm', { method: 'POST' })
      const tasks = async (token: string) => (await request(env(token), '/v1/tasks')).status
      const original = await (await pair(first.code, false)).json()
      const post = { method: 'POST', body: JSON.stringify({ task: 'demo', agent: 'codex', prompt: 'hi' }) }
      expect((await request(env(original.token), '/v1/tasks', post)).status).toBe(202)
      const [owner, , , child] = namedTasks.start.mock.calls[0]
      const issue = async () => (await service.issuePairingCode(dir, 'saved', owner)).code
      const stage = async () => {
        const result = await (await pair(await issue())).json()
        expect(result).toMatchObject({ pending: true, projectId: 'saved', token: expect.any(String) })
        return result.token
      }
      expect((await pair(await issue(), true, 'other')).status).toBe(409)
      const legacy = await pair(await issue(), false)
      expect(legacy.status).toBe(409)
      expect((await legacy.json()).error).toMatch(/upgrade/i)

      // A client that fails to save credentials never sends confirmation.
      const abandoned = await stage()
      expect(await tasks(abandoned)).toBe(401)
      expect((await request(env(abandoned), '/v1/pair', { method: 'DELETE' })).status).toBe(401)
      now.mockReturnValue(Date.now() + 120_000)
      expect((await confirm(abandoned)).status).toBe(401)
      const stale = await stage()
      const replacement = await stage()
      expect((await confirm(stale)).status).toBe(401)
      expect(await tasks(original.token)).toBe(200)
      expect(child.admissionSignal.aborted).toBe(false)
      expect((await request(child.trustedEnvironment, '/v1/tasks', post)).status).toBe(202)
      const queued = namedTasks.start.mock.calls[1][3]
      child.onSettled()
      expect((await request(child.trustedEnvironment, '/v1/tasks')).status).toBe(401)
      expect(queued.admissionSignal.aborted).toBe(false)
      for (const response of await Promise.all([confirm(replacement), confirm(replacement)])) {
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ confirmed: true })
      }
      expect(child.admissionSignal.aborted).toBe(true)
      expect(queued.admissionSignal.aborted).toBe(true)
      expect((await request(queued.trustedEnvironment, '/v1/tasks')).status).toBe(401)
      expect(await tasks(original.token)).toBe(401)
      expect((await confirm(original.token)).status).toBe(401)
      expect(await tasks(replacement)).toBe(200)
      const pending = await stage()
      expect((await request(env(replacement), '/v1/pair', { method: 'DELETE' })).status).toBe(200)
      expect((await confirm(pending)).status).toBe(401)
      const revoked = await stage()
      service.revokePairings('saved')
      expect((await confirm(revoked)).status).toBe(401)
    } finally {
      now.mockRestore()
      await service.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('expires codes and tokens, revokes by workspace and preserves another discovery publisher', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aio-pair-'))
    const discoveryFile = join(dir, 'control-v1.json')
    const service = new BotControlService(undefined, { directory: dir, discoveryFile, createWorkspace: vi.fn() })
    const now = vi.spyOn(Date, 'now')
    try {
      const first = await service.issuePairingCode(dir, 'a')
      const { url } = JSON.parse(await readFile(discoveryFile, 'utf8'))
      const pair = (code: string) => fetch(`${url}/v1/pair`, { method: 'POST', body: JSON.stringify({ code }) })
      now.mockReturnValue(Date.parse(first.expiresAt))
      expect((await pair(first.code)).status).toBe(401)
      const login = async (id: string) => (await pair((await service.issuePairingCode(dir, id)).code)).json()
      const a = await login('a')
      const b = await login('b')
      const pending = await service.issuePairingCode(dir, 'a')
      service.revokePairings('a')
      expect((await pair(pending.code)).status).toBe(401)
      const check = (token: string) => request({ AIO_BOT_API_URL: url, AIO_BOT_CAPABILITY: token }, '/v1/events')
      expect((await check(a.token)).status).toBe(401)
      expect((await check(b.token)).status).toBe(403)
      now.mockReturnValue(Date.parse(b.expiresAt))
      expect((await check(b.token)).status).toBe(401)
      await writeFile(discoveryFile, '{"url":"http://127.0.0.1:1234"}')
      await service.stop()
      expect(await readFile(discoveryFile, 'utf8')).toContain(':1234')
    } finally {
      now.mockRestore()
      await service.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('scopes named child tasks to the stable Bot conversation and blocks worker tokens', async () => {
    const taskSummary = {
      task: 'settings-fix', agent: 'codex' as const, cwd: 'D:\\workspace', status: 'idle' as const,
      generation: 1, createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T00:01:00.000Z',
    }
    const list = vi.fn(async (_ownerId: string) => [taskSummary])
    const get = vi.fn(async (_ownerId: string, _task: string) => taskSummary)
    const start = vi.fn(async (_ownerId: string, _cwd: string, _projectId: string | undefined, _input: StartNamedBotTaskInput) => taskSummary)
    const continueTask = vi.fn(async (_ownerId: string, _task: string, _prompt: string, _options: ContinueNamedBotTaskOptions) => taskSummary)
    const create = vi.fn(async (_options: BotTerminalCreate) => ({ terminalId: 'child-worker', shell: 'Codex' }))
    const service = new BotControlService({ create, submit: vi.fn(), kill: vi.fn(async () => true) }, {
      directory: '', createWorkspace: vi.fn(), namedTasks: { list, get, wait: get, start, continue: continueTask, close: vi.fn() },
    })
    active.push(service)

    const project = await service.prepare('D:\\workspace', 'project', undefined, undefined, undefined, { projectBot: true })
    const startRequest = {
      method: 'POST', body: JSON.stringify({ task: 'settings-fix', agent: 'codex', prompt: 'Fix settings', model: 'gpt-test' }),
    }
    const continueRequest = { method: 'POST', body: JSON.stringify({ prompt: 'Add regression coverage' }) }
    expect((await request(project.env, '/v1/tasks', startRequest)).status).toBe(403)
    expect((await request(project.env, '/v1/tasks/settings-fix/input', continueRequest)).status).toBe(403)
    expect(start).not.toHaveBeenCalled()
    expect(continueTask).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()

    const first = await service.prepare('D:\\workspace', 'project', 'conversation-1')
    expect(first.env.AIO_BOT_CONVERSATION_ID).toBe('conversation-1')
    expect((await request(first.env, '/v1/tasks', startRequest)).status).toBe(202)
    expect(start.mock.calls[0][3]).not.toHaveProperty('admissionSignal')
    expect(start).toHaveBeenCalledWith('conversation-1', 'D:\\workspace', 'project', expect.objectContaining({
      task: 'settings-fix', agent: 'codex', prompt: 'Fix settings', model: 'gpt-test', environment: {},
      trustedEnvironment: expect.objectContaining({ AIO_BOT_PARENT_TASK: 'settings-fix' }),
      onSettled: expect.any(Function),
    }))

    const delegatedInput = start.mock.calls[0]![3]
    const delegatedEnvironment = delegatedInput.trustedEnvironment!
    await service.close(first.id)
    await expect(runBotCli(['task-list', '--json'], first.env)).rejects.toThrow(/HTTP 401.*fresh authorized Bot turn/)
    expect((await request(delegatedEnvironment, '/v1/terminals')).status).toBe(403)
    expect((await request(delegatedEnvironment, '/v1/queues/nested')).status).toBe(403)
    expect((await request(delegatedEnvironment, '/v1/events')).status).toBe(403)
    expect((await request(delegatedEnvironment, '/v1/tasks')).status).toBe(200)
    const delegatedOwner = (list.mock.calls as unknown as [string][]).at(-1)![0]
    expect(delegatedOwner).not.toBe('conversation-1')
    expect((await request(delegatedEnvironment, '/v1/tasks', {
      method: 'POST', body: JSON.stringify({ task: 'nested-grok', agent: 'grok-build', prompt: 'Inspect nested task' }),
    })).status).toBe(202)
    expect(start).toHaveBeenLastCalledWith(delegatedOwner, 'D:\\workspace', 'project', expect.objectContaining({
      task: 'nested-grok', agent: 'grok-build', prompt: 'Inspect nested task',
    }))
    const nestedInput = start.mock.calls[1]![3]
    expect((await request(nestedInput.trustedEnvironment!, '/v1/tasks')).status).toBe(200)
    const nestedOwner = list.mock.calls.at(-1)![0]
    expect(nestedOwner).not.toBe(delegatedOwner)
    await delegatedInput.onSettled!()
    expect((await request(delegatedEnvironment, '/v1/tasks')).status).toBe(401)
    expect((await request(nestedInput.trustedEnvironment!, '/v1/tasks')).status).toBe(200)
    await nestedInput.onSettled!()
    expect((await request(nestedInput.trustedEnvironment!, '/v1/tasks')).status).toBe(401)

    const nextTurn = await service.prepare('D:\\workspace', 'project', 'conversation-1')
    expect((await request(nextTurn.env, '/v1/tasks')).status).toBe(200)
    expect((await request(first.env, '/v1/tasks')).status).toBe(401)
    expect((await request(nextTurn.env, '/v1/tasks/settings-fix/input', continueRequest)).status).toBe(202)
    expect(continueTask).toHaveBeenCalledWith('conversation-1', 'settings-fix', 'Add regression coverage', expect.objectContaining({
      environment: {}, trustedEnvironment: expect.objectContaining({ AIO_BOT_PARENT_TASK: 'settings-fix' }),
      onSettled: expect.any(Function),
    }))
    expect(continueTask.mock.calls[0]![3].trustedEnvironment?.AIO_BOT_CONVERSATION_ID)
      .toBe(delegatedEnvironment.AIO_BOT_CONVERSATION_ID)
    expect(await (await request(nextTurn.env, '/v1/tasks')).json()).toEqual({ tasks: [taskSummary] })
    expect(list).toHaveBeenCalledWith('conversation-1')
    expect(await (await request(nextTurn.env, '/v1/tasks/settings-fix')).json()).toEqual(taskSummary)
    expect(get).toHaveBeenCalledWith('conversation-1', 'settings-fix')

    const piTask = { task: 'inspect', agent: 'pi', prompt: 'Inspect the workspace', model: 'magpie/pi-route' }
    expect((await request(nextTurn.env, '/v1/tasks', {
      method: 'POST', body: JSON.stringify(piTask),
    })).status).toBe(202)
    expect(start).toHaveBeenLastCalledWith('conversation-1', 'D:\\workspace', 'project', expect.objectContaining(piTask))
  })

  it.each(['omp', 'claude', 'codex', 'grok-build', 'pi'])('rejects terminal delegation for %s', async (agent) => {
    const service = fixture()
    const bot = await service.prepare('D:\\workspace')
    const result = await request(bot.env, '/v1/terminals', {
      method: 'POST', body: JSON.stringify({ agent, fallbackTask: 'failed-task' }),
    })
    expect(result.status).toBe(400)
    expect(await result.json()).toEqual({ error: 'Bot delegation is headless only. Use task-start or task-continue' })
  })

  it('keeps headless queue workers running after 49 hours until explicitly stopped', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-long-running-'))
    const signals: AbortSignal[] = []
    const service = new BotControlService({ create: vi.fn(), submit: vi.fn(), kill: vi.fn(async () => true) }, {
      directory,
      createWorkspace: async () => ({ cwd: 'D:\\worktree', projectId: 'worktree-project' }),
      sendProjectBot: vi.fn(),
      runGrok: async ({ signal, environment }) => {
        const response = await request(environment, '/v1/project-send', {
          method: 'POST', body: JSON.stringify({ id: 'coding:original', prompt: 'forbidden' }),
        })
        expect(response.status).toBe(403)
        signals.push(signal)
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        return ''
      },
    })
    try {
      const bot = await service.prepare('D:\\workspace', 'project')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const path = '/v1/queues/long-running'
      const tasks = [
        { id: 'single', agent: 'grok-build', workflow: 'single', prompt: 'Inspect' },
        { id: 'reviewed', agent: 'grok-build', workflow: 'review', prompt: 'Develop' },
      ]
      expect((await request(bot.env, path, { method: 'POST', body: JSON.stringify({ tasks }) })).status).toBe(200)
      await vi.waitFor(() => expect(signals).toHaveLength(2))
      await vi.advanceTimersByTimeAsync(49 * 60 * 60_000)
      expect(signals.every(signal => !signal.aborted)).toBe(true)
      expect(await (await request(bot.env, path)).json()).toMatchObject({ status: 'running', counts: { developing: 2 } })
    } finally {
      vi.useRealTimers()
      await service.stop()
      await rm(directory, { recursive: true, force: true })
    }
    expect(signals.every(signal => signal.aborted)).toBe(true)
  })

  it('keeps the headless workspace across review and returns a compact settled summary', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-control-queue-'))
    const create = vi.fn()
    const createWorkspace = vi.fn(async () => ({ cwd: 'D:\\worktree', projectId: 'worktree-project' }))
    const runOmp = vi.fn(async () => 'AIO status: completed\nChecks passed')
    const runCodex = vi.fn(async () => 'AIO status: approved\nReview passed')
    const service = new BotControlService({ create, submit: vi.fn(), kill: vi.fn() }, { directory, createWorkspace, runOmp, runCodex })
    try {
      const bot = await service.prepare('D:\\workspace', 'project')
      const other = await service.prepare('D:\\other', 'other-project')
      const path = '/v1/queues/test-batch'
      const manifest = { method: 'POST', body: JSON.stringify({ tasks: [{ id: 'test-task', prompt: 'Add coverage' }] }) }
      expect((await request(bot.env, path, manifest)).status).toBe(200)
      expect((await request(bot.env, path, manifest)).status).toBe(409)
      expect((await request(other.env, path)).status).toBe(404)
      const summary = await (await request(bot.env, path + '?waitUntil=terminal')).json()
      expect(summary).toMatchObject({ status: 'completed', total: 1, counts: { completed: 1 } })
      expect(summary).not.toHaveProperty('tasks')
      expect(runOmp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cwd: 'D:\\worktree' }))
      expect(runCodex).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        cwd: 'D:\\worktree', model: 'gpt-6.3-astra', prompt: expect.stringContaining('Review the existing task changes'),
      }))
      expect(createWorkspace).toHaveBeenCalledOnce()
      expect(create).not.toHaveBeenCalled()
    } finally {
      await service.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  const headlessOptions = { 'claude': 'runClaude', 'grok-build': 'runGrok', 'omp': 'runOmp', 'codex': 'runCodex' } as const
  const headlessOutcomes = (['claude', 'grok-build', 'omp', 'codex'] as const).flatMap(agent =>
    (['result', 'blocked', 'empty', 'error'] as const).map(outcome => [agent, outcome] as const))
  it.each(headlessOutcomes)('settles %s without an explicit report (%s)', async (agent, outcome) => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-control-claude-headless-'))
    const create = vi.fn()
    let workerSignal: AbortSignal | undefined
    const service = new BotControlService({ create, submit: vi.fn(), kill: vi.fn() }, {
      directory,
      createWorkspace: async () => ({ cwd: 'D:\\worktree', projectId: 'worktree-project' }),
      [headlessOptions[agent]]: async ({ prompt, signal }: { prompt: string; signal: AbortSignal }) => {
        expect(prompt).toContain('Inspect PTC')
        workerSignal = signal
        if (outcome === 'error') throw new Error({
          omp: 'SQLiteError: unable to open database file D:/private/agent.db (SQLITE_CANTOPEN)',
          codex: 'Codex app-server exited (1): failed to open state DB at D:/private/state_5.sqlite',
          claude: 'Provider disconnected',
          'grok-build': 'Provider disconnected',
        }[agent])
        if (outcome === 'empty') return 'AIO status: completed'
        if (outcome === 'blocked') return 'AIO status: failed\r\nRequired input is unavailable.'
        return 'AIO status: completed\nPTC inspected'
      },
    })
    try {
      const bot = await service.prepare('D:\\workspace', 'project')
      const path = '/v1/queues/claude-headless'
      expect((await request(bot.env, path, {
        method: 'POST',
        body: JSON.stringify({ tasks: [{ id: 'inspect', agent, workflow: 'single', prompt: 'Inspect PTC' }] }),
      })).status).toBe(200)
      await vi.waitFor(async () => {
        const task = await (await request(bot.env, path + '?taskId=inspect')).json()
        const summary = {
          result: 'PTC inspected',
          blocked: 'Required input is unavailable.',
          empty: expect.stringContaining('without a valid task outcome'),
          error: expect.stringContaining(agent === 'omp' ? 'local agent database (SQLITE_CANTOPEN)'
            : agent === 'codex' ? 'local state database (SQLite)' : 'headless execution failed'),
        }[outcome]
        expect(task).toMatchObject({
          status: outcome === 'result' ? 'completed' : 'failed',
          summary,
        })
        expect(task.summary).not.toContain('D:/private/')
      })
      expect(workerSignal?.aborted).toBe(false)
      expect(create).not.toHaveBeenCalled()
    } finally {
      await service.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('records a Claude review outcome from the native response without running a report command', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-control-claude-review-'))
    const runClaude = vi.fn()
      .mockResolvedValueOnce('AIO status: completed\nImplemented and verified.')
      .mockResolvedValueOnce('AIO status: approved\nReview passed.')
    const service = new BotControlService({ create: vi.fn(), submit: vi.fn(), kill: vi.fn() }, {
      directory,
      createWorkspace: async () => ({ cwd: 'D:\\worktree', projectId: 'worktree-project' }),
      runClaude,
    })
    try {
      const bot = await service.prepare('D:\\workspace', 'project')
      const path = '/v1/queues/claude-review'
      const start = await request(bot.env, path, {
        method: 'POST',
        body: JSON.stringify({ tasks: [{ id: 'inspect', agent: 'claude', reviewer: 'claude', prompt: 'Inspect PTC' }] }),
      })
      expect(start.status).toBe(200)
      await vi.waitFor(async () => {
        expect(await (await request(bot.env, path + '?taskId=inspect')).json()).toMatchObject({
          status: 'completed', summary: 'Review passed.',
        })
      })
      expect(runClaude).toHaveBeenCalledTimes(2)
      expect(runClaude.mock.calls[1]?.[0].prompt).toContain('approved, changes_requested, or failed')
    } finally {
      await service.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('records a missing headless queue runner as failed without starting a terminal', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aio-bot-control-no-headless-'))
    const create = vi.fn()
    const service = new BotControlService({ create, submit: vi.fn(), kill: vi.fn() }, {
      directory, createWorkspace: async () => ({ cwd: 'D:\\worktree', projectId: 'worktree-project' }),
    })
    try {
      const bot = await service.prepare('D:\\workspace', 'project')
      const path = '/v1/queues/claude-native'
      expect((await request(bot.env, path, {
        method: 'POST', body: JSON.stringify({ tasks: [{ id: 'inspect', agent: 'claude', workflow: 'single', prompt: 'Inspect PTC' }] }),
      })).status).toBe(200)
      const task = await (await request(bot.env, path + '?waitUntil=terminal&taskId=inspect')).json()
      expect(task).toMatchObject({ status: 'failed', summary: expect.stringContaining('Headless queue runner is unavailable for claude') })
      expect(create).not.toHaveBeenCalled()
    } finally {
      await service.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('starts lazily once when concurrent Bot sessions are prepared', async () => {
    const service = fixture()
    const [first, second] = await Promise.all([
      service.prepare('D:\\one'),
      service.prepare('D:\\two'),
    ])

    expect(first.env.AIO_BOT_API_URL).toBe(second.env.AIO_BOT_API_URL)
    expect(first.env.AIO_BOT_CAPABILITY).not.toBe(second.env.AIO_BOT_CAPABILITY)
    expect((await request(first.env, '/v1/events')).status).toBe(200)
    expect((await request(second.env, '/v1/events')).status).toBe(200)
  })

  it('rejects an unauthenticated request to list named tasks', async () => {
    const service = fixture()
    const bot = await service.prepare('D:\\workspace')
    expect((await fetch(bot.env.AIO_BOT_API_URL + '/v1/tasks')).status).toBe(401)
  })

  it('wakes an outstanding event wait when the control service closes', async () => {
    const service = fixture()
    await service.start()
    const bot = await service.prepare('D:\\workspace')
    const waiting = request(bot.env, '/v1/events?waitMs=25000')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const startedAt = Date.now()
    await service.stop()
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect((await waiting).status).toBe(200)
  })

  it('wakes an unbounded event reader when its Bot scope closes', async () => {
    const service = fixture()
    const bot = await service.prepare('D:\\workspace')
    const waiting = createBotClient(bot.env).events('next')
    const outcome = expect(waiting).rejects.toThrow('Bot session closed')
    await new Promise((resolve) => setTimeout(resolve, 10))
    await service.close(bot.id)
    await outcome
  })

  it('releases an unbounded event reader when its client disconnects', async () => {
    const service = fixture()
    const bot = await service.prepare('D:\\workspace')
    const controller = new AbortController()
    const waiting = request(bot.env, '/v1/events?wait=next', { signal: controller.signal })
    controller.abort()
    await expect(waiting).rejects.toThrow()
    await vi.waitFor(async () => {
      expect((await request(bot.env, '/v1/events')).status).toBe(200)
    })
  })

  it('rejects an invalid wait mode without retaining the event reader', async () => {
    const service = fixture()
    const bot = await service.prepare('D:\\workspace')
    expect((await request(bot.env, '/v1/events?wait=poll')).status).toBe(400)
    expect((await request(bot.env, '/v1/events')).status).toBe(200)
  })

  it('preserves the active reader when another event request competes with it', async () => {
    const service = fixture()
    const bot = await service.prepare('D:\\workspace')
    const waiting = request(bot.env, '/v1/events?waitMs=25000')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const competing = await request(bot.env, '/v1/events?waitMs=25000')
    expect(competing.status).toBe(409)
    expect(await competing.json()).toEqual({ error: 'Another Bot event reader is already active' })

    await service.close(bot.id)
    const closed = await waiting
    expect(closed.status).toBe(401)
    expect(await closed.json()).toEqual({ error: 'Bot session closed' })
  })

  it('releases the active event reader when its client disconnects', async () => {
    const service = fixture()
    const bot = await service.prepare('D:\\workspace')
    const controller = new AbortController()
    const waiting = request(bot.env, '/v1/events?waitMs=25000', { signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 10))
    controller.abort()
    await expect(waiting).rejects.toThrow()

    await vi.waitFor(async () => {
      expect((await request(bot.env, '/v1/events')).status).toBe(200)
    })
  })

})
