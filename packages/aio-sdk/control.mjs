import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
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
function requestJson({ url, token }, path, method = 'GET', body, timeout = 10000) {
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
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const detail =
            path !== '/v1/pair' && typeof result?.error === 'string'
              ? result.error.replaceAll(token, '[redacted]')
              : 'AIO request failed'
          reject(new Error(`${detail} (HTTP ${res.statusCode})`))
        } else resolve(result)
      })
    })
    req.on('error', reject)
    if (timeout) req.setTimeout(timeout, () => req.destroy(new Error('AIO request timed out')))
    req.end(body && JSON.stringify(body))
  })
}

const directory = join(homedir(), '.aio')
const credentials = join(directory, 'credentials-v1.json')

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

// All SDK processes serialize publication and compare-and-remove. Never steal a
// lock on age alone: a suspended owner may still be about to unlink the file.
async function locked(action) {
  const lock = `${credentials}.lock`
  const deadline = Date.now() + 15000
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 })
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (Date.now() >= deadline) throw new Error('AIO credential lock busy')
      await delay(40)
    }
  }
  try {
    return await action()
  } finally {
    await rmdir(lock)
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

async function readCredentials() {
  const info = await lstat(credentials)
  if (!info.isFile()) throw new Error('Invalid AIO credential file')
  if (process.platform === 'win32') await windowsAcl(credentials, false)
  else if (info.uid !== process.getuid() || info.mode & 0o077)
    throw new Error('Unsafe AIO credential permissions')
  return readJson(credentials)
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
        const saved = await readCredentials()
        if (pinned && !same(pinned, saved))
          throw new IdentityError('AIO credentials changed. Pair again or create a new client.')
        checkProject(saved)
        try {
          validate(saved)
          pinned ??= saved
          if (saved.url !== (await discover())) throw new Error('AIO URL changed. Pair again.')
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
    const url = await discover()
    const { token, expiresAt, projectId } = await requestJson({ url }, '/v1/pair', 'POST', {
      code: code.trim(),
    })
    const auth = { url, token, expiresAt, projectId }
    validate(auth)
    checkProject(auth)
    const file = `${credentials}.${randomUUID()}`
    await writeFile(file, '', { flag: 'wx', mode: 0o600 })
    try {
      if (process.platform === 'win32') await windowsAcl(file, true)
      await writeFile(file, JSON.stringify(auth))
      await locked(async () => {
        await rename(file, credentials)
        pinned = auth
      })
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
