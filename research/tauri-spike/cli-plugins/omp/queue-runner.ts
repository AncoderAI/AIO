import type { OmpHeadlessExecution } from './headless'

export interface OmpQueueTask {
  cwd: string
  prompt: string
  model?: string
  environment: NodeJS.ProcessEnv
  signal: AbortSignal
  checkAttempt?: () => void
}

/** Runs one Bot queue task through OMP's unattended RPC transport. */
export async function runOmpQueueTask(execution: OmpHeadlessExecution, task: OmpQueueTask): Promise<string> {
  if (task.signal.aborted) throw new DOMException('The operation was aborted', 'AbortError')
  const receipt = await execution.start(task.cwd, task.prompt, undefined, task.model, undefined, task.environment, undefined, task.checkAttempt)
  const cancel = () => { void execution.cancel(receipt.runtime.runtimeId).catch(() => false) }
  task.signal.addEventListener('abort', cancel, { once: true })
  if (task.signal.aborted) cancel()
  try {
    const { outcome, text } = await receipt.done
    if (outcome.kind !== 'success') {
      throw new Error(outcome.message?.trim() || `OMP task ended with ${outcome.kind}`)
    }
    const result = text.trim()
    if (!result) throw new Error('OMP completed without a final response')
    return result
  } finally {
    task.signal.removeEventListener('abort', cancel)
  }
}
