import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

export class OmpTerminalModelSwitch {
  readonly extension: string
  #latest?: { id: string; promise: Promise<void> }
  #writes = Promise.resolve()
  #closed = false
  #switching = false

  get switching(): boolean { return this.#switching }

  private constructor(readonly directory: string, readonly agent: 'omp' | 'pi') {
    this.extension = join(directory, 'model-switch.mjs')
  }

  static async create(source: string, agent: 'omp' | 'pi' = 'omp'): Promise<OmpTerminalModelSwitch> {
    const channel = new OmpTerminalModelSwitch(await mkdtemp(join(tmpdir(), 'aio-' + agent + '-model-')), agent)
    try {
      await writeFile(channel.extension, source)
      return channel
    } catch (error) {
      await channel.close()
      throw error
    }
  }

  switchTo(route: string): Promise<void> {
    const id = randomUUID()
    const expiresAt = Date.now() + 15 * 60_000
    const previous = this.#writes
    const write = previous.then(async () => {
      if (this.#closed || this.#latest?.id !== id) return
      const request = join(this.directory, 'request.json')
      await writeFile(request + '.tmp', JSON.stringify({ id, route, expiresAt }))
      await rename(request + '.tmp', request)
    })
    this.#writes = write.catch(() => undefined)
    this.#switching = true
    const promise = write.then(() => this.#receipt(id, expiresAt)).finally(() => {
      if (this.#latest?.id === id) this.#switching = false
    })
    this.#latest = { id, promise }
    return promise
  }

  async waitForSelection(): Promise<void> {
    while (this.#latest) {
      const selection = this.#latest
      try {
        await selection.promise
      } catch (error) {
        if (this.#latest !== selection) continue
        this.#latest = undefined
        throw error
      }
      if (this.#latest === selection) return
    }
  }

  async #receipt(id: string, expiresAt: number): Promise<void> {
    const readyDeadline = Date.now() + 15_000
    let ready = false
    while (!this.#closed && this.#latest?.id === id && Date.now() < expiresAt) {
      ready ||= await readFile(join(this.directory, 'ready')).then(() => true, () => false)
      if (!ready && Date.now() >= readyDeadline) throw new Error(this.agent.toUpperCase() + ' did not load the model switch extension')
      const result = await readFile(join(this.directory, 'receipt.json'), 'utf8')
        .then((text) => JSON.parse(text) as { id: string; error?: string }).catch(() => undefined)
      if (result?.id === id) {
        if (result.error) throw new Error(result.error)
        return
      }
      await delay(100)
    }
    throw new Error(this.#closed ? 'Terminal is closed'
      : this.#latest?.id !== id ? 'Model selection was superseded' : this.agent.toUpperCase() + ' did not confirm the model switch in time')
  }

  async close(): Promise<void> {
    this.#closed = true
    await this.#writes
    const files = ['ready', 'request.json', 'request.json.tmp', 'receipt.json', 'receipt.json.tmp', 'model-switch.mjs']
    await Promise.all(files.map((name) => unlink(join(this.directory, name)).catch(() => undefined)))
    await rmdir(this.directory).catch(() => undefined)
  }
}
