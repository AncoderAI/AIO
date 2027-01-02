import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createUsageActivityMonitor } from '../../research/tauri-spike/usage/activity'
import { measurementFile } from '../../research/tauri-spike/usage/capture'

let home: string
let profile: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aio-usage-activity-'))
  profile = join(home, 'profile')
  await mkdir(profile, { recursive: true })
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

function measurement(id: string, tokens = 3) {
  return `${JSON.stringify({
    id,
    timestamp: Date.now(),
    app: 'codex',
    provider: 'openai',
    model: 'demo',
    source: 'gateway',
    inputTokens: tokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  })}\n`
}

function claudeAssistant(id: string, outputTokens = 2) {
  return `${JSON.stringify({
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: { id, model: 'claude-test', usage: { input_tokens: 4, output_tokens: outputTokens, cache_read_input_tokens: 1 } },
  })}\n`
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('Timed out waiting for usage activity')
}

async function waitForUsageDir() {
  await waitFor(async () => {
    try {
      return (await stat(join(profile, 'usage'))).isDirectory()
    } catch {
      return false
    }
  })
}

describe('createUsageActivityMonitor', () => {
  it('records activity when measurements.jsonl appends a positive token row', async () => {
    const onActivity = vi.fn()
    const monitor = createUsageActivityMonitor(profile, { roots: new Map(), onActivity })
    monitor.start()
    try {
      await waitForUsageDir()
      await writeFile(measurementFile(profile), '')
      await new Promise((resolve) => setTimeout(resolve, 50))
      await appendFile(measurementFile(profile), measurement('live'))
      await waitFor(() => onActivity.mock.calls.length > 0)
      expect(onActivity).toHaveBeenCalledOnce()
      expect(typeof monitor.latest()).toBe('number')
      expect(onActivity).toHaveBeenCalledWith(monitor.latest())
    } finally {
      monitor.stop()
    }
  })

  it('ignores invalid or zero-token measurement rows', async () => {
    const onActivity = vi.fn()
    const monitor = createUsageActivityMonitor(profile, { roots: new Map(), onActivity })
    monitor.start()
    try {
      await waitForUsageDir()
      await writeFile(measurementFile(profile), '')
      await new Promise((resolve) => setTimeout(resolve, 50))
      await appendFile(measurementFile(profile), '{not json}\n')
      await appendFile(measurementFile(profile), measurement('zero', 0))
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(onActivity).not.toHaveBeenCalled()
      expect(monitor.latest()).toBeNull()
    } finally {
      monitor.stop()
    }
  })

  it('records activity when a Claude session JSONL appends an assistant usage row', async () => {
    const sessions = join(home, 'claude-projects')
    await mkdir(sessions, { recursive: true })
    const onActivity = vi.fn()
    const monitor = createUsageActivityMonitor(profile, {
      roots: new Map([[sessions, 'claude']]),
      onActivity,
    })
    monitor.start()
    try {
      await new Promise((resolve) => setTimeout(resolve, 50))
      const path = join(sessions, 'session.jsonl')
      await writeFile(path, '')
      await new Promise((resolve) => setTimeout(resolve, 50))
      await appendFile(path, claudeAssistant('turn-1'))
      await waitFor(() => onActivity.mock.calls.length > 0)
      expect(onActivity).toHaveBeenCalled()
      expect(typeof monitor.latest()).toBe('number')
    } finally {
      monitor.stop()
    }
  })

  it('stops emitting activity after the monitor is closed', async () => {
    const onActivity = vi.fn()
    const monitor = createUsageActivityMonitor(profile, { roots: new Map(), onActivity })
    monitor.start()
    await waitForUsageDir()
    await writeFile(measurementFile(profile), '')
    await new Promise((resolve) => setTimeout(resolve, 50))
    monitor.stop()
    await appendFile(measurementFile(profile), measurement('after-stop'))
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(onActivity).not.toHaveBeenCalled()
    expect(monitor.latest()).toBeNull()
  })
})
