import { recommend } from '../../research/tauri-spike/project-bot/routing'
import { defaultBotModel } from '../../research/tauri-spike/bot-model'
import { automation } from '../../research/tauri-spike/project-bot/automation'
import { repositoryCatalog, repositoryChoice, repositoryLinks } from '../../research/tauri-spike/project-bot/repos'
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
  for (const [tool, scripts] of Object.entries({ init: ['draft'], policy: ['policy'], git: ['track', 'status'], approvals: ['pending'], automation: ['automation'], repos: ['plan', 'repository'], usage: [], routing: ['routing'] })) {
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
  for (const tool of ['init', 'policy', 'approvals', 'git', 'usage', 'repos', 'automation', 'routing']) expect(instructions(tool)).toContain('project-tool')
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

it('PB13 reserves once, replays native evidence and never retries an ambiguous outcome', async () => {
  const request = { requestId: 'a', action: 'create', agentId: 'codex', parameters: { timezone: 'UTC' } }
  const invoke = vi.fn(async () => ({ outcome: 'confirmed' as const, nativeId: 'one', state: 'active' }))
  const provider = { operations: async () => ['create', 'query'], invoke }
  const run = (input = request) => automation(root, 'p', root, input, signal, authorize, provider)
  expect(await automation(root, 'p', root, request, signal, authorize)).toMatchObject({ decision: 'unsupported' })
  await Promise.all([run(), run()])
  expect(await run()).toMatchObject({ decision: 'confirmed', nativeId: 'one' })
  expect(await run({ ...request, parameters: { timezone: 'other' } })).toMatchObject({ decision: 'conflict' })
  expect(invoke).toHaveBeenCalledTimes(1)
  invoke.mockRejectedValueOnce(new Error('disconnected'))
  const second = { ...request, requestId: 'b' }
  expect(await run(second)).toMatchObject({ decision: 'unknown' })
  expect(await run(second)).toMatchObject({ decision: 'unknown' })
  expect(invoke).toHaveBeenCalledTimes(2)
})

it('PB15 keeps same-name files isolated, rechecks branch and invalidates stale repository selections', async () => {
  const paths = ['api', 'ui'].map(name => join(root, name))
  for (const cwd of paths) {
    execFileSync('git', ['init', '-b', 'main', cwd], { windowsHide: true })
    await writeFile(join(cwd, 'index.ts'), cwd)
  }
  const grants = paths.map(cwd => ({ cwd, projectId: 'p' }))
  const catalog = () => repositoryCatalog('p', grants, async () => true, signal)
  const targets = await catalog()
  expect(targets).toHaveLength(2)
  const path = join(root, 'links.json')
  const { repositoryId, worktreeId, branch } = targets[1]
  const choice = { repositoryId, worktreeId, branch, version: 1 }
  const linked = await repositoryLinks(path, paths[0], targets, { action: 'link', repositoryId, version: 0 })
  const target = repositoryChoice(linked, choice)
  expect(await readFile(join(target.cwd, 'index.ts'), 'utf8')).toBe(paths[1])
  expect(() => repositoryChoice(linked, choice, paths[0])).toThrow()
  execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/next'], { cwd: paths[1], windowsHide: true })
  const changed = await repositoryLinks(path, paths[0], await catalog(), { action: 'list' })
  expect(() => repositoryChoice(changed, choice)).toThrow()
  await repositoryLinks(path, paths[0], targets, { action: 'unlink', repositoryId, version: 1 })
  const latest = await repositoryLinks(path, paths[0], targets, { action: 'list' })
  expect(() => repositoryChoice(latest, { ...choice, version: 2 })).toThrow()
  expect(await readFile(join(target.cwd, 'index.ts'), 'utf8')).toBe(paths[1])
  expect(await repositoryCatalog('p', grants, async () => false, signal)).toEqual([])
})

it('PB16 checks ordinary defaults, exclusive choices, capacity and quota without dispatch', async () => {
  const model = defaultBotModel('codex')!
  const agents = (['codex', 'pi', 'omp', 'grok-build'] as const).map(id => ({ id, label: id, ready: true }))
  const evidence = {
    agents, available: () => true, history: [], exhausted: async () => true,
    models: async (agent: string) => agent === 'codex'
      ? [{ id: model, label: model }, { id: 'other', label: 'Other' }]
      : [{ id: 'mixed', label: 'Mixed', description: 'a/one → b/astra', route: { candidates: 2, strategy: 'order' as const } },
        { id: 'plain', label: 'Plain' }],
  }
  const input = { task: 'review', prefer: 'price' }
  const report = await recommend(root, signal, input, {}, evidence)
  expect(report.eligible.map((row: { model: string }) => row.model)).toEqual([model, 'plain'])
  expect(report.comparison).toBe('unknown')
  expect(report.excluded).toContainEqual({ agent: 'omp', model: 'plain', reason: 'quota_exhausted' })
  const explicit = { agent: 'codex' as const, model: 'other' }
  expect((await recommend(root, signal, { ...input, ...explicit }, explicit, evidence)).eligible).toMatchObject([explicit])
  const policy = { agent: 'pi' as const, model: 'plain' }
  expect((await recommend(root, signal, input, policy, evidence)).eligible).toMatchObject([policy])
  expect((await recommend(root, signal, input, policy, { ...evidence, available: () => false })).eligible).toEqual([])
  expect((await recommend(root, signal, input, policy, { ...evidence, agents: [] })).eligible).toEqual([])
})
