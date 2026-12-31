import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require(require.resolve('esbuild', {
  paths: [dirname(require.resolve('vite/package.json'))],
}))
const sources = fileURLToPath(new URL('../coding/', import.meta.url))
const target = fileURLToPath(new URL('../src-tauri/target/verification-tests/', import.meta.url))
await mkdir(target, { recursive: true })
const output = await mkdtemp(join(target, 'coding-'))
const [mode, ...cliPaths] = process.argv.slice(2)
const live = mode === '--live'
if (mode && (!live || cliPaths.length !== 2)) throw new Error('Usage: verify-coding.mjs [--live <codex> <claude>]')
const tests = live ? ['live-check.ts'] : [
  'service.test.ts', 'native-recovery.test.ts', 'pagination.test.ts', 'images.test.ts',
]
await esbuild.build({
  entryPoints: tests.map((name) => join(sources, name)),
  outdir: output,
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
})
const compiled = tests.map((name) => join(output, name.replace(/\.ts$/, '.cjs')))
const result = spawnSync(process.execPath,
  live ? [...compiled, ...cliPaths] : ['--test', ...compiled],
  { stdio: 'inherit', timeout: live ? 225_000 : 90_000, windowsHide: true })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
if (!live && process.exitCode === 0) {
  const vitest = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs')
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  for (const args of [
    ['--config', join(sources, 'vitest.codex.config.ts')],
    ['tests/frontend/coding-cli-panel.test.tsx', 'tests/frontend/no-harness-prompt.test.tsx'],
  ]) {
    const check = spawnSync(process.execPath, [vitest, 'run', ...args], {
      cwd: root, stdio: 'inherit', timeout: 60_000, windowsHide: true,
    })
    if (check.error) throw check.error
    process.exitCode = check.status ?? 1
    if (process.exitCode !== 0) break
  }
}
