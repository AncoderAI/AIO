import type { HeadlessJob, HeadlessStartOptions, HeadlessTask } from '@/types/api'

interface HeadlessTransport {
  start(options: HeadlessStartOptions): Promise<HeadlessJob>
  get(id: string): Promise<HeadlessJob>
  cancel(id: string): Promise<boolean>
  listen(callback: (job: HeadlessJob) => void): Promise<() => void>
}

// Retry reads only. A missing response does not mean the prompt was never delivered.
export async function readHeadlessReceipt<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try { return await read() }
    catch (error) {
      if (attempt >= 2 || signal?.aborted || !/timeout|timed out|no response|disconnected|connection reset|failed to fetch/i.test(String(error))) throw error
      await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)))
    }
  }
}

export async function runHeadlessTask(
  transport: HeadlessTransport,
  options: HeadlessStartOptions,
  onUpdate?: (job: HeadlessJob) => void,
): Promise<HeadlessTask> {
  let currentId: string | undefined
  let latest: HeadlessJob | undefined
  let revision = 0
  let settled = false
  let check: ReturnType<typeof setTimeout> | undefined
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
    latest = job
    revision++
    if (job.status !== 'running') {
      settled = true
      clearTimeout(check)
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
    const reconcile = async () => {
      if (settled) return
      const beforeRead = revision
      try {
        const snapshot = await readHeadlessReceipt(() => transport.get(started.id))
        if (beforeRead === revision || snapshot.status !== 'running') publish(snapshot)
      } catch (error) {
        if (!settled && beforeRead === revision) {
          publish({ ...(latest ?? started), status: 'failed', error: 'Connection lost. Delivery is uncertain. ' + String(error) })
        }
      }
      schedule()
    }
    function schedule() {
      if (settled) return
      const since = revision
      check = setTimeout(() => {
        if (since === revision) void reconcile()
        else schedule()
      }, 30_000)
    }
    await reconcile()
    return { id: started.id, result, cancel: () => settled ? Promise.resolve(false) : transport.cancel(started.id) }
  } catch (error) {
    unsubscribe()
    if (currentId && !settled) await transport.cancel(currentId).catch(() => false)
    throw error
  }
}
