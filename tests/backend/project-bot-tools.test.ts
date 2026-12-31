import { recommend } from '../../research/tauri-spike/project-bot/routing'
import { defaultBotModel } from '../../research/tauri-spike/contracts/bot-model'
import { automation } from '../../research/tauri-spike/project-bot/automation'
import { repositoryCatalog, repositoryChoice, repositoryLinks } from '../../research/tauri-spike/project-bot/repos'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { projectMemory } from '../../research/tauri-spike/project-memory/project-memory'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { initializeProject, scanFacts } from '../../research/tauri-spike/project-bot/onboarding'
import { instructions, metadataPath, projectPolicy, runSkill, withRegistryLock } from '../../research/tauri-spike/project-bot/tools'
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

it('PB09 keeps invalid package contents out of scan errors', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true })
  git('init')
  await writeFile(join(root, 'package.json'), 'PRIVATE_CANARY')
  git('add', 'package.json')
  await expect(scanFacts(root, signal)).rejects.toThrow(/^Invalid package\.json$/)
})

it('PB09 rejects a second scan during commit and releases the slot after a failed put', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true })
  git('init')
  await writeFile(join(root, 'README.md'), 'example')
  git('add', 'README.md')
  let enter!: () => void
  let finish!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const release = new Promise<void>(resolve => { finish = resolve })
  const memory = { authorize, enabled: () => true, request: async (input: Record<string, unknown>) => {
    if (input.action === 'versions') return { currentVersion: 0, items: [] }
    if (input.action !== 'put') throw new Error('Unexpected memory request')
    enter()
    await release
    throw new Error('ENOSPC')
  } }
  const call = (action: string) => initializeProject(root, join(root, 'stamp'), memory, signal, action)
  const saving = call('scan')
  await Promise.race([entered, saving.then(() => { throw new Error('Expected a put') })])
  try {
    await expect(call('cancel')).resolves.toEqual({ cancelled: false })
    await expect(call('preview')).rejects.toThrow('Project scan already active')
  } finally {
    finish()
    await expect(saving).rejects.toThrow('ENOSPC')
  }
  await expect(call('preview')).resolves.toMatchObject({ action: 'preview' })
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

it('PB09 skips tracked manifests covered by ignore rules before parsing', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true })
  git('init')
  await writeFile(join(root, 'package.json'), 'invalid')
  git('add', 'package.json')
  await writeFile(join(root, '.gitignore'), 'package.json\n')
  expect(await scanFacts(root, signal)).toEqual([])
})

it('PB09 rejects changed scan inputs during the last history read', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true })
  git('init')
  const manifest = join(root, 'package.json')
  await writeFile(manifest, JSON.stringify({ scripts: { test: 'example' } }))
  git('add', 'package.json')
  let reads = 0
  const memory = { authorize, enabled: () => true, request: async (input: Record<string, unknown>) => {
    expect(input.action).toBe('versions')
    if (++reads === 2) await writeFile(manifest, '{}')
    return { currentVersion: 0, items: [] }
  } }
  await expect(initializeProject(root, join(root, 'stamp'), memory, signal, 'scan'))
    .rejects.toThrow('Scan inputs changed')
})

it('PB09 skips tracked junctions and multiply linked manifests', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true })
  git('init')
  await mkdir(join(root, 'src'))
  await writeFile(join(root, 'src', 'index.ts'), '')
  await writeFile(join(root, 'package.json'), 'invalid')
  git('add', 'src', 'package.json')
  await rm(join(root, 'src'), { recursive: true })
  await mkdir(join(root, 'private'))
  await symlink(join(root, 'private'), join(root, 'src'), 'junction')
  await link(join(root, 'package.json'), join(root, 'secret'))
  expect(await scanFacts(root, signal)).toEqual([])
})

it('PB09 reconciles a lost put response across three rescans without a stamp', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true })
  git('init')
  await writeFile(join(root, 'README.md'), 'example')
  git('add', 'README.md')
  const path = 'onboarding/overview'
  const db = join(root, 'memory.sqlite')
  const run = (input: Record<string, unknown>) => projectMemory(db, 'a', input)
  let puts = 0
  const scan = () => initializeProject(root, join(root, 'stamp'), {
    authorize, enabled: () => true, request: async input => {
      const result = run(input)
      if (input.action === 'put') {
        puts++
        throw new Error('ECONNRESET')
      }
      return result
    },
  }, signal, 'scan')
  await expect(scan()).rejects.toThrow('ECONNRESET')
  expect(run({ action: 'read', path })).toMatchObject({ version: 1 })
  await expect(scan()).resolves.toMatchObject({ action: 'preview' })
  run({ action: 'put', path, content: 'manual', expectedVersion: 1 })
  for (let i = 0; i < 2; i++) await expect(scan()).resolves.toMatchObject({ action: 'preview' })
  expect(puts).toBe(1)
  expect(run({ action: 'read', path })).toMatchObject({ version: 2, content: 'manual' })
  expect(projectMemory(db, 'b', { action: 'versions', path })).toMatchObject({ currentVersion: 0 })
  await expect(readFile(join(root, 'stamp'))).rejects.toMatchObject({ code: 'ENOENT' })
}, 20000)

it('PB10 fences a second policy writer and rechecks versions after releasing the lock', async () => {
  const path = join(root, 'policy')
  const catalog = { agents: async () => [{ id: 'codex' as const, label: 'Codex', ready: true }],
    models: async () => [] }
  const call = (data: Record<string, unknown>) => projectPolicy(path, root, data, catalog, signal, authorize)
  const update = { action: 'update', role: 'executor', version: 0, changes: { agent: 'codex' } }
  await withRegistryLock(path, async () => {
    await expect(call(update)).rejects.toThrow(/locked|conflict/i)
    await expect(call({ action: 'read' })).resolves.toEqual({ version: 0, policy: {} })
  })
  await expect(call({ ...update, role: 'coordinator' })).resolves.toMatchObject({ version: 1 })
  await expect(call(update)).rejects.toThrow('conflict')
  await expect(call({ ...update, version: 1 })).resolves.toEqual({
    version: 2, policy: { coordinator: update.changes, executor: update.changes },
  })
})

it('PB10 rejects corrupt snapshots without silently resetting the policy', async () => {
  const path = join(root, 'policy')
  const catalog = { agents: async () => [], models: async () => [] }
  for (const raw of ['null', '{"version":"1","policy":{}}', '{"version":-1,"policy":{}}', '{"version":1,"policy":[]}',
    ...[{ executor: false }, { coordinator: 'pi' }, { executor: [] }, { unknown: {} }, { executor: null },
      { executor: { model: 'orphan' } }, { coordinator: { agent: 'pi', model: null } }]
      .map(policy => JSON.stringify({ version: 0, policy }))]) {
    await writeFile(path, raw)
    await expect(projectPolicy(path, root, { action: 'read' }, catalog, signal, authorize))
      .rejects.toThrow('Invalid project policy record')
    await expect(projectPolicy(path, root, { action: 'update', role: 'executor', version: 0,
      changes: { agent: null } }, catalog, signal, authorize)).rejects.toThrow('Invalid project policy record')
    expect(await readFile(path, 'utf8')).toBe(raw)
  }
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

it('PB12 drops a refresh when origin changes at the same branch and commit', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true })
  git('init', '-b', 'topic')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    'commit', '--allow-empty', '-m', 'base')
  // Non-GitHub origins exercise the same identity check without launching gh.
  git('remote', 'add', 'origin', 'https://example.invalid/first.git')
  const row = { id: 'receipt', task: 'check', generation: 1, status: 'running' as const,
    cwd: root, agent: 'codex' as const, canContinue: false, updatedAt: '2026-12-28' }
  await expect(trackReceipt('p', row, 'topic', signal, async () => {
    git('remote', 'set-url', 'origin', 'https://example.invalid/second.git')
  })).rejects.toThrow('Origin changed during refresh')
  await expect(trackReceipt('p', row, 'topic', signal, authorize)).resolves.toMatchObject({
    status: 'unknown', branch: 'topic', pr: null,
  })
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

it('PB13 treats incomplete or null intent files as unknown without invoking the provider', async () => {
  const request = { requestId: 'incomplete', action: 'create', agentId: 'codex' }
  const id = createHash('sha256').update(JSON.stringify(request.requestId)).digest('hex')
  const path = metadataPath(root, 'p', 'automation-' + id)
  const invoke = vi.fn(async () => ({ outcome: 'rejected' as const }))
  const provider = { operations: async () => ['create', 'query'], invoke }
  const run = () => automation(root, 'p', root, request, signal, authorize, provider)
  expect(await run()).toMatchObject({ decision: 'rejected' })
  for (const raw of ['null', '{']) {
    await writeFile(path, raw)
    expect(await run()).toEqual({ decision: 'unknown', canQuery: true })
    expect(await readFile(path, 'utf8')).toBe(raw)
  }
  expect(invoke).toHaveBeenCalledOnce()
})

it.each(['UTC', 'Asia/Shanghai'])('PB13 reconciles a completed reservation race (%s)', async timezone => {
  const request = { requestId: 'race', action: 'create', agentId: 'codex', parameters: { timezone: 'UTC' } }
  const invoke = vi.fn(async () => ({ outcome: 'confirmed' as const, nativeId: 'winner', state: 'active' }))
  const provider = { operations: async () => ['create', 'query'], invoke }
  const win = async () => {
    expect(await automation(root, 'p', root, request, signal, authorize, provider))
      .toMatchObject({ decision: 'confirmed', nativeId: 'winner' })
  }
  // The outer request has read ENOENT. Finish the winner before the outer wx.
  const result = await automation(root, 'p', root, { ...request, parameters: { timezone } }, signal, win, provider)
  expect(result).toMatchObject(timezone === 'UTC'
    ? { decision: 'confirmed', nativeId: 'winner' } : { decision: 'conflict' })
  expect(invoke).toHaveBeenCalledOnce()
})

it('PB13 reserves once, replays native evidence and never retries an ambiguous outcome', async () => {
  const request = { requestId: 'a', action: 'create', agentId: 'codex', parameters: { timezone: 'UTC' } }
  const invoke = vi.fn(async () => ({ outcome: 'confirmed' as const, nativeId: 'one', state: 'active' }))
  const provider = { operations: async () => ['create', 'query'], invoke }
  const run = (input = request) => automation(root, 'p', root, input, signal, authorize, provider)
  expect(await automation(root, 'p', root, request, signal, authorize)).toMatchObject({ decision: 'unsupported' })
  await Promise.all([run(), run()])
  expect(await run()).toMatchObject({ decision: 'confirmed', nativeId: 'one' })
  const disabled = vi.fn(async () => { throw new Error('Selected Agent unavailable') })
  expect(await automation(root, 'p', root, request, signal, disabled)).toMatchObject({ decision: 'confirmed', nativeId: 'one' })
  expect(disabled).not.toHaveBeenCalled()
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

it('PB16 resolves an omitted routing agent against the saved executor and its live models', async () => {
  const path = join(root, 'policy')
  const agents = [{ id: 'pi' as const, label: 'PI', ready: true }]
  const model = 'magpie/review'
  const models = vi.fn(async () => [{ id: model, label: 'Review', description: 'provider/plain',
    route: { candidates: 1, strategy: 'order' as const } }])
  const catalog = { agents: async () => agents, models }
  const policy = (data: Record<string, unknown>) => projectPolicy(path, root, data, catalog, signal, authorize)
  await policy({ action: 'update', version: 0, role: 'executor', changes: { agent: 'pi', model } })
  const resolve = () => policy({ action: 'resolve', role: 'executor', changes: { agent: undefined, model: undefined } })
  const { selection } = await resolve()
  expect(selection).toEqual({ agent: 'pi', model })
  const evidence = { agents, models, history: [], available: () => true, exhausted: async () => undefined }
  const input = { task: 'review', prefer: 'price' }
  expect((await recommend(root, signal, input, selection, evidence)).eligible).toMatchObject([{ ...selection, price: null }])
  models.mockResolvedValue([])
  expect((await recommend(root, signal, input, selection, evidence)).eligible).toEqual([])
  await expect(resolve()).rejects.toThrow('model_unavailable')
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

it('PB09 rejects a deleted revision or branch switch before the initial put', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true })
  git('init', '-b', 'topic')
  await writeFile(join(root, 'README.md'), 'example')
  git('add', 'README.md')
  let version = 0
  const request = vi.fn(async ({ action }: Record<string, unknown>) => {
    expect(action).toBe('versions')
    return { currentVersion: version, items: [] }
  })
  for (const changeBranch of [false, true]) {
    version = 0
    let calls = 0
    const memory = { enabled: () => true, request, authorize: async () => {
      if (++calls !== 2) return
      if (changeBranch) git('symbolic-ref', 'HEAD', 'refs/heads/other')
      else version = 2
    } }
    await expect(initializeProject(root, join(root, 'stamp'), memory, signal, 'scan'))
      .rejects.toThrow(changeBranch ? 'Branch changed' : 'Draft changed')
  }
  await expect(readFile(join(root, 'stamp'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('PB12 never assigns the PR head to unbound approvals or old successful checks', async () => {
  const head = 'a'.repeat(40)
  const target = { workItemId: 'r', repositoryId: 'a/b', worktreeId: 'w', branch: 'topic' }
  const local = { branch: 'topic', head, detached: false, dirty: false,
    changes: { staged: 0, unstaged: 0, untracked: 0, conflicts: 0 } }
  for (const headSha of [undefined, 'b'.repeat(40), head]) {
    const remote = githubEvidence('a/b', 'topic', [{ number: 1, url: 'https://github.com/a/b/pull/1',
      isCrossRepository: false, state: 'OPEN', headRefName: 'topic', headRefOid: head, reviewDecision: 'APPROVED',
      statusCheckRollup: [{ name: 'ci', headSha, conclusion: 'SUCCESS' }] }])
    const report = await runSkill('track', { target, local, remote }, root, signal)
    expect(report.pr).toMatchObject({ review: 'unknown', ci: { state: headSha === head ? 'passed' : 'unknown' } })
  }
})

it('PB13 checks fresh query targets and state without persisting query results', async () => {
  const input = { requestId: 'q', action: 'query', agentId: 'pi', nativeId: 'n' }
  const invoke = vi.fn(async () => ({ outcome: 'confirmed' as const, nativeId: 'n', state: 'active', raw: 'private' }))
  const provider = { operations: async () => ['query'], invoke }
  const query = () => automation(root, 'p', root, input, signal, authorize, provider)
  invoke.mockResolvedValueOnce({ outcome: 'confirmed', nativeId: 'other', state: 'active', raw: '' })
    .mockResolvedValueOnce({ outcome: 'confirmed', nativeId: 'n', state: '', raw: '' })
  expect(await query()).toEqual({ decision: 'unknown', canQuery: true })
  expect(await query()).toEqual({ decision: 'unknown', canQuery: true })
  expect(await query()).toEqual({ decision: 'confirmed', nativeId: 'n', state: 'active' })
  expect(invoke).toHaveBeenCalledTimes(3)
})

it('PB16 stops quota probes on cancellation and ignores mutable management timestamps', async () => {
  const controller = new AbortController()
  const exhausted = vi.fn(async () => {
    controller.abort()
    return false
  })
  const input = { task: 'review', prefer: 'latency' }
  const available = vi.fn(() => true)
  const evidence = { agents: [{ id: 'omp' as const, label: 'OMP', ready: true }], exhausted, available,
    models: async () => ['a', 'b'].map(id => ({ id, label: id })),
    history: [{ agent: 'omp', model: 'a', status: 'idle', generation: 1, task: 'review',
      createdAt: '2026-12-01', updatedAt: '2026-12-29' }] }
  await expect(recommend(root, controller.signal, input, {}, evidence)).rejects.toThrow()
  expect(exhausted).toHaveBeenCalledOnce()
  const report = await recommend(root, signal, input, {}, { ...evidence, exhausted: async () => false })
  expect(available).toHaveBeenCalledOnce()
  expect(report).toMatchObject({ comparison: 'unknown', best: [], eligible: [{ latency: null }, { latency: null }] })
})
