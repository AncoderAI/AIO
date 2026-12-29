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
  const check = (record: unknown) => runSkill('automation', { request, operations, record }, cwd, signal)
  const result = await check(await metadata(path) ?? null)
  if (result.decision !== 'invoke' || !native) return result
  await authorize()
  signal.throwIfAborted()
  if (action !== 'query') {
    await mkdir(dirname(path), { recursive: true })
    try {
      await writeFile(path, JSON.stringify({ request }), { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return { decision: 'unknown', canQuery: operations.includes('query') }
    }
  }
  try {
    const receipt = await native.invoke(request, parameters as Record<string, string>, signal)
    if (action === 'query') return receipt
    await writeProjectState(path, { request, receipt })
    return await check({ request, receipt })
  } catch {
    return { decision: 'unknown', canQuery: operations.includes('query') }
  }
}
