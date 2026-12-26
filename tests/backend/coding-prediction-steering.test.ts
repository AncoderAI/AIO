import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { CodingCliService } from '../../research/tauri-spike/coding/service'
import { predictionPrompt } from '../../src/lib/prediction-protocol'
import { interleaveSteeredInputs } from '../../src/lib/steered-inputs'

const id = 'ab300c63-e22f-41e8-9436-033f795e68e8'
const frame = `[AIO prediction ${id}] {"type":"git"}`

it.each([
  { name: 'ordinary bracket', chunks: ['A\n[', '说明]'], offsets: [3], history: ['A\n[', 'q1', '说明]'] },
  { name: 'multiple inputs', chunks: ['A\n[', 'AIO', '说明]'], offsets: [3, 6], history: ['A\n[', 'q1', 'AIO', 'q2', '说明]'] },
  { name: 'incomplete final prefix', chunks: ['A\n[', 'AIO'], offsets: [3], history: ['A\n[', 'q1', 'AIO'] },
  { name: 'hidden frame', chunks: ['A\n[', 'AIO', frame.slice(4)], offsets: [1, 1], history: ['A', 'q1', 'q2'] },
])('restores steering boundaries for $name', async ({ chunks, offsets, history }) => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-steering-'))
  const file = join(dir, 'coding.json')
  const streamed: string[] = []
  const snapshots: string[] = []
  const make = () => new CodingCliService(file, async () => dir, (session) => {
    snapshots.push(session.messages.at(-1)?.text ?? '')
  }, async () => process.execPath, { claude: vi.fn(), codex: vi.fn() }, delta => streamed.push(delta.chunk))
  const service = make()
  let ready!: () => void
  let finish!: () => void
  const startedStreaming = new Promise<void>(resolve => { ready = resolve })
  const gate = new Promise<void>(resolve => { finish = resolve })
  try {
    const started = await service.send({ cwd: dir, provider: 'claude', prompt: predictionPrompt('start', id) }, undefined, process.execPath, {
      run: async ({ onDelta, onSteerReady }) => {
        let index = 0
        onDelta(chunks[index++])
        onSteerReady?.(async () => {
          onDelta(chunks[index++])
          return true
        })
        ready()
        await gate
        return { nativeId: 'native', text: chunks.join(''), finalText: chunks.join('') }
      },
    })
    await startedStreaming
    for (let i = 0; i < offsets.length; i++) expect(await service.steer(started.id, `q${i + 1}`)).toBe(true)
    await service.checkpointBeforeShutdown()
    const checkpoint = await readFile(file, 'utf8')
    expect(checkpoint).not.toContain('AIO prediction')
    const messages = JSON.parse(checkpoint)[0].messages
    expect(messages.slice(1, -1).map((message: { assistantOffset: number }) => message.assistantOffset))
      .toEqual(offsets.map(offset => Math.min(offset, messages.at(-1).text.length)))
    finish()
    await vi.waitFor(async () => expect(JSON.parse(await readFile(file, 'utf8'))[0].status).toBe('idle'))
    const restored = await make().read(dir, started.id)
    expect(restored.messages.slice(1, -1).map(message => message.assistantOffset)).toEqual(offsets)
    expect(interleaveSteeredInputs(restored.messages).map(message => message.text).filter(Boolean)).toEqual(['start', ...history])
    if (chunks.join('').endsWith(frame)) {
      expect(streamed.join('')).toBe('A')
      expect(snapshots.every(text => !text || text === 'A')).toBe(true)
    }
  } finally {
    finish()
    await service.stopAll()
    await rm(dir, { recursive: true, force: true })
  }
})
