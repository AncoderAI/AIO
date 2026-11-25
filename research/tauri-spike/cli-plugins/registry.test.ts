import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { CodingCliPluginRegistry } from './registry'

async function fixture(state?: unknown) {
  const root = await mkdtemp(join(tmpdir(), 'aio-cli-registry-'))
  const file = join(root, 'profile', 'plugins.json')
  if (state !== undefined) {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify(state), 'utf8')
  }
  return { root, file, cleanup: () => rm(root, { recursive: true, force: true }) }
}

test('skips legacy CLI discovery when plugin state already exists', async (t) => {
  const files = await fixture({ version: 1, plugins: {} })
  t.after(files.cleanup)
  let migrations = 0
  const registry = new CodingCliPluginRegistry(files.file, async () => undefined)

  await registry.initialize(async () => {
    migrations += 1
    return ['omp', 'claude', 'codex']
  })

  assert.equal(migrations, 0)
})

test('runs lazy legacy discovery once before queued registry reads', async (t) => {
  const files = await fixture()
  t.after(files.cleanup)
  let migrations = 0
  const registry = new CodingCliPluginRegistry(files.file, async () => undefined)
  const initialized = registry.initialize(async () => {
    migrations += 1
    return []
  })

  const [initial, listed] = await Promise.all([initialized, registry.list()])

  assert.equal(migrations, 1)
  assert.deepEqual(listed, initial)
})
