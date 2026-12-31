import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { projectResources } from '../../research/tauri-spike/platform/plugins/project-resources'

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'aio-resources-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const authorize = vi.fn(async (id: string, path: string) => {
    if (path !== join(root, id)) throw Error('wrong project')
  })
  const run = (id: string, args = {}) => projectResources(root, {
    projectId: id, projectPath: join(root, id), action: 'list', ...args,
  }, authorize)
  return { run, authorize }
}

it('keeps static text local to its binding across database reopens and revocation', async () => {
  const { run } = await setup()
  const [item] = await run('a')
  expect(item.bound).toBe(false)
  expect(item.text).toBeUndefined()
  const bind = { id: item.id, action: 'bind' }
  await run('a', bind)
  const active = await run('a', bind)
  expect(active[0].text).toBeTruthy()
  expect(await run('a')).toEqual(active)
  expect((await run('b'))[0]).toEqual(item)
  await run('b', bind)
  await run('a', { ...bind, action: 'unbind' })
  expect((await run('a'))[0]).toEqual(item)
  expect(await run('b')).toEqual(active)
})

it('rejects caller-provided manifests, executable contributions and unauthorized paths', async () => {
  const { run, authorize } = await setup()
  const [item] = await run('a')
  for (const patch of [{ manifest: {} }, { action: 'execute' }, { id: '../other' }, { projectPath: 'foreign' }]) {
    await expect(run('a', { action: 'bind', id: item.id, ...patch })).rejects.toThrow()
  }
  authorize.mockRejectedValueOnce(Error('revoked'))
  await expect(run('a', { action: 'bind', id: item.id })).rejects.toThrow('revoked')
  expect((await run('a'))[0]).toEqual(item)
})
