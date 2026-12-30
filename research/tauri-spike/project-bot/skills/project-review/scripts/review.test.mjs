import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { review } from './review.mjs'

const scope = { repositoryId: 'repo', base: 'a'.repeat(40), head: 'b'.repeat(40) }
const reviewers = ['one', 'two'].map(task => ({
  task, generation: 2, executorId: 'session-' + task, readOnly: true,
}))
const [first, second] = reviewers.map(({ task, generation, executorId }) => ({
  ...scope, task, generation, executorId, status: 'completed', verdict: 'pass', findings: [],
}))
const input = { ...scope, reviewers, results: [first, second] }
const finding = {
  file: 'src/a.ts', side: 'head', line: 5, issue: 'missing guard',
  position: 'reported', impact: 'crash', evidence: 'empty input',
}
const objection = { ...first, verdict: 'changes_requested', findings: [finding] }

test('requires the entire roster and orders output independently of arrival', () => {
  const result = review(input)
  assert.equal(result.complete, true)
  assert.equal(result.passed, true)
  assert.deepEqual(review({ ...input, results: [second, first] }), result)
  const third = { ...reviewers[0], task: 'three', executorId: 'session-three' }
  const partial = review({ ...input, reviewers: [...reviewers, third] })
  assert.equal(partial.reviews[2].status, 'missing')
  assert.equal(partial.passed, false)
})

test('merges only identical locations and issues, retaining dissent and evidence', () => {
  const findings = [
    finding, { ...finding, side: 'base' }, { ...finding, line: 6 },
    { ...finding, file: 'src/A.ts' }, { ...finding, issue: 'race' },
  ]
  const rebuttal = { ...finding, position: 'disputed', impact: 'none', evidence: 'caller guards input' }
  const result = review({ ...input, results: [{ ...second, findings: [rebuttal] }, { ...objection, findings }] })
  assert.equal(result.complete, true)
  assert.equal(result.passed, false)
  assert.equal(result.disagreement, true)
  assert.equal(result.findings.length, 5)
  assert.equal(result.findings[0].disagreement, true)
  assert.equal(result.findings[1].disagreement, false)
  assert.deepEqual(result.findings[0].opinions.map(item => [item.executorId, item.impact, item.evidence]), [
    ['session-one', 'crash', 'empty input'], ['session-two', 'none', 'caller guards input'],
  ])
})

test('agreement on a defect is not approval and silence is not a rebuttal', () => {
  const result = review({ ...input, results: [objection, { ...second, verdict: 'changes_requested', findings: [finding] }] })
  assert.equal(result.findings.length, 1)
  assert.equal(result.findings[0].opinions.length, 2)
  assert.equal(result.disagreement, false)
  assert.equal(result.passed, false)
  const split = review({ ...input, results: [objection, second] })
  assert.equal(split.disagreement, true)
  assert.equal(split.findings[0].disagreement, false)
})

test('nonterminal and failed receipts cannot contribute findings or a pass', () => {
  for (const status of ['timeout', 'failed', 'interrupted', 'pending', 'cancelled']) {
    const result = review({ ...input, results: [{ ...objection, status }, second] })
    assert.equal(result.reviews[0].status, status)
    assert.equal(result.complete, false)
    assert.equal(result.passed, false)
    assert.deepEqual(result.findings, [])
  }
})

test('quarantines mismatched or malformed reports without losing valid evidence', () => {
  for (const field of ['repositoryId', 'base', 'head']) {
    const result = review({ ...input, results: [objection, { ...second, [field]: 'c'.repeat(40) }] })
    assert.equal(result.reviews[1].status, 'scope_mismatch')
    assert.equal(result.findings.length, 1)
    assert.equal(result.complete, false)
  }
  for (const findings of [null, [finding], [{ ...finding, position: 'disputed', line: 0 }]]) {
    const result = review({ ...input, results: [first, { ...second, findings }] })
    assert.equal(result.reviews[1].status, 'invalid_report')
    assert.equal(result.passed, false)
  }
})

test('rejects ambiguous identity, stale generations, unsafe rosters and mutable refs', () => {
  for (const change of [
    { head: 'HEAD' }, { base: 'abc1234' }, { reviewers: reviewers.slice(0, 1) },
    { reviewers: [reviewers[0], { ...reviewers[1], readOnly: false }] },
    { reviewers: [reviewers[0], { ...reviewers[1], executorId: reviewers[0].executorId }], results: [] },
    { results: [first, first] }, { results: [{ ...first, generation: 1 }] },
    { results: [{ ...first, executorId: second.executorId }] }, { results: [{ ...first, task: 'other' }] },
  ]) assert.throws(() => review({ ...input, ...change }), /invalid_input/)
})

test('CLI emits JSON and fails closed on malformed input', () => {
  const script = fileURLToPath(new URL('./review.mjs', import.meta.url))
  for (const [stdin, code, expected] of [
    [JSON.stringify(input), 0, review(input)], ['{', 1, { error: 'invalid_input' }],
  ]) {
    const result = spawnSync(process.execPath, [script], { input: stdin, encoding: 'utf8' })
    assert.equal(result.status, code)
    assert.deepEqual(JSON.parse(result.stdout), expected)
  }
})
