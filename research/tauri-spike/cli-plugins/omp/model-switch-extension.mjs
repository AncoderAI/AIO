import { readFile, writeFile, rename } from 'node:fs/promises'
import { join } from 'node:path'

export default function (api) {
  const directory = process.env.AIO_OMP_MODEL_SWITCH_DIR
  if (!directory) return
  delete process.env.AIO_OMP_MODEL_SWITCH_DIR

  let timer
  let current
  let idleAfter = 0
  const busy = new Set()
  const receipt = join(directory, 'receipt.json')

  const check = (context) => {
    if (current) return current
    if (busy.size || !context.isIdle() || Date.now() < idleAfter) return
    current = (async () => {
      const request = await readFile(join(directory, 'request.json'), 'utf8')
        .then(JSON.parse).catch(() => undefined)
      if (!request || Date.now() >= request.expiresAt || busy.size || !context.isIdle()) return
      if (request.id === lastHandled) return
      let error
      try {
        let model = context.models?.list?.().find(({ provider, id }) => provider === 'magpie' && id === request.route)
          ?? context.modelRegistry?.find?.('magpie', request.route)
        if (!model && context.modelRegistry?.refresh) {
          await context.modelRegistry.refresh()
          if (busy.size || !context.isIdle() || Date.now() >= request.expiresAt) return
          model = context.modelRegistry.find('magpie', request.route)
        }
        if (!model || !await api.setModel(model)) throw new Error('This route is unavailable in the running session')
        const applied = context.models?.current?.() ?? context.getModel?.() ?? context.model
        if (applied?.provider !== 'magpie' || applied.id !== request.route) throw new Error('The terminal did not confirm the model selection')
      } catch (failure) {
        error = failure instanceof Error ? failure.message : String(failure)
      }
      await writeFile(receipt + '.tmp', JSON.stringify({ id: request.id, error }))
      await rename(receipt + '.tmp', receipt)
      lastHandled = request.id
    })().catch(() => undefined).finally(() => { current = undefined })
    return current
  }
  let lastHandled

  api.on('session_start', (_event, context) => {
    clearInterval(timer)
    timer = setInterval(() => { void check(context) }, 150)
    timer.unref?.()
    return writeFile(join(directory, 'ready'), '')
  })
  api.on('session_shutdown', () => { clearInterval(timer) })
  api.on('agent_start', () => { busy.add('agent') })
  api.on('agent_end', (event) => {
    if (event.isTerminal === false) return
    busy.delete('agent')
    idleAfter = Date.now() + 500
  })
  api.on('auto_retry_start', () => { busy.add('retry') })
  api.on('auto_retry_end', () => { busy.delete('retry') })
  api.on('auto_compaction_start', () => { busy.add('compact') })
  api.on('auto_compaction_end', () => { busy.delete('compact') })
  api.on('input', async (_event, context) => { await check(context) })
}
