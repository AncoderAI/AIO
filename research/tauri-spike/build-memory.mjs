import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require(require.resolve('esbuild', { paths: [dirname(require.resolve('vite/package.json'))] }))
const root = dirname(fileURLToPath(import.meta.url))

export async function buildMemory(directory) {
  const entry = join(root, 'project-memory/project-memory-module.ts')
  const source = await readFile(entry, 'utf8')
  const version = /^export const version = '([\d.]+)'/m.exec(source)?.[1]
  const api = /^export const apiVersion = (\d+)/m.exec(source)?.[1]
  if (!api || !version) throw new Error('Missing memory module version')
  const { outputFiles } = await esbuild.build({
    absWorkingDir: root,
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'node24',
    banner: { js: `// AIO project-memory API ${api} version ${version}` },
    define: { AIO_MEMORY_BUNDLE: 'true' },
  })
  const bytes = outputFiles[0].contents
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'project-memory.cjs'), bytes)
  return createHash('sha256').update(bytes).digest('hex')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directory = resolve(process.argv[2] ?? join(root, 'memory-dist'))
  const hash = await buildMemory(directory)
  await writeFile(join(directory, 'SHA256SUMS-memory.txt'), `${hash}  project-memory.cjs\n`)
  console.log(directory, hash)
}
