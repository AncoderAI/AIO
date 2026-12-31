import type { HeadlessJob } from '../../../src/types/api'
import type { HeadlessService } from '../headless/headless-service'

export async function waitForConflictResolver(headless: Pick<HeadlessService, 'get' | 'cancel'>, job: HeadlessJob): Promise<void> {
  const deadline = Date.now() + 10 * 60_000
  while (job.status === 'running' && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
    job = headless.get(job.id)
  }
  if (job.status === 'running') {
    await headless.cancel(job.id)
    throw new Error('Conflict resolution agent timed out')
  }
  if (job.status !== 'completed' && !(job.role === 'bot' && job.status === 'idle')) throw new Error(job.error ?? 'Conflict resolution agent did not complete')
}
