import type { CodingMessage } from '../types/coding'

export function interleaveSteeredInputs<T extends Omit<CodingMessage, 'images'>>(messages: T[]): T[] {
  if (!messages.some(message => message.assistantOffset !== undefined)) return messages
  const result: T[] = []
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (message.role !== 'user' || message.assistantOffset === undefined) {
      result.push(message)
      continue
    }
    const steered: T[] = []
    while (index < messages.length && messages[index].role === 'user'
      && messages[index].assistantOffset !== undefined) steered.push(messages[index++])
    const assistant = messages[index]
    if (!assistant || assistant.role !== 'assistant') {
      result.push(...steered)
      if (assistant) result.push(assistant)
      continue
    }
    let start = 0
    for (const input of steered) {
      const end = Math.max(start, Math.min(assistant.text.length, input.assistantOffset ?? start))
      const activities = assistant.activities?.flatMap(activity => {
        const offset = activity.textOffset ?? assistant.text.length
        return offset >= start && offset < end ? [{ ...activity, textOffset: offset - start }] : []
      })
      if (end > start || activities?.length) result.push({ ...assistant, text: assistant.text.slice(start, end),
        ...(activities?.length ? { activities } : { activities: undefined }), timestamp: undefined, durationMs: undefined })
      result.push({ ...input, assistantOffset: undefined })
      start = end
    }
    const activities = assistant.activities?.flatMap(activity => {
      const offset = activity.textOffset ?? assistant.text.length
      return offset >= start ? [{ ...activity, textOffset: offset - start }] : []
    })
    if (start < assistant.text.length || activities?.length || assistant.timestamp !== undefined) {
      result.push({ ...assistant, text: assistant.text.slice(start), ...(activities?.length ? { activities } : { activities: undefined }) })
    }
  }
  return result
}
