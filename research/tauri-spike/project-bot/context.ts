import type { BotRecoveryResult } from '../../../src/types/api'
import { receiptState } from './task-receipts'
import { projectReceiptGroups } from '../../../src/lib/project-bot'
import type { memorySettings } from '../project-memory/project-memory-settings'

declare const AIO_PROJECT_CONTEXT_SKILL: string

export function projectContext({ enabled, strategy, managerBudget, botBudget }: ReturnType<typeof memorySettings>) {
  if (typeof AIO_PROJECT_CONTEXT_SKILL !== 'string' || !AIO_PROJECT_CONTEXT_SKILL.trim()) {
    throw new Error('Project context Skill is unavailable')
  }
  return { instructions: AIO_PROJECT_CONTEXT_SKILL, memory: { enabled, strategy, managerBudget, botBudget } }
}

export function checkProjectCredentials(data: Record<string, unknown>, tokens: Iterable<string>) {
  const text = JSON.stringify(data)
  for (const token of tokens) {
    if (text.includes(token)) throw new TypeError('Cannot forward a control credential')
  }
}

export async function checkProjectDependencies(input: unknown, read?: () => Promise<BotRecoveryResult[]>) {
  if (input === undefined) return
  if (!read || !Array.isArray(input) || !input.length || input.length > 16) {
    throw new TypeError('Expected 1-16 project dependency receipts and an available results service')
  }
  const items = projectReceiptGroups(await read())
  for (const ref of input) {
    if (!ref || typeof ref.id !== 'string' || !Number.isSafeInteger(ref.generation)
      || Object.keys(ref).length !== 2 || !items.some(({ latest }) =>
        latest.id === ref.id && latest.generation === ref.generation && latest.accepted && !latest.approvalId
        && receiptState(latest).reviewable)) {
      throw new TypeError('Project dependency must match the latest successful, accepted receipt')
    }
  }
}
