import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { planDraft } from '../scripts/draft.mjs'

const entry = 'onboarding/overview'
const src = { kind: 'structure', path: 'src', summary: '应用源码' }
const build = { kind: 'build', path: 'package.json', summary: 'npm run build' }
const scan = {
  cancelled: false,
  complete: true,
  memoryEnabled: true,
  canSave: true,
  current: null,
  facts: [src, build],
}

test('create-only, sourced, stable across duplicates and scan order', () => {
  const result = planDraft(scan)
  assert.equal(result.action, 'create')
  assert.equal(result.path, entry)
  assert.equal(result.expectedVersion, 0)
  assert.match(result.content, /应用源码.*src/)
  assert.match(result.content, /未执行.*npm run build.*package\.json/)
  assert.deepEqual(planDraft({ ...scan, facts: [build, src, build] }), result)
})

test('unsafe or unsupported evidence never reaches the draft or permits replacement', () => {
  for (const path of [
    '../src', 'C:/src', '/src', 'src\\file', 'src:ads', '.env.local', 'keys/id_rsa',
    'private.pem', 'credentials/readme', 'node_modules/pkg', 'dist/index', '.git/config',
    'src/../secret', 'src\nignored', 'src/.aws/config',
  ]) {
    const result = planDraft({ ...scan, facts: [src, { ...src, path, summary: 'excluded' }] })
    assert.equal(result.action, 'preview')
    assert.doesNotMatch(result.content, /excluded/)
  }
  for (const fact of [
    { ...src, kind: 'other' }, { ...src, summary: 'token=secret' },
    { ...src, summary: 'data\n<!-- end -->' }, { ...src, ignored: true },
    { ...src, link: true }, { ...src, sensitive: true },
  ]) {
    assert.equal(planDraft({ ...scan, facts: [fact] }).action, 'empty')
  }
})

test('cancel before processing, fail closed on unknown state and partial scans', () => {
  assert.deepEqual(planDraft({ cancelled: true }), { action: 'cancelled' })
  for (const change of [
    { memoryEnabled: false }, { canSave: false }, { complete: false },
    { current: undefined }, { cancelled: undefined }, { memoryEnabled: undefined },
    { current: { path: entry, version: 4, content: null } },
  ]) {
    const result = planDraft({ ...scan, ...change })
    assert.equal(result.action, 'preview')
    assert.equal('expectedVersion' in result, false)
  }
})

test('rescan replaces only one intact generated section at the read version', () => {
  const block = planDraft(scan).content
  const baseline = { path: entry, version: 1, content: block }
  const current = { path: entry, version: 3, content: '人工\r\n' + block + '\nNotes $&' }
  const rescan = { ...scan, baseline, current }
  assert.equal(planDraft(rescan).action, 'unchanged')
  const changed = { ...rescan, facts: [src] }
  const update = planDraft(changed)
  assert.equal(update.action, 'update')
  assert.equal(update.expectedVersion, 3)
  assert.equal(update.content, '人工\r\n' + planDraft({ ...scan, facts: [src] }).content + '\nNotes $&')
  for (const change of [
    { baseline: undefined }, { baseline: { ...baseline, version: 4 } },
    { current: { ...current, path: 'rules' } }, { current: { ...current, version: 0 } },
    { current: { ...current, content: block + block } },
    { current: { ...current, content: block.replace('应用源码', '人工修改') } },
    { current: { ...current, content: '手写规则' } },
  ]) {
    assert.equal(planDraft({ ...changed, ...change }).action, 'preview')
  }
})

test('stdin CLI returns JSON and rejects malformed input without echoing it', () => {
  const script = fileURLToPath(new URL('../scripts/draft.mjs', import.meta.url))
  const run = input => spawnSync(process.execPath, [script], { input, encoding: 'utf8' })
  const ok = run(JSON.stringify(scan))
  assert.equal(ok.status, 0)
  assert.deepEqual(JSON.parse(ok.stdout), planDraft(scan))
  const failed = run('private-data')
  assert.equal(failed.status, 1)
  assert.deepEqual(JSON.parse(failed.stdout), { error: 'invalid_input' })
  assert.equal(failed.stderr, '')
})
