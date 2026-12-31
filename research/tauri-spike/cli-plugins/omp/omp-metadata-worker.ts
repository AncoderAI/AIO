import { parentPort } from 'node:worker_threads'
import { createOmpSessionMetadataReader } from '../../../../electron/main/sessions/omp'

const port = parentPort
if (!port) throw new Error('OMP metadata worker requires a parent port')
const read = createOmpSessionMetadataReader()

port.on('message', async ({ id, path }: { id: number; path: string }) => {
  try {
    const metadata = await read(path)
    port.postMessage({ id, metadata })
  } catch (error) {
    port.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
  }
})
