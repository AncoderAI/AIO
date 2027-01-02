import { describe, expect, it, vi } from 'vitest'
import type { CodingSession } from '../../src/types/coding'
import type { BotDispatchSummary, HeadlessJob, HeadlessProvider, RuntimeInfo } from '../../src/types/api'
import { codingCliAdapter } from '../../research/tauri-spike/cli-plugins/adapters'
import { buildAgentHandoffPrompt } from '../../src/lib/bot-handoff'
import { HeadlessService } from '../../research/tauri-spike/headless/headless-service'
import { AdaptiveCapacityController } from '../../research/tauri-spike/platform/adaptive-capacity'

const runningSession = (id = 'coding-session'): CodingSession => ({
  id, provider: 'claude', cwd: '/project', status: 'running', revision: 1,
  messages: [{ role: 'user', text: 'task' }, { role: 'assistant', text: '' }],
})

describe('headless coding CLI service', () => {
  it('starts an ordinary handoff in the same directory without granting Bot capabilities', async () => {
    const startCoding = vi.fn(async () => ({ ...runningSession('target-session'), cwd: '/worktree' }))
    const prepareBot = vi.fn()
    const bindBotConversation = vi.fn()
    const service = new HeadlessService({
      authorize: async (_, cwd) => cwd, requireReady: async () => '/bin/claude',
      startCoding, prepareBot, bindBotConversation, cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
    })
    const prompt = buildAgentHandoffPrompt([{ role: 'user', text: 'Original task' }], 'codex', 'Continue')
    const job = await service.start({ pluginId: 'claude', projectId: 'isolated', cwd: '/worktree', prompt }, 'owner')
    expect(job).toMatchObject({ cwd: '/worktree', projectId: 'isolated', resume: 'target-session' })
    expect(job.role).toBeUndefined()
    expect(job.botConversationId).toBeUndefined()
    expect(prepareBot).not.toHaveBeenCalled()
    expect(bindBotConversation).not.toHaveBeenCalled()
    expect(startCoding).toHaveBeenCalledWith(
      'claude', '/worktree', prompt, undefined, undefined, undefined, expect.any(Function),
      undefined, '/bin/claude', undefined, undefined,
    )
  })

  it('reserves equivalent OMP paths during startup and releases them on failure', async () => {
    const startOmp = vi.fn(async () => { throw new Error('launch failed') })
    const service = new HeadlessService({
      authorize: async (_, cwd) => cwd, requireReady: async () => 'omp',
      startCoding: vi.fn(), cancelCoding: vi.fn(), startOmp, cancelOmp: vi.fn(), publish: vi.fn(),
    })
    const options = { pluginId: 'omp', projectId: 'a', cwd: '/project', prompt: 'go', resume: '/project/session' }
    const first = service.start(options)
    const alias = { ...options, resume: '/project/sub/../session' }
    await expect(service.start(alias)).rejects.toThrow(/already running/)
    await expect(first).rejects.toThrow('launch failed')
    await expect(service.start(alias)).rejects.toThrow('launch failed')
    expect(startOmp).toHaveBeenCalledTimes(2)
  })

  it('forwards cancellation during provider startup and ignores another provider’s completion', async () => {
    const controller = new AbortController()
    const cancelCoding = vi.fn(() => true)
    const service = new HeadlessService({
      authorize: async (_, cwd) => cwd, requireReady: async () => 'claude',
      startCoding: async () => {
        controller.abort()
        return runningSession()
      },
      cancelCoding, startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
    })
    const job = await service.start({ pluginId: 'claude', projectId: 'a', cwd: '/project', prompt: 'go' },
      undefined, controller.signal)
    expect(cancelCoding).toHaveBeenCalledExactlyOnceWith('coding-session')
    service.onCodingSession({ ...runningSession(), provider: 'codex', status: 'idle' })
    expect(service.get(job.id).status).toBe('running')
    service.onCodingSession({ ...runningSession(), status: 'cancelled' })
    expect(service.get(job.id).status).toBe('cancelled')
  })

  it('keeps the original event route when another admission returns its native ID', async () => {
    const service = new HeadlessService({
      authorize: async (_, cwd) => cwd, requireReady: async () => 'claude',
      startCoding: async () => runningSession('shared'), cancelCoding: vi.fn(),
      startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
    })
    const options = { pluginId: 'claude', projectId: 'a', cwd: '/project', prompt: 'run' }
    const first = await service.start(options, 'owner')
    await expect(service.start(options)).rejects.toThrow(/already running/)
    service.onCodingSession({ ...runningSession('shared'), status: 'idle' })
    expect(service.get(first.id).status).toBe('completed')
    const [summary] = service.projectJobs()
    expect([summary.ownerProjectId, summary.resume]).toEqual(['owner', 'shared'])
  })

  it('cancels a failed Project Bot binding, closes once and allows retry', async () => {
    const cancelCoding = vi.fn(() => true)
    const closeBot = vi.fn(async () => {})
    const service = new HeadlessService({
      authorize: async (_, cwd) => cwd, requireReady: async () => 'claude',
      authorizeBotIdentity: async () => {},
      prepareBot: async () => ({ id: 'inbox', environment: {}, systemPrompt: '' }),
      bindBotConversation: vi.fn(async () => {}).mockRejectedValueOnce(new Error('write failed')),
      startCoding: async () => runningSession(), cancelCoding, closeBot,
      startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
    })
    const options = { pluginId: 'claude', projectId: 'a', cwd: '/project', prompt: 'run',
      role: 'bot', botConversationId: 'project-bot-a' }
    await expect(service.start(options)).rejects.toThrow('write failed')
    expect(cancelCoding).toHaveBeenCalledWith('coding-session')
    expect(closeBot).toHaveBeenCalledTimes(1)
    expect((await service.start(options)).status).toBe('running')
  })

  it('keeps the authorized Project Bot identity when switching providers', async () => {
    const prepareBot = vi.fn(async () => ({ id: 'scoped-bot', environment: {}, systemPrompt: 'Project Bot' }))
    const startCoding = vi.fn(async (pluginId: CodingSession['provider']) => ({
      ...runningSession(`session-${pluginId}`), provider: pluginId,
    }))
    const service = new HeadlessService({
      authorize: async (_project, cwd) => cwd,
      authorizeBotIdentity: async (options, cwd) => {
        if (options.botConversationId !== 'project-bot-owner' || cwd !== '/project') throw new Error('Invalid Project Bot')
      },
      requireReady: async () => '/bin/agent',
      startCoding, prepareBot,
      cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
    })
    const options = { projectId: 'owner', cwd: '/project', prompt: 'status', role: 'bot', botConversationId: 'project-bot-owner' }
    const claude = await service.start({ ...options, pluginId: 'claude' })
    await expect(service.start({ ...options, pluginId: 'codex' })).rejects.toThrow('already running')
    expect(startCoding).toHaveBeenCalledTimes(1)
    service.onCodingSession({ ...runningSession('session-claude'), status: 'idle' })
    const codex = await service.start({ ...options, pluginId: 'codex' })
    expect(claude.botConversationId).toBe('project-bot-owner')
    expect(codex.botConversationId).toBe(claude.botConversationId)
    expect(prepareBot.mock.calls).toHaveLength(2)
    service.onCodingSession({ ...runningSession('session-codex'), provider: 'codex', status: 'idle' })
  })

  it('batches concurrent Codex output per job while keeping reads and terminal events current', async () => {
    vi.useFakeTimers()
    try {
      const events: HeadlessJob[] = []
      const service = new HeadlessService({
        authorize: async (_, cwd) => cwd,
        requireReady: async () => '/bin/codex',
        startCoding: async (_, cwd) => ({ ...runningSession(cwd.slice(1)), provider: 'codex', cwd }),
        cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(),
        publish: (job) => events.push(job),
      })
      const jobs = await Promise.all(['one', 'two'].map((projectId) =>
        service.start({ pluginId: 'codex', projectId, cwd: `/${projectId}`, prompt: 'task' })))
      events.length = 0
      for (let offset = 0; offset < 20; offset++) {
        for (const id of ['one', 'two']) {
          const base = { id, provider: 'codex' as const, cwd: `/${id}`, messageIndex: 1 }
          service.onCodingDelta({ ...base, revision: 2 + offset * 2, offset, chunk: id[0] })
          service.onCodingActivity({ ...base, revision: 3 + offset * 2,
            updates: [{ type: 'reasoning-delta', id: 'reason', delta: String(offset) }] })
        }
      }
      expect(events.map((event) => event.text)).toEqual(['o', 't'])
      expect(service.get(jobs[0].id).text).toBe('o'.repeat(20))
      vi.advanceTimersByTime(100)
      expect(events).toHaveLength(4)
      for (const [index, job] of jobs.entries()) {
        expect(events[index + 2]).toMatchObject({
          id: job.id, text: (index ? 't' : 'o').repeat(20),
          activities: [{ text: '012345678910111213141516171819' }],
        })
      }
      service.onCodingDelta({ id: 'one', provider: 'codex', cwd: '/one', revision: 42,
        messageIndex: 1, offset: 20, chunk: '!' })
      service.onCodingActivity({ id: 'two', provider: 'codex', cwd: '/two', revision: 42,
        messageIndex: 1, updates: [{ type: 'upsert', activity: {
          id: 'reason', kind: 'reasoning', text: 'done', status: 'completed',
        } }] })
      expect(events.at(-1)).toMatchObject({ id: jobs[1].id, activities: [{ status: 'completed' }] })
      service.onCodingSession({ ...runningSession('one'), provider: 'codex', status: 'cancelled', revision: 43 })
      expect(events.at(-2)).toMatchObject({ status: 'running', text: `${'o'.repeat(20)}!` })
      expect(events.at(-1)).toMatchObject({ id: jobs[0].id, status: 'cancelled' })
      vi.advanceTimersByTime(500)
      expect(events).toHaveLength(7)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['bot', undefined, undefined, 'gpt-6.3-astra'],
    ['bot', 'explicit', undefined, 'explicit'],
    ['bot', undefined, 'existing', undefined],
    ['bot', 'explicit', 'existing', 'explicit'],
    [undefined, undefined, undefined, undefined],
  ] as const)('selects the Codex model for role %s, model %s and resume %s', async (role, model, resume, expected) => {
    const startCoding = vi.fn(async () => ({ ...runningSession(), provider: 'codex' as const }))
    const service = new HeadlessService({
      authorize: async (_project, cwd) => cwd,
      requireReady: async () => '/bin/codex',
      prepareBot: async () => ({ id: 'bot', environment: {}, systemPrompt: 'Bot' }),
      startCoding, cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
    })
    await service.start({ pluginId: 'codex', projectId: 'project', cwd: '/project', prompt: 'task', role, model, resume })
    expect(startCoding).toHaveBeenCalledWith(
      'codex', '/project', expect.any(String), undefined, expected, resume, expect.any(Function),
      role ? {} : undefined, '/bin/codex', undefined, role,
    )
  })

  it('reserves capacity atomically across concurrent asynchronous starts', async () => {
    let releaseAuthorization!: () => void
    const authorization = new Promise<void>((resolve) => { releaseAuthorization = resolve })
    let sessions = 0
    const capacityController = new AdaptiveCapacityController({
      getConfiguredLimit: () => 1,
      getAutomatic: () => false,
      readResources: () => ({
        parallelism: 8, cpuUtilization: 0.2,
        totalMemoryBytes: 16 * 1024 ** 3, freeMemoryBytes: 8 * 1024 ** 3,
      }),
    })
    const startCoding = vi.fn(async () => runningSession('session-' + ++sessions))
    const service = new HeadlessService({
      capacityController,
      authorize: async (_project, cwd) => { if (cwd === '/one') await authorization; return cwd },
      requireReady: async () => '/bin/claude',
      startCoding,
      cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
    })
    const first = service.start({ pluginId: 'claude', projectId: 'one', cwd: '/one', prompt: 'one' })
    const second = service.start({ pluginId: 'claude', projectId: 'two', cwd: '/two', prompt: 'two' })
    await vi.waitFor(() => expect(capacityController.stats()).toMatchObject({ activeCount: 1, pendingCount: 1 }))
    expect(startCoding).not.toHaveBeenCalled()
    releaseAuthorization()
    await first
    expect(startCoding).toHaveBeenCalledTimes(1)
    service.onCodingSession({ ...runningSession('session-1'), status: 'idle', revision: 2 })
    await second
    expect(startCoding).toHaveBeenCalledTimes(2)
    service.onCodingSession({ ...runningSession('session-2'), status: 'idle', revision: 2 })
    expect(capacityController.stats()).toMatchObject({ activeCount: 0, pendingCount: 0 })
    capacityController.close()
  })

  it('releases failed starts and yields a Bot slot while its worker runs', async () => {
    const capacityController = new AdaptiveCapacityController({
      getConfiguredLimit: () => 1,
      getAutomatic: () => false,
      readResources: () => ({
        parallelism: 8, cpuUtilization: 0.2,
        totalMemoryBytes: 16 * 1024 ** 3, freeMemoryBytes: 8 * 1024 ** 3,
      }),
    })
    let sessions = 0
    const service = new HeadlessService({
      capacityController,
      authorize: async (_project, cwd) => cwd,
      requireReady: async (plugin) => {
        if (plugin === 'pi') throw new Error('missing')
        return '/bin/claude'
      },
      startCoding: async () => runningSession('session-' + ++sessions),
      cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
      prepareBot: async () => ({ id: 'bot', environment: {}, systemPrompt: 'Bot' }),
    })
    await expect(service.start({ pluginId: 'pi', projectId: 'failed', cwd: '/failed', prompt: 'fail' })).rejects.toThrow('missing')
    expect(capacityController.stats().activeCount).toBe(0)
    const root = await service.start({ pluginId: 'claude', projectId: 'root', cwd: '/root', prompt: 'root', role: 'bot' })
    const workerPromise = service.start({ pluginId: 'claude', projectId: 'worker', cwd: '/worker', prompt: 'worker' })
    await service.withYieldedCapacity(root.id, async () => {
      const worker = await workerPromise
      expect(worker.projectId).toBe('worker')
      service.onCodingSession({ ...runningSession('session-2'), status: 'idle', revision: 2 })
    })
    expect(capacityController.stats()).toMatchObject({ activeCount: 1, pendingCount: 0 })
    service.onCodingSession({ ...runningSession('session-1'), status: 'idle', revision: 2 })
    expect(capacityController.stats().activeCount).toBe(0)
    capacityController.close()
  })

  it('cancels after admission while authorization is in flight without launching or leaking capacity', async () => {
    let releaseAuthorization!: () => void
    const authorization = new Promise<void>((resolve) => { releaseAuthorization = resolve })
    const capacityController = new AdaptiveCapacityController({
      getConfiguredLimit: () => 1,
      getAutomatic: () => false,
      readResources: () => ({
        parallelism: 8, cpuUtilization: 0.2,
        totalMemoryBytes: 16 * 1024 ** 3, freeMemoryBytes: 8 * 1024 ** 3,
      }),
    })
    const startCoding = vi.fn(async () => runningSession())
    const prepareBot = vi.fn(async () => ({ id: 'bot', environment: {}, systemPrompt: 'Bot' }))
    const service = new HeadlessService({
      capacityController,
      authorize: async () => { await authorization; return '/project' },
      requireReady: async () => '/bin/claude',
      startCoding,
      cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(), prepareBot,
    })
    const controller = new AbortController()
    const start = service.start({
      pluginId: 'claude', projectId: 'project', cwd: '/project', prompt: 'task', role: 'bot',
    }, undefined, controller.signal)
    await vi.waitFor(() => expect(capacityController.stats().activeCount).toBe(1))
    controller.abort()
    releaseAuthorization()
    await expect(start).rejects.toMatchObject({ name: 'AbortError' })
    expect(prepareBot).not.toHaveBeenCalled()
    expect(startCoding).not.toHaveBeenCalled()
    expect(capacityController.stats()).toMatchObject({ activeCount: 0, pendingCount: 0 })
    capacityController.close()
  })

  it.each([
    ['managed', '请把当前工作树改成基于 release/next 分支重新创建', 'AIO_REPLACE_WORKTREE release/next', true],
    ['managed', '为什么使用 release 分支？', '这里是原因。', false],
    ['managed', '不要切换到 release', '我会保留当前工作树。', false],
    ['managed', '解释下面的示例', '例如 AIO_REPLACE_WORKTREE release', false],
    ['optional', '修改项目文件', 'AIO_REQUEST_WORKTREE', true],
    ['optional', '分析项目', '不需要修改文件。', false],
  ] as const)('forwards only a standalone Bot workspace decision for %s: %s', async (worktreeMode, prompt, answer, accepted) => {
    const service = new HeadlessService({
      authorize: async (_project, cwd) => cwd,
      requireReady: async () => '/bin/claude',
      startCoding: async (_plugin, _cwd, input, _images, _model, _resume, _admit, _env, _exe, _effort, _role, final) => {
        expect(input).toContain(worktreeMode === 'managed' ? 'AIO_REPLACE_WORKTREE' : 'AIO_REQUEST_WORKTREE')
        expect(input).toContain(prompt)
        final?.(answer, 'native')
        return runningSession()
      },
      cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
      prepareBot: async () => ({ id: 'bot', environment: {}, systemPrompt: 'Bot' }),
    })
    const job = await service.start({ pluginId: 'claude', projectId: 'project-1', cwd: '/project', role: 'bot', worktreeMode, prompt })
    service.onCodingSession({ ...runningSession(), status: 'idle', revision: 2 })
    expect(service.get(job.id)?.worktreeRequest).toBe(accepted ? answer : undefined)
  })

  it('publishes a live dispatch summary and retains it through Bot completion', async () => {
    const publish = vi.fn()
    let summarize: ((summary: BotDispatchSummary) => void) | undefined
    const startCoding = vi.fn(async () => runningSession())
    const service = new HeadlessService({
      authorize: async (_project, cwd) => cwd,
      requireReady: async () => '/bin/claude',
      startCoding,
      cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish,
      prepareBot: async (_cwd, _project, _conversation, _input, dispatchSummary) => {
        summarize = dispatchSummary
        return { id: 'bot-id', environment: {}, systemPrompt: 'Bot' }
      },
    })
    const job = await service.start({ pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'task', role: 'bot' }, 'parent-project')
    expect(service.listActive()).toEqual([expect.objectContaining({ id: job.id, ownerProjectId: 'parent-project' })])
    expect(startCoding).toHaveBeenCalledWith(
      'claude', '/project', 'Bot\n\nUser task:\ntask', undefined, undefined, undefined, expect.any(Function), {}, '/bin/claude', undefined, 'bot',
    )
    const summary = { id: 'plan-a', assignments: [{ task: 'review', agent: 'codex', model: 'check' }] } satisfies BotDispatchSummary
    summarize?.(summary)
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
      id: job.id, ownerProjectId: 'parent-project', status: 'running', text: '', dispatchSummaries: [summary],
    }))
    service.onCodingSession({ ...runningSession(), status: 'idle', revision: 2 })
    summarize?.({ ...summary, id: 'late-plan' })
    expect(service.get(job.id)).toMatchObject({ ownerProjectId: 'parent-project', status: 'idle', dispatchSummaries: [summary] })
  })

  it('cancels only the running jobs of a closing worktree project', async () => {
    const cancelCoding = vi.fn(() => true)
    const service = new HeadlessService({
      authorize: async (_project, cwd) => cwd,
      requireReady: async () => '/bin/claude',
      startCoding: async (_plugin, cwd) => runningSession(cwd === '/one' ? 'session-1' : 'session-2'),
      cancelCoding,
      startOmp: vi.fn(),
      cancelOmp: vi.fn(),
      publish: vi.fn(),
    })
    await service.start({ pluginId: 'claude', projectId: 'one', cwd: '/one', prompt: 'first' })
    await service.start({ pluginId: 'claude', projectId: 'two', cwd: '/two', prompt: 'second' })

    expect(service.runningJob('one')).toMatchObject({ projectId: 'one', status: 'running', pluginId: 'claude' })
    expect(service.runningJob('two')?.projectId).toBe('two')
    expect(service.runningJob('missing')).toBeUndefined()
    expect(await service.cancelProject('one')).toBe(true)
    expect(cancelCoding).toHaveBeenCalledExactlyOnceWith('session-1')
    service.onCodingSession({ ...runningSession('session-1'), status: 'cancelled', revision: 2 })
    expect(service.isProjectRunning('one')).toBe(false)
    expect(service.isProjectRunning('two')).toBe(true)
    expect(service.runningJob('one')).toBeUndefined()
    expect(service.runningJob('two')?.projectId).toBe('two')
  })

  it('reports running jobs as active and releases them on completion', async () => {
    let sessions = 0
    const service = new HeadlessService({
      authorize: async (_project, cwd) => cwd,
      requireReady: async () => '/bin/claude',
      startCoding: async () => runningSession(`session-${++sessions}`),
      cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
    })
    const first = await service.start({ pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'first' })
    const second = await service.start({ pluginId: 'claude', projectId: 'project-2', cwd: '/project', prompt: 'second' })
    expect(service.listActive('project-1')).toEqual([
      expect.objectContaining({ id: first.id, projectId: 'project-1', status: 'running' }),
    ])
    expect(service.listActive().map((job) => job.id)).toEqual([first.id, second.id])
    service.onCodingSession({ ...runningSession('session-1'), status: 'idle', revision: 2 })
    expect(service.listActive().map((job) => job.id)).toEqual([second.id])
  })

  it('pages lightweight running metadata without transcript or activity payloads', async () => {
    let sessions = 0
    const service = new HeadlessService({
      capacityController: new AdaptiveCapacityController({
        getConfiguredLimit: () => 200,
        getAutomatic: () => false,
        baseline: 200,
        readMemory: () => ({ totalMemoryBytes: 64 * 1024 ** 3, freeMemoryBytes: 48 * 1024 ** 3 }),
        readResources: () => ({ parallelism: 32, cpuUtilization: 0, totalMemoryBytes: 64 * 1024 ** 3, freeMemoryBytes: 48 * 1024 ** 3 }),
      }),
      authorize: async (_project, cwd) => cwd,
      requireReady: async () => '/bin/claude',
      startCoding: async () => ({
        ...runningSession('page-' + ++sessions),
        messages: [
          { role: 'user', text: 'task' },
          { role: 'assistant', text: 'large transcript', activities: [{ id: 'tool', kind: 'tool', name: 'read', status: 'running' }] },
        ],
      }),
      cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
    })
    await Promise.all(Array.from({ length: 130 }, (_, index) => service.start({
      pluginId: 'claude',
      projectId: 'page-project-' + index,
      cwd: '/project',
      prompt: 'task',
    })))
    const first = service.listRunningSummaries()
    expect(first.jobs).toHaveLength(128)
    expect(first.next).toBe(first.jobs.at(-1)?.id)
    expect(first.jobs.every((job) => job.text === '' && !job.tools && !job.activities)).toBe(true)
    const second = service.listRunningSummaries(first.next)
    expect(second.jobs).toHaveLength(2)
    expect(second.next).toBeUndefined()
  })

  it('gives an ordinary headless turn a follow-up inbox and accepts its decisions', async () => {
    let inputHandled: ((id: string) => void) | undefined
    let prompt = ''
    let environment: NodeJS.ProcessEnv | undefined
    let role: 'bot' | undefined
    const closeBot = vi.fn(async () => undefined)
    const offerBotInput = vi.fn(() => true)
    const service = new HeadlessService({
      authorize: async (_project, cwd) => cwd,
      requireReady: async () => '/bin/claude',
      startCoding: async (_plugin, _cwd, value, _images, _model, _resume, _admitted, inboxEnvironment, _executable, _effort, inboxRole) => {
        prompt = value
        environment = inboxEnvironment
        role = inboxRole
        return runningSession()
      },
      cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
      prepareFollowUp: async (_cwd, _project, _conversation, handled) => {
        inputHandled = handled
        return { id: 'follow-up-inbox', environment: { AIO_BOT_CLI: 'cli' }, systemPrompt: 'Follow-up rules' }
      },
      offerBotInput, closeBot,
    })
    const job = await service.start({ pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'task' })
    expect(prompt).toBe('Follow-up rules\n\nUser task:\ntask')
    expect(environment).toEqual({ AIO_BOT_CLI: 'cli' })
    expect(role).toBeUndefined()
    expect(service.offerBotInput(job.id, 'input-1', 'more context')).toBe(true)
    expect(offerBotInput).toHaveBeenCalledWith('follow-up-inbox', 'input-1', 'more context')
    inputHandled?.('input-1')
    expect(service.get(job.id).handledInputIds).toEqual(['input-1'])
    service.onCodingSession({ ...runningSession(), status: 'idle', revision: 2 })
    expect(service.get(job.id).status).toBe('completed')
    expect(closeBot).toHaveBeenCalledWith('follow-up-inbox')
  })

  it('gives an ordinary OMP turn its follow-up inbox and closes it on completion', async () => {
    const runtime = { runtimeId: 'omp-follow-up', harness: 'omp', cwd: '/project', isStreaming: true } as const
    let settle!: (value: { outcome: { kind: 'success'; runtime: RuntimeInfo; subagentTraces: [] }; text: string }) => void
    const done = new Promise<{ outcome: { kind: 'success'; runtime: RuntimeInfo; subagentTraces: [] }; text: string }>((resolve) => { settle = resolve })
    let prompt = ''
    let environment: NodeJS.ProcessEnv | undefined
    let inputHandled: ((id: string) => void) | undefined
    const closeBot = vi.fn(async () => undefined)
    const offerBotInput = vi.fn(() => true)
    const service = new HeadlessService({
      authorize: async (_project, cwd) => cwd,
      requireReady: async () => '/bin/omp',
      startCoding: vi.fn(),
      cancelCoding: vi.fn(),
      startOmp: async (_cwd, value, _images, _model, _resume, inboxEnvironment, ready) => {
        prompt = value
        environment = inboxEnvironment
        ready?.(runtime)
        return { runtime, done }
      },
      cancelOmp: vi.fn(),
      publish: vi.fn(),
      prepareFollowUp: async (_cwd, _project, _conversation, handled) => {
        inputHandled = handled
        return { id: 'omp-follow-up-inbox', environment: { AIO_BOT_CLI: 'cli' }, systemPrompt: 'Follow-up rules' }
      },
      offerBotInput, closeBot,
    })
    const job = await service.start({ pluginId: 'omp', projectId: 'project-1', cwd: '/project', prompt: 'task' })
    expect(prompt).toBe('Follow-up rules\n\nUser task:\ntask')
    expect(environment).toEqual({ AIO_BOT_CLI: 'cli' })
    expect(service.offerBotInput(job.id, 'input-1', 'more context')).toBe(true)
    expect(offerBotInput).toHaveBeenCalledWith('omp-follow-up-inbox', 'input-1', 'more context')
    inputHandled?.('input-1')
    expect(service.get(job.id).handledInputIds).toEqual(['input-1'])
    settle({ outcome: { kind: 'success', runtime: { ...runtime, isStreaming: false }, subagentTraces: [] }, text: 'done' })
    await vi.waitFor(() => expect(service.get(job.id).status).toBe('completed'))
    expect(closeBot).toHaveBeenCalledWith('omp-follow-up-inbox')
  })

  it('runs an ordinary headless turn when its follow-up inbox is unavailable', async () => {
    let prompt = ''
    let environment: NodeJS.ProcessEnv | undefined
    let role: 'bot' | undefined
    const closeBot = vi.fn(async () => undefined)
    const diagnostic = vi.fn()
    const service = new HeadlessService({
      authorize: async (_project, cwd) => cwd,
      requireReady: async () => '/bin/claude',
      startCoding: async (_plugin, _cwd, value, _images, _model, _resume, _admitted, inboxEnvironment, _executable, _effort, inboxRole) => {
        prompt = value
        environment = inboxEnvironment
        role = inboxRole
        return runningSession()
      },
      cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
      prepareFollowUp: async () => { throw new Error('Bot control is unavailable') },
      offerBotInput: vi.fn(() => true), closeBot, diagnostic,
    })
    const job = await service.start({ pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'task' })
    expect(prompt).toBe('task')
    expect(environment).toBeUndefined()
    expect(role).toBeUndefined()
    expect(service.offerBotInput(job.id, 'input-1', 'more context')).toBe(false)
    expect(closeBot).not.toHaveBeenCalled()
    expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('follow-up inbox unavailable'))
  })

  it('starts an ordinary turn when follow-up inbox preparation times out', async () => {
    let prompt = ''
    const closeBot = vi.fn(async () => undefined)
    const diagnostic = vi.fn()
    const service = new HeadlessService({
      authorize: async (_project, cwd) => cwd,
      requireReady: async () => '/bin/claude',
      startCoding: async (_plugin, _cwd, value) => {
        prompt = value
        return runningSession()
      },
      cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
      followUpInboxTimeoutMs: 5,
      prepareFollowUp: () => new Promise((resolve) => {
        setTimeout(() => resolve({ id: 'late-inbox', environment: { AIO_BOT_CLI: 'cli' }, systemPrompt: 'Late rules' }), 30)
      }),
      closeBot, diagnostic,
    })
    await service.start({ pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'task' })
    expect(prompt).toBe('task')
    expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('follow-up inbox timed out'))
    await vi.waitFor(() => expect(closeBot).toHaveBeenCalledWith('late-inbox'))
  })

  it('does not fail a turn when the diagnostic sink throws', async () => {
    const service = new HeadlessService({
      authorize: async (_project, cwd) => cwd,
      requireReady: async () => '/bin/claude',
      startCoding: async () => runningSession(),
      cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
      prepareFollowUp: async () => { throw new Error('Bot control is unavailable') },
      diagnostic: () => { throw new Error('diagnostic failed') },
    })
    await expect(service.start({ pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'task' }))
      .resolves.toMatchObject({ pluginId: 'claude', status: 'running' })
  })

  it('takes the execution transport from each independent plugin adapter', () => {
    expect(codingCliAdapter('omp').headless).toEqual({ transport: 'omp-rpc' })
    expect(codingCliAdapter('claude').headless).toMatchObject({ transport: 'coding-service', provider: 'claude' })
    expect(codingCliAdapter('codex').headless).toMatchObject({ transport: 'coding-service', provider: 'codex' })
  })

  it('passes the selected reasoning effort to Codex and rejects it for other providers', async () => {
    const startCoding = vi.fn(async (): Promise<CodingSession> => ({ ...runningSession(), provider: 'codex' }))
    const service = new HeadlessService({
      authorize: async (_project, cwd) => cwd,
      requireReady: async () => '/bin/codex',
      startCoding,
      cancelCoding: vi.fn(),
      startOmp: vi.fn(),
      cancelOmp: vi.fn(),
      publish: vi.fn(),
    })
    const request = { projectId: 'project-1', cwd: '/project', prompt: 'task', model: 'codex-b', codexReasoningEffort: 'high' }
    await expect(service.start({ ...request, pluginId: 'codex' })).resolves.toMatchObject({ pluginId: 'codex' })
    expect(startCoding).toHaveBeenCalledWith('codex', '/project', 'task', undefined, 'codex-b', undefined, expect.any(Function), undefined, '/bin/codex', 'high', undefined)
    await expect(service.start({ ...request, pluginId: 'claude' })).rejects.toThrow('Invalid Codex reasoning effort')
  })

  it('queues beyond a configurable active-task limit and admits after completion', async () => {
    let sessions = 0
    const service = new HeadlessService({
      maxActiveJobs: 1,
      authorize: async (_project, cwd) => cwd,
      requireReady: async () => '/bin/claude',
      startCoding: async () => runningSession('limited-' + ++sessions),
      cancelCoding: vi.fn(),
      startOmp: vi.fn(),
      cancelOmp: vi.fn(),
      publish: vi.fn(),
    })
    await service.start({ pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'first' })
    let secondStarted = false
    const second = service.start({ pluginId: 'claude', projectId: 'project-2', cwd: '/project', prompt: 'second' })
      .then((job) => { secondStarted = true; return job })
    await Promise.resolve()
    expect(secondStarted).toBe(false)
    service.onCodingSession({ ...runningSession('limited-1'), status: 'idle', revision: 2 })
    await expect(second).resolves.toMatchObject({ projectId: 'project-2', status: 'running' })
  })

  it('delivers ordinary OMP progress before the first reply and the startup receipt', async () => {
    const runtime = { runtimeId: 'fast-omp', harness: 'omp', cwd: '/project', isStreaming: true } as const
    const done = new Promise<never>(() => {})
    const publish = vi.fn()
    const service = new HeadlessService({
      authorize: async (_project, cwd) => cwd,
      requireReady: async () => '/bin/omp',
      startCoding: vi.fn(),
      cancelCoding: vi.fn(),
      startOmp: async (_cwd, _prompt, _images, _model, _resume, _environment, ready) => {
        ready?.(runtime)
        service.onPluginTextUpdate(runtime.runtimeId, { kind: 'tool', tool: { id: 'read-1', name: 'read', status: 'running' } })
        service.onPluginTextUpdate(runtime.runtimeId, { kind: 'append', text: 'First visible words' })
        service.onPluginTextUpdate(runtime.runtimeId, { kind: 'complete', text: 'First visible words' })
        service.onPluginTextUpdate(runtime.runtimeId, { kind: 'tool', tool: { id: 'read-2', name: 'read', status: 'running' } })
        service.onPluginTextUpdate(runtime.runtimeId, { kind: 'append', text: 'More text' })
        service.onPluginTextUpdate(runtime.runtimeId, { kind: 'complete', text: 'More text' })
        return { runtime, done }
      },
      cancelOmp: vi.fn(),
      publish,
    })
    await expect(service.start({ pluginId: 'omp', projectId: 'project-1', cwd: '/project', prompt: 'task' }))
      .resolves.toMatchObject({ status: 'running', text: 'First visible words\n\nMore text', tools: [
        { id: 'read-1', name: 'read', status: 'running' },
        { id: 'read-2', name: 'read', status: 'running', textOffset: 'First visible words'.length },
      ] })
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ text: '', tools: [{ id: 'read-1', name: 'read', status: 'running' }] }))
  })

  it('scopes starts to the selected project and publishes a resumable completed job', async () => {
    const events: HeadlessJob[] = []
    const authorize = vi.fn(async (projectId: string, cwd: string) => {
      if (projectId !== 'project-1' || cwd !== '/project') throw new Error('outside project')
      return cwd
    })
    const startCoding = vi.fn(async () => runningSession())
    const service = new HeadlessService({
      authorize,
      requireReady: vi.fn(async () => '/bin/claude'),
      startCoding,
      cancelCoding: vi.fn(() => true),
      startOmp: vi.fn(),
      cancelOmp: vi.fn(),
      publish: (job) => events.push(job),
    })

    await expect(service.start({ pluginId: 'claude', projectId: 'other', cwd: '/project', prompt: 'task' }))
      .rejects.toThrow('outside project')
    const job = await service.start({ pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'task' })
    expect(job).toMatchObject({ pluginId: 'claude', status: 'running', resume: 'coding-session' })
    expect(startCoding).toHaveBeenCalledWith('claude', '/project', 'task', undefined, undefined, undefined, expect.any(Function), undefined, '/bin/claude', undefined, undefined)

    service.onCodingDelta({
      id: 'coding-session', provider: 'claude', cwd: '/project', revision: 2,
      messageIndex: 1, offset: 0, chunk: 'partial',
    })
    expect(service.get(job.id).text).toBe('partial')
    service.onCodingSession({
      ...runningSession(), status: 'idle', revision: 3,
      messages: [{ role: 'user', text: 'task' }, { role: 'assistant', text: 'complete' }],
    })
    expect(service.get(job.id)).toMatchObject({ status: 'completed', text: 'complete', resume: 'coding-session' })
    expect(events.at(-1)).toMatchObject({ status: 'completed', text: 'complete' })
  })

  it('keeps the latest live output and continues accepting absolute coding offsets after truncation', async () => {
    const service = new HeadlessService({
      authorize: async (_projectId, cwd) => cwd,
      requireReady: async () => '/bin/claude',
      startCoding: async () => runningSession(),
      cancelCoding: vi.fn(),
      startOmp: vi.fn(),
      cancelOmp: vi.fn(),
      publish: vi.fn(),
    })
    const job = await service.start({ pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'task' })
    const first = 'a'.repeat(4 * 1024 * 1024)
    service.onCodingDelta({
      id: 'coding-session', provider: 'claude', cwd: '/project', revision: 2,
      messageIndex: 1, offset: 0, chunk: first,
    })
    service.onCodingDelta({
      id: 'coding-session', provider: 'claude', cwd: '/project', revision: 3,
      messageIndex: 1, offset: first.length, chunk: 'latest',
    })
    expect(service.get(job.id)).toMatchObject({
      text: `${'a'.repeat(4 * 1024 * 1024 - 'latest'.length)}latest`,
      textStartOffset: 'latest'.length,
    })
    const unicode = '界'.repeat(Math.floor(first.length / 3))
    service.onCodingSession({ ...runningSession(), revision: 4, messages: [{ role: 'assistant', text: unicode }] })
    expect(service.get(job.id).text).toBe(unicode)
    service.onCodingDelta({
      id: 'coding-session', provider: 'claude', cwd: '/project', revision: 5,
      messageIndex: 0, offset: unicode.length, chunk: 'ab',
    })
    expect(service.get(job.id)).toMatchObject({ text: `${unicode.slice(1)}ab`, textStartOffset: 1 })
  })

  it('shifts UTF-16 activity offsets across repeated UTF-8 evictions and flushes before cancellation', async () => {
    const events: HeadlessJob[] = []
    const service = new HeadlessService({
      authorize: async (_, cwd) => cwd, requireReady: async () => '/bin/claude',
      startCoding: async () => runningSession(), cancelCoding: vi.fn(),
      startOmp: vi.fn(), cancelOmp: vi.fn(), publish: (job) => events.push(job),
    })
    const job = await service.start({ pluginId: 'claude', projectId: 'p', cwd: '/project', prompt: 'task' })
    const initial = `🚀界é${'a'.repeat(4 * 1024 * 1024 - 9)}`
    service.onCodingSession({ ...runningSession(), revision: 2, messages: [{
      role: 'assistant', text: initial,
      activities: [{ id: 'r', kind: 'reasoning', status: 'completed', text: 'ok', textOffset: 5 }],
    }] })
    const before = events.at(-1)
    const base = { id: 'coding-session', provider: 'claude' as const, cwd: '/project', messageIndex: 0 }
    let offset = initial.length
    for (const [index, chunk] of ['x', '界', '🚀', 'é'].entries()) {
      service.onCodingDelta({ ...base, offset, chunk, revision: 3 + index })
      offset += chunk.length
    }
    service.onCodingDelta({ ...base, offset: offset - 1, chunk: 'duplicate', revision: 7 })
    service.onCodingSession({ ...runningSession(), revision: 8, status: 'cancelled',
      messages: [{ role: 'assistant', text: 'replacement' }] })
    expect(before?.activities?.[0].textOffset).toBe(5)
    expect(events.at(-2)).toMatchObject({
      status: 'running', textStartOffset: 5, text: `${initial.slice(5)}x界🚀é`, activities: [{ textOffset: 0 }],
    })
    expect(service.get(job.id)).toMatchObject({ status: 'cancelled', text: 'replacement', textStartOffset: undefined })
  })

  it('keeps oversized tails valid and rebases new activities after eviction', async () => {
    const published: HeadlessJob[] = []
    const service = new HeadlessService({
      authorize: async (_, cwd) => cwd, requireReady: async () => '/bin/claude',
      startCoding: async () => runningSession(), cancelCoding: vi.fn(),
      startOmp: vi.fn(), cancelOmp: vi.fn(), publish: (job) => { published.push(job) },
    })
    const job = await service.start({ pluginId: 'claude', projectId: 'p', cwd: '/project', prompt: 'task' })
    const first = 'a'.repeat(4 * 1024 * 1024 + 2) + '\ud83d'
    const base = { id: 'coding-session', provider: 'claude' as const, cwd: '/project', messageIndex: 1 }
    service.onCodingDelta({ ...base, offset: 0, chunk: first, revision: 2 })
    for (const frame of [published.at(-1), service.get(job.id)]) {
      expect(frame?.textStartOffset).toBe(5)
      expect(frame?.text).not.toMatch(/[\ud800-\udfff]/u)
    }
    service.onCodingActivity({ ...base, revision: 3, updates: [8, 2].map((textOffset) => ({
      type: 'upsert', activity: { id: String(textOffset), kind: 'reasoning', status: 'running', text: '\ud83d', textOffset },
    })) })
    expect(published.at(-1)?.activities?.map((a) => a.textOffset)).toEqual([3, 0])
    expect(JSON.stringify(service.get(job.id))).not.toContain('\\ud83d')
    service.onCodingDelta({ ...base, offset: first.length, chunk: '\ude80', revision: 4 })
    const result = service.get(job.id)
    expect(result.text.endsWith('\ud83d\ude80')).toBe(true)
    expect(result.textStartOffset).toBe(6)
    expect(result.activities?.map((a) => a.textOffset)).toEqual([2, 0])
  })

  it('counts a surrogate pair split across deltas once before evicting the next code point', async () => {
    const service = new HeadlessService({
      authorize: async (_, cwd) => cwd, requireReady: async () => '/bin/claude',
      startCoding: async () => runningSession(), cancelCoding: vi.fn(),
      startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
    })
    const job = await service.start({ pluginId: 'claude', projectId: 'p', cwd: '/project', prompt: 'task' })
    const first = `${'a'.repeat(4 * 1024 * 1024 - 4)}\ud83d`
    const base = { id: 'coding-session', provider: 'claude' as const, cwd: '/project', messageIndex: 1 }
    service.onCodingDelta({ ...base, offset: 0, chunk: first, revision: 2 })
    expect(/[\ud800-\udfff]/u.test(service.get(job.id).text)).toBe(false)
    service.onCodingDelta({ ...base, offset: first.length, chunk: '\ude80', revision: 3 })
    expect(service.get(job.id).textStartOffset).toBeUndefined()
    service.onCodingDelta({ ...base, offset: first.length + 1, chunk: '!', revision: 4 })
    expect(service.get(job.id)).toMatchObject({ textStartOffset: 1, text: `${first.slice(1)}\ude80!` })
  })

  it('validates image payloads and forwards them to the selected coding provider', async () => {
    const startCoding = vi.fn(async () => runningSession())
    const service = new HeadlessService({
      authorize: async (_project, cwd) => cwd,
      requireReady: async () => '/bin/claude',
      startCoding,
      cancelCoding: vi.fn(),
      startOmp: vi.fn(),
      cancelOmp: vi.fn(),
      publish: vi.fn(),
    })
    const images = [{ type: 'image' as const, mimeType: 'image/png', data: 'iVBORw0KGgo=' }]
    await service.start({ pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'inspect', images })
    expect(startCoding).toHaveBeenCalledWith(
      'claude', '/project', 'inspect', images, undefined, undefined, expect.any(Function), undefined, '/bin/claude', undefined, undefined,
    )
    await expect(service.start({
      pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'bad',
      images: [{ type: 'image', mimeType: 'image/jpeg', data: 'iVBORw0KGgo=' }],
    })).rejects.toThrow('does not match')
    const oversized = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(1_350_001)]).toString('base64')
    await expect(service.start({
      pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'too large',
      images: [{ type: 'image', mimeType: 'image/png', data: oversized }],
    })).rejects.toThrow('must not exceed')
  })

  it('forwards reasoning and command activity to the running job', async () => {
    const service = new HeadlessService({
      authorize: async (_projectId, cwd) => cwd,
      requireReady: async () => '/bin/codex',
      startCoding: async () => ({ ...runningSession(), provider: 'codex' }),
      cancelCoding: vi.fn(),
      startOmp: vi.fn(),
      cancelOmp: vi.fn(),
      publish: vi.fn(),
    })
    const job = await service.start({ pluginId: 'codex', projectId: 'project-1', cwd: '/project', prompt: 'task' })
    service.onCodingActivity({
      id: 'coding-session', provider: 'codex', cwd: '/project', revision: 2, messageIndex: 1,
      updates: [
        { type: 'reasoning-delta', id: 'reason-1', delta: 'checking files' },
        { type: 'upsert', activity: { id: 'command-1', kind: 'command', command: 'npm test', output: '', status: 'running' } },
        { type: 'command-output', id: 'command-1', delta: 'PASS' },
      ],
    })
    expect(service.get(job.id).activities).toEqual([
      { id: 'reason-1', kind: 'reasoning', text: 'checking files', status: 'running' },
      { id: 'command-1', kind: 'command', command: 'npm test', output: 'PASS', status: 'running' },
    ])
  })

  it('passes a provider resume token and cancels only the active job', async () => {
    const cancelCoding = vi.fn(() => true)
    const steerCoding = vi.fn(async () => true)
    const service = new HeadlessService({
      authorize: async (_projectId, cwd) => cwd,
      requireReady: async () => '/bin/codex',
      startCoding: async () => ({ ...runningSession('existing-session'), provider: 'codex' }),
      cancelCoding,
      steerCoding,
      startOmp: vi.fn(),
      cancelOmp: vi.fn(),
      publish: vi.fn(),
    })
    const job = await service.start({
      pluginId: 'codex', projectId: 'project-1', cwd: '/project', prompt: 'continue', resume: 'existing-session',
    })
    expect(await service.steer(job.id, '  additional context  ')).toBe(true)
    expect(steerCoding).toHaveBeenCalledExactlyOnceWith('existing-session', 'additional context')
    expect(cancelCoding).not.toHaveBeenCalled()
    expect(await service.cancel(job.id)).toBe(true)
    expect(cancelCoding).toHaveBeenCalledWith('existing-session')
    service.onCodingSession({ ...runningSession('existing-session'), provider: 'codex', status: 'cancelled', revision: 2 })
    expect(service.get(job.id).status).toBe('cancelled')
    expect(await service.cancel(job.id)).toBe(false)
    expect(await service.steer(job.id, 'too late')).toBe(false)
  })

  it('keeps a coding completion that settles before start returns', async () => {
    const completed = {
      ...runningSession('fast-session'), status: 'idle' as const, revision: 2,
      messages: [{ role: 'user' as const, text: 'task' }, { role: 'assistant' as const, text: 'fast answer' }],
    }
    const service = new HeadlessService({
      authorize: async (_projectId, cwd) => cwd,
      requireReady: async () => '/bin/claude',
      startCoding: async () => completed,
      cancelCoding: vi.fn(),
      startOmp: vi.fn(),
      cancelOmp: vi.fn(),
      publish: vi.fn(),
    })
    const job = await service.start({ pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'task' })
    expect(job).toMatchObject({ status: 'completed', text: 'fast answer', resume: 'fast-session' })
  })

  it('keeps the trimmed OMP prefix and tool position when a streamed message is replaced', async () => {
    const runtime: RuntimeInfo = {
      runtimeId: 'omp-runtime', harness: 'omp', cwd: '/project', sessionFile: '/sessions/one.jsonl', isStreaming: true,
    }
    const service = new HeadlessService({
      authorize: async (_, cwd) => cwd, requireReady: async () => '/bin/omp',
      startCoding: vi.fn(), cancelCoding: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
      startOmp: async () => ({ runtime, done: new Promise<never>(() => {}) }),
    })
    const job = await service.start({ pluginId: 'omp', projectId: 'p', cwd: '/project', prompt: 'task' })
    const prefix = 'a'.repeat(4 * 1024 * 1024 - 2)
    service.onPluginTextUpdate(runtime.runtimeId, { kind: 'complete', text: prefix })
    service.onPluginTextUpdate(runtime.runtimeId, { kind: 'tool', tool: { id: 't', name: 'read', status: 'running' } })
    const before = service.get(job.id)
    service.onPluginTextUpdate(runtime.runtimeId, { kind: 'append', text: '🚀' })
    service.onPluginTextUpdate(runtime.runtimeId, { kind: 'complete', text: 'é' })
    expect(before.tools?.[0].textOffset).toBe(prefix.length)
    expect(service.get(job.id)).toMatchObject({
      text: `${prefix.slice(4)}\n\né`, textStartOffset: 4, tools: [{ textOffset: prefix.length - 4 }],
    })
  })

  it('tracks OMP completion text, session file, and cancellation', async () => {
    let settle!: (value: { outcome: { kind: 'success'; runtime: RuntimeInfo; subagentTraces: [] }; text: string }) => void
    const runtime: RuntimeInfo = {
      runtimeId: 'omp-runtime', harness: 'omp', cwd: '/project', sessionFile: '/sessions/one.jsonl', isStreaming: true,
    }
    const done = new Promise<Parameters<typeof settle>[0]>((resolve) => { settle = resolve })
    const cancelOmp = vi.fn(async () => true)
    const service = new HeadlessService({
      authorize: async (_projectId, cwd) => cwd,
      requireReady: async () => '/bin/omp',
      startCoding: vi.fn(),
      cancelCoding: vi.fn(),
      startOmp: async () => ({ runtime, done }),
      cancelOmp,
      publish: vi.fn(),
    })
    const job = await service.start({ pluginId: 'omp', projectId: 'project-1', cwd: '/project', prompt: 'task' })
    expect(job.resume).toBe('/sessions/one.jsonl')
    service.onPluginTextUpdate('omp-runtime', { kind: 'append', text: 'live answer' })
    expect(service.get(job.id).text).toBe('live answer')
    expect(await service.cancel(job.id)).toBe(true)
    expect(cancelOmp).toHaveBeenCalledWith('omp-runtime')
    settle({ outcome: { kind: 'success', runtime: { ...runtime, isStreaming: false }, subagentTraces: [] }, text: '' })
    await vi.waitFor(() => expect(service.get(job.id)).toMatchObject({ status: 'completed', text: 'live answer' }))
  })

  it('settles a successful OMP Bot turn as idle without declaring its overall task complete', async () => {
    const runtime: RuntimeInfo = {
      runtimeId: 'omp-bot-runtime', harness: 'omp', cwd: '/project', sessionFile: '/sessions/bot.jsonl', isStreaming: true,
    }
    const service = new HeadlessService({
      authorize: async (_projectId, cwd) => cwd,
      requireReady: async () => '/bin/omp',
      startCoding: vi.fn(),
      cancelCoding: vi.fn(),
      startOmp: async () => ({
        runtime,
        done: Promise.resolve({
          outcome: { kind: 'success' as const, runtime: { ...runtime, isStreaming: false }, subagentTraces: [] },
          text: 'progress update',
        }),
      }),
      cancelOmp: vi.fn(),
      prepareBot: vi.fn(async () => ({ id: 'bot-scope', environment: {}, systemPrompt: 'Bot instructions' })),
      closeBot: vi.fn(async () => undefined),
      publish: vi.fn(),
    })
    const job = await service.start({ pluginId: 'omp', projectId: 'project-1', cwd: '/project', prompt: 'task', role: 'bot' })
    await vi.waitFor(() => expect(service.get(job.id)).toMatchObject({
      role: 'bot', status: 'idle', text: 'progress update', resume: '/sessions/bot.jsonl',
    }))
  })

  it('rejects concurrent work against the same native resume identity', async () => {
    let finish!: (session: CodingSession) => void
    let markAdmitted!: () => void
    const first = new Promise<CodingSession>((resolve) => { finish = resolve })
    const admitted = new Promise<void>((resolve) => { markAdmitted = resolve })
    const running = runningSession('shared-session')
    const service = new HeadlessService({
      authorize: async (_projectId, cwd) => cwd,
      requireReady: async () => '/bin/claude',
      startCoding: async (_pluginId, _cwd, _prompt, _images, _model, _resume, onAdmitted) => {
        onAdmitted(running)
        markAdmitted()
        return first
      },
      cancelCoding: vi.fn(),
      startOmp: vi.fn(),
      cancelOmp: vi.fn(),
      publish: vi.fn(),
    })
    const starting = service.start({
      pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'first', resume: 'shared-session',
    })
    await admitted
    await expect(service.start({
      pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'second', resume: 'shared-session',
    })).rejects.toThrow('already running')
    finish(running)
    await starting
  })

  it('forwards supplemental input to a running Claude session', async () => {
    const steerCoding = vi.fn(async () => true)
    const service = new HeadlessService({
      authorize: async (_projectId, cwd) => cwd,
      requireReady: async () => '/bin/claude',
      startCoding: async (_pluginId, _cwd, _prompt, _images, _model, _resume, onAdmitted) => {
        const session = runningSession('claude-session')
        onAdmitted(session)
        return session
      },
      cancelCoding: vi.fn(),
      steerCoding,
      startOmp: vi.fn(),
      cancelOmp: vi.fn(),
      publish: vi.fn(),
    })
    const job = await service.start({ pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'first' })
    await expect(service.steer(job.id, 'more context')).resolves.toBe(true)
    expect(steerCoding).toHaveBeenCalledExactlyOnceWith('claude-session', 'more context')
  })

  it('runs a Bot controller headlessly with scoped credentials and revokes them at completion', async () => {
    const prepareBot = vi.fn(async (_cwd: string, _projectId: string, _conversationId: string) => ({
      id: 'bot-scope',
      environment: { AIO_BOT_CAPABILITY: 'secret', AIO_BOT_API_URL: 'http://127.0.0.1:1' },
      systemPrompt: 'Bot system instructions',
    }))
    const closeBot = vi.fn(async () => undefined)
    const publish = vi.fn()
    const startCoding = vi.fn(async (_pluginId, _cwd, prompt, _images, _model, _resume, onAdmitted, environment) => {
      expect(prompt).toBe('Bot system instructions\n\nUser task:\ncoordinate workers')
      expect(environment).toEqual({ AIO_BOT_CAPABILITY: 'secret', AIO_BOT_API_URL: 'http://127.0.0.1:1' })
      const session = runningSession('bot-session')
      onAdmitted(session)
      return session
    })
    const service = new HeadlessService({
      authorize: async (_projectId, cwd) => cwd,
      requireReady: async () => '/bin/claude',
      startCoding,
      cancelCoding: vi.fn(),
      startOmp: vi.fn(),
      cancelOmp: vi.fn(),
      prepareBot,
      closeBot,
      publish,
    })

    const job = await service.start({
      pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'coordinate workers', role: 'bot', botConversationId: 'conversation-1',
    })
    expect(prepareBot).toHaveBeenCalledOnce()
    const conversationId = prepareBot.mock.calls[0][2]
    expect(conversationId).toMatch(/^[0-9a-f-]{36}$/)
    expect(conversationId).not.toBe('conversation-1')
    expect(job).toMatchObject({
      pluginId: 'claude', role: 'bot', status: 'running', resume: 'bot-session',
      requestedBotConversationId: 'conversation-1',
    })
    expect(job.botConversationId).toBe(conversationId)
    expect(service.listActive('project-1')[0]).toMatchObject({
      requestedBotConversationId: 'conversation-1', botConversationId: conversationId,
    })
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({
      requestedBotConversationId: 'conversation-1', botConversationId: conversationId,
    }))
    expect(JSON.stringify(job)).not.toContain('secret')
    service.onCodingSession({
      ...runningSession('bot-session'), status: 'idle', revision: 2,
      messages: [{ role: 'user', text: 'coordinate workers' }, { role: 'assistant', text: 'done' }],
    })
    await vi.waitFor(() => expect(closeBot).toHaveBeenCalledWith('bot-scope'))
    expect(service.get(job.id)).toMatchObject({ role: 'bot', status: 'idle', text: 'done' })
  })

  it('routes interleaved Bot conversations and agents to their own native sessions exactly once', async () => {
    const prepareBot = vi.fn(async (_cwd: string, _projectId: string, conversationId: string) => ({
      id: `scope-${conversationId}`, environment: { AIO_OWNER: conversationId }, systemPrompt: 'Bot system instructions',
    }))
    const starts: Array<{ plugin: string; prompt: string; resume?: string; environment?: NodeJS.ProcessEnv }> = []
    const bindings = new Map<string, string>()
    let sequence = 0
    const service = new HeadlessService({
      authorize: async (_projectId, cwd) => cwd,
      requireReady: async (plugin) => `/bin/${plugin}`,
      startCoding: async (plugin, cwd, prompt, _images, _model, resume, admitted, environment) => {
        starts.push({ plugin, prompt, resume, environment })
        const session = { ...runningSession(resume ?? `native-${plugin}-${++sequence}`), provider: plugin, cwd }
        admitted(session)
        return session
      },
      cancelCoding: vi.fn(),
      startOmp: vi.fn(),
      cancelOmp: vi.fn(),
      prepareBot,
      resolveBotConversation: async (pluginId, resume) => bindings.get(`${pluginId}\0${resume}`),
      bindBotConversation: async (pluginId, resume, _projectId, _cwd, conversationId) => { bindings.set(`${pluginId}\0${resume}`, conversationId) },
      closeBot: vi.fn(async () => undefined),
      publish: vi.fn(),
    })

    const claude = await service.start({
      pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'claude first', role: 'bot', botConversationId: 'conversation-a',
    })
    const codex = await service.start({
      pluginId: 'codex', projectId: 'project-1', cwd: '/project', prompt: 'codex first', role: 'bot', botConversationId: 'conversation-b',
    })
    expect(starts).toHaveLength(2)
    const claudeConversation = prepareBot.mock.calls[0][2]
    const codexConversation = prepareBot.mock.calls[1][2]
    expect(claudeConversation).not.toBe(codexConversation)
    expect(starts[0]).toMatchObject({ plugin: 'claude', environment: { AIO_OWNER: claudeConversation } })
    expect(starts[1]).toMatchObject({ plugin: 'codex', environment: { AIO_OWNER: codexConversation } })

    service.onCodingSession({ ...runningSession(claude.resume), status: 'idle', revision: 2 })
    const continued = await service.start({
      pluginId: 'claude', projectId: 'project-1', cwd: '/project', prompt: 'claude follow-up', resume: claude.resume,
      role: 'bot', botConversationId: 'conversation-a',
    })
    expect(continued.resume).toBe(claude.resume)
    expect(starts).toHaveLength(3)
    expect(starts[2]).toMatchObject({ plugin: 'claude', resume: claude.resume, environment: { AIO_OWNER: claudeConversation } })
    expect(prepareBot.mock.calls[2][2]).toBe(claudeConversation)
    expect(service.get(codex.id)).toMatchObject({ status: 'running', resume: codex.resume })
  })

  it('keeps the logical Bot ID across repeated handoffs and starts a fresh native session each time', async () => {
    const starts: Array<string | undefined> = []
    const bindings = new Map<string, string>()
    const prepareBot = vi.fn(async () => ({ id: 'scope', environment: {}, systemPrompt: 'bot' }))
    const resolveBotConversationId = vi.fn(async (provider, id, cwd, projectId) => bindings.get(JSON.stringify([provider, id, cwd, projectId])))
    const resolveBotConversation = vi.fn(async () => 'native-owner')
    const service = new HeadlessService({
      authorize: async (_projectId, cwd) => cwd,
      requireReady: async () => '/bin/agent',
      startCoding: async (provider, cwd, _prompt, _images, _model, resume, onAdmitted) => {
        starts.push(resume)
        const session = { ...runningSession(resume ?? `native-${starts.length}`), provider, cwd }
        onAdmitted(session)
        return session
      },
      cancelCoding: vi.fn(),
      startOmp: vi.fn(),
      cancelOmp: vi.fn(),
      prepareBot,
      resolveBotConversation,
      resolveBotConversationId,
      bindBotConversation: async (provider, _resume, projectId, cwd, id) => {
        bindings.set(JSON.stringify([provider, id, cwd, projectId]), id)
      },
      publish: vi.fn(),
    })
    const options = { projectId: 'project-1', cwd: '/project', prompt: 'coordinate', role: 'bot' }
    const start = async (provider: HeadlessProvider, extra: Record<string, unknown> = {}) => {
      const job = await service.start({ ...options, pluginId: provider, ...extra })
      service.onCodingSession({ ...runningSession(job.resume), status: 'idle', revision: 2 })
      return job
    }
    const first = await start('codex')
    const botConversationId = first.botConversationId
    for (const [source, target] of [['codex', 'claude'], ['claude', 'codex'], ['codex', 'claude']] as const) {
      const job = await start(target, { botHandoffFrom: source, botConversationId })
      expect(job.botConversationId).toBe(botConversationId)
      expect(job).not.toHaveProperty('requestedBotConversationId')
      expect(resolveBotConversationId).toHaveBeenLastCalledWith(source, botConversationId, options.cwd, options.projectId)
      expect(prepareBot).toHaveBeenLastCalledWith(
        options.cwd, options.projectId, botConversationId, expect.any(Function), expect.any(Function), expect.any(Function),
        { pluginId: target, prompt: options.prompt, resume: undefined },
      )
    }
    expect(starts).toEqual([undefined, undefined, undefined, undefined])

    for (const extra of [
      { botHandoffFrom: 'pi' },
      { botHandoffFrom: 'codex' },
      { botHandoffFrom: 'claude', projectId: 'other-project' },
      { botHandoffFrom: 'claude', cwd: '/other' },
      { projectId: 'other-project' },
    ]) {
      const job = await start('codex', { botConversationId, ...extra })
      expect(job.botConversationId).not.toBe(botConversationId)
      expect(job.requestedBotConversationId).toBe(botConversationId)
    }
    resolveBotConversationId.mockClear()
    const resumed = await start('codex', { resume: 'native-resume', botConversationId, botHandoffFrom: 'claude' })
    expect(resumed.botConversationId).toBe('native-owner')
    expect(resolveBotConversation).toHaveBeenCalledExactlyOnceWith('codex', 'native-resume', options.cwd, options.projectId)
    const noId = await start('codex', { botHandoffFrom: 'claude' })
    expect(noId.botConversationId).not.toBe(botConversationId)
    const ordinary = await start('codex', { role: undefined, botHandoffFrom: 'claude' })
    expect(ordinary.botConversationId).toBeUndefined()
    expect(resolveBotConversationId).not.toHaveBeenCalled()
  })

  it('closes a prepared Bot scope when a headless start fails', async () => {
    const closeBot = vi.fn(async () => undefined)
    const service = new HeadlessService({
      authorize: async (_projectId, cwd) => cwd,
      requireReady: async () => '/bin/omp',
      startCoding: vi.fn(),
      cancelCoding: vi.fn(),
      startOmp: vi.fn(async () => { throw new Error('start failed') }),
      cancelOmp: vi.fn(),
      prepareBot: async () => ({ id: 'bot-failed', environment: {}, systemPrompt: 'bot' }),
      closeBot,
      publish: vi.fn(),
    })

    await expect(service.start({ pluginId: 'omp', projectId: 'project-1', cwd: '/project', prompt: 'task', role: 'bot' }))
      .rejects.toThrow('start failed')
    expect(closeBot).toHaveBeenCalledWith('bot-failed')
  })

  it('closes a Bot scope after cancellation reaches its terminal session state', async () => {
    const closeBot = vi.fn(async () => undefined)
    const cancelCoding = vi.fn(() => true)
    const service = new HeadlessService({
      authorize: async (_projectId, cwd) => cwd,
      requireReady: async () => '/bin/codex',
      startCoding: async (_plugin, _cwd, _prompt, _images, _model, _resume, admitted) => {
        const session = { ...runningSession('cancel-bot'), provider: 'codex' as const, role: 'bot' as const }
        admitted(session)
        return session
      },
      cancelCoding,
      startOmp: vi.fn(),
      cancelOmp: vi.fn(),
      prepareBot: async () => ({ id: 'bot-cancel', environment: {}, systemPrompt: 'bot' }),
      closeBot,
      publish: vi.fn(),
    })
    const job = await service.start({ pluginId: 'codex', projectId: 'project-1', cwd: '/project', prompt: 'task', role: 'bot' })
    expect(await service.cancel(job.id)).toBe(true)
    expect(cancelCoding).toHaveBeenCalledWith('cancel-bot')
    service.onCodingSession({ ...runningSession('cancel-bot'), provider: 'codex', role: 'bot', status: 'cancelled', revision: 2 })
    await vi.waitFor(() => expect(closeBot).toHaveBeenCalledWith('bot-cancel'))
    expect(service.get(job.id).status).toBe('cancelled')
  })
})
