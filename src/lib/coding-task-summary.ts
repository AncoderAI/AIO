import { splitTerminalContextBlock } from './terminal-context'

export const CODING_TASK_SUMMARY_MAX_CHARS = 140

export function summarizeCodingTask(value: string): string {
  const characters: string[] = []
  let pendingSpace = false
  let truncated = false
  for (const character of splitTerminalContextBlock(value).text) {
    const codePoint = character.codePointAt(0) ?? 0
    if (/\s/.test(character) || codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) {
      pendingSpace = characters.length > 0
      continue
    }
    if (pendingSpace) {
      if (characters.length === CODING_TASK_SUMMARY_MAX_CHARS) { truncated = true; break }
      characters.push(' ')
      pendingSpace = false
    }
    if (characters.length === CODING_TASK_SUMMARY_MAX_CHARS) { truncated = true; break }
    characters.push(character)
  }
  if (truncated) characters.splice(CODING_TASK_SUMMARY_MAX_CHARS - 1, 1, '…')
  return characters.join('')
}
