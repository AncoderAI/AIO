// Run from the repository root with node --test tests/backend/project-bot-r4.test.mjs
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { projectBuildManifest } from '../../research/tauri-spike/project-bot/build-manifest.mjs'
import { readProjectDefines } from '../../research/tauri-spike/project-bot/build-skills.mjs'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const spike = join(repo, 'research/tauri-spike')
const require = createRequire(import.meta.url)
const signal = new AbortController().signal

test('R4 Agent discovery, creation and offline restart use only a platform extension', async t => {
  const root = await scratch(t)
  const api = await bundle(root, 'agent', {
    'contracts/plugins/providers.ts': source => replace(source, 'const providers = [', `const providers = [
      { id: 'future', name: 'Future', transport: 'sdk', minHostApi: 1, menu: 6, handoff: 6 },`),
  })
  const agent = { id: 'future', label: 'Future', ready: true }
  const starts = []
  const restart = () => new api.ProjectBotLifecycle(join(root, 'bots.json'), {
    active: () => [], sessions: async () => [], sessionId: () => 'coding:future',
    start: async options => {
      starts.push(options.pluginId)
      return { ...options, id: 'job' }
    },
    waitForSession: async job => ({ ...job, resume: 'future' }),
  })
  let lifecycle = restart()
  const { project } = await serve(t, root, api, {
    catalog: { listAgents: async () => [agent], listModels: async () => [{ id: 'small', label: 'Small' }] },
    manageProjectBot: (...args) => lifecycle.manage(...args),
  })
  const response = await request(project, 'project-agents')
  assert.deepEqual(await response.json(), { agents: [agent] })
  const manage = body => cli(api, project, 'project-bot-manage', body)
  const input = { action: 'create', agent: agent.id, model: 'small', name: 'Audit', reason: 'Check', prompt: 'Check' }
  const created = await manage(input)
  assert.equal(created.agent, agent.id)
  assert.ok(created.generation)
  agent.ready = false
  const saved = { pluginId: 'future', resume: 'native', projectId: 'p', cwd: root, conversationId: 'audit',
    worktreeId: 'w', prompt: 'Check', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }
  const history = join(root, 'offline.json')
  await writeFile(history, JSON.stringify({ version: 1, bindings: [saved], pending: [saved] }))
  assert.equal(await new api.BotConversationIndex(history).find('future', 'native', root, 'p'), 'audit')
  assert.equal((await new api.HeadlessWorktreeRecovery(history).list())[0].pluginId, 'future')
  assert.equal(api.parseWorktreeName('future-bot-0123abcd').agent, 'future')
  assert.equal(api.parseBotHandoffFrom('future'), 'future')
  assert.equal(api.TERMINAL_AGENTS.includes('future'), false)
  lifecycle = restart()
  assert.deepEqual((await manage({ action: 'list' })).bots, [created])
  await assert.rejects(manage({ ...input, name: 'Second' }), /agent is unavailable/)
  assert.deepEqual(starts, ['future'])
})

test('R4 renamed execution state preserves historical turns, routing evidence and takeover across reload', async t => {
  const root = await scratch(t)
  const original = await bundle(root, 'original')
  const updated = await bundle(root, 'updated', {
    'bots/named-bot-tasks.ts': renameIdle,
  })
  const ownerId = 'project:fixture'
  const path = join(root, 'tasks.json')
  const createdAt = '2026-01-01T00:00:00Z'
  const first = { generation: 1, updatedAt: '2026-01-01T00:00:05Z', status: 'completed', result: 'first' }
  const task = {
    ownerId, cwd: root, projectId: 'p', agent: 'pi', task: 'audit', status: 'idle',
    generation: 2, previous: [first], lastResult: 'second', createdAt, updatedAt: '2026-01-02T00:00:00Z',
  }
  // A running sibling forces the real recovery writer to persist both records.
  const state = JSON.stringify({ version: 2, tasks: [task, { ...task, task: 'lost', status: 'running' }] })
  async function replay(api, internal) {
    await writeFile(path, state)
    const load = () => new api.NamedBotTaskService(path, {})
    const namedTasks = load()
    const rows = await namedTasks.listResults(ownerId, true)
    assert.equal(namedTasks.state.tasks[0].status, internal)
    assert.equal(JSON.parse(await readFile(path, 'utf8')).tasks[0].status, 'idle')
    assert.deepEqual(rows.filter(row => row.task === 'audit').map(row => [row.generation, row.status, row.result]),
      [[1, 'completed', 'first'], [2, 'completed', 'second']])
    assert.equal(rows.find(row => row.task === 'lost' && row.generation === 2).unconfirmed, true)
    const history = await namedTasks.list(ownerId)
    const route = await api.recommend(root, signal, { task: 'audit', prefer: 'latency' }, {}, {
      history, agents: [{ id: 'pi', ready: true }], models: async () => [{ id: 'a' }, { id: 'b' }],
      available: () => true,
    })
    assert.deepEqual(route.eligible.map(row => row.latency), [null, null])
    assert.equal(route.comparison, 'unknown')
    await namedTasks.close()
    const restored = load()
    assert.deepEqual(await restored.listResults(ownerId, true), rows)
    const scope = { ownerId, cwd: root, projectId: 'p' }
    const takeover = generation => api.assertTakeoverGeneration({ namedTasks: restored }, scope,
      { action: 'takeover', kind: 'task', task: task.task, generation, reason: 'Review' }, signal)
    await assert.rejects(takeover(1), /stale/)
    await takeover(2)
    const controlPath = join(root, internal + '.json')
    const control = new api.ProjectBotControl(controlPath)
    const target = { kind: 'task', task: task.task }
    await control.manage(scope, { ...target, action: 'takeover', generation: 2, reason: 'Review' })
    const reopened = new api.ProjectBotControl(controlPath)
    await assert.rejects(reopened.assertManagement(scope, target, 2), /original session/)
    await reopened.manage(scope, { ...target, action: 'release', generation: 2, reason: 'Done' })
    await reopened.assertManagement(scope, target, 2)
    await restored.close()
    return { history, rows, route }
  }
  const before = await replay(original, 'idle')
  assert.deepEqual(await replay(updated, 'settled'), before)
})

test('R4 packaged PB summary runs from the CLI only for a project token', async t => {
  const root = await scratch(t)
  const define = await summaryAssets(root)
  const api = await bundle(root, 'summary', {
    'project-bot/tools.ts': source => {
      const help = replace(source, "'dependencies'].includes(name)", "'dependencies', 'summary'].includes(name)")
      return replace(help, "runSkill(name: 'draft'", "runSkill(name: 'summary' | 'draft'")
    },
    'project-bot/dispatch.ts': summaryDispatch,
  }, define)
  let calls = 0
  let reads = 0
  let checks = 0
  const { project, ordinary } = await serve(t, root, api, {
    projectTool: async ({ projectId, cwd }, data, abort) => {
      calls++
      assert.equal(projectId, 'p')
      assert.equal(cwd, root)
      assert.ok(api.isRestrictedTool(data.tool))
      return api.dispatchProjectTool(data, api.instructions(data.tool), projectId, cwd, abort, {
        authorize: async () => { checks++ },
        approvals: async () => {
          reads++
          return { rows: [{ status: 'running', task: 'private' }, { status: 'completed' }], requests: [] }
        },
      })
    },
  })
  const input = { tool: 'summary', action: 'read' }
  const denied = await request(ordinary, 'project-tool', input)
  assert.equal(denied.status, 403)
  assert.match((await denied.json()).error, /Project Bot token/)
  assert.equal(calls, 0)
  const run = body => cli(api, project, 'project-tool', body)
  assert.deepEqual(await run({ ...input, action: 'help' }), { instructions: summaryHelp })
  await assert.rejects(run({ ...input, projectId: 'foreign' }))
  await assert.rejects(run({ ...input, action: 'write' }))
  assert.deepEqual(await run(input), { total: 2, running: 1 })
  assert.deepEqual([reads, checks], [1, 1])
})

test('R4 reversing overview order leaves current generation and project isolation intact', async t => {
  const root = await scratch(t)
  const baseline = await bundle(root, 'baseline')
  const reversed = await bundle(root, 'reversed', {
    'src/lib/project-bot.ts': source => replace(source, 'return { items, counts }', 'return { items: items.reverse(), counts }'),
  })
  const row = { source: 'agent', task: 'audit', agent: 'pi', status: 'completed', canContinue: false }
  const old = { ...row, id: 'old', generation: 1, updatedAt: '2026-01-02T00:00:00Z' }
  const latest = { ...row, id: 'latest', generation: 2, updatedAt: '2026-01-01T00:00:00Z' }
  const other = { ...old, id: 'other', task: 'build', status: 'failed' }
  async function exercise(api, file) {
    const results = new api.ProjectResults(new api.ProjectActivity(), () => {})
    await results.restore(join(root, file))
    const rows = [{ ...latest, unconfirmed: true }, other, old]
    // Deliberately collide even on receipt IDs across projects.
    const history = { listResults: async () => rows }
    const owns = async () => true
    const accept = ({ id, generation }) => results.accept('p', root, { id, generation }, history, owns)
    await assert.rejects(accept(old), /confirmed/)
    await assert.rejects(accept(latest), /confirmed/)
    rows[0] = latest
    const order = api.projectBotOverview(rows).items.map(item => item.latest.id)
    await assert.rejects(accept(old), /confirmed/)
    assert.deepEqual(await accept(latest), { id: 'latest', generation: 2, accepted: true })
    const accepted = async project => (await results.read(project, root, 0, history, owns)).rows
      .filter(item => item.accepted).map(item => item.id)
    assert.deepEqual(await accepted('p'), ['latest'])
    assert.deepEqual(await accepted('q'), [])
    return order
  }
  const order = await exercise(baseline, 'a.json')
  assert.equal(order.length, 2)
  assert.deepEqual(await exercise(reversed, 'b.json'), order.reverse())
})

async function scratch(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pb-r4-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function serve(t, root, api, options) {
  const control = new api.BotControlService(undefined, {
    directory: root, projectControl: new api.ProjectBotControl(join(root, 'control.json')), ...options,
  })
  t.after(() => control.stop())
  const project = await control.prepare(root, 'p', api.projectBotConversationId('p'), undefined, undefined, { projectBot: true })
  const ordinary = await control.prepare(root, 'p', 'ordinary')
  return { project: project.env, ordinary: ordinary.env }
}

function request(env, route, body) {
  return fetch(env.AIO_BOT_API_URL + '/v1/' + route, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + env.AIO_BOT_CAPABILITY, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function cli(api, env, command, body) {
  const stdin = Readable.from([JSON.stringify(body)])
  return JSON.parse(await api.runBotCli([command, '--stdin', '--json'], env, stdin))
}

function replace(source, anchor, replacement) {
  assert.equal(source.split(anchor).length, 2, 'Expected one source anchor: ' + anchor)
  return source.replace(anchor, () => replacement)
}

// Change only the platform's in-memory vocabulary. Preserve the wire and storage formats.
function renameIdle(source) {
  let code = replace(source, "status: value.status === 'running' ? 'failed' : value.status,",
    "status: value.status === 'running' ? 'failed' : value.status === 'idle' ? 'settled' : value.status,")
  code = replace(code, "task.status === 'idle' ? 'completed'", "task.status === 'settled' ? 'completed'")
  code = code.replaceAll("task.status = 'idle'", "task.status = 'settled'")
  code = replace(code, 'return { ...visible }',
    "return { ...visible, status: visible.status === 'settled' ? 'idle' : visible.status }")
  return replace(code, 'JSON.stringify(this.state, null, 2)',
    "JSON.stringify(this.state, (key, value) => key === 'status' && value === 'settled' ? 'idle' : value, 2)")
}

const summaryHelp = 'Use project-tool with {"tool":"summary","action":"read"} to count project receipts.'

async function summaryAssets(root) {
  const skills = join(root, 'skills')
  await cp(join(spike, 'project-bot/skills'), skills, { recursive: true })
  const folder = join(skills, 'project-summary')
  await mkdir(join(folder, 'scripts'), { recursive: true })
  await writeFile(join(folder, 'SKILL.md'), summaryHelp)
  await writeFile(join(folder, 'scripts/summary.mjs'), `
    import { readFileSync } from 'node:fs'
    const statuses = JSON.parse(readFileSync(0, 'utf8'))
    console.log(JSON.stringify({ total: statuses.length, running: statuses.filter(s => s === 'running').length }))
  `)
  const define = await readProjectDefines(skills, {
    ...projectBuildManifest, tools: [...projectBuildManifest.tools, ['summary', ['summary']]],
  })
  await rm(skills, { recursive: true })
  return define
}

function summaryDispatch(source) {
  const fields = replace(source, 'const fields = {', 'const fields = { summary: [],')
  return replace(fields, 'switch (tool) {', `switch (tool) {
    case 'summary': {
      if (action !== 'read') break
      const { rows } = await host.approvals()
      return checked(await runSkill('summary', rows.map(row => row.status), cwd, signal))
    }`)
}

// Bundle the real control server, CLI and PB modules. Only the named sources may change.
async function bundle(root, name, changes = {}, define = undefined) {
  const outfile = join(root, name + '.cjs')
  const pending = new Map(Object.entries(changes).map(([file, edit]) => [
    resolve(file.startsWith('src/') ? repo : spike, file), edit,
  ]))
  await build({
    stdin: {
      resolveDir: spike, loader: 'ts',
      contents: `
        export { BotConversationIndex } from './bots/bot-conversation-index'
        export { HeadlessWorktreeRecovery } from './headless/headless-worktree-recovery'
        export { parseBotHandoffFrom } from './headless/headless-service'
        export { parseWorktreeName, TERMINAL_AGENTS } from './contracts/plugins/providers'
        export { BotControlService } from './bots/bot-control'
        export { runBotCli } from './bots/bot-cli'
        export { projectBotConversationId } from './contracts/bot-conversation'
        export { NamedBotTaskService } from './bots/named-bot-tasks'
        export { ProjectActivity } from './projects/project-activity'
        export { ProjectBotControl, assertTakeoverGeneration } from './project-bot/control'
        export { ProjectBotLifecycle } from './project-bot/lifecycle'
        export { ProjectResults } from './project-bot/results'
        export { recommend } from './project-bot/routing'
        export { instructions } from './project-bot/tools'
        export { dispatchProjectTool, isRestrictedTool } from './project-bot/dispatch'
        export { projectBotOverview } from '../../src/lib/project-bot'
      `,
    },
    bundle: true, platform: 'node', format: 'cjs', target: 'node24', outfile,
    define: define ?? await readProjectDefines(),
    plugins: [{
      name: 'r4-fixture',
      setup(builder) {
        // Match prepare-workbench.mjs for model metadata consumers.
        builder.onResolve({ filter: /^prime-agent-ai$/ }, ({ importer }) => {
          if (!importer.endsWith('model-catalog-cli.ts') && importer !== join(spike, 'usage/pricing.ts')) return
          return { path: fileURLToPath(new URL('./models.js', import.meta.resolve('prime-agent-ai'))) }
        })
        builder.onLoad({ filter: /\.ts$/ }, async ({ path }) => {
          const edit = pending.get(path)
          if (!edit) return
          pending.delete(path)
          return { loader: 'ts', contents: edit(await readFile(path, 'utf8')) }
        })
      },
    }],
  })
  assert.deepEqual([...pending.keys()], [])
  return require(outfile)
}
