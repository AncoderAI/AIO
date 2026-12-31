import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { WorkflowEngine } from '../../research/tauri-spike/workflows/workflow-engine'
import { WorkflowStore } from '../../research/tauri-spike/workflows/workflow-store'

it('does not replay after host death while its detached executor is still alive', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'aio-workflow-orphan-'))
  const file = join(cwd, 'workflow.sqlite')
  const stop = join(cwd, 'stop')
  const scope = { projectId: 'owner', cwd }
  const moduleUrl = pathToFileURL(resolve('research/tauri-spike/workflows/workflow-engine.ts')).href
  const worker = `const fs = require('node:fs')
    setInterval(() => { if (fs.existsSync(${JSON.stringify(stop)})) process.exit(0) }, 30)
    setTimeout(() => process.exit(1), 15000)`
  let engine: WorkflowEngine | undefined
  try {
    const host = spawnSync(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', `
      import { registerHooks } from 'node:module'
      import { spawn } from 'node:child_process'
      registerHooks({ resolve(name, context, next) {
        return next(name === './workflow-store' || name === './workflow-process-identity' ? name + '.ts' : name, context)
      } })
      const { WorkflowEngine } = await import(${JSON.stringify(moduleUrl)})
      const scope = ${JSON.stringify(scope)}
      const engine = new WorkflowEngine(${JSON.stringify(file)}, async () => {
        const child = spawn(process.execPath, ['-e', ${JSON.stringify(worker)}],
          { detached: true, windowsHide: true, stdio: 'ignore' })
        child.unref()
        process.exit(42)
      }, async () => scope)
      await engine.start(scope, { prompt: 'test', agent: 'codex' })
    `], { encoding: 'utf8', timeout: 15000 })
    if (host.error) throw host.error
    expect(host.status, host.stderr).toBe(42)
    const store = new WorkflowStore(file)
    try {
      store.db.exec('UPDATE attempts SET expires=0')
      expect(store.db.prepare('SELECT pid FROM workflow_executors').all()).toHaveLength(2)
    } finally { store.close() }
    const dispatch = vi.fn(async () => 'AIO status: completed\nok')
    engine = new WorkflowEngine(file, dispatch, async () => scope)
    const run = engine.list(scope)[0]
    const retry = () => engine!.resume(scope, run.id, {
      action: 'retry', verified: true, summary: 'inspected', attemptId: run.stages[0].attemptId,
    })
    await expect(retry()).rejects.toThrow('退出')
    expect(dispatch).not.toHaveBeenCalled()
    writeFileSync(stop, '')
    await vi.waitFor(async () => expect((await retry()).status).toBe('running'), { timeout: 5000 })
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
  } finally {
    engine?.close()
    rmSync(cwd, { recursive: true, force: true })
  }
}, 25000)

it('rolls back an actual SQLITE_FULL while saving a dispatched receipt', () => {
  const store = new WorkflowStore(':memory:')
  const scope = { projectId: 'project', cwd: 'cwd' }
  try {
    store.transaction(() => {
      store.insert({
        ...scope, id: 'full', workspace: 'workspace', workspaceId: 'worker',
        prompt: 'test', agent: 'codex', status: 'ready', updatedAt: 1,
        digest: 'digest', identity: 'identity', version: 1,
      })
      store.claim('full', 0, 'attempt', 'instance')
      store.markDispatched('full', 'attempt', 'instance')
    })
    store.db.exec('PRAGMA max_page_count=' + store.db.prepare('PRAGMA page_count').get()!.page_count)
    expect(() => store.transaction(() =>
      store.finish('full', 'attempt', 'completed', '测'.repeat(4000), false, 'instance'),
    )).toThrow(/database or disk is full/)
    expect(store.read(scope, 'full').stages[0]).toMatchObject({ status: 'running', summary: undefined })
    expect(store.running()[0].dispatched).toBe(1)
  } finally {
    store.close()
  }
})

it('rolls back an actual SQLITE_FULL during a workflow insert', () => {
  const store = new WorkflowStore(':memory:')
  try {
    const pages = store.db.prepare('PRAGMA page_count').get()!.page_count
    store.db.exec('PRAGMA max_page_count=' + pages)
    expect(() => store.transaction(() => store.insert({
      id: 'full', projectId: 'project', cwd: 'cwd', workspace: 'workspace', workspaceId: 'worker',
      prompt: 'x'.repeat(16384), agent: 'codex', status: 'ready', updatedAt: 1,
      digest: 'digest', identity: 'identity', version: 1,
    }))).toThrow(/database or disk is full/)
    expect(store.db.prepare('SELECT * FROM runs').all()).toEqual([])
    expect(store.db.isTransaction).toBe(false)
  } finally {
    store.close()
  }
})

it.each([false, true])('recovers a terminated process with dispatched=%s despite PID reuse', (dispatched) => {
  const cwd = mkdtempSync(join(tmpdir(), 'aio-workflow-crash-'))
  const file = join(cwd, 'workflow.sqlite')
  const scope = { projectId: 'owner', cwd }
  const moduleUrl = pathToFileURL(resolve('research/tauri-spike/workflows/workflow-engine.ts')).href
  try {
    const child = spawnSync(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', `
      import { registerHooks } from 'node:module'
      registerHooks({ resolve(name, context, next) {
        return next(name === './workflow-store' || name === './workflow-process-identity' ? name + '.ts' : name, context)
      } })
      const { WorkflowEngine } = await import(${JSON.stringify(moduleUrl)})
      const scope = ${JSON.stringify(scope)}
      const engine = new WorkflowEngine(${JSON.stringify(file)}, async ({ beforeDispatch }) => {
        if (${dispatched}) await beforeDispatch()
        process.exit(42)
      }, async () => scope, undefined, undefined, true)
      await engine.start(scope, { prompt: 'test', agent: 'codex' })
    `], { encoding: 'utf8', timeout: 60000, windowsHide: true })
    if (child.error) throw child.error
    expect(child.status, child.stderr).toBe(42)
    const store = new WorkflowStore(file)
    store.db.prepare('UPDATE attempts SET owner=?,expires=0').run(process.pid)
    store.close()
    const engine = new WorkflowEngine(file, async () => { throw new Error('unexpected replay') }, async () => scope)
    try {
      expect(engine.list(scope)[0].status).toBe(dispatched ? 'blocked' : 'failed')
    } finally {
      engine.close()
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}, 75000)
