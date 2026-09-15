import type { NightTaskMode } from '@/types/api'

/** Detects a composer draft that is asking to *start* a long-run, not ask about it. */

const ZH_HOWTO = /长程任务\s*(怎么|如何|是什么|在哪|原理)/
const EN_HOWTO = /\b(?:how|what|where|why)\b.{0,40}\blong[\s-]?run/i
const ZH_START = /(?:跑|启动|开始|开启|开个|发起).{0,12}长程任务|长程任务.{0,8}(?:跑起来|启动|开始)/
const EN_TASK = /\blong[\s-]?run(?:ning)?\s+tasks?\b/i
const EN_START = /\b(?:run|start|launch|kick off)\b/i

export function isLongRunStartRequest(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (ZH_HOWTO.test(trimmed) || EN_HOWTO.test(trimmed)) return false
  if (ZH_START.test(trimmed)) return true
  return EN_TASK.test(trimmed) && EN_START.test(trimmed)
}

export interface NightTaskCommandIntent {
  command: 'goal' | 'loop'
  mode: NightTaskMode
  /** The task body without the slash command or interval token. */
  prompt: string
  /** Present for `/loop 1m|1h|1d`; it is both the cadence and initial delay. */
  repeatIntervalMs?: number
  /** Optional first-run delay parsed from an explicit scheduling phrase. */
  startDelayMs?: number
  initialDelayMs?: number
  /** The command was recognized, but its interval token is not supported. */
  invalidInterval?: string
}

const NIGHT_TASK_COMMAND = /^\/(goal|loop)(?:\s+([\s\S]*))?$/i
const INTERVAL_TOKEN = /^(\d+)([mhd])(?:\s+([\s\S]*))?$/i
const INTERVAL_LIKE_TOKEN = /^(\S+)(?:\s|$)/
const ZH_SCHEDULED_COMMAND = /(?:任务描述|任务内容)\s*[:：]\s*(\/(?:goal|loop)(?:[\s\S]*))$/i
const ZH_DELAY = /(\d+)\s*(?:个)?\s*(分钟|小时|天)\s*后\s*(?:运行|执行|开始)/

/**
 * Parses the dedicated unattended-task commands before normal composer
 * delivery. A bare command intentionally returns an empty prompt so the UI
 * can open its configuration form and require a description.
 */
function parseSlashNightTaskCommand(text: string): NightTaskCommandIntent | null {
  const match = NIGHT_TASK_COMMAND.exec(text.trim())
  if (!match) return null

  const command = match[1].toLowerCase() as 'goal' | 'loop'
  const remainder = (match[2] ?? '').trim()
  if (command === 'goal') return { command, mode: 'goal', prompt: remainder }

  if (!remainder) return { command, mode: 'loop', prompt: '' }
  const interval = INTERVAL_TOKEN.exec(remainder)
  if (interval) {
    const amount = Number.parseInt(interval[1], 10)
    const unit = interval[2].toLowerCase()
    const unitMs = unit === 'm' ? 60_000 : unit === 'h' ? 60 * 60_000 : 24 * 60 * 60_000
    if (amount >= 1) {
      const repeatIntervalMs = amount * unitMs
      return {
        command,
        mode: 'interval-loop',
        prompt: (interval[3] ?? '').trim(),
        repeatIntervalMs,
        startDelayMs: repeatIntervalMs,
        initialDelayMs: repeatIntervalMs,
      }
    }
  }

  const intervalLike = INTERVAL_LIKE_TOKEN.exec(remainder)?.[1]
  if (/^\d+\S+$/.test(intervalLike ?? '')) {
    return { command, mode: 'interval-loop', prompt: remainder.slice(intervalLike!.length).trim(), invalidInterval: intervalLike }
  }
  return { command, mode: 'loop', prompt: remainder }
}

function chineseRelativeDelayMs(text: string): number | undefined {
  const match = ZH_DELAY.exec(text)
  if (!match) return undefined
  const amount = Number.parseInt(match[1], 10)
  if (!Number.isSafeInteger(amount) || amount < 1) return undefined
  const unitMs = match[2] === '分钟' ? 60_000 : match[2] === '小时' ? 60 * 60_000 : 24 * 60 * 60_000
  return amount * unitMs
}

export function parseNightTaskCommand(text: string): NightTaskCommandIntent | null {
  const direct = parseSlashNightTaskCommand(text)
  if (direct) return direct

  // Support the explicit bedtime phrase used in the product brief without
  // trying to parse arbitrary natural-language calendars.
  const scheduled = ZH_SCHEDULED_COMMAND.exec(text.trim())
  if (!scheduled) return null
  const nested = parseSlashNightTaskCommand(scheduled[1])
  if (!nested) return null
  const startDelayMs = chineseRelativeDelayMs(text)
  return startDelayMs ? { ...nested, startDelayMs } : nested
}

export function isNightTaskCommand(text: string): boolean {
  return parseNightTaskCommand(text) !== null
}
