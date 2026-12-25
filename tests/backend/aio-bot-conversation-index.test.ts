import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BotConversationIndex, restoreIndexedBotSession } from '../../research/tauri-spike/bot-conversation-index'

const roots: string[] = []

afterEach(async () => {
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true, maxRetries: 3 })
})

describe('BotConversationIndex', () => {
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
    expect(await restarted.find('claude', 'shared', root)).toBe('ordinary')
    expect(await restarted.find('codex', 'shared', root)).toBe('project-bot-a')
  })

  it('restores a native-session binding after restart and rejects another workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aio-bot-conversation-'))
    roots.push(root)
    const path = join(root, 'bindings.json')
    await new BotConversationIndex(path).bind('codex', 'native-session', 'project-a', root, 'conversation-1')
    const restored = new BotConversationIndex(path)
    await expect(restored.find('codex', 'native-session', root)).resolves.toBe('conversation-1')
    await expect(restored.findConversation('codex', 'conversation-1', root)).resolves.toBe('conversation-1')
    await expect(restored.findConversation('codex', 'forged', root)).resolves.toBeUndefined()
    await expect(restored.find('codex', 'native-session', join(root, 'other'))).resolves.toBeUndefined()
    await expect(restored.bind('codex', 'native-session', 'project-b', join(root, 'other'), 'conversation-2'))
      .rejects.toThrow(/conflicts/)

    const compressed = await restoreIndexedBotSession(restored, {
      id: 'coding:native-session', projectId: 'project-a', cwd: root, pluginId: 'codex',
      title: 'Summary after compaction removed the first turn', updatedAt: new Date().toISOString(), resume: 'native-session',
    })
    expect(compressed).toMatchObject({ role: 'bot', botConversationId: 'conversation-1' })
  })
})
