import { describe, expect, it } from 'vitest'
import { botConversationOwnerId } from '../../research/tauri-spike/contracts/bot-conversation'

describe('Bot conversation ownership', () => {
  it('is stable within one authorized workspace and isolated across projects and directories', () => {
    const owner = botConversationOwnerId('project-a', '/work/project-a', 'conversation-1')
    expect(owner).toMatch(/^[0-9a-f]{64}$/)
    expect(botConversationOwnerId('project-a', '/work/project-a', 'conversation-1')).toBe(owner)
    expect(botConversationOwnerId('project-b', '/work/project-a', 'conversation-1')).not.toBe(owner)
    expect(botConversationOwnerId('project-a', '/work/project-b', 'conversation-1')).not.toBe(owner)
    expect(botConversationOwnerId('project-a', '/work/project-a', 'conversation-2')).not.toBe(owner)
  })
})
