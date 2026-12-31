import assert from 'node:assert/strict'
import { unlink, writeFile } from 'node:fs/promises'
import { Worker } from 'node:worker_threads'

const [script, path] = process.argv.slice(2)
const title = 'AIO OMP worker fixture'
const slot = JSON.stringify({ type: 'title', title }).padEnd(255) + '\n'
const header = JSON.stringify({ type: 'session', version: 3, id: 'fixture', cwd: 'fixture', timestamp: '2026-01-01T00:00:00.000Z' })
await writeFile(path, slot + header + '\n', { flag: 'wx' })
const worker = new Worker(script)
let deadline
try {
  const result = await new Promise((resolve, reject) => {
    deadline = setTimeout(() => reject(new Error('OMP metadata worker did not respond')), 5_000)
    worker.once('error', reject)
    worker.once('exit', (code) => reject(new Error('OMP metadata worker exited with ' + code)))
    worker.once('message', resolve)
    worker.postMessage({ id: 1, path })
  })
  assert.equal(result.id, 1)
  assert.equal(result.metadata?.id, 'fixture')
  assert.equal(result.metadata?.title, title)
} finally {
  clearTimeout(deadline)
  await worker.terminate()
  await unlink(path)
}
