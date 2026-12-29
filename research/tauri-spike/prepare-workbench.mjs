import { execFile } from 'node:child_process'
import { copyFile, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { build as viteBuild } from 'vite'
import { stageGrokBuildRuntime } from './stage-grok-build-runtime.mjs'
import { buildMemory } from './build-memory.mjs'

const require = createRequire(import.meta.url)
const esbuild = require(require.resolve('esbuild', {
  paths: [dirname(require.resolve('vite/package.json'))],
}))
const local = (filename) => fileURLToPath(new URL(filename, import.meta.url))
const execFileAsync = promisify(execFile)

if (process.platform === 'win32') {
  const terminalHost = local('terminal-host/')
  const terminalHostTarget = join(terminalHost, 'target')
  await execFileAsync('cargo', ['build', '--release', '--locked', '--target-dir', terminalHostTarget], { cwd: terminalHost, windowsHide: true })
  const terminalHostSource = join(terminalHostTarget, 'release/aio-terminal-host.exe')
  const terminalHostDestination = local('sidecar/aio-terminal-host.exe')
  try {
    await copyFile(terminalHostSource, terminalHostDestination)
  } catch (error) {
    if (error?.code !== 'EBUSY'
      || !Buffer.from(await readFile(terminalHostSource)).equals(await readFile(terminalHostDestination))) throw error
  }
}

await viteBuild({ configFile: local('workbench-vite.config.ts') })
await copyFile(local('ui/preview-fixture.html'), local('workbench-dist/preview-fixture.html'))
await stageGrokBuildRuntime()
await buildMemory(local('sidecar/'))
await esbuild.build({
  entryPoints: {
    'workbench-service': local('workbench-service.ts'),
    'usage-worker': local('usage-worker.ts'),
    'gateway-usage': local('usage/gateway-preload.ts'),
    'gateway-runtime': local('gateway-runtime.ts'),
    'omp-metadata-worker': local('omp-metadata-worker.ts'),
    'aio-bot-cli': local('bot-cli.ts'),
    'grok-build-runtime/grok-build-worker': local('cli-plugins/grok-build/worker.ts'),
  },
  outdir: local('sidecar/'),
  outExtension: { '.js': '.cjs' },
  bundle: true,
  external: ['node-pty', '@cursor/sdk'],
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  define: {
    AIO_PROJECT_TOOLS: JSON.stringify(await projectTools()),
    AIO_USAGE_WORKER_ENTRY: JSON.stringify('usage-worker.cjs'),
    AIO_PROJECT_OVERVIEW_SKILL: JSON.stringify((await readFile(local('project-bot/skills/project-overview/SKILL.md'), 'utf8')).replace(/^---[\s\S]*?---\s*/, '')),
    AIO_PROJECT_CONTEXT_SKILL: JSON.stringify((await readFile(local('project-bot/skills/project-context/SKILL.md'), 'utf8')).replace(/^---[\s\S]*?---\s*/, '')),
    AIO_OMP_MODEL_SWITCH_EXTENSION: JSON.stringify(await readFile(local('cli-plugins/omp/model-switch-extension.mjs'), 'utf8')),
    AIO_PROJECT_AGENT_SKILL: JSON.stringify((await readFile(local('project-bot/skills/project-agent/SKILL.md'), 'utf8')).replace(/^---[\s\S]*?---\s*/, '')),
    AIO_BOT_SKILL_TEXT: JSON.stringify((await readFile(local('../../assets/aio-skills/aio-bot/SKILL.md'), 'utf8')).replace(/^---[\s\S]*?---\s*/, '')),
  },
  plugins: [{
    name: 'project-memory-module',
    setup(builder) {
      builder.onResolve({ filter: /^\.\/project-memory-module$/ }, () =>
        ({ path: './project-memory.cjs', external: true }))
    },
  }, {
    name: 'omp-model-metadata',
    setup(builder) {
      // Both consumers only need model metadata, not the provider runtimes.
      builder.onResolve({ filter: /^prime-agent-ai$/ }, ({ importer }) => {
        if (!importer.endsWith('model-catalog-cli.ts') && !/[\\/]usage[\\/]pricing\.ts$/.test(importer)) return undefined
        const entry = fileURLToPath(import.meta.resolve('prime-agent-ai'))
        return { path: join(dirname(entry), 'models.js') }
      })
    },
  }],
  logLevel: 'info',
})

async function projectTools() {
  const tools = {}
  for (const [name, scripts] of Object.entries({
    init: ['draft'], policy: ['policy'], approvals: ['pending'], git: ['status', 'track'],
    usage: [], routing: ['routing'], automation: ['automation'], repos: ['plan', 'repository'], dependencies: [],
    handoff: ['handoff'], review: ['review'], messaging: ['messaging'], resources: ['resources'], limits: ['limits'],
  })) {
    const root = 'project-bot/skills/project-' + name + '/'
    tools[name] = (await readFile(local(root + 'SKILL.md'), 'utf8')).replace(/^---[\s\S]*?---\s*/, '')
    for (const script of scripts) {
      tools[script + 'Script'] = await readFile(local(root + 'scripts/' + script + '.mjs'), 'utf8')
    }
  }
  return tools
}
