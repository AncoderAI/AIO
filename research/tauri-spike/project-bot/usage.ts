import type { UsageQuery } from '../../../src/types/usage'
import type { ProjectUsage } from './contracts'

const fields = ['tool', 'action', 'range', 'task', 'page', 'pageSize', 'snapshot']

export async function projectUsage(data: Record<string, unknown>, help: string, read: ProjectUsage) {
  if (Object.keys(data).some(key => !fields.includes(key))) throw new TypeError('Invalid project tool fields')
  if (data.tool !== 'usage') throw new TypeError('Unavailable project tool action')
  if (data.action === 'help') return { instructions: help }
  if (data.action !== 'query') throw new TypeError('Unavailable project tool action')
  return read(usageQuery(data), typeof data.task === 'string' ? data.task : undefined)
}

export function usageQuery(data: Record<string, unknown>): UsageQuery {
  const { range = '24h', page = 1, pageSize = 50, task, snapshot } = data
  if ((range !== '24h' && range !== '7d' && range !== '30d' && range !== 'all')
    || typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1
    || typeof pageSize !== 'number' || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200
    || (task !== undefined && (typeof task !== 'string' || !task.trim()))) throw new TypeError('Invalid usage query')
  if ((page > 1 || snapshot !== undefined) && (typeof snapshot !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot))) {
    throw new TypeError('Pass the snapshot from the first usage page or restart at page 1')
  }
  return { range, page, pageSize, refresh: true, ...(typeof snapshot === 'string' && { snapshot }) }
}
