#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { staleDraftReleaseAssets } from './prune-draft-release-assets.mjs'

/**
 * Publishing a release from a laptop is not the same operation as publishing it
 * from a GitHub runner. Runner-to-GitHub traffic is short-path and effectively
 * never drops; a home or office uplink uploading ~500 MB of installers routinely
 * dies mid-POST. `gh` gives up on the first such failure, and `gh release create
 * <tag> <assets...>` has already created the release by then - which is how a
 * published release with zero assets (nothing for users to download) or a
 * half-uploaded draft gets left behind.
 *
 * This module makes the publish step survive that:
 *   - the release is created as a DRAFT, so a failed upload is never visible to
 *     users and never trips the "already published" guard on the next run;
 *   - assets upload one file at a time, each with its own retry budget and
 *     exponential backoff, so one dropped connection costs one file instead of
 *     the whole release;
 *   - every attempt is bounded by a wall-clock budget that doubles on each retry.
 *     `gh` has no write timeout, so a black-holed connection (the send queue
 *     stops draining but the socket is never reset) hangs the upload forever -
 *     worse than failing, because nothing is retried and nothing is reported;
 *   - every attempt is verified against the size GitHub reports, so an upload
 *     that failed after the bytes actually landed is not repeated, and a partial
 *     upload is not mistaken for success;
 *   - an existing draft is resumed in place: assets already present with the
 *     exact size are skipped, so a retry only uploads what is still missing;
 *   - the draft is only flipped to published after every local asset is present
 *     with a matching size.
 */

export const DEFAULT_MAX_ATTEMPTS = 4
export const DEFAULT_RETRY_DELAY_SECONDS = 5
/**
 * Per-attempt upload budget, doubled for every retry of the same asset. 15
 * minutes covers a 145 MiB installer on a ~130 KiB/s uplink; anything slower (or
 * any connection that stops draining) is retried with twice the budget instead
 * of hanging the release forever.
 */
export const DEFAULT_UPLOAD_TIMEOUT_SECONDS = 900
/** Uploads above this size are the ones slow enough to look hung. */
export const LARGE_ASSET_BYTES = 20 * 1024 * 1024
/**
 * Go's HTTP/2 client is what produces the most common transport failure for
 * large asset uploads ("http2: client connection force closed via
 * ClientConn.Close" / "unexpected EOF") when the path to GitHub passes through a
 * proxy or a lossy uplink. Asset uploads are a single large POST, so HTTP/1.1
 * with its own connection per request is both simpler and markedly more stable
 * here. Set ANCODERWORK_GH_KEEP_HTTP2=1 to leave the transport untouched.
 */
export const GH_HTTP1_GODEBUG = 'http2client=0'

export function ghEnvironment(env = process.env) {
  if (env.ANCODERWORK_GH_KEEP_HTTP2 === '1') return { ...env }
  const godedebug = typeof env.GODEBUG === 'string' ? env.GODEBUG.trim() : ''
  if (/(?:^|,)http2client=/.test(godedebug)) return { ...env }
  return { ...env, GODEBUG: godedebug ? `${godedebug},${GH_HTTP1_GODEBUG}` : GH_HTTP1_GODEBUG }
}

/**
 * Shells out to `gh`. Commands whose stdout matters (`release view --json`) are
 * captured; uploads inherit stdout so `gh`'s own progress stays visible on a slow
 * link, while stderr is always captured so a failure can be reported and
 * classified. An upload that exceeds its timeout is killed instead of hanging.
 */
export function createGhRunner(env = ghEnvironment()) {
  return function run(args, options = {}) {
    const result = spawnSync('gh', args, {
      stdio: options.inheritOutput ? ['ignore', 'inherit', 'pipe'] : ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      env,
      // SIGKILL, not the default SIGTERM: a `gh` blocked in a dead socket write
      // must not be able to outlive the timeout while we wait for it to exit.
      ...(options.timeoutMs ? { timeout: options.timeoutMs, killSignal: 'SIGKILL' } : {}),
    })
    const stderr = typeof result.stderr === 'string' ? result.stderr : ''
    const spawnError = /** @type {NodeJS.ErrnoException | undefined} */ (result.error)
    return {
      status: result.status ?? 1,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
      stderr: spawnError ? `${stderr}${stderr ? '\n' : ''}${spawnError.message}` : stderr,
      timedOut: spawnError?.code === 'ETIMEDOUT',
    }
  }
}

export function isMissingRelease(error) {
  return /not found|HTTP 404|could not find release/i.test(error)
}

/** Parses `gh release view --json isDraft,assets`; an empty source means "no such release". */
export function parseReleaseState(source) {
  const text = typeof source === 'string' ? source.trim() : ''
  if (!text) return { exists: false, isDraft: false, assets: [] }
  const value = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('GitHub Release state is not an object')
  if (typeof value.isDraft !== 'boolean') throw new Error('GitHub Release state is missing isDraft')
  if (!Array.isArray(value.assets)) throw new Error('GitHub Release state is missing its asset list')
  const assets = value.assets.map((asset) => {
    if (!asset || typeof asset !== 'object' || Array.isArray(asset)) throw new Error('GitHub Release state contains a non-object asset')
    if (typeof asset.name !== 'string' || !asset.name) throw new Error('GitHub Release state contains an asset without a name')
    return {
      name: asset.name,
      size: typeof asset.size === 'number' && Number.isFinite(asset.size) ? asset.size : undefined,
      state: typeof asset.state === 'string' ? asset.state : undefined,
    }
  })
  return { exists: true, isDraft: value.isDraft, assets }
}

export function readLocalReleaseAssets(directory) {
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  const assets = []
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (!entry.isFile()) throw new Error(`Release asset directory contains a non-file entry: ${path}`)
    const size = statSync(path).size
    if (size === 0) throw new Error(`Release asset is empty: ${path}`)
    assets.push({ name: entry.name, path, size })
  }
  if (!assets.length) throw new Error(`Release asset directory is empty: ${directory}`)
  return assets
}

function assetProblem(localAsset, remoteAsset) {
  if (!remoteAsset) return 'missing from the release'
  if (remoteAsset.size !== localAsset.size) return `GitHub reports ${remoteAsset.size ?? 'an unknown'} bytes, local file has ${localAsset.size}`
  if (remoteAsset.state !== undefined && remoteAsset.state !== 'uploaded') return `upload state is ${remoteAsset.state}`
  return undefined
}

/** Splits the local assets into "already on the release" and "still to upload". */
export function planAssetUploads(localAssets, remoteAssets) {
  const remote = new Map(remoteAssets.map((asset) => [asset.name, asset]))
  const uploads = []
  const current = []
  for (const asset of localAssets) {
    const problem = assetProblem(asset, remote.get(asset.name))
    if (problem) uploads.push({ ...asset, reason: problem })
    else current.push(asset)
  }
  return { uploads, current }
}

/** Fails unless every local asset is present on the release with the exact size. */
export function assertReleaseAssetsComplete(localAssets, remoteAssets) {
  const remote = new Map(remoteAssets.map((asset) => [asset.name, asset]))
  const problems = localAssets.map((asset) => [asset.name, assetProblem(asset, remote.get(asset.name))]).filter(([, problem]) => problem)
  if (problems.length) throw new Error(`GitHub Release assets are incomplete: ${problems.map(([name, problem]) => `${name} (${problem})`).join('; ')}`)
  return localAssets.length
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return 'unknown size'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`
}

export function retryDelaySeconds(attempt, base = DEFAULT_RETRY_DELAY_SECONDS) {
  return base * 2 ** (attempt - 1)
}

/** The published name of a release, derived from its tag, when no title is given. */
export function defaultReleaseTitle(tag) {
  return `AncoderWork ${tag.replace(/^v/, '')}`
}

export function validateTag(tag) {
  if (typeof tag !== 'string' || !tag || tag.trim() !== tag || /[\0\r\n\s]/.test(tag)) throw new Error(`Release tag is not a single non-empty token: ${JSON.stringify(tag)}`)
  return tag
}

export async function publishGitHubRelease(options) {
  const {
    tag: rawTag,
    assetsDirectory,
    repo,
    title,
    notes,
    notesFile,
    allowPublished = false,
    dryRun = false,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    baseRetryDelaySeconds = DEFAULT_RETRY_DELAY_SECONDS,
    uploadTimeoutSeconds = DEFAULT_UPLOAD_TIMEOUT_SECONDS,
    env = process.env,
    sleep = delay,
    log = console.log,
  } = options
  const tag = validateTag(rawTag)
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error(`maxAttempts must be a positive integer: ${maxAttempts}`)
  if (!Number.isFinite(baseRetryDelaySeconds) || baseRetryDelaySeconds < 0) throw new Error(`baseRetryDelaySeconds must not be negative: ${baseRetryDelaySeconds}`)
  if (!Number.isFinite(uploadTimeoutSeconds) || uploadTimeoutSeconds < 0) throw new Error(`uploadTimeoutSeconds must not be negative: ${uploadTimeoutSeconds}`)
  if (notes !== undefined && notesFile !== undefined) throw new Error('Provide either notes or notesFile, not both')
  const run = options.run ?? createGhRunner(ghEnvironment(env))
  const repoArgs = repo ? ['--repo', repo] : []
  const notesText = notesFile === undefined ? notes : readFileSync(resolve(notesFile), 'utf8')
  const releaseTitle = title ?? defaultReleaseTitle(tag)

  const localAssets = readLocalReleaseAssets(resolve(assetsDirectory))

  const readState = () => {
    const result = run(['release', 'view', tag, '--json', 'isDraft,assets', ...repoArgs])
    if (result.status === 0) return parseReleaseState(result.stdout)
    // A missing release is a normal starting point. Anything else (auth, network,
    // API outage) must fail loudly: treating it as "no release yet" would create a
    // duplicate or publish over a release we could not read.
    if (isMissingRelease(`${result.stdout}\n${result.stderr}`)) return { exists: false, isDraft: false, assets: [] }
    throw new Error(`Reading GitHub Release ${tag} failed: ${result.stderr.trim() || `gh exited with ${result.status}`}`)
  }

  const describePlan = (assets) => {
    for (const asset of assets) log(`  - ${asset.name} (${formatBytes(asset.size)}) — ${asset.reason ?? 'already uploaded'}`)
  }

  const state = readState()
  if (state.exists && !state.isDraft && !allowPublished) {
    const message = `GitHub Release ${tag} is already published and will not be replaced`
    if (!dryRun) throw new Error(message)
    log(`! ${message}`)
  }

  const initialPlan = planAssetUploads(localAssets, state.assets)
  if (dryRun) {
    log(
      `${state.exists ? (state.isDraft ? 'Draft release' : 'Published release') : 'No release'} ${tag}: ${initialPlan.uploads.length} asset(s) to upload, ${initialPlan.current.length} already present.`,
    )
    describePlan(initialPlan.uploads)
    return { tag, url: undefined, uploaded: [], skipped: initialPlan.current.map((asset) => asset.name), published: false, dryRun: true }
  }

  let releaseState = state
  if (!state.exists) {
    log(`Creating draft release ${tag} (published only after every asset is verified)`)
    const result = run(['release', 'create', tag, '--draft', '--verify-tag', '--title', releaseTitle, ...(notesText === undefined ? [] : ['--notes', notesText]), ...repoArgs])
    if (result.status !== 0) throw new Error(`Creating draft release ${tag} failed: ${result.stderr.trim() || `gh exited with ${result.status}`}`)
    releaseState = { exists: true, isDraft: true, assets: [] }
  } else if (state.isDraft) {
    log(`Resuming draft release ${tag}`)
    // Re-apply the title/notes so a resumed draft carries this run's text instead
    // of whatever an interrupted earlier run happened to write.
    const result = run(['release', 'edit', tag, '--title', releaseTitle, ...(notesText === undefined ? [] : ['--notes', notesText]), ...repoArgs])
    if (result.status !== 0) throw new Error(`Updating draft release ${tag} failed: ${result.stderr.trim() || `gh exited with ${result.status}`}`)
  }

  const skipped = planAssetUploads(localAssets, releaseState.assets).current.map((asset) => asset.name)
  for (const name of skipped) log(`  ✓ ${name} already uploaded, skipping`)

  const uploaded = []
  for (const asset of initialPlan.uploads) {
    for (let attempt = 1; ; attempt += 1) {
      // `gh` sets no write timeout of its own, so a connection that stops draining
      // is not an error it will ever report: it just never returns. Each attempt
      // therefore gets its own budget, doubled on retry, so a slow-but-working
      // uplink eventually gets a window long enough while a dead one is abandoned.
      const attemptTimeoutSeconds = uploadTimeoutSeconds > 0 ? uploadTimeoutSeconds * 2 ** (attempt - 1) : 0
      log(`Uploading ${asset.name} (${formatBytes(asset.size)}) — attempt ${attempt}/${maxAttempts} (${asset.reason})`)
      if (attempt === 1 && uploadTimeoutSeconds > 0 && asset.size > LARGE_ASSET_BYTES) {
        log(`  (no live progress: gh's output is captured to report the exact transport error, so a large file can sit here for minutes)`)
      }
      const result = run(['release', 'upload', tag, asset.path, '--clobber', ...repoArgs], {
        inheritOutput: true,
        ...(attemptTimeoutSeconds ? { timeoutMs: attemptTimeoutSeconds * 1000 } : {}),
      })
      // The upload is verified against GitHub's own asset listing rather than the
      // exit code alone: a connection that drops after the bytes landed reports a
      // failure while the asset is in fact complete, and a connection that drops
      // mid-POST can leave a partial asset (state "starter") that must be redone.
      let problem
      try {
        problem = assetProblem(
          asset,
          readState().assets.find((remote) => remote.name === asset.name),
        )
      } catch (error) {
        problem = `could not verify the upload: ${error instanceof Error ? error.message : String(error)}`
      }
      if (!problem) {
        if (result.status !== 0) log(`  ✓ ${asset.name} (gh reported a transport error, but GitHub has the complete asset)`)
        else log(`  ✓ ${asset.name}`)
        uploaded.push(asset.name)
        break
      }
      const detail = result.timedOut ? `the attempt exceeded its ${attemptTimeoutSeconds}s budget (stalled or too slow) and was killed` : result.stderr.trim() || `gh exited with ${result.status}`
      if (attempt >= maxAttempts) {
        throw new Error(
          `Uploading ${asset.name} failed after ${maxAttempts} attempts: ${detail}${problem ? ` (${problem})` : ''}` +
            (result.timedOut ? ` — if this uplink is genuinely slower than ${formatBytes(asset.size)} per ${attemptTimeoutSeconds}s, raise --upload-timeout (currently ${uploadTimeoutSeconds}s)` : ''),
        )
      }
      const wait = retryDelaySeconds(attempt, baseRetryDelaySeconds)
      log(`  ✗ ${asset.name}: ${detail}${problem ? ` (${problem})` : ''} — retrying in ${wait}s with a ${attemptTimeoutSeconds * 2}s budget`)
      await sleep(wait * 1000)
    }
  }

  const finalState = readState()
  assertReleaseAssetsComplete(localAssets, finalState.assets)

  // `gh release upload --clobber` replaces same-named assets but never removes an
  // asset a previous run left under a different name, and SHA256SUMS.txt would
  // then cover only part of what users can download.
  const stale = staleDraftReleaseAssets(
    finalState.assets.map((asset) => asset.name),
    localAssets.map((asset) => asset.name),
  )
  for (const name of stale) {
    log(`Deleting stale asset ${name} left behind by an earlier run`)
    const result = run(['release', 'delete-asset', tag, name, '--yes', ...repoArgs])
    if (result.status !== 0) throw new Error(`Deleting stale asset ${name} failed: ${result.stderr.trim() || `gh exited with ${result.status}`}`)
  }

  let published = false
  if (finalState.isDraft) {
    log(`Publishing ${tag} (${localAssets.length} assets verified)`)
    const result = run(['release', 'edit', tag, '--verify-tag', '--draft=false', '--latest', ...repoArgs])
    if (result.status !== 0) {
      // The assets are all in place and the draft is intact, so a retry resumes
      // here instead of re-uploading half a gigabyte.
      throw new Error(`Publishing release ${tag} failed: ${result.stderr.trim() || `gh exited with ${result.status}`}`)
    }
    published = true
  }

  const urlResult = run(['release', 'view', tag, '--json', 'url', ...repoArgs])
  const url = urlResult.status === 0 ? parseReleaseUrl(urlResult.stdout) : undefined
  return { tag, url, uploaded, skipped, published }
}

export function parseReleaseUrl(source) {
  try {
    const value = JSON.parse(source)
    return typeof value?.url === 'string' && value.url ? value.url : undefined
  } catch {
    return undefined
  }
}

/**
 * A DNS-injecting router or proxy hands out fake addresses for github.com
 * hostnames (28.0.0.0/8 and 198.18.0.0/15 are the ranges Clash/Surge-style
 * Fake-IP modes allocate from). Those addresses answer small requests normally
 * and then stall a large POST without ever resetting the connection, which is
 * indistinguishable from "GitHub is broken" until you look at the resolved
 * address: one such network stalled a 112 MiB upload for 30 minutes with a
 * frozen 2 MB send queue, while the same POST to the DoH-resolved address ran at
 * ~1.2 MB/s. More retries cannot fix that - a direct route or a working proxy can.
 */
export const FAKE_IP_PATTERNS = [/^28\./, /^198\.1[89]\./, /^0\./, /^127\./, /^10\./, /^192\.168\./, /^172\.(?:1[6-9]|2\d|3[01])\./]

export function isFakeUploadAddress(address) {
  if (typeof address !== 'string') return false
  const normalized = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
  return FAKE_IP_PATTERNS.some((pattern) => pattern.test(normalized))
}

/** Reports the address uploads will actually go to, and flags a fake-IP one. */
export async function describeUploadEndpoint(lookup) {
  const resolve = lookup ?? (await import('node:dns')).lookup
  const address = await new Promise((resolveAddress) => {
    resolve('uploads.github.com', (error, resolved) => resolveAddress(error ? undefined : resolved))
  })
  if (!address) return undefined
  return {
    address,
    warning: isFakeUploadAddress(address) ? `uploads.github.com resolves to ${address} in a fake-IP range used by DNS-injecting proxies; large uploads through it can stall forever` : undefined,
  }
}

export function invokedAsScript() {
  if (!process.argv[1]) return true
  return import.meta.url === pathToFileURL(resolve(process.argv[1])).href
}

function option(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

if (invokedAsScript()) {
  try {
    const tag = option('--tag')
    const assetsDirectory = option('--assets')
    if (!tag || !assetsDirectory) throw new Error('Provide --tag and --assets <directory>')
    const maxAttempts = option('--max-attempts')
    const baseRetryDelay = option('--retry-delay')
    const uploadTimeout = option('--upload-timeout') ?? process.env.ANCODERWORK_GH_UPLOAD_TIMEOUT
    const endpoint = await describeUploadEndpoint()
    if (endpoint) console.log(`Upload endpoint: uploads.github.com -> ${endpoint.address}${endpoint.warning ? `\n! ${endpoint.warning}` : ''}`)
    const result = await publishGitHubRelease({
      tag,
      assetsDirectory: resolve(assetsDirectory),
      repo: option('--repo'),
      title: option('--title'),
      notes: option('--notes'),
      notesFile: option('--notes-file'),
      allowPublished: process.argv.includes('--allow-published'),
      dryRun: process.argv.includes('--dry-run'),
      ...(maxAttempts === undefined ? {} : { maxAttempts: Number(maxAttempts) }),
      ...(baseRetryDelay === undefined ? {} : { baseRetryDelaySeconds: Number(baseRetryDelay) }),
      ...(uploadTimeout === undefined ? {} : { uploadTimeoutSeconds: Number(uploadTimeout) }),
    })
    if (result.dryRun) console.log(`Dry run: ${result.tag} was not modified.`)
    else console.log(`${result.published ? 'Published' : 'Updated'} ${result.tag}: ${result.uploaded.length} uploaded, ${result.skipped.length} already present.${result.url ? ` ${result.url}` : ''}`)
  } catch (error) {
    console.error(`GitHub Release publishing failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
