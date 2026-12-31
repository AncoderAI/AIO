import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { CodingSession } from '../../../src/types/coding'
import { paginateHeadlessMessages } from '../headless/headless-history'
import { CodingCliService, type CodingRunner } from './service'

const roots: string[] = []

test.after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(run: CodingRunner) {
  const root = await mkdtemp(join(tmpdir(), 'aio-pagination-'))
  roots.push(root)
  const file = join(root, 'history.json')
  let terminalResolve: (session: CodingSession) => void = () => undefined
  const terminal = () => new Promise<CodingSession>((resolve) => { terminalResolve = resolve })
  const service = new CodingCliService(file, async () => root, (session) => {
    if (session.status !== 'running') terminalResolve(session)
  }, async () => process.execPath, { codex: run, claude: run })
  return { root, file, service, terminal }
}

test('keeps an older cursor stable when a resumed session trims more messages', async () => {
  const item = (index: number) => ({ role: index % 2 ? 'assistant' as const : 'user' as const, text: `message-${index}` })
  const messages = Array.from({ length: 10_002 }, (_, index) => item(index))
  const harness = await fixture(async () => ({ nativeId: 'native-stable', text: 'continued', finalText: 'continued' }))
  await writeFile(harness.file, JSON.stringify([{
    id: 'stable', nativeId: 'native-stable', provider: 'codex', cwd: harness.root,
    status: 'idle', revision: 1, messages,
  }]))
  await harness.service.restore()
  const latest = await harness.service.readHeadlessHistory('project', 'stable', async () => true)
  if (!latest?.olderCursor?.startsWith('g')) assert.fail('Expected a stable global history cursor')
  const latestCursor = latest.olderCursor
  const expectedBoundary = Number(latestCursor.match(/^g(\d+)/)?.[1])
  const finished = harness.terminal()
  await harness.service.send({ cwd: harness.root, sessionId: 'stable', provider: 'codex', prompt: 'continue' })
  await finished
  const older = await harness.service.readHeadlessHistory('project', 'stable', async () => true, latestCursor)
  assert.ok(older)
  assert.equal(older.messages.at(-1)?.text, messages[expectedBoundary - 1].text)
  const all: string[] = []
  let cursor: string | undefined
  do {
    const page = await harness.service.readHeadlessHistory('project', 'stable', async () => true, cursor)
    assert.ok(page)
    all.unshift(...page.messages.map(({ text }) => text))
    cursor = page.olderCursor
  } while (cursor)
  assert.deepEqual(all, [...messages.map(({ text }) => text), 'continue', 'continued'])
  const ordinary: string[] = []
  cursor = undefined
  do {
    const page = await harness.service.read(harness.root, 'stable', cursor)
    ordinary.unshift(...page.messages.map(({ text }) => text))
    cursor = page.olderCursor
  } while (cursor)
  assert.deepEqual(ordinary, all)
})

test('does not split a valid older reply merely to fill the remaining page', () => {
  const older = 'a'.repeat(20 * 1024 * 1024)
  const newer = 'b'.repeat(15 * 1024 * 1024)
  const latest = paginateHeadlessMessages([
    { role: 'assistant', text: older },
    { role: 'assistant', text: newer },
  ])
  assert.deepEqual(latest.messages.map(({ text }) => text.length), [newer.length])
  assert.equal(latest.olderCursor, '1')
  const previous = paginateHeadlessMessages([
    { role: 'assistant', text: older },
    { role: 'assistant', text: newer },
  ], latest.olderCursor)
  assert.equal(previous.messages[0].text, older)
})

test('keeps activities once while reconstructing an oversized reply', () => {
  const text = `${'🙂z\\n"'.repeat(4 * 1024 * 1024)}tail`
  const activities = [{ id: 'reasoning', kind: 'reasoning' as const, text: 'r'.repeat(1024), status: 'completed' as const }]
  const pages: ReturnType<typeof paginateHeadlessMessages>[] = []
  let cursor: string | undefined
  do {
    const page = paginateHeadlessMessages([{ role: 'assistant', text, activities }], cursor)
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 32 * 1024 * 1024)
    pages.unshift(page)
    cursor = page.olderCursor
  } while (cursor)
  assert.equal(pages.flatMap(({ messages }) => messages).map(({ text }) => text).join(''), text)
  assert.equal(pages.flatMap(({ messages }) => messages).filter(({ activities: value }) => value?.length).length, 1)
})

test('keeps image attachments on the page within the desktop frame budget', () => {
  const data = Buffer.alloc(1024 * 1024, 7).toString('base64')
  const page = paginateHeadlessMessages([{
    role: 'user', text: 'image prompt', images: [{ type: 'image', mimeType: 'image/png', data }],
  }])
  assert.equal(page.messages[0].images?.[0].data, data)
  assert.ok(Buffer.byteLength(JSON.stringify(page)) < 32 * 1024 * 1024)
})

