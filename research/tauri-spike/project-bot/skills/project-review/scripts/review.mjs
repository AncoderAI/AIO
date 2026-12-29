import { readFileSync } from 'node:fs'

function requireValid(condition) {
  if (!condition) throw new Error('invalid_input')
}

const label = value => typeof value === 'string' && value.length > 0 && value === value.trim()
const commit = value => label(value) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) && !/^0+$/.test(value)
const positive = value => Number.isSafeInteger(value) && value > 0

function validFinding(item) {
  return typeof item?.file === 'string' && item.file.length > 0 &&
    !item.file.startsWith('/') && !item.file.includes('\0') &&
    !item.file.split('/').some(part => ['', '.', '..'].includes(part)) &&
    ['base', 'head'].includes(item.side) && positive(item.line) &&
    label(item.issue) && label(item.impact) && label(item.evidence) &&
    ['reported', 'disputed'].includes(item.position)
}

// Never use the returned subset of tasks to infer who was expected.
export function review({ repositoryId, base, head, reviewers, results }) {
  requireValid(label(repositoryId) && commit(base) && commit(head) && base.length === head.length)
  requireValid(Array.isArray(reviewers) && reviewers.length >= 2 && Array.isArray(results))
  const roster = new Map()
  const executors = new Set()
  for (const { task, generation, executorId, readOnly } of reviewers) {
    requireValid(label(task) && positive(generation) && label(executorId) && readOnly === true)
    requireValid(!roster.has(task) && !executors.has(executorId))
    roster.set(task, { task, generation, executorId })
    executors.add(executorId)
  }

  const receipts = new Map()
  for (const result of results) {
    const source = roster.get(result.task)
    requireValid(source && !receipts.has(result.task) && source.generation === result.generation &&
      source.executorId === result.executorId)
    receipts.set(result.task, result)
  }

  const groups = new Map()
  const reviews = []
  for (const source of roster.values()) {
    const result = receipts.get(source.task)
    if (!result || result.status !== 'completed') {
      const status = result ? result.status : 'missing'
      requireValid(['missing', 'pending', 'failed', 'timeout', 'cancelled', 'interrupted'].includes(status))
      reviews.push({ ...source, status })
      continue
    }
    if (result.repositoryId !== repositoryId || result.base !== base || result.head !== head) {
      reviews.push({ ...source, status: 'scope_mismatch' })
      continue
    }
    const { verdict, findings } = result
    if (!['pass', 'changes_requested', 'uncertain'].includes(verdict) ||
      !Array.isArray(findings) || !findings.every(validFinding) ||
      (verdict === 'pass' && findings.some(item => item.position === 'reported'))) {
      reviews.push({ ...source, status: 'invalid_report' })
      continue
    }
    reviews.push({ ...source, status: 'completed', verdict })
    for (const { file, side, line, issue, position, impact, evidence } of findings) {
      const key = JSON.stringify([file, side, line, issue])
      if (!groups.has(key)) groups.set(key, { file, side, line, issue, opinions: [] })
      const { opinions } = groups.get(key)
      opinions.push({ ...source, position, impact, evidence })
    }
  }

  const findings = [...groups.values()].map(group => ({
    ...group,
    disagreement: new Set(group.opinions.map(item => item.position)).size > 1,
  }))
  const complete = reviews.every(item => item.status === 'completed')
  const verdicts = new Set(reviews.filter(item => item.status === 'completed').map(item => item.verdict))
  return {
    repositoryId, base, head, reviews, findings, complete,
    disagreement: verdicts.size > 1 || findings.some(item => item.disagreement),
    passed: complete && reviews.every(item => item.verdict === 'pass'),
  }
}

if (import.meta.main) {
  try {
    requireValid(process.argv.length === 2)
    console.log(JSON.stringify(review(JSON.parse(readFileSync(0, 'utf8')))))
  } catch {
    console.log(JSON.stringify({ error: 'invalid_input' }))
    process.exitCode = 1
  }
}
