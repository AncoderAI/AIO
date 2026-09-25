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
const ZH_DELAY = /(\d+|[一二两三四五六七八九十]{1,3}|半)\s*(?:个)?\s*(分钟|小时|钟头|天)\s*(?:之)?后\s*(?:再)?\s*(?:运行|执行|开始|启动)/
const ZH_DIGITS: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }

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

/** Arabic digits or a Chinese numeral up to 99 (两, 十二, 二十三). */
function parseAmount(token: string): number | undefined {
  if (/^\d+$/.test(token)) return Number.parseInt(token, 10)
  if (token === '半') return 0.5
  const ten = token.indexOf('十')
  if (ten < 0) return token.length === 1 ? ZH_DIGITS[token] : undefined
  if (token.indexOf('十', ten + 1) >= 0) return undefined
  const tens = ten === 0 ? 1 : ZH_DIGITS[token.slice(0, ten)]
  const ones = ten === token.length - 1 ? 0 : ZH_DIGITS[token.slice(ten + 1)]
  return tens === undefined || ones === undefined ? undefined : tens * 10 + ones
}

function chineseRelativeDelayMs(text: string): number | undefined {
  const match = ZH_DELAY.exec(text)
  if (!match) return undefined
  const amount = parseAmount(match[1])
  const unitMs = match[2] === '分钟' ? 60_000 : match[2] === '天' ? 24 * 60 * 60_000 : 60 * 60_000
  const delayMs = amount === undefined ? undefined : Math.round(amount * unitMs)
  return delayMs !== undefined && Number.isSafeInteger(delayMs) && delayMs >= 60_000 ? delayMs : undefined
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

const AUDIT_VERB = /审核|审查|评审|检视|排查|\breview\b|\baudit\b/i
const SKILL_NOUN = /skill|技能/i

/** A task description that asks for a review of a skill, like the bedtime `/goal 审核这个skill：…` brief. */
export function looksLikeSkillAudit(prompt: string): boolean {
  return AUDIT_VERB.test(prompt) && SKILL_NOUN.test(prompt)
}

// A path runs until whitespace or punctuation that cannot sensibly end a
// Windows/POSIX path in a Chinese or English sentence.
const PATH_BODY = String.raw`[^\s，。；、：“”‘’（）《》！？,;"'<>|?*]+`
const WINDOWS_PATH = new RegExp(String.raw`(?<![A-Za-z0-9_])[A-Za-z]:[\\/](?![\\/])${PATH_BODY}`)
const POSIX_PATH = new RegExp(String.raw`(?:^|[\s：:，（(“"'])(\/(?!\/)${PATH_BODY})`)

/** The first absolute filesystem path mentioned in a task description, if any. */
export function findPromptPath(prompt: string): string | undefined {
  const windows = WINDOWS_PATH.exec(prompt)
  const posix = POSIX_PATH.exec(prompt)
  const windowsAt = windows?.index ?? Number.POSITIVE_INFINITY
  const posixAt = posix ? posix.index + posix[0].length - posix[1].length : Number.POSITIVE_INFINITY
  const raw = windowsAt <= posixAt ? windows?.[0] : posix?.[1]
  const trimmed = raw?.replace(/[.\\/]+$/, '')
  return trimmed && trimmed.length > 3 ? trimmed : undefined
}

export interface ProjectPathResolution {
  /** Project-relative path; absent when the path is the project root itself. */
  path?: string
  error?: 'outside-project' | 'parent-path'
}

/**
 * Maps a path typed in the task (relative, or absolute inside the project)
 * to a project-relative one. Separators are normalized here rather than with
 * the host's path module so a Windows path resolves the same on every platform.
 */
export function resolveProjectPath(input: string, projectRoot?: string): ProjectPathResolution {
  const value = input.trim().replace(/\\/g, '/')
  if (!value) return {}
  const isAbsolute = /^(?:[a-z]:\/|\/)/i.test(value)
  const cleanRelative = (path: string): ProjectPathResolution => {
    const segments = path.split('/').filter((segment) => segment && segment !== '.')
    if (segments.some((segment) => segment === '..')) return { error: 'parent-path' }
    return { path: segments.join('/') || undefined }
  }
  if (!isAbsolute) return cleanRelative(value)
  if (!projectRoot) return { error: 'outside-project' }

  const source = projectRoot.trim().replace(/\\/g, '/').replace(/\/+$/, '') || '/'
  const target = value.replace(/\/+$/, '') || '/'
  if (target.split('/').includes('..')) return { error: 'parent-path' }
  const caseInsensitive = /^[a-z]:\//i.test(source) || /^[a-z]:\//i.test(target)
  const comparableSource = caseInsensitive ? source.toLowerCase() : source
  const comparableTarget = caseInsensitive ? target.toLowerCase() : target
  if (comparableTarget === comparableSource) return {}
  if (!comparableTarget.startsWith(`${comparableSource}/`)) return { error: 'outside-project' }
  return cleanRelative(target.slice(source.length + 1))
}
