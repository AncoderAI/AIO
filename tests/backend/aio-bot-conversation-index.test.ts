import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { botConversationOwnerId } from '../../research/tauri-spike/contracts/bot-conversation'
import { BotConversationIndex, restoreIndexedBotSession } from '../../research/tauri-spike/bots/bot-conversation-index'
import { HeadlessService } from '../../research/tauri-spike/headless/headless-service'

const roots: string[] = []

afterEach(async () => {
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true, maxRetries: 3 })
})

describe('BotConversationIndex', () => {
  it('maps only live child owners to their exact grant, directory and conversation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-active-'))
    roots.push(root)
    const index = new BotConversationIndex(join(root, 'bindings.json'))
    await index.bind('codex', 'first', 'grant', root, 'one')
    await index.bind('codex', 'second', 'grant', root, 'two')
    const owners = new Set([botConversationOwnerId('parent', root, 'two'), botConversationOwnerId('grant', root, 'one')])
    expect(await index.activeBindings(owners)).toMatchObject([{ resume: 'first', conversationId: 'one' }])
    expect(await index.activeBindings(new Set())).toEqual([])
  })

  it('retries a failed load and preserves other provider and ordinary bindings across restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-index-'))
    roots.push(root)
    const path = join(root, 'bindings.json')
    const index = new BotConversationIndex(path)
    await writeFile(path, '{')
    await expect(index.claimProjectBot('project-bot-a')).rejects.toThrow()
    await writeFile(path, JSON.stringify({ version: 1, bindings: [] }))
    await Promise.all([
      index.claimProjectBot('project-bot-a'),
      index.bind('claude', 'shared', 'a', root, 'ordinary'),
      index.bind('codex', 'shared', 'a', root, 'project-bot-a'),
    ])
    const restarted = new BotConversationIndex(path)
    expect(await restarted.find('claude', 'shared', root, 'a')).toBe('ordinary')
    expect(await restarted.find('codex', 'shared', root, 'a')).toBe('project-bot-a')
  })

  it('creates a new Bot after a pre-admission quota failure and only hands back a bound ID', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-bot-quota-'))
    roots.push(root)
    const path = join(root, 'bindings.json')
    const index = new BotConversationIndex(path)
    const owners: string[] = []
    const service = new HeadlessService({
      authorize: async (_, cwd) => cwd,
      requireReady: async () => '/bin/agent',
      prepareBot: async (_, _project, id) => {
        owners.push(id)
        return { id, environment: {}, systemPrompt: 'bot' }
      },
      startCoding: async (provider, cwd, _prompt, _images, _model, resume) => {
        expect(resume).toBeUndefined()
        if (owners.length === 1) throw new Error('quota exceeded')
        return { provider, cwd, id: `native-${owners.length}`, status: 'idle', revision: 1, messages: [] }
      },
      resolveBotConversationId: index.findConversation.bind(index),
      bindBotConversation: index.bind.bind(index),
      cancelCoding: vi.fn(), startOmp: vi.fn(), cancelOmp: vi.fn(), publish: vi.fn(),
    })
    const options = { projectId: 'project-a', cwd: root, role: 'bot', prompt: 'continue' }
    await expect(service.start({ ...options, pluginId: 'codex', botConversationId: 'client-id' })).rejects.toThrow('quota exceeded')
    expect(owners[0]).not.toBe('client-id')
    const next = await service.start({ ...options, pluginId: 'claude', botHandoffFrom: 'codex', botConversationId: owners[0] })
    expect(next.botConversationId).toMatch(/^[0-9a-f-]{36}$/)
    expect(next.botConversationId).not.toBe(owners[0])
    expect(next.requestedBotConversationId).toBe(owners[0])
    const botConversationId = next.botConversationId
    for (const [botHandoffFrom, pluginId] of [['claude', 'codex'], ['codex', 'claude'], ['claude', 'codex']] as const) {
      const job = await service.start({ ...options, pluginId, botHandoffFrom, botConversationId })
      expect(job.botConversationId).toBe(botConversationId)
      await expect(new BotConversationIndex(path).find(pluginId, job.resume!, root, options.projectId)).resolves.toBe(botConversationId)
    }
    expect(owners.slice(1)).toEqual(Array(4).fill(botConversationId))
    const forged = await service.start({ ...options, pluginId: 'claude', botHandoffFrom: 'pi', botConversationId })
    expect(forged.botConversationId).not.toBe(botConversationId)
    expect(owners.at(-1)).toBe(forged.botConversationId)
  })

  it('rejects a handoff whose only source session has conflicting owners', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-bot-source-conflict-'))
    roots.push(root)
    const path = join(root, 'bindings.json')
    await new BotConversationIndex(path).bind('codex', 'native', 'project-a', root, 'conversation-1')
    const state = JSON.parse(await readFile(path, 'utf8'))
    state.bindings.push({ ...state.bindings[0], conversationId: 'conversation-2' })
    await writeFile(path, JSON.stringify(state))
    const restored = new BotConversationIndex(path)
    await expect(restored.find('codex', 'native', root, 'project-a')).resolves.toBeUndefined()
    await expect(restored.findConversation('codex', 'conversation-1', root, 'project-a')).resolves.toBeUndefined()
  })

  it('restores a native-session binding after restart and rejects another workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-bot-conversation-'))
    roots.push(root)
    const path = join(root, 'bindings.json')
    await new BotConversationIndex(path).bind('codex', 'native-session', 'project-a', root, 'conversation-1')
    const restored = new BotConversationIndex(path)
    await expect(restored.find('codex', 'native-session', root, 'project-a')).resolves.toBe('conversation-1')
    await expect(restored.findConversation('codex', 'conversation-1', root, 'project-a')).resolves.toBe('conversation-1')
    await expect(restored.findConversation('codex', 'forged', root, 'project-a')).resolves.toBeUndefined()
    await expect(restored.find('codex', 'native-session', root, 'project-b')).resolves.toBeUndefined()
    await expect(restored.find('codex', 'native-session', join(root, 'other'), 'project-a')).resolves.toBeUndefined()
    await expect(restored.bind('codex', 'native-session', 'project-b', join(root, 'other'), 'conversation-2'))
      .rejects.toThrow(/conflicts/)

    const compressed = await restoreIndexedBotSession(restored, {
      id: 'coding:native-session', projectId: 'project-a', cwd: root, pluginId: 'codex',
      title: 'Summary after compaction removed the first turn', updatedAt: new Date().toISOString(), resume: 'native-session',
    })
    expect(compressed).toMatchObject({ role: 'bot', botConversationId: 'conversation-1' })
  })

  it('restores worktree history under its grant and removes unverified Project Bot identities', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-bot-worktree-history-'))
    roots.push(root)
    const index = new BotConversationIndex(join(root, 'bindings.json'))
    await index.bind('codex', 'native', 'worktree-grant', root, 'conversation-1')
    const summary = {
      id: 'coding:native', projectId: 'owner', cwd: root, pluginId: 'codex' as const,
      title: 'Worktree history', updatedAt: new Date().toISOString(), resume: 'native',
    }
    await expect(restoreIndexedBotSession(index, summary, 'worktree-grant'))
      .resolves.toMatchObject({ projectId: 'owner', role: 'bot', botConversationId: 'conversation-1' })
    await expect(restoreIndexedBotSession(index, summary, null))
      .resolves.toMatchObject({ botConversationId: 'conversation-1' })
    await expect(restoreIndexedBotSession(index, summary, 'other-grant')).resolves.toEqual(summary)

    await index.bind('codex', 'project-native', 'owner', root, 'project-bot-owner')
    const projectBot = { ...summary, resume: 'project-native', botConversationId: 'project-bot-owner' }
    await expect(restoreIndexedBotSession(index, projectBot)).resolves.toMatchObject({ botConversationId: 'project-bot-owner' })
    for (const grant of ['worktree-grant', null]) {
      await expect(restoreIndexedBotSession(index, { ...projectBot, projectId: 'other-owner' }, grant))
        .resolves.toMatchObject({ botConversationId: undefined })
    }
  })

  it('allows repeated provider bindings within one scope and rejects conflicting bindings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-bot-handoff-index-'))
    roots.push(root)
    const path = join(root, 'bindings.json')
    const index = new BotConversationIndex(path)
    await index.bind('codex', 'codex-1', 'project-a', root, 'conversation-1')
    const [handoff, conflict] = await Promise.allSettled([
      index.bind('claude', 'claude-1', 'project-a', root, 'conversation-1'),
      index.bind('pi', 'pi-1', 'project-b', root, 'conversation-1'),
    ])
    expect(handoff.status).toBe('fulfilled')
    expect(conflict).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringMatching(/conflicts/) }) })
    await expect(index.bind('pi', 'pi-1', 'project-a', join(root, 'other'), 'conversation-1')).rejects.toThrow(/conflicts/)
    await expect(index.bind('codex', 'codex-1', 'project-a', root, 'another-conversation')).rejects.toThrow(/conflicts/)
    await index.bind('codex', 'codex-2', 'project-a', root, 'conversation-1')
    await index.bind('codex', 'codex-2', 'project-a', root, 'conversation-1')

    const restored = new BotConversationIndex(path)
    for (const provider of ['codex', 'claude'] as const) {
      await expect(restored.findConversation(provider, 'conversation-1', root, 'project-a')).resolves.toBe('conversation-1')
      await expect(restored.findConversation(provider, 'conversation-1', root, 'project-b')).resolves.toBeUndefined()
      await expect(restored.findConversation(provider, 'conversation-1', join(root, 'other'), 'project-a')).resolves.toBeUndefined()
    }
    await expect(restored.findConversation('pi', 'conversation-1', root, 'project-a')).resolves.toBeUndefined()
  })

  it('fails closed when an existing index contains a logical ID bound to multiple scopes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-bot-handoff-conflict-'))
    roots.push(root)
    const path = join(root, 'bindings.json')
    await new BotConversationIndex(path).bind('codex', 'native-session', 'project-a', root, 'conversation-1')
    const state = JSON.parse(await readFile(path, 'utf8'))
    state.bindings.push({ ...state.bindings[0], pluginId: 'claude', projectId: 'project-b' })
    await writeFile(path, JSON.stringify(state))

    const restored = new BotConversationIndex(path)
    await expect(restored.findConversation('codex', 'conversation-1', root, 'project-a')).resolves.toBeUndefined()
    await expect(restored.findConversation('claude', 'conversation-1', root, 'project-b')).resolves.toBeUndefined()
    await expect(restored.find('codex', 'native-session', root, 'project-a')).resolves.toBeUndefined()
  })
})
