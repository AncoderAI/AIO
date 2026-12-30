import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { metadata, metadataPath, runSkill } from './tools'
import { writeProjectState } from './lifecycle'

type Request = { projectId: string; agentId: string; requestId: string; action: string; nativeId?: string; fingerprint: string }
type Receipt = { outcome: 'confirmed' | 'rejected'; nativeId?: string; state?: string; nextRunAt?: string }
export interface NativeAutomation {
  operations(projectId: string, agentId: string): Promise<string[]>
  invoke(request: Request, parameters: Record<string, string>, signal: AbortSignal): Promise<Receipt>
}

export async function automation(root: string, projectId: string, cwd: string, data: Record<string, unknown>,
  signal: AbortSignal, authorize: () => Promise<void>, native?: NativeAutomation) {
  const { agentId, requestId, action, nativeId, parameters = {} } = data
  if (typeof agentId !== 'string' || !agentId.trim() || typeof requestId !== 'string' || !requestId.trim()
    || typeof action !== 'string' || (nativeId !== undefined && typeof nativeId !== 'string')
    || !parameters || typeof parameters !== 'object' || Array.isArray(parameters)
    || Object.values(parameters).some(value => typeof value !== 'string')) throw new Error('Invalid automation request')
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const request = { projectId, agentId, requestId, action, nativeId, fingerprint: hash(Object.entries(parameters).sort(([a], [b]) => a.localeCompare(b))) }
  const path = metadataPath(root, projectId, 'automation-' + hash(requestId))
  const operations = native ? await native.operations(projectId, agentId) : []
  const check = (record: unknown, freshQuery = false) =>
    runSkill('automation', { request, operations, record, freshQuery }, cwd, signal)
  // Only a missing file before reservation permits a new write.
  const lookup = async (initial: boolean) => {
    let record
    try {
      record = await metadata(path)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      return check(undefined)
    }
    return check(initial && record === undefined ? null : record ?? undefined)
  }
  const result = action === 'query' ? await check(null) : await lookup(true)
  if (result.decision !== 'invoke' || !native) return result
  await authorize()
  signal.throwIfAborted()
  if (action !== 'query') {
    await mkdir(dirname(path), { recursive: true })
    try {
      await writeFile(path, JSON.stringify({ request }), { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return lookup(false)
    }
  }
  signal.throwIfAborted()
  try {
    const receipt = await native.invoke(request, parameters as Record<string, string>, signal)
    if (action !== 'query') await writeProjectState(path, { request, receipt })
    return await check({ request, receipt }, action === 'query')
  } catch {
    return { decision: 'unknown', canQuery: operations.includes('query') }
  }
}
