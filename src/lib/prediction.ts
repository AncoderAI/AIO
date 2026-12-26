import { useSyncExternalStore } from 'react'
import { partsFromAssistantMessage, record } from './events/parse'
import { parsePrediction, type Prediction } from './prediction-protocol'

export type { Prediction } from './prediction-protocol'

const key = 'aio.prediction.enabled'
const draftKey = 'aio.prediction.input'
const changed = 'aio-prediction-settings'
function read(name: string) {
  try {
    const value = window.localStorage.getItem(name)
    return value === null || value === 'true'
  } catch { return false }
}
function set(name: string, value: boolean) {
  try {
    window.localStorage.setItem(name, String(value))
    if (!value && name === key) turns.clear()
    if (name === key) void syncPredictionEnabled()
    void syncInputPermission()
    window.dispatchEvent(new Event(changed))
  } catch { /* Storage unavailable. Leave predictions off. */ }
}
export function subscribePredictionSettings(listener: () => void) {
  void syncPredictionEnabled()
  window.addEventListener(changed, listener)
  window.addEventListener('storage', listener)
  return () => {
    window.removeEventListener(changed, listener)
    window.removeEventListener('storage', listener)
  }
}
export function readPredictionEnabled() { return read(key) }
export function setPredictionEnabled(enabled: boolean) { set(key, enabled) }
export function usePredictionEnabled() { return useSyncExternalStore(subscribePredictionSettings, readPredictionEnabled, () => false) }
export function readInputPredictionEnabled() { return readPredictionEnabled() && read(draftKey) }
export function setInputPredictionEnabled(enabled: boolean) { set(draftKey, enabled) }

type SettingRequest = { bridge: typeof window.prime.headless; enabled: boolean }
let master: SettingRequest | undefined
let permission: (SettingRequest & { ready: boolean }) | undefined

async function syncPredictionEnabled() {
  const bridge = window.prime?.headless
  if (!bridge?.setPredictionEnabled) return
  const enabled = readPredictionEnabled()
  if (master?.bridge === bridge && master.enabled === enabled) return
  const request = { bridge, enabled }
  master = request
  try {
    await bridge.setPredictionEnabled(enabled)
  } catch {
    if (master === request) master = undefined
  }
}

async function syncInputPermission() {
  const bridge = window.prime?.headless
  if (!bridge?.setInputPredictionEnabled) return
  const enabled = readInputPredictionEnabled()
  if (permission?.bridge === bridge && permission.enabled === enabled) return
  const request = { bridge, enabled, ready: false }
  permission = request
  try {
    await bridge.setInputPredictionEnabled(enabled)
  } catch {
    if (permission !== request) return
    permission = undefined
    if (enabled && window.prime?.headless === bridge && readInputPredictionEnabled()) set(draftKey, false)
    return
  }
  if (permission !== request || !enabled) return
  request.ready = true
  window.dispatchEvent(new Event(changed))
}

function subscribeInputPermission(listener: () => void) {
  const unsubscribe = subscribePredictionSettings(listener)
  void syncInputPermission()
  return unsubscribe
}

function inputReady() {
  const bridge = window.prime?.headless
  return readInputPredictionEnabled() && (!bridge?.setInputPredictionEnabled
    || (permission?.bridge === bridge && permission.enabled && permission.ready))
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key === key) {
      if (!readPredictionEnabled()) turns.clear()
      void syncPredictionEnabled()
    }
    if (event.key === null || event.key === key || event.key === draftKey) void syncInputPermission()
  })
}

export function useInputPredictionEnabled() { return useSyncExternalStore(subscribeInputPermission, inputReady, () => false) }

type Turn = { session: string; scope?: string; runtimeId: string; id: string; answer?: Prediction; pendingEnds: number; ended?: boolean }
// Events identify a runtime. A remounted Composer knows its session file before
// runtime discovery finishes, so retain the latest turn for that session.
const turns = new Map<string, Turn>()

export function predictionSession(harness: string, cwd?: string, file?: string, runtime?: string) {
  return JSON.stringify([harness, cwd, file, file ? undefined : runtime])
}

export function predictionScope(model: string, worktree: string | undefined, effort: string) {
  return JSON.stringify([model, worktree, effort])
}

export function dismissPrediction(session: string) {
  for (const turn of turns.values()) {
    if (turn.session === session) turns.delete(turn.runtimeId)
  }
}

const listeners = new Set<(turn: Turn) => void>()
export function subscribePrediction(session: string, listener: (turn?: Turn) => void) {
  const receive = (turn: Turn) => {
    if (turn.session === session) listener(turns.get(turn.runtimeId))
  }
  listeners.add(receive)
  listener(Array.from(turns.values()).find((turn) => turn.session === session))
  return () => { listeners.delete(receive) }
}

export function predictionCommand(runtimeId: string, session = '', scope?: string) {
  if (!readPredictionEnabled()) { turns.clear(); return {} }
  const current = turns.get(runtimeId)
  const pendingEnds = current?.session === session && !current.ended ? current.pendingEnds + 1 : 0
  if (current && current.session !== session) {
    turns.delete(runtimeId)
    for (const receive of listeners) receive(current)
  }
  dismissPrediction(session)
  const turn = { session, scope, runtimeId, id: crypto.randomUUID(), pendingEnds }
  turns.set(runtimeId, turn)
  for (const receive of listeners) receive(turn)
  return { predictionId: turn.id }
}

export function observePrediction(runtimeId: string, event: Record<string, unknown>) {
  const turn = turns.get(runtimeId)
  if (!turn) return
  if ((event.type === 'agent_start' && turn.ended) || ['runtime_exit', 'error', 'transport_error', 'extension_error', 'abort'].includes(String(event.type))) {
    turns.delete(runtimeId)
    for (const receive of listeners) receive(turn)
    return
  }
  if (event.type === 'auto_retry_start') {
    turn.answer = undefined
    turn.ended = false
    for (const receive of listeners) receive(turn)
  }
  if (turn.ended && turn.answer) return
  if (event.type !== 'agent_end' && event.type !== 'message_end') return
  if (!readPredictionEnabled()) { turns.clear(); return }
  const message = event.type === 'agent_end' && Array.isArray(event.messages)
    ? event.messages.map(record).reverse().find((item) => item?.role === 'assistant')
    : record(event.message)
  const text = message?.role === 'assistant'
    ? partsFromAssistantMessage(message).flatMap((part) => part.type === 'text' ? [part.text] : []).join('')
    : ''
  const marker = /(?:^|\n)\[AIO prediction ([a-f0-9-]{36})\][^\n]*$/.exec(text.trimEnd())
  // Without a matching frame, older turns on this runtime finish first.
  if (event.type === 'agent_end' && turn.pendingEnds && marker?.[1] !== turn.id) {
    turn.pendingEnds--
    return
  }
  if (marker && marker[1] !== turn.id) return
  if (message?.role === 'assistant') {
    turn.answer = message.errorMessage || ['aborted', 'error', 'toolUse', 'length'].includes(String(message.stopReason))
      ? undefined : parsePrediction(text, turn.id)
  }
  if (event.type !== 'agent_end') return
  turn.ended = true
  if (event.error || event.aborted) turns.delete(runtimeId)
  else if (!turn.answer) return
  for (const receive of listeners) receive(turn)
}
