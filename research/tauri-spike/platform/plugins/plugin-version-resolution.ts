import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

export interface PluginVersionPin {
  version: string
  digest: string
}

export interface TrustedInstallation extends PluginVersionPin {
  source: 'host-executable'
  relativePath: string
}

export type PluginVersionResolver = (pin: PluginVersionPin) => PluginVersionPin | null | Promise<PluginVersionPin | null>

/** Both root and lookup must come from protected host installation state.
 * lookup rechecks trust/revocation and excludes static packages. A match is
 * installation evidence only, never project authorization or a launch path. */
export function createPluginVersionResolver(
  installationRoot: string,
  lookup: (version: string) => TrustedInstallation | null,
): PluginVersionResolver {
  if (!isAbsolute(installationRoot)) throw Error('Invalid installation root')
  const root = realpathSync.native(installationRoot)
  return async ({ version, digest }) => {
    try {
      if (typeof version !== 'string' || !version || version.trim() !== version || version.length > 256) return null
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return null
      const record = lookup(version)
      if (record?.source !== 'host-executable' || record.version !== version || record.digest !== digest) return null
      const path = record.relativePath
      if (!path || isAbsolute(path) || path.includes(':') || path.split(/[\\/]/).includes('..')) return null
      const file = await realpath(resolve(root, path))
      const local = relative(root, file)
      if (!local || isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) return null
      const fd = await open(file, 'r')
      try {
        const stat = await fd.stat()
        if (!stat.isFile() || !stat.size) return null
        const hash = createHash('sha256')
        const buffer = Buffer.allocUnsafe(64 * 1024)
        let remaining = stat.size
        while (remaining > 0) {
          const { bytesRead: size } = await fd.read(buffer, 0, Math.min(buffer.length, remaining), null)
          if (!size) return null
          hash.update(buffer.subarray(0, size))
          remaining -= size
        }
        const after = await fd.stat()
        if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs || hash.digest('hex') !== digest) return null
        const current = lookup(version)
        if (current?.source !== 'host-executable' || current.relativePath !== path || current.version !== version || current.digest !== digest) return null
        return { version, digest }
      } finally {
        await fd.close()
      }
    } catch {
      return null
    }
  }
}
