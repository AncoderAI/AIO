// Pure artifact workflow contracts shared by renderer and host.
export const PLATFORM_LIMITS = Object.freeze({
  key: 128,
  revision: 64,
  source: 512,
  author: 128,
  tool: 128,
  environment: 512,
  classification: 64,
  signer: 128,
  statement: 4_096,
  contentBytes: 256 * 1024,
  inputsBytes: 256 * 1024,
  exportFormats: 2,
})

export const ARTIFACT_RELATIONS = Object.freeze(['derivesFrom', 'satisfies', 'verifiedBy', 'supersedes'] as const)
export type ArtifactRelation = (typeof ARTIFACT_RELATIONS)[number]

export const ARTIFACT_EXPORT_FORMATS = Object.freeze(['json', 'text'] as const)
export type ArtifactExportFormat = (typeof ARTIFACT_EXPORT_FORMATS)[number]

export interface ArtifactRevisionKey {
  projectId: string
  artifactId: string
  revision: string
}

export interface ArtifactListInput {
  projectId: string
  artifactId?: string
}

export interface ArtifactRevisionInput extends ArtifactRevisionKey {
  content: unknown
  exportFormats?: readonly ArtifactExportFormat[]
  source: string
  author: string
  tool: string
  environment: string
  inputs?: unknown
  classification: string
}

export interface ValidatedArtifactRevisionInput extends Omit<ArtifactRevisionInput, 'exportFormats' | 'inputs'> {
  exportFormats: ArtifactExportFormat[]
  inputs: unknown
  contentJson: string
  inputsJson: string
}

export interface ArtifactRelationInput {
  projectId: string
  fromArtifactId: string
  fromRevision: string
  relation: ArtifactRelation
  toArtifactId: string
  toRevision: string
}

export interface ArtifactRelationRecord {
  fromArtifactId: string
  fromRevision: string
  relation: ArtifactRelation
  toArtifactId: string
  toRevision: string
}

export interface ArtifactSignoffInput extends ArtifactRevisionKey {
  signer: string
  statement: string
}

export interface ArtifactSignoffRecord {
  artifactId: string
  revision: string
  digest: string
  signer: string
  signedAt: string
  statement: string
}

export interface ArtifactVerifiedSignoff extends ArtifactSignoffRecord {
  valid: boolean
}

export interface ArtifactRevision extends ArtifactRevisionKey {
  digest: string
  content: unknown
  contentJson: string
  exportFormats: ArtifactExportFormat[]
  source: string
  author: string
  tool: string
  environment: string
  inputs: unknown
  inputsJson: string
  classification: string
  createdAt: string
}

export interface ArtifactVerification extends ArtifactRevisionKey {
  storedDigest: string
  computedDigest: string | null
  valid: boolean
  signoffs: ArtifactVerifiedSignoff[]
}

export interface ArtifactExportInput extends ArtifactRevisionKey {
  format: ArtifactExportFormat
}

export interface ArtifactExport extends ArtifactRevisionKey {
  digest: string
  format: ArtifactExportFormat
  mediaType: 'application/json' | 'text/plain'
  content: string
}

function fail(field: string): never {
  throw new TypeError('Invalid ' + field)
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(field)
  return value as Record<string, unknown>
}

function exact(value: unknown, field: string, required: string[], optional: string[] = []) {
  const target = record(value, field)
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(target)) if (!allowed.has(key)) fail(field + '.' + key)
  for (const key of required) if (!Object.hasOwn(target, key)) fail(field + '.' + key)
  return target
}

export function utf8Bytes(value: string): number {
  if (typeof value !== 'string') fail('text')
  return new TextEncoder().encode(value).byteLength
}

function hasDisallowedControl(value: string, multiline: boolean) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code === 0x7f) return true
    if (code < 0x20 && !(multiline && (code === 0x09 || code === 0x0a || code === 0x0d))) return true
  }
  return false
}

export function requireText(value: unknown, field: string, max: number, multiline = false): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) fail(field)
  if (hasDisallowedControl(value, multiline)) fail(field)
  return value
}

export function requireKey(value: unknown, field: string, max: number): string {
  const text = requireText(value, field, max)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@+-]*$/.test(text)) fail(field)
  return text
}

export function canonicalJson(value: unknown): string {
  const active = new Set<object>()
  function encode(item: unknown): string {
    if (item === null) return 'null'
    if (typeof item === 'string') return JSON.stringify(item)
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) throw new TypeError('Invalid JSON value')
      return JSON.stringify(item)
    }
    if (typeof item === 'boolean') return item ? 'true' : 'false'
    if (!item || typeof item !== 'object') throw new TypeError('Invalid JSON value')
    if (active.has(item)) throw new TypeError('Invalid JSON value')
    active.add(item)
    try {
      if (Array.isArray(item)) {
        const parts: string[] = []
        for (let index = 0; index < item.length; index += 1) {
          if (!(index in item)) throw new TypeError('Invalid JSON value')
          parts.push(encode(item[index]))
        }
        return '[' + parts.join(',') + ']'
      }
      if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) {
        throw new TypeError('Invalid JSON value')
      }
      const source = item as Record<string, unknown>
      return (
        '{' +
        Object.keys(source)
          .sort()
          .map((key) => JSON.stringify(key) + ':' + encode(source[key]))
          .join(',') +
        '}'
      )
    } finally {
      active.delete(item)
    }
  }
  return encode(value)
}

export function requireJson(value: unknown, field: string, maxBytes: number): string {
  let encoded: string
  try {
    encoded = canonicalJson(value)
  } catch {
    fail(field)
  }
  if (utf8Bytes(encoded) > maxBytes) fail(field + '.length')
  return encoded
}

export function isArtifactRelation(value: unknown): value is ArtifactRelation {
  return ARTIFACT_RELATIONS.includes(value as ArtifactRelation)
}

export function isArtifactExportFormat(value: unknown): value is ArtifactExportFormat {
  return ARTIFACT_EXPORT_FORMATS.includes(value as ArtifactExportFormat)
}

function requireRelation(value: unknown): ArtifactRelation {
  if (!isArtifactRelation(value)) fail('relation')
  return value
}

function requireExportFormat(value: unknown): ArtifactExportFormat {
  if (!isArtifactExportFormat(value)) fail('format')
  return value
}

function parseExportFormats(value: unknown): ArtifactExportFormat[] {
  if (value === undefined) return ['json']
  if (!Array.isArray(value) || !value.length || value.length > PLATFORM_LIMITS.exportFormats) fail('exportFormats')
  const formats = value.map(requireExportFormat)
  if (new Set(formats).size !== formats.length || !formats.includes('json')) fail('exportFormats')
  return formats
}

export function parseArtifactRevisionRef(input: unknown): ArtifactRevisionKey {
  const value = exact(input, 'artifact revision reference', ['projectId', 'artifactId', 'revision'])
  return {
    projectId: requireKey(value.projectId, 'projectId', PLATFORM_LIMITS.key),
    artifactId: requireKey(value.artifactId, 'artifactId', PLATFORM_LIMITS.key),
    revision: requireKey(value.revision, 'revision', PLATFORM_LIMITS.revision),
  }
}

export function parseArtifactListInput(input: unknown): ArtifactListInput {
  const value = exact(input, 'artifact list input', ['projectId'], ['artifactId'])
  const result: ArtifactListInput = { projectId: requireKey(value.projectId, 'projectId', PLATFORM_LIMITS.key) }
  if (value.artifactId !== undefined) result.artifactId = requireKey(value.artifactId, 'artifactId', PLATFORM_LIMITS.key)
  return result
}

export function parseArtifactRevisionInput(input: unknown): ValidatedArtifactRevisionInput {
  const value = exact(input, 'artifact revision input', ['projectId', 'artifactId', 'revision', 'content', 'source', 'author', 'tool', 'environment', 'classification'], ['exportFormats', 'inputs'])
  const inputs = value.inputs ?? null
  return {
    projectId: requireKey(value.projectId, 'projectId', PLATFORM_LIMITS.key),
    artifactId: requireKey(value.artifactId, 'artifactId', PLATFORM_LIMITS.key),
    revision: requireKey(value.revision, 'revision', PLATFORM_LIMITS.revision),
    content: value.content,
    contentJson: requireJson(value.content, 'content', PLATFORM_LIMITS.contentBytes),
    exportFormats: parseExportFormats(value.exportFormats),
    source: requireText(value.source, 'source', PLATFORM_LIMITS.source),
    author: requireText(value.author, 'author', PLATFORM_LIMITS.author),
    tool: requireText(value.tool, 'tool', PLATFORM_LIMITS.tool),
    environment: requireText(value.environment, 'environment', PLATFORM_LIMITS.environment),
    inputs,
    inputsJson: requireJson(inputs, 'inputs', PLATFORM_LIMITS.inputsBytes),
    classification: requireText(value.classification, 'classification', PLATFORM_LIMITS.classification),
  }
}

export function parseArtifactRelationInput(input: unknown): ArtifactRelationInput {
  const value = exact(input, 'artifact relation input', ['projectId', 'fromArtifactId', 'fromRevision', 'relation', 'toArtifactId', 'toRevision'])
  return {
    projectId: requireKey(value.projectId, 'projectId', PLATFORM_LIMITS.key),
    fromArtifactId: requireKey(value.fromArtifactId, 'fromArtifactId', PLATFORM_LIMITS.key),
    fromRevision: requireKey(value.fromRevision, 'fromRevision', PLATFORM_LIMITS.revision),
    relation: requireRelation(value.relation),
    toArtifactId: requireKey(value.toArtifactId, 'toArtifactId', PLATFORM_LIMITS.key),
    toRevision: requireKey(value.toRevision, 'toRevision', PLATFORM_LIMITS.revision),
  }
}

export function parseArtifactSignoffInput(input: unknown): ArtifactSignoffInput {
  const value = exact(input, 'artifact signoff input', ['projectId', 'artifactId', 'revision', 'signer', 'statement'])
  return {
    projectId: requireKey(value.projectId, 'projectId', PLATFORM_LIMITS.key),
    artifactId: requireKey(value.artifactId, 'artifactId', PLATFORM_LIMITS.key),
    revision: requireKey(value.revision, 'revision', PLATFORM_LIMITS.revision),
    signer: requireText(value.signer, 'signer', PLATFORM_LIMITS.signer),
    statement: requireText(value.statement, 'statement', PLATFORM_LIMITS.statement, true),
  }
}

export function parseArtifactExportInput(input: unknown): ArtifactExportInput {
  const value = exact(input, 'artifact export input', ['projectId', 'artifactId', 'revision', 'format'])
  return {
    ...parseArtifactRevisionRef({ projectId: value.projectId, artifactId: value.artifactId, revision: value.revision }),
    format: requireExportFormat(value.format),
  }
}

// Workflow contracts (P6b).
export const WORKFLOW_MAX_NODES = 64
export const WORKFLOW_MAX_EDGES = 4_096
export const WORKFLOW_PERMISSIONS_BYTES = 64 * 1024

export const WORKFLOW_RUN_STATES = Object.freeze(['active', 'paused', 'cancelled', 'failed', 'completed'] as const)
export type WorkflowRunState = (typeof WORKFLOW_RUN_STATES)[number]

export const WORKFLOW_NODE_STATES = Object.freeze(['waiting', 'executing', 'pending_approval', 'pending_reconcile', 'succeeded', 'failed', 'cancelled', 'missing_dependency'] as const)
export type WorkflowNodeState = (typeof WORKFLOW_NODE_STATES)[number]

export const WORKFLOW_EVENT_KINDS = Object.freeze([
  'run_created',
  'node_added',
  'node_started',
  'node_completed',
  'node_approved',
  'node_lease_expired',
  'node_reconciled',
  'node_missing_dependency',
  'plugin_upgraded',
  'run_paused',
  'run_resumed',
  'run_cancelled',
] as const)
export type WorkflowEventKind = (typeof WORKFLOW_EVENT_KINDS)[number]

export interface WorkflowNodeInput {
  runId: string
  nodeId: string
  pluginVersion: string
  agent: string
  model: string
  inputs: unknown
  outputArtifact: string | null
  connectorAccountRef: string | null
  permissions: unknown
  approvalRequired?: boolean
}

export interface ValidatedWorkflowNodeInput extends Omit<WorkflowNodeInput, 'inputs' | 'permissions' | 'approvalRequired'> {
  inputs: unknown
  inputsJson: string
  permissions: unknown
  permissionsJson: string
  approvalRequired: boolean
}

export interface WorkflowEdgeInput {
  fromNode: string
  toNode: string
}

export interface CreateWorkflowRunInput {
  runId: string
  projectId: string
  name: string
  nodes: WorkflowNodeInput[]
  edges: WorkflowEdgeInput[]
}

export interface ValidatedCreateWorkflowRunInput {
  runId: string
  projectId: string
  name: string
  nodes: ValidatedWorkflowNodeInput[]
  edges: WorkflowEdgeInput[]
}

export interface AddWorkflowNodeInput extends WorkflowNodeInput {
  projectId: string
}

export interface WorkflowRunRef {
  projectId: string
  runId: string
}

export interface WorkflowNodeRef extends WorkflowRunRef {
  nodeId: string
}

export interface WorkflowReconcileInput extends WorkflowNodeRef {
  state: 'succeeded' | 'failed'
}

export interface WorkflowUpgradePluginVersionInput extends WorkflowRunRef {
  plugin: string
  version: string
}

export interface WorkflowReleaseExpiredInput {
  projectId: string
  now?: string
}

export interface WorkflowNodeView {
  runId: string
  nodeId: string
  pluginVersion: string
  agent: string
  model: string
  inputs: unknown
  inputsJson: string
  outputArtifact: string | null
  connectorAccountRef: string | null
  permissions: unknown
  permissionsJson: string
  state: WorkflowNodeState
  attempt: number
  attemptLease: string | null
}

export interface WorkflowEdgeView {
  fromNode: string
  toNode: string
}

export interface WorkflowEvent {
  seq: number
  at: string
  kind: WorkflowEventKind
  nodeId: string | null
  detail: unknown
}

export interface WorkflowRunView {
  runId: string
  projectId: string
  name: string
  state: WorkflowRunState
  createdAt: string
  nodes: WorkflowNodeView[]
  edges: WorkflowEdgeView[]
  events: WorkflowEvent[]
  snapshotSeq: number
  pluginVersions: Record<string, string>
}

const NODE_INPUT_FIELDS = 'runId nodeId pluginVersion agent model inputs outputArtifact connectorAccountRef permissions'.split(' ')

function requireNullableKey(value: unknown, field: string, max: number): string | null {
  return value === null ? null : requireKey(value, field, max)
}

export function parseWorkflowNodeInput(input: unknown): ValidatedWorkflowNodeInput {
  const value = exact(input, 'workflow node input', NODE_INPUT_FIELDS, ['approvalRequired'])
  const approvalRequired = value.approvalRequired === undefined ? false : typeof value.approvalRequired === 'boolean' ? value.approvalRequired : fail('approvalRequired')
  return {
    runId: requireKey(value.runId, 'runId', PLATFORM_LIMITS.key),
    nodeId: requireKey(value.nodeId, 'nodeId', PLATFORM_LIMITS.key),
    pluginVersion: requireText(value.pluginVersion, 'pluginVersion', 256),
    agent: requireKey(value.agent, 'agent', 128),
    model: requireKey(value.model, 'model', 128),
    inputs: value.inputs,
    inputsJson: requireJson(value.inputs, 'inputs', PLATFORM_LIMITS.inputsBytes),
    outputArtifact: requireNullableKey(value.outputArtifact, 'outputArtifact', PLATFORM_LIMITS.key),
    connectorAccountRef: value.connectorAccountRef === null ? null : requireText(value.connectorAccountRef, 'connectorAccountRef', 256),
    permissions: value.permissions,
    permissionsJson: requireJson(value.permissions, 'permissions', WORKFLOW_PERMISSIONS_BYTES),
    approvalRequired,
  }
}

function parseEdge(input: unknown, field: string): WorkflowEdgeInput {
  const value = exact(input, field, ['fromNode', 'toNode'])
  return {
    fromNode: requireKey(value.fromNode, 'fromNode', PLATFORM_LIMITS.key),
    toNode: requireKey(value.toNode, 'toNode', PLATFORM_LIMITS.key),
  }
}

function assertAcyclic(nodeIds: string[], edges: WorkflowEdgeInput[]) {
  const adjacency = new Map(nodeIds.map((id) => [id, [] as string[]]))
  for (const edge of edges) adjacency.get(edge.fromNode)?.push(edge.toNode)
  const visiting = new Set<string>()
  const visited = new Set<string>()
  function visit(nodeId: string) {
    if (visiting.has(nodeId)) fail('workflow edges.cycle')
    if (visited.has(nodeId)) return
    visiting.add(nodeId)
    for (const next of adjacency.get(nodeId) ?? []) visit(next)
    visiting.delete(nodeId)
    visited.add(nodeId)
  }
  for (const nodeId of nodeIds) visit(nodeId)
}

export function parseWorkflowRunRef(input: unknown): WorkflowRunRef {
  const value = exact(input, 'workflow run reference', ['projectId', 'runId'])
  return {
    projectId: requireKey(value.projectId, 'projectId', PLATFORM_LIMITS.key),
    runId: requireKey(value.runId, 'runId', PLATFORM_LIMITS.key),
  }
}

export function parseWorkflowNodeRef(input: unknown): WorkflowNodeRef {
  const value = exact(input, 'workflow node reference', ['projectId', 'runId', 'nodeId'])
  return {
    ...parseWorkflowRunRef({ projectId: value.projectId, runId: value.runId }),
    nodeId: requireKey(value.nodeId, 'nodeId', PLATFORM_LIMITS.key),
  }
}

export function parseCreateWorkflowRunInput(input: unknown): ValidatedCreateWorkflowRunInput {
  const value = exact(input, 'workflow run input', ['runId', 'projectId', 'name', 'nodes', 'edges'])
  const runId = requireKey(value.runId, 'runId', PLATFORM_LIMITS.key)
  const projectId = requireKey(value.projectId, 'projectId', PLATFORM_LIMITS.key)
  const name = requireText(value.name, 'name', 256)
  if (!Array.isArray(value.nodes) || !value.nodes.length || value.nodes.length > WORKFLOW_MAX_NODES) fail('nodes')
  const nodes = value.nodes.map(parseWorkflowNodeInput)
  const nodeIds = new Set<string>()
  for (const node of nodes) {
    if (node.runId !== runId) fail('workflow node runId')
    if (nodeIds.has(node.nodeId)) fail('workflow nodes.nodeId')
    nodeIds.add(node.nodeId)
  }
  if (!Array.isArray(value.edges) || value.edges.length > WORKFLOW_MAX_EDGES) fail('edges')
  const edges = value.edges.map((edge, index) => parseEdge(edge, 'workflow edge ' + index))
  const seen = new Set<string>()
  for (const edge of edges) {
    if (!nodeIds.has(edge.fromNode) || !nodeIds.has(edge.toNode)) fail('workflow edge endpoint')
    if (edge.fromNode === edge.toNode) fail('workflow edge self-loop')
    const key = edge.fromNode + '\0' + edge.toNode
    if (seen.has(key)) fail('workflow edge duplicate')
    seen.add(key)
  }
  assertAcyclic([...nodeIds], edges)
  return { runId, projectId, name, nodes, edges }
}

export function parseAddWorkflowNodeInput(input: unknown): { projectId: string; node: ValidatedWorkflowNodeInput } {
  const value = exact(input, 'workflow add node input', ['projectId', ...NODE_INPUT_FIELDS], ['approvalRequired'])
  const node = parseWorkflowNodeInput(Object.fromEntries([...NODE_INPUT_FIELDS, ...(Object.hasOwn(value, 'approvalRequired') ? ['approvalRequired'] : [])].map((key) => [key, value[key]])))
  return { projectId: requireKey(value.projectId, 'projectId', PLATFORM_LIMITS.key), node }
}

export function parseWorkflowReconcileInput(input: unknown): WorkflowReconcileInput {
  const value = exact(input, 'workflow reconcile input', ['projectId', 'runId', 'nodeId', 'state'])
  if (value.state !== 'succeeded' && value.state !== 'failed') fail('reconcile state')
  return {
    ...parseWorkflowNodeRef({ projectId: value.projectId, runId: value.runId, nodeId: value.nodeId }),
    state: value.state,
  }
}

export function parseWorkflowUpgradeInput(input: unknown): WorkflowUpgradePluginVersionInput {
  const value = exact(input, 'workflow plugin upgrade input', ['projectId', 'runId', 'plugin', 'version'])
  return {
    ...parseWorkflowRunRef({ projectId: value.projectId, runId: value.runId }),
    plugin: requireText(value.plugin, 'plugin', 256),
    version: requireKey(value.version, 'version', 128),
  }
}

export function parseWorkflowReleaseExpiredInput(input: unknown): WorkflowReleaseExpiredInput {
  const value = exact(input, 'workflow lease release input', ['projectId'], ['now'])
  const result: WorkflowReleaseExpiredInput = { projectId: requireKey(value.projectId, 'projectId', PLATFORM_LIMITS.key) }
  if (value.now !== undefined) result.now = requireText(value.now, 'now', 64)
  return result
}
