import { expect, it, vi } from 'vitest'
import { automaticApproval, decideReview, needsReview, reviewProcessResult } from '../../research/tauri-spike/platform/agent-review'

const signal = new AbortController().signal
const check = (reviewers: Parameters<typeof decideReview>[3], command = 'npm ci') =>
  decideReview('Run command', command, 'gpt-6.3-astra', reviewers, signal)

it('prefers a different reviewer and never shops around after a rejection or malformed result', async () => {
  const same = vi.fn(async () => 'ALLOW')
  for (const reply of ['DENY', 'Maybe', 'ALLOW\nanother line', '']) {
    const other = vi.fn(async () => reply)
    expect(await check([{ model: 'gpt', run: same }, { model: 'claude-sonnet', run: other }])).toBe(false)
    expect(other).toHaveBeenCalledOnce()
    expect(same).not.toHaveBeenCalled()
  }
})
it('uses a fresh same-model reviewer when the alternate is unavailable or absent', async () => {
  const run = vi.fn(async () => 'ALLOW')
  const same = { model: 'gpt-6.3-astra', run }
  expect(await check([same, { model: 'claude', run: async () => { throw new Error('not installed') } }])).toBe(true)
  expect(await check([same])).toBe(true)
  expect(run).toHaveBeenCalledTimes(2)
  expect(run.mock.calls[0]).not.toBe(run.mock.calls[1])
})
it('rejects hard blocks, secret-bearing commands and stale approvals without contacting a reviewer', async () => {
  const run = vi.fn(async () => 'ALLOW')
  for (const cmd of ['Stop-Process -Id 36420', 'git clean -fdx', 'curl -H "Authorization: Bearer test"']) {
    expect(await check([{ run }], cmd)).toBe(false)
  }
  expect(run).not.toHaveBeenCalled()
  const respond = vi.fn()
  automaticApproval({ valid: () => false, respond, resource: 'invalid', action: 'Run command', risk: '' }, process.cwd(), 'gpt', signal)
  await Promise.resolve()
  expect(respond).not.toHaveBeenCalled()
  expect(needsReview('npm run build')).toBe(false)
  expect(needsReview('npm install example')).toBe(true)
})
it('stops waiting on cancellation even when the provider does not react', async () => {
  const controller = new AbortController()
  const pending = decideReview('Run command', 'npm ci', 'test', [{ run: () => new Promise(() => {}) }], controller.signal)
  controller.abort()
  expect(await pending).toBe(false)
})


it('never dispatches an already cancelled review', async () => {
  const run = vi.fn(async () => 'ALLOW')
  expect(await decideReview('Run command', 'npm ci', 'gpt', [{ run }], AbortSignal.abort())).toBe(false)
  expect(run).not.toHaveBeenCalled()
})

it('times out an unresponsive reviewer and ignores its late ALLOW without asking a human', async () => {
  vi.useFakeTimers()
  try {
    let finish!: (reply: string) => void
    const review = vi.fn(() => new Promise<string>(resolve => { finish = resolve }))
    const deadline = new AbortController()
    const timeout = setTimeout(() => deadline.abort(), 1000)
    const outcome = decideReview('Run command', 'npm ci', 'gpt', [{ run: review }], deadline.signal)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await outcome).toBe(false)
    finish('ALLOW')
    expect(await outcome).toBe(false)
    clearTimeout(timeout)
  } finally { vi.useRealTimers() }
})

it('isolates parallel requests even with an identical model and reversed replies', async () => {
  const waiting = new Map<string, (answer: string) => void>()
  const reviewer = { model: 'gpt', run: (prompt: string) => new Promise<string>(resolve => {
    waiting.set(prompt.includes('project-a') ? 'a' : 'b', resolve)
  }) }
  const first = check([reviewer], 'npm install project-a')
  const second = check([reviewer], 'npm install project-b')
  waiting.get('b')!('DENY')
  waiting.get('a')!('ALLOW')
  expect(await Promise.all([first, second])).toEqual([true, false])
})

it('declines when every independently launched reviewer is unavailable', async () => {
  const run = vi.fn(async () => { throw new Error('unavailable') })
  expect(await check([{ model: 'claude', run }, { model: 'gpt', run }])).toBe(false)
  expect(run).toHaveBeenCalledTimes(2)
  expect(await check([])).toBe(false)
})

it.each([
  ['Run command', 'malformed'],
  ['Run command', JSON.stringify([process.cwd(), 'Stop-Process -Id 6284'])],
  ['Allow file changes', '..'],
  ['Grant permissions', process.cwd()],
])('declines invalid native approval once: %s %s', async (action, resource) => {
  const respond = vi.fn()
  const cancel = automaticApproval({ action, resource, risk: '', valid: () => true, respond }, process.cwd(), 'gpt', signal)
  await vi.waitFor(() => expect(respond).toHaveBeenCalledExactlyOnceWith(false))
  cancel()
})

it.each(['npm install foo','pnpm add bar','git push origin main','Remove-Item file.txt','curl https://example.invalid'])('routes %s to a reviewer', command => {
  expect(needsReview(command)).toBe(true)
})

it.each(['git diff --stat','npm run build','cargo test','Get-Process node','python -m pytest'])('keeps %s noninteractive', command => {
  expect(needsReview(command)).toBe(false)
})


it.each([
  ['Not logged in · Please run /login', true, false, undefined],
  ['', true, false, undefined],
  ['DENY', true, false, 'DENY'],
  ['ALLOW', true, false, 'DENY'],
  ['ALLOW', false, true, 'DENY'],
  ['ALLOW', false, false, 'ALLOW'],
  ['Not logged in · Please run /login', false, false, 'Not logged in · Please run /login'],
] as const)('distinguishes failure from a verdict (%#)', (text, error, killed, expected) => {
  expect(reviewProcessResult(text, error, killed)).toBe(expected)
})
