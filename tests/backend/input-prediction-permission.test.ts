import { expect, it, vi } from 'vitest'
import { HeadlessService } from '../../research/tauri-spike/headless-service'
import { predictClaudeAfterAction, predictClaudeInput } from '../../research/tauri-spike/cli-plugins/claude/prediction'
import type { CodingSession } from '../../src/types/coding'

vi.mock('../../research/tauri-spike/cli-plugins/claude/prediction', () => ({ predictClaudeInput: vi.fn(), predictClaudeAfterAction: vi.fn() }))

async function setup() {
  vi.clearAllMocks()
  const session: CodingSession = { id: 'session', provider: 'claude', cwd: '/repo', status: 'running', revision: 1, messages: [] }
  const authorize = vi.fn(async (_project: string, cwd: string) => cwd)
  let finish!: (text: string, nativeId: string, model: string) => void
  const service = new HeadlessService({
    authorize, requireReady: async () => '/bin/claude',
    startCoding: async (...args) => {
      finish = args[11]!
      return session
    },
    cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
    prepareBot: async () => ({ id: 'bot', environment: {}, systemPrompt: 'Bot' }),
  })
  const options = {
    pluginId: 'claude', projectId: 'project', cwd: '/repo', prompt: 'task', predictionId: crypto.randomUUID(), role: 'bot',
  }
  const job = await service.start(options)
  finish(`done\n[AIO prediction ${options.predictionId}] {"type":"git"}`, 'native', 'claude-test')
  service.onCodingSession({ ...session, status: 'idle' })
  const predict = () => service.predictInput(job.id, 'hello', 5)
  authorize.mockClear()
  return { service, job, authorize, predict, options }
}

it('requires explicit permission and revokes both pending authorization and active predictions', async () => {
  const { service, authorize, predict } = await setup()
  expect(() => service.setInputPredictionEnabled('true')).toThrow(TypeError)
  expect(await predict()).toBeUndefined()
  expect(authorize).not.toHaveBeenCalled()

  service.setInputPredictionEnabled(true)
  const pending = predict()
  expect(authorize).toHaveBeenCalledOnce()
  service.setInputPredictionEnabled(false)
  service.setInputPredictionEnabled(true)
  expect(await pending).toBeUndefined()
  expect(predictClaudeInput).not.toHaveBeenCalled()

  let resolve!: (value: string) => void
  const result = new Promise<string>((done) => { resolve = done })
  const adapter = vi.mocked(predictClaudeInput)
  adapter.mockReturnValueOnce(result)
  const active = predict()
  await vi.waitFor(() => expect(adapter).toHaveBeenCalledOnce())
  const signal = adapter.mock.calls[0][3]
  service.setInputPredictionEnabled(false)
  expect(signal.aborted).toBe(true)
  expect(await predict()).toBeUndefined()
  service.setInputPredictionEnabled(true)
  adapter.mockResolvedValueOnce('new')
  expect(await predict()).toBe('new')
  resolve('late')
  expect(await active).toBeUndefined()
})

it('keeps the latest request when project grants arrive out of order', async () => {
  const { service, authorize, predict, job } = await setup()
  service.setInputPredictionEnabled(true)
  let grant!: (cwd: string) => void
  authorize.mockImplementationOnce(() => new Promise((resolve) => { grant = resolve }))
  const old = predict()
  vi.mocked(predictClaudeInput).mockResolvedValueOnce('latest')
  expect(await service.predictInput(job.id, 'new', 3)).toBe('latest')
  grant('/repo')
  expect(await old).toBeUndefined()
  expect(predictClaudeInput).toHaveBeenCalledOnce()
})

it('revokes a grant on resume and refuses new predictions while resume is pending', async () => {
  const { service, authorize, predict, options } = await setup()
  service.setInputPredictionEnabled(true)
  let grant!: (cwd: string) => void
  authorize.mockImplementationOnce(() => new Promise((resolve) => { grant = resolve }))
  const old = predict()
  const resume = service.start({ ...options, resume: 'session' })
  const blocked = predict()
  await resume
  grant('/repo')
  expect(await old).toBeUndefined()
  expect(await blocked).toBeUndefined()
  expect(await predict()).toBeUndefined()
  expect(authorize).toHaveBeenCalledTimes(2)
  expect(predictClaudeInput).not.toHaveBeenCalled()
})

it('does not revive an older grant after a failed resume', async () => {
  const { service, authorize, predict, options } = await setup()
  service.setInputPredictionEnabled(true)
  let grant!: (cwd: string) => void
  authorize.mockImplementationOnce(() => new Promise((resolve) => { grant = resolve }))
  const old = predict()
  authorize.mockRejectedValueOnce(new Error('resume denied'))
  await expect(service.start({ ...options, resume: 'session' })).rejects.toThrow('resume denied')
  grant('/repo')
  expect(await old).toBeUndefined()
  expect(predictClaudeInput).not.toHaveBeenCalled()
  vi.mocked(predictClaudeInput).mockResolvedValueOnce('fresh')
  expect(await predict()).toBe('fresh')
})

it('withholds the action on a mismatched project grant', async () => {
  const { service, authorize, job } = await setup()
  service.setPredictionEnabled(true)
  authorize.mockResolvedValueOnce('/other')
  expect(await service.predictAfterAction(job.id, { type: 'git' })).toBeUndefined()
  expect(predictClaudeAfterAction).not.toHaveBeenCalled()
})

it('binds actions to the issued suggestion and uses only the general permission', async () => {
  const { service, job, authorize } = await setup()
  expect(service.get(job.id).text).not.toContain('[AIO prediction')
  const action = { type: 'git' }
  const predict = () => service.predictAfterAction(job.id, action)
  expect(() => service.setPredictionEnabled(1)).toThrow(TypeError)
  service.setInputPredictionEnabled(true)
  expect(await predict()).toBeUndefined()
  service.setPredictionEnabled(true)
  service.setInputPredictionEnabled(false)
  expect(await service.predictAfterAction(job.id, { type: 'file', path: 'other' })).toBeUndefined()
  expect(await service.predictAfterAction(job.id, { ...action, extra: true })).toBeUndefined()
  expect(authorize).not.toHaveBeenCalled()
  const next = { type: 'directory', path: 'src' } as const
  const adapter = vi.mocked(predictClaudeAfterAction)
  adapter.mockResolvedValueOnce(next).mockResolvedValueOnce({ type: 'git' })
  const pending = predict()
  expect(await predict()).toBeUndefined()
  expect(await pending).toEqual(next)
  expect(adapter).toHaveBeenCalledWith(expect.objectContaining({ nativeId: 'native', model: 'claude-test' }),
    action, expect.any(String), expect.any(AbortSignal))
  expect(await service.predictAfterAction(job.id, next)).toBeUndefined()
  expect(await predict()).toBeUndefined()
  expect(adapter).toHaveBeenCalledTimes(2)
})

it('drops an action result after revocation even when immediately re-enabled', async () => {
  const { service, job } = await setup()
  service.setPredictionEnabled(true)
  const adapter = vi.mocked(predictClaudeAfterAction)
  let finish!: () => void
  adapter.mockImplementationOnce(() => new Promise((resolve) => {
    finish = () => resolve({ type: 'info', value: 'done' })
  }))
  const pending = service.predictAfterAction(job.id, { type: 'git' })
  await vi.waitFor(() => expect(adapter).toHaveBeenCalledOnce())
  service.setPredictionEnabled(false)
  service.setPredictionEnabled(true)
  expect(adapter.mock.calls[0][3].aborted).toBe(true)
  finish()
  expect(await pending).toBeUndefined()
})
