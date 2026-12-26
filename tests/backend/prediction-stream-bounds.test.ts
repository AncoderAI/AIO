import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { boundedString, textFromContent } from '../../electron/main/sessions/transcript'
import { CodingCliService } from '../../research/tauri-spike/coding/service'
import { predictionPrompt, visibleAnswer } from '../../src/lib/prediction-protocol'

const id = 'ab300c63-e22f-41e8-9436-033f795e68e8'
const marker = `[AIO prediction ${id}]`
const block = (text: string) => ({ type: 'text', text })

it('bounds bracketed prose and split frames without materializing all text blocks', () => {
  const large = block('x'.repeat(4096))
  const blocks = [block('[example]'), { type: 'thinking', thinking: 'note' }, ...Array(100).fill(large)]
  const split = [...blocks, ...Array.from(marker, block), block(' null')]
  const expected = `[example]${large.text.repeat(100)}${marker} null`
  const joinSpy = vi.spyOn(Array.prototype, 'join')
  try {
    const prose = textFromContent(blocks, 96)
    const framed = [8, 96, 4096].map((limit) => textFromContent(split, limit))
    const largest = Math.max(0, ...joinSpy.mock.results.map(({ value }) => value.length))
    expect(prose).toBe(boundedString(`[example]\nnote\n${large.text}`, 96))
    expect(framed).toEqual([8, 96, 4096].map((limit) => boundedString(expected, limit)))
    expect(largest).toBeLessThanOrEqual(4096)
  } finally {
    joinSpy.mockRestore()
  }
})

it('scans fragmented whitespace and JSON once and releases non-final frames in order', async () => {
  const dir = await mkdtemp(join(process.cwd(), 'prediction-stream-'))
  const chunks: string[] = []
  let finish!: (answer: string) => void
  const done = new Promise<string>((resolve) => { finish = resolve })
  const service = new CodingCliService(join(dir, 'history.json'), async () => dir, (session) => {
    if (session.status !== 'running') finish(session.messages.at(-1)?.text ?? '')
  }, async () => process.execPath, { claude: vi.fn(), codex: vi.fn() }, (delta) => chunks.push(delta.chunk))
  const padding = ' '.repeat(2048)
  const json = JSON.stringify({ type: 'text', value: ('}"\\{').repeat(256), nested: [{ a: 1 }] })
  const body = `start\n${padding}example\n${marker}${padding}${json}\nmore\n${marker} {"type":"other"}`
  const prefix = `${body} \r\n${marker} ${json}\n`
  const malformed = `${marker} {"type":"example"} trailing`
  const raw = prefix + malformed
  let parses = 0
  let scanned = 0
  try {
    await service.send({ cwd: dir, provider: 'claude', prompt: predictionPrompt('test', id) }, undefined, process.execPath, {
      run: async ({ onDelta }) => {
        const parse = vi.spyOn(JSON, 'parse')
        const trim = vi.spyOn(String.prototype, 'trimEnd')
        try {
          for (const char of prefix) onDelta(char)
          onDelta(malformed)
          parses = parse.mock.calls.length
          scanned = trim.mock.contexts.reduce<number>((sum, value) => sum + String(value).length, 0)
        } finally {
          trim.mockRestore()
          parse.mockRestore()
        }
        return { nativeId: 'native', text: '', finalText: raw }
      },
    })
    expect(await done).toBe(visibleAnswer(raw, false, id))
    expect(chunks.join('')).toBe(prefix.trimEnd())
    expect(parses).toBeLessThanOrEqual(4)
    expect(scanned).toBeLessThan(raw.length * 5)
  } finally {
    await service.stopAll()
    await rm(dir, { recursive: true, force: true })
  }
})
