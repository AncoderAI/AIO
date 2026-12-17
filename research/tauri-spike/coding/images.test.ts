import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { PromptImage } from '../../../src/types/api'
import { CodingCliService, type CodingRunner } from './service'

const PNG: PromptImage = {
  type: 'image', mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
}

async function fixture(run: CodingRunner) {
  const directory = await mkdtemp(join(tmpdir(), 'aio-images-'))
  const file = join(directory, 'history.json')
  const cwd = join(directory, 'project')
  const service = (retention?: () => number) => new CodingCliService(file, async () => cwd, () => undefined,
    async () => process.execPath, { codex: run, claude: run }, undefined, undefined, undefined, undefined, retention)
  return { directory, file, cwd, service }
}

test('stores image bytes outside the profile and restores them after restart', async (t) => {
  let received: PromptImage[] | undefined
  const setup = await fixture(async (turn) => {
    received = turn.images
    turn.onDelta('seen')
    return { nativeId: 'native-images', text: 'seen', finalText: 'seen' }
  })
  t.after(() => rm(setup.directory, { recursive: true, force: true }))
  const first = setup.service()
  const started = await first.send({ cwd: setup.cwd, provider: 'codex', prompt: 'look', images: [PNG] })
  await first.stopAll()
  assert.deepEqual(received, [PNG])
  const profile = await readFile(setup.file, 'utf8')
  assert.doesNotMatch(profile, new RegExp(PNG.data.slice(0, 24)))
  assert.match(profile, /"imageRefs"/)
  assert.equal((await readdir(setup.file + '.attachments')).length, 1)

  const restarted = setup.service()
  const ordinary = await restarted.read(setup.cwd, started.id)
  assert.deepEqual(ordinary.messages[0].images, [PNG], 'ordinary history image')
  const headless = await restarted.readHeadlessHistory('project', started.id, async () => true)
  assert.deepEqual(headless?.messages[0].images, [PNG], 'headless history image')
})

test('deduplicates attachments and keeps a readable transcript if attachment bytes are corrupt', async (t) => {
  const setup = await fixture(async (turn) => ({ nativeId: 'native-' + turn.prompt, text: 'ok', finalText: 'ok' }))
  t.after(() => rm(setup.directory, { recursive: true, force: true }))
  const service = setup.service()
  const one = await service.send({ cwd: setup.cwd, provider: 'codex', prompt: 'one', images: [PNG] })
  const two = await service.send({ cwd: setup.cwd, provider: 'codex', prompt: 'two', images: [PNG] })
  await service.stopAll()
  const attachments = await readdir(setup.file + '.attachments')
  assert.equal(attachments.length, 1)
  await writeFile(join(setup.file + '.attachments', attachments[0]), 'corrupt')
  const restarted = setup.service()
  assert.equal((await restarted.read(setup.cwd, one.id)).messages[0].images, undefined)
  assert.equal((await restarted.read(setup.cwd, two.id)).messages[0].text, 'two')
})

test('keeps image references when a complete session moves to the archive', async (t) => {
  const setup = await fixture(async (turn) => ({ nativeId: 'native-' + turn.prompt, text: 'ok', finalText: 'ok' }))
  t.after(() => rm(setup.directory, { recursive: true, force: true }))
  const service = setup.service(() => 20)
  const oldest = await service.send({ cwd: setup.cwd, provider: 'codex', prompt: 'oldest', images: [PNG] })
  for (let index = 0; index < 20; index++) {
    await service.send({ cwd: setup.cwd, provider: 'codex', prompt: 'new-' + index })
  }
  await service.stopAll()
  const restarted = setup.service(() => 20)
  const restored = await restarted.read(setup.cwd, oldest.id)
  assert.deepEqual(restored.messages[0].images, [PNG])
})
