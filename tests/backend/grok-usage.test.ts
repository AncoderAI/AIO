import { fork } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { measurementFile } from '../../research/tauri-spike/usage/capture'

it('records one cumulative measurement per finished Grok worker run without contacting the SDK service', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'aio-usage-worker-'))
  const worker = join(profile, 'worker.cjs')
  try {
    const sdk = join(profile, 'node_modules/@cursor/sdk')
    await mkdir(sdk, { recursive: true })
    await writeFile(join(sdk, 'package.json'), JSON.stringify({ type: 'module', main: 'index.js' }))
    await writeFile(join(sdk, 'index.js'), `
      import { randomUUID } from 'node:crypto'
      export class JsonlLocalAgentStore {}
      export const Cursor = { configure() {} }
      const usage = { inputTokens: 5, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1 }
      export const Agent = { create() {
        const agentId = 'agent-' + randomUUID()
        return { agentId, close() {}, send(id) {
          return {
            id,
            async *stream() {
              if (id === 'empty') return
              yield { type: 'usage', agent_id: agentId, run_id: id, usage }
              if (id === 'fallback') yield { type: 'usage', agent_id: agentId, run_id: id, usage }
            },
            wait() { return {
              id, status: ['cancelled', 'failed'].includes(id) ? id : 'finished',
              result: 'private reply', usage: id === 'fallback' || id === 'empty' ? undefined : usage,
            } },
          }
        } }
      } }
    `)
    await build({
      entryPoints: ['research/tauri-spike/cli-plugins/grok-build/worker.ts'],
      outfile: worker, platform: 'node', bundle: true, format: 'cjs',
      plugins: [{ name: 'fake-credentials', setup(builder) {
        builder.onLoad({ filter: /credential-store\.ts$/ }, () => ({
          contents: "export class GrokBuildCredentialStore { load() { return { apiKey: 'fake-secret' } } }",
        }))
      } }],
    })
    const child = fork(worker, [profile], { execArgv: [] })
    try {
      let id = 0
      for (const prompt of ['cancelled', 'failed', 'empty', 'complete', 'fallback']) {
        const event = await new Promise<string>(resolve => {
          function receive(message: { event: string }) {
            if (!['result', 'error'].includes(message.event)) return
            child.off('message', receive)
            resolve(message.event)
          }
          child.on('message', receive)
          child.send({ id: ++id, method: 'run', turn: { cwd: profile, prompt } })
        })
        expect(event).toBe(['cancelled', 'failed'].includes(prompt) ? 'error' : 'result')
      }
      const file = () => readFile(measurementFile(profile), 'utf8')
      await expect.poll(async () => (await file()).trim().split('\n').length).toBe(2)
      const data = await file()
      expect(data).not.toMatch(/fake-secret|private reply/)
      expect(data.trim().split('\n').map(line => JSON.parse(line))).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'complete', source: 'grok-sdk', app: 'grok-build', provider: 'xai', inputTokens: 5, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1 }),
        expect.objectContaining({ id: 'fallback', inputTokens: 10, outputTokens: 6, cacheReadTokens: 4, cacheWriteTokens: 2 }),
      ]))
    } finally {
      child.kill()
    }
  } finally {
    await rm(profile, { recursive: true, force: true })
  }
}, 15000)
