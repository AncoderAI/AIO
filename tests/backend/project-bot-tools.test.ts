import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { initializeProject, scanFacts } from '../../research/tauri-spike/project-bot/onboarding'
import { instructions, projectPolicy, runSkill } from '../../research/tauri-spike/project-bot/tools'
import { githubEvidence, trackReceipt } from '../../research/tauri-spike/project-bot/tracking'
import { ProjectApprovals } from '../../research/tauri-spike/project-bot/approvals'

let root: string
const signal = new AbortController().signal
const authorize = async () => {}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'aio-tools-'))
  const bundled: Record<string, string> = {}
  for (const [tool, scripts] of Object.entries({ init: ['draft'], policy: ['policy'], git: ['track', 'status'], approvals: ['pending'] })) {
    const dir = 'research/tauri-spike/project-bot/skills/project-' + tool
    bundled[tool] = await readFile(dir + '/SKILL.md', 'utf8')
    for (const script of scripts) bundled[script + 'Script'] = await readFile(dir + '/scripts/' + script + '.mjs', 'utf8')
  }
  vi.stubGlobal('AIO_PROJECT_TOOLS', bundled)
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(root, { recursive: true, force: true })
})

it('loads only authorized project instructions and propagates script failures', async () => {
  for (const tool of ['init', 'policy', 'approvals', 'git']) expect(instructions(tool)).toContain('project-tool')
  expect(() => instructions('draftScript')).toThrow()
  await expect(runSkill('pending', {}, root, signal)).rejects.toThrow('invalid_snapshot')
  vi.unstubAllGlobals()
  expect(() => instructions('init')).toThrow()
})

it('PB09 scans tracked entries without leaking scripts, preserves edits, and honors cancellation and memory settings', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true })
  git('init')
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'private-value' } }))
  await writeFile(join(root, '.env'), 'private-value')
  await writeFile(join(root, 'README.md'), 'removed')
  git('add', 'package.json', '.env', 'README.md')
  await rm(join(root, 'README.md'))
  expect(await scanFacts(root, signal)).toEqual([{ kind: 'test', path: 'package.json', summary: 'npm run test' }])
  const stamp = join(root, 'stamp')
  const history: string[] = []
  let enabled = false
  const memory = { authorize, enabled: () => enabled, request: async (input: Record<string, unknown>) => {
    expect(enabled).toBe(true)
    if (input.action === 'versions') return { currentVersion: history.length, items: [{ content: '' }] }
    if (input.action === 'revision') return { content: history[Number(input.version) - 1] }
    if (input.action === 'put') {
      expect(input.expectedVersion).toBe(history.length)
      history.push(String(input.content))
    }
    return { path: input.path, version: history.length, content: history.at(-1) }
  } }
  const scan = () => initializeProject(root, stamp, memory, signal, 'scan')
  expect(await scan()).toMatchObject({ action: 'preview' })
  enabled = true
  const pending = scan()
  await initializeProject(root, stamp, memory, signal, 'cancel')
  await expect(pending).rejects.toThrow()
  expect(history).toHaveLength(0)
  expect(await scan()).toMatchObject({ action: 'create' })
  history.push(history[0] + '\nmanual')
  await writeFile(join(root, 'AGENTS.md'), 'private-value')
  git('add', 'AGENTS.md')
  expect(await scan()).toMatchObject({ action: 'update', version: 3 })
  expect(history[2]).toContain('manual')
  expect(history[2]).not.toContain('private-value')
})

it('PB10 reopens versioned preferences, rejects stale saves and resolves one-off overrides', async () => {
  const path = join(root, 'policy')
  const catalog = { agents: async () => [{ id: 'codex' as const, label: 'Codex', ready: true }],
    models: async () => [{ id: 'm', label: 'm', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }, { id: 'other', label: 'other' }] }
  const call = (data: Record<string, unknown>) => projectPolicy(path, root, data, catalog, signal, authorize)
  const changes = { agent: 'codex', model: 'm', reasoningEffort: 'high' }
  const update = { action: 'update', version: 0, role: 'executor', changes }
  await call(update)
  await expect(call(update)).rejects.toThrow('conflict')
  expect(await call({ action: 'resolve', role: 'executor', changes: { model: 'other' } }))
    .toEqual({ selection: { agent: 'codex', model: 'other' } })
  expect(await call({ action: 'read' })).toEqual({ version: 1, policy: { executor: changes } })
})

it('PB11 requires a live same-project receipt and consumes each native decision once', async () => {
  const approvals = new ProjectApprovals()
  const owns = async (cwd: string) => cwd === root
  const rows = [{ id: 'receipt', task: 'check', generation: 2, status: 'running' as const,
    cwd: root, agent: 'codex' as const, canContinue: false, updatedAt: '2026-12-28' }]
  const respond = vi.fn()
  let valid = true
  const offer = () => approvals.offer('p', 'receipt', { action: 'write', resource: 'a', risk: 'overwrite',
    valid: () => valid, respond }, vi.fn())
  for (const decision of ['approve', 'reject']) {
    offer()
    const requests = approvals.list('p', rows)
    const { pending } = await runSkill('pending', { projectId: 'p', requests }, root, signal)
    const id = pending[0].requestId
    expect(approvals.decorate('p', rows)[0].approvalId).toBe(id)
    await expect(approvals.decide('q', rows, id, decision, owns)).rejects.toThrow()
    await expect(approvals.decide('p', [], id, decision, owns)).rejects.toThrow()
    await expect(approvals.decide('p', rows, id, decision, async () => false)).rejects.toThrow()
    expect(respond).toHaveBeenCalledTimes(decision === 'approve' ? 0 : 1)
    const first = approvals.decide('p', rows, id, decision, owns)
    const replay = approvals.decide('p', rows, id, decision, owns)
    await expect(first).resolves.toEqual({ id, decision })
    await expect(replay).rejects.toThrow()
  }
  offer()
  const id = approvals.list('p', rows)[0].requestId
  valid = false
  await expect(approvals.decide('p', rows, id, 'approve', owns)).rejects.toThrow()
  expect(respond.mock.calls).toEqual([[true], [false]])
})

it('PB12 refreshes a local receipt without querying a different branch or accepting a stale scope', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true })
  git('init', '-b', 'current')
  await writeFile(join(root, 'README.md'), 'local')
  const row = { id: 'receipt', task: 'check', generation: 2, status: 'running' as const,
    cwd: root, agent: 'codex' as const, canContinue: false, updatedAt: '2026-12-28' }
  const verify = vi.fn(async () => {})
  await expect(trackReceipt('p', row, 'previous', signal, verify)).resolves.toMatchObject({
    workItemId: row.id, generation: 2, cwd: root, status: 'branch_changed',
    expectedBranch: 'previous', branch: 'current', changes: { untracked: 1 }, pr: null,
  })
  expect(verify).toHaveBeenCalledOnce()
  await expect(trackReceipt('p', row, 'previous', signal, async () => {
    throw new Error('Receipt revoked')
  })).rejects.toThrow('Receipt revoked')
})

it('PB12 rejects forks and ambiguous PRs and preserves failed checks', async () => {
  const pr = { url: 'https://github.com/a/b/pull/1', number: 1, isCrossRepository: false,
    state: 'OPEN', headRefName: 'topic', headRefOid: 'a'.repeat(40), statusCheckRollup: [{ name: 'test', conclusion: 'FAILURE' }] }
  const query = (rows: unknown[]) => githubEvidence('a/b', 'topic', rows)
  expect(query([pr, pr])).toBeUndefined()
  expect(query([{ ...pr, isCrossRepository: true }])).toBeUndefined()
  expect(query([pr])?.checks[0].state).toBe('failed')
  await expect(runSkill('status', {}, root, signal)).rejects.toThrow('not_repository')
})
