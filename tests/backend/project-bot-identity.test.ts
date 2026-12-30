import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { ProjectBotLifecycle, validProvider } from '../../research/tauri-spike/project-bot/lifecycle'
import { manageProjectExecutor } from '../../research/tauri-spike/project-bot/management'
import { HEADLESS_PROVIDERS, isHeadlessProvider } from '../../src/types/api'

const scope = { projectId: 'project', ownerId: 'owner', cwd: process.cwd() }
const timestamp = '2026-01-01T00:00:00Z'
const history = {
  ...scope, scopeCwd: scope.cwd, id: 'bot', conversationId: 'conversation', agent: 'grok-build',
  name: 'Reviewer', model: 'saved', reason: 'Review', position: 1, state: 'open',
  generation: 'original', createdAt: timestamp, updatedAt: timestamp,
}

async function fixture(bots: unknown[]) {
  const root = await mkdtemp(join(tmpdir(), 'project-bot-identity-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'state.json')
  const original = Buffer.from(JSON.stringify({ version: 1, bots }, null, 2) + '\n')
  await writeFile(path, original)
  const start = vi.fn()
  const service = new ProjectBotLifecycle(path, {
    start, waitForSession: vi.fn(), cancel: vi.fn(), active: () => [], sessions: async () => [], sessionId: vi.fn(),
  })
  const list = () => service.manage(scope, { action: 'list' }, new AbortController().signal)
  return { list, start, path, original }
}

describe('Project Bot agent identity', () => {
  it('keeps validProvider aligned with the platform identities', () => {
    expect(validProvider).toBe(isHeadlessProvider)
    expect(HEADLESS_PROVIDERS).toEqual(expect.arrayContaining(['omp', 'claude', 'codex', 'pi', 'grok-build']))
    for (const id of HEADLESS_PROVIDERS) expect(validProvider(id)).toBe(true)
    for (const id of ['unknown', 'Codex', ' codex', ['pi'], null]) expect(validProvider(id)).toBe(false)
  })

  it('reads a version 1 Bot without an available executor or live session', async () => {
    const { list, start } = await fixture([history])
    await expect(list()).resolves.toMatchObject({ bots: [{ agent: history.agent, generation: history.generation }] })
    expect(start).not.toHaveBeenCalled()
  })

  it('checks readiness before looking up models or creating a Bot', async () => {
    const agent = { id: 'grok-build' as const, label: 'Grok', ready: false }
    const listModels = vi.fn(async () => [{ id: history.model, label: 'Saved' }])
    const manageProjectBot = vi.fn()
    const create = () => manageProjectExecutor({
      manageProjectBot, catalog: { listAgents: async () => [agent], listModels },
    }, scope, true, {
      action: 'create', agent: agent.id, name: 'New', reason: 'Review', prompt: 'Review', model: history.model,
    }, new AbortController().signal)
    await expect(create()).rejects.toThrow('Requested Bot agent is unavailable')
    expect(listModels).not.toHaveBeenCalled()
    expect(manageProjectBot).not.toHaveBeenCalled()
    agent.ready = true
    await create()
    expect(listModels).toHaveBeenCalledWith(agent.id, scope.cwd, scope.projectId)
    expect(manageProjectBot).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['unknown agent', { agent: 'future-agent' }],
    ['damaged record', { generation: '' }],
  ] as const)('rejects mixed history with a %s without rewriting it', async (_, invalid) => {
    const other = { ...history, id: 'other', conversationId: 'other', position: 2, ...invalid }
    const { list, start, path, original } = await fixture([history, other])
    await expect(list()).rejects.toThrow('Invalid Project Bot lifecycle record')
    expect(start).not.toHaveBeenCalled()
    expect(await readFile(path)).toEqual(original)
  })
})
