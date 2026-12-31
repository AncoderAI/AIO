import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  NamedBotTaskConflict,
  type NamedBotTaskRun,
  type NamedBotTaskRunner,
  NamedBotTaskService,
} from '../../research/tauri-spike/bots/named-bot-tasks'

const services: NamedBotTaskService[] = []
const roots: string[] = []

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(run: NamedBotTaskRunner) {
  const root = await mkdtemp(join(tmpdir(), 'aio-project-agent-lifecycle-'))
  roots.push(root)
  const service = new NamedBotTaskService(join(root, 'tasks.json'), {
    omp: run, claude: run, codex: run, pi: run, 'grok-build': run,
  })
  services.push(service)
  return { root, service }
}

const start = (service: NamedBotTaskService, cwd: string, task: string) => service.start('project-owner', cwd, 'project-a', {
  task, agent: 'codex', prompt: `Run ${task}`, environment: {}, onCapacityLease: () => undefined,
})

describe('Project Agent lifecycle', () => {
  it('stops only the current generation and records the management action', async () => {
    let active!: NamedBotTaskRun
    const { root, service } = await fixture(async (turn) => {
      active = turn
      turn.onResume('native-stop')
      await new Promise<void>((_resolve, reject) => {
        turn.signal.addEventListener('abort', () => reject(turn.signal.reason), { once: true })
      })
      return { resume: 'native-stop', text: 'unreachable' }
    })
    await start(service, root, 'stoppable')
    expect(active.signal.aborted).toBe(false)

    await expect(service.stop('project-owner', 'stoppable', 2, 100, 'wrong generation'))
      .rejects.toBeInstanceOf(NamedBotTaskConflict)
    expect(active.signal.aborted).toBe(false)

    await expect(service.stop('project-owner', 'stoppable', 1, 1_000, 'goal changed')).resolves.toMatchObject({
      task: 'stoppable', generation: 1, status: 'failed',
      lastAction: { action: 'stop', actor: 'project-owner', result: 'applied', reason: 'goal changed' },
    })
    expect(active.signal.aborted).toBe(true)
    await expect(service.stop('project-owner', 'stoppable', 1, 100)).resolves.toMatchObject({
      lastAction: { action: 'stop', result: 'already-settled' },
    })
  })

  it('closes idempotently, blocks continuation, and restores the saved native session', async () => {
    const turns: NamedBotTaskRun[] = []
    const { root, service } = await fixture(async (turn) => {
      turns.push(turn)
      const resume = turn.resume ?? 'native-restore'
      turn.onResume(resume)
      return { resume, text: turn.resume ? 'continued' : 'started' }
    })
    await start(service, root, 'restorable')
    await expect(service.wait('project-owner', 'restorable', 1, 1_000)).resolves.toMatchObject({ status: 'idle' })

    await expect(service.closeTask('project-owner', 'restorable', 1, 100, 'free resources')).resolves.toMatchObject({
      closed: true,
      lastAction: { action: 'close', result: 'applied', reason: 'free resources' },
    })
    await expect(service.closeTask('project-owner', 'restorable', 1, 100)).resolves.toMatchObject({
      closed: true,
      lastAction: { action: 'close', result: 'already-closed' },
    })
    await expect(service.continue('project-owner', 'restorable', 'Continue', { onCapacityLease: () => undefined }))
      .rejects.toThrow('closed')

    const restored = await service.restoreTask('project-owner', 'restorable', 1, 'needed again')
    expect(restored).toMatchObject({
      lastAction: { action: 'restore', result: 'applied', reason: 'needed again' },
    })
    expect(restored).not.toHaveProperty('closed')
    await expect(service.continue('project-owner', 'restorable', 'Continue', { onCapacityLease: () => undefined }))
      .resolves.toMatchObject({ generation: 2, status: 'running' })
    await expect(service.wait('project-owner', 'restorable', 2, 1_000)).resolves.toMatchObject({ status: 'idle' })
    expect(turns).toHaveLength(2)
    expect(turns[1].resume).toBe('native-restore')
    await expect(service.closeTask('project-owner', 'restorable', 1, 100)).rejects.toBeInstanceOf(NamedBotTaskConflict)
  })

  it('reorders tasks by an owner-local one-based position and persists the audit record', async () => {
    const run: NamedBotTaskRunner = async (turn) => {
      turn.onResume(`native-${turn.prompt}`)
      return { resume: `native-${turn.prompt}`, text: 'done' }
    }
    const { root, service } = await fixture(run)
    await start(service, root, 'first')
    await start(service, root, 'second')
    await start(service, root, 'third')
    await Promise.all(['first', 'second', 'third'].map((task) => service.wait('project-owner', task, 1, 1_000)))

    await expect(service.reorder('project-owner', 'third', 1, 1, 'run first next time')).resolves.toMatchObject({
      lastAction: { action: 'reorder', result: 'applied', reason: 'run first next time' },
    })
    expect((await service.list('project-owner')).map((task) => task.task)).toEqual(['third', 'first', 'second'])
    const reopened = new NamedBotTaskService(join(root, 'tasks.json'), {
      omp: run, claude: run, codex: run, pi: run, 'grok-build': run,
    })
    services.push(reopened)
    expect(await reopened.list('project-owner')).toMatchObject([
      { task: 'third', lastAction: { action: 'reorder', actor: 'project-owner', reason: 'run first next time' } },
      { task: 'first' },
      { task: 'second' },
    ])
    await expect(service.reorder('project-owner', 'first', 2, 1)).rejects.toBeInstanceOf(NamedBotTaskConflict)
    await expect(service.reorder('project-owner', 'first', 1, 0)).rejects.toThrow('position')
  })
})
