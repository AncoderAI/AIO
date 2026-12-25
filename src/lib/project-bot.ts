export function projectBotConversationId(ownerProjectId: string): string {
  return `project-bot-${ownerProjectId}`
}

export function isProjectBot(
  session: { role?: 'bot'; botConversationId?: string },
  ownerProjectId: string,
): boolean {
  return session.role === 'bot' && session.botConversationId === projectBotConversationId(ownerProjectId)
}
