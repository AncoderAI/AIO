import type { HeadlessJob, HeadlessStartOptions, HeadlessTask } from '@/types/api'

interface HeadlessTransport {
  start(options: HeadlessStartOptions): Promise<HeadlessJob>
  get(id: string): Promise<HeadlessJob>
  cancel(id: string): Promise<boolean>
  listen(callback: (job: HeadlessJob) => void): Promise<() => void>
}

export async function runHeadlessTask(
  transport: HeadlessTransport,
  options: HeadlessStartOptions,
  onUpdate?: (job: HeadlessJob) => void,
): Promise<HeadlessTask> {
  let currentId: string | undefined
  let revision = 0
  let settled = false
  const pendingBeforeStart = new Map<string, HeadlessJob>()
  let complete!: (job: HeadlessJob) => void
  const result = new Promise<HeadlessJob>((resolve) => { complete = resolve })
  const publish = (job: HeadlessJob) => {
    if (settled) return
    if (!currentId) {
      if ((job.projectId && job.projectId !== options.projectId) || job.pluginId !== options.pluginId) return
      if (pendingBeforeStart.size >= 32 && !pendingBeforeStart.has(job.id)) return
      pendingBeforeStart.set(job.id, job)
      return
    }
    if (job.id !== currentId) return
    revision++
    if (job.status !== 'running') {
      settled = true
      unsubscribe()
      complete(job)
    }
    onUpdate?.(job)
  }
  const unsubscribe = await transport.listen(publish)
  try {
    const started = await transport.start(options)
    currentId = started.id
    publish(started)
    const earlyUpdate = pendingBeforeStart.get(started.id)
    pendingBeforeStart.clear()
    if (earlyUpdate) publish(earlyUpdate)
    if (!settled) {
      // The host can finish before its start reply crosses the bridge.
      const beforeRead = revision
      const snapshot = await transport.get(started.id)
      if (beforeRead === revision || snapshot.status !== 'running') publish(snapshot)
    }
    return { id: started.id, result, cancel: () => settled ? Promise.resolve(false) : transport.cancel(started.id) }
  } catch (error) {
    unsubscribe()
    if (currentId && !settled) await transport.cancel(currentId).catch(() => false)
    throw error
  }
}
