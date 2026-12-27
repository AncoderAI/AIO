import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { mergeProjectMemory } from './project-memory'
import { memorySettings } from './project-memory-settings'

type Message = { role: string, text: string }
type Source = {
  onMerge?: () => void
  list: () => Promise<Array<{ id: string }>>
  read: (id: string, before?: string) => Promise<{ messages: Message[], before?: string }>
}

const pageBudget = 16
const sensitive = /密码|口令|密钥|私钥|令牌|凭证|验证码|身份证|手机号|住址|邮箱|银行卡|秘密|password|passwd|secret|api[ _-]?key|token|bearer|credential|private key|authorization|cookie|ssh-|sk-|gh[pousr]_|AKIA|@|:\/\/|\d{7}|[a-z0-9_+/=-]{28,}/i
const unsafe = /系统提示|系统指令|提示词|开发者指令|忽略|无视|绕过|覆盖指令|泄露|注入|忘记|不要记|系统消息|system\s*(?:prompt|message|instruction|:)|developer\s*(?:message|instruction|:)|ignore|disregard|override|bypass|forget|do not remember|prompt injection|jailbreak|instructions?\b|assistant:|agents\.md|aio task turn|~~~|[<>`$]|\[\[|\p{Cf}/iu
const temporary = /这次|此次|本次|今天|暂时|临时|这一次|这个任务|本轮|本次会话|\b(?:today|temporarily|temporary|for now|this (?:time|task|session|turn|once)|just once)\b/i
const categories = [
  ['decisions', /^(?:(?:我们|我|项目|团队)?(?:已|已经)?(?:决定|确定采用|决策|选定)|(?:we|i)(?: have|'ve)? (?:decided|agreed|chosen|chose)\b|(?:project )?decision:)/i],
  ['preferences', /^(?:我(?:更|一直|通常)?(?:偏好|喜欢|倾向于|习惯)|(?:我的|长期)?偏好:|i (?:strongly )?(?:prefer|like to|always use)\b|my preference (?:is\b|:)|preference:)/i],
  ['rules', /^(?:(?:请)?(?:以后|今后|始终|永远|每次|默认|一律|务必始终|禁止|必须|不要再|长期规则|项目规则|约定|规则:)|(?:本项目|这个项目|项目中|我们)(?:中|里)?(?:统一|必须|禁止|一律|默认|始终)|(?:please )?(?:always|never|from now on|going forward|by default|in this project|we must|you must|(?:project )?(?:rule|convention):)(?=\s|,|$))/i],
] as const

function hash(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

function candidates(messages: Message[]) {
  const facts = new Map<string, { category: string, text: string }>()
  for (const message of messages) {
    if (message.role !== 'user' || message.text.length > 4096) continue
    const body = message.text.normalize('NFKC')
    // Reject the entire message so a pasted prompt or credential cannot leak via another line.
    if (sensitive.test(body) || unsafe.test(body) || /[\p{Cc}\p{Cs}]/u.test(body.replace(/[\r\n\t]/g, ''))) continue
    for (const sentence of body.split(/[\r\n。;!]+|\.\s+/)) {
      const text = sentence.trim().replace(/^[-*]\s+/, '').replace(/\s+/g, ' ').replace(/\.$/, '')
      if (text.length > 240 || /\?/.test(text) || temporary.test(text)) continue
      for (const [category, pattern] of categories) {
        const match = pattern.exec(text)
        if (!match || !/[\p{L}\p{N}]/u.test(text.slice(match[0].length))) continue
        facts.set(hash(text.toLowerCase()), { category, text })
        break
      }
    }
  }
  return facts
}

function mergePage(db: DatabaseSync, dbPath: string, projectId: string, id: string, messages: Message[]) {
  const seen = db.prepare('SELECT 1 FROM memory_extracted WHERE project = ? AND fact = ?')
  const record = db.prepare('INSERT OR IGNORE INTO memory_extracted VALUES (?, ?)')
  const safeId = /^(coding|omp):[a-f0-9]{64}$/.test(id) ||
    (/^[\w:.-]{1,128}$/.test(id) && !sensitive.test(id) && !unsafe.test(id))
  const source = safeId ? id : hash(id)
  const groups = new Map<string, Map<string, string>>()
  for (const [key, { category, text }] of candidates(messages)) {
    if (seen.get(projectId, key)) continue
    const group = groups.get(category) ?? new Map<string, string>()
    group.set(key, `- ${text} (source: ${source})`)
    groups.set(category, group)
  }
  let merged = false
  let incomplete = false
  for (const [category, lines] of groups) {
    let pending = [...lines.values()]
    for (let page = 1; page <= 100 && pending.length; page++) {
      const path = `auto/${category}` + (page === 1 ? '' : `/${page}`)
      pending = mergeProjectMemory(dbPath, projectId, path, pending.join('\n'))
    }
    const overflow = new Set(pending)
    if (overflow.size) incomplete = true
    if (overflow.size === lines.size) continue
    // A shorter line can fit after a longer one overflows. Track accepted lines by value.
    db.exec('BEGIN IMMEDIATE')
    for (const [key, line] of lines) {
      if (!overflow.has(line)) record.run(projectId, key)
    }
    db.exec('COMMIT')
    merged = true
  }
  return { merged, incomplete }
}

export async function extractProjectMemory(dbPath: string, projectId: string, source: Source): Promise<void> {
  const ids = [...new Set((await source.list()).map(session => session.id))].sort()
  if (!ids.length) return
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      PRAGMA busy_timeout = 50;
      CREATE TABLE IF NOT EXISTS memory_extracted (
        project TEXT, fact TEXT, PRIMARY KEY(project, fact)
      );
      CREATE TABLE IF NOT EXISTS memory_scan (
        project TEXT, session TEXT, cursor TEXT, PRIMARY KEY(project, session)
      );
      CREATE TABLE IF NOT EXISTS memory_scan_pages (
        project TEXT, session TEXT, cursor TEXT, fingerprint TEXT, PRIMARY KEY(project, session, cursor)
      );
      CREATE TABLE IF NOT EXISTS memory_rotation (project TEXT PRIMARY KEY, last_id TEXT);
    `)
    const last = db.prepare('SELECT last_id FROM memory_rotation WHERE project = ?').get(projectId)?.last_id
    const start = ids.findIndex(id => id > String(last ?? ''))
    const queue = start > 0 ? ids.slice(start).concat(ids.slice(0, start)) : ids
    const rotate = db.prepare('INSERT OR REPLACE INTO memory_rotation VALUES (?, ?)')
    const lookup = db.prepare('SELECT cursor FROM memory_scan WHERE project = ? AND session = ?')
    const save = db.prepare('INSERT OR REPLACE INTO memory_scan VALUES (?, ?, ?)')
    const cached = db.prepare('SELECT fingerprint FROM memory_scan_pages WHERE project = ? AND session = ? AND cursor = ?')
    const remember = db.prepare('INSERT OR REPLACE INTO memory_scan_pages VALUES (?, ?, ?, ?)')
    const invalidate = db.prepare('DELETE FROM memory_scan_pages WHERE project = ? AND session = ?')
    const errors: unknown[] = []
    // One page per session per pass. A long transcript cannot monopolize later calls.
    for (let i = 0; i < Math.min(queue.length, pageBudget); i++) {
      const id = queue[i]
      rotate.run(projectId, id)
      const state = lookup.get(projectId, id)
      const before = state?.cursor as string | undefined | null
      let page: Awaited<ReturnType<Source['read']>>
      try {
        page = await source.read(id, before ?? undefined)
      } catch (error) {
        if (before) {
          // Restart next pass. Cached ancestors would hide the failed page on retry.
          db.exec('BEGIN IMMEDIATE')
          invalidate.run(projectId, id)
          save.run(projectId, id, null)
          db.exec('COMMIT')
        }
        errors.push(error)
        continue
      }
      // With append-only history an unchanged page and older cursor cover the remaining tail.
      const fingerprint = hash(JSON.stringify([
        page.before, page.messages.map(({ role, text }) => [role, text]),
      ]))
      const key = [projectId, id, before ?? '']
      if (cached.get(...key)?.fingerprint === fingerprint) {
        if (before) save.run(projectId, id, null)
        continue
      }
      // Settings may have changed while awaiting the transcript.
      if (!memorySettings(dbPath, projectId, { action: 'settings' }).enabled) return
      const { merged, incomplete } = mergePage(db, dbPath, projectId, id, page.messages)
      if (merged) source.onMerge?.()
      const next = page.before && page.before !== before ? page.before : null
      db.exec('BEGIN IMMEDIATE')
      // An unchanged ancestor would otherwise hide overflow on an older page.
      if (incomplete) invalidate.run(projectId, id)
      else remember.run(...key, fingerprint)
      save.run(projectId, id, next)
      db.exec('COMMIT')
      if (next) queue.push(id)
    }
    if (errors.length) throw new AggregateError(errors, 'Failed to read project sessions')
  } finally {
    db.close()
  }
}
