import { expect, it, vi } from 'vitest'
import { HeadlessService } from '../../research/tauri-spike/headless/headless-service'
import { predictClaudeInput } from '../../research/tauri-spike/cli-plugins/claude/prediction'
import type { CodingSession } from '../../src/types/coding'

vi.mock('../../research/tauri-spike/cli-plugins/claude/prediction', () => ({ predictClaudeInput: vi.fn() }))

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

it('withholds the draft on a mismatched project grant', async () => {
  const { service, authorize, predict } = await setup()
  service.setInputPredictionEnabled(true)
  authorize.mockResolvedValueOnce('/other')
  expect(await predict()).toBeUndefined()
  expect(predictClaudeInput).not.toHaveBeenCalled()
})

it('ignores historical actions and keeps draft permission independent', async () => {
  const { service, job, predict } = await setup()
  expect(service.get(job.id).prediction).toBeUndefined()
  expect(service).not.toHaveProperty('predictAfterAction')
  expect(() => service.setPredictionEnabled(1)).toThrow(TypeError)
  service.setPredictionEnabled(true)
  expect(await predict()).toBeUndefined()
  service.setInputPredictionEnabled(true)
  service.setPredictionEnabled(false)
  vi.mocked(predictClaudeInput).mockResolvedValueOnce('world')
  expect(await predict()).toBe('world')
})
