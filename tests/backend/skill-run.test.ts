import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import type { RuntimeInfo } from '../../src/types/api'
import { SkillRunService } from '../../electron/main/skill-run/service'

function tempDir(prefix: string): string { return mkdtempSync(join(tmpdir(), prefix)) }

function runtime(id: string, cwd: string): RuntimeInfo {
  return { runtimeId: id, harness: 'omp', cwd, sessionFile: join(cwd, `${id}.jsonl`), isStreaming: false }
}

async function stopped(service: SkillRunService): Promise<Awaited<ReturnType<SkillRunService['get']>>> {
  const until = Date.now() + 10_000
  for (;;) {
    const current = await service.get()
    if (current?.stopReason) return current
    if (Date.now() > until) throw new Error('Skill run did not stop')
    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
  }
}

describe('SkillRunService', () => {
  it('creates a draft, validates every fixed sample, and writes a report before installation', async () => {
    const root = tempDir('ancoder-skill-runs-')
    const personal = join(root, 'personal-skills')
    const sessions = new Map<string, string>()
    let sequence = 0
    const manager = {
      startUnattended: async (raw: unknown) => {
        const cwd = (raw as { cwd: string }).cwd
        const item = runtime(`rt-${++sequence}`, cwd)
        sessions.set(item.runtimeId, cwd)
        return item
      },
      runPromptToCompletion: async (id: unknown, prompt: unknown) => {
        const cwd = sessions.get(String(id))!
        const text = String(prompt)
        if (text.includes('Write the complete candidate')) {
          const destination = join(cwd, 'candidates', 'candidate-1')
          mkdirSync(destination, { recursive: true })
          writeFileSync(join(destination, 'SKILL.md'), '---\nname: candidate\ndescription: A tested draft\n---\n\nFollow these detailed, actionable instructions for each request.\n')
        }
        const executed = ['typical', 'boundary', 'unsupported'].find((value) => text.includes(`Sample ${value} (`))
        if (executed) writeFileSync(join(cwd, 'evaluations', `${executed}.output.md`), 'The candidate produced the requested result.')
        const sample = ['typical', 'boundary', 'unsupported'].find((value) => text.includes(`evaluations/${value}.output.md`))
        if (sample && text.includes('Independently review')) writeFileSync(join(cwd, 'evaluations', `${sample}.json`), JSON.stringify({ passed: true, summary: 'The output followed the fixed acceptance sample.' }))
        return runtime(String(id), cwd)
      },
      stop: async () => true,
    }
    const service = new SkillRunService(manager as never, { rootPath: root, pointerPath: join(root, 'active.json'), personalSkillsPath: personal, authorizeSource: (value) => value })
    const started = await service.start({ objective: 'Create a useful reviewer skill', budgetMs: 5 * 60_000, maxCandidates: 2 })
    const finished = await stopped(service)
    expect(started.samplesTotal).toBe(3)
    expect(finished?.stopReason).toBe('completed')
    expect(finished?.samplesPassed).toBe(3)
    const report = await service.report(finished!.runId)
    expect(report.staticCheck.passed).toBe(true)
    expect(report.evidence.every((entry) => entry.status === 'passed')).toBe(true)
    const installed = await service.install(finished!.runId)
    expect(readFileSync(installed.path, 'utf8')).toContain('A tested draft')
  })

  it('does not accept a reviewer result without required evidence', async () => {
    const root = tempDir('ancoder-skill-runs-evidence-')
    let sequence = 0
    const manager = {
      startUnattended: async (raw: unknown) => runtime(`rt-${++sequence}`, (raw as { cwd: string }).cwd),
      runPromptToCompletion: async (id: unknown, prompt: unknown) => {
        const cwd = (id as RuntimeInfo).cwd
        if (String(prompt).includes('Write the complete candidate')) {
          const destination = join(cwd, 'candidates', 'candidate-1')
          mkdirSync(destination, { recursive: true })
          writeFileSync(join(destination, 'SKILL.md'), '---\nname: candidate\ndescription: A tested draft\n---\n\nFollow these detailed, actionable instructions for each request.\n')
        }
        return runtime(String(id), cwd)
      },
      stop: async () => true,
    }
    // This manager intentionally fails to create reviewer JSON. The service
    // must never treat the generator's own completion as proof of quality.
    const originalStart = manager.startUnattended
    const cwdByRuntime = new Map<string, string>()
    manager.startUnattended = async (raw: unknown) => { const item = await originalStart(raw); cwdByRuntime.set(item.runtimeId, item.cwd); return item }
    manager.runPromptToCompletion = async (id: unknown, prompt: unknown) => {
      const cwd = cwdByRuntime.get(String(id))!
      if (String(prompt).includes('Write the complete candidate')) {
        const destination = join(cwd, 'candidates', 'candidate-1')
        mkdirSync(destination, { recursive: true })
        writeFileSync(join(destination, 'SKILL.md'), '---\nname: candidate\ndescription: A tested draft\n---\n\nFollow these detailed, actionable instructions for each request.\n')
      }
      return runtime(String(id), cwd)
    }
    const service = new SkillRunService(manager as never, { rootPath: root, pointerPath: join(root, 'active.json'), personalSkillsPath: join(root, 'personal'), authorizeSource: (value) => value })
    await service.start({ objective: 'Create a safe draft', budgetMs: 5 * 60_000, maxCandidates: 1 })
    const finished = await stopped(service)
    expect(finished?.stopReason).toBe('budget')
    expect(finished?.samplesPassed).toBe(0)
  })
})
