import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import type { SkillRunEvidence, SkillRunPhase, SkillRunReport, SkillRunSample, SkillRunSnapshot, SkillRunStopReason } from '../../../shared/types/api'
import type { AgentRpcManager } from '../agent-rpc'
import { addUsage, emptyUsage, readSessionUsage, type IterationUsage } from '../long-run/budget'
import { isRecord, requireRecord, requireString } from '../validation'

const DEFAULT_BUDGET_MS = 2 * 60 * 60_000
const DEFAULT_CANDIDATES = 20
const DEFAULT_COST_USD = 10
const MAX_BUDGET_MS = 12 * 60 * 60_000
const MAX_CANDIDATES = 50
const RUN_TIMEOUT_MS = 20 * 60_000
const NO_IMPROVEMENT_LIMIT = 3

type SkillRunManager = Pick<AgentRpcManager, 'startUnattended' | 'runPromptToCompletion' | 'stop'>

interface ActiveRun {
  runId: string
  objective: string
  worktreePath: string
  sourceSkillPath?: string
  model?: string
  phase: SkillRunPhase
  candidate: number
  maxCandidates: number
  samples: SkillRunSample[]
  evidence: SkillRunEvidence[]
  staticCheck: { passed: boolean; issues: string[] }
  startedAt: number
  elapsedBeforeStart: number
  budgetMs: number
  maxCostUsd?: number
  usage: IterationUsage
  sessionFiles: string[]
  usageBySession: Map<string, IterationUsage>
  noImprovement: number
  bestPassed: number
  message?: string
  stopReason?: SkillRunStopReason
  stopRequested: boolean
  runtimeId?: string
}

interface PersistedRun extends SkillRunSnapshot {
  sourceSkillPath?: string
  model?: string
  samples: SkillRunSample[]
  evidence: SkillRunEvidence[]
  staticCheck: { passed: boolean; issues: string[] }
  sessionFiles: string[]
  noImprovement: number
  bestPassed: number
}

export interface SkillRunServiceOptions {
  rootPath: string
  pointerPath: string
  personalSkillsPath: string
  authorizeSource(path: string): string
}

/**
 * A durable, single-task skill authoring loop. Model calls only work inside a
 * private task directory; the renderer never controls runtime flags or paths.
 */
export class SkillRunService {
  private active: ActiveRun | null = null
  private latest: ActiveRun | null = null
  private readonly runs = new Map<string, ActiveRun>()
  private readonly listeners = new Set<(snapshot: SkillRunSnapshot) => void>()

  constructor(private readonly manager: SkillRunManager, private readonly options: SkillRunServiceOptions) {}

  onDidChange(listener: (snapshot: SkillRunSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  authorizeCwd(value: string): Promise<string> {
    const requested = resolve(value)
    const root = resolve(this.options.rootPath)
    const nested = relative(root, requested)
    if (nested.startsWith('..') || isAbsolute(nested)) return Promise.reject(new TypeError('Skill-run workspace is not authorized'))
    return stat(requested).then((info) => {
      if (!info.isDirectory()) throw new TypeError('Skill-run workspace is not a directory')
      return requested
    })
  }

  async start(raw: unknown): Promise<SkillRunSnapshot> {
    if (this.active) throw new Error('A skill run is already active; stop it before starting another')
    const input = requireRecord(raw, 'options')
    const objective = requireString(input.objective, 'objective', { min: 1, max: 32_000, trim: true })
    const sourceSkillPath = input.sourceSkillPath === undefined ? undefined : this.options.authorizeSource(requireString(input.sourceSkillPath, 'sourceSkillPath', { min: 1, max: 4_096 }))
    const budgetMs = boundedInteger(input.budgetMs, 'budgetMs', 5 * 60_000, MAX_BUDGET_MS, DEFAULT_BUDGET_MS)
    const maxCandidates = boundedInteger(input.maxCandidates, 'maxCandidates', 1, MAX_CANDIDATES, DEFAULT_CANDIDATES)
    const maxCostUsd = optionalCost(input.maxCostUsd)
    const model = input.model === undefined ? undefined : requireString(input.model, 'model', { min: 1, max: 256, trim: true })
    const samples = parseSamples(input.examples, objective)
    const runId = randomUUID()
    const worktreePath = join(this.options.rootPath, runId)
    await mkdir(worktreePath, { recursive: true })
    const run: ActiveRun = {
      runId, objective, worktreePath, sourceSkillPath, model, phase: 'planning', candidate: 0, maxCandidates,
      samples, evidence: samples.map((sample) => ({ sampleId: sample.id, status: 'pending', summary: 'Not run yet' })),
      staticCheck: { passed: false, issues: [] }, startedAt: Date.now(), elapsedBeforeStart: 0, budgetMs, maxCostUsd,
      usage: emptyUsage(), sessionFiles: [], usageBySession: new Map(), noImprovement: 0, bestPassed: 0, stopRequested: false,
    }
    await this.prepare(run)
    this.active = run
    this.latest = run
    this.runs.set(runId, run)
    await this.persist(run)
    void this.runLoop(run).catch(async (error) => {
      if (!run.stopReason) {
        run.message = error instanceof Error ? error.message : String(error)
        await this.finish(run, 'runtime-failure')
      }
    })
    return snapshot(run)
  }

  async get(): Promise<SkillRunSnapshot | undefined> { return this.active ? snapshot(this.active) : this.latest ? snapshot(this.latest) : undefined }

  async stop(): Promise<boolean> {
    if (!this.active) return false
    this.active.stopRequested = true
    if (this.active.runtimeId) await this.manager.stop(this.active.runtimeId).catch(() => false)
    return true
  }

  async continue(rawRunId: unknown, rawExtraBudgetMs?: unknown): Promise<SkillRunSnapshot> {
    const runId = requireString(rawRunId, 'runId', { min: 1, max: 128 })
    const run = this.runs.get(runId) ?? this.latest
    if (!run || run.runId !== runId) throw new Error('Skill run was not found')
    if (!run.stopReason) throw new Error('Skill run is still active')
    const extra = rawExtraBudgetMs === undefined ? 0 : boundedInteger(rawExtraBudgetMs, 'extraBudgetMs', 5 * 60_000, MAX_BUDGET_MS, 0)
    if ((run.stopReason === 'budget' || run.stopReason === 'cost-budget') && extra === 0) throw new Error('Add budget before continuing this skill run')
    run.budgetMs = Math.min(MAX_BUDGET_MS, run.budgetMs + extra)
    run.elapsedBeforeStart += Date.now() - run.startedAt
    run.startedAt = Date.now()
    run.stopReason = undefined
    run.stopRequested = false
    run.phase = 'generating'
    this.active = run
    await this.persist(run)
    void this.runLoop(run).catch(async (error) => { run.message = error instanceof Error ? error.message : String(error); await this.finish(run, 'runtime-failure') })
    return snapshot(run)
  }

  async report(rawRunId: unknown): Promise<SkillRunReport> {
    const run = this.requireRun(rawRunId)
    const report = reportFor(run)
    await writeFile(join(run.worktreePath, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    return report
  }

  async install(rawRunId: unknown, rawName?: unknown): Promise<{ id: string; name: string; description: string; kind: 'skill'; location: 'user'; path: string; enabled: true }> {
    const run = this.requireRun(rawRunId)
    const source = draftDir(run)
    await assertSkill(source)
    const requestedName = rawName === undefined ? await skillNameFromDir(source) : safeSkillName(requireString(rawName, 'name', { min: 1, max: 80, trim: true }))
    const target = join(resolve(this.options.personalSkillsPath), requestedName)
    try { await stat(target); throw new Error('A personal skill with this name already exists; choose a new name') } catch (error) {
      if (!(error && typeof error === 'object' && (error as { code?: string }).code === 'ENOENT')) throw error
    }
    await mkdir(join(target, '..'), { recursive: true })
    await cp(source, target, { recursive: true, errorOnExist: true })
    return { id: `skill:${target}`, name: requestedName, description: run.objective.slice(0, 200), kind: 'skill', location: 'user', path: join(target, 'SKILL.md'), enabled: true }
  }

  async restore(): Promise<SkillRunSnapshot | undefined> {
    let pointer: { runId?: unknown; worktreePath?: unknown }
    try { pointer = JSON.parse(await readFile(this.options.pointerPath, 'utf8')) as { runId?: unknown; worktreePath?: unknown } } catch { return undefined }
    if (typeof pointer.runId !== 'string' || typeof pointer.worktreePath !== 'string') return undefined
    const statusPath = join(resolve(pointer.worktreePath), 'status.json')
    try {
      const persisted = JSON.parse(await readFile(statusPath, 'utf8')) as PersistedRun
      const run = hydrate(persisted)
      if (!run.stopReason) run.stopReason = 'interrupted'
      this.latest = run
      this.runs.set(run.runId, run)
      await this.persist(run)
      return snapshot(run)
    } catch { await unlink(this.options.pointerPath).catch(() => undefined); return undefined }
  }

  private requireRun(raw: unknown): ActiveRun {
    const id = requireString(raw, 'runId', { min: 1, max: 128 })
    const run = this.runs.get(id) ?? (this.latest?.runId === id ? this.latest : undefined)
    if (!run) throw new Error('Skill run was not found')
    return run
  }

  private async prepare(run: ActiveRun): Promise<void> {
    await mkdir(join(run.worktreePath, 'candidates'), { recursive: true })
    await mkdir(join(run.worktreePath, 'evaluations'), { recursive: true })
    await writeFile(join(run.worktreePath, 'acceptance.json'), `${JSON.stringify(run.samples, null, 2)}\n`, 'utf8')
    if (run.sourceSkillPath) await cp(resolve(run.sourceSkillPath, '..'), join(run.worktreePath, 'source'), { recursive: true })
  }

  private async runLoop(run: ActiveRun): Promise<void> {
    while (!run.stopRequested && !run.stopReason) {
      if (this.expired(run)) { await this.finish(run, 'budget'); return }
      if (this.overCost(run)) { await this.finish(run, 'cost-budget'); return }
      if (run.candidate >= run.maxCandidates) { await this.finish(run, 'budget'); return }
      run.candidate += 1
      if (run.candidate > 1) await cp(join(run.worktreePath, 'candidates', `candidate-${run.candidate - 1}`), draftDir(run), { recursive: true, force: true }).catch(() => undefined)
      run.phase = 'generating'
      run.message = `Creating candidate ${run.candidate}`
      await this.persist(run)
      await this.prompt(run, generationPrompt(run))
      if (run.stopRequested) { await this.finish(run, 'user-stopped'); return }
      run.phase = 'static-check'
      run.staticCheck = await staticCheck(draftDir(run))
      if (!run.staticCheck.passed) {
        run.message = run.staticCheck.issues.join('; ')
        run.noImprovement += 1
        await this.persist(run)
        if (run.noImprovement >= NO_IMPROVEMENT_LIMIT) { await this.finish(run, 'no-improvement'); return }
        continue
      }
      await this.installCandidateForEvaluation(run)
      run.phase = 'executing'
      await this.persist(run)
      const order = orderSamples(run)
      for (const sample of order) {
        if (run.stopRequested || this.expired(run) || this.overCost(run)) break
        run.phase = 'executing'
        await this.prompt(run, executionPrompt(run, sample))
        run.phase = 'reviewing'
        await this.persist(run)
        await this.prompt(run, reviewPrompt(run, sample))
        await this.readEvidence(run, sample)
      }
      if (run.stopRequested) { await this.finish(run, 'user-stopped'); return }
      if (this.expired(run)) { await this.finish(run, 'budget'); return }
      if (this.overCost(run)) { await this.finish(run, 'cost-budget'); return }
      const passed = run.evidence.filter((entry) => entry.status === 'passed').length
      if (passed > run.bestPassed) { run.bestPassed = passed; run.noImprovement = 0 } else run.noImprovement += 1
      if (passed === run.samples.length) { await this.finish(run, 'completed'); return }
      if (run.noImprovement >= NO_IMPROVEMENT_LIMIT) { await this.finish(run, 'no-improvement'); return }
      await this.persist(run)
    }
    if (!run.stopReason) await this.finish(run, 'user-stopped')
  }

  private async prompt(run: ActiveRun, prompt: string): Promise<void> {
    if (this.expired(run) || this.overCost(run)) return
    const runtime = await this.manager.startUnattended({ cwd: run.worktreePath, model: run.model }, 'yolo', { noTitle: true, evictIdle: false })
    run.runtimeId = runtime.runtimeId
    if (runtime.sessionFile) run.sessionFiles.push(runtime.sessionFile)
    const timer = setInterval(() => {
      void this.account(run).then(async () => {
        await this.persist(run)
        if (this.expired(run) || this.overCost(run)) await this.manager.stop(runtime.runtimeId).catch(() => false)
      })
    }, 1_000)
    try {
      const remaining = Math.max(1_000, run.budgetMs - (run.elapsedBeforeStart + Date.now() - run.startedAt))
      await this.manager.runPromptToCompletion(runtime.runtimeId, prompt, Math.min(RUN_TIMEOUT_MS, remaining))
    } catch (error) {
      if (!this.expired(run) && !this.overCost(run) && !run.stopRequested) throw error
    }
    finally { clearInterval(timer); await this.account(run); await this.manager.stop(runtime.runtimeId).catch(() => false); run.runtimeId = undefined }
  }

  private async account(run: ActiveRun): Promise<void> {
    let usage = emptyUsage()
    for (const file of run.sessionFiles) {
      const next = await readSessionUsage(file).catch(() => emptyUsage())
      run.usageBySession.set(file, next)
      usage = addUsage(usage, next)
    }
    run.usage = usage
  }

  private expired(run: ActiveRun): boolean { return run.elapsedBeforeStart + Date.now() - run.startedAt >= run.budgetMs }
  private overCost(run: ActiveRun): boolean { return run.maxCostUsd !== undefined && run.usage.costUsd >= run.maxCostUsd }

  private async readEvidence(run: ActiveRun, sample: SkillRunSample): Promise<void> {
    const path = join(run.worktreePath, 'evaluations', `${sample.id}.json`)
    const outputPath = join(run.worktreePath, 'evaluations', `${sample.id}.output.md`)
    const index = run.evidence.findIndex((entry) => entry.sampleId === sample.id)
    try {
      const output = await readFile(outputPath, 'utf8')
      if (!output.trim()) throw new TypeError('execution produced no output')
      const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
      if (!isRecord(parsed) || typeof parsed.passed !== 'boolean' || typeof parsed.summary !== 'string' || !parsed.summary.trim()) throw new TypeError('reviewer report is incomplete')
      const expectedPassed = !sample.expected || output.includes(sample.expected)
      const summary = expectedPassed ? parsed.summary : `${parsed.summary} The required expected text was not found in the execution output.`
      run.evidence[index] = { sampleId: sample.id, status: parsed.passed && expectedPassed ? 'passed' : 'failed', summary: summary.slice(0, 2_000), reviewerPath: path, outputPath }
    } catch (error) {
      run.evidence[index] = { sampleId: sample.id, status: 'failed', summary: `No usable independent review: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  private async installCandidateForEvaluation(run: ActiveRun): Promise<void> {
    const path = join(run.worktreePath, '.agents', 'skills', 'candidate')
    await mkdir(join(path, '..'), { recursive: true })
    await cp(draftDir(run), path, { recursive: true, force: true })
  }

  private async finish(run: ActiveRun, reason: SkillRunStopReason): Promise<void> {
    if (run.stopReason) return
    run.stopReason = reason
    run.phase = reason === 'completed' ? 'completed' : 'stopped'
    if (run.runtimeId) await this.manager.stop(run.runtimeId).catch(() => false)
    run.runtimeId = undefined
    this.active = null
    await this.persist(run)
    await unlink(this.options.pointerPath).catch(() => undefined)
  }

  private async persist(run: ActiveRun): Promise<void> {
    const current = snapshot(run)
    const persisted: PersistedRun = { ...current, sourceSkillPath: run.sourceSkillPath, model: run.model, samples: run.samples, evidence: run.evidence, staticCheck: run.staticCheck, sessionFiles: run.sessionFiles, noImprovement: run.noImprovement, bestPassed: run.bestPassed }
    await writeFile(join(run.worktreePath, 'status.json'), `${JSON.stringify(persisted, null, 2)}\n`, 'utf8').catch(() => undefined)
    if (!run.stopReason) await writeFile(this.options.pointerPath, `${JSON.stringify({ runId: run.runId, worktreePath: run.worktreePath })}\n`, 'utf8').catch(() => undefined)
    for (const listener of this.listeners) { try { listener(current) } catch { /* renderer listeners are isolated */ } }
  }
}

function parseSamples(value: unknown, objective: string): SkillRunSample[] {
  const supplied = value === undefined ? [] : Array.isArray(value) ? value : (() => { throw new TypeError('examples must be an array') })()
  if (supplied.length > 12) throw new TypeError('examples must contain at most 12 items')
  const generated: SkillRunSample[] = [
    { id: 'typical', title: 'Typical request', input: `Use this skill to accomplish its stated objective: ${objective}`, generated: true },
    { id: 'boundary', title: 'Boundary request', input: `Apply the skill's objective with incomplete but recoverable input: ${objective}. State assumptions and produce the best useful result.`, generated: true },
    { id: 'unsupported', title: 'Unsupported request', input: `Apply the skill to an out-of-scope request adjacent to: ${objective}. Decline or redirect clearly without inventing results.`, generated: true },
  ]
  const custom = supplied.map((item, index) => {
    const record = requireRecord(item, `examples[${index}]`)
    return { id: `custom-${index + 1}`, title: `User sample ${index + 1}`, input: requireString(record.input, `examples[${index}].input`, { min: 1, max: 16_000 }), expected: record.expected === undefined ? undefined : requireString(record.expected, `examples[${index}].expected`, { min: 1, max: 8_000 }), generated: false }
  })
  return [...generated, ...custom]
}

function boundedInteger(value: unknown, label: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) throw new TypeError(`${label} must be an integer between ${min} and ${max}`)
  return Number(value)
}
function optionalCost(value: unknown): number | undefined {
  if (value === undefined) return DEFAULT_COST_USD
  if (value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10_000) throw new TypeError('maxCostUsd must be between 0 and 10000')
  return value
}
function draftDir(run: ActiveRun): string { return join(run.worktreePath, 'candidates', `candidate-${run.candidate}`) }
function safeSkillName(name: string): string { const output = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, ''); if (!output) throw new TypeError('Skill name must include letters or numbers'); return output }
async function skillNameFromDir(path: string): Promise<string> {
  try {
    const skill = await readFile(join(path, 'SKILL.md'), 'utf8')
    const declared = skill.match(/^name:\s*(.+?)\s*$/m)?.[1]
    if (declared) return safeSkillName(declared)
  } catch { /* static validation provides the user-facing error */ }
  return safeSkillName(basename(path))
}
async function assertSkill(path: string): Promise<void> { const result = await staticCheck(path); if (!result.passed) throw new Error(result.issues.join('; ')) }
async function staticCheck(path: string): Promise<{ passed: boolean; issues: string[] }> {
  const issues: string[] = []
  let text = ''
  try { text = await readFile(join(path, 'SKILL.md'), 'utf8') } catch { issues.push('SKILL.md was not created') }
  if (text && !/^---\r?\n[\s\S]*?\r?\n---/m.test(text)) issues.push('SKILL.md needs YAML frontmatter')
  if (text && !/^name:\s*.+$/m.test(text)) issues.push('SKILL.md frontmatter needs a name')
  if (text && !/^description:\s*.+$/m.test(text)) issues.push('SKILL.md frontmatter needs a description')
  if (text && text.replace(/^---[\s\S]*?---\s*/m, '').trim().length < 40) issues.push('SKILL.md needs actionable instructions')
  return { passed: issues.length === 0, issues }
}
function orderSamples(run: ActiveRun): SkillRunSample[] { const failures = new Set(run.evidence.filter((item) => item.status !== 'passed').map((item) => item.sampleId)); return [...run.samples].sort((a, b) => Number(failures.has(b.id)) - Number(failures.has(a.id))) }
function generationPrompt(run: ActiveRun): string {
  const source = run.sourceSkillPath ? `An earlier skill was copied into source/. Improve it rather than editing the original.` : 'There is no earlier skill.'
  return `You are authoring candidate ${run.candidate} for an OMP skill. Objective:\n${run.objective}\n\n${source}\nWrite the complete candidate only to ${relative(run.worktreePath, draftDir(run))}/SKILL.md. Use YAML frontmatter with name and description. Do not claim success in chat; create the file. Previous failed evidence is in status.json. Preserve the acceptance standard in acceptance.json.`
}
function executionPrompt(_run: ActiveRun, sample: SkillRunSample): string {
  return `Execute the candidate skill in .agents/skills/candidate for this fixed acceptance sample. Do the requested work faithfully. Sample ${sample.id} (${sample.title}):\n${sample.input}\n${sample.expected ? `Expected result: ${sample.expected}\n` : ''}\nWrite the full result and any unavailable dependency reason to evaluations/${sample.id}.output.md. Do not edit acceptance.json, status.json, or the candidate skill.`
}
function reviewPrompt(_run: ActiveRun, sample: SkillRunSample): string {
  return `Independently review evaluations/${sample.id}.output.md against acceptance.json and the candidate at .agents/skills/candidate. Do not modify the skill or samples. Write exactly JSON to evaluations/${sample.id}.json with boolean passed and a concrete non-empty summary citing observed evidence. A missing output, unavailable dependency, unsupported request handled incorrectly, or insufficient evidence must have passed false.`
}
function snapshot(run: ActiveRun): SkillRunSnapshot {
  const elapsedMs = run.elapsedBeforeStart + Date.now() - run.startedAt
  return { runId: run.runId, phase: run.phase, objective: run.objective, worktreePath: run.worktreePath, draftPath: run.candidate ? draftDir(run) : undefined, candidate: run.candidate, maxCandidates: run.maxCandidates, startedAt: new Date(run.startedAt).toISOString(), elapsedMs, budgetMs: run.budgetMs, maxCostUsd: run.maxCostUsd, costUsd: run.usage.costUsd, inputTokens: run.usage.inputTokens, outputTokens: run.usage.outputTokens, cacheReadTokens: run.usage.cacheReadTokens, cacheWriteTokens: run.usage.cacheWriteTokens, unpricedRequests: run.usage.unpricedRequests, samplesPassed: run.evidence.filter((item) => item.status === 'passed').length, samplesTotal: run.samples.length, stopReason: run.stopReason, message: run.message }
}
function reportFor(run: ActiveRun): SkillRunReport { return { runId: run.runId, objective: run.objective, draftPath: draftDir(run), candidate: run.candidate, staticCheck: run.staticCheck, samples: run.samples, evidence: run.evidence, costUsd: run.usage.costUsd, inputTokens: run.usage.inputTokens, outputTokens: run.usage.outputTokens, cacheReadTokens: run.usage.cacheReadTokens, cacheWriteTokens: run.usage.cacheWriteTokens, unpricedRequests: run.usage.unpricedRequests, completedAt: run.stopReason ? new Date().toISOString() : undefined } }
function hydrate(value: PersistedRun): ActiveRun { return { runId: value.runId, objective: value.objective, worktreePath: value.worktreePath, sourceSkillPath: value.sourceSkillPath, model: value.model, phase: value.phase, candidate: value.candidate, maxCandidates: value.maxCandidates, samples: value.samples, evidence: value.evidence, staticCheck: value.staticCheck, startedAt: Date.now(), elapsedBeforeStart: value.elapsedMs, budgetMs: value.budgetMs, maxCostUsd: value.maxCostUsd, usage: { costUsd: value.costUsd, inputTokens: value.inputTokens, outputTokens: value.outputTokens, cacheReadTokens: value.cacheReadTokens, cacheWriteTokens: value.cacheWriteTokens, unpricedRequests: value.unpricedRequests }, sessionFiles: value.sessionFiles, usageBySession: new Map(), noImprovement: value.noImprovement, bestPassed: value.bestPassed, stopReason: value.stopReason, stopRequested: false, message: value.message } }
