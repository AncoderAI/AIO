import { rm } from 'node:fs/promises'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { AcpService } from '../../research/tauri-spike/coding/acp-service'
import type { AcpSession, AcpSnapshot } from '../../src/types/acp'

const fixture = String.raw`
const mode = process.argv[1]
const send = msg => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...msg})+'\n')
const update = text => send({method:'session/update',params:{sessionId:'native',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}})
let prompt
require('readline').createInterface({input:process.stdin}).on('line', line => {
 const {method,id,params,result} = JSON.parse(line)
 const reply = result => send({id,result})
 if(method==='initialize'){
   if(mode==='bad') return process.stdout.write('x\n')
   if(mode==='big') return process.stdout.write('x'.repeat(1100000))
   if(mode==='silent') return
   if(mode==='crash') return process.exit(3)
   if(params.clientCapabilities.terminal || params.clientCapabilities.fs.readTextFile) process.exit(4)
   const line=JSON.stringify({jsonrpc:'2.0',id,result:{protocolVersion:1,agentCapabilities:{loadSession:mode!=='old'}}})
   process.stdout.write(line.slice(0,5))
   setTimeout(()=>process.stdout.write(line.slice(5)+'\n'),5)
 } else if(method==='session/new') reply({sessionId:'native'})
 else if(method==='session/load'){update('history');reply({})}
 else if(method==='session/prompt'){
   prompt=id
   const text=params.prompt[0].text
   if(text==='env') update(JSON.stringify([process.env.ACP_TEST_SENTINEL,process.env.ACP_TEST_BLOCKED]))
   else update(mode+':'+text)
   send({method:'session/update',params:{sessionId:'wrong',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'leak'}}}})
   send({method:'session/update',params:{sessionId:'native',update:{sessionUpdate:'tool_call_update',toolCallId:'test',status:'completed'}}})
   if(text==='wait') return
   if(text==='ask'||text==='unknown') return send({method:'session/request_permission',id:'req',params:{sessionId:'native',toolCall:{toolCallId:'x',title:'Run'},options:[{optionId:'ok',kind:text==='ask'?'allow_once':'allow_always'}]}})
   reply({stopReason:'end_turn'});reply({stopReason:'duplicate'})
 } else if(id==='req'){
   update(result.outcome.optionId || result.outcome.outcome)
   send({id:prompt,result:{stopReason:'end_turn'}})
 } else if(method==='session/cancel' && mode!=='stuck') send({id:prompt,result:{stopReason:'cancelled'}})
})
`

const roots: string[] = []
const services: AcpService[] = []
function create(cwd = mkdtempSync(join(tmpdir(), 'aio-acp-')), permissionMs = 5000, handshakeMs = 3000) {
  roots.push(cwd)
  const service = new AcpService(cwd, {
    permissionMs,
    cancelMs: 200,
    handshakeMs,
  })
  services.push(service)
  const call = (action: string, data = {}) => service.request(action, { cwd, ...data })
  const register = (id: string) =>
    call('register', {
      trusted: true,
      agent: {
        id,
        name: id,
        executable: process.execPath,
        args: ['-e', fixture, id],
      },
    })
  const list = async () => ((await call('list')) as AcpSnapshot).sessions
  const wait = async (id: string, status: string) => {
    let found: AcpSession | undefined
    await expect
      .poll(
        async () => {
          found = (await list()).find((item) => item.id === id)
          return status === 'permission' && found?.permissions.length ? 'permission' : found?.status
        },
        { timeout: handshakeMs + 3000, interval: 25 },
      )
      .toBe(status)
    return found as AcpSession
  }
  const start = async (agentId: string) => {
    await register(agentId)
    return ((await call('new', { agentId })) as AcpSession).id
  }
  return { cwd, call, list, wait, start, service, register }
}
afterEach(async () => {
  for (const service of services.splice(0)) service.close()
  for (const root of roots.splice(0))
    await rm(root, {
      recursive: true,
      maxRetries: 10,
      retryDelay: 50,
      force: true,
    })
})

it('isolates agents, ignores duplicate replies and restores only saved workspace sessions', async () => {
  const a = create()
  const ids = await Promise.all(['one', 'two'].map(a.start))
  for (const sessionId of ids) {
    await a.wait(sessionId, 'ready')
    await a.call('prompt', { sessionId, text: 'hello' })
  }
  const results = await Promise.all(ids.map((id) => a.wait(id, 'ready')))
  expect(results.map((s) => s.output)).toEqual(['one:hello', 'two:hello'])
  expect(results[0].activities).toEqual(['test · completed'])
  expect(results[0].reason).toBe('end_turn')
  a.service.close()
  const b = create(a.cwd)
  await expect(b.call('load', { cwd: tmpdir(), agentId: 'one', nativeId: 'native' })).rejects.toThrow('workspace')
  const loaded = (await b.call('load', {
    agentId: 'one',
    nativeId: 'native',
  })) as AcpSession
  expect((await b.wait(loaded.id, 'ready')).output).toBe('history')
})

it('binds one-time grants to the session and denies unknown or expired requests', async () => {
  // Multiple real Node processes start here. Keep permission expiry independent of startup.
  const startup = process.platform === 'win32' ? 12_000 : 3000
  const a = create(undefined, 5000, startup)
  const sessionId = await a.start('one')
  const other = await a.start('two')
  await a.wait(sessionId, 'ready')
  await a.call('prompt', { sessionId, text: 'ask' })
  const { permissions, output } = await a.wait(sessionId, 'permission')
  expect(output).toBe('one:ask')
  const { requestId } = permissions[0]
  await expect(a.call('permission', { sessionId: other, requestId, allow: true })).rejects.toThrow()
  await a.call('permission', { sessionId, requestId, allow: true })
  expect((await a.wait(sessionId, 'ready')).output).toBe('one:askok')
  await expect(a.call('permission', { sessionId, requestId, allow: true })).rejects.toThrow()
  await a.call('prompt', { sessionId, text: 'unknown' })
  expect((await a.wait(sessionId, 'ready')).output).toContain('cancelled')
  const b = create(undefined, 50, startup)
  const id = await b.start('timeout')
  await b.wait(id, 'ready')
  await b.call('prompt', { sessionId: id, text: 'ask' })
  expect((await b.wait(id, 'ready')).output).toContain('cancelled')
})

it.each(['bad', 'big', 'silent', 'crash'])(
  'ends a broken handshake: %s',
  async (mode) => {
    const a = create()
    const id = await a.start(mode)
    expect((await a.wait(id, 'failed')).reason).toBeTruthy()
  },
  9000,
)

it.each(['stuck', 'responsive'])('cancels %s prompts', async (mode) => {
  const a = create()
  const sessionId = await a.start(mode)
  await a.wait(sessionId, 'ready')
  await a.call('prompt', { sessionId, text: 'wait' })
  await a.call('cancel', { sessionId })
  const result = await a.wait(sessionId, mode === 'stuck' ? 'cancelled' : 'ready')
  expect(result.reason).toMatch(/timed out|cancelled/)
})

it('requires trust and enforces disable and probe', async () => {
  const a = create()
  await expect(a.call('register', { agent: {} })).rejects.toThrow('trust')
  await a.register('old')
  expect(await a.call('probe', { agentId: 'old' })).toEqual({
    loadSession: false,
  })
  const sessionId = ((await a.call('new', { agentId: 'old' })) as AcpSession).id
  await a.wait(sessionId, 'ready')
  await a.call('close', { sessionId })
  expect(await a.list()).toEqual([])
  await a.call('disable', { agentId: 'old' })
  await expect(a.call('new', { agentId: 'old' })).rejects.toThrow('disabled')
})

it('denies access outside the authorized workspace and rejects unsafe registry entries', async () => {
  const a = create()
  const restricted = new AcpService(a.cwd, { authorizeCwd: async () => a.cwd })
  services.push(restricted)
  await expect(restricted.request('list', { cwd: tmpdir() })).rejects.toThrow('denied')
  await expect(
    a.call('register', { trusted: true, agent: { id: 'id', name: 'bad', executable: 'relative.exe' } }),
  ).rejects.toThrow('absolute')
  await expect(
    a.call('register', {
      trusted: true,
      agent: { id: 'id', name: 'bad', executable: process.execPath, envAllowlist: ['AIO_BOT_TOKEN'] },
    }),
  ).rejects.toThrow('environment')
})

it('forwards only named environment variables and honours an explicit denial', async () => {
  const a = create()
  vi.stubEnv('ACP_TEST_SENTINEL', 'visible')
  vi.stubEnv('ACP_TEST_BLOCKED', 'hidden')
  try {
    await a.call('register', {
      trusted: true,
      agent: {
        id: 'env',
        name: 'env',
        executable: process.execPath,
        args: ['-e', fixture, 'env'],
        envAllowlist: ['ACP_TEST_SENTINEL'],
      },
    })
    const sessionId = ((await a.call('new', { agentId: 'env' })) as AcpSession).id
    await a.wait(sessionId, 'ready')
    await a.call('prompt', { sessionId, text: 'env' })
    expect((await a.wait(sessionId, 'ready')).output).toBe('["visible",null]')
    await a.call('prompt', { sessionId, text: 'ask' })
    const requestId = (await a.wait(sessionId, 'permission')).permissions[0].requestId
    await a.call('permission', { sessionId, requestId, allow: false })
    expect((await a.wait(sessionId, 'ready')).output).toBe('env:askcancelled')
  } finally {
    vi.unstubAllEnvs()
  }
}, 15000)
