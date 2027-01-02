import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { BotControlService } from '../bots/bot-control'
import { NamedBotTaskService, type NamedBotTaskAgent, type NamedBotTaskRunner } from '../bots/named-bot-tasks'
import { GrokBuildProvider } from '../cli-plugins/grok-build/client'

const profile = process.argv[2]
const cwd = process.argv[3]
const outfile = process.argv[4]
if (!profile || !cwd || !outfile) throw new Error('Usage: .verify-bot.cjs <profile> <cwd> <outfile>')

const cli = join(__dirname, 'aio-bot-cli.cjs')
const work = join(outfile + '.state')
const statePath = join(work, 'named-bot-tasks-v1.json')

const provider = new GrokBuildProvider(profile)
const launches = new Map<string, {
  startedAt: number
  finishedAt?: number
  nativeId?: string
  ok?: boolean
  error?: string
}>()

function taskNameFromPrompt(prompt: string) {
  return /\[verifyTask=([^\]]+)\]/.exec(prompt)?.[1]
}

const runner: NamedBotTaskRunner = async (turn) => {
  const task = taskNameFromPrompt(turn.prompt)
  const record = task ? launches.get(task) : undefined
  if (record && record.startedAt === 0) record.startedAt = Date.now()
  try {
    const result = await provider.run({
      executable: process.execPath,
      cwd: turn.cwd,
      prompt: turn.prompt,
      model: turn.model,
      nativeId: turn.resume,
      role: 'bot',
      signal: turn.signal,
      environment: turn.environment,
      onNativeSession: (value) => {
        if (record) record.nativeId = value
        turn.onResume(value)
      },
      onDelta: turn.onDelta,
      onActivity: turn.onActivity,
      onProgress: turn.onProgress,
    })
    turn.onResume(result.nativeId)
    if (record) {
      record.nativeId = result.nativeId
      record.ok = true
      record.finishedAt = Date.now()
    }
    return { text: result.text, resume: result.nativeId }
  } catch (error) {
    if (record) {
      record.ok = false
      record.error = error instanceof Error ? error.message : String(error)
      record.finishedAt = Date.now()
    }
    throw error
  }
}

const runners = {
  omp: async () => { throw new Error('unused') },
  claude: async () => { throw new Error('unused') },
  codex: async () => { throw new Error('unused') },
  pi: async () => { throw new Error('unused') },
  'grok-build': runner,
} as Record<NamedBotTaskAgent, NamedBotTaskRunner>

const namedTasks = new NamedBotTaskService(statePath, runners)
const control = new BotControlService(undefined, {
  directory: join(work, 'queues'),
  createWorkspace: async (workspace) => ({ cwd: workspace, projectId: 'verify-project' }),
  namedTasks,
})

function maxOverlap(records: Array<{ startedAt: number; finishedAt?: number }>) {
  const events: Array<[number, number]> = []
  for (const record of records) {
    if (record.startedAt > 0 && record.finishedAt) events.push([record.startedAt, 1], [record.finishedAt, -1])
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let active = 0
  let max = 0
  for (const [, delta] of events) {
    active += delta
    max = Math.max(max, active)
  }
  return max
}

async function runCliTask(task: string, env: NodeJS.ProcessEnv) {
  const prompt = `Reply with exactly one word: READY. Do not use tools. [verifyTask=${task}]`
  const startedAt = Date.now()
  return await new Promise<{ task: string; exitCode: number | null; wallMs: number; parsed?: unknown; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [
      cli, 'task-start', task, 'grok-build', prompt,
      '--model', 'grok-4.7', '--timeout-ms', '180000', '--json',
    ], { env, cwd, windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    child.on('close', (exitCode) => {
      let parsed: unknown
      try {
        const lines = stdout.trim().split(/\r?\n/).filter(Boolean)
        parsed = JSON.parse(lines[lines.length - 1] ?? '')
      } catch { /* keep raw output */ }
      resolve({ task, exitCode, wallMs: Date.now() - startedAt, parsed, stdout: stdout.trim(), stderr: stderr.trim() })
    })
  })
}

async function batch(label: string, count: number, env: NodeJS.ProcessEnv, ownerId: string) {
  const names = Array.from({ length: count }, (_, index) => `${label}-${index}`)
  for (const name of names) launches.set(name, { startedAt: 0 })
  const batchStartedAt = Date.now()
  const results = await Promise.all(names.map(name => runCliTask(name, env)))
  const batchFinishedAt = Date.now()
  await namedTasks.list(ownerId)
  const state = JSON.parse(await readFile(statePath, 'utf8')) as {
    tasks: Array<{ ownerId: string; task: string; agent: string; model?: string; status: string; resume?: string; error?: string; lastResult?: string }>
  }
  const bindings = []
  for (const task of names) {
    const saved = state.tasks.find(row => row.ownerId === ownerId && row.task === task)
    let binding: Record<string, unknown> | undefined
    if (saved?.resume) {
      try {
        const session = JSON.parse(await readFile(join(profile, 'grok-build-sessions', saved.resume + '.json'), 'utf8')) as { storeId?: string }
        binding = {
          nativeId: saved.resume,
          storeId: session.storeId ?? null,
          storeExists: session.storeId ? existsSync(join(profile, 'grok-build-sdk', 'sessions', session.storeId)) : null,
        }
      } catch (error) {
        binding = { nativeId: saved.resume, error: error instanceof Error ? error.message : String(error) }
      }
    }
    const launch = launches.get(task) ?? { startedAt: 0 }
    bindings.push({
      task,
      ownerId: saved?.ownerId ?? null,
      agent: saved?.agent ?? null,
      model: saved?.model ?? null,
      status: saved?.status ?? null,
      error: saved?.error ?? null,
      lastResult: saved?.lastResult ?? null,
      ...binding,
      runStartedAt: launch.startedAt || null,
      runFinishedAt: launch.finishedAt ?? null,
      runMs: launch.startedAt && launch.finishedAt ? launch.finishedAt - launch.startedAt : null,
    })
  }
  const storeIds = bindings.map(item => item.storeId).filter(Boolean)
  const overlap = bindings
    .filter(item => item.runStartedAt && item.runFinishedAt)
    .map(item => ({ startedAt: item.runStartedAt as number, finishedAt: item.runFinishedAt as number }))
  return {
    label,
    requested: count,
    sameOwner: new Set(bindings.map(item => item.ownerId).filter(Boolean)).size === 1,
    ownerId,
    succeeded: results.filter(result => result.exitCode === 0).length,
    failed: results.filter(result => result.exitCode !== 0).length,
    wallMs: batchFinishedAt - batchStartedAt,
    maxConcurrentAgents: maxOverlap(overlap),
    uniqueStoreIds: new Set(storeIds).size,
    bindings,
    cli: results.map(({ parsed, ...rest }) => ({ ...rest, parsed })),
  }
}

async function main() {
  await mkdir(work, { recursive: true })
  const prepared = await control.prepare(cwd)
  const ownerId = (prepared.env.AIO_BOT_CONVERSATION_ID ?? prepared.env.AIO_BOT_SESSION_ID) as string
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...prepared.env,
    AIO_BOT_CLI: cli,
    AIO_BOT_NODE: process.execPath,
  }
  delete env.AIO_BOT_PARENT_TASK
  const result = {
    profile,
    cwd,
    startedAt: new Date().toISOString(),
    botSessionId: prepared.id,
    ownerId,
    batches: [] as unknown[],
  }
  try {
    for (const [label, count] of [['grok-bot-four', 4], ['grok-bot-ten', 10]] as const) {
      const summary = await batch(label, count, env, ownerId)
      result.batches.push(summary)
      result.updatedAt = new Date().toISOString()
      await writeFile(outfile, JSON.stringify(result, null, 2))
      console.log(JSON.stringify({
        label: summary.label, requested: summary.requested, sameOwner: summary.sameOwner,
        ownerId: summary.ownerId, succeeded: summary.succeeded, failed: summary.failed,
        wallMs: summary.wallMs, maxConcurrentAgents: summary.maxConcurrentAgents,
        uniqueStoreIds: summary.uniqueStoreIds,
        errors: summary.bindings.filter(item => item.status !== 'idle').map(item => ({ task: item.task, status: item.status, error: item.error })),
      }))
    }
  } finally {
    await control.stop().catch(() => undefined)
    await provider.close().catch(() => undefined)
    result.finishedAt = new Date().toISOString()
    await writeFile(outfile, JSON.stringify(result, null, 2))
  }
}

main().then(() => process.exit(0), (error) => {
  console.error(error instanceof Error ? error.stack : String(error))
  process.exit(1)
})
