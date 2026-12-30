import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const run = promisify(execFile)

export function inBot() {
  return Object.keys(process.env).some((key) => /^AIO_BOT_/i.test(key))
}

function endpoint(url) {
  const match = typeof url === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(url)
  if (!match || Number(match[1]) > 65535) throw new Error('Invalid AIO loopback URL')
  return url
}

// A fresh direct socket avoids environment proxies, redirects and automatic replays.
function requestJson({ url, token }, path, method = 'GET', body, timeout = 10000, onHeaders) {
  const headers = {}
  if (token) headers.authorization = `Bearer ${token}`
  if (body) headers['content-type'] = 'application/json'
  return new Promise((resolve, reject) => {
    const req = request(endpoint(url) + path, { method, headers, agent: false }, (res) => {
      if (res.statusCode === 401) {
        res.resume()
        reject(new StaleSession('AIO authorization failed (HTTP 401)'))
        return
      }
      const chunks = []
      let size = 0
      res.on('error', reject)
      res.on('data', (chunk) => {
        size += chunk.length
        if (size > 64 * 1024 * 1024) res.destroy(new Error('AIO response too large'))
        else chunks.push(chunk)
      })
      res.on('end', () => {
        let result
        try {
          result = JSON.parse(Buffer.concat(chunks).toString())
        } catch {
          reject(new Error(`Invalid AIO JSON response (HTTP ${res.statusCode})`))
          return
        }
        if (
          res.statusCode < 200 ||
          res.statusCode >= 300 ||
          (path === '/v1/pair/confirm' && res.statusCode !== 200)
        ) {
          const detail =
            path !== '/v1/pair' && typeof result?.error === 'string'
              ? result.error.replaceAll(token, '[redacted]')
              : 'AIO request failed'
          const error = new Error(`${detail} (HTTP ${res.statusCode})`)
          error.status = res.statusCode
          reject(error)
        } else {
          onHeaders?.(res.headers)
          resolve(result)
        }
      })
    })
    req.on('error', reject)
    if (timeout) req.setTimeout(timeout, () => req.destroy(Object.assign(new Error('AIO request timed out'), { code: 'ETIMEDOUT' })))
    req.end(body && JSON.stringify(body))
  })
}

const directory = join(homedir(), '.aio')
const credentials = join(directory, 'credentials-v1.json')
const candidate = `${credentials}.pending`

async function readJson(file) {
  const text = await readFile(file, 'utf8')
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('Invalid AIO configuration')
  }
}

async function discover() {
  const data = await readJson(join(directory, 'control-v1.json'))
  if (!data || Object.keys(data).length !== 1) throw new Error('Invalid AIO discovery file')
  return endpoint(data.url)
}

// Node's mode bits cannot restrict Windows ACLs. Protect the empty file before writing.
function windowsAcl(file, initialize) {
  const script = `
    $ErrorActionPreference = 'Stop'
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $path = $env:AIO_PRIVATE_FILE
    if ($env:AIO_INITIALIZE -eq 'yes') {
      $acl = New-Object System.Security.AccessControl.FileSecurity
      $acl.SetOwner($sid)
      $acl.SetAccessRuleProtection($true, $false)
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
      Set-Acl -LiteralPath $path -AclObject $acl
    }
    $acl = Get-Acl -LiteralPath $path
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid -or !$acl.AreAccessRulesProtected) { exit 1 }
    $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    if ($rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or $rules[0].AccessControlType -ne 'Allow') { exit 1 }
  `
  return run(
    join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      windowsHide: true,
      env: {
        ...process.env,
        AIO_PRIVATE_FILE: file,
        AIO_INITIALIZE: initialize ? 'yes' : 'no',
      },
    },
  )
}

class StaleSession extends Error {}
class IdentityError extends Error {}

function validate({ token, expiresAt, projectId }) {
  if (
    typeof token !== 'string' ||
    !/^[!-~]+$/.test(token) ||
    (projectId !== undefined && (typeof projectId !== 'string' || !projectId.trim())) ||
    typeof expiresAt !== 'string' ||
    !/^\d{4}-\d\d-\d\dT/.test(expiresAt) ||
    !Number.isFinite(Date.parse(expiresAt))
  ) {
    throw new Error('Invalid AIO credentials')
  }
  if (Date.parse(expiresAt) <= Date.now()) throw new StaleSession('Expired AIO credentials')
}

// SQLite holds OS file locks until close or process exit. Never unlink this file.
// Poll asynchronously so another client in this process can finish its transaction.
async function locked(action) {
  await lstat(directory)
  const lock = new DatabaseSync(`${credentials}.sqlite`, { timeout: 0 })
  const deadline = Date.now() + 15000
  try {
    for (;;) {
      try {
        lock.exec('BEGIN EXCLUSIVE')
        break
      } catch (error) {
        if (error.errcode !== 5) throw error // SQLITE_BUSY
        if (Date.now() >= deadline) throw new Error('AIO credential lock busy')
        await delay(40)
      }
    }
    return await action()
  } finally {
    lock.close()
  }
}

function same(a, b) {
  return (
    a.url === b.url &&
    a.token === b.token &&
    a.expiresAt === b.expiresAt &&
    a.projectId === b.projectId
  )
}

async function readCredentials(file = credentials) {
  const info = await lstat(file)
  if (!info.isFile()) throw new Error('Invalid AIO credential file')
  if (process.platform === 'win32') await windowsAcl(file, false)
  else if (info.uid !== process.getuid() || info.mode & 0o077)
    throw new Error('Unsafe AIO credential permissions')
  return readJson(file)
}

// The server may have transferred history before the response was lost.
// Only confirmation can be replayed. Keep both files on an uncertain outcome.
async function confirmPair(auth) {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await requestJson(auth, '/v1/pair/confirm', 'POST')
      if (result?.confirmed !== true) throw new Error('Invalid AIO confirmation')
      break
    } catch (error) {
      if (error instanceof StaleSession || (error.status >= 400 && error.status < 500)) {
        await rm(candidate)
        throw error
      }
      if (attempt) throw error
    }
  }
  await rename(candidate, credentials)
}

async function recoverPair(checkIdentity) {
  let auth
  try {
    auth = await readCredentials(candidate)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  try {
    checkIdentity(auth)
    validate(auth)
    if (auth.url !== (await discover())) throw new StaleSession('AIO URL changed')
    await confirmPair(auth)
  } catch (error) {
    if (!(error instanceof StaleSession) && !(error.status >= 400 && error.status < 500))
      throw error
    await rm(candidate, { force: true })
  }
}

async function removeCurrent(auth) {
  await locked(async () => {
    try {
      if (same(auth, await readCredentials())) await rm(credentials)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  })
}

export async function call(auth, ...args) {
  try {
    return await requestJson(auth, ...args)
  } catch (error) {
    if (auth.expiresAt && (error instanceof StaleSession || error.code === 'ECONNREFUSED')) {
      await removeCurrent(auth)
      if (!(error instanceof StaleSession))
        throw new StaleSession('AIO desktop offline', { cause: error })
    }
    throw error
  }
}

export function control({ expectedProjectId } = {}) {
  const bot = inBot()
  const mode = bot ? 'bot' : 'desktop'
  const { AIO_BOT_API_URL: url, AIO_BOT_CAPABILITY: token } = process.env
  if (
    expectedProjectId !== undefined &&
    (bot || typeof expectedProjectId !== 'string' || !expectedProjectId.trim())
  )
    throw new IdentityError('Expected project ID requires a non-empty desktop project ID')

  function checkProject(auth) {
    if (expectedProjectId !== undefined && auth.projectId !== expectedProjectId)
      throw new IdentityError('AIO project ID missing or does not match expected project')
  }

  let pinned
  function checkIdentity(auth) {
    if (pinned && !same(pinned, auth))
      throw new IdentityError('AIO credentials changed. Pair again or create a new client.')
    checkProject(auth)
  }

  // Order first use and explicit re-pairing, without blocking on long task waits.
  let pending = Promise.resolve()
  function ordered(action) {
    const result = pending.then(action)
    pending = result.catch(() => {})
    return result
  }

  async function session() {
    if (bot) {
      if (!url || !token) throw new Error('Incomplete AIO Bot session')
      return { url: endpoint(url), token }
    }
    return ordered(() =>
      locked(async () => {
        await recoverPair(checkIdentity)
        const saved = await readCredentials()
        checkIdentity(saved)
        try {
          validate(saved)
          pinned ??= saved
          if (saved.url !== (await discover()))
            throw new StaleSession('AIO URL changed. Pair again.')
        } catch (error) {
          if (error instanceof StaleSession || error.code === 'ENOENT') {
            await rm(credentials)
            if (error.code === 'ENOENT') throw new StaleSession('AIO discovery file missing')
          }
          throw error
        }
        return saved
      }),
    )
  }

  async function connect(code) {
    if (bot) throw new Error('Cannot pair inside an AIO Bot session')
    if (typeof code !== 'string' || !code.trim()) throw new Error('Missing pairing code')
    return locked(() => pair(code))
  }

  async function pair(code) {
    // Resolve an ambiguous transfer before a new one can replace its only credential.
    await recoverPair(checkProject)
    const url = await discover()
    const { token, expiresAt, projectId, pending } = await requestJson(
      { url },
      '/v1/pair',
      'POST',
      {
        code: code.trim(),
        staged: true,
        expectedProjectId,
      },
    )
    if (pending !== undefined && (pending !== true || projectId === undefined))
      throw new Error('Invalid AIO staged pairing response')
    const auth = { url, token, expiresAt, projectId }
    validate(auth)
    checkProject(auth)
    const file = `${credentials}.${randomUUID()}`
    await writeFile(file, '', { flag: 'wx', mode: 0o600 })
    try {
      if (process.platform === 'win32') await windowsAcl(file, true)
      await writeFile(file, JSON.stringify(auth), { flush: true })
      if (url !== (await discover())) throw new StaleSession('AIO URL changed. Pair again.')
      if (pending) {
        await rename(file, candidate)
        await confirmPair(auth)
      } else {
        await rm(candidate, { force: true })
        await rename(file, credentials)
      }
      pinned = auth
    } finally {
      await rm(file, { force: true })
    }
    return { connected: true, mode, expiresAt, projectId }
  }

  return {
    session,
    connect: (code) => ordered(() => connect(code)),
    async status() {
      try {
        const auth = await session()
        await call(auth, '/v1/agents')
        return {
          connected: true,
          mode,
          expiresAt: auth.expiresAt,
          projectId: auth.projectId,
        }
      } catch (error) {
        if (error instanceof IdentityError) throw error
        return { connected: false, mode }
      }
    },
    async disconnect() {
      if (bot) throw new Error('Cannot disconnect inside an AIO Bot session')
      try {
        const auth = await session()
        await call(auth, '/v1/pair', 'DELETE')
        await removeCurrent(auth)
        return { connected: false, mode, remoteRevoked: true }
      } catch (error) {
        if (!(error instanceof StaleSession) && error.code !== 'ENOENT') throw error
        return { connected: false, mode, remoteRevoked: false }
      }
    },
  }
}
