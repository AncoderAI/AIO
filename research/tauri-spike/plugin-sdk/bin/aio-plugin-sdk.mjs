#!/usr/bin/env node
// Offline SDK CLI runner. Node 24 strips TypeScript types; this loader resolves
// the extensionless relative imports used by the source tree, with no dependencies.
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'

process.removeAllListeners('warning')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && context.parentURL) {
      const parent = new URL(context.parentURL)
      if (parent.protocol === 'file:') {
        const candidate = new URL(specifier, parent)
        if (!/\.[a-z0-9]+$/i.test(candidate.pathname)) {
          const target = new URL(`${specifier}.ts`, parent)
          if (existsSync(fileURLToPath(target))) return { url: target.href, shortCircuit: true }
        }
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.ts')) {
      const source = readFileSync(fileURLToPath(url), 'utf8')
      return { format: 'module', source: stripTypeScriptTypes(source, { mode: 'transform' }), shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const { runCli } = await import('../cli.ts')
process.exitCode = runCli(process.argv.slice(2))
