import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it } from 'vitest'
import type { PluginCatalog, ProjectFileListing } from '../../src/types/api'

type WorkbenchRequest = <T>(channel: string, ...args: unknown[]) => Promise<T>

async function withWorkbench(run: (request: WorkbenchRequest, home: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'aio-skills-'))
  const service = join(home, 'service.cjs')
  const require = createRequire(import.meta.url)
  const esbuild = require(require.resolve('esbuild', { paths: [dirname(require.resolve('vite'))] }))
  try {
    await esbuild.build({
      entryPoints: [resolve('research/tauri-spike/workbench-service.ts')], outfile: service,
      bundle: true, external: ['node-pty', '@cursor/sdk', '@opentelemetry/api'],
      platform: 'node', target: 'node24', format: 'cjs', logLevel: 'silent',
      define: { AIO_BOT_SKILL_TEXT: JSON.stringify('Test') },
    })
    for (const provider of ['.codex', '.claude']) {
      const directory = join(home, provider, 'skills', 'shared')
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'SKILL.md'), '---\nname: shared\ndescription: Shared\n---\nRun')
    }
    const child = spawn(process.execPath, [service, join(home, 'profile'), home, '--live-cli-ui'], {
      stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, env: { ...process.env, HOME: home, USERPROFILE: home },
    })
    try {
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
      let sequence = 0
      async function request<T>(channel: string, ...args: unknown[]): Promise<T> {
        const id = ++sequence
        child.stdin.write(JSON.stringify({ id, channel, args }) + '\n')
        for (;;) {
          const line = await lines.next()
          if (line.done) throw new Error('Workbench exited during ' + channel)
          const reply = JSON.parse(line.value)
          if (reply.id !== id) continue
          if (reply.error) throw new Error(reply.error)
          return reply.result
        }
      }
      await run(request, home)
    } finally {
      child.kill()
    }
  } finally {
    await rm(home, { force: true, recursive: true, maxRetries: 5 })
  }
}

it('shows all ordinary entries in the Tauri file tree without expanding ignored folders in scans', async () => {
  await withWorkbench(async (request, home) => {
    const root = join(home, 'project')
    const folders = ['.git', 'node_modules', 'vendor', 'out', 'dist', 'build', 'release', 'coverage', '.next', '.venv']
    for (const folder of folders) await mkdir(join(root, folder), { recursive: true })
    await writeFile(join(root, '.env'), '')
    await writeFile(join(root, 'release', 'setup.exe'), '')
    await request('projects:add-selected', root)
    const listing = await request<ProjectFileListing>('projects:list-directory', root, root)
    expect(listing.entries.map(entry => entry.path).sort()).toEqual([...folders, '.env'].sort())
    const release = await request<ProjectFileListing>('projects:list-directory', root, join(root, 'release'))
    expect(release.entries).toEqual([{ path: 'release/setup.exe', type: 'file' }])
    const scan = await request<ProjectFileListing>('projects:list-files', root)
    expect(scan.entries).toEqual([{ path: '.env', type: 'file' }])
  })
}, 60000)

it('accepts steer and queue and rejects send in Tauri message Enter settings', async () => {
  await withWorkbench(async (request) => {
    for (const messageEnterAction of ['steer', 'queue']) {
      await request('settings:update', { messageEnterAction })
      expect(await request('settings:get')).toMatchObject({ messageEnterAction })
    }
    await expect(request('settings:update', { messageEnterAction: 'send' })).rejects.toThrow(/Invalid setting: messageEnterAction/)
    expect(await request('settings:get')).toMatchObject({ messageEnterAction: 'queue' })
  })
}, 60000)

it('imports a large skill bundle and persists toggles through the Tauri workbench', async () => {
  await withWorkbench(async (request, home) => {
    const files = [{ path: 'example/SKILL.md', data: Buffer.from('---\nname: example\ndescription: Example\n---\nRun this').toString('base64') }]
    for (let i = 0; i < 4; i++) files.push({ path: 'example/refs/' + i, data: Buffer.alloc(1700000).toString('base64') })
    expect(await request('plugins:import-skills', { files })).toEqual({ installed: ['example'], skipped: [] })
    const shared = async () => (await request<PluginCatalog>('plugins:list')).skills.filter((item) => item.name === 'shared')
    const pair = await shared()
    expect(pair.map((item) => item.source).sort()).toEqual(['Claude', 'Codex'])
    expect(pair.every((item) => !item.enabled)).toBe(true)
    await request('plugins:set-skill-enabled', pair[0].path, true)
    const copies = await shared()
    expect(copies.filter((item) => item.enabled)).toHaveLength(1)
    expect(copies.find((item) => item.enabled)?.path).toContain(join(home, '.aio', 'skills'))
    expect(copies.find((item) => !item.enabled)?.path).toBe(pair[1].path)
    const find = async () => (await request<PluginCatalog>('plugins:list')).skills.find((item) => item.name === 'example')
    const skill = await find()
    expect(skill?.enabled).toBe(true)
    expect(skill?.path).toMatch(/SKILL\.md$/)
    for (const enabled of [false, true]) {
      await request('plugins:set-skill-enabled', skill?.path, enabled)
      expect((await find())?.enabled).toBe(enabled)
    }
  })
}, 60000)
