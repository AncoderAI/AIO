import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { reconcileNamedBotNativeHistory, supportsNamedBotNativeHistory } from '../../research/tauri-spike/bots/named-bot-native-recovery'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})
const session = '13579abc-0000-4000-8000-0123456789ab'
const startedAt = '2026-12-08T09:00:00Z'
const prompt = 'Inspect the data\n[AIO task turn 2468abcd-0000-4000-8000-0123456789ab]'

it('limits automatic history reconciliation to verified providers', () => {
  const agents = ['omp', 'pi', 'codex', 'claude', 'grok-build'] as const
  expect(agents.filter(supportsNamedBotNativeHistory)).toEqual(['omp', 'pi'])
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'aio-native-recovery-'))
  directories.push(root)
  const bucket = join(root, 'workspace')
  await mkdir(bucket)
  const file = join(bucket, `2026-12-08T09-00-00Z_${session}.jsonl`)
  const header = { type: 'session', id: session, cwd: root, version: 3 }
  const user = { type: 'message', id: 'user', parentId: null, timestamp: startedAt, message: { role: 'user', content: [{ type: 'text', text: prompt }] } }
  const final = { type: 'message', id: 'answer', parentId: 'user', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Verified result' }] } }
  const write = (...rows: unknown[]) => writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  const check = (agent: 'omp' | 'pi', overrides = {}) => reconcileNamedBotNativeHistory({
    agent, cwd: root, resume: agent === 'pi' ? session : file, startedAt, prompt, ...overrides,
  }, { ompSessionsRoot: root, piSessionsRoot: root })
  return { header, user, final, check, write, file, root }
}

it.each(['omp', 'pi'] as const)('recovers an exact terminal generation for %s', async (agent) => {
  const f = await fixture()
  await f.write(f.header, f.user, f.final)
  expect(await f.check(agent)).toEqual({ result: 'Verified result' })
  expect(await f.check(agent, { prompt: 'old prompt' })).toHaveProperty('error')
  expect(await f.check(agent, { cwd: join(f.root, 'other-project') })).toHaveProperty('error')
  expect(await f.check(agent, { startedAt: '2026-12-09T00:00:00Z' })).toHaveProperty('error')
})

it('rejects partial, forked and superseded turns', async () => {
  const f = await fixture()
  for (const stopReason of ['toolUse', 'aborted', 'error', 'length']) {
    await f.write(f.header, f.user, { ...f.final, message: { ...f.final.message, stopReason } })
    expect(await f.check('omp')).toHaveProperty('error')
  }
  await f.write(f.header, f.user, { ...f.final, parentId: 'other-branch' })
  expect(await f.check('omp')).toHaveProperty('error')
  await f.write(f.header, f.user, f.final, { ...f.user, id: 'new-user', parentId: 'answer' })
  expect(await f.check('omp')).toHaveProperty('error')
  await writeFile(f.file, '{')
  expect(await f.check('omp')).toHaveProperty('error')
})

it('rejects ambiguous PI IDs and paths outside the session store', async () => {
  const f = await fixture()
  await f.write(f.header, f.user, f.final)
  const other = join(f.root, 'second')
  await mkdir(other)
  await writeFile(join(other, `duplicate_${session}.jsonl`), '\n')
  expect(await f.check('pi')).toHaveProperty('error')
  const outside = await fixture()
  expect(await f.check('omp', { resume: outside.file })).toHaveProperty('error')
  expect(await f.check('omp', { agent: 'codex' })).toHaveProperty('error')
})
