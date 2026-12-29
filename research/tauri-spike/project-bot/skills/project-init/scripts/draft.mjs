import { readFileSync } from 'node:fs'

const entry = 'onboarding/overview'
const start = '<!-- project-init:start -->'
const end = '<!-- project-init:end -->'
const labels = new Map([
  ['purpose', '用途'],
  ['structure', '结构'],
  ['build', '构建（未执行）'],
  ['test', '测试（未执行）'],
  ['rule', '仓库规则（仅供参考）'],
  ['unknown', '待核实'],
])

// Secondary checks only. The host filters real paths and redacts content before input.
const excluded = /^(?:node_modules|vendor|dist|build|out|target|coverage|keys?|__pycache__)$/i
const sensitive = /credential|secret|password|passwd|token|private[ _-]?key|api[ _-]?key|id_(?:rsa|dsa|ecdsa|ed25519)|\.(?:pem|key|pfx|p12|jks|env)(?:\.|$)/i

function evidenceLine(fact) {
  if (!fact || fact.link || fact.ignored || fact.sensitive) return null
  const { kind, path, summary } = fact
  if (!labels.has(kind) || typeof path !== 'string' || typeof summary !== 'string') return null
  const parts = path.split('/')
  if (parts.length > 4 || parts.some(part =>
    !/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,79}$/u.test(part) ||
    /[. ]$/.test(part) || excluded.test(part))) return null
  if (!summary.trim() || summary.length > 180 || /[\p{C}\p{Zl}\p{Zp}<>`\[\]]/u.test(summary) ||
    sensitive.test(path) || sensitive.test(summary)) return null
  return `- ${labels.get(kind)}：${summary.trim()} （来源 \`${path}\`）`
}

function validSnapshot(row) {
  return row?.path === entry && Number.isSafeInteger(row.version) && row.version > 0 &&
    typeof row.content === 'string'
}

function section(content) {
  const first = content.indexOf(start)
  const last = content.indexOf(end)
  if (first < 0 || last <= first || first !== content.lastIndexOf(start) ||
    last !== content.lastIndexOf(end)) return null
  return content.slice(first, last + end.length)
}

export function planDraft(input) {
  if (input?.cancelled === true) return { action: 'cancelled' }
  if (!Array.isArray(input?.facts)) throw new TypeError('invalid_input')
  const lines = input.facts.map(evidenceLine)
  const unique = [...new Set(lines.filter(Boolean))].sort()
  if (!unique.length) return { action: 'empty' }
  const content = [start, '## 项目知识草稿', ...unique, end].join('\n')
  const preview = { action: 'preview', content }
  if (input.cancelled !== false || input.complete !== true || lines.includes(null) ||
    input.memoryEnabled !== true || input.canSave !== true) return preview

  const { current, baseline } = input
  if (current === null && baseline === undefined) {
    return { action: 'create', path: entry, expectedVersion: 0, content }
  }
  // Markers alone cannot establish authorship. Require a trusted generated revision.
  if (!validSnapshot(current) || !validSnapshot(baseline) ||
    baseline.version > current.version) return preview
  const previous = section(baseline.content)
  if (!previous || section(current.content) !== previous) return preview
  if (previous === content) return { action: 'unchanged' }
  return {
    action: 'update',
    path: entry,
    expectedVersion: current.version,
    content: current.content.replace(previous, () => content),
  }
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 2) throw new TypeError('unexpected_arguments')
    console.log(JSON.stringify(planDraft(JSON.parse(readFileSync(0, 'utf8')))))
  } catch {
    console.log(JSON.stringify({ error: 'invalid_input' }))
    process.exitCode = 1
  }
}
