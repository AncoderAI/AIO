// Seeds an isolated desktop profile for the live coding CLI UI probe: installs the provider plugin and completes onboarding.
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const [profile, resourceRoot, provider] = process.argv.slice(2)
if (!profile || !resourceRoot || !['codex', 'claude'].includes(provider)) {
  console.error('usage: seed-live-cli-profile.mjs <profile> <probe-sidecar> <codex|claude>')
  process.exit(2)
}
mkdirSync(profile, { recursive: true })
const child = spawn(join(resourceRoot, 'node.exe'), [join(resourceRoot, 'workbench-service.cjs'), profile, resourceRoot], {
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
})
let stderr = ''
child.stderr.setEncoding('utf8')
child.stderr.on('data', (chunk) => { stderr += chunk })
const pending = new Map()
let markReady
const ready = new Promise((resolve) => { markReady = resolve })
createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.event === 'workbench:ready') { markReady(); return }
  const request = pending.get(message.id)
  if (!request) return
  pending.delete(message.id)
  if (typeof message.error === 'string') request.reject(new Error(message.error))
  else request.resolve(message.result)
})
const request = (id, channel, args) => new Promise((resolve, reject) => {
  pending.set(id, { resolve, reject })
  child.stdin.write(JSON.stringify({ id, channel, args }) + '\n')
})
const expire = (ms, label) => new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out\n${stderr.slice(-2000)}`)), ms))

try {
  await Promise.race([ready, expire(20_000, 'workbench:ready')])
  const plugins = await Promise.race([request('seed-plugins', 'coding-plugins:set', [provider, 'install']), expire(60_000, 'coding-plugins:set')])
  const plugin = Array.isArray(plugins) ? plugins.find((entry) => entry.id === provider) : undefined
  if (!plugin?.installed || !plugin.ready) throw new Error(`${provider} plugin is not ready after install: ${JSON.stringify(plugin)}`)
  await Promise.race([request('seed-onboarding', 'settings:update', [{ onboardingCompleted: true }]), expire(15_000, 'settings:update')])
  console.log(JSON.stringify({ provider, installed: plugin.installed, enabled: plugin.enabled, ready: plugin.ready }))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  child.kill()
  process.exit(1)
}
child.stdin.end()
await new Promise((resolve) => {
  child.once('exit', resolve)
  setTimeout(() => { child.kill(); resolve() }, 8000)
})
