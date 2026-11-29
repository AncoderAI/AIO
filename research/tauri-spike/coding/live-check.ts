import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { runClaude } from './claude'
import { runCodex } from './codex'

const [codex, claude] = process.argv.slice(2)
if (!codex || !claude || ![codex, claude].every((path) => path === '-' || isAbsolute(path)) || (codex === '-' && claude === '-')) {
  throw new Error('Pass absolute native Codex and Claude Code executable paths')
}

async function smoke(executable: string, runner: typeof runCodex, marker: string) {
  const cwd = await mkdtemp(join(tmpdir(), 'aio-cli-live-'))
  try {
    execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'ignore' })
    const common = { executable, cwd, onDelta: () => undefined }
    const first = await runner({
      ...common,
      signal: AbortSignal.timeout(180_000),
      prompt: 'For this connectivity test, reply using only this marker and do not use tools: ' + marker,
    })
    assert.ok(first.text.includes(marker), 'First reply did not contain its test marker')
    const resumed = await runner({
      ...common,
      nativeId: first.nativeId,
      signal: AbortSignal.timeout(180_000),
      prompt: 'Repeat the exact marker you sent in the previous response. Do not use tools.',
    })
    assert.equal(resumed.nativeId, first.nativeId)
    assert.ok(resumed.text.includes(marker), 'Resumed reply did not contain the earlier test marker')
  } finally {
    await rmdir(cwd).catch(() => undefined)
  }
}

async function verifyCodexWrites(executable: string) {
  const tempRoot = await realpath(tmpdir())
  const cwd = await mkdtemp(join(tempRoot, 'aio-codex-write-'))
  const file = join(cwd, 'aio-write-probe.txt')
  const marker = 'AIO-CODEX-WRITE-737'
  const common = { executable, cwd, onDelta: () => undefined }
  try {
    const first = await runCodex({
      ...common,
      signal: AbortSignal.timeout(100_000),
      prompt: `Create aio-write-probe.txt in the current project with exactly this text: ${marker}`,
    })
    assert.equal((await readFile(file, 'utf8')).trim(), marker)
    const resumed = await runCodex({
      ...common,
      nativeId: first.nativeId,
      signal: AbortSignal.timeout(100_000),
      prompt: 'Edit the same file in the current project by appending -RESUMED to its contents.',
    })
    assert.equal(resumed.nativeId, first.nativeId)
    assert.equal((await readFile(file, 'utf8')).trim(), `${marker}-RESUMED`)
  } finally {
    try {
      if (dirname(cwd) === tempRoot && await realpath(cwd) === cwd) {
        await rm(cwd, { recursive: true, maxRetries: 3 })
      }
    } catch (error) {
      console.warn('Temporary Codex test directory cleanup failed', error)
    }
  }
}

void Promise.allSettled([
  codex === '-' ? undefined : verifyCodexWrites(codex),
  claude === '-' ? undefined : smoke(claude, runClaude, 'AIO-CLAUDE-CYAN-514'),
]).then((results) => {
  for (const [index, result] of results.entries()) {
    const name = index === 0 ? 'Codex' : 'Claude Code'
    if ([codex, claude][index] === '-') continue
    if (result.status === 'fulfilled') console.log(name + (index === 0
      ? ': created and edited a project file across native resume'
      : ': live first turn and native resume passed'))
    else {
      console.error(name + ': ' + String(result.reason).replace(/[\r\n\t]+/g, ' ').slice(0, 400))
      process.exitCode = 1
    }
  }
})
