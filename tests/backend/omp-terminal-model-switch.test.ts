import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { OmpTerminalModelSwitch } from '../../research/tauri-spike/cli-plugins/omp/omp-terminal-model-switch'

it('holds the next submission for the latest selection and ignores an older receipt', async () => {
  const channel = await OmpTerminalModelSwitch.create('')
  const path = (name: string) => join(channel.directory, name)
  const request = async () => JSON.parse(await readFile(path('request.json'), 'utf8')) as { id: string; route: string }
  try {
    await writeFile(path('ready'), '')
    const first = channel.switchTo('route-b').catch((error: Error) => error.message)
    await expect.poll(async () => (await request().catch(() => undefined))?.route).toBe('route-b')
    const original = await request()
    const submitted = channel.waitForSelection()
    let released = false
    void submitted.then(() => { released = true }, () => undefined)

    const second = channel.switchTo('route-c')
    await expect.poll(async () => (await request()).route).toBe('route-c')
    await writeFile(path('receipt.json'), JSON.stringify({ id: original.id }))
    expect(await first).toMatch(/superseded/i)
    expect(released).toBe(false)

    const latest = await request()
    await writeFile(path('receipt.json'), JSON.stringify({ id: latest.id }))
    await Promise.all([second, submitted])
    expect(released).toBe(true)
  } finally {
    await channel.close()
  }
})

it('rejects a queued model change when its terminal closes', async () => {
  const channel = await OmpTerminalModelSwitch.create('')
  const switching = channel.switchTo('route-b')
  const rejected = expect(switching).rejects.toThrow(/closed/i)
  await channel.close()
  await rejected
})
