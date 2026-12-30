import type { UsageQuery, UsageResult } from '../../../src/types/usage'

/** Bound to the current project and request by the host. */
export type ProjectUsage = (query: UsageQuery, task?: string) => Promise<UsageResult>
