import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'

interface Waiter {
  path: string
  resolve(release: () => void): void
  reject(error: unknown): void
  signal?: AbortSignal
  abort?: () => void
}

async function normalized(path: string) {
  const absolute = await realpath(path)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function overlaps(left: string, right: string) {
  const inside = (path: string) => path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
  return inside(relative(left, right)) || inside(relative(right, left))
}

// Only raised before a Bot starts. Wait outside the coordinator's control lock,
// then repeat admission so pause, takeover and dependency checks stay current.
export class ProjectDirectoryBusy extends Error {
  constructor(readonly wait: () => Promise<void>) {
    super('Project directory in use')
  }
}

export class ProjectDirectoryIsolation {
  private readonly active = new Set<string>()
  private readonly waiters: Waiter[] = []
  private readonly jobs = new Map<string, () => void>()

  async acquire(cwd: string, signal?: AbortSignal): Promise<() => void> {
    return this.acquireChecked(cwd, await normalized(cwd), signal)
  }

  private async acquireChecked(cwd: string, path: string, signal?: AbortSignal) {
    const release = await this.enqueue(path, signal)
    try {
      // A junction can be retargeted while this request waits for the lease.
      if (await normalized(cwd) !== path) throw new Error('Project directory changed while waiting')
      signal?.throwIfAborted()
      return release
    } catch (error) {
      release()
      throw error
    }
  }

  async startJob<T extends { id: string }>(cwd: string, signal: AbortSignal, start: () => Promise<T>,
    running: (id: string) => boolean) {
    const path = await normalized(cwd)
    if ([...this.active].some(active => overlaps(active, path))) {
      throw new ProjectDirectoryBusy(async () => {
        const release = await this.acquireChecked(cwd, path, signal)
        release()
      })
    }
    const release = await this.acquireChecked(cwd, path, signal)
    try {
      signal.throwIfAborted()
      const job = await start()
      if (running(job.id)) this.bindJob(job.id, release)
      else release()
      return job
    } catch (error) {
      release()
      throw error
    }
  }

  private enqueue(path: string, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted()
    return new Promise((resolveAcquire, reject) => {
      const waiter: Waiter = { path, resolve: resolveAcquire, reject, signal }
      if (signal) {
        waiter.abort = () => {
          const index = this.waiters.indexOf(waiter)
          if (index >= 0) this.waiters.splice(index, 1)
          reject(signal.reason)
        }
        signal.addEventListener('abort', waiter.abort, { once: true })
      }
      this.waiters.push(waiter)
      this.drain()
    })
  }

  bindJob(id: string, release: () => void) {
    if (this.jobs.has(id)) throw new Error('Project job already owns a directory lease')
    this.jobs.set(id, release)
  }

  settleJob(id: string) {
    const release = this.jobs.get(id)
    if (!release) return
    this.jobs.delete(id)
    release()
  }

  private drain() {
    for (let index = 0; index < this.waiters.length;) {
      const waiter = this.waiters[index]
      if (waiter.signal?.aborted) {
        this.waiters.splice(index, 1)
        waiter.reject(waiter.signal.reason)
        continue
      }
      if ([...this.active].some(path => overlaps(path, waiter.path))) {
        index += 1
        continue
      }
      this.waiters.splice(index, 1)
      if (waiter.abort) waiter.signal?.removeEventListener('abort', waiter.abort)
      this.active.add(waiter.path)
      let released = false
      waiter.resolve(() => {
        if (released) return
        released = true
        this.active.delete(waiter.path)
        this.drain()
      })
    }
  }
}
