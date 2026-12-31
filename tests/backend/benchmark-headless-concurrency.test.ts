import { mkdir, writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { CodingSession } from '../../src/types/coding'
import type { HeadlessJob, RuntimeInfo } from '../../src/types/api'
import { HeadlessService } from '../../research/tauri-spike/headless/headless-service'

type Agent = 'omp' | 'claude' | 'codex'
type Trial = { agent: Agent; role?: 'bot'; index: number }
type Measurement = { startMs: number; firstTextMs: number; completeMs: number; leaked: boolean; failed: boolean; cancelled: boolean }
type Stats = { p50: number; p95: number; max: number }

const seed = 0xA10C0DE
const repeats = 3
const agents: Agent[] = ['omp', 'claude', 'codex']
const now = () => performance.now()
const percentile = (values: number[], fraction: number) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0 }
const stats = (values: number[]): Stats => ({ p50: percentile(values, 0.5), p95: percentile(values, 0.95), max: Math.max(...values, 0) })

function rng(seedValue: number): () => number {
  let value = seedValue >>> 0
  return () => { value = (value * 1664525 + 1013904223) >>> 0; return value / 0x1_0000_0000 }
}

function makeTrials(concurrency: number, repeat: number): Trial[] {
  const random = rng(seed + concurrency * 31 + repeat)
  return Array.from({ length: concurrency }, (_, index) => ({ agent: agents[Math.floor(random() * agents.length)], role: random() < 0.34 ? 'bot' : undefined, index }))
}

async function runTrial(concurrency: number, repeat: number): Promise<Measurement[]> {
  const published = new Map<string, HeadlessJob>()
  const firstTextAt = new Map<string, number>()
  const startedAt = now()
  const service = new HeadlessService({
    authorize: async (_projectId, cwd) => cwd,
    requireReady: async () => '/synthetic/cli',
    prepareBot: async (_cwd, projectId) => ({ id: `bot-${projectId}`, environment: { AIO_SYNTHETIC: '1' }, systemPrompt: 'synthetic bot' }),
    closeBot: async () => undefined,
    cancelCoding: () => true,
    cancelOmp: async () => true,
    publish: (job) => { published.set(job.id, job); if (job.text && !firstTextAt.has(job.id)) firstTextAt.set(job.id, now()) },
    startCoding: async (pluginId, cwd, _prompt, _images, _model, _resume, admit) => {
      const id = `coding-${concurrency}-${repeat}-${Math.random()}`
      const session: CodingSession = { id, provider: pluginId, cwd, status: 'running', revision: 1, messages: [{ role: 'assistant', text: '' }] }
      admit(session)
      const delay = 8 + (pluginId === 'codex' ? 5 : pluginId === 'claude' ? 3 : 1)
      setTimeout(() => { service.onCodingDelta({ id, provider: pluginId, cwd, revision: 2, messageIndex: 0, offset: 0, chunk: `synthetic-${pluginId}` }); setTimeout(() => service.onCodingSession({ ...session, status: 'idle', revision: 3, messages: [{ role: 'assistant', text: `synthetic-${pluginId}` }] }), delay) }, delay)
      return session
    },
    startOmp: async (cwd, _prompt) => {
      const runtimeId = `omp-${concurrency}-${repeat}-${Math.random()}`
      const runtime: RuntimeInfo = { runtimeId, harness: 'omp', cwd, sessionFile: `${cwd}/${runtimeId}.jsonl`, isStreaming: true }
      let resolveDone!: (value: { outcome: { kind: 'success'; runtime: RuntimeInfo; subagentTraces: [] }; text: string }) => void
      const done = new Promise<{ outcome: { kind: 'success'; runtime: RuntimeInfo; subagentTraces: [] }; text: string }>((resolve) => { resolveDone = resolve })
      setTimeout(() => { service.onPluginTextUpdate(runtimeId, { kind: 'append', text: 'synthetic-omp' }); setTimeout(() => resolveDone({ outcome: { kind: 'success', runtime: { ...runtime, isStreaming: false }, subagentTraces: [] }, text: 'synthetic-omp' }), 8) }, 8)
      return { runtime, done }
    },
  })
  const jobs = await Promise.all(makeTrials(concurrency, repeat).map((trial) => service.start({ pluginId: trial.agent, role: trial.role, projectId: `project-${trial.index}`, cwd: `/synthetic/${trial.index}`, prompt: `task-${trial.index}` })))
  const startMs = now() - startedAt
  await Promise.all(jobs.map((job) => new Promise<void>((resolve) => { const timer = setInterval(() => { if (service.get(job.id).status !== 'running') { clearInterval(timer); resolve() } }, 1) })))
  const end = now()
  return jobs.map((job) => { const current = service.get(job.id); const first = firstTextAt.get(job.id) ?? end; return { startMs, firstTextMs: first - startedAt, completeMs: end - startedAt, leaked: JSON.stringify(current).includes('AIO_SYNTHETIC') || JSON.stringify(current).includes('synthetic bot'), failed: current.status === 'failed', cancelled: current.status === 'cancelled' } })
}

describe('headless concurrency benchmark', () => {
  it('measures synthetic OMP, Claude and Codex normal/Bot jobs at 5/10/15/20 concurrency', async () => {
    const summaries = []
    for (const concurrency of [5, 10, 15, 20]) {
      const measurements = (await Promise.all(Array.from({ length: repeats }, (_, repeat) => runTrial(concurrency, repeat)))).flat()
      summaries.push({ concurrency, trials: measurements.length, start: stats(measurements.map(({ startMs }) => startMs)), firstText: stats(measurements.map(({ firstTextMs }) => firstTextMs)), completion: stats(measurements.map(({ completeMs }) => completeMs)), failures: measurements.filter(({ failed }) => failed).length, cancellations: measurements.filter(({ cancelled }) => cancelled).length, leaks: measurements.filter(({ leaked }) => leaked).length })
    }
    expect(summaries.every(({ failures, cancellations, leaks }) => failures === 0 && cancellations === 0 && leaks === 0)).toBe(true)
    const rows = summaries.map((item) => `| ${item.concurrency} | ${item.trials} | ${item.start.p50.toFixed(2)} / ${item.start.p95.toFixed(2)} / ${item.start.max.toFixed(2)} | ${item.firstText.p50.toFixed(2)} / ${item.firstText.p95.toFixed(2)} / ${item.firstText.max.toFixed(2)} | ${item.completion.p50.toFixed(2)} / ${item.completion.p95.toFixed(2)} / ${item.completion.max.toFixed(2)} | ${item.failures} | ${item.cancellations} | ${item.leaks} |`).join('\n')
    const markdown = `# Headless 并发基准\n\n固定种子 \`${seed}\`，每个并发级别重复 ${repeats} 次。使用真实 HeadlessService 生命周期和合成 adapter，不调用真实 CLI 或模型。\n\n| 并发 | 样本 | 启动 p50/p95/max ms | 首段文本 p50/p95/max ms | 完成 p50/p95/max ms | 失败 | 取消 | 泄漏 |\n| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n${rows}\n\n## 分析\n\n合成运行表明 HeadlessService 的 start 阶段可并行推进，没有按并发数串行等待。该数据隔离了模型和真实 CLI 启动时间。实机 CLI、模型、RPC 调度和网络延迟需要 Windows UI 混合任务另行测量。\n\n## 复现\n\n\`\`\`powershell\n$node='C:/Users/beyon/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe'\n& $node node_modules/vitest/vitest.mjs run tests/backend/benchmark-headless-concurrency.test.ts\n\`\`\`\n`
    await mkdir(resolve('docs/record'), { recursive: true })
    await writeFile(resolve('docs/record/2026-11-28-headless-concurrency-benchmark.md'), markdown, 'utf8')
    expect(summaries).toHaveLength(4)
  }, 30_000)
})
