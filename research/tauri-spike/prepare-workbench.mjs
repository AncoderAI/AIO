import { copyFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as viteBuild } from 'vite'

const require = createRequire(import.meta.url)
const esbuild = require(require.resolve('esbuild', {
  paths: [dirname(require.resolve('vite/package.json'))],
}))
const local = (filename) => fileURLToPath(new URL(filename, import.meta.url))

await viteBuild({ configFile: local('workbench-vite.config.ts') })
await copyFile(local('ui/preview-fixture.html'), local('workbench-dist/preview-fixture.html'))
await esbuild.build({
  entryPoints: [local('workbench-service.ts'), local('omp-metadata-worker.ts')],
  outdir: local('sidecar/'),
  outExtension: { '.js': '.cjs' },
  bundle: true,
  external: ['node-pty'],
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  plugins: [{
    name: 'omp-model-metadata',
    setup(builder) {
      // The sidecar only uses supportsFastMode from the model catalog.
      builder.onResolve({ filter: /^prime-agent-ai$/ }, ({ importer }) => {
        if (!importer.endsWith('model-catalog-cli.ts')) return undefined
        const entry = fileURLToPath(import.meta.resolve('prime-agent-ai'))
        return { path: join(dirname(entry), 'models.js') }
      })
    },
  }],
  logLevel: 'info',
})
