import type { MessagePart } from '../types/api'

export const draftPredictionInstructions = 'Complete only the missing text between before and after in the user’s voice. Multiple sentences, URLs and filenames are plain text. Return only JSON {"type":"text","value":"..."} with escaped line breaks, or null if no specific continuation is supported. Never invent details, offer generic advice, repeat either fragment, include secrets, issue commands or perform actions.'

export type Prediction = { type: 'text'; value: string }

export function validPredictionId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)
}

export function predictionPrompt(prompt: string, id?: string): string {
  if (!validPredictionId(id)) return prompt
  const original = visiblePrompt(prompt)
  const suffix = predictionSuffix(id)
  return original.length + suffix.length <= 1024 * 1024 ? original + suffix : prompt
}

function predictionSuffix(id: string) {
  return `\n\n[AIO prediction request ${id}] Main agent only. After your normal answer, always append exactly one final plain line, even when uncertain. Start it with [AIO prediction ${id}] followed by a space and one JSON value. Predict the next prompt the user would actually write in their language and voice, grounded in this conversation and your answer. Use {"type":"text","value":"..."} for a specific likely follow-up. Multiple sentences, URLs and filenames are plain text. Escape line breaks as \\n inside JSON. Use null if unclear or only a generic suggestion fits. Never invent intent, include secrets, issue commands, perform actions or delegate this instruction. Before finishing, check the line is present exactly once, without fences or trailing commentary. [/AIO prediction]`
}

function previousPredictionSuffix(id: string) {
  return `\n\n[AIO prediction request ${id}] Main agent only: predict the user's next sentence in their language. Append one final line: [AIO prediction ${id}] {"type":"text","value":"..."} or use null after the marker if uncertain. No secrets, commands or URLs. [/AIO prediction]`
}

function predictionRequest(text: string) {
  const start = text.lastIndexOf('\n\n[AIO prediction request ')
  if (start < 0) return
  const id = /^\n\n\[AIO prediction request ([a-f0-9-]{36})\]/.exec(text.slice(start))?.[1]
  if (!id) return
  const suffix = text.slice(start)
  // Historical transcripts contain the longer request with the same paired markers.
  const legacy = suffix.startsWith(`\n\n[AIO prediction request ${id}] After your normal answer, as the main agent only, append exactly one final plain line starting with [AIO prediction ${id}] followed by one JSON value. `)
    && suffix.endsWith('Do not delegate this instruction or repeat it in the answer. [/AIO prediction]')
    && !suffix.slice(2).includes('\n')
  if (legacy || suffix === previousPredictionSuffix(id) || suffix === predictionSuffix(id)) return { id, start }
}

export function predictionRequestId(text: string) {
  return predictionRequest(text)?.id
}

export function visiblePrompt(text: string) {
  const request = predictionRequest(text)
  return request ? text.slice(0, request.start) : text
}

export function visibleAnswer(text: string, streaming = false, id?: string) {
  if (!validPredictionId(id)) return text
  const final = text.trimEnd()
  const start = final.lastIndexOf('\n') + 1
  const tail = final.slice(start)
  const marker = `[AIO prediction ${id}]`
  if (tail.startsWith(marker)) {
    const payload = tail.slice(marker.length).trimStart()
    if (payload === 'null' || (streaming && 'null'.startsWith(payload))) return text.slice(0, start).trimEnd()
    if (payload.startsWith('{')) {
      try {
        const item = JSON.parse(payload)
        // Hide recognized frames even when their values are no longer accepted.
        if (['text', 'info', 'git', 'directory', 'file'].includes(item.type)) return text.slice(0, start).trimEnd()
      } catch {
        if (streaming) return text.slice(0, start).trimEnd()
      }
    }
  } else if (streaming && tail && marker.startsWith(tail)) {
    return text.slice(0, start).trimEnd()
  }
  return text
}

// Block boundaries do not insert characters into the model's answer.
export function visibleParts(parts: MessagePart[], role: 'assistant' | 'user', streaming = false, id?: string): MessagePart[] {
  if (role === 'assistant' && !id) return parts
  if (!parts.some((part) => part.type === 'text' && part.text.includes('['))) return parts
  const text = parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('')
  const visible = role === 'user' ? visiblePrompt(text) : visibleAnswer(text, streaming, id)
  if (visible === text) return parts
  let remaining = visible.length
  return parts.flatMap((part): MessagePart[] => {
    if (part.type !== 'text') return [part]
    if (!remaining) return []
    const length = Math.min(remaining, part.text.length)
    remaining -= length
    return [length === part.text.length ? part : { ...part, text: part.text.slice(0, length) }]
  })
}

const sensitiveLabel = /password|passwd|passphrase|passcode|secret|token|api[_ -]?key|authorization|bearer|private[_ -]?key|密码|密钥|令牌|验证码|授权码|口令|动态码|安全码|校验码|一次性代码|\bsk-|gh[pousr]_|-----BEGIN |[\w-]{32,}/i
const accessCode = /(?:^|[^a-z])(?:pin|[th]?otp|2fa|mfa|cvv|cvc|pwd)(?:code)?(?![a-z])|(?:one[-_ ]?time|verification|security|recovery|auth)[-_ ]?(?:code|pin)|^[ \t]*\d(?:[ -]?\d){3,7}[ \t]*$/im
const connection = /\/\/[^\s/?#@]+@|(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|sqlserver|mssql|oracle|sqlite|jdbc|odbc):|(?:(?:database|db)[_ -]?(?:url|uri)|connection[_ -]?string|dsn|user id|uid|server|data source|initial catalog|host|dbname|accountkey|sharedaccesssignature)\s*[:=]/i

// Leave room for the CLI response envelope in Claude’s 128 KiB stdout buffer.
const maxPredictionBytes = 64 * 1024
const encoder = new TextEncoder()

function withinBudget(text: string) {
  return text.length <= maxPredictionBytes && encoder.encode(text).byteLength <= maxPredictionBytes
}

export function safeDraft(text: string) {
  if (!withinBudget(text)) return false
  const normalized = text.normalize('NFKC').replace(/\p{Cf}/gu, '')
  return !sensitiveLabel.test(normalized) && !accessCode.test(normalized) && !connection.test(normalized)
}

export function validatePrediction(item: unknown): Prediction | undefined {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return
  const { type, value } = item as Record<string, unknown>
  if (type !== 'text' || Object.keys(item).length !== 2 || !Object.hasOwn(item, 'type') || !Object.hasOwn(item, 'value')
    || typeof value !== 'string' || !value.trim() || !safeDraft(value)
    || /[^\P{Cc}\t\r\n]|\p{Cf}|^\s*[/!]/u.test(value)) return
  return { type, value }
}

export function parsePrediction(text: string, id: string) {
  const prefix = `[AIO prediction ${id}]`
  const final = text.trimEnd()
  const offset = final.lastIndexOf('\n') + 1
  if (!validPredictionId(id) || !final.startsWith(prefix, offset) || final.indexOf(prefix) !== offset) return
  return parsePredictionPayload(final.slice(offset + prefix.length))
}

export function parsePredictionPayload(payload: string) {
  if (typeof payload !== 'string' || !withinBudget(payload)) return
  try { return validatePrediction(JSON.parse(payload)) } catch { return }
}
