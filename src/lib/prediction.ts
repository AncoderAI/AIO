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
    if (!value && name === key) current = undefined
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
      if (!readPredictionEnabled()) current = undefined
      void syncPredictionEnabled()
    }
    if (event.key === null || event.key === key || event.key === draftKey) void syncInputPermission()
  })
}

export function useInputPredictionEnabled() { return useSyncExternalStore(subscribeInputPermission, inputReady, () => false) }

type Turn = { runtimeId: string; id: string; answer?: Prediction; pendingEnds: number; ended?: boolean }
let current: Turn | undefined
const listeners = new Set<(turn: Turn, finished: boolean) => void>()
export function subscribePrediction(listener: (turn: Turn, finished: boolean) => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function predictionCommand(runtimeId: string) {
  if (!readPredictionEnabled()) { current = undefined; return {} }
  const pendingEnds = current?.runtimeId === runtimeId ? current.pendingEnds + Number(!current.ended) : 0
  current = { runtimeId, id: crypto.randomUUID(), pendingEnds }
  for (const receive of listeners) receive(current, false)
  return { predictionId: current.id }
}

export function observePrediction(runtimeId: string, event: Record<string, unknown>) {
  const turn = current
  if (!turn || turn.runtimeId !== runtimeId) return
  if (['runtime_exit', 'error', 'transport_error', 'extension_error', 'abort'].includes(String(event.type))) {
    current = undefined
    return
  }
  if (event.type === 'auto_retry_start') {
    turn.answer = undefined
    turn.ended = false
  }
  if (event.type !== 'agent_end' && event.type !== 'message_end') return
  if (!readPredictionEnabled()) { current = undefined; return }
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
  if (!turn.answer) return
  current = undefined
  if (!event.error && !event.aborted && turn.answer) for (const receive of listeners) receive(turn, true)
}
