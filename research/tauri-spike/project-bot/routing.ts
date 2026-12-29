import type { BotDispatchAgent, BotDispatchModel, HeadlessProvider } from '../../../src/types/api'
import { defaultBotModel } from '../bot-model'
import { codexInputRate } from '../usage/pricing'
import { runSkill } from './tools'

type Selection = { agent?: HeadlessProvider; model?: string; reasoningEffort?: string }
type Evidence = {
  agents: BotDispatchAgent[]
  models(agent: HeadlessProvider): Promise<BotDispatchModel[]>
  available(): boolean
  exhausted(model: string): Promise<boolean | undefined>
  history: { agent: string; model?: string; task: string; status: string; generation: number; createdAt: string; updatedAt: string }[]
}

export async function recommend(cwd: string, signal: AbortSignal, data: Record<string, unknown>,
  selection: Selection, evidence: Evidence) {
  const { task, prefer, required = [] } = data
  if (typeof task !== 'string' || !task.trim()) throw new TypeError('Expected task category')
  const candidates = []
  for (const agent of evidence.agents) {
    if (selection.agent && selection.agent !== agent.id) continue
    if (agent.id === 'grok-build' && data.agent !== agent.id) continue
    const models = agent.ready ? await evidence.models(agent.id).catch(() => []) : []
    const fallback = defaultBotModel(agent.id) ?? agent.defaultModel
    const wanted = selection.model ?? (agent.id === 'codex' ? fallback : undefined)
    for (const model of models) {
      if (wanted && wanted !== model.id) continue
      const explicit = data.model === model.id
      const implicitAstra = /astra/i.test(model.id) || (model.route && /astra/i.test(model.description ?? ''))
      if (!explicit && ((agent.id === 'codex' && model.id !== defaultBotModel('codex'))
        || (agent.id !== 'codex' && (implicitAstra || (model.route && !model.description))))) continue
      const rate = agent.id === 'codex' ? codexInputRate(model.id) : undefined
      const exhausted = agent.id === 'omp' ? await evidence.exhausted(model.id) : undefined
      const samples = evidence.history.filter(row => row.task === task && row.agent === agent.id
        && row.model === model.id && row.status === 'idle' && row.generation === 1)
        .map(row => Date.parse(row.updatedAt) - Date.parse(row.createdAt)).filter(ms => Number.isFinite(ms) && ms > 0)
      candidates.push({ agent: agent.id, model: model.id, ready: agent.ready, admitted: evidence.available(),
        capabilities: ['named-task', ...(model.route ? ['gateway'] : [])],
        price: rate === undefined ? null : { value: rate, currency: 'USD', unit: 'million-input-tokens', source: 'usage/pricing' },
        quota: exhausted === true ? { value: 0, current: true, unit: 'requests', source: 'omp-quota' } : null,
        latency: samples.length ? { task, samples: samples.length, value: samples.reduce((a, b) => a + b) / samples.length, source: 'project-tasks' } : null,
      })
    }
  }
  return runSkill('routing', { selection, candidates, task, required, prefer }, cwd, signal)
}
