import { execFileSync } from 'node:child_process'

const REGISTRY_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
const PROXY_ENV_KEYS = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'] as const

export interface SystemProxyEnvironment {
  HTTP_PROXY: string
  HTTPS_PROXY: string
  NO_PROXY: string
}

function isSet(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function withScheme(value: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`
}

/** Parses the WinINET `ProxyServer` value, which is either one host or `scheme=host` pairs. */
export function parseWindowsProxyServer(value: string): { http?: string; https?: string } | undefined {
  let fallback: string | undefined
  const byScheme = new Map<string, string>()
  for (const part of value.split(';')) {
    const entry = part.trim()
    if (!entry) continue
    const separator = entry.indexOf('=')
    if (separator < 0) {
      fallback ??= entry
      continue
    }
    const scheme = entry.slice(0, separator).trim().toLowerCase()
    const target = entry.slice(separator + 1).trim()
    if (target && (scheme === 'http' || scheme === 'https')) byScheme.set(scheme, target)
  }
  const shared = byScheme.get('https') ?? byScheme.get('http') ?? fallback
  if (!shared) return undefined
  return { http: byScheme.get('http') ?? shared, https: byScheme.get('https') ?? shared }
}

function readRegistryValue(name: string): string {
  const output = execFileSync('reg', ['query', REGISTRY_KEY, '/v', name], { encoding: 'utf8', windowsHide: true })
  const line = output.split(/\r?\n/).find((entry) => new RegExp(`\\s${name}\\s+REG_`).test(entry))
  const match = line?.match(/\s+REG_(?:SZ|DWORD)\s+(.+)$/)
  return match?.[1]?.trim() ?? ''
}

/**
 * The Windows system proxy that browsers honor but Node and Rust CLIs ignore.
 * Returns undefined when a proxy is already configured explicitly.
 */
export function detectSystemProxy(options: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  query?: (name: string) => string
} = {}): SystemProxyEnvironment | undefined {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  if (platform !== 'win32') return undefined
  if (PROXY_ENV_KEYS.some((key) => isSet(env[key]))) return undefined
  try {
    const query = options.query ?? readRegistryValue
    if (!/^(?:0x)?1$/i.test(query('ProxyEnable'))) return undefined
    const proxy = parseWindowsProxyServer(query('ProxyServer'))
    if (!proxy?.http && !proxy?.https) return undefined
    return {
      HTTP_PROXY: withScheme(proxy.http ?? proxy.https!),
      HTTPS_PROXY: withScheme(proxy.https ?? proxy.http!),
      NO_PROXY: 'localhost,127.0.0.1,::1',
    }
  } catch {
    return undefined
  }
}

/**
 * Environment for CLIs that ignore the WinINET proxy (Codex). Node-based CLIs
 * such as Claude Code and OMP reach their configured relays directly, so they
 * are deliberately not given these variables.
 */
export function systemProxyEnvironment(options: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  query?: (name: string) => string
} = {}): SystemProxyEnvironment | undefined {
  return detectSystemProxy(options)
}