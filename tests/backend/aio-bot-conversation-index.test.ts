import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BotConversationIndex, restoreIndexedBotSession } from '../../research/tauri-spike/bot-conversation-index'

const roots: string[] = []

afterEach(async () => {
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true, maxRetries: 3 })
})

describe('BotConversationIndex', () => {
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
