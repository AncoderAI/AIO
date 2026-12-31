import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { CodingCliService } from '../../research/tauri-spike/coding/service'
import { HeadlessService } from '../../research/tauri-spike/headless/headless-service'
import type { CodingTurn } from '../../research/tauri-spike/coding/types'

it('runs an authorized Grok Build turn through the Bot workspace and resumes its native agent', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'aio-grok-headless-'))
  const profile = join(cwd, 'coding-sessions.json')
  const run = vi.fn(async (turn: CodingTurn) => {
    const nativeId = turn.nativeId ?? 'agent-fixture'
    turn.onNativeSession?.(nativeId)
    turn.onDelta('fixture reply')
    return { nativeId, text: 'fixture reply', finalText: 'fixture reply' }
  })
  const makeWorkspace = () => {
    const coding = new CodingCliService(profile, async () => cwd, (session) => headless.onCodingSession(session),
      undefined, undefined, (delta) => headless.onCodingDelta(delta))
    const headless = new HeadlessService({
      authorize: async (_projectId, directory) => {
        if (directory !== cwd) throw new Error('Not authorized')
        return cwd
      },
      requireReady: async () => process.execPath,
      startCoding: (provider, directory, prompt, _images, model, resume, onAdmitted) =>
        coding.send({ provider, cwd: directory, prompt, model, sessionId: resume }, onAdmitted, undefined, { run }),
      cancelCoding: (id) => coding.cancel(id),
      startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
    })
    return { coding, headless }
  }
  const first = makeWorkspace()
  const options = { pluginId: 'grok-build', projectId: 'project-fixture', cwd, prompt: 'First turn', model: 'model-a' }
  try {
    await expect(first.coding.send({ provider: 'grok-build', cwd, prompt: 'direct' })).rejects.toThrow('Bot workspace')
    await expect(first.headless.start({ ...options, cwd: join(cwd, 'other') })).rejects.toThrow('Not authorized')
    const job = await first.headless.start(options)
    await vi.waitFor(() => expect(first.headless.get(job.id)).toMatchObject({ status: 'completed', text: 'fixture reply' }))
    expect(run).toHaveBeenCalledOnce()
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'model-a' }))
    await first.coding.stopAll()
    const second = makeWorkspace()
    try {
      const next = await second.headless.start({ ...options, prompt: 'Second turn', model: 'model-b', resume: first.headless.get(job.id).resume })
      await vi.waitFor(() => expect(second.headless.get(next.id)).toMatchObject({ status: 'completed' }))
      expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ cwd, nativeId: 'agent-fixture', prompt: 'Second turn', model: 'model-b' }))
    } finally { await second.coding.stopAll() }
  } finally {
    await first.coding.stopAll()
    await rm(cwd, { recursive: true, force: true })
  }
})
