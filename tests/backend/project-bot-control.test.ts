import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import { ProjectBotControl, projectControlInput } from '../../research/tauri-spike/project-bot/control'

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'aio-project-control-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'control.json')
  const scope = { projectId: 'alpha', cwd: join(directory, 'repo'), ownerId: 'project-owner' }
  return { control: new ProjectBotControl(path), path, scope }
}

describe('Project Bot host control', () => {
  it('fails closed on conflicting persisted scopes and retries after repair', async () => {
    const { control, path, scope } = await fixture()
    await control.manage(scope, { action: 'pause', reason: 'user' })
    const original = await readFile(path, 'utf8')
    const state = JSON.parse(original)
    state.scopes.unshift({ ...state.scopes[0], paused: false, cwd: scope.cwd + '/.' })
    await writeFile(path, JSON.stringify(state))
    const restored = new ProjectBotControl(path)
    await expect(restored.assertDispatch(scope)).rejects.toThrow('Invalid Project Bot control state')
    await writeFile(path, original)
    await expect(restored.assertDispatch(scope)).rejects.toThrow('paused')
  })

  it('orders takeover and old stop admission without blocking another project', async () => {
    const { control, scope } = await fixture()
    const target = { kind: 'task' as const, task: 'audit' }
    const order: string[] = []
    const first = control.run(scope, async () => {
      await control.assertManagement(scope, target, 1)
      await Promise.resolve()
      order.push('stop admitted')
    })
    const takeover = control.run(scope, async () => {
      await control.manage(scope, { action: 'takeover', ...target, generation: 1, reason: 'user' })
      order.push('taken over')
    })
    const stale = control.run(scope, () => control.assertManagement(scope, target, 1))
    await control.run({ ...scope, projectId: 'other' }, async () => { order.push('other') })
    await expect(stale).rejects.toThrow('original session')
    await Promise.all([first, takeover])
    expect(order).toEqual(['other', 'stop admitted', 'taken over'])
  })

  it('persists a paused admission boundary and resumes without affecting running work', async () => {
    const { control, path, scope } = await fixture()
    await control.manage(scope, { action: 'pause', reason: 'user requested a handoff' })
    await expect(control.assertDispatch(scope)).rejects.toThrow('paused')
    expect(await control.manage(scope, { action: 'status' })).toMatchObject({
      paused: true, reason: 'user requested a handoff', takeovers: [],
    })

    const restored = new ProjectBotControl(path)
    await expect(restored.assertDispatch(scope)).rejects.toThrow('paused')
    await restored.manage(scope, { action: 'resume', reason: 'user resumed coordination' })
    await expect(restored.assertDispatch(scope)).resolves.toBeUndefined()
  })

  it('blocks dispatch and every management generation after takeover until an explicit matching release', async () => {
    const { control, scope } = await fixture()
    const target = { kind: 'task' as const, task: 'audit' }
    await control.manage(scope, { action: 'takeover', ...target, generation: 4, reason: 'continue in original session' })

    await expect(control.assertDispatch(scope, target)).rejects.toThrow('original session')
    await expect(control.assertManagement(scope, target, 4)).rejects.toThrow('original session')
    await expect(control.assertManagement(scope, target, 999)).rejects.toThrow('original session')
    await expect(control.manage(scope, { action: 'release', ...target, generation: 999, reason: 'forged' }))
      .rejects.toThrow('stale')

    await control.manage(scope, { action: 'release', ...target, generation: 4, reason: 'return control' })
    await expect(control.assertManagement(scope, target, 4)).resolves.toBeUndefined()
  })

  it('serializes concurrent changes and rejects unexpected control fields', async () => {
    const { control, path, scope } = await fixture()
    await Promise.all([
      control.manage(scope, { action: 'pause', reason: 'pause' }),
      control.manage(scope, { action: 'takeover', kind: 'bot', id: 'coding:one', generation: 'run-one', reason: 'take over' }),
    ])
    const state = JSON.parse(await readFile(path, 'utf8'))
    expect(state.scopes[0]).toMatchObject({ paused: true, takeovers: [{ target: 'coding:one', generation: 'run-one' }] })
    expect(() => projectControlInput({ action: 'status', projectId: 'foreign' })).toThrow('Unexpected')
    expect(() => projectControlInput({ action: 'takeover', kind: 'task', task: 'audit', generation: 0, reason: 'bad' })).toThrow()
  })
})
