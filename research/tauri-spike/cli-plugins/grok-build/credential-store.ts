import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface GrokBuildCredentials {
  apiKey: string
  email?: string
  apiKeyExpiresAtMs?: number
  userId?: number
}

const dpapi = (protect: boolean, data: string): Promise<string> => {
  const action = protect ? 'Protect' : 'Unprotect'
  const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security
    $inputBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $outputBytes = [Security.Cryptography.ProtectedData]::${action}($inputBytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Console]::Out.Write([Convert]::ToBase64String($outputBytes))`
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((resolve, reject) => {
    const child = execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 15_000, maxBuffer: 32 * 1024,
    }, (error, stdout) => {
      if (error || !/^[a-z0-9+/]+={0,2}$/i.test(stdout)) reject(new Error('Windows could not access the Grok Build credential store.'))
      else resolve(stdout)
    })
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(data)
  })
}

export class GrokBuildCredentialStore {
  readonly file: string

  constructor(private readonly directory: string) {
    this.file = join(directory, 'grok-build-credentials.dpapi')
  }

  async load(): Promise<GrokBuildCredentials | undefined> {
    let ciphertext: string
    try { ciphertext = await readFile(this.file, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    if (process.platform !== 'win32') throw new Error('Grok Build credential storage requires Windows.')
    const clear = await dpapi(false, ciphertext)
    const value: unknown = JSON.parse(Buffer.from(clear, 'base64').toString())
    if (!value || typeof value !== 'object' || !('apiKey' in value) || typeof value.apiKey !== 'string' || !value.apiKey) {
      throw new Error('The Grok Build credential store is invalid.')
    }
    const email = 'email' in value && typeof value.email === 'string' ? value.email : undefined
    const expires = 'apiKeyExpiresAtMs' in value && typeof value.apiKeyExpiresAtMs === 'number' && Number.isFinite(value.apiKeyExpiresAtMs)
      ? value.apiKeyExpiresAtMs : undefined
    const userId = 'userId' in value && typeof value.userId === 'number' && Number.isSafeInteger(value.userId) ? value.userId : undefined
    return { apiKey: value.apiKey, email, apiKeyExpiresAtMs: expires, userId }
  }

  async save(value: GrokBuildCredentials): Promise<void> {
    if (process.platform !== 'win32') throw new Error('Grok Build credential storage requires Windows.')
    const ciphertext = await dpapi(true, Buffer.from(JSON.stringify(value)).toString('base64'))
    await mkdir(this.directory, { recursive: true })
    const temporary = `${this.file}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, ciphertext, { flag: 'wx', mode: 0o600 })
      await rename(temporary, this.file)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  async clear(): Promise<void> {
    await rm(this.file, { force: true })
  }
}
