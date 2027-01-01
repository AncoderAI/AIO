import type { UsageQuery } from '../../../src/types/usage'
import { queryUsage } from './'
import type { UsageReply } from './usage-worker-client'

process.once('disconnect', () => process.exit(0))
process.on('message', async ({ id, query, scope }: { id: number; query?: UsageQuery; scope?: import('./scoped-usage').UsageScope }) => {
  let reply: UsageReply
  try {
    reply = { id, result: await queryUsage(query, scope, recent => process.send?.({ id, recent })) }
  } catch (error) {
    reply = { id, error: error instanceof Error ? error.message : String(error) }
  }
  process.send?.(reply)
})
