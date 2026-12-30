import type { BotRecoveryResult, HeadlessJob } from '../../../src/types/api'

export interface TaskGenerationReader {
  get(ownerId: string, task: string): Promise<{ generation: number } | undefined>
}

export interface TaskResultReader {
  listResults(ownerId: string, includeRunning: boolean): Promise<BotRecoveryResult[]>
}

// Takeover targets the live task, even when its latest result is uncertain.
export async function taskGeneration(reader: TaskGenerationReader | undefined, ownerId: string, task: string) {
  return (await reader?.get(ownerId, task))?.generation
}

// Bot jobs have distinct IDs. Named tasks instead retain their host generation across replay.
export function botTurn(status: HeadlessJob['status']): Pick<BotRecoveryResult, 'status' | 'generation'> {
  return { status: status === 'cancelled' ? 'interrupted' : status, generation: 1 }
}

export function receiptKey(row: BotRecoveryResult) {
  return JSON.stringify([row.source, row.id, row.generation])
}

// A settled turn can be reviewed. Only explicit acceptance can satisfy a dependency.
export function receiptState(row: BotRecoveryResult) {
  const running = row.status === 'running'
  const uncertain = Boolean(row.unconfirmed)
  const reviewable = !uncertain && (row.status === 'completed' || row.status === 'idle')
  return { running, reviewable, reserved: running || uncertain }
}
