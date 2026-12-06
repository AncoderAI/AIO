import { copyFile, mkdir } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const destination = join(here, 'sidecar', 'sdk', 'aio.mjs')

/**
 * Stages the bundled AIO SDK gateway CLI beside the workbench service so a
 * packaged AIO can start the LLM gateway without a sibling SDK checkout.
 * Development tools fall back to AIO_SDK_ROOT or a sibling checkout.
 */
export async function stageGatewaySdk() {
  const source = [
    process.env.AIO_SDK_CLI,
    process.env.AIO_SDK_ROOT ? join(process.env.AIO_SDK_ROOT, 'apps', 'aio', 'dist', 'aio.mjs') : undefined,
    resolve(here, '..', '..', '..', 'AIO-SDK', 'apps', 'aio', 'dist', 'aio.mjs'),
  ].find((candidate) => {
    if (!candidate) return false
    try { return statSync(candidate).isFile() } catch { return false }
  })
  if (!source) {
    console.warn('AIO SDK gateway CLI not found; the packaged gateway will need AIO_SDK_CLI or AIO_SDK_ROOT.')
    return undefined
  }
  await mkdir(dirname(destination), { recursive: true })
  await copyFile(source, destination)
  console.log(`Staged AIO SDK gateway CLI from ${source}`)
  return destination
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await stageGatewaySdk()
}