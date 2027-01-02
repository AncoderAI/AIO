import { canonicalJson } from '../../contracts/plugins/platform-workflows'

const duties = ['author', 'generator', 'evaluator', 'approver'] as const
export type ApprovalDuty = (typeof duties)[number]

export interface ApprovalBinding {
  projectId: string
  organizationId: string
  action: string
  inputDigest: string
  outputDigest: string
  baselineDigest: string
  rollbackDigest: string
  budgetDigest: string
  subjects: Record<ApprovalDuty, string>
  expiresAt: number
  revocationVersion: number
}

export interface TrustedSubject {
  subjectId: string
  organizationId: string
  roles: readonly ApprovalDuty[]
  validFrom: number
  expiresAt: number
  revocationVersion: number
  revoked: boolean
}

/** Host-only authority. Authenticate the issuer and the entire signed statement,
 * including the signer and independently established canonical participant IDs.
 * Never implement this with P6 signoff rows or caller-supplied claims. Times are Unix ms.
 */
export interface TrustedIdentityService {
  verifyCredential(reference: string): {
    binding: ApprovalBinding
    signer: string
    issuedAt: number
    revoked: boolean
    independentIssuer: boolean
    humanConfirmed: boolean
  } | null
  resolveSubject(organizationId: string, subjectId: string): TrustedSubject | null
  currentRevocationVersion(organizationId: string): number
}

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw Error('Trusted approval denied')
}

function identifier(value: unknown): asserts value is string {
  requireValid(typeof value === 'string' && value.length <= 256 && value.trim() === value && value.length > 0 && !/\p{Cc}/u.test(value))
}

function dataFields(value: unknown, fields: readonly string[]) {
  requireValid(value && typeof value === 'object' && !Array.isArray(value))
  requireValid(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  requireValid(Reflect.ownKeys(value).length === fields.length)
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(value, field)
    requireValid(descriptor?.enumerable && 'value' in descriptor)
  }
}

export function parseApprovalBinding(value: unknown): ApprovalBinding {
  dataFields(value, [
    'projectId', 'organizationId', 'action', 'inputDigest', 'outputDigest', 'baselineDigest',
    'rollbackDigest', 'budgetDigest', 'subjects', 'expiresAt', 'revocationVersion',
  ])
  const binding = value as ApprovalBinding
  dataFields(binding.subjects, duties)
  for (const id of [binding.projectId, binding.organizationId, binding.action]) identifier(id)
  for (const digest of [binding.inputDigest, binding.outputDigest, binding.baselineDigest, binding.rollbackDigest, binding.budgetDigest]) {
    requireValid(typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest))
  }
  requireValid(Number.isSafeInteger(binding.expiresAt) && binding.expiresAt > 0)
  requireValid(Number.isSafeInteger(binding.revocationVersion) && binding.revocationVersion >= 0)
  const ids = duties.map((role) => binding.subjects[role])
  for (const id of ids) identifier(id)
  requireValid(new Set(ids).size === duties.length)
  return { ...binding, subjects: { ...binding.subjects } }
}

/** Recompute expected from live host state on every use, including immediately
 * before execution. The return value is audit evidence, never a reusable grant. */
export function verifyTrustedApproval(service: TrustedIdentityService, reference: string, expected: ApprovalBinding, clock = Date.now) {
  try {
    identifier(reference)
    const binding = parseApprovalBinding(expected)
    const proof = service.verifyCredential(reference)
    requireValid(proof && proof.independentIssuer === true && proof.humanConfirmed === true && proof.revoked === false)
    requireValid(proof.signer === binding.subjects.approver && canonicalJson(parseApprovalBinding(proof.binding)) === canonicalJson(binding))
    const { organizationId, revocationVersion } = binding
    requireValid(Number.isSafeInteger(proof.issuedAt) && proof.issuedAt >= 0)
    let deadline = binding.expiresAt
    for (const duty of duties) {
      const id = binding.subjects[duty]
      const subject = service.resolveSubject(organizationId, id)
      requireValid(subject && subject.subjectId === id && subject.organizationId === organizationId && subject.revoked === false)
      requireValid(subject.revocationVersion === revocationVersion && Array.isArray(subject.roles) && subject.roles.includes(duty))
      requireValid(Number.isSafeInteger(subject.validFrom) && subject.validFrom <= proof.issuedAt && Number.isSafeInteger(subject.expiresAt))
      deadline = Math.min(deadline, subject.expiresAt)
    }
    requireValid(service.currentRevocationVersion(organizationId) === revocationVersion)
    const now = clock()
    requireValid(Number.isSafeInteger(now) && proof.issuedAt <= now && now < deadline)
    return { approver: proof.signer, revocationVersion, expiresAt: deadline }
  } catch {
    throw Error('Trusted approval denied')
  }
}
