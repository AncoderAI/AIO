import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { parsePackage } from '../../../../research/tauri-spike/contracts/plugins/packages'
import { openPackages, packageDigest } from '../../../../research/tauri-spike/platform/plugins/packages'
import {
  type AutoFixInput,
  type AutoFixResult,
  type AutoFixStopReason,
  autoFixDigest,
  createAutoFixPilot,
  evaluateAutoFix,
  manifest,
  normalizePatchText,
  patchDigest,
  type VerificationRecord,
} from './auto-fix'

const EXPECTED_PATCH_DIGEST = '32a3bb6882c858f8cb63b2217c225435a5a76ded4425c2c281cbd3790d42593e'

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/auto-fix/${name}`, import.meta.url), 'utf8')) as T
}

const finding = fixture<Omit<AutoFixInput, 'verification'>>('finding.json')
const verification = fixture<VerificationRecord[]>('verification.json')

function makeInput(): AutoFixInput {
  return {
    ...structuredClone(finding),
    verification: structuredClone(verification),
  }
}

function expectBlocked(input: AutoFixInput, reason: AutoFixStopReason): AutoFixResult {
  const snapshot = structuredClone(input)
  const result = evaluateAutoFix(input)
  expect(result.stopped).toBe(true)
  expect(result.stopReason).toBe(reason)
  expect(result.proposal).toBeNull()
  expect(result.writebackAllowed).toBe(false)
  expect(result.originalFiles).toEqual(input.originalFiles)
  expect(input).toEqual(snapshot)
  return result
}

function withTempDatabase(run: (path: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'aio-auto-fix-p7-'))
  try {
    run(join(directory, 'packages.sqlite3'))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

it('parses the strict manifest and keeps contributions inert with empty permissions', () => {
  const parsed = parsePackage(manifest)
  expect(parsed.publisher).toBe('aio')
  expect(parsed.id).toBe('auto-fix')
  expect(parsed.version).toBe('1.0.0')
  expect(parsed.hostApi).toBe(1)
  expect(parsed.contributions.map((item) => [item.id, item.kind])).toEqual([
    ['propose', 'skill'],
    ['inspect', 'command'],
    ['patch-preview', 'panel'],
  ])
  for (const contribution of parsed.contributions) {
    expect(contribution.activation).toBe('manual')
    expect(contribution.permissions).toEqual([])
    expect(contribution.requires).toEqual([])
    expect(contribution.provides).toEqual([])
    expect(contribution.optional).toEqual([])
  }
  expect(autoFixDigest).toBe(packageDigest(manifest))
})

it('generates a normalized pending-review proposal without commands or write operations', () => {
  const input = makeInput()
  const snapshot = structuredClone(input)
  const result = evaluateAutoFix(input)

  expect(result.stopped).toBe(false)
  expect(result.stopReason).toBeNull()
  expect(result.writebackAllowed).toBe(false)
  expect(input).toEqual(snapshot)
  expect(result.originalFiles).toEqual(input.originalFiles)
  expect(result.proposal).not.toBeNull()
  const proposal = result.proposal
  if (!proposal) throw Error('expected proposal')

  expect(proposal.schema).toBe('aio.p7.auto-fix.proposal.v1')
  expect(proposal.findingId).toBe('finding-synthetic-001')
  expect(proposal.baseline).toEqual(input.baseline)
  expect(proposal.allowedPaths).toEqual(['src/synthetic/example.ts'])
  expect(proposal.candidateVersion).toBe('v2')
  expect(proposal.attempt).toBe(2)
  expect(proposal.patchDigest).toBe(EXPECTED_PATCH_DIGEST)
  expect(proposal.patchDigest).toBe(patchDigest(input.candidates[1].diffText))
  expect(proposal.patchText).toBe(normalizePatchText(input.candidates[1].diffText))
  expect(proposal.verification).toEqual({
    ref: 'verify-002',
    status: 'verified',
    logDigest: '40a7ca1fb83dcb2d9dea60e0da549a4a8dc80125f5f352e8a1149b1dc513cf28',
    improved: true,
  })
  expect(proposal.stopReason).toBeNull()
  expect(proposal.writebackAllowed).toBe(false)
  expect(proposal.originalFiles).toEqual(input.originalFiles)
  expect(Object.keys(proposal)).not.toContain('command')
  expect(Object.keys(proposal)).not.toContain('commands')
  expect(Object.keys(proposal)).not.toContain('operations')
  expect(Object.keys(result)).not.toContain('operations')
})

it('blocks candidate paths outside the allowed scope without touching original digests', () => {
  const input = makeInput()
  input.candidates[1].touchedPaths = ['src/synthetic/other.ts']
  expectBlocked(input, 'outside_allowed_paths')

  const headerInput = makeInput()
  headerInput.candidates[1].diffText = headerInput.candidates[1].diffText.replace('+++ b/src/synthetic/example.ts', '+++ b/src/synthetic/other.ts')
  expectBlocked(headerInput, 'outside_allowed_paths')
})

it('requires a recognizable unified diff and rejects out-of-scope rename, copy or metadata paths', () => {
  const unknown = makeInput()
  unknown.candidates[1].diffText = 'rename from src/synthetic/example.ts\nrename to src/synthetic/example.ts\n'
  expectBlocked(unknown, 'invalid_candidate')

  const metadataOnly = makeInput()
  metadataOnly.candidates[1].diffText = ['diff --git a/src/synthetic/example.ts b/src/synthetic/example.ts', 'old mode 100644', 'new mode 100755', ''].join('\n')
  expectBlocked(metadataOnly, 'invalid_candidate')

  const malformedHunk = makeInput()
  malformedHunk.candidates[1].diffText = '--- a/src/synthetic/example.ts\n+++ b/src/synthetic/example.ts\n@@ -1 +1 @@\n-export const answer = 1\n'
  expectBlocked(malformedHunk, 'invalid_candidate')

  const renameOutside = makeInput()
  renameOutside.candidates[1].diffText = [
    'diff --git a/src/synthetic/example.ts b/src/synthetic/other.ts',
    'similarity index 90%',
    'rename from src/synthetic/example.ts',
    'rename to src/synthetic/other.ts',
    '--- a/src/synthetic/example.ts',
    '+++ b/src/synthetic/example.ts',
    '@@ -1 +1 @@',
    '-export const answer = 1',
    '+export const answer = 3',
    '',
  ].join('\n')
  expectBlocked(renameOutside, 'outside_allowed_paths')

  const copyOutside = makeInput()
  copyOutside.candidates[1].diffText = [
    'diff --git a/src/synthetic/example.ts b/src/synthetic/copied.ts',
    'similarity index 90%',
    'copy from src/synthetic/example.ts',
    'copy to src/synthetic/copied.ts',
    '--- a/src/synthetic/example.ts',
    '+++ b/src/synthetic/example.ts',
    '@@ -1 +1 @@',
    '-export const answer = 1',
    '+export const answer = 3',
    '',
  ].join('\n')
  expectBlocked(copyOutside, 'outside_allowed_paths')

  const metadataOutsideOnly = makeInput()
  metadataOutsideOnly.candidates[1].diffText = [
    'diff --git a/src/synthetic/example.ts b/src/synthetic/example.ts',
    'similarity index 90%',
    'rename from src/synthetic/example.ts',
    'rename to src/synthetic/other.ts',
    '--- a/src/synthetic/example.ts',
    '+++ b/src/synthetic/example.ts',
    '@@ -1 +1 @@',
    '-export const answer = 1',
    '+export const answer = 3',
    '',
  ].join('\n')
  expectBlocked(metadataOutsideOnly, 'outside_allowed_paths')

  const unpairedRename = makeInput()
  unpairedRename.candidates[1].diffText = [
    'diff --git a/src/synthetic/example.ts b/src/synthetic/example.ts',
    'rename from src/synthetic/example.ts',
    '--- a/src/synthetic/example.ts',
    '+++ b/src/synthetic/example.ts',
    '@@ -1 +1 @@',
    '-export const answer = 1',
    '+export const answer = 3',
    '',
  ].join('\n')
  expectBlocked(unpairedRename, 'invalid_candidate')

  const unpairedCopy = makeInput()
  unpairedCopy.candidates[1].diffText = [
    'diff --git a/src/synthetic/example.ts b/src/synthetic/example.ts',
    'copy from src/synthetic/example.ts',
    '--- a/src/synthetic/example.ts',
    '+++ b/src/synthetic/example.ts',
    '@@ -1 +1 @@',
    '-export const answer = 1',
    '+export const answer = 3',
    '',
  ].join('\n')
  expectBlocked(unpairedCopy, 'invalid_candidate')

  const inconsistent = makeInput()
  inconsistent.allowedPaths = ['src/synthetic/example.ts', 'src/synthetic/second.ts']
  inconsistent.candidates[1].diffText = [
    'diff --git a/src/synthetic/example.ts b/src/synthetic/example.ts',
    'copy from src/synthetic/example.ts',
    'copy to src/synthetic/second.ts',
    '--- a/src/synthetic/example.ts',
    '+++ b/src/synthetic/example.ts',
    '@@ -1 +1 @@',
    '-export const answer = 1',
    '+export const answer = 3',
    '',
  ].join('\n')
  expectBlocked(inconsistent, 'invalid_candidate')

  const inconsistentHeader = makeInput()
  inconsistentHeader.allowedPaths = ['src/synthetic/example.ts', 'src/synthetic/second.ts']
  inconsistentHeader.candidates[1].diffText = [
    'diff --git a/src/synthetic/example.ts b/src/synthetic/second.ts',
    '--- a/src/synthetic/example.ts',
    '+++ b/src/synthetic/example.ts',
    '@@ -1 +1 @@',
    '-export const answer = 1',
    '+export const answer = 3',
    '',
  ].join('\n')
  expectBlocked(inconsistentHeader, 'invalid_candidate')

  const emptyHunk = makeInput()
  emptyHunk.candidates[1].diffText = '--- a/src/synthetic/example.ts\n+++ b/src/synthetic/example.ts\n@@ -0,0 +0,0 @@\n'
  expectBlocked(emptyHunk, 'invalid_candidate')
})

it('rejects isolated, conflicting or semantically inconsistent git mode metadata', () => {
  const isolatedOldMode = makeInput()
  isolatedOldMode.candidates[1].diffText = [
    'diff --git a/src/synthetic/example.ts b/src/synthetic/example.ts',
    'old mode 100644',
    '--- a/src/synthetic/example.ts',
    '+++ b/src/synthetic/example.ts',
    '@@ -1 +1 @@',
    '-export const answer = 1',
    '+export const answer = 3',
    '',
  ].join('\n')
  expectBlocked(isolatedOldMode, 'invalid_candidate')

  const isolatedNewMode = makeInput()
  isolatedNewMode.candidates[1].diffText = [
    'diff --git a/src/synthetic/example.ts b/src/synthetic/example.ts',
    'new mode 100755',
    '--- a/src/synthetic/example.ts',
    '+++ b/src/synthetic/example.ts',
    '@@ -1 +1 @@',
    '-export const answer = 1',
    '+export const answer = 3',
    '',
  ].join('\n')
  expectBlocked(isolatedNewMode, 'invalid_candidate')

  const newFileWithModePair = makeInput()
  newFileWithModePair.candidates[1].diffText = [
    'diff --git a/src/synthetic/example.ts b/src/synthetic/example.ts',
    'new file mode 100644',
    'old mode 100644',
    'new mode 100644',
    '--- /dev/null',
    '+++ b/src/synthetic/example.ts',
    '@@ -0,0 +1 @@',
    '+export const answer = 3',
    '',
  ].join('\n')
  expectBlocked(newFileWithModePair, 'invalid_candidate')

  const deletedFileWithModePair = makeInput()
  deletedFileWithModePair.candidates[1].diffText = [
    'diff --git a/src/synthetic/example.ts b/src/synthetic/example.ts',
    'deleted file mode 100644',
    'old mode 100644',
    'new mode 100644',
    '--- a/src/synthetic/example.ts',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-export const answer = 1',
    '',
  ].join('\n')
  expectBlocked(deletedFileWithModePair, 'invalid_candidate')

  const newFileWithNormalHeaders = makeInput()
  newFileWithNormalHeaders.candidates[1].diffText = [
    'diff --git a/src/synthetic/example.ts b/src/synthetic/example.ts',
    'new file mode 100644',
    '--- a/src/synthetic/example.ts',
    '+++ b/src/synthetic/example.ts',
    '@@ -1 +1 @@',
    '-export const answer = 1',
    '+export const answer = 3',
    '',
  ].join('\n')
  expectBlocked(newFileWithNormalHeaders, 'invalid_candidate')

  const duplicateMode = makeInput()
  duplicateMode.candidates[1].diffText = [
    'diff --git a/src/synthetic/example.ts b/src/synthetic/example.ts',
    'old mode 100644',
    'old mode 100755',
    'new mode 100755',
    '--- a/src/synthetic/example.ts',
    '+++ b/src/synthetic/example.ts',
    '@@ -1 +1 @@',
    '-export const answer = 1',
    '+export const answer = 3',
    '',
  ].join('\n')
  expectBlocked(duplicateMode, 'invalid_candidate')

  const newFile = makeInput()
  newFile.candidates[1].diffText = [
    'diff --git a/src/synthetic/example.ts b/src/synthetic/example.ts',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/synthetic/example.ts',
    '@@ -0,0 +1 @@',
    '+export const answer = 3',
    '',
  ].join('\n')
  newFile.verification[1].patchDigest = patchDigest(newFile.candidates[1].diffText)
  expect(evaluateAutoFix(newFile).proposal?.patchDigest).toBe(patchDigest(newFile.candidates[1].diffText))

  const deletedFile = makeInput()
  deletedFile.candidates[1].diffText = [
    'diff --git a/src/synthetic/example.ts b/src/synthetic/example.ts',
    'deleted file mode 100644',
    '--- a/src/synthetic/example.ts',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-export const answer = 1',
    '',
  ].join('\n')
  deletedFile.verification[1].patchDigest = patchDigest(deletedFile.candidates[1].diffText)
  expect(evaluateAutoFix(deletedFile).proposal?.patchDigest).toBe(patchDigest(deletedFile.candidates[1].diffText))
})

it('binds verification records to the candidate patch SHA-256 and rejects replaced patch text', () => {
  const replaced = makeInput()
  replaced.candidates[1].diffText = replaced.candidates[1].diffText.replace('answer = 3', 'answer = 4')
  expectBlocked(replaced, 'verification_failed')

  const missingDigest = makeInput()
  delete missingDigest.verification[1].patchDigest
  expectBlocked(missingDigest, 'verification_failed')

  const wrongDigest = makeInput()
  wrongDigest.verification[1].patchDigest = verification[0].patchDigest
  expectBlocked(wrongDigest, 'verification_failed')
})

it('blocks commit, diff digest or generation drift from the frozen baseline', () => {
  for (const field of ['commit', 'diffDigest', 'generation'] as const) {
    const input = makeInput()
    if (field === 'generation') {
      input.current.generation += 1
    } else {
      input.current[field] = `${input.current[field]}-changed`
    }
    expectBlocked(input, 'baseline_changed')
  }
})

it('enforces at most two attempts for the same finding', () => {
  const allowed = makeInput()
  expect(evaluateAutoFix(allowed).proposal?.attempt).toBe(2)

  const exhausted = makeInput()
  exhausted.attempts.used = 2
  expectBlocked(exhausted, 'attempt_limit')

  const inflatedLimit = makeInput()
  inflatedLimit.attempts.used = 2
  inflatedLimit.attempts.max = 5
  expectBlocked(inflatedLimit, 'attempt_limit')
})

it('blocks duplicate errors and verification without improvement', () => {
  const duplicate = makeInput()
  duplicate.verification[1].errorSignature = 'ERR_SYNTHETIC_1'
  expectBlocked(duplicate, 'duplicate_error')

  const noImprovement = makeInput()
  noImprovement.verification[1].status = 'failed'
  noImprovement.verification[1].improved = false
  noImprovement.verification[1].errorSignature = 'ERR_SYNTHETIC_2'
  expectBlocked(noImprovement, 'no_improvement')
})

it('blocks recursive self-triggering from patch or fix logs', () => {
  const selfFlagged = makeInput()
  selfFlagged.trigger.selfTriggered = true
  expectBlocked(selfFlagged, 'recursive_trigger')

  const patchLog = makeInput()
  patchLog.trigger = {
    source: 'patch-log',
    finderId: 'synthetic-finder-1',
    triggeredBy: 'synthetic-finder-1',
    selfTriggered: false,
  }
  expectBlocked(patchLog, 'recursive_trigger')

  const selfFinding = makeInput()
  selfFinding.trigger = {
    source: 'fix-log',
    finderId: 'synthetic-finder-1',
    triggeredBy: 'finding-synthetic-001',
    selfTriggered: false,
  }
  expectBlocked(selfFinding, 'recursive_trigger')
})

it('blocks revoked authorization immediately with no proposal', () => {
  const input = makeInput()
  input.revoked = true
  expectBlocked(input, 'revoked')
})

it('marks missing or weak verification, missing models and offline runs as unverified only', () => {
  const missingRecord = makeInput()
  missingRecord.verification = []
  const missingResult = evaluateAutoFix(missingRecord)
  expect(missingResult.stopped).toBe(false)
  expect(missingResult.proposal?.verification.status).toBe('unverified')
  expect(missingResult.proposal?.verification.ref).toBeNull()

  const missingLogs = makeInput()
  missingLogs.verification[1].logs = []
  missingLogs.verification[1].logDigest = null
  const missingLogsResult = evaluateAutoFix(missingLogs)
  expect(missingLogsResult.stopped).toBe(false)
  expect(missingLogsResult.proposal?.verification.status).toBe('unverified')

  const missingModel = makeInput()
  missingModel.environment.modelAvailable = false
  const missingModelResult = evaluateAutoFix(missingModel)
  expect(missingModelResult.stopped).toBe(false)
  expect(missingModelResult.proposal?.verification.status).toBe('unverified')
  expect(missingModelResult.proposal?.verification.ref).toBe('verify-002')

  const offline = makeInput()
  offline.environment.offline = true
  const offlineResult = evaluateAutoFix(offline)
  expect(offlineResult.stopped).toBe(false)
  expect(offlineResult.proposal?.verification.status).toBe('unverified')

  const noVerifier = makeInput()
  noVerifier.environment.verifierAvailable = false
  const noVerifierResult = evaluateAutoFix(noVerifier)
  expect(noVerifierResult.stopped).toBe(false)
  expect(noVerifierResult.proposal?.verification.status).toBe('unverified')
})

it('reopens persisted records without applying patches or generating new proposals (M4)', () => {
  const input = makeInput()
  const proposal = evaluateAutoFix(input).proposal
  if (!proposal) throw Error('expected proposal')
  const persisted = JSON.parse(JSON.stringify(proposal)) as typeof proposal
  const fixtureBefore = readFileSync(new URL('./fixtures/auto-fix/finding.json', import.meta.url), 'utf8')

  withTempDatabase((path) => {
    let proposedResult: AutoFixResult | null = null
    const initial = new DatabaseSync(path)
    try {
      const store = openPackages(initial, new Set([autoFixDigest]))
      const pilot = createAutoFixPilot(store, initial)
      store.apply('synthetic-auto-fix-alpha', { bind: [manifest] })
      proposedResult = pilot.propose('synthetic-auto-fix-alpha', input)
      expect(proposedResult.proposal).toEqual(persisted)
      expect(pilot.ledger('synthetic-auto-fix-alpha').proposals).toEqual([persisted])
      expect(pilot.ledger('synthetic-auto-fix-alpha').attempts).toEqual([
        {
          findingId: 'finding-synthetic-001',
          used: 2,
          maxAttempts: 2,
          lastAttempt: 2,
          candidateVersion: 'v2',
        },
      ])
      expect(pilot.ledger('synthetic-auto-fix-alpha').verifications).toHaveLength(2)
    } finally {
      initial.close()
    }

    const reopened = new DatabaseSync(path)
    try {
      const tables = reopened
        .prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'auto_fix_%' ORDER BY name")
        .all()
        .map((row) => String(row.name))
      expect(tables).toEqual(['auto_fix_attempts', 'auto_fix_proposals', 'auto_fix_verifications'])
      const countOf = (table: string) => Number(reopened.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count)
      expect(countOf('auto_fix_proposals')).toBe(1)
      expect(countOf('auto_fix_attempts')).toBe(1)
      expect(countOf('auto_fix_verifications')).toBe(2)

      const store = openPackages(reopened, new Set([autoFixDigest]))
      const pilot = createAutoFixPilot(store, reopened)
      const resumed = pilot.resume('synthetic-auto-fix-alpha')
      expect(resumed.applied).toBe(false)
      expect(resumed.writebackAllowed).toBe(false)
      expect(resumed.records).toEqual([persisted])
      expect(resumed.records[0].patchDigest).toBe(EXPECTED_PATCH_DIGEST)
      expect(resumed.records[0].originalFiles).toEqual(input.originalFiles)
      expect(resumed.records[0].originalFiles[0].digest).toBe('d9dfed328faeca74cd103681474e7eda812102ee7164841cb93e599a2df1725c')
      expect(() => pilot.resume('synthetic-auto-fix-unbound')).toThrow(/not bound/i)
      expect(() => pilot.ledger('synthetic-auto-fix-unbound')).toThrow(/not bound/i)
      expect(pilot.inspect('synthetic-auto-fix-alpha')).toEqual([persisted])

      const ledger = pilot.ledger('synthetic-auto-fix-alpha')
      expect(ledger.proposals).toEqual([persisted])
      expect(ledger.attempts).toEqual([
        {
          findingId: 'finding-synthetic-001',
          used: 2,
          maxAttempts: 2,
          lastAttempt: 2,
          candidateVersion: 'v2',
        },
      ])
      expect(ledger.verifications).toHaveLength(2)
      expect(ledger.verifications.find((item) => item.candidateVersion === 'v2')).toMatchObject({
        ref: 'verify-002',
        recordPatchDigest: EXPECTED_PATCH_DIGEST,
        candidatePatchDigest: EXPECTED_PATCH_DIGEST,
        status: 'passed',
        improved: true,
        logDigest: '40a7ca1fb83dcb2d9dea60e0da549a4a8dc80125f5f352e8a1149b1dc513cf28',
      })
      if (!proposedResult) throw Error('expected proposed result')
      expect(pilot.patchPreview('synthetic-auto-fix-alpha', proposedResult)).toMatchObject({
        findingId: 'finding-synthetic-001',
        patchDigest: EXPECTED_PATCH_DIGEST,
        stopReason: null,
        writebackAllowed: false,
      })
      expect(pilot.ledger('synthetic-auto-fix-alpha').attempts).toEqual(ledger.attempts)
      expect(countOf('auto_fix_verifications')).toBe(2)
    } finally {
      reopened.close()
    }

    expect(readFileSync(new URL('./fixtures/auto-fix/finding.json', import.meta.url), 'utf8')).toBe(fixtureBefore)
  })
})

it('rejects forged smaller attempts.used by using the persisted SQLite attempt ledger after reopen', () => {
  withTempDatabase((path) => {
    const project = 'synthetic-auto-fix-alpha'
    const input = makeInput()

    const initial = new DatabaseSync(path)
    try {
      const store = openPackages(initial, new Set([autoFixDigest]))
      const pilot = createAutoFixPilot(store, initial)
      store.apply(project, { bind: [manifest] })
      expect(pilot.propose(project, input).proposal?.attempt).toBe(2)
      expect(pilot.ledger(project).attempts[0].used).toBe(2)
    } finally {
      initial.close()
    }

    const reopened = new DatabaseSync(path)
    try {
      const store = openPackages(reopened, new Set([autoFixDigest]))
      const pilot = createAutoFixPilot(store, reopened)
      const forged = makeInput()
      forged.attempts.used = 0
      const blocked = pilot.propose(project, forged)
      expect(blocked.stopped).toBe(true)
      expect(blocked.stopReason).toBe('attempt_limit')
      expect(blocked.proposal).toBeNull()
      expect(blocked.writebackAllowed).toBe(false)
      const ledger = pilot.ledger(project)
      expect(ledger.proposals).toHaveLength(1)
      expect(ledger.proposals[0].patchDigest).toBe(EXPECTED_PATCH_DIGEST)
      expect(ledger.attempts).toEqual([
        {
          findingId: 'finding-synthetic-001',
          used: 2,
          maxAttempts: 2,
          lastAttempt: 2,
          candidateVersion: 'v2',
        },
      ])
      expect(ledger.verifications).toHaveLength(2)
      expect(pilot.resume(project).records).toEqual([ledger.proposals[0]])
      expect(pilot.resume(project).applied).toBe(false)
    } finally {
      reopened.close()
    }
  })
})

it('rejects SQLite ledger rows whose persisted content digest does not match', () => {
  const tamperCases = [
    {
      table: 'auto_fix_attempts',
      sql: 'UPDATE auto_fix_attempts SET used = 1 WHERE project=?',
      params: (project: string) => [project],
    },
    {
      table: 'auto_fix_proposals',
      sql: 'UPDATE auto_fix_proposals SET proposal_json = ? WHERE project=?',
      params: (project: string) => ['{}', project],
    },
    {
      table: 'auto_fix_verifications',
      sql: 'UPDATE auto_fix_verifications SET logs_json = ? WHERE project=?',
      params: (project: string) => ['[]', project],
    },
  ]
  for (const tamperCase of tamperCases) {
    withTempDatabase((path) => {
      const project = 'synthetic-auto-fix-alpha'
      const initial = new DatabaseSync(path)
      try {
        const store = openPackages(initial, new Set([autoFixDigest]))
        const pilot = createAutoFixPilot(store, initial)
        store.apply(project, { bind: [manifest] })
        pilot.propose(project, makeInput())
      } finally {
        initial.close()
      }

      const tampered = new DatabaseSync(path)
      try {
        tampered.prepare(tamperCase.sql).run(...tamperCase.params(project))
      } finally {
        tampered.close()
      }

      const reopened = new DatabaseSync(path)
      try {
        const store = openPackages(reopened, new Set([autoFixDigest]))
        const pilot = createAutoFixPilot(store, reopened)
        expect(() => pilot.ledger(project), tamperCase.table).toThrow(/Tampered auto-fix ledger/i)
        expect(() => pilot.resume(project), tamperCase.table).toThrow(/Tampered auto-fix ledger/i)
        expect(() => pilot.inspect(project), tamperCase.table).toThrow(/Tampered auto-fix ledger/i)
        const forged = makeInput()
        forged.attempts.used = 0
        expect(() => pilot.propose(project, forged), tamperCase.table).toThrow(/Tampered auto-fix ledger/i)
      } finally {
        reopened.close()
      }
    })
  }
})

it('rejects patchPreview when a bound project passes another project result', () => {
  withTempDatabase((path) => {
    const alpha = 'synthetic-auto-fix-alpha'
    const beta = 'synthetic-auto-fix-beta'
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, new Set([autoFixDigest]))
      const pilot = createAutoFixPilot(store, db)
      store.apply(alpha, { bind: [manifest] })
      store.apply(beta, { bind: [manifest] })
      const alphaResult = pilot.propose(alpha, makeInput())
      const betaInput = { ...makeInput(), findingId: 'finding-synthetic-beta-preview' }
      const betaResult = pilot.propose(beta, betaInput)
      expect(alphaResult.proposal).not.toBeNull()
      expect(betaResult.proposal).not.toBeNull()
      expect(() => pilot.patchPreview(beta, alphaResult)).toThrow(/not bound to project/i)
      expect(() => pilot.patchPreview(alpha, betaResult)).toThrow(/not bound to project/i)
      expect(() => pilot.patchPreview(beta, evaluateAutoFix(makeInput()))).toThrow(/not bound to project/i)
      expect(pilot.patchPreview(alpha, alphaResult).patchDigest).toBe(EXPECTED_PATCH_DIGEST)
      expect(pilot.patchPreview(beta, betaResult).patchDigest).toBe(EXPECTED_PATCH_DIGEST)
    } finally {
      db.close()
    }
  })
})

it('returns persisted patchPreview content even when the caller result carries forged patch or verification data', () => {
  withTempDatabase((path) => {
    const project = 'synthetic-auto-fix-alpha'
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, new Set([autoFixDigest]))
      const pilot = createAutoFixPilot(store, db)
      store.apply(project, { bind: [manifest] })
      const proposed = pilot.propose(project, makeInput())
      const persisted = proposed.proposal
      if (!persisted) throw Error('expected proposal')

      const forged: AutoFixResult = {
        ...proposed,
        stopReason: 'revoked',
        proposal: {
          ...persisted,
          patchText: 'FORGED PATCH BODY\n',
          verification: {
            ...persisted.verification,
            ref: 'forged-ref',
            status: 'unverified',
            logDigest: 'forged-log-digest',
            improved: false,
          },
        },
      }
      const preview = pilot.patchPreview(project, forged)
      expect(preview.patchText).toBe(persisted.patchText)
      expect(preview.verification).toEqual(persisted.verification)
      expect(preview.findingId).toBe(persisted.findingId)
      expect(preview.patchDigest).toBe(persisted.patchDigest)
      expect(preview.stopReason).toBeNull()
      expect(preview.writebackAllowed).toBe(false)
      expect(JSON.stringify(preview)).not.toContain('FORGED')
      expect(JSON.stringify(preview)).not.toContain('forged-ref')
      expect(pilot.resume(project).records).toEqual([persisted])

      const missing: AutoFixResult = {
        ...forged,
        proposal: { ...persisted, patchDigest: 'missing-patch-digest' },
      }
      expect(() => pilot.patchPreview(project, missing)).toThrow(/not persisted/i)
    } finally {
      db.close()
    }
  })
})

it('keeps the persisted attempt quota authoritative across two live SQLite connections', () => {
  withTempDatabase((path) => {
    const project = 'synthetic-auto-fix-alpha'
    const firstDb = new DatabaseSync(path)
    const secondDb = new DatabaseSync(path)
    try {
      const firstStore = openPackages(firstDb, new Set([autoFixDigest]))
      firstStore.apply(project, { bind: [manifest] })
      const secondStore = openPackages(secondDb, new Set([autoFixDigest]))
      const firstPilot = createAutoFixPilot(firstStore, firstDb)
      const secondPilot = createAutoFixPilot(secondStore, secondDb)

      const seed = makeInput()
      seed.attempts.used = 0
      expect(firstPilot.propose(project, seed).proposal?.attempt).toBe(1)

      const secondAttempt = makeInput()
      secondAttempt.attempts.used = 0
      expect(firstPilot.propose(project, secondAttempt).proposal?.attempt).toBe(2)

      const forgedThird = makeInput()
      forgedThird.attempts.used = 0
      const blocked = secondPilot.propose(project, forgedThird)
      expect(blocked.stopped).toBe(true)
      expect(blocked.stopReason).toBe('attempt_limit')
      expect(blocked.proposal).toBeNull()
      expect(blocked.writebackAllowed).toBe(false)

      const ledger = secondPilot.ledger(project)
      expect(ledger.proposals).toHaveLength(1)
      expect(ledger.attempts).toEqual([
        {
          findingId: 'finding-synthetic-001',
          used: 2,
          maxAttempts: 2,
          lastAttempt: 2,
          candidateVersion: 'v2',
        },
      ])
      expect(ledger.verifications).toHaveLength(2)
      expect(secondPilot.resume(project).applied).toBe(false)
    } finally {
      firstDb.close()
      secondDb.close()
    }
  })
})

it('rolls back all propose ledger writes when the write transaction fails', () => {
  withTempDatabase((path) => {
    const project = 'synthetic-auto-fix-alpha'
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, new Set([autoFixDigest]))
      const pilot = createAutoFixPilot(store, db)
      store.apply(project, { bind: [manifest] })
      db.exec("CREATE TRIGGER fail_verification BEFORE INSERT ON auto_fix_verifications BEGIN SELECT RAISE(ABORT, 'forced verification failure'); END")
      expect(() => pilot.propose(project, makeInput())).toThrow(/forced verification failure/i)
      expect(pilot.ledger(project)).toEqual({ proposals: [], attempts: [], verifications: [] })
    } finally {
      db.close()
    }
  })
})

it('gates every pilot function through real project bindings and preserves A/B isolation after unbind and reopen', () => {
  withTempDatabase((path) => {
    const alpha = 'synthetic-auto-fix-alpha'
    const beta = 'synthetic-auto-fix-beta'
    const input = makeInput()
    const persisted = evaluateAutoFix(input).proposal
    if (!persisted) throw Error('expected proposal')

    const initial = new DatabaseSync(path)
    try {
      const store = openPackages(initial, new Set([autoFixDigest]))
      const pilot = createAutoFixPilot(store, initial)
      expect(pilot.digest).toBe(autoFixDigest)

      store.apply(alpha, { bind: [manifest] })
      const alphaResult = pilot.propose(alpha, input)
      expect(alphaResult.proposal?.patchDigest).toBe(EXPECTED_PATCH_DIGEST)
      expect(pilot.inspect(alpha)).toEqual([persisted])
      expect(pilot.resume(alpha).applied).toBe(false)
      expect(pilot.patchPreview(alpha, alphaResult).patchDigest).toBe(EXPECTED_PATCH_DIGEST)

      expect(() => pilot.propose(beta, input)).toThrow(/not bound/i)
      expect(() => pilot.inspect(beta)).toThrow(/not bound/i)
      expect(() => pilot.resume(beta)).toThrow(/not bound/i)
      expect(() => pilot.patchPreview(beta, alphaResult)).toThrow(/not bound/i)

      store.apply(beta, { bind: [manifest] })
      const betaInput = { ...makeInput(), findingId: 'finding-synthetic-beta-001' }
      const betaResult = pilot.propose(beta, betaInput)
      expect(betaResult.proposal?.patchDigest).toBe(EXPECTED_PATCH_DIGEST)
      expect(() => pilot.patchPreview(beta, alphaResult)).toThrow(/not bound to project/i)
      expect(pilot.patchPreview(beta, betaResult).patchDigest).toBe(EXPECTED_PATCH_DIGEST)

      store.apply(alpha, { unbind: [autoFixDigest] })
      expect(() => pilot.propose(alpha, input)).toThrow(/not bound/i)
      expect(() => pilot.inspect(alpha)).toThrow(/not bound/i)
      expect(() => pilot.resume(alpha)).toThrow(/not bound/i)
      expect(() => pilot.patchPreview(alpha, alphaResult)).toThrow(/not bound/i)
      const nextBetaInput = { ...makeInput(), findingId: 'finding-synthetic-beta-002' }
      expect(pilot.propose(beta, nextBetaInput).proposal?.patchDigest).toBe(EXPECTED_PATCH_DIGEST)
    } finally {
      initial.close()
    }

    const reopened = new DatabaseSync(path)
    try {
      const store = openPackages(reopened, new Set([autoFixDigest]))
      const pilot = createAutoFixPilot(store, reopened)
      expect(() => pilot.propose(alpha, input)).toThrow(/not bound/i)
      const reopenedBetaInput = { ...makeInput(), findingId: 'finding-synthetic-beta-003' }
      expect(pilot.propose(beta, reopenedBetaInput).proposal?.patchDigest).toBe(EXPECTED_PATCH_DIGEST)
      store.apply(alpha, { bind: [manifest] })
      const reopenedAlphaInput = { ...makeInput(), findingId: 'finding-synthetic-alpha-reopened' }
      expect(pilot.propose(alpha, reopenedAlphaInput).proposal?.patchDigest).toBe(EXPECTED_PATCH_DIGEST)
    } finally {
      reopened.close()
    }
  })
})

it('rejects untrusted digests and same-version different-digest manifests', () => {
  const alternate = manifest.replace('冻结基线、差异摘要与代次。', '冻结基线、差异摘要与代次（替换）。')
  expect(alternate).not.toBe(manifest)
  expect(() => parsePackage(alternate)).not.toThrow()
  const alternateDigest = packageDigest(alternate)
  expect(alternateDigest).not.toBe(autoFixDigest)

  withTempDatabase((path) => {
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, new Set([autoFixDigest]))
      expect(() => store.apply('synthetic-auto-fix-untrusted', { bind: [alternate] })).toThrow('Untrusted resource')
    } finally {
      db.close()
    }
  })

  withTempDatabase((path) => {
    const db = new DatabaseSync(path)
    try {
      const store = openPackages(db, new Set([autoFixDigest, alternateDigest]))
      const project = 'synthetic-auto-fix-same-version'
      store.apply(project, { bind: [manifest] })
      expect(() => store.apply(project, { bind: [alternate] })).toThrow(/Conflicting digest|Version conflict/)
      expect(store.project(project).packages.map((item) => item.digest)).toEqual([autoFixDigest])
    } finally {
      db.close()
    }
  })
})
