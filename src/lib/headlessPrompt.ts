import { agentHandoffRequest, botHandoffRequest } from './bot-handoff'
import { visiblePrompt } from './prediction-protocol'

export const BOT_INTRO = 'You are the AIO Bot for this workspace.'
export const AIO_FOLLOW_UP_INTRO = 'You are running as an AIO headless coding agent.'
const HEADLESS_PROMPT_INTROS = [BOT_INTRO, AIO_FOLLOW_UP_INTRO]
export const BOT_PROMPT_BOUNDARY = '\n\nUser task:\n'

export function isAioBotPrompt(text: string): boolean {
  return text.startsWith(BOT_INTRO)
}

export function isWorktreeControl(text: string): boolean {
  return /^AIO_(?:REQUEST_WORKTREE(?: \S+)?|REPLACE_WORKTREE \S+)$/u.test(text.trim())
}

export function visibleHeadlessPrompt(text: string): string {
  const prompt = headlessTaskPrompt(text)
  return agentHandoffRequest(prompt) ?? botHandoffRequest(prompt) ?? prompt
}

// Retain the handoff context in transcripts for subsequent transfers.
export function headlessTaskPrompt(text: string): string {
  text = visiblePrompt(text)
  if (!HEADLESS_PROMPT_INTROS.some((intro) => text.startsWith(intro))) return text
  const index = text.indexOf(BOT_PROMPT_BOUNDARY)
  return index < 0 ? '' : text.slice(index + BOT_PROMPT_BOUNDARY.length)
}
