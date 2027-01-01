import { realpathSync } from 'node:fs'
import { appendFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { GIT_HISTORY_MAX_LIMIT } from '../../src/types/api'
import type { GitCommitDetails, GitCommitFile, GitDiff, GitFileChange, GitHistory, GitHistoryBranch, GitHistoryCommit, GitStatus, GitWorktree, ProcessOutcome } from '../../src/types/api'
import { restrictedGitEnvironment, runProcess, userGitPushEnvironment, type ProcessResult } from './process-utils'
import { errorMessage, isRecord, requireGitPath, requireString, stripAnsi } from './validation'

interface GitStatusOptions { signal?: AbortSignal; requireProjectRoot?: boolean }
interface Numstat { additions: number; deletions: number }
interface ParsedNumstat { values: Map<string, Numstat>; truncated: boolean }

export const GIT_STATUS_ENTRY_LIMIT = 1_000
export const GIT_DIFF_LINE_LIMIT = 5_000
const GIT_STATUS_OUTPUT_LIMIT = 4 * 1024 * 1024
const GIT_CONFIG_OUTPUT_LIMIT = 512 * 1024
const GIT_DIFF_OUTPUT_LIMIT = 2 * 1024 * 1024
const GIT_ERROR_LIMIT = 2_000
const GIT_IDENTITY_VALUE_LIMIT = 320
const GIT_WORKTREE_OUTPUT_LIMIT = 1024 * 1024
const GIT_WORKTREE_LIMIT = 1_000
const GIT_HISTORY_DEFAULT_LIMIT = 200
const GIT_HISTORY_OUTPUT_LIMIT = 4 * 1024 * 1024
const GIT_HISTORY_BRANCH_LIMIT = 1_000
const GIT_HISTORY_TAG_LIMIT = 1_500
const EMPTY_CONFIG_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null'
const BASE_GIT_CONFIG = [
  ...(process.platform === 'win32' ? ['core.longpaths=true'] : []),
  'core.fsmonitor=false',
  `core.hooksPath=${EMPTY_CONFIG_PATH}`,
  'diff.external=',
  'commit.gpgSign=false',
  'tag.gpgSign=false',
  'status.submoduleSummary=false',
  'submodule.recurse=false',
] as const

function hardenedGitArgs(args: readonly string[], extraConfig: readonly string[] = []): string[] {
  const result = ['--no-pager']
  for (const config of [...BASE_GIT_CONFIG, ...extraConfig]) result.push('-c', config)
  return [...result, ...args]
}

function runGit(cwd: string, args: readonly string[], options: { timeoutMs: number; maxBytes: number; input?: string; signal?: AbortSignal }, extraConfig: readonly string[] = []): Promise<ProcessResult> {
  return runProcess('git', hardenedGitArgs(args, extraConfig), { cwd, ...options, env: restrictedGitEnvironment() })
}

function resultDetail(result: ProcessResult): string {
  return stripAnsi(result.stderr || result.stdout).trim().slice(0, GIT_ERROR_LIMIT)
}

function processError(operation: string, result: ProcessResult): Error {
  if (result.outputExceeded) return new Error(`${operation} output exceeded the safety limit; the result is incomplete`)
  if (result.timedOut) return new Error(`${operation} timed out; the result is unknown`)
  const detail = resultDetail(result)
  const suffix = result.signal ? ` (signal ${result.signal})` : ` (exit ${result.code})`
  return new Error(detail ? `${operation} failed: ${detail}` : `${operation} failed${suffix}`)
}

function requireProcessSuccess(operation: string, result: ProcessResult): void {
  if (result.code !== 0 || result.timedOut || result.outputExceeded) throw processError(operation, result)
}

export function isNotARepositoryFailure(error: unknown): boolean {
  return /not a git repository/i.test(errorMessage(error))
}

function nextNulField(output: string, cursor: number): { value: string; cursor: number } {
  const end = output.indexOf('\0', cursor)
  if (end < 0) return { value: output.slice(cursor), cursor: output.length }
  return { value: output.slice(cursor, end), cursor: end + 1 }
}

function nulFields(output: string): string[] {
  const fields: string[] = []
  let cursor = 0
  while (cursor < output.length) {
    const field = nextNulField(output, cursor)
    cursor = field.cursor
    fields.push(field.value)
  }
  while (fields.at(-1) === '' || /^\r?\n$/.test(fields.at(-1) ?? '')) fields.pop()
  return fields
}

function historyRef(value: unknown): string {
  const ref = requireString(value, 'history branch', { min: 1, max: 512, trim: true })
  if (ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.') || ref.includes('..') || ref.includes('//') || ref.includes('@{')
    || ref.includes('[') || ref.includes(']') || ref.includes('\\') || /[\0-\x20\x7f~^:?*]/.test(ref)) {
    throw new TypeError('history branch must be a safe Git ref')
  }
  if (ref.startsWith('refs/') && !ref.startsWith('refs/heads/') && !ref.startsWith('refs/remotes/')) throw new TypeError('history branch must be a local or remote branch ref')
  return ref
}

function parseHistoryCommits(output: string): GitHistoryCommit[] {
  const fields = nulFields(output).filter(Boolean)
  if (fields.length % 5 !== 0) throw new Error('Git history returned an invalid record')
  const commits: GitHistoryCommit[] = []
  for (let index = 0; index < fields.length; index += 5) {
    const [hashField, parentsField, subjectField, authorField, dateField] = fields.slice(index, index + 5)
    const hash = hashField.replace(/^\r?\n/, '').slice(1)
    const parentsValue = parentsField.slice(1)
    const subject = subjectField.slice(1)
    const author = authorField.slice(1)
    const date = dateField.slice(1)
    if (!/^[0-9a-f]{40,64}$/i.test(hash)) throw new Error('Git history returned an invalid commit id')
    const parents = parentsValue ? parentsValue.split(' ') : []
    if (parents.some((parent) => !/^[0-9a-f]{40,64}$/i.test(parent))) throw new Error('Git history returned an invalid parent id')
    commits.push({ hash: hash.toLowerCase(), parents: parents.map((parent) => parent.toLowerCase()), subject, author, date, refs: [] })
  }
  return commits
}

function parseHistoryRefs(output: string, includeRemotes: boolean): { branches: GitHistoryBranch[]; refsByHash: Map<string, string[]> } {
  const fields = nulFields(output)
  if (fields.length % 2 !== 0) throw new Error('Git branches returned an invalid record')
  const branches: GitHistoryBranch[] = []
  const refsByHash = new Map<string, string[]>()
  for (let index = 0; index < fields.length; index += 2) {
    const hash = fields[index].replace(/^\r?\n/, '').toLowerCase()
    const ref = fields[index + 1]
    if (!/^[0-9a-f]{40,64}$/i.test(hash)) throw new Error('Git branches returned an invalid commit id')
    const remote = ref.startsWith('refs/remotes/')
    const tag = ref.startsWith('refs/tags/')
    if (!ref.startsWith('refs/heads/') && !remote && !tag) continue
    if (remote && (!includeRemotes || /\/HEAD$/.test(ref))) continue
    if (!tag) branches.push({ name: ref.replace(/^refs\/(?:heads|remotes)\//, ''), ref, remote })
    const refs = refsByHash.get(hash) ?? []
    refs.push(ref)
    refsByHash.set(hash, refs)
  }
  return { branches, refsByHash }
}

function parseCommitFiles(output: string): GitCommitFile[] {
  const fields = nulFields(output)
  const files: GitCommitFile[] = []
  let cursor = 0
  while (cursor < fields.length) {
    const status = fields[cursor++]
    if (!/^[A-Z][0-9]{0,3}$/.test(status)) throw new Error('Git commit files returned an invalid status')
    const previousPath = status.startsWith('R') || status.startsWith('C') ? fields[cursor++] : undefined
    const path = fields[cursor++]
    if (!path || path.length > 4096 || (previousPath !== undefined && (!previousPath || previousPath.length > 4096))) throw new Error('Git commit files returned an invalid path')
    files.push({ path, status, ...(previousPath === undefined ? {} : { previousPath }) })
    if (files.length > GIT_STATUS_ENTRY_LIMIT) throw new Error('Git commit files exceeded the safety limit')
  }
  return files
}

function parseNumstat(output: string, maxEntries = GIT_STATUS_ENTRY_LIMIT): ParsedNumstat {
  const values = new Map<string, Numstat>()
  let cursor = 0
  let truncated = false
  while (cursor < output.length) {
    const header = nextNulField(output, cursor)
    cursor = header.cursor
    if (!header.value) continue
    const firstTab = header.value.indexOf('\t')
    const secondTab = header.value.indexOf('\t', firstTab + 1)
    if (firstTab < 0 || secondTab < 0) continue
    const additions = Number.parseInt(header.value.slice(0, firstTab), 10)
    const deletions = Number.parseInt(header.value.slice(firstTab + 1, secondTab), 10)
    let path = header.value.slice(secondTab + 1)
    if (!path) {
      // With -z, renames are: numstat header, old path, new path.
      const oldPath = nextNulField(output, cursor)
      const newPath = nextNulField(output, oldPath.cursor)
      cursor = newPath.cursor
      path = newPath.value || oldPath.value
    }
    if (!path) continue
    if (values.size >= maxEntries) { truncated = true; break }
    values.set(path, {
      additions: Number.isFinite(additions) ? additions : 0,
      deletions: Number.isFinite(deletions) ? deletions : 0,
    })
  }
  return { values, truncated }
}

function parseBranch(header: string, status: GitStatus): void {
  let value = header.slice(3)
  const unborn = /^(?:No commits yet|Initial commit) on /.exec(value)
  if (unborn) {
    status.unborn = true
    value = value.slice(unborn[0].length)
  }
  const detailIndex = value.indexOf(' [')
  const details = detailIndex >= 0 ? value.slice(detailIndex + 2, -1) : ''
  const name = detailIndex >= 0 ? value.slice(0, detailIndex) : value
  const upstreamIndex = name.indexOf('...')
  status.branch = upstreamIndex >= 0 ? name.slice(0, upstreamIndex) : name
  if (upstreamIndex >= 0) status.upstream = name.slice(upstreamIndex + 3)
  const ahead = details.match(/ahead (\d+)/)
  const behind = details.match(/behind (\d+)/)
  if (ahead) status.ahead = Number(ahead[1])
  if (behind) status.behind = Number(behind[1])
}

function addStatusChange(status: GitStatus, path: string, code: string, staged: boolean, stats: Map<string, Numstat>): boolean {
  if (status.files.length >= GIT_STATUS_ENTRY_LIMIT) { status.truncated = true; return false }
  const values = stats.get(path) ?? { additions: 0, deletions: 0 }
  const change: GitFileChange = { path, status: code.trim() || code, staged, ...values }
  status.files.push(change)
  return true
}

function parseStatus(output: string, staged: ParsedNumstat, unstaged: ParsedNumstat): GitStatus {
  const status: GitStatus = { isRepo: true, files: [] }
  if (staged.truncated || unstaged.truncated) status.truncated = true
  let cursor = 0
  while (cursor < output.length) {
    const field = nextNulField(output, cursor)
    cursor = field.cursor
    const record = field.value
    if (!record) continue
    if (record.startsWith('## ')) { parseBranch(record, status); continue }
    if (record.length < 4) continue
    const code = record.slice(0, 2)
    const path = record.slice(3)
    if (!path) continue
    const renamed = code[0] === 'R' || code[0] === 'C' || code[1] === 'R' || code[1] === 'C'
    if (renamed) cursor = nextNulField(output, cursor).cursor

    const hasIndexChange = code[0] !== ' ' && code[0] !== '?'
    const hasWorktreeChange = code[1] !== ' ' && code[1] !== '!'
    if (hasIndexChange && !addStatusChange(status, path, code, true, staged.values)) break
    if (hasWorktreeChange && !addStatusChange(status, path, code, false, unstaged.values)) break
  }
  return status
}

function capDiffLines(text: string): { text: string; truncated: boolean } {
  let lines = 1
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) !== 10) continue
    lines += 1
    if (lines > GIT_DIFF_LINE_LIMIT) {
      return {
        text: `${text.slice(0, index)}
[AncoderWork: diff truncated at ${GIT_DIFF_LINE_LIMIT.toLocaleString('en-US')} lines.]`,
        truncated: true,
      }
    }
  }
  return { text, truncated: false }
}

function filterDriverFromKey(key: string): string | undefined {
  const match = key.match(/^filter\.(.+)\.(?:clean|smudge|process|required)$/i)
  return match?.[1]
}

/**
 * Reads the repository's effective configuration in one spawn. With
 * `restrictedGitEnvironment` the system and global scopes are disabled, so
 * this reflects the repository scope (plus its includes and the hardened
 * command-line overrides). Later values win, matching Git precedence.
 */
async function repositoryConfig(cwd: string, signal?: AbortSignal): Promise<Map<string, string>> {
  const result = await runGit(cwd, ['config', '--includes', '--null', '--list'], {
    signal,
    timeoutMs: 5_000,
    maxBytes: GIT_CONFIG_OUTPUT_LIMIT,
  })
  requireProcessSuccess('Git configuration inspection', result)
  const config = new Map<string, string>()
  let cursor = 0
  while (cursor < result.stdout.length) {
    const field = nextNulField(result.stdout, cursor)
    cursor = field.cursor
    if (!field.value) continue
    const separator = field.value.indexOf('\n')
    const key = separator < 0 ? field.value : field.value.slice(0, separator)
    const value = separator < 0 ? '' : field.value.slice(separator + 1)
    config.set(key, value)
  }
  return config
}

function filterOverridesFromConfig(config: ReadonlyMap<string, string>): string[] {
  const drivers = new Set<string>()
  for (const key of config.keys()) {
    const driver = filterDriverFromKey(key)
    if (!driver) continue
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(driver)) throw new Error('Git filter configuration contains an unsafe driver name')
    drivers.add(driver)
    if (drivers.size > 128) throw new Error('Git filter configuration exceeds the safety limit')
  }
  const overrides: string[] = []
  for (const driver of drivers) {
    overrides.push(
      `filter.${driver}.clean=`,
      `filter.${driver}.smudge=`,
      `filter.${driver}.process=`,
      `filter.${driver}.required=false`,
    )
  }
  return overrides
}

function validIdentityValue(value: string): string | undefined {
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > GIT_IDENTITY_VALUE_LIMIT || /[\0\r\n]/.test(trimmed)) return undefined
  return trimmed
}

async function readGlobalConfigValue(cwd: string, key: 'user.name' | 'user.email' | 'core.autocrlf', scope: 'global' | 'system' = 'global'): Promise<string | undefined> {
  const env = restrictedGitEnvironment()
  if (scope === 'global') delete env.GIT_CONFIG_GLOBAL
  else {
    delete env.GIT_CONFIG_NOSYSTEM
    delete env.GIT_CONFIG_SYSTEM
  }
  for (const name of process.platform === 'win32' ? ['USERPROFILE', 'HOME', 'XDG_CONFIG_HOME'] : ['HOME', 'XDG_CONFIG_HOME']) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  const result = await runProcess('git', hardenedGitArgs(['config', `--${scope}`, '--no-includes', '--get', key]), {
    cwd,
    timeoutMs: 5_000,
    maxBytes: GIT_CONFIG_OUTPUT_LIMIT,
    env,
  })
  if (result.code === 1 && !result.timedOut && !result.outputExceeded) return undefined
  requireProcessSuccess('Git user configuration inspection', result)
  return validIdentityValue(result.stdout)
}

/**
 * Derives commit identity from the already-fetched repository configuration;
 * only a missing repository-scope value costs an extra (global-scope) spawn.
 */
async function commitIdentityOverrides(cwd: string, config: ReadonlyMap<string, string>): Promise<string[]> {
  const localName = validIdentityValue(config.get('user.name') ?? '')
  const localEmail = validIdentityValue(config.get('user.email') ?? '')
  const [globalName, globalEmail] = await Promise.all([
    localName ? Promise.resolve(undefined) : readGlobalConfigValue(cwd, 'user.name'),
    localEmail ? Promise.resolve(undefined) : readGlobalConfigValue(cwd, 'user.email'),
  ])
  const name = localName ?? globalName
  const email = localEmail ?? globalEmail
  return [
    ...(name ? [`user.name=${name}`] : []),
    ...(email ? [`user.email=${email}`] : []),
  ]
}

let worktreeAutocrlf: { expiresAt: number; value: Promise<string | undefined> } | undefined

function defaultWorktreeAutocrlf(cwd: string): Promise<string | undefined> {
  if (!worktreeAutocrlf || Date.now() >= worktreeAutocrlf.expiresAt) {
    worktreeAutocrlf = {
      expiresAt: Date.now() + 30_000,
      value: readGlobalConfigValue(cwd, 'core.autocrlf').then((value) => value ?? readGlobalConfigValue(cwd, 'core.autocrlf', 'system')),
    }
  }
  return worktreeAutocrlf.value
}

export async function runWorktreeGit(cwd: string, args: readonly string[], options: { timeoutMs: number; maxBytes: number }): Promise<ProcessResult> {
  if (['rev-parse', 'check-ref-format', 'merge-base', 'log', 'branch', 'rev-list', 'config', 'show', 'ls-files', 'update-ref'].includes(args[0])
    || (args[0] === 'worktree' && args[1] === 'list')) return runGit(cwd, args, options)
  const config = await repositoryConfig(cwd)
  const overrides = filterOverridesFromConfig(config)
  const autocrlf = config.get('core.autocrlf') ?? await defaultWorktreeAutocrlf(cwd)
  if (autocrlf === 'true' || autocrlf === 'false' || autocrlf === 'input') overrides.push(`core.autocrlf=${autocrlf}`)
  if (args[0] === 'merge' || args[0] === 'commit') {
    for (const key of config.keys()) {
      if (/^merge\.[a-z0-9._-]+\.driver$/i.test(key)) throw new Error('Automatic integration cannot run repository-defined merge drivers')
    }
    overrides.push(...await commitIdentityOverrides(cwd, config))
  }
  return runGit(cwd, args, options, overrides)
}

interface ChangedPathState {
  untracked: boolean
  restorePaths: string[]
}

function changedPathStatesFromStatus(output: string): Map<string, ChangedPathState> {
  const states = new Map<string, ChangedPathState>()
  let cursor = 0
  while (cursor < output.length) {
    const field = nextNulField(output, cursor)
    cursor = field.cursor
    const record = field.value
    if (!record || record.startsWith('## ') || record.length < 4) continue
    const code = record.slice(0, 2)
    const pathValue = record.slice(3)
    if (!pathValue) continue
    const path = requireGitPath(pathValue, 'Git status path')
    const restorePaths = [path]
    if (code.includes('R') || code.includes('C')) {
      const previous = nextNulField(output, cursor)
      cursor = previous.cursor
      if (previous.value) restorePaths.push(requireGitPath(previous.value, 'Git status path'))
    }
    states.set(path, { untracked: code === '??', restorePaths })
  }
  return states
}


async function rejectFilteredPaths(cwd: string, paths: readonly string[], overrides: readonly string[], signal?: AbortSignal): Promise<void> {
  if (!paths.length) return
  // Feed the paths to one bounded process. Status output and direct mutation inputs
  // are capped, so this inspects every path without an attacker causing an
  // unbounded sequence of check-attr subprocesses.
  const result = await runGit(cwd, ['check-attr', '-z', '--stdin', 'filter'], {
    signal,
    timeoutMs: 10_000,
    maxBytes: GIT_CONFIG_OUTPUT_LIMIT,
    input: `${paths.join('\0')}\0`,
  }, overrides)
  requireProcessSuccess('Git filter attribute inspection', result)
  const affected: string[] = []
  let cursor = 0
  while (cursor < result.stdout.length) {
    const path = nextNulField(result.stdout, cursor)
    const attribute = nextNulField(result.stdout, path.cursor)
    const value = nextNulField(result.stdout, attribute.cursor)
    cursor = value.cursor
    if (attribute.value !== 'filter' || value.value === 'unspecified' || value.value === 'unset' || !path.value) continue
    affected.push(path.value)
    if (affected.length >= 5) break
  }
  if (!affected.length) return
  const suffix = affected.length === 1 ? affected[0] : `${affected.join(', ')}${paths.length > affected.length ? ', …' : ''}`
  throw new Error(`Git operation blocked because clean/smudge filters cannot run safely for: ${suffix}. Use a trusted Git client with the required filter (for example Git LFS).`)
}

export interface GitPushOutcome {
  ok: boolean
  /** `no-remote` and `rejected` are expected overnight outcomes, not faults. */
  reason?: 'no-remote' | 'rejected' | 'timeout' | 'error'
  output: string
  remote?: string
  ref?: string
}

const SAFE_REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/

/**
 * Resolves where a branch is pushed from repository-scope configuration only:
 * its configured upstream, else `origin`, else the single remote. A URL or
 * local (`.`) upstream is not an unattended push target.
 */
function pushTarget(config: ReadonlyMap<string, string>, branch: string): { remote: string; ref: string } | undefined {
  const remotes = new Set<string>()
  for (const key of config.keys()) {
    const name = /^remote\.(.+)\.url$/.exec(key)?.[1]
    if (name) remotes.add(name)
  }
  const configured = config.get(`branch.${branch}.remote`)
  const merge = config.get(`branch.${branch}.merge`)
  const upstream = configured && remotes.has(configured) ? configured : undefined
  const remote = upstream ?? (remotes.has('origin') ? 'origin' : remotes.size === 1 ? [...remotes][0] : undefined)
  if (!remote || !SAFE_REMOTE_NAME.test(remote) || remote.includes('..')) return undefined
  const ref = upstream && merge?.startsWith('refs/heads/') && !merge.includes('..') ? merge : `refs/heads/${branch}`
  return { remote, ref }
}

interface RepositoryContext {
  /** Canonical, authorized repository toplevel; every follow-up command runs here. */
  cwd: string
  /** Filter-neutralizing config overrides derived from the repository configuration. */
  overrides: string[]
  /** Effective repository configuration from the single per-operation config spawn. */
  config: Map<string, string>
}

interface WorktreeRegistration extends GitWorktree {
  locked?: boolean
  prunable?: boolean
}

function parseWorktreeList(output: string, repositoryRoot: string): WorktreeRegistration[] {
  const records = output.split('\0\0').filter(Boolean)
  if (records.length > GIT_WORKTREE_LIMIT) throw new Error('Git worktree list exceeded the safety limit')
  return records.map((record, index) => {
    const fields = record.split('\0').filter(Boolean)
    const pathField = fields.find((field) => field.startsWith('worktree '))
    const headField = fields.find((field) => field.startsWith('HEAD '))
    const branchField = fields.find((field) => field.startsWith('branch '))
    const pathValue = pathField?.slice('worktree '.length)
    const head = headField?.slice('HEAD '.length)
    if (!pathValue || pathValue.length > 4096 || !head || !/^[0-9a-fA-F]{4,64}$/.test(head)) {
      throw new Error(`Git worktree list returned an invalid record at index ${index}`)
    }
    const path = resolve(pathValue)
    const branchRef = branchField?.slice('branch '.length)
    if (branchRef && (branchRef.length > 1024 || !branchRef.startsWith('refs/heads/'))) {
      throw new Error(`Git worktree list returned an invalid branch at index ${index}`)
    }
    const branch = branchRef?.slice('refs/heads/'.length)
    return {
      path,
      name: basename(path) || path,
      branch,
      head: head.toLowerCase(),
      current: path === resolve(repositoryRoot),
      detached: fields.includes('detached') || branch === undefined,
      ...(fields.some(field => /^locked(?: |$)/.test(field)) ? { locked: true } : {}),
      ...(fields.some(field => /^prunable(?: |$)/.test(field)) ? { prunable: true } : {}),
    }
  })
}

async function inspectRepositoryRoot(cwd: string): Promise<string> {
  const result = await runGit(cwd, ['rev-parse', '--show-toplevel'], { timeoutMs: 5_000, maxBytes: 64 * 1024 })
  requireProcessSuccess('Git repository root inspection', result)
  const repositoryRoot = result.stdout.trim()
  if (!repositoryRoot || repositoryRoot.length > 4096) throw new Error('Git repository root inspection returned no valid path')
  return resolve(repositoryRoot)
}

/** Caller must authorize cwd before invoking this privileged fixed-argv helper. */
export async function listGitWorktrees(cwd: string): Promise<WorktreeRegistration[]> {
  const repositoryRoot = await inspectRepositoryRoot(cwd)
  const result = await runGit(repositoryRoot, ['worktree', 'list', '--porcelain', '-z'], { timeoutMs: 10_000, maxBytes: GIT_WORKTREE_OUTPUT_LIMIT })
  requireProcessSuccess('Git worktree list', result)
  return parseWorktreeList(result.stdout, repositoryRoot)
}

/** Caller must authorize cwd before invoking this privileged fixed-argv helper. */
export async function validateGitBranch(cwd: string, branchValue: unknown): Promise<string> {
  const repositoryRoot = await inspectRepositoryRoot(cwd)
  const branch = requireString(branchValue, 'branch', { min: 1, max: 255, trim: true })
  const check = await runGit(repositoryRoot, ['check-ref-format', '--branch', branch], { timeoutMs: 5_000, maxBytes: 64 * 1024 })
  requireProcessSuccess('Git branch validation', check)
  return branch
}

/** Caller must authorize cwd and obtain targetPath through a trusted native picker. */
export async function createGitWorktree(cwd: string, targetPath: string, branchValue: unknown, startPointValue?: unknown): Promise<void> {
  const repositoryRoot = await inspectRepositoryRoot(cwd)
  const branch = await validateGitBranch(repositoryRoot, branchValue)
  const startPoint = startPointValue === undefined ? undefined : requireString(startPointValue, 'worktree start point', { min: 40, max: 64, trim: true })
  if (startPoint && !/^[0-9a-f]{40,64}$/i.test(startPoint)) throw new TypeError('worktree start point must be a commit hex id')
  const result = await runGit(repositoryRoot, [
    'worktree', 'add', '-b', branch, '--', resolve(targetPath), ...(startPoint ? [startPoint] : []),
  ], { timeoutMs: 2 * 60_000, maxBytes: GIT_WORKTREE_OUTPUT_LIMIT })
  requireProcessSuccess('Git worktree creation', result)
}

// A missing linked checkout may still own staged files. Reuse its index and Git
// registration instead of pruning it or forcing a second checkout of the branch.
async function restoreRegisteredSession(repository: string, target: string, branch: string): Promise<boolean> {
  const name = basename(target)
  if (branch !== `aio/session/${name}` || relative(dirname(target), `${repository}.worktrees`) !== '') return false
  const trees = await listGitWorktrees(repository)
  const tree = trees.find(item => relative(item.path, target) === '')
  if (!tree) return false
  if (tree.locked) throw new Error('The missing session worktree is locked')
  if (!tree.prunable || tree === trees[0] || tree.current || tree.branch !== branch
    || trees.some(item => item !== tree && item.branch === branch)) throw new Error('The session worktree registration changed')
  const parent = dirname(target)
  if (relative(await realpath(parent), parent) !== '') throw new Error('The session worktree directory is redirected')
  const options = { timeoutMs: 10_000, maxBytes: 64 * 1024 }
  const common = await runGit(repository, ['rev-parse', '--path-format=absolute', '--git-common-dir'], options)
  requireProcessSuccess('Git worktree metadata inspection', common)
  const commonDir = common.stdout.trimEnd()
  const gitDir = join(commonDir, 'worktrees', name)
  if (relative(await realpath(gitDir), gitDir) !== ''
    || relative(resolve(gitDir, (await readFile(join(gitDir, 'commondir'), 'utf8')).trimEnd()), commonDir) !== ''
    || relative(resolve(gitDir, (await readFile(join(gitDir, 'gitdir'), 'utf8')).trimEnd()), join(target, '.git')) !== ''
    || (await readFile(join(gitDir, 'HEAD'), 'utf8')).trimEnd() !== `ref: refs/heads/${branch}`
    || !(await lstat(join(gitDir, 'index'))).isFile()) throw new Error('The missing session worktree has invalid Git metadata')

  const temporary = await mkdtemp(join(parent, '.aio-restore-'))
  try {
    const pointer = process.platform === 'win32' ? gitDir.replaceAll('\\', '/') : gitDir
    await writeFile(join(temporary, '.git'), `gitdir: ${pointer}\n`, { flag: 'wx' })
    if (relative(await inspectRepositoryRoot(temporary), temporary) !== '') throw new Error('The session checkout is redirected')
    const checkout = await runWorktreeGit(temporary, ['checkout-index', '--all', '--prefix=./'], {
      timeoutMs: 120_000, maxBytes: GIT_WORKTREE_OUTPUT_LIMIT,
    })
    requireProcessSuccess('Git session index restoration', checkout)
    const registrations = await listGitWorktrees(repository)
    const current = registrations.find(item => relative(item.path, target) === '')
    if (!current?.prunable || current.locked || current.branch !== branch || current.head !== tree.head
      || registrations.some(item => item !== current && item.branch === branch)
      || relative(await realpath(parent), parent) !== ''
      || await lstat(target).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')) {
      throw new Error('The session worktree changed during restoration')
    }
    await rename(temporary, target)
  } catch (error) {
    await rm(temporary, { recursive: true, force: true, maxRetries: 3 })
    throw error
  }
  return true
}

/** Reattaches an existing branch to a released session worktree. */
export async function attachGitWorktree(cwd: string, targetPath: string, branchValue: unknown): Promise<void> {
  const repositoryRoot = await inspectRepositoryRoot(cwd)
  const branch = await validateGitBranch(repositoryRoot, branchValue)
  if (await restoreRegisteredSession(repositoryRoot, resolve(targetPath), branch)) return
  const result = await runGit(repositoryRoot, ['worktree', 'add', '--', resolve(targetPath), branch], {
    timeoutMs: 2 * 60_000, maxBytes: GIT_WORKTREE_OUTPUT_LIMIT,
  })
  requireProcessSuccess('Git worktree attachment', result)
}

function canonicalPath(path: string): string {
  try { return realpathSync(path) } catch { return resolve(path) }
}

/** Caller must authorize cwd. Only longrun/ branches may be discarded this way. */
export async function removeGitWorktree(cwd: string, worktreePathValue: unknown): Promise<{ path: string; branch: string }> {
  const repositoryRoot = await inspectRepositoryRoot(cwd)
  const worktreePath = canonicalPath(requireString(worktreePathValue, 'worktree path', { min: 1, max: 4096 }))
  const worktrees = await listGitWorktrees(repositoryRoot)
  const target = worktrees.find((worktree) => canonicalPath(worktree.path) === worktreePath)
  if (!target) throw new Error('Worktree is not linked to this Git repository')
  if (!target.branch?.startsWith('longrun/')) throw new Error('Only longrun/ worktrees can be discarded this way')
  const other = worktrees.find((worktree) => worktree.path !== target.path)
  if (!other) throw new Error('The only worktree of a repository cannot be discarded')
  const remove = await runGit(other.path, ['worktree', 'remove', '--force', '--', target.path], { timeoutMs: 60_000, maxBytes: GIT_WORKTREE_OUTPUT_LIMIT })
  requireProcessSuccess('Git worktree removal', remove)
  const dropped = await runGit(other.path, ['branch', '-D', '--', target.branch], { timeoutMs: 15_000, maxBytes: 64 * 1024 })
  requireProcessSuccess('Git branch deletion', dropped)
  return { path: target.path, branch: target.branch }
}

export class GitService {
  constructor(private readonly authorizeCwd: (cwd: string) => Promise<string>) {}

  /**
   * Entry guard for every repository operation: authorizes and canonicalizes
   * the toplevel, fetches the repository configuration once, derives the
   * filter-neutralizing overrides, and — when the operation names its input
   * paths up front — rejects paths that require clean/smudge filters. The
   * whole call graph of one operation reuses this context instead of
   * re-resolving the toplevel or re-reading the configuration.
   */
  private async withRepositoryGuards(cwdValue: unknown, paths?: readonly string[], options?: GitStatusOptions): Promise<RepositoryContext> {
    const cwd = await this.repositoryCwd(requireString(cwdValue, 'cwd', { min: 1, max: 4096 }), options)
    const config = await repositoryConfig(cwd, options?.signal)
    const overrides = filterOverridesFromConfig(config)
    if (paths?.length) await rejectFilteredPaths(cwd, paths, overrides)
    return { cwd, overrides, config }
  }

  async branch(cwd: string): Promise<string | undefined> {
    try {
      const safeCwd = await this.repositoryCwd(cwd)
      const result = await runGit(safeCwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { timeoutMs: 5_000, maxBytes: 64 * 1024 })
      if (result.code === 0 && !result.timedOut && !result.outputExceeded) return result.stdout.trim() || undefined
      const detached = await runGit(safeCwd, ['rev-parse', '--verify', '--short', 'HEAD'], { timeoutMs: 5_000, maxBytes: 64 * 1024 })
      return detached.code === 0 && !detached.timedOut && !detached.outputExceeded ? `HEAD (${detached.stdout.trim()})` : undefined
    } catch { return undefined }
  }

  /** Current HEAD commit, or undefined for a repository with no commits yet. Used by the long-run loop as a per-task progress baseline. */
  async headCommit(cwdValue: unknown): Promise<string | undefined> {
    const cwd = await this.repositoryCwd(requireString(cwdValue, 'cwd', { min: 1, max: 4096 }))
    const result = await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'], { timeoutMs: 5_000, maxBytes: 64 * 1024 })
    if (result.code === 1 && !result.timedOut && !result.outputExceeded) return undefined
    requireProcessSuccess('Git HEAD inspection', result)
    const head = result.stdout.trim()
    return /^[0-9a-fA-F]{4,64}$/.test(head) ? head : undefined
  }

  async history(cwdValue: unknown, optionsValue?: unknown): Promise<GitHistory> {
    if (optionsValue !== undefined && !isRecord(optionsValue)) throw new TypeError('history options must be an object')
    const options = optionsValue as Record<string, unknown> | undefined
    const limitValue = options?.limit ?? GIT_HISTORY_DEFAULT_LIMIT
    if (!Number.isInteger(limitValue) || Number(limitValue) < 1 || Number(limitValue) > GIT_HISTORY_MAX_LIMIT) {
      throw new TypeError(`history limit must be an integer from 1 to ${GIT_HISTORY_MAX_LIMIT}`)
    }
    const limit = Number(limitValue)
    const includeRemotesValue = options?.includeRemotes ?? true
    if (typeof includeRemotesValue !== 'boolean') throw new TypeError('includeRemotes must be a boolean')
    const branch = options?.branch === undefined ? undefined : historyRef(options.branch)
    const cwd = await this.repositoryCwd(requireString(cwdValue, 'cwd', { min: 1, max: 4096 }))
    const historyArgs = [
      'log', '--date-order', '--no-decorate', '--no-show-signature', '--format=h%H%x00p%P%x00s%s%x00a%an%x00d%aI%x00', '-z',
      '-n', String(limit + 1),
    ]
    if (branch) historyArgs.push(branch)
    else {
      historyArgs.push('HEAD', '--branches')
      if (includeRemotesValue) historyArgs.push('--remotes')
    }
    const refGroups = [
      { prefix: 'refs/heads', format: '%(objectname)', limit: GIT_HISTORY_BRANCH_LIMIT },
      ...(includeRemotesValue ? [{ prefix: 'refs/remotes', format: '%(objectname)', limit: GIT_HISTORY_BRANCH_LIMIT }] : []),
      { prefix: 'refs/tags', format: '%(if)%(*objectname)%(then)%(*objectname)%(else)%(objectname)%(end)', limit: GIT_HISTORY_TAG_LIMIT },
    ]
    const [head, historyResult, ...refResults] = await Promise.all([
      runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'], { timeoutMs: 5_000, maxBytes: 64 * 1024 }),
      runGit(cwd, historyArgs, { timeoutMs: 20_000, maxBytes: GIT_HISTORY_OUTPUT_LIMIT }),
      ...refGroups.map(({ prefix, limit, format }) => runGit(cwd, ['for-each-ref', `--count=${limit + 1}`,
        `--format=${format}%00%(refname)%00`, prefix], { timeoutMs: 1_000, maxBytes: GIT_CONFIG_OUTPUT_LIMIT })),
    ])
    if (head.code === 1 && !head.timedOut && !head.outputExceeded) return { commits: [], branches: [], truncated: false }
    requireProcessSuccess('Git HEAD inspection', head)
    requireProcessSuccess('Git history', historyResult)
    const commits = parseHistoryCommits(historyResult.stdout)
    const truncated = commits.length > limit
    if (truncated) commits.length = limit
    let refsIncomplete = false
    const refOutput = refResults.flatMap((result, index) => {
      if (result.code !== 0 || result.timedOut || result.outputExceeded) {
        refsIncomplete = true
        return []
      }
      const lines = result.stdout.split(/\r?\n/).filter(Boolean)
      const { limit } = refGroups[index]
      if (lines.length > limit) refsIncomplete = true
      return lines.slice(0, limit)
    })
    const { branches, refsByHash } = parseHistoryRefs(refOutput.join('\n'), includeRemotesValue)
    for (const commit of commits) commit.refs = refsByHash.get(commit.hash) ?? []
    const headValue = head.stdout.trim().toLowerCase()
    return { commits, branches, head: /^[0-9a-f]{40,64}$/.test(headValue) ? headValue : undefined, truncated, ...(refsIncomplete ? { refsIncomplete } : {}) }
  }

  async commitDetails(cwdValue: unknown, hashValue: unknown): Promise<GitCommitDetails> {
    const hash = GitService.requireCommitish(hashValue, 'commit')
    const { cwd, overrides } = await this.withRepositoryGuards(cwdValue)
    const metadata = await runGit(cwd, ['show', '--no-patch', '--no-show-signature', '--format=%H%x00%P%x00%s%x00%b%x00%an%x00%aI%x00', hash], { timeoutMs: 10_000, maxBytes: GIT_CONFIG_OUTPUT_LIMIT }, overrides)
    requireProcessSuccess('Git commit details', metadata)
    const fields = nulFields(metadata.stdout)
    if (fields.length !== 6) throw new Error('Git commit details returned an invalid record')
    const commitHash = fields[0].replace(/^\r?\n/, '')
    if (!/^[0-9a-f]{40,64}$/i.test(commitHash)) throw new Error('Git commit details returned an invalid record')
    const parents = fields[1] ? fields[1].split(' ') : []
    if (parents.some((parent) => !/^[0-9a-f]{40,64}$/i.test(parent))) throw new Error('Git commit details returned invalid parent ids')
    const changedArgs = ['diff-tree', '--no-commit-id', '--name-status', '-r', '-z', '-M', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none']
    if (parents[0]) changedArgs.push(parents[0], commitHash)
    else changedArgs.push('--root', commitHash)
    const changed = await runGit(cwd, changedArgs, { timeoutMs: 15_000, maxBytes: GIT_STATUS_OUTPUT_LIMIT }, overrides)
    requireProcessSuccess('Git commit file list', changed)
    return {
      hash: commitHash.toLowerCase(),
      subject: fields[2],
      body: fields[3].replace(/(?:\r?\n)+$/, ''),
      author: fields[4],
      date: fields[5],
      files: parseCommitFiles(changed.stdout),
    }
  }

  async compareCommits(cwdValue: unknown, baseValue: unknown, targetValue: unknown): Promise<GitCommitFile[]> {
    const base = GitService.requireCommitish(baseValue, 'base commit')
    const target = GitService.requireCommitish(targetValue, 'target commit')
    const { cwd, overrides } = await this.withRepositoryGuards(cwdValue)
    const result = await runGit(cwd, ['diff-tree', '--no-commit-id', '--name-status', '-r', '-z', '-M',
      '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', `${base}^{commit}`, `${target}^{commit}`],
    { timeoutMs: 15_000, maxBytes: GIT_STATUS_OUTPUT_LIMIT }, overrides)
    requireProcessSuccess('Git commit comparison', result)
    return parseCommitFiles(result.stdout)
  }

  async commitDiff(cwdValue: unknown, targetValue: unknown, fileValue: unknown, baseValue?: unknown): Promise<GitDiff> {
    const target = GitService.requireCommitish(targetValue, 'target commit')
    const base = baseValue == null ? undefined : GitService.requireCommitish(baseValue, 'base commit')
    if (!isRecord(fileValue)) throw new TypeError('Invalid Git commit file')
    const path = requireGitPath(fileValue.path)
    const previousPath = fileValue.previousPath === undefined ? undefined : requireGitPath(fileValue.previousPath, 'previous path')
    const paths = previousPath && previousPath !== path ? [previousPath, path] : [path]
    const revisions = base === undefined
      ? ['--root', '--diff-merges=first-parent', `${target}^{commit}`]
      : [`${base}^{commit}`, `${target}^{commit}`]
    // Both endpoints are Git objects, so no worktree file or clean/smudge filter is read.
    const { cwd, overrides } = await this.withRepositoryGuards(cwdValue)
    return this.readDiff(cwd, ['diff-tree', '--no-commit-id', '-r', '-p', '-M', '--no-ext-diff',
      '--no-textconv', '--no-color', '--ignore-submodules=none', '--submodule=short', ...revisions, '--', ...paths], overrides, path, false)
  }

  private static requireCommitish(value: unknown, label: string): string {
    const commitish = requireString(value, label, { min: 4, max: 64, trim: true })
    if (!/^[0-9a-fA-F]{4,64}$/.test(commitish)) throw new TypeError(`${label} must be a commit hex id`)
    return commitish
  }

  /** Commits reachable from HEAD but not from baseline; the long-run loop's per-iteration progress counter. */
  async commitsSince(cwdValue: unknown, baselineValue: unknown): Promise<number> {
    const baseline = GitService.requireCommitish(baselineValue, 'baseline')
    const { cwd } = await this.withRepositoryGuards(cwdValue)
    const result = await runGit(cwd, ['rev-list', '--count', `${baseline}..HEAD`], { timeoutMs: 10_000, maxBytes: 64 * 1024 })
    requireProcessSuccess('Git commit count', result)
    const count = Number.parseInt(result.stdout.trim(), 10)
    return Number.isFinite(count) && count >= 0 ? count : 0
  }

  /** Paths touched by commits since baseline; the long-run loop's test-only-iteration detector. */
  async changedFilesSince(cwdValue: unknown, baselineValue: unknown): Promise<string[]> {
    const baseline = GitService.requireCommitish(baselineValue, 'baseline')
    const { cwd } = await this.withRepositoryGuards(cwdValue)
    const result = await runGit(cwd, ['diff', '--no-ext-diff', '--ignore-submodules=all', '--name-only', '-z', `${baseline}..HEAD`], { timeoutMs: 15_000, maxBytes: GIT_STATUS_OUTPUT_LIMIT })
    requireProcessSuccess('Git changed-files inspection', result)
    const paths: string[] = []
    let cursor = 0
    while (cursor < result.stdout.length) {
      const field = nextNulField(result.stdout, cursor)
      cursor = field.cursor
      if (field.value) paths.push(field.value)
      if (paths.length >= GIT_STATUS_ENTRY_LIMIT) break
    }
    return paths
  }

  /** Drops a longrun/ worktree and its branch. The worktree path must already be authorized. */
  async removeWorktree(cwdValue: unknown, worktreePathValue: unknown): Promise<{ path: string; branch: string }> {
    const cwd = await this.repositoryCwd(requireString(cwdValue, 'cwd', { min: 1, max: 4096 }))
    const worktreePath = resolve(requireString(worktreePathValue, 'worktree path', { min: 1, max: 4096 }))
    await this.authorizeCwd(worktreePath)
    return removeGitWorktree(cwd, worktreePath)
  }

  async status(cwdValue: unknown, options?: GitStatusOptions): Promise<GitStatus> {
    const signal = options?.signal
    try {
      const { cwd, overrides } = await this.withRepositoryGuards(cwdValue, undefined, options)
      const limits = { signal, timeoutMs: 15_000, maxBytes: GIT_STATUS_OUTPUT_LIMIT }
      const statusResult = await runGit(cwd, ['status', '--porcelain=v1', '--branch', '--untracked-files=all', '--ignore-submodules=all', '-z'], limits, overrides)
      requireProcessSuccess('Git status', statusResult)
      await rejectFilteredPaths(cwd, [...changedPathStatesFromStatus(statusResult.stdout).keys()], overrides, signal)
      const [unstagedResult, stagedResult] = await Promise.all([
        runGit(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--numstat', '-z'], limits, overrides),
        runGit(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--cached', '--numstat', '-z'], limits, overrides),
      ])
      signal?.throwIfAborted()
      requireProcessSuccess('Git unstaged statistics', unstagedResult)
      requireProcessSuccess('Git staged statistics', stagedResult)
      return parseStatus(statusResult.stdout, parseNumstat(stagedResult.stdout), parseNumstat(unstagedResult.stdout))
    } catch (error) {
      signal?.throwIfAborted()
      const message = errorMessage(error).slice(0, GIT_ERROR_LIMIT)
      // Only a genuine "not a repository" detection may claim there is no repo.
      // Every other failure (authorization, filter guard, timeout, output limit)
      // reports a repo whose status could not be read.
      if (isNotARepositoryFailure(error)) return { isRepo: false, files: [], error: message || 'Not a Git repository' }
      return { isRepo: true, files: [], error: message || 'Git status failed' }
    }
  }

  async diff(cwdValue: unknown, pathValue?: unknown, stagedValue?: unknown): Promise<GitDiff> {
    const path = pathValue === undefined ? undefined : requireGitPath(pathValue)
    if (stagedValue !== undefined && typeof stagedValue !== 'boolean') throw new TypeError('staged must be a boolean')
    const staged = stagedValue === true
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=all']
    if (staged) args.push('--cached')
    if (path) args.push('--', path)
    const { cwd, overrides } = await this.withRepositoryGuards(cwdValue, path ? [path] : undefined)
    if (!path) {
      const statusResult = await runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=all', '-z'], { timeoutMs: 15_000, maxBytes: GIT_STATUS_OUTPUT_LIMIT }, overrides)
      requireProcessSuccess('Git status', statusResult)
      await rejectFilteredPaths(cwd, [...changedPathStatesFromStatus(statusResult.stdout).keys()], overrides)
    }
    return this.readDiff(cwd, args, overrides, path, staged)
  }

  private async readDiff(cwd: string, args: string[], overrides: readonly string[], path: string | undefined, staged: boolean): Promise<GitDiff> {
    const result = await runGit(cwd, args, { timeoutMs: 30_000, maxBytes: GIT_DIFF_OUTPUT_LIMIT }, overrides)
    if (result.outputExceeded) {
      const error = `Diff output exceeded ${GIT_DIFF_OUTPUT_LIMIT / (1024 * 1024)} MiB and was not displayed.`
      return { path, staged, text: `[AncoderWork: ${error}]`, truncated: true, error }
    }
    requireProcessSuccess('Git diff', result)
    const capped = capDiffLines(result.stdout)
    const error = capped.truncated ? `Diff exceeded ${GIT_DIFF_LINE_LIMIT.toLocaleString('en-US')} lines and was truncated.` : undefined
    return { path, staged, text: capped.text, truncated: capped.truncated, error }
  }

  async stage(cwd: unknown, paths: unknown): Promise<boolean> {
    return this.mutate(cwd, paths, ['add'])
  }

  async unstage(cwdValue: unknown, pathsValue: unknown): Promise<boolean> {
    const paths = this.validPaths(pathsValue)
    const { cwd, overrides } = await this.withRepositoryGuards(cwdValue)
    const head = await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'], { timeoutMs: 5_000, maxBytes: 64 * 1024 }, overrides)
    if (head.timedOut || head.outputExceeded || (head.code !== 0 && head.code !== 1)) requireProcessSuccess('Git HEAD inspection', head)
    const args = head.code === 0
      ? ['restore', '--staged', '--', ...paths]
      : ['rm', '--cached', '--ignore-unmatch', '-r', '-f', '--', ...paths]
    const result = await runGit(cwd, args, { timeoutMs: 30_000, maxBytes: 1024 * 1024 }, overrides)
    requireProcessSuccess('Git unstage', result)
    return true
  }

  async restore(cwdValue: unknown, pathsValue: unknown): Promise<boolean> {
    const paths = this.validPaths(pathsValue)
    const { cwd, overrides } = await this.withRepositoryGuards(cwdValue, paths)
    const statusResult = await runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=all', '-z'], { timeoutMs: 15_000, maxBytes: GIT_STATUS_OUTPUT_LIMIT }, overrides)
    requireProcessSuccess('Git status', statusResult)
    const states = changedPathStatesFromStatus(statusResult.stdout)
    const selectedStates = paths.map((path) => states.get(path))
    if (selectedStates.some((state) => !state)) throw new Error('Git restore refused because the selected path has no pending changes')
    const restorePaths = [...new Set(selectedStates.flatMap((state) => state!.restorePaths))]
    await rejectFilteredPaths(cwd, restorePaths, overrides)
    const untracked = restorePaths.filter((path) => states.get(path)?.untracked === true)
    const tracked = restorePaths.filter((path) => !untracked.includes(path))
    const head = await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'], { timeoutMs: 5_000, maxBytes: 64 * 1024 }, overrides)
    if (head.code !== 0 && head.code !== 1) requireProcessSuccess('Git HEAD inspection', head)
    if (head.code === 0) {
      if (tracked.length) {
        const result = await runGit(cwd, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...tracked], { timeoutMs: 30_000, maxBytes: 1024 * 1024 }, overrides)
        requireProcessSuccess('Git restore', result)
      }
    } else if (tracked.length) {
      const result = await runGit(cwd, ['rm', '--cached', '--ignore-unmatch', '-r', '-f', '--', ...tracked], { timeoutMs: 30_000, maxBytes: 1024 * 1024 }, overrides)
      requireProcessSuccess('Git restore', result)
    }
    const pathsToClean = head.code === 0 ? untracked : restorePaths
    if (pathsToClean.length) {
      const result = await runGit(cwd, ['clean', '-f', '--', ...pathsToClean], { timeoutMs: 30_000, maxBytes: 1024 * 1024 }, overrides)
      requireProcessSuccess('Git clean', result)
    }
    return true
  }

  /**
   * Commits the index, or — when `pathsValue` is given — only those paths
   * (`git commit --only`), leaving every other staged entry untouched. The
   * unattended night-task committer uses the path form so a user's own staged
   * work in the same checkout never rides along in a task commit.
   */
  async commit(cwdValue: unknown, messageValue: unknown, pathsValue?: unknown): Promise<ProcessOutcome> {
    const message = requireString(messageValue, 'commit message', { min: 1, max: 20_000, trim: true })
    const paths = pathsValue === undefined ? undefined : this.validPaths(pathsValue)
    // No rejectFilteredPaths here on purpose: commit records already-staged
    // index content and never runs clean/smudge filters — the mutations that
    // feed the index (stage/restore/unstage) are the filter-guarded surface.
    const context = await this.withRepositoryGuards(cwdValue)
    const overrides = [...context.overrides, ...await commitIdentityOverrides(context.cwd, context.config)]
    const args = ['commit', '--no-verify', '--no-gpg-sign', '--no-status', '-m', message]
    if (paths) args.push('--only', '--', ...paths)
    const result = await runGit(context.cwd, args, { timeoutMs: 2 * 60_000, maxBytes: 64 * 1024 }, overrides)
    if (result.outputExceeded) return { ok: false, reason: 'overflow', output: 'Git commit output exceeded the safety limit; the commit result is unknown. Refresh status before retrying.' }
    if (result.timedOut) return { ok: false, reason: 'timeout', output: 'Git commit timed out; the commit result is unknown. Refresh status before retrying.' }
    const output = stripAnsi(`${result.stdout}${result.stderr}`).trim()
    if (result.code !== 0) return { ok: false, reason: 'exit', output: output || processError('Git commit', result).message }
    return { ok: true, output: output || 'Commit created.' }
  }

  /**
   * Adds a pattern to the repository's local exclude file (`info/exclude`),
   * which Git never commits, so task bookkeeping in a user's checkout stays
   * out of their own `git add -A`.
   */
  async excludeLocally(cwdValue: unknown, pattern: string): Promise<void> {
    if (!/^[\w.-]+\/?$/.test(pattern)) throw new TypeError('Invalid exclude pattern')
    const { cwd } = await this.withRepositoryGuards(cwdValue)
    const result = await runGit(cwd, ['rev-parse', '--git-path', 'info/exclude'], { timeoutMs: 5_000, maxBytes: 64 * 1024 })
    requireProcessSuccess('Git exclude path inspection', result)
    const path = resolve(cwd, result.stdout.trim())
    let text = ''
    try { text = await readFile(path, 'utf8') } catch { /* created below */ }
    if (text.split(/\r?\n/).some((line) => line.trim() === pattern)) return
    await mkdir(dirname(path), { recursive: true })
    await appendFile(path, `${text && !text.endsWith('\n') ? '\n' : ''}${pattern}\n`, 'utf8')
  }

  /** True when `ancestorValue` is reachable from `descendantValue` (a fast-forward, never a rewrite). */
  async isAncestor(cwdValue: unknown, ancestorValue: unknown, descendantValue: unknown): Promise<boolean> {
    const ancestor = GitService.requireCommitish(ancestorValue, 'ancestor')
    const descendant = GitService.requireCommitish(descendantValue, 'descendant')
    const { cwd } = await this.withRepositoryGuards(cwdValue)
    const result = await runGit(cwd, ['merge-base', '--is-ancestor', ancestor, descendant], { timeoutMs: 10_000, maxBytes: 64 * 1024 })
    if (result.code === 1 && !result.timedOut && !result.outputExceeded) return false
    requireProcessSuccess('Git ancestry check', result)
    return true
  }

  /**
   * Pushes a local branch to its upstream (or to `origin`/the only remote
   * under the same branch name). Never forces: a diverged remote is reported
   * as a rejection and the commits simply stay local. This is the only Git
   * call that authenticates as the user, so it alone uses the user's Git
   * configuration and SSH agent; prompts stay disabled and hooks stay off.
   */
  async pushBranch(cwdValue: unknown, branchValue: unknown): Promise<GitPushOutcome> {
    const branch = requireString(branchValue, 'branch', { min: 1, max: 255, trim: true })
    const { cwd, config } = await this.withRepositoryGuards(cwdValue)
    const check = await runGit(cwd, ['check-ref-format', '--branch', branch], { timeoutMs: 5_000, maxBytes: 64 * 1024 })
    if (check.code !== 0 || check.timedOut || branch.startsWith('-')) throw new TypeError('Invalid branch name')
    const target = pushTarget(config, branch)
    if (!target) return { ok: false, reason: 'no-remote', output: 'No Git remote is configured for this branch; the commits stay local.' }
    const result = await runProcess('git', hardenedGitArgs(['push', '--no-verify', '--porcelain', target.remote, `refs/heads/${branch}:${target.ref}`]), {
      cwd,
      timeoutMs: 2 * 60_000,
      maxBytes: 256 * 1024,
      env: userGitPushEnvironment(),
    })
    const output = stripAnsi(`${result.stdout}\n${result.stderr}`).trim().slice(-GIT_ERROR_LIMIT)
    const destination = `${target.remote} ${target.ref.replace(/^refs\/heads\//, '')}`
    if (result.timedOut) return { ok: false, reason: 'timeout', output: `Git push to ${destination} timed out; the commits stay local.`, remote: target.remote, ref: target.ref }
    if (result.outputExceeded) return { ok: false, reason: 'error', output: `Git push to ${destination} produced too much output; its result is unknown.`, remote: target.remote, ref: target.ref }
    if (result.code !== 0) {
      const rejected = /\[rejected\]|non-fast-forward|fetch first|\[remote rejected\]/i.test(output)
      return { ok: false, reason: rejected ? 'rejected' : 'error', output: output || `Git push to ${destination} failed (exit ${result.code})`, remote: target.remote, ref: target.ref }
    }
    return { ok: true, output: output || `Pushed to ${destination}.`, remote: target.remote, ref: target.ref }
  }

  private async repositoryCwd(value: string, options?: GitStatusOptions): Promise<string> {
    const signal = options?.signal
    signal?.throwIfAborted()
    const cwd = await this.authorizeCwd(value)
    const result = await runGit(cwd, ['rev-parse', '--show-toplevel'], { signal, timeoutMs: 5_000, maxBytes: 64 * 1024 })
    requireProcessSuccess('Git repository root inspection', result)
    const repositoryRoot = result.stdout.replace(/\r?\n$/, '')
    if (!repositoryRoot) throw new Error('Git repository root inspection returned no path')
    if (!options?.requireProjectRoot) return this.authorizeCwd(repositoryRoot)

    const project = await realpath(cwd)
    if (project !== await realpath(repositoryRoot)) throw new Error('Project root is not a Git repository root')
    const authorizedRoot = await this.authorizeCwd(repositoryRoot)
    if (project !== await realpath(authorizedRoot)) throw new Error('Authorized Git root differs from the project root')
    return authorizedRoot
  }

  private validPaths(value: unknown): string[] {
    if (!Array.isArray(value) || value.length < 1 || value.length > 500) throw new TypeError('paths must be a non-empty array of at most 500 paths')
    return value.map((path, index) => requireGitPath(path, `paths[${index}]`))
  }

  private async mutate(cwdValue: unknown, pathsValue: unknown, command: string[]): Promise<boolean> {
    const paths = this.validPaths(pathsValue)
    const { cwd, overrides } = await this.withRepositoryGuards(cwdValue, paths)
    const result = await runGit(cwd, [...command, '--', ...paths], { timeoutMs: 30_000, maxBytes: 1024 * 1024 }, overrides)
    requireProcessSuccess(`Git ${command[0]}`, result)
    return true
  }
}
