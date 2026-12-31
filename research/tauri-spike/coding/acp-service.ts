import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { AcpAgentConfig, AcpSnapshot } from '../../../src/types/acp'
import { AcpRuntime, type AcpTimeouts, field, object } from './acp-service-runtime'

export interface AcpServiceOptions extends AcpTimeouts {
  authorizeCwd?: (cwd: string) => string | Promise<string>
}

interface SavedSession {
  agentId: string
  cwd: string
  nativeId: string
}
interface Registry {
  agents: AcpAgentConfig[]
  saved: SavedSession[]
}

function config(input: unknown): AcpAgentConfig {
  const data = object(input)
  const id = field(data.id, 64)
  const executable = field(data.executable)
  if (
    !/^[\w.-]+$/.test(id) ||
    !isAbsolute(executable) ||
    (process.platform === 'win32' && !/^[a-z]:[\\/].*\.exe$/i.test(executable))
  ) {
    throw new Error('Invalid agent ID or absolute executable path')
  }
  const args = data.args ?? []
  const env = data.envAllowlist ?? []
  if (!Array.isArray(args) || args.length > 128 || !Array.isArray(env) || env.length > 128)
    throw new Error('Invalid agent options')
  return {
    id,
    name: field(data.name, 128),
    executable,
    args: args.map((arg) => field(arg, 16384)),
    envAllowlist: env.map((key) => {
      if (typeof key !== 'string' || !/^[a-z_]\w*$/i.test(key) || /^AIO_BOT_/i.test(key))
        throw new Error('Invalid environment key')
      return key
    }),
    enabled: data.enabled === true,
  }
}

function directory(value: unknown) {
  const path = field(value)
  if (!isAbsolute(path) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path)))
    throw new Error('Expected absolute local workspace')
  const cwd = realpathSync(path)
  if (!statSync(cwd).isDirectory()) throw new Error('Invalid workspace')
  return cwd
}

// Local desktop only. Never dispatch untrusted remote registry or approval requests here.
export class AcpService {
  private readonly file: string
  private registry: Registry = { agents: [], saved: [] }
  private readonly sessions = new Map<string, AcpRuntime>()
  private readonly probes = new Map<AcpRuntime, string>()
  private closed = false

  constructor(
    appDataPath: string,
    private readonly options: AcpServiceOptions = {},
  ) {
    mkdirSync(appDataPath, { recursive: true })
    this.file = join(appDataPath, 'acp-agents-v1.json')
    if (existsSync(this.file)) {
      const data = object(JSON.parse(readFileSync(this.file, 'utf8')))
      if (!Array.isArray(data.agents) || !Array.isArray(data.saved)) throw new Error('Invalid ACP registry')
      this.registry = {
        agents: data.agents.map(config),
        saved: data.saved.map((item) => ({
          agentId: field(item.agentId),
          nativeId: field(item.nativeId),
          cwd: field(item.cwd),
        })),
      }
    }
  }

  private save(registry: Registry) {
    const temp = `${this.file}.${randomUUID()}`
    try {
      writeFileSync(temp, JSON.stringify(registry), {
        flag: 'wx',
        mode: 0o600,
      })
      renameSync(temp, this.file)
      this.registry = registry
    } finally {
      rmSync(temp, { force: true })
    }
  }

  private replace(agent: AcpAgentConfig) {
    const agents = this.registry.agents.filter((item) => item.id !== agent.id)
    const saved = this.registry.saved.filter((item) => item.agentId !== agent.id)
    this.save({ agents: [...agents, agent], saved })
    for (const [key, runtime] of this.sessions) {
      if (runtime.state.agentId === agent.id) {
        runtime.stop()
        this.sessions.delete(key)
      }
    }
    for (const [probe, id] of this.probes) if (id === agent.id) probe.stop()
  }

  private snapshot(cwd: string): AcpSnapshot {
    const sessions = [...this.sessions.values()].filter((item) => item.cwd === cwd).map((item) => item.state)
    const saved = this.registry.saved.filter(
      (item) =>
        item.cwd === cwd &&
        !sessions.some((session) => session.agentId === item.agentId && session.nativeId === item.nativeId),
    )
    return structuredClone({
      agents: this.registry.agents,
      sessions: [
        ...sessions,
        ...saved.map((item) => ({
          id: `saved:${item.agentId}:${item.nativeId}`,
          agentId: item.agentId,
          nativeId: item.nativeId,
          status: 'closed' as const,
          output: '',
          activities: [],
          permissions: [],
        })),
      ],
    })
  }

  async request(action: string, payload: unknown): Promise<unknown> {
    const data = object(payload)
    const cwd = directory(data.cwd)
    if (this.options.authorizeCwd && directory(await this.options.authorizeCwd(cwd)) !== cwd)
      throw new Error('Workspace denied')
    if (this.closed) throw new Error('ACP service closed')
    const op = action.replace(/^acp:/, '')
    if (op === 'list') return this.snapshot(cwd)
    if (op === 'register') {
      if (data.trusted !== true) throw new Error('Explicit local trust required')
      const agent = config(data.agent)
      if (!statSync(agent.executable).isFile()) throw new Error('Expected executable file')
      this.replace({ ...agent, enabled: true })
      return this.snapshot(cwd)
    }
    if (['disable', 'probe', 'new', 'load'].includes(op)) {
      const agent = this.registry.agents.find((item) => item.id === data.agentId && item.enabled)
      if (!agent) throw new Error('Unknown or disabled agent')
      if (op === 'disable') {
        this.replace({ ...agent, enabled: false })
        return this.snapshot(cwd)
      }
      const nativeId = op === 'load' ? field(data.nativeId) : undefined
      if (
        nativeId &&
        !this.registry.saved.some((item) => item.cwd === cwd && item.agentId === agent.id && item.nativeId === nativeId)
      )
        throw new Error('Unknown session for workspace')
      if (
        nativeId &&
        [...this.sessions.values()].some(
          (item) =>
            item.cwd === cwd &&
            item.state.agentId === agent.id &&
            item.state.nativeId === nativeId &&
            !['failed', 'cancelled'].includes(item.state.status),
        )
      )
        throw new Error('Session already open')
      if (this.sessions.size + this.probes.size >= 16) throw new Error('Close unused ACP sessions first')
      const runtime = new AcpRuntime(cwd, agent, this.options)
      if (op === 'probe') {
        this.probes.set(runtime, agent.id)
        try {
          return { loadSession: await runtime.initialize() }
        } finally {
          runtime.stop()
          this.probes.delete(runtime)
        }
      }
      const state = runtime.state
      state.nativeId = nativeId
      this.sessions.set(state.id, runtime)
      void runtime
        .start(nativeId)
        .then((canLoad) => {
          if (!canLoad || state.status !== 'ready' || nativeId || !state.nativeId || this.closed) return
          if (
            this.registry.saved.some(
              (item) => item.cwd === cwd && item.agentId === agent.id && item.nativeId === state.nativeId,
            )
          )
            return
          const saved = [...this.registry.saved, { cwd, agentId: agent.id, nativeId: state.nativeId }]
          this.save({ agents: this.registry.agents, saved: saved.slice(-256) })
        })
        .catch((error) => runtime.stop('failed', String(error)))
      return structuredClone(state)
    }
    const runtime = this.sessions.get(field(data.sessionId))
    if (!runtime || runtime.cwd !== cwd) throw new Error('Unknown session for workspace')
    switch (op) {
      case 'prompt':
        runtime.prompt(field(data.text, 131072))
        break
      case 'cancel':
        runtime.cancel()
        break
      case 'permission':
        runtime.decide(field(data.requestId), data.allow === true)
        break
      case 'close':
        runtime.stop()
        this.sessions.delete(runtime.state.id)
        break
      default:
        throw new Error('Unknown ACP action')
    }
    return structuredClone(runtime.state)
  }

  close() {
    this.closed = true
    for (const runtime of this.sessions.values()) runtime.stop()
    for (const runtime of this.probes.keys()) runtime.stop()
    this.sessions.clear()
    this.probes.clear()
  }
}
