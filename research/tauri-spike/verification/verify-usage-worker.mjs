import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const real = process.argv.includes('--real')
const standalone = process.argv.includes('--standalone')
const root = await mkdtemp(join(import.meta.dirname, '.usage-test-'))
const profile = join(root, 'test profile')
const trace = join(root, 'rss.jsonl')
const preload = join(root, 'probe.cjs')
const service = join(root, 'workbench-service.cjs')
let child
try {
  const entryPoints = { 'workbench-service': join(import.meta.dirname, '../workbench-service.ts') }
  if (!standalone) entryPoints['usage-worker'] = join(import.meta.dirname, '../usage/usage-worker.ts')
  await build({
    entryPoints, outdir: root, outExtension: { '.js': '.cjs' }, bundle: true,
    external: ['node-pty', '@cursor/sdk'], platform: 'node', target: 'node24', format: 'cjs',
    define: {
      AIO_BOT_SKILL_TEXT: JSON.stringify('test'),
      ...(!standalone && { AIO_USAGE_WORKER_ENTRY: JSON.stringify('usage-worker.cjs') }),
    },
    plugins: [{
      name: 'model-metadata',
      setup(builder) {
        builder.onResolve({ filter: /^prime-agent-ai$/ }, ({ importer }) => {
          if (/model-catalog-cli\.ts$|pricing\.ts$/.test(importer))
            return { path: join(dirname(fileURLToPath(import.meta.resolve('prime-agent-ai'))), 'models.js') }
        })
      },
    }],
  })
  await writeFile(preload, `
    const sample = () => require('node:fs').appendFileSync(${JSON.stringify(trace)},
      JSON.stringify([process.pid,process.memoryUsage.rss(),Date.now()])+'\\n')
    sample()
    setInterval(sample, 200).unref()
  `)
  await mkdir(join(profile, 'usage'), { recursive: true })
  const measurement = { id: 'test', timestamp: Date.now() - 1000, app: 'codex', provider: 'profile-check',
    model: 'fixture', source: 'gateway', inputTokens: 42, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }
  const add = (id) => appendFile(join(profile, 'usage', 'measurements.jsonl'), `${JSON.stringify({ ...measurement, id })}\n`)
  await add('first')
  const env = { ...process.env }
  if (!real) {
    for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GROK_HOME', 'OMP_SESSION_DIR', 'PI_CODING_AGENT_SESSION_DIR'])
      env[key] = join(root, key)
  }
  child = spawn(process.execPath, ['--require', preload, service, profile, root, '--smoke'], {
    env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'], timeout: 300_000,
  })
  const exited = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let recent
  async function receive(matches) {
    for (;;) {
      const line = await lines.next()
      assert(!line.done, 'service closed')
      const reply = JSON.parse(line.value)
      if (reply.event === 'usage:recent') recent = reply.payload
      if (matches(reply)) {
        assert(!reply.error, reply.error)
        return reply.result
      }
    }
  }
  await receive((reply) => reply.event === 'workbench:ready')
  let id = 0
  function send(query) {
    child.stdin.write(`${JSON.stringify({ id: ++id, channel: 'usage:query', args: [query] })}\n`)
    return id
  }
  async function request(query) {
    const target = send({ range: 'all', ...query })
    return receive((reply) => reply.id === target)
  }
  const samples = async () => (await readFile(trace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  await delay(1000)
  const baseline = (await samples()).at(-1)[1]
  async function snapshot() {
    const target = ++id
    child.stdin.write(`${JSON.stringify({ id: target, channel: 'usage:snapshot', args: [] })}\n`)
    return receive((reply) => reply.id === target)
  }
  assert.equal(await snapshot(), null)
  const start = Date.now()
  const first = await request({})
  const elapsed = Date.now() - start
  assert(first.providers.some((p) => p.provider === 'profile-check'))
  const db = join(profile, 'usage', 'usage-v1.sqlite3')
  const original = await stat(db)
  assert(original.size > 0)
  const warm = Date.now()
  assert.equal((await request({ provider: 'profile-check' })).overview.requests, 1)
  console.log({ total: first.overview.requests, elapsed, warmMs: Date.now() - warm })
  const home = await request({ range: '24h', page: 1, pageSize: 25, refresh: true })
  assert(home.asOf > 0)
  if (!real) assert.deepEqual(recent, home.requests.items)
  await delay(11000)
  const rows = (await samples()).filter(([, , time]) => time >= start)
  const worker = rows.find(([pid]) => pid !== child.pid)[0]
  assert.throws(() => process.kill(worker, 0), { code: 'ESRCH' })
  const readStart = performance.now()
  assert.deepEqual(await snapshot(), home)
  console.log({ snapshotAfterIdleMs: performance.now() - readStart })
  const peak = (pid) => Math.max(...rows.filter(([p]) => p === pid).map(([, rss]) => rss))
  const mib = (n) => Math.round(n / 1048576 * 10) / 10
  console.log({ mainMiB: mib(baseline), peakDelta: mib(peak(child.pid) - baseline),
    idleDelta: mib(rows.at(-1)[1] - baseline), workerPeak: mib(peak(worker)) })
  await add('second')
  const restart = Date.now()
  assert.equal((await request({ provider: 'profile-check' })).overview.requests, 2)
  assert.equal((await stat(db)).ino, original.ino)
  console.log({ restartMs: Date.now() - restart })
  if (real) {
    send({ range: 'all', refresh: true })
    await delay(50)
  }
  const restarted = (await samples()).find(([pid, , time]) => pid !== child.pid && time >= restart)[0]
  const closing = Date.now()
  child.stdin.end()
  assert.deepEqual(await exited, [0, null])
  assert.throws(() => process.kill(restarted, 0), { code: 'ESRCH' })
  console.log({ exitMs: Date.now() - closing })
} finally {
  if (child && child.exitCode === null) child.kill()
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
}
