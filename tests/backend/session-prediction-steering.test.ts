import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  createSessionMetadataReader,
  readSessionMetadata,
} from '../../electron/main/sessions/metadata'
import { readTranscript } from '../../electron/main/sessions/transcript'
import { predictionPrompt } from '../../src/lib/prediction-protocol'

const id = 'ab300c63-e22f-41e8-9436-033f795e68e8'
const frame = `[AIO prediction ${id}] {"type":"git"}`
const answer = `done\n${frame}`
const user = (content: string) => ({ role: 'user', content })
const request = user(predictionPrompt('question', id))
const reply = { role: 'assistant', content: answer }

it.each([
  { scenario: 'consecutive inputs', middle: [], expected: 'done' },
  {
    scenario: 'tool execution',
    middle: [
      {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 't', name: 'read' }],
      },
      { role: 'toolResult', toolCallId: 't', content: 'result' },
    ],
    expected: 'done',
  },
  { scenario: 'completed turn', middle: [reply], expected: answer },
  {
    scenario: 'ordinary final answer',
    middle: [{ role: 'assistant', content: 'finished' }],
    expected: answer,
  },
  {
    scenario: 'aborted turn',
    middle: [{ role: 'assistant', stopReason: 'aborted', content: '' }],
    expected: answer,
  },
  {
    scenario: 'replacement request',
    middle: [user(predictionPrompt('new', crypto.randomUUID()))],
    expected: answer,
  },
])(
  'restores Feishu steering history after $scenario',
  async ({ middle, expected }) => {
    const dir = await mkdtemp(join(tmpdir(), 'aio-steering-'))
    try {
      const file = join(dir, 'session.jsonl')
      const metadata = createSessionMetadataReader()
      let index = 0
      const append = async (messages: unknown[]) => {
        for (const message of messages) {
          const parentId = index ? String(index) : null
          await appendFile(
            file,
            `${JSON.stringify({ type: 'message', id: String(++index), parentId, message })}\n`,
          )
        }
      }
      await append([request, ...middle])
      await metadata(file)
      await append([user('more context'), user('another detail'), reply])
      const messages = await readTranscript(file, false)
      expect(messages.at(-1)?.parts).toEqual([
        { type: 'text', text: expected },
      ])
      expect(messages.at(-2)?.parts).toEqual([
        { type: 'text', text: 'another detail' },
      ])
      for (const read of [metadata, readSessionMetadata]) {
        expect((await read(file)).preview).toBe(expected.replace('\n', ' '))
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
)
