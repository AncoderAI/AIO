import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface PlanProgress {
  total: number
  checked: number
  /** False when .ancoder/plan.md has not been written yet — the first iteration still owes the app a plan. */
  exists: boolean
}

const MAX_PLAN_FILE_BYTES = 1024 * 1024
const CHECKBOX_PATTERN = /^\s*[-*]\s*\[([ xX])\]/gm

/** Reads the long-run task's own checklist. Absence is "not started," not "done." */
export async function readPlanProgress(worktreePath: string): Promise<PlanProgress> {
  let text: string
  try {
    text = await readFile(join(worktreePath, '.ancoder', 'plan.md'), 'utf8')
  } catch {
    return { total: 0, checked: 0, exists: false }
  }
  if (Buffer.byteLength(text) > MAX_PLAN_FILE_BYTES) text = text.slice(0, MAX_PLAN_FILE_BYTES)
  let total = 0
  let checked = 0
  for (const match of text.matchAll(CHECKBOX_PATTERN)) {
    total += 1
    if (match[1] !== ' ') checked += 1
  }
  return { total, checked, exists: true }
}
