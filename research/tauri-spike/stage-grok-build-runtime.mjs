import { cp, mkdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const repository = fileURLToPath(new URL('../../', import.meta.url))
const runtime = resolve(fileURLToPath(new URL('./sidecar/grok-build-runtime/', import.meta.url)))
const platformPackage = `@cursor/sdk-${process.platform}-${process.arch}`

export async function stageGrokBuildRuntime() {
  const lockfile = JSON.parse(await readFile(resolve(repository, 'package-lock.json'), 'utf8'))
  const staged = new Set()

  const collect = async (name, owner, optional = false) => {
    const from = createRequire(resolve(repository, owner, 'package.json'))
    for (const lookup of from.resolve.paths(name) ?? []) {
      const directory = resolve(lookup, name)
      const key = relative(repository, directory).split(sep).join('/')
      const entry = lockfile.packages[key]
      if (!entry) continue
      const manifest = await readFile(resolve(directory, 'package.json'), 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return undefined
        throw error
      })
      if (!manifest) continue
      if (JSON.parse(manifest).version !== entry.version) throw new Error(`Installed Grok Build dependency differs from the lockfile: ${key}`)
      if (staged.has(key)) return
      staged.add(key)
      for (const dependency of new Set([
        ...Object.keys(entry.dependencies ?? {}),
        ...Object.keys(entry.peerDependencies ?? {}),
        ...Object.keys(entry.optionalDependencies ?? {}),
      ])) {
        if (dependency.startsWith('@cursor/sdk-') && dependency !== platformPackage) continue
        const isOptional = dependency !== platformPackage
          && (entry.optionalDependencies?.[dependency] !== undefined || entry.peerDependenciesMeta?.[dependency]?.optional === true)
        await collect(dependency, key, isOptional)
      }
      return
    }
    if (!optional) throw new Error(`Missing locked Grok Build dependency: ${name}. Install dependencies with npm ci.`)
  }

  await collect('@cursor/sdk', '')
  // SDK-private interception points must be revalidated before changing SDK versions.
  const sdkDir = resolve(repository, 'node_modules/@cursor/sdk')
  const sdkVersion = JSON.parse(await readFile(resolve(sdkDir, 'package.json'), 'utf8')).version
  const runtimeCode = await readFile(resolve(sdkDir, 'dist/esm/977.js'), 'utf8')
  if (sdkVersion !== '1.4.2' || !runtimeCode.includes('e.shellCoreWrapper&&(c=e.shellCoreWrapper(c))')
    || !runtimeCode.includes('this.writeFileMutationGuard.runExclusive(')
    || !runtimeCode.includes('r.options.localResourceProviderOptions')) {
    throw new Error('Grok Build SDK safety hooks need verification before packaging')
  }
  await mkdir(runtime, { recursive: true })
  const expectedRuntime = resolve(await realpath(repository), 'research/tauri-spike/sidecar/grok-build-runtime')
  if (await realpath(runtime) !== expectedRuntime) {
    throw new Error('Unexpected Grok Build runtime staging directory')
  }
  await rm(resolve(runtime, 'node_modules'), { recursive: true, force: true })
  for (const key of staged) {
    const directory = resolve(repository, key)
    await cp(directory, resolve(runtime, key), {
      recursive: true,
      filter: (entry) => relative(directory, entry).split(sep)[0] !== 'node_modules',
    })
  }
  await stat(resolve(runtime, 'node_modules/@cursor/sdk/package.json'))
  console.log(`Staged Grok Build SDK and ${staged.size - 1} runtime dependencies`)
}
