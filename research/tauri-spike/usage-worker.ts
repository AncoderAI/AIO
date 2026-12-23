import type { UsageQuery } from '../../src/types/usage'
import { queryUsage } from './usage'
import type { UsageReply } from './usage-worker-client'

process.once('disconnect', () => process.exit(0))
process.on('message', async ({ id, query }: { id: number; query?: UsageQuery }) => {
  let reply: UsageReply
  try {
    reply = { id, result: await queryUsage(query) }
  } catch (error) {
    reply = { id, error: error instanceof Error ? error.message : String(error) }
  }
  process.send?.(reply)
})
