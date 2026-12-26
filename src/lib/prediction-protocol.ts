import type { MessagePart } from '../types/api'

export type Prediction =
  | { type: 'text'; value: string }
  | { type: 'info'; value: string }
  | { type: 'git' }
  | { type: 'directory'; path: string }
  | { type: 'file'; path: string; line?: number }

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
  return `\n\n[AIO prediction request ${id}] After your normal answer, as the main agent only, append exactly one final plain line starting with [AIO prediction ${id}] followed by one JSON value. Predict the user's next sentence in their language {"type":"text","value":"..."}, a brief observation {"type":"info","value":"..."}, {"type":"git"}, {"type":"directory","path":"relative/path"}, {"type":"file","path":"relative/path","line":1} or null. For a verified, finished worktree with changes ready to push, suggest the text '推送到主分支，并自动清理worktree。' in the user's language. Never execute it. No secrets, commands, URLs or extra keys. Do not delegate this instruction or repeat it in the answer. [/AIO prediction]`
}

export function predictionRequestId(text: string) {
  const start = text.lastIndexOf('\n\n[AIO prediction request ')
  if (start < 0) return
  const id = /^\n\n\[AIO prediction request ([a-f0-9-]{36})\]/.exec(text.slice(start))?.[1]
  if (id && text.slice(start) === predictionSuffix(id)) return id
}

export function visiblePrompt(text: string) {
  const id = predictionRequestId(text)
  return id ? text.slice(0, -predictionSuffix(id).length) : text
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
        // Hide recognized frames even when their values fail action validation.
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

const sensitiveLabel = /password|passwd|passphrase|passcode|secret|token|api[_ -]?key|authorization|bearer|private[_ -]?key|密码|密钥|令牌|验证码|授权码|口令|动态码|安全码|校验码|一次性代码|sk-|gh[pousr]_|-----BEGIN |[\w-]{32,}/i
const accessCode = /(?:^|[^a-z])(?:pin|[th]?otp|2fa|mfa|cvv|cvc|pwd)(?:code)?(?![a-z])|(?:one[-_ ]?time|verification|security|recovery|auth)[-_ ]?(?:code|pin)|^\s*\d(?:[ -]?\d){3,7}\s*$/i
const connection = /\/\/[^\s/?#@]+@|(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|sqlserver|mssql|oracle|sqlite|jdbc|odbc):|(?:(?:database|db)[_ -]?(?:url|uri)|connection[_ -]?string|dsn|user id|uid|server|data source|initial catalog|host|dbname|accountkey|sharedaccesssignature)\s*[:=]/i

export function safeDraft(text: string) {
  if (text.length > 2000) return false
  const normalized = text.normalize('NFKC').replace(/\p{Cf}/gu, '')
  return !sensitiveLabel.test(normalized) && !accessCode.test(normalized) && !connection.test(normalized)
}

export function validatePrediction(item: unknown): Prediction | undefined {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return
  const { type, value, path, line } = item as Record<string, unknown>
  const count = Object.keys(item).length
  if (type === 'git' && count === 1) return { type }
  if (type === 'text' || type === 'info') {
    if (count !== 2 || typeof value !== 'string' || !value.trim() || value.length > 240 || !safeDraft(value)
      || /[\p{Cc}\p{Cf}\u2028\u2029]|^\s*[/!]|:\/\//u.test(value)) return
    // Only closing punctuation may follow a sentence ending. Keep internal dots in filenames and decimals.
    if (type === 'text') {
      const body = value.replace(/[\s。！？!?….\p{Pe}\p{Pf}"'」』]+$/u, '')
      if (!body || /[。！？!?…]|\.(?![a-z0-9_])/u.test(body)) return
    }
    return { type, value }
  }
  if ((type !== 'directory' && type !== 'file') || typeof path !== 'string' || path.length > 512
    || /[\p{Cc}\p{Cf}:\\*?"<>|#%]|\.x?html?$/iu.test(path)
    || path.split('/').some((part) => !part || part !== part.trim() || part.endsWith('.') || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) return
  if (count === 2) return { type, path }
  if (type === 'file' && count === 3 && typeof line === 'number' && Number.isSafeInteger(line) && line > 0 && line <= 10_000_000) return { type, path, line }
}

export function parsePrediction(text: string, id: string) {
  const prefix = `[AIO prediction ${id}]`
  const final = text.trimEnd()
  const offset = final.lastIndexOf('\n') + 1
  if (!validPredictionId(id) || !final.startsWith(prefix, offset) || final.indexOf(prefix) !== offset || final.length - offset > 1024) return
  try { return validatePrediction(JSON.parse(final.slice(offset + prefix.length))) } catch { return }
}
