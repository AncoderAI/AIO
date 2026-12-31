import { mergeBotResult, projectBotOverview, type ProjectBotOverviewItem } from '../lib/project-bot'
import { ProjectDependencyGraph, type ProjectDependencyTask } from './ProjectDependencyGraph'
import { interruptedBotTurn } from '../lib/bot-interruption'
import { usePrediction } from '@/hooks/usePrediction'
import { interleaveSteeredInputs } from '../lib/steered-inputs'
import { Paperclip, Square, Send, X } from 'lucide-react'
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import type { BotChoice } from './BotSelector'
import { IconButton } from './ui'
import { CLAUDE_TURN_TIMEOUT_MESSAGE, HEADLESS_WORKTREE_BUSY_MESSAGE, errorMessage } from '@/lib/errors'
import { agentHandoffRequest, botHandoffRequest, buildAgentHandoffPrompt, buildBotHandoffPrompt, buildBotRecoveryPrompt, parseBotHandoff, restoredHandoffGoal } from '@/lib/bot-handoff'
import {
  buildPendingInputStorageKey,
  findPendingInputCandidates,
  getPendingInputActivityVersion,
  loadPendingInputs,
  loadPendingInputState,
  MAX_PROJECT_FILE_BYTES,
  registerActivePendingInput,
  removePendingInput,
  removePendingInputQueue,
  savePendingInputs,
  subscribePendingInputActivity,
  type PendingInput,
  type PendingBotHandoff,
  type PendingInputCandidate,
} from '@/lib/headless-pending-input'
import type { FilePreviewLink } from '@/lib/file-preview-link'
import type { AgentWorktreeRecord } from '@/types/api'
import { pasteIntoTextarea, preserveSelectionForRightClickPaste } from '@/lib/right-click-paste'
import { useI18n } from '@/lib/i18n'
import { projectBotConversationId } from '@/lib/project-bot'
import { useStableCallback } from '@/hooks/useStableCallback'
import { base64FromBuffer, isComposerImage, MAX_COMPOSER_FILE_COUNT, MAX_COMPOSER_IMAGE_SOURCE_BYTES, readPromptImage } from '@/hooks/useComposerImages'
import type { BotDispatchSummary, BotRecoveryResult, HeadlessActiveTurn, HeadlessJob, HeadlessProvider, HeadlessSession, HeadlessStartOptions, HeadlessTask, MessageEnterAction, PromptImage, SkillRecord } from '@/types/api'
import type { CodingActivity } from '@/types/coding'
import { AssistantReply } from './CodingActivityList'
import { HeadlessMessageActions } from './HeadlessMessageActions'
import { SelectedSkillChips, SlashSkillPicker, useSlashSkillPicker, withSelectedSkills } from './SlashSkillPicker'
import './HeadlessBotWorkspace.css'

interface HeadlessBotMessage {
  headlessJobId?: string
  restoredHandoffPrompt?: string
  assistantOffset?: number
  role: 'user' | 'assistant'
  provider?: HeadlessProvider
  text: string
  images?: MessageImage[]
  activities?: CodingActivity[]
  dispatchSummaries?: BotDispatchSummary[]
  timestamp?: number
  durationMs?: number
  textStartOffset?: number
  continuedFrom?: {
    textEnd: number
    activityIds: ReadonlySet<string>
    dispatchSummaryIds: ReadonlySet<string>
  }
  splitJobId?: string
  /** A queued input already placed at its live transcript position. */
  queuedMessageId?: number
}

type DraftImage = NonNullable<PendingInput['images']>[number]

function promptAttachments(items: DraftImage[] = [], projectBot: boolean) {
  const images: PromptImage[] = []
  const projectFiles: NonNullable<HeadlessStartOptions['projectFiles']> = []
  for (const item of items) {
    if (item.type === 'image') images.push({ type: item.type, mimeType: item.mimeType, data: item.data })
    else if (projectBot) projectFiles.push({ name: item.name, data: item.data })
  }
  return { ...(images.length ? { images } : {}), ...(projectFiles.length ? { projectFiles } : {}) }
}

interface RestoredImage {
  id: string
  name: string
  prompt: PromptImage
}

type MessageImage = DraftImage | RestoredImage

function isDraftImage(image: MessageImage): image is DraftImage {
  return 'data' in image
}

function restoredMessages(messages: HeadlessSession['messages'], provider: HeadlessProvider, bot: boolean): HeadlessBotMessage[] {
  return messages.map((message, messageIndex) => {
    const { images, ...content } = message
    const request = message.role === 'user' ? (bot ? botHandoffRequest : agentHandoffRequest)(content.text) : undefined
    return {
      ...content,
      ...(request !== undefined ? {
        text: request,
        restoredHandoffPrompt: content.text,
      } : {}),
      ...(message.role === 'assistant' ? { provider } : {}),
      ...(images?.length ? { images: images.map((prompt, imageIndex): RestoredImage => {
        const extension = prompt.mimeType.toLowerCase().split('/')[1] || 'image'
        return {
          id: `restored-${message.timestamp ?? messageIndex}-${imageIndex}`,
          name: `image-${imageIndex + 1}.${extension}`,
          prompt,
        }
      }) } : {}),
    }
  })
}

function ImagePreview({ image, onRemove }: { image: MessageImage; onRemove?(): void }) {
  const { t } = useI18n()
  const prompt = isDraftImage(image) ? image : image.prompt
  const url = prompt.type === 'image' ? `data:${prompt.mimeType};base64,${prompt.data}` : undefined
  return <span className={url ? 'headless-image-preview' : undefined} title={image.name}>
    {url ? <img src={url} alt={image.name} /> : <span>{image.name}</span>}
    {onRemove ? <IconButton size="small" label={t('composer.attachments.removeNamed', { name: image.name })} onClick={onRemove}><X size={12} /></IconButton> : null}
  </span>
}

interface QueuedMessage {
  id: number
  /** Only input submitted after the receiving job started can steer its first turn. */
  handoffJobId?: string
  persistenceId?: string
  text: string
  images?: DraftImage[]
  attachmentNames?: string[]
  submittedAt?: number
  deliveryUncertain?: boolean
  /** Accepted by the running provider's native steering channel. */
  steered?: boolean
  /** The running job whose assistant bubble was split around this input. */
  embeddedJobId?: string
}

interface BotHandoffRequest {
  instruction?: QueuedMessage
  target: HeadlessProvider
}

interface HeadlessBotScope {
  recoveryWarning?: string
  draft: string
  selectedSkills?: SkillRecord[]
  images?: DraftImage[]
  messages: HeadlessBotMessage[]
  resume?: string
  botConversationId?: string
  job?: HeadlessJob
  modelRoute?: string
  processing?: boolean
  waitingForWorktree?: boolean
  waitingForWorktreeReason?: 'starting' | 'running'
  error?: string
  queued?: QueuedMessage[]
  queuePaused?: boolean
  /** A turn persisted as running that the restored queue must not race. */
  restoredJobId?: string
  /** Set when this renderer adopted a host turn it did not start. */
  adoptedJobId?: string
  pendingDelivery?: QueuedMessage
  olderCursor?: string
  loadingOlder?: boolean
  history?: { session: HeadlessSession; loadedCount: number }
  handoffRequest?: BotHandoffRequest
  handoff?: BotHandoffRequest & { from: HeadlessProvider; awaitingFirstTurn: boolean }
  handoffConflict?: boolean
  handoffBlocked?: boolean
}

type ScopeMap = Record<string, HeadlessBotScope>

function handoffHistory(scope: HeadlessBotScope) {
  const messages = scope.messages.filter(({ queuedMessageId, text }) => text.trim()
    && (queuedMessageId === undefined || (queuedMessageId !== scope.pendingDelivery?.id
      && !scope.queued?.some(({ id }) => id === queuedMessageId))))
  const first = messages.find(({ role }) => role === 'user')
  const original = first?.restoredHandoffPrompt && restoredHandoffGoal(first.restoredHandoffPrompt)
  const goal = original ? { role: 'user' as const, text: original } : first
  const recent = messages.slice(-2).filter((message) => message !== goal)
  return (goal ? [goal, ...recent] : recent)
    .map(({ role, text }) => ({ role, text: text.slice(0, 4000) }))
}

// A hidden project's tabs consume the same host response. Keep retries on one
// timer so even an immediately resolved bridge call is shared on each tick.
const hiddenQueries = new Map<string, {
  result: Promise<HeadlessActiveTurn[]>
  settled: Set<string>
}>()
const hiddenRetries = new Set<() => void>()
let hiddenTimer: number | undefined

function queryHiddenTurns(projectId: string, active: (id: string) => Promise<HeadlessActiveTurn[]>) {
  const pending = hiddenQueries.get(projectId)
  if (pending) return pending.result
  // A new effect can join this same request after a completion event.
  // Discard only obsolete jobs, retaining results for the other tabs.
  const settled = new Set<string>()
  const result = active(projectId)
    .then((turns) => turns.filter((turn) => !turn.job || !settled.has(turn.job.id)))
    .finally(() => hiddenQueries.delete(projectId))
  hiddenQueries.set(projectId, { result, settled })
  return result
}

function retryHiddenTurn(retry: () => void) {
  hiddenRetries.add(retry)
  hiddenTimer ??= window.setTimeout(() => {
    hiddenTimer = undefined
    const retries = [...hiddenRetries]
    hiddenRetries.clear()
    for (const callback of retries) callback()
  }, 2_000)
  return () => {
    hiddenRetries.delete(retry)
    if (!hiddenRetries.size) {
      window.clearTimeout(hiddenTimer)
      hiddenTimer = undefined
    }
  }
}

interface HistoryReadingPosition {
  anchor: string
  offset: number
  occurrenceFromEnd: number
}

const HISTORY_POSITION_PREFIX = 'aio:headless-history-position:v1:'
const HISTORY_RENDER_PAGE = 40
const MAX_AUTO_RESTORE_PAGES = 3
const historyMessageKeyCache = new WeakMap<HeadlessBotMessage, string>()

function historyMessageKey(message: HeadlessBotMessage): string {
  const cached = historyMessageKeyCache.get(message)
  if (cached !== undefined) return cached
  const sample = message.text.length > 2_048
    ? `${message.text.slice(0, 1_024)}${message.text.slice(-1_024)}`
    : message.text
  let hash = 2_166_136_261
  for (let index = 0; index < sample.length; index++) hash = Math.imul(hash ^ sample.charCodeAt(index), 16_777_619)
  const key = `${message.role}:${message.timestamp ?? ''}:${message.text.length}:${(hash >>> 0).toString(36)}`
  historyMessageKeyCache.set(message, key)
  return key
}

function loadHistoryReadingPosition(storage: Storage, key: string): HistoryReadingPosition | undefined {
  try {
    const value: unknown = JSON.parse(storage.getItem(key) ?? 'null')
    if (!value || typeof value !== 'object') return undefined
    const { anchor, offset, occurrenceFromEnd } = value as Record<string, unknown>
    return typeof anchor === 'string' && Number.isFinite(offset)
      ? { anchor, offset: Number(offset), occurrenceFromEnd: Number.isSafeInteger(occurrenceFromEnd) && Number(occurrenceFromEnd) >= 0 ? Number(occurrenceFromEnd) : 0 }
      : undefined
  } catch {
    return undefined
  }
}

function saveHistoryReadingPosition(storage: Storage, key: string, position?: HistoryReadingPosition): void {
  try {
    if (position) {
      const serialized = JSON.stringify(position)
      if (storage.getItem(key) !== serialized) storage.setItem(key, serialized)
    } else if (storage.getItem(key) !== null) storage.removeItem(key)
  } catch {
    // Browsing history remains usable when private storage is unavailable.
  }
}

function scopeKey(projectId: string | undefined, cwd: string | undefined, choice: BotChoice | 'grok-build' | 'pi', role: 'bot' | 'ordinary'): string | undefined {
  return projectId && cwd && choice !== 'none' ? `${projectId}\0${cwd}\0${choice}\0${role}` : undefined
}

/** Worktree paths are compared case-insensitively with trailing separators ignored. */
function sameCwd(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false
  const normalize = (value: string) => value.trim().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase()
  return normalize(left) === normalize(right)
}

function updateAssistant(messages: HeadlessBotMessage[], job: HeadlessJob): HeadlessBotMessage[] {
  const next = [...messages]
  const last = next.at(-1)
  const activities = job.activities ?? job.tools?.map((tool): CodingActivity => {
    const status = tool.status === 'running' && job.status !== 'running' ? 'interrupted' : tool.status
    return /^(bash|powershell|shell)$/i.test(tool.name)
      ? { id: tool.id, kind: 'command', command: tool.name, output: '', status, textOffset: tool.textOffset }
      : { ...tool, kind: 'tool', status }
  })
  const continuedFrom = last?.continuedFrom
  const startOffset = job.textStartOffset ?? 0
  const skip = Math.max(0, (continuedFrom?.textEnd ?? 0) - startOffset)
  const byId = continuedFrom && activities ? new Map(activities.map((activity) => [activity.id, activity])) : undefined
  if (byId) {
    for (const [index, message] of next.entries()) {
      if (message.splitJobId !== job.id) continue
      next[index] = { ...message, activities: message.activities?.map((activity) => {
        const updated = byId.get(activity.id)
        return updated ? { ...updated, textOffset: activity.textOffset } : activity
      }) }
    }
  }
  const value: HeadlessBotMessage = {
    role: 'assistant', text: job.text.slice(skip), provider: job.pluginId, headlessJobId: job.id,
    dispatchSummaries: (continuedFrom
      ? job.dispatchSummaries?.filter(({ id }) => !continuedFrom.dispatchSummaryIds.has(id))
      : job.dispatchSummaries) ?? (continuedFrom ? undefined : last?.dispatchSummaries),
    continuedFrom,
    textStartOffset: Math.max(0, startOffset - (continuedFrom?.textEnd ?? 0)) || undefined,
    activities: (continuedFrom && activities
      ? activities.filter((activity) => !continuedFrom.activityIds.has(activity.id))
        .map((activity) => ({ ...activity, textOffset: Math.max(0, (activity.textOffset ?? skip) - skip) }))
      : activities) ?? (last?.role === 'assistant' ? last.activities : undefined),
    timestamp: job.completedAt,
    durationMs: job.startedAt !== undefined && job.completedAt !== undefined ? Math.max(0, job.completedAt - job.startedAt) : undefined,
  }
  if (last?.role === 'assistant') next[next.length - 1] = value
  else next.push(value)
  return next
}

function insertLiveFollowUp(
  messages: HeadlessBotMessage[],
  message: QueuedMessage,
  job: HeadlessJob | undefined,
): { messages: HeadlessBotMessage[]; message: QueuedMessage } {
  const last = messages.at(-1)
  if (job?.status !== 'running' || last?.role !== 'assistant') return { messages, message }
  const activities = job.activities ?? job.tools
  const continuedFrom = {
    textEnd: (job.textStartOffset ?? 0) + job.text.length,
    activityIds: new Set(activities?.map(({ id }) => id) ?? []),
    dispatchSummaryIds: new Set(job.dispatchSummaries?.map(({ id }) => id) ?? []),
  }
  return {
    message: { ...message, embeddedJobId: job.id },
    messages: [
      ...messages.slice(0, -1),
      { ...last, splitJobId: job.id },
      {
        role: 'user', text: message.text, images: message.images,
        timestamp: message.submittedAt, queuedMessageId: message.id,
      },
      { role: 'assistant', text: '', provider: job.pluginId, continuedFrom, splitJobId: job.id },
    ],
  }
}

function removeLiveFollowUp(messages: HeadlessBotMessage[], queuedMessageId: number): HeadlessBotMessage[] {
  const index = messages.findIndex((message) => message.queuedMessageId === queuedMessageId)
  const before = messages[index - 1]
  const after = messages[index + 1]
  if (index < 1 || before?.role !== 'assistant' || after?.role !== 'assistant') {
    return messages.filter((message) => message.queuedMessageId !== queuedMessageId)
  }
  const activityIds = new Set(before.activities?.map(({ id }) => id))
  const activities = [
    ...(before.activities ?? []),
    ...(after.activities ?? []).filter(({ id }) => !activityIds.has(id)).map((activity) => ({
      ...activity,
      textOffset: activity.textOffset === undefined ? undefined : before.text.length + activity.textOffset,
    })),
  ]
  const dispatchSummaryIds = new Set(before.dispatchSummaries?.map(({ id }) => id))
  const dispatchSummaries = [
    ...(before.dispatchSummaries ?? []),
    ...(after.dispatchSummaries ?? []).filter(({ id }) => !dispatchSummaryIds.has(id)),
  ]
  const merged: HeadlessBotMessage = {
    ...after,
    text: before.text + after.text,
    activities: activities.length ? activities : undefined,
    dispatchSummaries: dispatchSummaries.length ? dispatchSummaries : undefined,
    textStartOffset: before.textStartOffset,
    continuedFrom: before.continuedFrom,
    splitJobId: before.splitJobId ?? after.splitJobId,
  }
  return [...messages.slice(0, index - 1), merged, ...messages.slice(index + 2)]
}

export interface HeadlessBotWorkspaceHandle {
  cancel(): Promise<boolean>
  requestHandoff(target: HeadlessProvider): void
  latestMessages(): readonly HeadlessBotMessage[]
}

const PROVIDER_NAMES = { pi: 'PI', omp: 'OMP', claude: 'Claude Code', codex: 'Codex', 'grok-build': 'Grok Build' } as const

type ApprovalCheck = { revision: number; recheck(): number }

type OverviewAction = 'continue' | 'approval' | 'pause' | 'takeover'

function BotResultCard({ item, chinese, onAction, onOpenOriginalSession, approvalCheck }: {
  approvalCheck: ApprovalCheck
  item: ProjectBotOverviewItem
  chinese: boolean
  onAction(action: OverviewAction, item: ProjectBotOverviewItem): void
  onOpenOriginalSession?(sessionId: string, cwd?: string): boolean | Promise<boolean>
}) {
  const [expanded, setExpanded] = useState(false)
  const row = item.latest
  const [decisionState, setDecisionState] = useState<{ id: string; message: string; retryAfter?: number }>()
  const currentDecision = decisionState?.id === row.approvalId ? decisionState : undefined
  const handled = !!currentDecision && (currentDecision.retryAfter === undefined || approvalCheck.revision < currentDecision.retryAfter)
  const decide = async (decision: 'approve' | 'reject') => {
    const submit = window.prime?.headless?.decideProjectApproval
    if (!row.approvalId || !row.approval || !submit || handled) return
    const id = row.approvalId
    setDecisionState({ id, message: chinese ? '提交中' : 'Submitting' })
    const finish = (message: string) => setDecisionState(current => current?.id === id ? { id, message } : current)
    try {
      await submit(row.approval.projectId, row.approvalId, decision)
      finish(chinese ? '已提交' : 'Submitted')
    } catch {
      const retryAfter = approvalCheck.recheck()
      setDecisionState(current => current?.id === id ? { id, retryAfter,
        message: chinese ? '未确认提交，正在重新读取审批' : 'Submission unconfirmed. Checking approval…' } : current)
    }
  }
  const textRow = [...item.rows].reverse().find(({ result, error }) => result || error)
  const text = textRow?.result || textRow?.error || ''
  const preview = text.length > 140 ? `${text.slice(0, 140)}…` : text
  const status = item.status === 'resolved' ? (chinese ? '已解决' : 'Resolved')
    : item.status === 'review' ? (chinese ? '已完成待验收' : 'Completed, awaiting review')
      : item.status === 'running' ? (chinese ? '执行中' : 'Running')
        : item.status === 'idle' ? (chinese ? '空闲待验收' : 'Idle, awaiting review')
          : (chinese ? '需要处理' : 'Needs attention')
  const source = item.sources.map((value) => value === 'bot' ? 'Bot' : 'Agent').join(' + ')
  const activate = async (action: OverviewAction) => {
    if (action === 'approval' && row.approvalId && row.approval) {
      setExpanded(true)
      return
    }
    try {
      if ((action === 'continue' || action === 'approval') && row.sessionId && onOpenOriginalSession
        && await onOpenOriginalSession(row.sessionId, row.cwd)) return
    } catch {
      // Keep the user in the coordinator and fall back to a host-routed request.
    }
    onAction(action, item)
  }
  return <article className="headless-bot-result" data-testid="project-bot-overview-item">
    <details open={expanded} onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>
        {item.task} · {source} · {status}
        {!expanded && preview ? <small>{preview}</small> : null}
      </summary>
      {expanded ? <>
        <small>{PROVIDER_NAMES[row.agent]}{row.model ? ` · ${row.model}` : ''}</small>
        {row.approval && row.approvalId ? <section key={row.approvalId}>
          <strong>{row.approval.action}</strong>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{row.approval.resource}</pre>
          <p>{row.approval.risk}</p>
          <button type="button" disabled={handled} className="button button--compact" onClick={() => void decide('reject')}>{chinese ? '拒绝' : 'Reject'}</button>
          <button type="button" disabled={handled} className="button button--compact" onClick={() => void decide('approve')}>{chinese ? '批准一次' : 'Approve once'}</button>
          <small role="status">{handled ? currentDecision?.message : currentDecision
            ? (chinese ? '审批仍待处理，请重新选择' : 'Approval still pending. Choose again.') : ''}</small>
        </section> : null}
        {row.decisionReason ? <small>{chinese ? '决策依据' : 'Decision basis'}: {row.decisionReason}</small> : null}
        {row.sessionId || row.cwd ? <small>{chinese ? '原会话' : 'Original session'}: {[row.sessionId, row.cwd].filter(Boolean).join(' · ')}</small> : null}
        <small><time dateTime={row.updatedAt}>{new Date(row.updatedAt).toLocaleString(chinese ? 'zh-CN' : 'en')}</time></small>
        {row.error ? <p>{row.error}</p> : null}
        {row.result ? <p>{row.result}</p> : null}
        {item.status !== 'resolved' && item.status !== 'running' ? <small>{item.canContinue
          ? (chinese ? '可沿用原会话继续' : 'Can continue in the original session')
          : (chinese ? '无法沿用原会话继续' : 'Cannot continue in the original session')}</small> : null}
      </> : null}
    </details>
    <div className="headless-bot-result__actions">
      {item.canContinue ? <button type="button" className="button button--compact" data-testid="project-bot-overview-continue"
        onClick={() => void activate('continue')}>{chinese ? '继续任务' : 'Continue'}</button> : null}
      <button type="button" className="button button--compact" data-testid="project-bot-overview-approval"
        onClick={() => void activate('approval')}>{item.approvalId ? (chinese ? '处理审批' : 'Review approval') : (chinese ? '原会话 / 审批' : 'Session / approval')}</button>
      {item.status === 'running' ? <button type="button" className="button button--compact" data-testid="project-bot-overview-pause"
        onClick={() => onAction('pause', item)}>{chinese ? '暂停派发' : 'Pause dispatch'}</button> : null}
      {item.status !== 'resolved' ? <button type="button" className="button button--compact" data-testid="project-bot-overview-takeover"
        onClick={() => onAction('takeover', item)}>{chinese ? '接管' : 'Take over'}</button> : null}
    </div>
  </article>
}

function LegacyBotResultCard({ row, chinese }: { row: BotRecoveryResult; chinese: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const text = row.result || row.error || ''
  const preview = text.length > 140 ? `${text.slice(0, 140)}…` : text
  const status = row.status === 'completed' ? (chinese ? '已完成' : 'Completed')
    : row.status === 'running' ? (chinese ? '执行中' : 'Running')
      : row.status === 'idle' ? (chinese ? '空闲待验收' : 'Idle, awaiting review')
        : row.status === 'interrupted' ? (chinese ? '中断待核对' : 'Interrupted') : (chinese ? '失败' : 'Failed')
  const source = row.source === 'bot' ? 'Bot' : 'Agent'
  return <details className="headless-bot-result" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary>
      {row.task} · {source} · {PROVIDER_NAMES[row.agent]} · {chinese ? `第 ${row.generation} 轮` : `Turn ${row.generation}`} · {status}
      {!expanded && preview ? <small>{preview}</small> : null}
    </summary>
    {expanded ? <>
      {row.model ? <small>{row.model}</small> : null}
      {row.cwd ? <small>{row.cwd}</small> : null}
      <small><time dateTime={row.updatedAt}>{new Date(row.updatedAt).toLocaleString(chinese ? 'zh-CN' : 'en')}</time></small>
      {row.error ? <p>{row.error}</p> : null}
      {row.result ? <p>{row.result}</p> : null}
      {row.status !== 'completed' && row.status !== 'running' ? <small>{row.canContinue
        ? (chinese ? '可沿用原会话继续' : 'Can continue in the original session')
        : (chinese ? '无法沿用原会话继续' : 'Cannot continue in the original session')}</small> : null}
    </> : null}
  </details>
}

function projectBotResultRows(rows: readonly BotRecoveryResult[]): BotRecoveryResult[] {
  const unique = new Map<string, BotRecoveryResult>()
  for (const row of rows) mergeBotResult(unique, row)
  return [...unique.values()].sort((left, right) => left.updatedAt.localeCompare(right.updatedAt)
    || left.task.localeCompare(right.task) || left.generation - right.generation)
}

function BotTaskResults({ projectId, cwd, conversationId, empty, onAction, overview, onOpenOriginalSession, onEdit }: {
  onEdit(task: string): void
  projectId: string; cwd: string; conversationId: string; empty: ReactNode
  onAction(action: OverviewAction, item: ProjectBotOverviewItem): void
  overview: boolean
  onOpenOriginalSession?(sessionId: string, cwd?: string): boolean | Promise<boolean>
}) {
  const { locale } = useI18n()
  const chinese = locale === 'zh-CN'
  const [rows, setRows] = useState<BotRecoveryResult[]>([])
  const requestedCheck = useRef(0)
  const [checked, setChecked] = useState(0)
  const [graph, setGraph] = useState<ProjectDependencyTask[]>([])
  const graphRoot = useRef<HTMLDivElement>(null)
  const [failure, setFailure] = useState('')
  const retry = useRef<() => void>(undefined)
  useEffect(() => {
    const api = window.prime?.headless
    if (!api?.listBotResults) return
    let active = true
    let loading = false
    let refreshAgain = false
    const refresh = async () => {
      if (loading) { refreshAgain = true; return }
      loading = true
      do {
        refreshAgain = false
        try {
          const revision = requestedCheck.current
          const results = await api.listBotResults!(projectId, cwd, conversationId)
          if (!active || revision !== requestedCheck.current) continue
          setRows(projectBotResultRows(results))
          setChecked(revision)
          setGraph([])
          setFailure('')
          if (overview && api.projectDependencies) {
            const nodes = await api.projectDependencies(projectId, cwd, conversationId)
            if (active && revision === requestedCheck.current) setGraph(nodes)
          }
        } catch (error) {
          if (active) {
            setGraph([])
            setFailure(errorMessage(error))
          }
        }
      } while (active && refreshAgain)
      loading = false
    }
    retry.current = () => void refresh()
    const unsubscribe = api.onBotResultsChanged?.(retry.current)
    void refresh()
    return () => { active = false; retry.current = undefined; unsubscribe?.() }
  }, [projectId, cwd, conversationId, overview])
  return <>
    {failure ? <div role="alert" className="headless-bot-workspace__error">
      {failure} <button type="button" onClick={() => retry.current?.()}>{chinese ? '重新读取' : 'Retry'}</button>
    </div> : null}
    {overview && graph.length > 0 && <div ref={graphRoot}>
      <ProjectDependencyGraph tasks={graph} locale={locale} onEditDependencies={onEdit} onLocate={id => {
        const target = Array.from(graphRoot.current?.querySelectorAll<HTMLElement>('[data-task-id]') ?? [])
          .find(node => node.dataset.taskId === id)
        target?.scrollIntoView?.({ block: 'nearest' })
        target?.querySelector<HTMLButtonElement>(':scope > button')?.focus()
      }} />
    </div>}
    {rows.length ? overview
      ? <ProjectBotOverviewView approvalCheck={{ revision: checked, recheck() {
          const revision = ++requestedCheck.current
          retry.current?.()
          return revision
        } }} rows={rows} chinese={chinese} onAction={onAction} onOpenOriginalSession={onOpenOriginalSession} />
      : <section className="headless-bot-results" aria-label={chinese ? '子任务结果' : 'Child task results'}>
      <small className="headless-bot-results__summary">{chinese
        ? `${rows.filter(({ status }) => status === 'completed').length} 项完成 · ${rows.filter(({ status }) => status === 'failed' || status === 'interrupted').length} 项失败或中断 · ${rows.filter(({ status }) => status === 'running' || status === 'idle').length} 项执行中或待验收`
        : `${rows.filter(({ status }) => status === 'completed').length} completed · ${rows.filter(({ status }) => status === 'failed' || status === 'interrupted').length} failed or interrupted · ${rows.filter(({ status }) => status === 'running' || status === 'idle').length} active or awaiting review`}</small>
      {rows.map((row) => <LegacyBotResultCard key={`${row.source ?? 'agent'}:${row.id}:${row.generation}`} row={row} chinese={chinese} />)}
    </section>
      : !failure ? empty : null}
  </>
}

function ProjectBotOverviewView({ rows, chinese, onAction, onOpenOriginalSession, approvalCheck }: {
  approvalCheck: ApprovalCheck
  rows: readonly BotRecoveryResult[]
  chinese: boolean
  onAction(action: OverviewAction, item: ProjectBotOverviewItem): void
  onOpenOriginalSession?(sessionId: string, cwd?: string): boolean | Promise<boolean>
}) {
  const overview = projectBotOverview(rows)
  return <section className="headless-bot-results" data-testid="project-bot-overview" aria-label={chinese ? '项目工作总览' : 'Project work overview'}>
    <small className="headless-bot-results__summary">{chinese
      ? `${overview.counts.resolved} 项已解决 · ${overview.counts.review} 项待验收 · ${overview.counts.attention} 项需处理 · ${overview.counts.running} 项执行中 · ${overview.counts.idle} 项空闲`
      : `${overview.counts.resolved} resolved · ${overview.counts.review} awaiting review · ${overview.counts.attention} need attention · ${overview.counts.running} running · ${overview.counts.idle} idle`}</small>
    {overview.items.map((item) => <BotResultCard approvalCheck={approvalCheck} key={item.key} item={item} chinese={chinese} onAction={onAction}
      onOpenOriginalSession={onOpenOriginalSession} />)}
  </section>
}

// A live turn can acquire its first history row after its prediction has arrived.
function usePredictionHistoryScope(base: string, session?: HeadlessSession, resume?: string, conversation?: string) {
  const id = session?.id
  const [previous, setPrevious] = useState({ base, id, resume, conversation, revision: 0 })
  let revision = previous.revision
  if (previous.base !== base || previous.id !== id) {
    const firstHistory = previous.base === base && !previous.id && session
      && (session.botConversationId
        ? session.botConversationId === previous.conversation
        : previous.resume && session.resume === previous.resume)
    if (!firstHistory) revision++
  }
  if (previous.base !== base || previous.id !== id || previous.resume !== resume || previous.conversation !== conversation) {
    setPrevious({ base, id, resume, conversation, revision })
  }
  return JSON.stringify([base, revision])
}

export const HeadlessBotWorkspace = forwardRef<HeadlessBotWorkspaceHandle, {
  tabId?: string
  readOnly?: boolean
  onRecoverWorktree?(): Promise<false | { mergeHistory?: string; recoveryWarning?: string }>
  onRequestWorktree?(baseBranch?: string): Promise<AgentWorktreeRecord>
  onReplaceWorktree?(baseBranch: string): Promise<AgentWorktreeRecord>
  preparing?: boolean
  preparationError?: string
  projectId?: string
  cwd?: string
  ownerProjectId?: string
  sourceCwd?: string
  worktreeId?: string
  sourceBranch?: string
  createdFrom?: string
  choice: BotChoice | 'grok-build' | 'pi'
  model?: string
  codexReasoningEffort?: string
  resolveModelRoute?(provider: HeadlessProvider, fallback?: string): Promise<string | undefined>
  role?: 'bot' | 'ordinary'
  botPicker?: ReactNode
  skills?: SkillRecord[]
  onEnableSkill?(path: string): Promise<string | undefined>
  available?: boolean
  /** Why the selected provider cannot accept a turn, when it is unavailable. */
  unavailableDetail?: string
  messageEnterAction?: MessageEnterAction | 'send' | 'newline'
  needsValidation?: boolean
  preview?: boolean
  visible?: boolean
  showEmpty?: boolean
  initialSession?: HeadlessSession
  initialResume?: string
  botConversationId?: string
  onBotHandoff?(target: HeadlessProvider): void
  handoffProviders?: HeadlessProvider[]
  onBotConversationIdChange?(conversationId: string): void
  onResumeChange?(resume: string): void
  onRunningChange?(running: boolean, route?: string): void
  onDraftContentChange?(hasContent: boolean): void
  onMessageAccepted?(text: string): void
  onOpenFileLink?(cwd: string, file: FilePreviewLink): void
  onOpenOriginalSession?(sessionId: string, cwd?: string): boolean | Promise<boolean>
}>(function HeadlessBotWorkspace({
  tabId,
  readOnly = false,
  onRecoverWorktree,
  onRequestWorktree,
  onReplaceWorktree,
  preparing = false,
  preparationError,
  projectId,
  cwd,
  ownerProjectId,
  sourceCwd,
  worktreeId,
  sourceBranch,
  createdFrom,
  choice,
  model,
  codexReasoningEffort,
  resolveModelRoute,
  role = 'ordinary',
  botPicker,
  skills, onEnableSkill,
  available = true,
  unavailableDetail,
  messageEnterAction = 'send',
  needsValidation = false,
  preview = false,
  visible = true,
  showEmpty = true,
  initialSession,
  initialResume,
  botConversationId,
  onBotHandoff,
  handoffProviders,
  onBotConversationIdChange,
  onResumeChange,
  onRunningChange,
  onDraftContentChange,
  onMessageAccepted,
  onOpenFileLink,
  onOpenOriginalSession,
}, forwardedRef) {
  const { locale, t } = useI18n()
  const openFileLink = useMemo(() => cwd && onOpenFileLink
    ? (file: FilePreviewLink) => onOpenFileLink(cwd, file)
    : undefined, [cwd, onOpenFileLink])
  const handoffEnabled = !readOnly && Boolean(onBotHandoff)
  const key = tabId ?? (handoffEnabled && projectId && cwd
    ? JSON.stringify([projectId, cwd, role, botConversationId])
    : scopeKey(projectId, cwd, choice, role))
  const [editing, setEditing] = useState<{ key: string; index: number; text: string }>()
  const [actionError, setActionError] = useState<{ key: string; message: string }>()
  const recoveredHistory = useRef<{ mergeHistory?: string; recoveryWarning?: string } | undefined>(undefined)
  const recoveryPending = useRef(false)
  const [recovering, setRecovering] = useState(false)
  const [hostReconciledKey, setHostReconciledKey] = useState<string>()
  const [recoveryCandidates, setRecoveryCandidates] = useState<PendingInputCandidate[]>([])
  const projectBot = role === 'bot' && ownerProjectId !== undefined && botConversationId === projectBotConversationId(ownerProjectId)
  const historyResume = projectBot && initialSession
    ? initialSession.pluginId === choice ? initialSession.resume : undefined
    : initialSession?.resume ?? initialResume
  const draftProjectId = readOnly && !onRecoverWorktree ? undefined : ownerProjectId ?? projectId ?? initialSession?.projectId
  const handoffIdentity = (id: string) => JSON.stringify(['handoff', projectId, cwd, tabId, id])
  const restoreScope = (): ScopeMap => {
    if (!key) return {}
    const id = role === 'bot' ? botConversationId ?? initialSession?.botConversationId : tabId ?? (cwd ? `workspace:${cwd}` : undefined)
    const saved = handoffEnabled && draftProjectId && projectId && cwd && id && choice !== 'none'
      ? loadPendingInputState(window.localStorage, buildPendingInputStorageKey(role, draftProjectId, handoffIdentity(id), choice), choice).handoff
      : undefined
    if (!saved && !initialSession && !initialResume) return {}
    const session = saved && ((role === 'bot' && initialSession?.botConversationId !== id) || initialSession?.cwd !== cwd
      || initialSession?.pluginId !== saved.from) ? undefined : initialSession
    const messages = session?.messages.length
      ? restoredMessages(session.messages, session.pluginId, role === 'bot') : saved?.history ?? []
    return { [key]: {
      draft: '',
      messages,
      resume: saved ? undefined : historyResume,
      botConversationId: role === 'bot' ? saved ? id : session?.botConversationId : undefined,
      olderCursor: session?.olderCursor,
      history: session ? { session, loadedCount: messages.length } : undefined,
      handoff: saved && choice !== 'none'
        ? { from: saved.from, target: choice, awaitingFirstTurn: true } : undefined,
    } }
  }
  const [scopes, renderScopes] = useState<ScopeMap>(restoreScope)
  // Events can run back-to-back before React commits, or immediately unmount.
  // Compute each transition once and let React render the resulting snapshot.
  const latestScopes = useRef(scopes)
  const setScopes = (update: (current: ScopeMap) => ScopeMap) => {
    latestScopes.current = update(latestScopes.current)
    renderScopes(latestScopes.current)
  }
  const readingImages = useRef(new Map<string, Promise<void>>())
  const projectFilePicker = useRef<HTMLInputElement>(null)
  const tasks = useRef(new Map<string, HeadlessTask>())
  const generatedBotConversationId = useRef<string | undefined>(undefined)
  const inFlight = useRef(new Set<string>())
  const startingTasks = useRef(new Map<string, AbortController>())
  const inputOffers = useRef<{
    jobId: string
    steering: Set<string>
    declined: Set<string>
    offered: Set<string>
    attempts: Map<string, number>
  } | undefined>(undefined)
  /** Inputs accepted by native steering, grouped by the turn that accepted them. */
  const steeredDeliveries = useRef(new Map<string, Set<string>>())
  const [offerRetryTick, setOfferRetryTick] = useState(0)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const hydratedStorageKeys = useRef(new Set<string>())
  const skipStorageSave = useRef(new Set<string>())
  const activePendingStorage = useRef<{ key: string; projectId: string; provider: string; workspace: string } | undefined>(undefined)
  const confirmedDeliveries = useRef(new Set<string>())
  /** Host jobs this renderer stopped explicitly; never re-adopt them while they settle. */
  const ignoredJobs = useRef(new Set<string>())
  const pendingCancels = useRef(new Map<string, { promise: Promise<boolean>; resolve(value: boolean): void }>())
  const queueSequence = useRef(0)
  const restoreInput = (entry: PendingInput): QueuedMessage => {
    const missing = entry.attachmentNames?.some((name, index) => entry.images?.[index]?.name !== name)
      || (!projectBot && entry.images?.some((item) => item.type === 'file'))
    return {
      id: ++queueSequence.current,
      persistenceId: entry.id,
      text: entry.text,
      submittedAt: entry.submittedAt,
      images: missing ? undefined : entry.images,
      attachmentNames: entry.attachmentNames,
      deliveryUncertain: entry.status === 'uncertain' || Boolean(missing),
    }
  }
  const composing = useRef(false)
  const draftRef = useRef<HTMLTextAreaElement>(null)
  const runningChangeRef = useRef(onRunningChange)
  const pendingInputActivityVersion = useSyncExternalStore(
    subscribePendingInputActivity,
    getPendingInputActivityVersion,
    getPendingInputActivityVersion,
  )
  runningChangeRef.current = onRunningChange
  // The default composer stays mounted while projects change or finish loading.
  useLayoutEffect(() => {
    if (!key || tabId || !handoffEnabled || latestScopes.current[key]) return
    const restored = restoreScope()[key]
    if (restored) setScopes((current) => ({ ...current, [key]: restored }))
  }, [key, tabId, handoffEnabled, choice])
  const scope = key ? scopes[key] ?? { draft: '', messages: [] } : undefined
  // Only paging advances the boundary between loaded history and local turns.
  const pendingHistoryPages = useRef(new Map<string, symbol>())
  useLayoutEffect(() => {
    if (!key || !initialSession) return
    const live = scopes[key]
    if (live?.handoff && (initialSession.botConversationId !== (live.botConversationId ?? botConversationId)
      || initialSession.cwd !== cwd || initialSession.pluginId !== live.handoff.from)) return
    const previous = live?.history
    const sameHistory = previous?.session.id === initialSession.id
    const receivedFirstPage = sameHistory && !previous.session.messages.length && initialSession.messages.length > 0
    if (sameHistory && !receivedFirstPage && previous.session.updatedAt === initialSession.updatedAt
      && previous.session.resume === initialSession.resume) return
    if (!projectBot && !initialSession.messages.length && !sameHistory) return
    // An adopted turn can already contain follow-ups when the first page arrives.
    // Keep the whole local turn, including its split points and queue references.
    const job = live?.job
    const adoptedTurn = (!previous || receivedFirstPage) && role === 'bot' && job && !live.handoff
      && live.messages[0]?.role === 'assistant' && live.messages[0].headlessJobId === job.id
      && initialSession.messages.length && initialSession.botConversationId
      && initialSession.botConversationId === (live.botConversationId ?? botConversationId)
      && initialSession.projectId === (ownerProjectId ?? projectId) && sameCwd(initialSession.cwd, cwd)
      && initialSession.pluginId === job.pluginId
      && (!initialSession.resume || !live.resume || initialSession.resume === live.resume)
      ? live.messages : undefined
    if (!adoptedTurn && (job?.status === 'running' || live?.processing || (live?.messages.length && !sameHistory))) return
    const messages = restoredMessages(initialSession.messages, initialSession.pluginId, role === 'bot')
    const tail = messages.at(-1)
    if (adoptedTurn && job && tail?.role === 'assistant' && tail.headlessJobId === job.id) {
      messages.pop()
      // Steered inputs are stored immediately before the assistant checkpoint.
      // Remove only echoes of the local inputs, in reverse submission order.
      for (let i = adoptedTurn.length - 1; i >= 0; i--) {
        const input = adoptedTurn[i]
        const saved = messages.at(-1)
        if (input.role === 'user' && saved?.role === 'user' && saved.assistantOffset !== undefined
          && saved.headlessJobId === job.id && saved.text === input.text) messages.pop()
      }
    }
    if (!adoptedTurn && sameHistory && live && live.messages.length > previous.loadedCount) {
      // The saved turn may already be followed by newer messages. Wait for
      // the entire local suffix so a partial save cannot erase live output.
      const local = live.messages.slice(previous.loadedCount)
      if (!messages.some((_, start) => local.every(({ role, text }, index) => {
        const saved = messages[start + index]
        return saved?.role === role && saved.text === text
      }))) return
    }
    pendingHistoryPages.current.delete(key)
    setScopes((current) => {
      const existing = current[key]
      if (existing?.messages !== live?.messages || (!adoptedTurn && (existing?.job?.status === 'running' || existing?.processing))) return current
      return {
        ...current,
        [key]: {
          ...(existing ?? { draft: '' }),
          messages: adoptedTurn ? [...messages, ...adoptedTurn] : messages,
          history: { session: initialSession, loadedCount: messages.length },
          loadingOlder: false,
          resume: existing?.handoff ? existing.resume : projectBot ? historyResume : initialSession.resume ?? existing?.resume,
          botConversationId: existing?.handoff ? existing.botConversationId : initialSession.botConversationId ?? existing?.botConversationId,
          olderCursor: initialSession.olderCursor,
        },
      }
    })
  }, [botConversationId, cwd, historyResume, initialSession, key, ownerProjectId, projectBot, projectId, role, scopes])
  const running = scope?.job?.status === 'running'
  const busy = Boolean(scope?.processing)
  const handoff = handoffEnabled ? scope?.handoff : undefined
  const handoffRequest = handoffEnabled ? scope?.handoffRequest : undefined
  const switchingProvider = Boolean(handoff?.awaitingFirstTurn && choice !== handoff.target)
  // Persist enough execution state that a restored queue keeps its session and
  // does not race a turn that was still running when the renderer stopped.
  const persistedResume = scope?.resume
  // Keep the restored gate on disk until the host confirms the old turn ended,
  // so a second reload cannot dispatch queued inputs into a still-running turn.
  const persistedJobId = running ? scope?.job?.id : scope?.restoredJobId
  const persistedQueuePaused = scope?.queuePaused
  const agentName = (provider: HeadlessProvider) => role === 'bot' ? t(`bot.option.${provider}`) : PROVIDER_NAMES[provider]
  const providerName = choice === 'none' ? '' : agentName(choice)
  const agentLabel = role === 'bot' ? 'Bot' : 'Agent'
  if (role === 'bot' && !scope?.botConversationId && !botConversationId && !generatedBotConversationId.current) {
    generatedBotConversationId.current = crypto.randomUUID()
  }
  const conversationId = role === 'bot'
    ? projectBot ? botConversationId : scope?.botConversationId ?? botConversationId ?? generatedBotConversationId.current
    : undefined
  const historyProjectId = readOnly ? ownerProjectId ?? initialSession?.projectId : projectId
  const pendingHandoff = useMemo<PendingBotHandoff | undefined>(() => {
    if (!handoff?.awaitingFirstTurn || handoff.target !== choice || persistedResume) return
    // Retain only the goal and latest exchange until the target accepts its first turn.
    return { from: handoff.from, reason: 'selection', history: scope ? handoffHistory(scope) : [] }
  }, [choice, handoff, persistedResume, scope?.messages, scope?.pendingDelivery, scope?.queued])
  // Bot turns persist against their conversation. An ordinary tab persists per
  // tab; the non-tab workspace uses its working directory, which survives a
  // restart and can be hydrated directly.
  const identity = role === 'bot' ? conversationId : tabId ?? (cwd ? `workspace:${cwd}` : undefined)
  const pendingInputIdentity = pendingHandoff && identity ? handoffIdentity(identity) : identity
  const pendingInputStorageKey = draftProjectId && pendingInputIdentity && choice !== 'none'
    ? buildPendingInputStorageKey(role, draftProjectId, pendingInputIdentity, choice)
    : undefined
  // Host turns are scoped to the worktree they own, not just the project. A
  // Bot turn belongs to its conversation; an ordinary turn belongs to the tab
  // that runs in the same worktree with the same provider. Adopting anything
  // broader made every composer in a project wait for an unrelated turn.
  const ownsJob = useStableCallback((job: HeadlessJob): boolean => {
    if (job.projectId !== undefined && job.projectId !== projectId) return false
    if (projectBot && job.pluginId !== choice) return false
    const knownJob = scope?.job?.id === job.id || scope?.restoredJobId === job.id || scope?.adoptedJobId === job.id
    if (role === 'bot') {
      if (handoff && (switchingProvider || job.pluginId !== choice)) return false
      if (job.role !== 'bot') return knownJob
      if (job.botConversationId && conversationId) {
        return job.botConversationId === conversationId
          || (job.projectId === projectId && job.pluginId === choice && sameCwd(job.cwd, cwd)
            && job.requestedBotConversationId === conversationId)
      }
      return knownJob || Boolean(conversationId && job.requestedBotConversationId === conversationId)
    }
    if (job.role === 'bot' || job.pluginId !== choice) return false
    if (job.cwd && cwd && !sameCwd(job.cwd, cwd)) return false
    if (scope?.resume && job.resume) return job.resume === scope.resume
    // Before a provider assigns its resume token, only the renderer that
    // already recorded this job ID can claim it. CWD + provider is shared by
    // every root tab and made them all appear to be running.
    return knownJob
  })
  // Host preparation and settlement reserve the worktree even before a job ID exists.
  const blocksWorktree = (turn: HeadlessActiveTurn) => turn.projectId === projectId
    && (!turn.cwd || sameCwd(turn.cwd, cwd))
  const ordinaryCopy = locale === 'zh-CN' ? {
    aria: '无头编程工作区', select: '选择编程智能体。', empty: `向 ${providerName} 发送任务。`, noProject: '请先打开项目。',
    unavailable: `${providerName} 当前不可用。`, placeholder: `向 ${providerName} 提问…`, failed: '无头任务失败。',
  } : {
    aria: 'Headless coding workspace', select: 'Select a coding agent.', empty: `Send a task to ${providerName}.`, noProject: 'Open a project first.',
    unavailable: `${providerName} is unavailable.`, placeholder: `Ask ${providerName}…`, failed: 'The headless task failed.',
  }
  const hasDraft = Boolean(scope?.draft.trim() || scope?.images?.length || scope?.selectedSkills?.length)
  const queuedCount = scope?.queued?.length ?? 0
  const canContinue = Boolean(onRecoverWorktree || recoveredHistory.current) || projectBot || !initialSession || Boolean(scope?.resume) || handoffEnabled
  // Composing never depends on provider readiness: a temporary CLI detection
  // failure must not lock every composer. Sending stays gated below, and the
  // queue dispatches as soon as the provider becomes available again.
  const writesBlocked = preview || needsValidation || readOnly
  const canCompose = Boolean(!preview && !needsValidation && (!readOnly || onRecoverWorktree) && !recovering && key && !preparationError && canContinue)
  const canSend = Boolean(canCompose && available && window.prime?.headless?.run)
  const canDispatch = Boolean(!readOnly && canSend && !preparing && projectId && cwd)
  const canSubmit = canCompose && !readingImages.current.has(key ?? '') && (hasDraft || Boolean(!busy && scope?.queuePaused && queuedCount))

  const patch = (target: string, change: (current: HeadlessBotScope) => HeadlessBotScope) => {
    setScopes((current) => ({ ...current, [target]: change(current[target] ?? { draft: '', messages: [] }) }))
  }
  const skillPicker = useSlashSkillPicker({ value: scope?.draft ?? '', skills, onEnableSkill, inputRef: draftRef, onInsert: (value, skill) => {
    if (!key) return
    patch(key, (current) => ({ ...current, draft: value,
      selectedSkills: current.selectedSkills?.some((item) => item.path === skill.path) ? current.selectedSkills : [...(current.selectedSkills ?? []), skill] }))
    onDraftContentChange?.(true)
  } })

  const predictionScope = usePredictionHistoryScope(
    JSON.stringify([key, projectId, cwd, worktreeId, choice, role, model, codexReasoningEffort, botConversationId]),
    initialSession, persistedResume, conversationId,
  )
  const issuedPrediction = useRef<{ id: string; scope: string; verifiedJob?: string } | undefined>(undefined)
  useLayoutEffect(() => {
    if (issuedPrediction.current?.scope !== predictionScope) issuedPrediction.current = undefined
  }, [predictionScope])
  const prediction = usePrediction({
    ref: draftRef, scope: predictionScope,
    visible, blocked: skillPicker.open || !canCompose || !available || Boolean(editing || scope?.images?.length || scope?.selectedSkills?.length),
    inputJob: !busy && scope?.job?.inputPredictionAvailable && issuedPrediction.current?.scope === predictionScope
      && issuedPrediction.current.id === scope.job.predictionId && issuedPrediction.current.verifiedJob === scope.job.id
      ? scope.job.id : undefined,
    value: scope?.draft ?? '',
    update: (draft, expected) => {
      onDraftContentChange?.(Boolean(draft.trim()))
      if (key) patch(key, (current) => current.draft === expected ? { ...current, draft } : current)
    },
  })

  const requestHandoff = useStableCallback((target: HeadlessProvider, instruction?: QueuedMessage, fromDraft = false) => {
    if (!key || !handoffEnabled || !canCompose || preparing || choice === 'none') return false
    const current = latestScopes.current[key] ?? { draft: '', messages: [] }
    if (current.handoffRequest || current.handoff?.awaitingFirstTurn) {
      patch(key, (previous) => ({ ...previous, handoffConflict: true }))
      return false
    }
    if (target === choice || !handoffProviders?.includes(target)) {
      const name = agentName(target)
      setActionError({ key, message: target === choice
        ? locale === 'zh-CN' ? `${name} 已是当前 ${agentLabel}。` : `${name} is already the active ${agentLabel}.`
        : locale === 'zh-CN' ? `无法交接给 ${name}，请先确认该 CLI 已就绪。` : `Cannot hand off to ${name}. Check that the CLI is ready.` })
      return false
    }
    const next = {
      ...current,
      ...(fromDraft ? { draft: '', selectedSkills: undefined, images: undefined } : {}),
      handoffRequest: { target, instruction }, handoffConflict: false,
    }
    if (!savePendingNow(next)) return false
    setActionError(undefined)
    patch(key, () => next)
    if (instruction) {
      returnToLatest()
      if (!projectBot) onMessageAccepted?.(instruction.text)
    }
    return true
  })

  /** Apply a terminal snapshot and release the running job. */
  const settleAdoptedJob = useStableCallback((target: string, job: HeadlessJob) => {
    if (!mounted.current) return
    if (projectId) hiddenQueries.get(projectId)?.settled.add(job.id)
    ignoredJobs.current.delete(job.id)
    const succeeded = job.status === 'completed' || job.status === 'idle'
    const steered = succeeded ? steeredDeliveries.current.get(job.id) : undefined
    const handled = new Set([...(succeeded ? job.handledInputIds ?? [] : []), ...(steered ?? [])])
    steeredDeliveries.current.delete(job.id)
    if (inputOffers.current?.jobId === job.id) inputOffers.current = undefined
    for (const inputId of handled) {
      confirmedDeliveries.current.add(inputId)
      if (draftProjectId) removePendingInput(window.localStorage, role, draftProjectId, choice, inputId)
    }
    patch(target, (current) => {
      if (current.adoptedJobId !== job.id && current.restoredJobId !== job.id) return current
      const adopted = current.adoptedJobId === job.id
      const messages = adopted || (current.handoffRequest && job.text && current.messages.at(-1)?.text !== job.text)
        ? updateAssistant(current.messages, { ...job, completedAt: job.completedAt ?? Date.now() })
        : current.messages
      const missing = (current.queued ?? []).filter(({ persistenceId, embeddedJobId }) =>
        persistenceId && handled.has(persistenceId) && !embeddedJobId)
      if (adopted && missing.length) messages.splice(messages.length - 1, 0, ...missing.map((entry): HeadlessBotMessage => ({
        role: 'user', text: entry.text, images: entry.images, timestamp: entry.submittedAt,
      })))
      const queued = current.queued?.filter(({ persistenceId }) => !persistenceId || !handled.has(persistenceId))
      const blocked = current.handoff?.awaitingFirstTurn && !succeeded
      return {
        ...current,
        job,
        messages,
        processing: false,
        restoredJobId: undefined,
        adoptedJobId: undefined,
        waitingForWorktree: false,
        pendingDelivery: undefined,
        resume: job.resume ?? current.resume,
        botConversationId: job.botConversationId ?? current.botConversationId,
        handoffBlocked: blocked,
        handoff: current.handoff && { ...current.handoff, awaitingFirstTurn: false },
        error: job.status === 'failed'
          ? job.error ?? (role === 'bot' ? t('headlessBot.failed') : ordinaryCopy.failed)
          : undefined,
        queuePaused: Boolean(blocked) || (role === 'bot' ? Boolean(current.queuePaused || interruptedBotTurn(job)) : !succeeded),
        queued,
      }
    })
  })

  /**
   * Take over a running host turn. Adoption keeps the transcript live and,
   * more importantly, keeps `busy` true until the host really finishes so the
   * queue can continue instead of retrying a start that is guaranteed to fail.
   */
  const adoptJob = useStableCallback((target: string, job: HeadlessJob) => {
    if (!mounted.current || ignoredJobs.current.has(job.id)) return
    patch(target, (current) => {
      // A late snapshot cannot reopen the same terminal job.
      if (job.status !== 'running' || (current.job?.id === job.id && current.job.status !== 'running')) return current
      // A local delivery is authoritative while it is being admitted.
      if (current.pendingDelivery) return current
      const adopted = current.adoptedJobId === job.id
      // History may have arrived first with a checkpoint for this same job.
      const tail = current.messages.at(-1)
      const checkpoint = !adopted && tail?.role === 'assistant' && tail.headlessJobId === job.id
      const messages = adopted || checkpoint
        ? updateAssistant(current.messages, job)
        : updateAssistant([...current.messages, { role: 'assistant', text: '' }], job)
      return {
        ...current,
        history: checkpoint && current.history && current.history.loadedCount === current.messages.length
          ? { ...current.history, loadedCount: current.messages.length - 1 } : current.history,
        job,
        processing: true,
        restoredJobId: job.id,
        adoptedJobId: job.id,
        waitingForWorktree: false,
        queuePaused: role === 'bot' && current.queuePaused,
        resume: job.resume ?? current.resume,
        botConversationId: job.botConversationId ?? current.botConversationId,
        messages,
      }
    })
  })

  const syncActiveTurn = useStableCallback(async (target: string, cancelled: () => boolean, knownJobId?: string) => {
    const active = window.prime?.headless?.active
    if (!projectId) return
    if (inFlight.current.has(target) || tasks.current.has(target)) return
    let turns: HeadlessActiveTurn[] | undefined
    let queried = false
    if (active) {
      queried = true
      // An unanswered host query proves nothing; keep the gate and let the
      // polling effect retry instead of dispatching into a live turn.
      try {
        turns = await (visible ? active(projectId) : queryHiddenTurns(projectId, active))
      } catch { return false }
    }
    if (cancelled() || !mounted.current || inFlight.current.has(target) || tasks.current.has(target)) return
    const running = turns?.find((turn) => turn.projectId === projectId && turn.state === 'running'
      && turn.job && !ignoredJobs.current.has(turn.job.id) && ownsJob(turn.job))
    if (running?.job) {
      adoptJob(target, running.job)
      return
    }
    const pending = turns?.find((turn) => (turn.state === 'starting' || turn.state === 'settling') && blocksWorktree(turn))
    if (pending) {
      patch(target, (current) => current.waitingForWorktree ? current : {
        ...current,
        waitingForWorktree: true,
        waitingForWorktreeReason: pending.state === 'starting' ? 'starting' : 'running',
      })
      return
    }
    // The turn may have finished between the event stream and this query.
    let missingJob = Boolean(knownJobId)
    if (knownJobId) {
      const get = window.prime?.headless?.get
      if (get) {
        let job: HeadlessJob | undefined
        try { job = await get(knownJobId) } catch { job = undefined }
        if (cancelled() || !mounted.current || inFlight.current.has(target) || tasks.current.has(target)) return
        missingJob = !job
        if (job?.status === 'running') {
          if (ownsJob(job) && !ignoredJobs.current.has(job.id)) {
            adoptJob(target, job)
            return
          }
        } else if (job && ownsJob(job)) {
          settleAdoptedJob(target, job)
          return
        }
      }
    }
    if (!queried && !knownJobId) return
    patch(target, (current) => {
      // An older poll cannot release a job restored while the query was in flight.
      if (current.restoredJobId !== knownJobId) return current
      if (!current.waitingForWorktree && !current.restoredJobId && !current.processing) return current
      return {
        ...current,
        waitingForWorktree: false,
        processing: false,
        queuePaused: current.queuePaused || (role === 'bot' && missingJob),
        restoredJobId: undefined,
        adoptedJobId: undefined,
        job: current.job?.status === 'running' ? undefined : current.job,
      }
    })
  })

  // Reconcile with the host on mount and while the UI is waiting for a turn it
  // did not start. Events are the fast path; this poll is the fallback when an
  // event is lost across a reload or a host restart.
  useEffect(() => {
    if (readOnly || !key || !projectId || switchingProvider) return
    const canQueryHost = Boolean(window.prime?.headless?.active || window.prime?.headless?.get)
    if (!canQueryHost && !scope?.restoredJobId) {
      setHostReconciledKey(key)
      return
    }
    // Hold automatic dispatch until the first host query answers. A restart
    // recovery or a turn that is still running must get the chance to claim
    // the worktree before a restored queue starts another turn.
    let cancelled = false
    let timer: number | undefined
    let cancelRetry: (() => void) | undefined
    const reconcile = async () => {
      const answered = await syncActiveTurn(key, () => cancelled, scope?.restoredJobId)
      if (cancelled) return
      if (answered !== false) setHostReconciledKey(key)
      if (answered === false || scope?.waitingForWorktree || scope?.restoredJobId || scope?.processing) {
        if (visible) timer = window.setTimeout(() => { void reconcile() }, 2_000)
        else cancelRetry = retryHiddenTurn(reconcile)
      }
    }
    void reconcile()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      cancelRetry?.()
    }
  }, [choice, key, projectId, readOnly, visible, scope?.processing, scope?.restoredJobId, scope?.waitingForWorktree, switchingProvider, syncActiveTurn])

  // An archived tab can still receive the final event for a previously adopted job.
  const finishingJob = readOnly ? scope?.adoptedJobId ?? scope?.restoredJobId : undefined
  useEffect(() => {
    const subscribe = window.prime?.headless?.onEvent
    if ((readOnly && !finishingJob) || !subscribe || !key || !projectId) return
    return subscribe((job) => {
      if ((finishingJob && job.id !== finishingJob) || !ownsJob(job)) return
      if (inFlight.current.has(key) || tasks.current.has(key)) return
      if (job.status === 'running') adoptJob(key, job)
      else settleAdoptedJob(key, job)
    })
  }, [adoptJob, finishingJob, key, ownsJob, projectId, readOnly, settleAdoptedJob])

  useEffect(() => pendingInputStorageKey ? registerActivePendingInput(pendingInputStorageKey) : undefined, [pendingInputStorageKey])

  const pendingSaveErrorMessage = locale === 'zh-CN'
    ? '输入未保存，请重试或复制原稿。'
    : 'Input was not saved. Retry or copy it.'

  useEffect(() => {
    if (role !== 'bot' && !handoffEnabled) {
      activePendingStorage.current = undefined
      return
    }
    const previous = activePendingStorage.current
    const current = pendingInputStorageKey && draftProjectId && choice !== 'none'
      ? { key: pendingInputStorageKey, projectId: draftProjectId, provider: choice, workspace: JSON.stringify([projectId, cwd, tabId]) }
      : undefined
    activePendingStorage.current = current
    const matchesHandoff = handoff?.from === previous?.provider && handoff?.target === current?.provider
    if (!previous || !current || previous.key === current.key
      || previous.projectId !== current.projectId || previous.workspace !== current.workspace
      || (previous.provider !== current.provider && !matchesHandoff)) return
    const prior = loadPendingInputState(window.localStorage, previous.key, previous.provider)
    const priorEntries = prior.entries
    if (!priorEntries.length) {
      if (prior.handoff || prior.queuedHandoff) removePendingInputQueue(window.localStorage, previous.key)
      hydratedStorageKeys.current.delete(previous.key)
      return
    }
    const currentEntries = loadPendingInputs(window.localStorage, current.key, choice)
    const currentIds = new Set(currentEntries.map(({ id }) => id))
    const merged = [...currentEntries, ...priorEntries.filter(({ id }) => !currentIds.has(id))]
    if (savePendingInputs(window.localStorage, current.key, choice, merged, {
      cwd: sourceCwd, branch: sourceBranch, runCwd: cwd,
      handoff: pendingHandoff,
      resume: persistedResume, jobId: persistedJobId, paused: persistedQueuePaused,
    })) {
      window.localStorage.removeItem(previous.key)
      hydratedStorageKeys.current.delete(previous.key)
      return
    }
    if (key) setActionError({
      key,
      message: locale === 'zh-CN' ? '无法迁移待处理的输入，旧记录已保留。' : 'Pending input could not be migrated. The previous record was kept.',
    })
  }, [choice, cwd, draftProjectId, handoff, handoffEnabled, key, locale, pendingHandoff, pendingInputStorageKey, persistedJobId, persistedQueuePaused, persistedResume, projectId, role, sourceBranch, sourceCwd, tabId])

  useEffect(() => {
    if (!key || !pendingInputStorageKey || choice === 'none' || hydratedStorageKeys.current.has(pendingInputStorageKey)) return
    hydratedStorageKeys.current.add(pendingInputStorageKey)
    const restored = loadPendingInputState(window.localStorage, pendingInputStorageKey, choice)
    if (!pendingHandoff || (restored.handoff && !scope?.queued?.length)) skipStorageSave.current.add(pendingInputStorageKey)
    const selection = restored.queuedHandoff
    if (selection && (!handoffEnabled || !identity || selection.scope !== handoffIdentity(identity))) return
    if (!restored.entries.length && !restored.jobId && !selection) return
    patch(key, (current) => {
      const existing = new Set(current.queued?.map(({ persistenceId }) => persistenceId).filter(Boolean))
      if (current.pendingDelivery?.persistenceId) existing.add(current.pendingDelivery.persistenceId)
      const queued = restored.entries.filter(({ id }) => !existing.has(id) && !confirmedDeliveries.current.has(id)).map(restoreInput)
      if (!queued.length && !restored.jobId && !selection) return current
      const instruction = selection?.instructionId ? queued.find((item) => item.persistenceId === selection.instructionId) : undefined
      if (selection?.instructionId && !instruction) return current
      const firstHandoffTurn = current.handoff?.awaitingFirstTurn && current.handoff.target === choice
      const resume = current.resume ?? (projectBot || firstHandoffTurn ? undefined : restored.resume)
      const interrupted = role === 'bot' || firstHandoffTurn
        ? !restored.jobId && restored.entries.some((entry) => entry.status === 'uncertain')
        : !resume
      return {
        ...current,
        ...(resume && !current.resume ? { resume } : {}),
        ...(selection ? {
          handoffRequest: { target: selection.target, instruction },
          messages: current.messages.length ? current.messages : selection.history,
        } : {}),
        queued: [...(current.queued ?? []), ...queued.filter((item) => item !== instruction)],
        ...(restored.jobId && (!firstHandoffTurn || restored.handoff) ? { restoredJobId: restored.jobId } : {}),
        ...(interrupted || restored.paused ? { queuePaused: true } : {}),
      }
    })
  }, [choice, key, pendingHandoff, pendingInputStorageKey, projectBot, role, scope?.queued])

  useEffect(() => {
    if (!draftProjectId || choice === 'none' || !pendingInputIdentity) {
      setRecoveryCandidates([])
      return
    }
    setRecoveryCandidates(findPendingInputCandidates(window.localStorage, role, draftProjectId, choice, pendingInputIdentity))
  }, [choice, draftProjectId, pendingInputActivityVersion, pendingInputIdentity, role])

  const recoverPendingInput = (candidate: PendingInputCandidate) => {
    if (!key || (role === 'bot' && scope?.messages.length) || scope?.queued?.length || scope?.draft.trim() || busy) return
    const queued = candidate.entries.map(restoreInput)
    const resume = projectBot ? scope?.resume : candidate.resume ?? scope?.resume
    const directoryChanged = role === 'ordinary' && Boolean(candidate.runCwd && cwd && candidate.runCwd !== cwd)
    const interrupted = role === 'ordinary' && (Boolean(candidate.paused) || !resume || directoryChanged)
    const queuePaused = role === 'bot' ? false : Boolean(candidate.paused) || interrupted
    // Move the record to the destination before deleting the source. A crash
    // between the two writes must not lose the recovered input.
    if (!pendingInputStorageKey) {
      setActionError({ key, message: pendingSaveErrorMessage })
      return
    }
    if (!savePendingInputs(window.localStorage, pendingInputStorageKey, choice, candidate.entries, {
      cwd: sourceCwd,
      branch: sourceBranch,
      runCwd: candidate.runCwd ?? cwd,
      resume,
      jobId: candidate.jobId,
      paused: queuePaused,
    })) {
      setActionError({ key, message: pendingSaveErrorMessage })
      return
    }
    returnToLatest()
    patch(key, (current) => ({
      ...current,
      ...(resume && !current.resume ? { resume } : {}),
      queued,
      ...(candidate.jobId ? { restoredJobId: candidate.jobId } : {}),
      queuePaused,
    }))
    removePendingInputQueue(window.localStorage, candidate.key)
    setRecoveryCandidates((current) => current.filter(({ key: candidateKey }) => candidateKey !== candidate.key))
  }

  const dismissRecoveryCandidate = (candidate: PendingInputCandidate) => {
    removePendingInputQueue(window.localStorage, candidate.key)
    setRecoveryCandidates((current) => current.filter(({ key: candidateKey }) => candidateKey !== candidate.key))
  }

  const savePendingNow = (current: HeadlessBotScope) => {
    const instruction = current.handoffRequest?.instruction
    const messages = [
      ...(instruction ? [instruction] : []),
      ...(current.pendingDelivery ? [current.pendingDelivery] : []),
      ...(current.queued ?? []),
    ]
    const entries = messages.filter(({ persistenceId }) => !persistenceId || !confirmedDeliveries.current.has(persistenceId))
      .map((message): PendingInput => ({
        id: message.persistenceId ?? `legacy-${message.id}`,
        text: message.text,
        submittedAt: message.submittedAt,
        status: message.deliveryUncertain || message.steered || message === current.pendingDelivery ? 'uncertain' : 'pending',
        images: message.images,
        attachmentNames: message.images?.map(({ name }) => name) ?? message.attachmentNames,
      }))
    try {
      if (pendingInputStorageKey && choice !== 'none' && savePendingInputs(window.localStorage, pendingInputStorageKey, choice, entries, {
        cwd: sourceCwd,
        branch: sourceBranch,
        runCwd: cwd,
        resume: current.resume,
        jobId: current.job?.status === 'running' ? current.job.id : current.restoredJobId,
        handoff: pendingHandoff,
        queuedHandoff: current.handoffRequest && identity ? {
          scope: handoffIdentity(identity), target: current.handoffRequest.target,
          instructionId: instruction?.persistenceId, history: handoffHistory(current),
        } : undefined,
        paused: current.queuePaused,
      })) return true
    } catch {
      // Accessing localStorage itself can throw before savePendingInputs runs.
    }
    if (key) setActionError({ key, message: pendingSaveErrorMessage })
    return false
  }

  useEffect(() => {
    if (!key || !scope || !pendingInputStorageKey || choice === 'none' || !hydratedStorageKeys.current.has(pendingInputStorageKey)) return
    if (skipStorageSave.current.delete(pendingInputStorageKey)) return
    const latest = latestScopes.current[key]
    if (latest?.queued !== scope.queued || latest?.pendingDelivery !== scope.pendingDelivery
      || latest?.handoffRequest !== scope.handoffRequest || latest?.queuePaused !== scope.queuePaused) return
    savePendingNow(latest ?? scope)
  }, [choice, cwd, key, pendingHandoff, pendingInputStorageKey, pendingSaveErrorMessage, persistedJobId, persistedQueuePaused, persistedResume, scope?.pendingDelivery, scope?.queued, scope?.handoffRequest, sourceBranch, sourceCwd])

  const pasteAttachments = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!key || !canCompose) return
    const itemFiles = Array.from(event.clipboardData.items ?? []).flatMap((item) => {
      const file = item.kind === 'file' ? item.getAsFile() : null
      return file ? [file] : []
    })
    const files = (itemFiles.length ? itemFiles : Array.from(event.clipboardData.files ?? [])).filter((file) => projectBot || /^image\//i.test(file.type))
    if (!files.length) return
    if (!event.clipboardData.getData('text/plain')) event.preventDefault()
    addAttachments(files)
  }

  const addAttachments = (files: File[]) => {
    if (!key || !canCompose || !files.length) return
    const previous = readingImages.current.get(key)
    const ingest = async () => {
      await previous
      const existing = latestScopes.current[key]?.images ?? []
      const unsupported = files.find((file) => /^image\//i.test(file.type) && !isComposerImage(file))
      const fileBytes = existing.reduce((sum, item) => sum + (item.type === 'file' ? item.size : 0), 0)
        + files.reduce((sum, file) => sum + (isComposerImage(file) ? 0 : file.size), 0)
      const size = [...existing, ...files].reduce((sum, image) => sum + image.size, 0) - fileBytes
      const missing = locale === 'zh-CN' ? '附件名称或内容缺失，请重新添加。' : 'Missing attachment name or content. Reattach the file.'
      const error = projectBot && files.some((file) => !file.name.trim() || !file.size) ? missing
        : fileBytes > MAX_PROJECT_FILE_BYTES ? (locale === 'zh-CN' ? '普通文件总大小不能超过 1 MB。' : 'Files cannot exceed 1 MB in total.')
        : unsupported ? t('composer.attachment.unsupportedSingle', { name: unsupported.name })
        : existing.length + files.length > MAX_COMPOSER_FILE_COUNT ? t('composer.images.tooManyFiles', { max: MAX_COMPOSER_FILE_COUNT })
        : size > MAX_COMPOSER_IMAGE_SOURCE_BYTES ? t('composer.images.tooLarge') : undefined
      if (error) {
        patch(key, (current) => ({ ...current, error }))
        return
      }
      const incoming = await Promise.all(files.map(async (file, index): Promise<DraftImage> => {
        const meta = { id: crypto.randomUUID(), size: file.size, name: file.name || t('composer.images.fallbackImageName', { index: index + 1 }) }
        if (isComposerImage(file)) {
          const image = await readPromptImage(file)
          if (projectBot && !image.data) throw new Error(missing)
          return { ...meta, ...image }
        }
        const buffer = await file.arrayBuffer()
        if (buffer.byteLength !== file.size) throw new Error(missing)
        return { ...meta, type: 'file', data: base64FromBuffer(buffer) }
      }))
      if (!mounted.current) return
      onDraftContentChange?.(true)
      patch(key, (current) => ({ ...current, images: [...(current.images ?? []), ...incoming] }))
    }
    const batch = ingest().catch((reason) => {
      if (mounted.current) patch(key, (current) => ({ ...current, error: errorMessage(reason) }))
    }).finally(() => {
      if (readingImages.current.get(key) !== batch) return
      readingImages.current.delete(key)
      if (mounted.current) patch(key, (current) => ({ ...current }))
    })
    readingImages.current.set(key, batch)
    patch(key, (current) => ({ ...current, error: undefined }))
  }

  const loadOlderHistory = useStableCallback(async (automatic = false) => {
    if (!key || !historyProjectId || !initialSession || !scope?.olderCursor || scope.loadingOlder) return
    const readSession = window.prime?.headless?.readSession
    if (!readSession) return
    // Scroll and button events can arrive before React commits loadingOlder.
    if (pendingHistoryPages.current.has(key)) return
    if (automatic) {
      if (autoRestorePages.current >= MAX_AUTO_RESTORE_PAGES) return
      autoRestorePages.current++
    }
    const request = Symbol()
    pendingHistoryPages.current.set(key, request)
    const messages = messagesRef.current
    if (!automatic && messages) {
      preserveOlderScroll.current = { height: messages.scrollHeight, top: messages.scrollTop }
    }
    patch(key, (current) => ({ ...current, loadingOlder: true }))
    try {
      const page = await readSession(historyProjectId, initialSession.id, scope.olderCursor)
      if (pendingHistoryPages.current.get(key) !== request) return
      if (messages === messagesRef.current) {
        if (!page?.messages.length) preserveOlderScroll.current = undefined
        else if (preserveOlderScroll.current || restoringHistoryPosition.current) followMessages.current = false
      }
      patch(key, (current) => {
        if (current.history !== scope.history || current.olderCursor !== scope.olderCursor) return current
        if (!page) return { ...current, olderCursor: undefined, loadingOlder: false }
        const messages = [...restoredMessages(page.messages, page.pluginId, role === 'bot'), ...current.messages]
        const history = current.history
        return {
          ...current, messages, olderCursor: page.olderCursor, loadingOlder: false,
          history: history && { ...history, loadedCount: history.loadedCount + page.messages.length },
        }
      })
    } catch (error) {
      if (pendingHistoryPages.current.get(key) !== request) return
      if (messages === messagesRef.current) {
        preserveOlderScroll.current = undefined
        if (automatic) autoRestorePages.current = MAX_AUTO_RESTORE_PAGES
      }
      patch(key, (current) => ({ ...current, loadingOlder: false, error: errorMessage(error) }))
    } finally {
      if (pendingHistoryPages.current.get(key) === request) pendingHistoryPages.current.delete(key)
    }
  })

  const submit = async (event: FormEvent) => {
    prediction.cancel()
    event.preventDefault()
    if (!key || !canCompose || recoveryPending.current || readingImages.current.has(key)) return
    const current = latestScopes.current[key]
    if (!current) return
    const images = current.images
    const text = withSelectedSkills(current.draft, current.selectedSkills ?? [], locale) || (images?.some((item) => item.type === 'file')
      ? locale === 'zh-CN' ? '请查看附件。' : 'Review the attachments.'
      : images?.length ? t('composer.images.describe') : '')
    if (!text) {
      if (!busy && current.queuePaused && current.queued?.length && !current.handoffBlocked) {
        patch(key, (previous) => ({ ...previous, queuePaused: false }))
      }
      return
    }
    setActionError(undefined)
    const draftText = current.draft.trim()
    const changeBase = /^\/worktree\s+(\S+)$/u.exec(draftText)
    if (changeBase && (onRequestWorktree || onReplaceWorktree)) {
      if (busy || current.queued?.length || current.waitingForWorktree || current.restoredJobId || images?.length) {
        setActionError({ key, message: locale === 'zh-CN' ? '请在任务和队列结束后单独发送切换命令。' : 'Send the switch command alone when the queue is idle.' })
        return
      }
      recoveryPending.current = true
      setRecovering(true)
      setActionError(undefined)
      try {
        await (onReplaceWorktree ?? onRequestWorktree)?.(changeBase[1])
        recoveredHistory.current = {}
        patch(key, current => ({ ...current, draft: '', resume: undefined, botConversationId: undefined, job: undefined }))
      } catch (error) {
        setActionError({ key, message: errorMessage(error) })
      } finally {
        recoveryPending.current = false
        setRecovering(false)
      }
      return
    }
    const frame = { prompt: text, ...promptAttachments(images, projectBot) }
    if (text.length > 1024 * 1024 || new TextEncoder().encode(JSON.stringify(frame)).byteLength >= 2 * 1024 * 1024) {
      setActionError({ key, message: locale === 'zh-CN' ? '输入过长，未发送。请缩短文字或减少图片，原稿已保留。' : 'Input too large. Shorten the text or remove images. Your draft has been retained.' })
      return
    }
    const input = {
      id: ++queueSequence.current, persistenceId: crypto.randomUUID(), text, images, submittedAt: Date.now(),
      ...(handoff?.awaitingFirstTurn && running && !scope?.pendingDelivery && scope?.job?.pluginId === 'omp'
        ? { handoffJobId: scope.job.id } : {}),
    }
    const target = handoffEnabled && !onRecoverWorktree ? parseBotHandoff(draftText) : undefined
    if (target) {
      requestHandoff(target, input, true)
      return
    }
    const queued = current.queued ?? []
    if (!onRecoverWorktree && canDispatch && !current.handoffBlocked && !current.handoffRequest
      && !switchingProvider && hostReconciledKey === key && !current.processing && !queued.length
      && !current.waitingForWorktree && !current.restoredJobId && !inFlight.current.has(key)) {
      void startTurn(input, true)
      return
    }
    const placement = current.handoffRequest || (current.handoff?.awaitingFirstTurn && !input.handoffJobId)
      ? { messages: current.messages, message: input }
      : insertLiveFollowUp(current.messages, input, current.job)
    const prepend = !preparing && current.error && !images?.length && !current.handoffRequest && !current.handoffBlocked
    const next = {
      ...current, draft: '', selectedSkills: undefined, images: undefined,
      messages: placement.messages,
      queued: prepend ? [placement.message, ...queued] : [...queued, placement.message],
      queuePaused: Boolean(current.handoffBlocked || onRecoverWorktree),
    }
    if (!savePendingNow(next)) return
    returnToLatest()
    if (onRecoverWorktree) {
      recoveryPending.current = true
      setRecovering(true)
      try {
        const recovered = await onRecoverWorktree()
        if (!recovered || !mounted.current) return
        recoveredHistory.current = recovered
        next.queuePaused = Boolean(current.handoffBlocked)
      } catch (error) {
        if (mounted.current) {
          savePendingNow(current)
          setActionError({ key, message: t('headlessBot.recoverFailed', { error: errorMessage(error) }) })
        }
        return
      } finally {
        recoveryPending.current = false
        if (mounted.current) setRecovering(false)
      }
    }
    patch(key, () => next)
    if (!projectBot) onMessageAccepted?.(text)
  }

  // A handoff or a write restriction may arrive while resolving the model or waiting for a worktree.
  const deferDelivery = useStableCallback((target: string) =>
    key === target && (writesBlocked || Boolean(handoffRequest)))
  const startTurn = useStableCallback(async (message: QueuedMessage, fromDraft = false) => {
    if (!key || choice === 'none' || switchingProvider || deferDelivery(key) || inFlight.current.has(key)) return
    const firstHandoffTurn = handoff?.awaitingFirstTurn ? handoff : undefined
    if (!canDispatch || !projectId || !cwd) return
    const delivery = {
      ...message,
      persistenceId: message.persistenceId ?? crypto.randomUUID(),
      deliveryUncertain: true,
    }
    const prompt = delivery.text
    const pendingIds = new Set(scope?.queued?.map(({ id }) => id))
    const recovery = recoveredHistory.current
    const contextHistory = firstHandoffTurn || recovery
      ? (scope?.messages ?? [])
        .filter(({ queuedMessageId }) => queuedMessageId === undefined || !pendingIds.has(queuedMessageId))
        .map(({ role, text, restoredHandoffPrompt }) => ({ role, text: restoredHandoffPrompt ?? text }))
      : []
    if (recovery?.mergeHistory?.trim()) contextHistory.push({ role: 'assistant', text: `Git merge history\n${recovery.mergeHistory}` })
    const latest = latestScopes.current[key]
    if (!latest || (!fromDraft && !latest.queued?.includes(message))) return
    if (!savePendingNow({
      ...latest, pendingDelivery: delivery, queued: latest.queued?.filter(({ id }) => id !== message.id), queuePaused: false,
    })) {
      if (!fromDraft) patch(key, (current) => ({ ...current, queuePaused: true }))
      return
    }
    if (fromDraft) returnToLatest()
    inFlight.current.add(key)
    let admitted = false
    let activeJobId: string | undefined
    let withdrewWhileWaiting = false
    let deferredToOwner = false
    let acceptsUpdates = true
    const startedAt = Date.now()
    patch(key, (current) => ({
      ...current,
      ...(fromDraft ? { draft: '', selectedSkills: undefined, images: undefined, queuePaused: false } : {}),
      queued: current.queued?.filter(({ id }) => id !== message.id),
      pendingDelivery: delivery,
      recoveryWarning: recovery?.recoveryWarning,
      job: undefined,
      modelRoute: undefined,
      processing: true,
      error: undefined,
      messages: message.embeddedJobId
        ? [...current.messages, { role: 'assistant', text: '', provider: choice }]
        : [...current.messages, {
          role: 'user', text: prompt, images: message.images, timestamp: message.submittedAt ?? startedAt,
          queuedMessageId: message.id,
        }, { role: 'assistant', text: '', provider: choice }],
    }))
    try {
      if (fromDraft && !projectBot) onMessageAccepted?.(message.text)
      const run = window.prime?.headless?.run
      if (!run) throw new Error(role === 'bot' ? t('headlessBot.unavailable', { bot: providerName }) : ordinaryCopy.unavailable)
      const route = resolveModelRoute ? await resolveModelRoute(choice, model) : model
      patch(key, (current) => ({ ...current, modelRoute: route }))
      const options: HeadlessStartOptions = {
        ...promptAttachments(message.images, projectBot),
        pluginId: choice,
        projectId,
        cwd,
        prompt: firstHandoffTurn
          ? (role === 'bot' ? buildBotHandoffPrompt : buildAgentHandoffPrompt)(contextHistory, firstHandoffTurn.from, prompt)
          : recovery ? buildBotRecoveryPrompt(contextHistory, prompt) : prompt,
        ...(route ? { model: choice === 'omp' || choice === 'pi' ? `magpie/${route}` : route } : {}),
        ...(choice === 'codex' && codexReasoningEffort ? { codexReasoningEffort } : {}),
        ...(!firstHandoffTurn && !recovery && scope?.resume ? { resume: scope.resume } : {}),
        ...(firstHandoffTurn && role === 'bot' ? { botHandoffFrom: firstHandoffTurn.from } : {}),
        ...(role === 'bot' ? { role: 'bot' } : {}),
        ...(conversationId ? { botConversationId: conversationId } : {}),
        ...(!projectBot && worktreeId ? { worktreeId } : {}),
        ...(onRequestWorktree ? { worktreeMode: 'optional' as const } : onReplaceWorktree ? { worktreeMode: 'managed' as const } : {}),
      }
      if (options.prompt.length > 1024 * 1024 || new TextEncoder().encode(JSON.stringify({ id: Number.MAX_SAFE_INTEGER, channel: 'headless:start', args: [options, true] })).byteLength > 2 * 1024 * 1024) {
        throw new Error(t('composer.attachment.tooLarge'))
      }
      const onUpdate = (job: HeadlessJob) => {
        if (!acceptsUpdates || job.status !== 'running') return
        patch(key, (current) => ({
          ...current,
          job,
          recoveryWarning: job.recoveryWarning ?? current.recoveryWarning,
          resume: job.resume ?? current.resume,
          botConversationId: job.botConversationId ?? current.botConversationId,
          messages: updateAssistant(current.messages, job),
        }))
      }
      const controller = new AbortController()
      startingTasks.current.set(key, controller)
      if (pendingCancels.current.has(key)) controller.abort()
      let task: HeadlessTask
      let request: typeof issuedPrediction.current
      for (;;) {
        if (deferDelivery(key) && !controller.signal.aborted) {
          patch(key, (current) => ({
            ...current,
            messages: current.messages.slice(0, message.embeddedJobId ? -1 : -2),
            queued: [{ ...delivery, deliveryUncertain: false }, ...(current.queued ?? [])],
            pendingDelivery: undefined,
            processing: false,
            waitingForWorktree: false,
          }))
          return
        }
        try {
          const predictionId = prediction.begin()
          request = predictionId ? { id: predictionId, scope: predictionScope } : undefined
          issuedPrediction.current = request
          task = await run(predictionId ? { ...options, predictionId } : options, onUpdate, controller.signal)
          break
        } catch (error) {
          if (controller.signal.aborted) {
            withdrewWhileWaiting = true
            throw error
          }
          if (errorMessage(error) !== HEADLESS_WORKTREE_BUSY_MESSAGE) throw error
          patch(key, (current) => current.waitingForWorktree ? current : {
            ...current,
            waitingForWorktree: true,
            waitingForWorktreeReason: 'running',
          })
          if (!mounted.current || pendingCancels.current.has(key)) {
            withdrewWhileWaiting = true
            throw error
          }
          let turns: HeadlessActiveTurn[] | undefined
          try { turns = await window.prime?.headless?.active?.(projectId) } catch { turns = undefined }
          if (!mounted.current || pendingCancels.current.has(key)) {
            withdrewWhileWaiting = true
            throw error
          }
          const holder = turns?.find((turn) => turn.projectId === projectId && turn.state === 'running' && turn.job
              && ownsJob(turn.job) && !ignoredJobs.current.has(turn.job.id))
            ?? turns?.find((turn) => (turn.state === 'starting' || turn.state === 'settling') && blocksWorktree(turn))
          if (holder) {
            // The worktree is legitimately owned by another turn (usually one
            // recovered in the host after a reload). Put this input back in
            // the queue and adopt the owner instead of treating the busy
            // worktree as a failed send.
            patch(key, (current) => ({
              ...current,
              messages: current.messages.slice(0, message.embeddedJobId ? -1 : -2),
              queued: [{ ...message, persistenceId: delivery.persistenceId, deliveryUncertain: false }, ...(current.queued ?? [])],
              pendingDelivery: undefined,
              processing: false,
              waitingForWorktree: !holder.job,
              waitingForWorktreeReason: holder.job ? 'running' : 'starting',
              error: undefined,
              queuePaused: false,
            }))
            if (holder.job) adoptJob(key, holder.job)
            deferredToOwner = true
            throw error
          }
          // Busy without a visible owner is a short host-side race. Keep the
          // input queued and retry; never expire it into an unsendable state.
          // The project-state RPC can still distinguish pre-turn preparation.
          const state = await window.prime?.headless?.projectState?.(projectId)?.catch(() => undefined)
          if (state?.starting) {
            patch(key, (current) => ({ ...current, waitingForWorktreeReason: 'starting' }))
            await new Promise<void>((resolve) => setTimeout(resolve, 2_000))
          } else {
            await new Promise<void>((resolve) => setTimeout(resolve, 1_000))
          }
          if (!mounted.current || pendingCancels.current.has(key)) {
            withdrewWhileWaiting = true
            throw error
          }
        }
      }
      admitted = true
      recoveredHistory.current = undefined
      if (projectBot) onMessageAccepted?.(prompt)
      startingTasks.current.delete(key)
      activeJobId = task.id
      tasks.current.set(key, task)
      if (draftProjectId && delivery.persistenceId) {
        confirmedDeliveries.current.add(delivery.persistenceId)
        removePendingInput(window.localStorage, role, draftProjectId, choice, delivery.persistenceId)
      }
      patch(key, (current) => ({
        ...current,
        pendingDelivery: undefined,
        waitingForWorktree: false,
      }))
      const pendingCancel = pendingCancels.current.get(key)
      if (pendingCancel) {
        void task.cancel().then(pendingCancel.resolve, () => pendingCancel.resolve(false)).finally(() => pendingCancels.current.delete(key))
      }
      const final = await task.result
      if (final.recoveryWarning) patch(key, current => ({ ...current, recoveryWarning: final.recoveryWarning }))
      hiddenQueries.get(projectId)?.settled.add(final.id)
      const succeeded = final.status === 'completed' || final.status === 'idle'
      const command = succeeded && !pendingCancels.current.has(key) && role === 'bot' && !projectBot
        ? /^AIO_(REQUEST|REPLACE)_WORKTREE(?: (\S+))?$/u.exec(final.worktreeRequest ?? final.text.trim()) : null
      if (command && (command[1] === 'REQUEST' ? onRequestWorktree : onReplaceWorktree)) {
        const branch = command[2]
        const replace = command[1] === 'REPLACE'
        acceptsUpdates = false
        issuedPrediction.current = undefined
        try {
          if ((replace && !branch) || (branch && !prompt.includes(branch))) {
            throw new Error(locale === 'zh-CN' ? '请明确指定工作树来源分支。' : 'Specify the worktree base branch explicitly.')
          }
          const target = replace ? await onReplaceWorktree?.(branch) : await onRequestWorktree?.(branch)
          if (!target || !mounted.current) return
          recoveredHistory.current = {}
          setHostReconciledKey(undefined)
          patch(key, current => ({
            ...current, job: undefined, processing: false, resume: undefined, botConversationId: undefined,
            messages: replace ? [...current.messages.slice(0, -1), {
              role: 'assistant', text: locale === 'zh-CN'
                ? `已从 ${target.createdFrom ?? branch} 重新创建工作树，原工作树已移入回收站。`
                : `Recreated the worktree from ${target.createdFrom ?? branch}. The previous worktree is in the recycle bin.`,
            }] : current.messages.slice(0, -2),
            queued: replace ? current.queued : [{ ...message, persistenceId: crypto.randomUUID(), embeddedJobId: undefined }, ...(current.queued ?? [])],
          }))
        } catch (error) {
          patch(key, current => ({
            ...current, job: undefined, processing: false, error: errorMessage(error), queuePaused: true,
            messages: current.messages.slice(0, -1),
            draft: current.draft || prompt, images: current.images?.length ? current.images : message.images,
          }))
        }
        return
      }
      if (request && issuedPrediction.current === request) {
        if (succeeded && task.id && final.id === task.id && final.pluginId === choice && final.projectId === projectId
          && final.cwd && sameCwd(final.cwd, cwd) && final.predictionId === request.id
          && (!final.role || final.role === role)
          && (!final.botConversationId || final.botConversationId === conversationId
            || (conversationId && final.requestedBotConversationId === conversationId))
          && !pendingCancels.current.has(key)) {
          if (final.inputPredictionAvailable) request.verifiedJob = final.id
          prediction.finish(request.id, final.prediction)
        } else {
          issuedPrediction.current = undefined
        }
      }
      // A successful turn owns both the inbox inputs the model reported as
      // handled and the inputs accepted by the provider's native steering
      // channel. A failed turn leaves every queued input for the next turn.
      const steered = succeeded ? steeredDeliveries.current.get(final.id) : undefined
      const handled = new Set([...(succeeded ? final.handledInputIds ?? [] : []), ...(steered ?? [])])
      steeredDeliveries.current.delete(final.id)
      if (inputOffers.current?.jobId === final.id) inputOffers.current = undefined
      for (const inputId of handled) {
        confirmedDeliveries.current.add(inputId)
        if (draftProjectId) removePendingInput(window.localStorage, role, draftProjectId, choice, inputId)
      }
      patch(key, (current) => {
        const adopted = (current.queued ?? []).filter(({ persistenceId }) => persistenceId && handled.has(persistenceId))
        const messages = updateAssistant(current.messages, { ...final, startedAt: final.startedAt ?? startedAt, completedAt: final.completedAt ?? Date.now() })
        const missing = adopted.filter(({ embeddedJobId }) => !embeddedJobId)
        if (missing.length) messages.splice(messages.length - 1, 0, ...missing.map((entry): HeadlessBotMessage => ({
          role: 'user', text: entry.text, images: entry.images, timestamp: entry.submittedAt,
        })))
        const remaining = adopted.length ? current.queued?.filter((entry) => !adopted.includes(entry)) : current.queued
        return {
          ...current, job: final, processing: false, pendingDelivery: undefined,
          ...(firstHandoffTurn ? { handoff: { ...firstHandoffTurn, awaitingFirstTurn: false } } : {}),
          handoffBlocked: Boolean(firstHandoffTurn && !succeeded && remaining?.length),
          queuePaused: !succeeded && (role !== 'bot' || interruptedBotTurn(final) || Boolean(firstHandoffTurn && remaining?.length)),
          resume: final.resume ?? current.resume,
          botConversationId: final.botConversationId ?? current.botConversationId,
          error: final.status === 'failed' ? final.error ?? (role === 'bot' ? t('headlessBot.failed') : ordinaryCopy.failed) : undefined,
          queued: succeeded ? remaining
            : remaining?.map((entry) => entry.steered ? { ...entry, steered: false } : entry),
          messages,
        }
      })
    } catch (error) {
      const failure = errorMessage(error)
      if (withdrewWhileWaiting && draftProjectId && delivery.persistenceId) {
        removePendingInput(window.localStorage, role, draftProjectId, choice, delivery.persistenceId)
      }
      pendingCancels.current.get(key)?.resolve(withdrewWhileWaiting)
      pendingCancels.current.delete(key)
      // Native delivery is only confirmed by a successful turn. Re-expose
      // steered entries to the queue so a failed turn can be retried.
      if (activeJobId) {
        steeredDeliveries.current.delete(activeJobId)
        if (inputOffers.current?.jobId === activeJobId) inputOffers.current = undefined
      }
      // When the worktree is owned by an adopted turn, this input is already back
      // in the queue and must not be reported as a failed delivery.
      if (!deferredToOwner || withdrewWhileWaiting) patch(key, (current) => {
        const uncertain = !admitted && (role === 'bot' || firstHandoffTurn) && !withdrewWhileWaiting
        const queued = uncertain
          ? [{ ...message, persistenceId: delivery.persistenceId, deliveryUncertain: true }, ...(current.queued ?? [])]
          : !admitted && message.images?.length ? [message, ...(current.queued ?? [])] : current.queued
        return {
          ...current,
          draft: fromDraft && scope?.selectedSkills?.length ? (current.draft || scope.draft) : admitted || message.images?.length || uncertain
            ? current.draft : current.draft ? `${prompt}\n${current.draft}` : prompt,
          selectedSkills: fromDraft ? (current.selectedSkills?.length ? current.selectedSkills : scope?.selectedSkills) : current.selectedSkills,
          queued: queued?.map((entry) => entry.steered ? { ...entry, steered: false } : entry),
          messages: admitted ? current.messages : current.messages.slice(0, message.embeddedJobId ? -1 : -2),
          error: withdrewWhileWaiting ? undefined : failure,
          job: undefined,
          processing: false,
          waitingForWorktree: false,
          pendingDelivery: undefined,
          ...(firstHandoffTurn && admitted ? { handoff: { ...firstHandoffTurn, awaitingFirstTurn: false } } : {}),
          handoffBlocked: Boolean(firstHandoffTurn),
          queuePaused: role !== 'bot' || !withdrewWhileWaiting,
        }
      })
    } finally {
      acceptsUpdates = false
      startingTasks.current.delete(key)
      tasks.current.delete(key)
      inFlight.current.delete(key)
    }
  })

  const nextMessage = scope?.handoffBlocked || (handoff?.awaitingFirstTurn && scope?.queued?.[0]?.deliveryUncertain)
    ? undefined : scope?.queued?.find((message) => !message.deliveryUncertain)
  // Delivered inputs stay in the queue until settlement so a failed turn can retry them.
  const showRestoredQueueHint = !writesBlocked && running && scope?.restoredJobId
    && scope.restoredJobId === scope.adoptedJobId && scope.adoptedJobId === scope.job?.id
    && !scope.queuePaused && !scope.waitingForWorktree && nextMessage
    && scope.queued?.some(({ deliveryUncertain, steered, persistenceId }) =>
      !deliveryUncertain && !steered && !(persistenceId && scope.job?.handledInputIds?.includes(persistenceId)))
  const runningInputJobId = !writesBlocked && !scope?.queuePaused && !handoffRequest && !switchingProvider && !scope?.handoffBlocked
    && busy && !scope?.pendingDelivery && running ? scope?.job?.id : undefined
  const mayOfferRunningInput = useStableCallback((jobId: string) => jobId === runningInputJobId)
  useEffect(() => {
    const headless = window.prime?.headless
    if (!runningInputJobId || (!headless?.steer && !headless?.offerBotInput)) return
    if (inputOffers.current?.jobId !== runningInputJobId) {
      inputOffers.current = {
        jobId: runningInputJobId, steering: new Set(), declined: new Set(), offered: new Set(), attempts: new Map(),
      }
    }
    const offers = inputOffers.current
    const retry = (inputId: string) => {
      offers.offered.delete(inputId)
      const attempts = (offers.attempts.get(inputId) ?? 0) + 1
      offers.attempts.set(inputId, attempts)
      // The Bot attaches to a job shortly after it is published. Retry for a
      // bounded time instead of treating the first refusal as final, which
      // used to leave the message visible in the transcript but never sent.
      if (attempts >= 30 || inputOffers.current?.jobId !== runningInputJobId) return
      window.setTimeout(() => {
        if (mounted.current && inputOffers.current?.jobId === runningInputJobId) {
          setOfferRetryTick((tick) => tick + 1)
        }
      }, 1_000)
    }
    const offer = (message: QueuedMessage) => {
      const inputId = message.persistenceId
      // The inbox protocol carries at most 4 KiB; longer inputs stay queued for
      // the next turn, where they are sent as the turn's full prompt.
      if (!inputId || !headless?.offerBotInput || message.text.length > 4096 || !mayOfferRunningInput(runningInputJobId)) return
      offers.offered.add(inputId)
      void headless.offerBotInput(runningInputJobId, inputId, message.text)
        .then((offered) => { if (!offered) retry(inputId) }, () => retry(inputId))
    }
    for (const message of scope?.queued ?? []) {
      if (handoff?.awaitingFirstTurn && message.handoffJobId !== runningInputJobId) continue
      const id = message.persistenceId
      if (!id || message.deliveryUncertain || message.images?.length || message.steered) continue
      if (steeredDeliveries.current.get(runningInputJobId)?.has(id) || offers.offered.has(id) || offers.steering.has(id)) continue
      // Native steering was already declined for this input; keep retrying the
      // inbox path instead of attempting the same steer again.
      if (offers.declined.has(id)) { offer(message); continue }
      offers.steering.add(id)
      if (!headless?.steer) { offers.steering.delete(id); offer(message); continue }
      // Prefer the provider's native steering channel (OMP RPC, Claude
      // stream-json, Codex turn/steer). Providers without one report false and
      // fall back to the durable inbox/next-turn protocol.
      // A native steer continues this job. Reuse its request instead of
      // appending another hidden instruction or modifying the queued text.
      if (scope?.job?.predictionId && issuedPrediction.current?.scope === predictionScope
        && issuedPrediction.current.id === scope.job.predictionId) prediction.begin(scope.job.predictionId)
      void headless.steer(runningInputJobId, message.text).then((steered) => {
        offers.steering.delete(id)
        if (!mounted.current || inputOffers.current?.jobId !== runningInputJobId) return
        if (!steered) { offers.declined.add(id); offer(message); return }
        const delivered = steeredDeliveries.current.get(runningInputJobId) ?? new Set<string>()
        delivered.add(id)
        steeredDeliveries.current.set(runningInputJobId, delivered)
        if (key) patch(key, (current) => ({
          ...current,
          queued: current.queued?.map((entry) => entry.persistenceId === id ? { ...entry, steered: true } : entry),
        }))
      }, () => {
        offers.steering.delete(id)
        if (!mounted.current || inputOffers.current?.jobId !== runningInputJobId) return
        offers.declined.add(id)
        offer(message)
      })
    }
  }, [mayOfferRunningInput, offerRetryTick, runningInputJobId, scope?.queued, key])
  const atTurnBoundary = !writesBlocked && hostReconciledKey === key && !busy && !running && !scope?.restoredJobId && !scope?.waitingForWorktree
  useEffect(() => {
    if (!key || !handoffRequest || !onBotHandoff || choice === 'none' || switchingProvider
      || !atTurnBoundary || inFlight.current.has(key)) return
    if (!handoffProviders?.includes(handoffRequest.target)) return
    setHostReconciledKey(undefined)
    patch(key, (current) => ({
      ...current,
      handoffRequest: undefined,
      queued: handoffRequest.instruction ? [handoffRequest.instruction, ...(current.queued ?? [])] : current.queued,
      handoff: { target: handoffRequest.target, from: choice, awaitingFirstTurn: true },
      handoffBlocked: undefined,
      handoffConflict: false,
      queuePaused: false,
      resume: undefined,
      job: undefined,
      modelRoute: undefined,
      error: undefined,
    }))
    onBotHandoff(handoffRequest.target)
  }, [atTurnBoundary, choice, handoffProviders, handoffRequest, key, onBotHandoff, switchingProvider])
  useEffect(() => {
    // A turn restored from disk may still be running in the host. Wait for the
    // reconciliation to release it before dispatching queued inputs.
    if (atTurnBoundary && !handoffRequest && !switchingProvider && !scope?.queuePaused && nextMessage && canDispatch) {
      void startTurn(nextMessage).catch((error) => {
        if (key) setActionError({ key, message: errorMessage(error) })
      })
    }
  }, [atTurnBoundary, canDispatch, handoffRequest, key, nextMessage, scope?.queuePaused, startTurn, switchingProvider])

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (skillPicker.onKeyDown(event)) return
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey
      || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || messageEnterAction === 'newline') return
    event.preventDefault()
    if (!event.repeat) event.currentTarget.form?.requestSubmit()
  }

  const cancel = useStableCallback(async (pausePending = true): Promise<boolean> => {
    prediction.cancel()
    issuedPrediction.current = undefined
    if (readOnly || !key) return false
    const task = tasks.current.get(key)
    if (pausePending && role !== 'bot' && (task || inFlight.current.has(key))) patch(key, (current) => ({ ...current, queuePaused: true }))
    if (!task && inFlight.current.has(key)) {
      const existing = pendingCancels.current.get(key)
      if (existing) return existing.promise
      let resolve!: (value: boolean) => void
      const promise = new Promise<boolean>((done) => { resolve = done })
      pendingCancels.current.set(key, { promise, resolve })
      startingTasks.current.get(key)?.abort()
      return promise
    }
    if (!task) {
      const jobId = scope?.restoredJobId ?? scope?.job?.id
      const cancelJob = window.prime?.headless?.cancel
      if (jobId && cancelJob) {
        // An adopted turn has no local task. Cancel it in the host so a stuck
        // provider cannot keep the worktree (and the queue) blocked forever.
        ignoredJobs.current.add(jobId)
        if (pausePending && role !== 'bot') patch(key, (current) => ({ ...current, queuePaused: true }))
        try {
          const cancelled = await cancelJob(jobId)
          if (cancelled) {
            const final: HeadlessJob = scope?.job?.id === jobId
              ? { ...scope.job, status: 'cancelled', completedAt: Date.now() }
              : {
                  id: jobId,
                  pluginId: choice === 'none' ? 'omp' : choice,
                  status: 'cancelled',
                  text: '',
                  ...(projectId ? { projectId } : {}),
                  ...(cwd ? { cwd } : {}),
                  ...(role === 'bot' ? { role: 'bot' as const } : {}),
                }
            settleAdoptedJob(key, final)
            // Keep ignoring this id until the host removes it from active or
            // publishes its terminal event, so a slow cancellation does not
            // immediately re-adopt the dying turn.
            ignoredJobs.current.add(jobId)
          } else {
            // The host could not stop it; adopt the still-running turn again.
            ignoredJobs.current.delete(jobId)
          }
          return cancelled
        } catch (error) {
          ignoredJobs.current.delete(jobId)
          patch(key, (current) => ({ ...current, error: errorMessage(error) }))
          return false
        }
      }
      return false
    }
    try { return await task.cancel() }
    catch (error) { patch(key, (current) => ({ ...current, error: errorMessage(error) })); return false }
  })

  const retryUncertain = (message: QueuedMessage) => {
    if (!key || !canDispatch || (message.attachmentNames?.length && !message.images?.length)) return
    patch(key, (current) => {
      const queued = current.queued ?? []
      if (!queued.some(({ id }) => id === message.id)) return current
      return {
        ...current,
        queued: [{ ...message, deliveryUncertain: false }, ...queued.filter(({ id }) => id !== message.id)],
        handoffBlocked: undefined,
        queuePaused: false,
      }
    })
  }

  const latestMessages = useStableCallback(() => scope?.messages ?? [])
  useImperativeHandle(forwardedRef, () => ({ cancel, latestMessages, requestHandoff }), [cancel, latestMessages, requestHandoff])
  useEffect(() => { runningChangeRef.current?.(busy, scope?.modelRoute) }, [busy, scope?.modelRoute])
  const reportResume = useStableCallback((resume: string) => onResumeChange?.(resume))
  const reportBotConversationId = useStableCallback((id: string) => onBotConversationIdChange?.(id))
  const resume = scope?.resume
  useEffect(() => {
    if (resume && !handoffRequest && !switchingProvider) reportResume(resume)
  }, [handoffRequest, reportResume, resume, switchingProvider])
  const canonicalBotConversationId = scope?.botConversationId
  useEffect(() => {
    if (role === 'bot' && canonicalBotConversationId) reportBotConversationId(canonicalBotConversationId)
  }, [canonicalBotConversationId, reportBotConversationId, role])

  const historyMessages = useMemo(() => interleaveSteeredInputs(scope?.messages ?? []), [scope?.messages])
  const historyLength = historyMessages.length
  // Freeze the first mounted index while visible so streaming and new turns
  // never evict the row being read. A tab switch starts at the recent tail.
  const session = scope?.history?.session
  const [renderedHistory, setRenderedHistory] = useState<{
    key?: string; session?: HeadlessSession; start: number
  }>()
  const historyStart = renderedHistory && renderedHistory.key === key && renderedHistory.session === session
    ? Math.min(renderedHistory.start, Math.max(0, historyLength - 1))
    : Math.max(0, historyLength - HISTORY_RENDER_PAGE)
  useLayoutEffect(() => {
    if (!visible && !initialSession) return
    if (!visible || !historyLength) setRenderedHistory(undefined)
    else if (!renderedHistory || renderedHistory.key !== key || renderedHistory.session !== session || renderedHistory.start !== historyStart) {
      setRenderedHistory({ key, session, start: historyStart })
    }
  }, [visible, initialSession, historyLength, renderedHistory, key, session, historyStart])
  // Keep every queued follow-up in the transcript as a pending user message.
  // A separate queue banner duplicates the same text and hides it from the
  // conversation the user is reading.
  const displayedMessages = useMemo<HeadlessBotMessage[]>(() => {
    const messages = historyMessages
    const queued = scope?.queued?.filter(({ embeddedJobId }) => !embeddedJobId) ?? []
    return queued.length ? [...messages, ...queued.map((message): HeadlessBotMessage => ({
      role: 'user', text: message.text, images: message.images, timestamp: message.submittedAt,
    }))] : messages
  }, [historyMessages, scope?.queued])
  const historyAnchors = useMemo(() => {
    const keys = displayedMessages.map(historyMessageKey)
    const occurrenceFromEnd = new Array<number>(keys.length)
    const indexes = new Map<string, number[]>()
    const counts = new Map<string, number>()
    for (let index = keys.length - 1; index >= 0; index--) {
      const anchor = keys[index]
      occurrenceFromEnd[index] = counts.get(anchor) ?? 0
      counts.set(anchor, occurrenceFromEnd[index] + 1)
      const matching = indexes.get(anchor)
      if (matching) matching.push(index)
      else indexes.set(anchor, [index])
    }
    return { keys, occurrenceFromEnd, indexes }
  }, [displayedMessages])
  const messagesRef = useRef<HTMLDivElement>(null)
  const messageContentRef = useRef<HTMLDivElement>(null)
  const messageElements = useRef<Array<HTMLElement | null>>([])
  const followMessages = useRef(true)
  const preserveOlderScroll = useRef<{ height: number; top: number } | undefined>(undefined)
  const hasEarlierOutput = historyStart > 0 || Boolean(initialSession && scope?.olderCursor)
  const revealEarlierOutput = () => {
    if (!historyStart) return void loadOlderHistory()
    const messages = messagesRef.current
    if (!messages || preserveOlderScroll.current) return
    followMessages.current = false
    preserveOlderScroll.current = { height: messages.scrollHeight, top: messages.scrollTop }
    setRenderedHistory({ key, session, start: Math.max(0, historyStart - HISTORY_RENDER_PAGE) })
  }
  const restoringHistoryPosition = useRef(false)
  const restoredHistoryPosition = useRef<string | undefined>(undefined)
  const autoRestorePages = useRef(0)
  const localReadingTop = useRef(0)
  const [showLatestMessages, setShowLatestMessages] = useState(false)
  const pendingHistoryWrite = useRef<{ key: string; position?: HistoryReadingPosition } | undefined>(undefined)
  const historyWriteFrame = useRef<number | undefined>(undefined)
  const historyWriteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const historyPositionKey = historyProjectId && initialSession
    ? `${HISTORY_POSITION_PREFIX}${encodeURIComponent(historyProjectId)}:${encodeURIComponent(initialSession.id)}`
    : undefined
  const flushHistoryPosition = useStableCallback(() => {
    if (historyWriteFrame.current !== undefined) {
      window.cancelAnimationFrame(historyWriteFrame.current)
      historyWriteFrame.current = undefined
    }
    if (historyWriteTimer.current !== undefined) {
      clearTimeout(historyWriteTimer.current)
      historyWriteTimer.current = undefined
    }
    const pending = pendingHistoryWrite.current
    pendingHistoryWrite.current = undefined
    if (pending) saveHistoryReadingPosition(window.localStorage, pending.key, pending.position)
  })
  const scheduleHistoryPosition = useStableCallback((storageKey: string, position?: HistoryReadingPosition) => {
    pendingHistoryWrite.current = { key: storageKey, position }
    if (historyWriteFrame.current !== undefined || historyWriteTimer.current !== undefined) return
    const commit = () => {
      historyWriteFrame.current = undefined
      historyWriteTimer.current = undefined
      const pending = pendingHistoryWrite.current
      pendingHistoryWrite.current = undefined
      if (pending) saveHistoryReadingPosition(window.localStorage, pending.key, pending.position)
    }
    if (typeof window.requestAnimationFrame === 'function') historyWriteFrame.current = window.requestAnimationFrame(commit)
    else historyWriteTimer.current = setTimeout(commit, 0)
  })
  useEffect(() => {
    window.addEventListener('pagehide', flushHistoryPosition)
    return () => {
      window.removeEventListener('pagehide', flushHistoryPosition)
      flushHistoryPosition()
    }
  }, [flushHistoryPosition])
  useLayoutEffect(() => { messageElements.current.length = displayedMessages.length }, [displayedMessages.length])
  const returnToLatest = () => {
    flushHistoryPosition()
    if (historyPositionKey) saveHistoryReadingPosition(window.localStorage, historyPositionKey)
    restoredHistoryPosition.current = historyPositionKey
    restoringHistoryPosition.current = false
    preserveOlderScroll.current = undefined
    followMessages.current = true
    setShowLatestMessages(false)
  }
  useLayoutEffect(() => {
    followMessages.current = true
    localReadingTop.current = 0
  }, [key])
  useLayoutEffect(() => {
    autoRestorePages.current = 0
    if (visible && !historyPositionKey && !followMessages.current && messagesRef.current) {
      messagesRef.current.scrollTop = localReadingTop.current
    }
  }, [key, historyPositionKey, visible])
  // Hidden workspaces render without their transcript node. Reapply any saved
  // anchor when the tab becomes visible and the scroll container is recreated.
  useLayoutEffect(() => {
    flushHistoryPosition()
    preserveOlderScroll.current = undefined
    restoringHistoryPosition.current = false
    if (visible) restoredHistoryPosition.current = undefined
  }, [flushHistoryPosition, key, historyPositionKey, scope?.history?.session, visible])
  const followLatestMessage = useStableCallback(() => {
    const messages = messagesRef.current
    if (visible && messages && followMessages.current && !restoringHistoryPosition.current) {
      messages.scrollTop = messages.scrollHeight
      setShowLatestMessages(false)
    }
  })
  useLayoutEffect(() => {
    if (preview && messagesRef.current) messagesRef.current.scrollTop = messagesRef.current.scrollHeight
    else followLatestMessage()
  }, [preview, visible, displayedMessages, followLatestMessage])
  useLayoutEffect(() => {
    const messages = messagesRef.current
    const preserved = preserveOlderScroll.current
    if (!messages || !preserved) return
    preserveOlderScroll.current = undefined
    messages.scrollTop = preserved.top + messages.scrollHeight - preserved.height
    localReadingTop.current = messages.scrollTop
  }, [displayedMessages.length, historyStart])
  useLayoutEffect(() => {
    if (!visible || !historyPositionKey || restoredHistoryPosition.current === historyPositionKey) return
    const position = loadHistoryReadingPosition(window.localStorage, historyPositionKey)
    if (!position) {
      restoredHistoryPosition.current = historyPositionKey
      return
    }
    restoringHistoryPosition.current = true
    followMessages.current = false
    // A restored tab can receive its transcript after this component mounts.
    // Keep the restore pending until there is content to match against.
    if (!displayedMessages.length) return
    const matchingIndexes = historyAnchors.indexes.get(position.anchor) ?? []
    const index = matchingIndexes[position.occurrenceFromEnd] ?? -1
    if (index < 0 && scope?.olderCursor) {
      if (scope.loadingOlder) return
      // Keep the anchor protected while waiting for an explicit earlier-page click.
      setShowLatestMessages(true)
      void loadOlderHistory(true)
      return
    }
    if (index >= 0 && index < historyStart) {
      setRenderedHistory({ key, session, start: Math.max(0, index - HISTORY_RENDER_PAGE) })
      return
    }
    restoredHistoryPosition.current = historyPositionKey
    restoringHistoryPosition.current = false
    if (index < 0) {
      saveHistoryReadingPosition(window.localStorage, historyPositionKey)
      setShowLatestMessages(false)
      followMessages.current = true
      followLatestMessage()
      return
    }
    const article = messageElements.current[index]
    if (!article || !messagesRef.current) return
    followMessages.current = false
    messagesRef.current.scrollTop = article.offsetTop + position.offset
    setShowLatestMessages(true)
  }, [displayedMessages, followLatestMessage, historyAnchors, historyPositionKey, historyStart, key, session, loadOlderHistory, scope?.loadingOlder, scope?.olderCursor, visible])
  useLayoutEffect(() => {
    const messages = messagesRef.current
    const content = messageContentRef.current
    if (!visible || !messages || !content || typeof ResizeObserver === 'undefined') return
    // Images and independently refreshed task results can grow after rendering.
    const observer = new ResizeObserver(followLatestMessage)
    observer.observe(messages)
    observer.observe(content)
    return () => observer.disconnect()
  }, [visible, followLatestMessage])
  const requestOverviewAction = useStableCallback((action: OverviewAction, item: ProjectBotOverviewItem) => {
    if (!key) return
    const reference = item.latest.sessionId || item.latest.id
    const prompt = locale === 'zh-CN'
      ? action === 'continue' ? `继续工作项“${item.task}”，沿用原会话 ${reference}。`
        : action === 'approval' ? `定位工作项“${item.task}”的原会话 ${reference}${item.approvalId ? ` 和审批 ${item.approvalId}` : '及待处理审批'}，不要代替我批准。`
          : action === 'pause' ? '暂停本项目所有新派发，保留正在运行的工作。'
            : `接管工作项“${item.task}”，以原会话 ${reference} 为依据，并阻止旧执行者继续控制。`
      : action === 'continue' ? `Continue work item "${item.task}" in its original session ${reference}.`
        : action === 'approval' ? `Locate the original session ${reference}${item.approvalId ? ` and approval ${item.approvalId}` : ' and any pending approval'} for "${item.task}". Do not approve it for me.`
          : action === 'pause' ? `Pause new dispatches across this project. Keep current work running.`
            : `Take over "${item.task}" using original session ${reference}, and prevent the old executor from retaining control.`
    patch(key, (current) => ({ ...current, draft: current.draft.trim() ? `${current.draft}\n\n${prompt}` : prompt }))
    onDraftContentChange?.(true)
    document.querySelector<HTMLTextAreaElement>('.headless-bot-workspace:not([hidden]) [data-testid="headless-bot-input"]')?.focus()
  })
  if (!visible && !preview) return <section className="headless-bot-workspace" data-testid="headless-bot-workspace" data-choice={choice} data-role={role} hidden />
  const selectCopy = role === 'bot' ? t('headlessBot.select') : ordinaryCopy.select
  const formatTime = (time: number) => new Date(time).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })
  const dispatchCopy = locale === 'zh-CN'
    ? { plan: '派发方案', update: '派发调整', model: '默认模型', development: '实施', review: '审查' }
    : { plan: 'Dispatch plan', update: 'Dispatch change', model: 'Default model', development: 'Implementation', review: 'Review' }
  const today = new Date().toDateString()
  let previousUserDate: string | undefined
  let previousUserTime: number | undefined
  const formatDuration = (durationMs: number) => {
    const seconds = Math.round(durationMs / 1_000)
    const units = [['hour', Math.floor(seconds / 3600)], ['minute', Math.floor(seconds / 60) % 60], ['second', seconds % 60]] as const
    return units.filter(([unit, value]) => value || (unit === 'second' && seconds === 0))
      .map(([unit, value]) => new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'short' }).format(value)).join(' ')
  }
  return <section className="headless-bot-workspace" data-testid="headless-bot-workspace" data-choice={choice} data-role={role} aria-label={role === 'bot' ? t('headlessBot.aria') : ordinaryCopy.aria}>
    <div className="headless-bot-workspace__messages scroll-area" ref={messagesRef} aria-live="polite" onScroll={(event) => {
      if (preview) return
      const messages = event.currentTarget
      const atLatest = messages.scrollHeight - messages.clientHeight - messages.scrollTop < 48
      if (!historyPositionKey) localReadingTop.current = messages.scrollTop
      if (restoringHistoryPosition.current) followMessages.current = false
      else {
        followMessages.current = atLatest
        setShowLatestMessages(!atLatest)
      }
      if (messages.scrollTop < 48 && hasEarlierOutput && !scope?.loadingOlder && !restoringHistoryPosition.current) revealEarlierOutput()
      if (historyPositionKey && !atLatest && !restoringHistoryPosition.current) {
        let low = historyStart
        let high = messageElements.current.length - 1
        let anchorIndex = high
        while (low <= high) {
          const middle = (low + high) >>> 1
          const article = messageElements.current[middle]
          if (!article || article.offsetTop + article.offsetHeight > messages.scrollTop) {
            anchorIndex = middle
            high = middle - 1
          } else low = middle + 1
        }
        const anchor = messageElements.current[anchorIndex]
        const message = anchorIndex >= 0 ? displayedMessages[anchorIndex] : undefined
        if (anchor && message) scheduleHistoryPosition(historyPositionKey, {
          anchor: historyAnchors.keys[anchorIndex], offset: messages.scrollTop - anchor.offsetTop,
          occurrenceFromEnd: historyAnchors.occurrenceFromEnd[anchorIndex],
        })
      } else if (historyPositionKey && atLatest && !restoringHistoryPosition.current) {
        scheduleHistoryPosition(historyPositionKey)
      }
    }}>
      <div className="headless-bot-workspace__message-content" ref={messageContentRef}>
      {createdFrom && (!readOnly || onRecoverWorktree) ? <p className="headless-bot-workspace__hint" role="status">
        {t('headlessBot.worktreeCreated', { source: createdFrom })}
      </p> : null}
      {hasEarlierOutput ? <button type="button" disabled={scope?.loadingOlder} onClick={revealEarlierOutput}>
        {scope?.loadingOlder
          ? locale === 'zh-CN' ? '正在加载…' : 'Loading…'
          : locale === 'zh-CN' ? '加载更早内容' : 'Load earlier output'}
      </button> : null}
      {!preview && !readOnly && role === 'bot' && projectId && cwd && conversationId && choice !== 'none'
        ? <BotTaskResults key={JSON.stringify([projectId, cwd, handoffEnabled ? 'bot' : choice, conversationId])} projectId={projectId} cwd={cwd}
          conversationId={conversationId} empty={showEmpty && !displayedMessages.length
            ? <p className="headless-bot-workspace__empty">{t('headlessBot.empty', { bot: providerName })}</p> : null}
          onEdit={task => {
            if (!key) return
            const text = locale === 'zh-CN' ? `将未启动任务 ${task} 的前置任务修改为：` : `Change prerequisites for pending task ${task} to: `
            patch(key, current => ({ ...current, draft: current.draft.trim() ? current.draft + '\n\n' + text : text }))
            onDraftContentChange?.(true)
            document.querySelector<HTMLTextAreaElement>('.headless-bot-workspace:not([hidden]) [data-testid="headless-bot-input"]')?.focus()
          }}
          onAction={requestOverviewAction} overview={projectBot} onOpenOriginalSession={onOpenOriginalSession} />
        : !readOnly && showEmpty && !displayedMessages.length && (choice !== 'omp' || role === 'bot')
          ? <p className="headless-bot-workspace__empty">{choice === 'none' ? selectCopy : role === 'bot' ? t('headlessBot.empty', { bot: providerName }) : ordinaryCopy.empty}</p> : null}
      {displayedMessages.slice(historyStart).map((message, offset) => {
        const index = historyStart + offset
        const candidateDate = message.timestamp === undefined ? undefined : new Date(message.timestamp)
        const date = candidateDate && Number.isFinite(candidateDate.getTime()) ? candidateDate : undefined
        const time = date?.getTime()
        const isUser = message.role === 'user'
        const isEditing = !readOnly && editing && editing.key === key && editing.index === index ? editing : undefined
        const showDate = isUser && date && (previousUserDate !== date.toDateString()
          || (previousUserTime !== undefined && date.getTime() - previousUserTime >= 30 * 60_000))
        if (isUser && date) { previousUserDate = date.toDateString(); previousUserTime = time }
        const pendingInput = message.queuedMessageId === undefined
          ? index >= historyLength ? scope?.queued?.filter(({ embeddedJobId }) => !embeddedJobId)[index - historyLength] : undefined
          : scope?.queued?.find(({ id }) => id === message.queuedMessageId)
        const isPending = Boolean(pendingInput)
        const editableImages = message.images?.every(isDraftImage) ? message.images : undefined
        const editingAllowed = !readOnly && !isPending && isUser && Boolean(key && canSend && (message.text || editableImages?.length))
        return <article ref={(element) => { messageElements.current[index] = element }} data-message-index={index} className={`headless-bot-message is-${message.role}`} key={`${key}:${message.role}:${index}`}>
        {showDate && date ? <time className="headless-message-date" dateTime={date.toISOString()}>
          {date.toDateString() === today ? t('headlessBot.today') : date.toLocaleDateString(locale, { dateStyle: 'medium' })} {formatTime(date.getTime())}
        </time> : null}
        <strong>{isUser ? t('headlessBot.you') : message.provider ? agentName(message.provider) : providerName}</strong>
        {message.images?.length ? <div className="headless-image-strip">{message.images.map((image) => <ImagePreview key={image.id} image={image} />)}</div> : null}
        {!isUser && time !== undefined && message.durationMs !== undefined ? <details className="headless-message-duration">
          <summary>{t('transcript.workedFor', { duration: formatDuration(message.durationMs) })}</summary>
          <span>{formatTime(time - message.durationMs)} – {formatTime(time)}</span>
        </details> : null}
        {message.role === 'assistant' ? <>
          {message.dispatchSummaries?.map((summary) => <section className="headless-bot-dispatch" key={summary.id}
            aria-label={summary.assignments.some(({ previous }) => previous) ? dispatchCopy.update : dispatchCopy.plan}>
            <strong>{summary.assignments.some(({ previous }) => previous) ? dispatchCopy.update : dispatchCopy.plan}
              {summary.assignments.length > 1 ? ` · Team ×${summary.assignments.length}` : ''}
            </strong>
            <ul>{summary.assignments.map(({ task, agent, model, reason, previous, phase, features, continued }) =>
              <li key={task}>
                <span>{task}{phase ? ` · ${dispatchCopy[phase]}` : ''}</span>
                {previous ? <span>
                  {previous.task} · {PROVIDER_NAMES[previous.agent]} · {previous.model ?? dispatchCopy.model}{' → '}
                </span> : null}
                <span>{PROVIDER_NAMES[agent]} · {model ?? dispatchCopy.model}</span>
                <small>{[continued ? (locale === 'zh-CN' ? '续接' : 'Continued') : (locale === 'zh-CN' ? '子代理' : 'Subagent'), ...(features ?? [])].join(' · ')}</small>
                {reason ? <small>{reason}</small> : null}
              </li>)}</ul>
          </section>)}
          {message.textStartOffset ? <small className="headless-bot-workspace__hint" role="status">
            {locale === 'zh-CN'
              ? `较早的 ${message.textStartOffset.toLocaleString(locale)} 个字符已从实时视图移除，任务仍在继续运行。`
              : `${message.textStartOffset.toLocaleString(locale)} earlier characters were removed from the live view while the task continues.`}
          </small> : null}
          <AssistantReply message={message} streaming={running && index === historyLength - 1} onOpenFileLink={openFileLink} />
        </> : <p>{message.text}</p>}
        {isPending && preparing && index === historyLength ? <small role="status">{locale === 'zh-CN' ? '正在准备工作目录…' : 'Preparing working directory…'}</small> : null}
        {pendingInput?.deliveryUncertain ? <>
          <small role="status">
            {locale === 'zh-CN' ? '需要确认投递状态，请核对后再发送。' : 'Delivery needs confirmation. Verify before sending again.'}
          </small>
          {pendingInput.attachmentNames?.length && !pendingInput.images?.length ? <small>
            {locale === 'zh-CN' ? '请重新添加附件' : 'Reattach files'} · {pendingInput.attachmentNames.join(', ')}
          </small> : <button type="button" className="button button--compact" disabled={!canDispatch}
            aria-label={locale === 'zh-CN' ? `重试发送：${pendingInput.text}` : `Retry sending: ${pendingInput.text}`}
            onClick={() => retryUncertain(pendingInput)}>{locale === 'zh-CN' ? '\u91cd\u8bd5\u53d1\u9001' : 'Retry sending'}</button>}
        </> : null}
        {!readOnly && isPending && (role !== 'bot' || !busy) ? <IconButton size="small" label={t('composer.queue.deleteAria', { text: message.text })} onClick={() => {
          if (key && pendingInput) patch(key, (current) => ({
            ...current,
            messages: pendingInput.embeddedJobId
              ? removeLiveFollowUp(current.messages, pendingInput.id) : current.messages,
            queued: current.queued?.filter(({ id }) => id !== pendingInput.id),
          }))
        }}><X size={12} /></IconButton> : (isUser || !busy || index < displayedMessages.length - 1) ? <HeadlessMessageActions
          role={message.role} text={message.text} timestamp={time}
          onError={(error) => { if (key) setActionError({ key, message: errorMessage(error) }) }}
          onEdit={editingAllowed && key ? () => setEditing({ key, index, text: message.text }) : undefined}
        /> : null}
        {isEditing && key ? <form className="headless-message-edit" onSubmit={(event) => {
          event.preventDefault()
          const text = isEditing.text.trim() || (editableImages?.length ? t('composer.images.describe') : '')
          if (!text || !canSend) return
          returnToLatest()
          const current = latestScopes.current[key]
          if (!current) return
          const input = {
            id: ++queueSequence.current, persistenceId: crypto.randomUUID(), text, images: editableImages, submittedAt: Date.now(),
          }
          const target = handoffEnabled ? parseBotHandoff(text) : undefined
          if (target) {
            if (requestHandoff(target, input)) setEditing(undefined)
            return
          }
          const next = {
            ...current, queuePaused: Boolean(current.handoffBlocked), queued: [...(current.queued ?? []), input],
          }
          if (!savePendingNow(next)) return
          patch(key, () => next)
          setEditing(undefined)
        }}>
          <textarea aria-label={t('headlessBot.editMessage')} value={isEditing.text} rows={3}
            onChange={(event) => setEditing({ ...isEditing, text: event.target.value })} />
          <footer>
            <button type="button" className="button button--compact" onClick={() => setEditing(undefined)}>{t('common.cancel')}</button>
            <button type="submit" className="button button--compact" disabled={!canSend || (!isEditing.text.trim() && !editableImages?.length)}>{t('headlessBot.sendEdited')}</button>
          </footer>
        </form> : null}
        {index === displayedMessages.length - 1 && showRestoredQueueHint ? <p className="headless-bot-workspace__hint" role="status">
            {locale === 'zh-CN'
              ? '上一次任务仍在运行，队列将在它结束后继续发送。'
              : 'The previous turn is still running. Queued input will continue when it finishes.'}
          </p> : null}
      </article>
      })}
      </div>
      {showLatestMessages ? <button type="button" className="headless-bot-workspace__latest" onClick={() => {
        returnToLatest()
        const messages = messagesRef.current
        if (messages) messages.scrollTop = messages.scrollHeight
      }}>{locale === 'zh-CN' ? '最新消息' : 'Latest messages'}</button> : null}
    </div>
    {recoveryCandidates.length && !busy && !scope?.queued?.length && !scope?.draft.trim()
      && (role !== 'bot' || !scope?.messages.length)
      ? <section className="headless-bot-workspace__queue composer-queue" aria-label={role === 'bot'
        ? (locale === 'zh-CN' ? '可取回的 Bot 输入' : 'Recoverable Bot input')
        : (locale === 'zh-CN' ? '可取回的待处理输入' : 'Recoverable pending input')}>
        <div className="composer-queue__header">{locale === 'zh-CN' ? '发现同项目、同智能体的待处理输入' : 'Pending input from this project and agent'}</div>
        <ol className="composer-queue__list scroll-area">
          {recoveryCandidates.map((candidate) => <li key={candidate.key} className="composer-queue__item">
            <span className="composer-queue__text">
              {candidate.entries[0]?.text}
              {candidate.sourceBranch || candidate.sourceCwd ? <small>
                {locale === 'zh-CN' ? ' 来源' : ' Source'}: {[candidate.sourceBranch, candidate.sourceCwd].filter(Boolean).join(' · ')}
              </small> : null}
            </span>
            <button type="button" className="button button--compact"
              aria-label={`${role === 'bot'
                ? (locale === 'zh-CN' ? '取回待处理的 Bot 输入' : 'Recover pending Bot input')
                : (locale === 'zh-CN' ? '取回待处理输入' : 'Recover pending input')}: ${candidate.entries[0]?.text ?? ''}`}
              onClick={() => recoverPendingInput(candidate)}>{locale === 'zh-CN' ? '取回' : 'Recover'}</button>
            <IconButton size="small" label={`${locale === 'zh-CN' ? '忽略待处理输入' : 'Dismiss pending input'}: ${candidate.entries[0]?.text ?? ''}`}
              onClick={() => dismissRecoveryCandidate(candidate)}><X size={12} /></IconButton>
          </li>)}
        </ol>
      </section> : null}
    {scope?.handoffBlocked || (scope?.queuePaused && queuedCount > 0) ? <div className="headless-bot-workspace__queue-paused" role="status">
      <span>{locale === 'zh-CN' ? '队列已暂停，待你确认后继续发送。' : 'The queue is paused. Resume when you are ready to send.'}</span>
      <button type="button" className="button button--compact" disabled={!canDispatch || busy} onClick={() => {
        if (key) patch(key, (current) => ({ ...current, queuePaused: false, handoffBlocked: undefined }))
      }}>{locale === 'zh-CN' ? '继续发送' : 'Resume queue'}</button>
    </div> : null}
    {needsValidation && !preview && <p role="status">{locale === 'zh-CN'
      ? '请从侧栏重新打开此会话以验证工作树。'
      : 'Reopen this session from the sidebar to verify its worktree.'}</p>}
    {readOnly && !onRecoverWorktree ? <div className="headless-bot-workspace__hint">
      {t('headlessBot.readOnlyWorktreeHistory')}
      {scope?.error && <p className="headless-bot-workspace__error" role="alert">{scope.error}</p>}
    </div> : <form className="headless-bot-workspace__composer" onSubmit={submit}>
      {scope?.recoveryWarning && <p className="headless-bot-workspace__hint" role="status">{scope.recoveryWarning}</p>}
      {onRecoverWorktree && <p className="headless-bot-workspace__hint" role="status">
        {t(recovering ? 'headlessBot.recoveringWorktree' : 'headlessBot.recoverOnSend')}
      </p>}
      {skillPicker.open ? <SlashSkillPicker skills={skillPicker.filtered} selected={skillPicker.selected} locale={locale} onChoose={skillPicker.choose} /> : null}
      <SelectedSkillChips skills={scope?.selectedSkills ?? []} locale={locale} onRemove={(index) => {
        if (key) patch(key, (current) => ({ ...current, selectedSkills: current.selectedSkills?.filter((_, itemIndex) => itemIndex !== index) }))
        onDraftContentChange?.(Boolean(scope?.draft.trim() || scope?.images?.length || (scope?.selectedSkills?.length ?? 0) > 1))
      }} />
      {scope?.handoffConflict && (handoffRequest || handoff?.awaitingFirstTurn) ? <p role="status">{locale === 'zh-CN'
        ? '已有交接正在处理，请在交接完成后再选择其他 Agent。'
        : 'A handoff is already pending. Wait for it to finish before selecting another Agent.'}</p> : null}
      {handoffRequest ? <p className="headless-bot-workspace__hint" role="status">
        {handoffProviders?.includes(handoffRequest.target)
          ? locale === 'zh-CN'
            ? `将在当前轮次结束后交接给 ${agentName(handoffRequest.target)}。`
            : `Handoff to ${agentName(handoffRequest.target)} is queued for the next turn.`
          : locale === 'zh-CN'
            ? `等待 ${agentName(handoffRequest.target)} 恢复后交接，待发送输入会留在队列中。`
            : `Waiting for ${agentName(handoffRequest.target)} to become available. Pending input stays queued.`}
      </p> : handoff ? <p className="headless-bot-workspace__hint" role="status">
        {locale === 'zh-CN'
          ? `${switchingProvider ? '正在交接给' : '已交接给'} ${agentName(handoff.target)}。`
          : `${switchingProvider ? 'Handing off to' : 'Handed off to'} ${agentName(handoff.target)}.`}
      </p> : null}
      {running && scope.job?.pluginId === 'omp' && !scope.job.text.trim() ? <p className="headless-bot-workspace__hint" aria-live="polite">
        {locale === 'zh-CN' ? 'OMP 正在执行，尚未返回正文。' : 'OMP is running. No text response yet.'}
        {scope.job.tools?.length ? (locale === 'zh-CN'
          ? ` 最近调用：${scope.job.tools.at(-1)?.name}`
          : ` Latest tool: ${scope.job.tools.at(-1)?.name}`) : null}
      </p> : null}
      {scope?.waitingForWorktree ? <p className="headless-bot-workspace__hint" role="status">{t(scope.waitingForWorktreeReason === 'starting' ? 'headlessBot.waitingForWorktreeStarting' : 'headlessBot.waitingForWorktree')}</p> : null}
      {actionError?.key === key && actionError ? <p className="headless-bot-workspace__error" role="alert">{actionError.message}</p> : null}
      {scope?.error && scope.error !== CLAUDE_TURN_TIMEOUT_MESSAGE ? <p className="headless-bot-workspace__error" role="alert">{scope.error}</p> : null}
      {preparationError ? <p className="headless-bot-workspace__error" role="alert">{preparationError}</p> : null}
      {!preparing && !preparationError && (!projectId || !cwd) ? <p className="headless-bot-workspace__hint">{role === 'bot' ? t('headlessBot.noProject') : ordinaryCopy.noProject}</p> : null}
      {!available && choice !== 'none' ? <p className="headless-bot-workspace__hint">
        {role === 'bot' ? t('headlessBot.unavailable', { bot: providerName }) : ordinaryCopy.unavailable}
        {unavailableDetail ? `（${unavailableDetail}）` : ''}
        {locale === 'zh-CN' ? '输入会保留在队列中，恢复后自动发送。' : 'Your input stays queued and sends when the agent is available again.'}
      </p> : null}
      {!canContinue ? <p className="headless-bot-workspace__hint">{locale === 'zh-CN' ? '此会话未保存续接点。' : 'This session has no saved continuation point.'}</p> : null}
      {scope?.images?.length ? <div className="headless-image-strip" aria-label={t('composer.attachments.aria')}>
        {scope.images.map((image) => <ImagePreview key={image.id} image={image} onRemove={() => {
          if (!composing.current) onDraftContentChange?.(Boolean(scope.draft.trim() || scope.selectedSkills?.length || scope.images?.some((item) => item.id !== image.id)))
          if (key) patch(key, (current) => ({ ...current, images: current.images?.filter(({ id }) => id !== image.id), error: undefined }))
        }} />)}
      </div> : null}
      <textarea
        {...prediction.handlers}
        ref={draftRef}
        onPaste={pasteAttachments}
        onDragOver={projectBot ? (event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault() } : undefined}
        onDrop={projectBot ? (event) => {
          if (!event.dataTransfer.files.length) return
          event.preventDefault()
          event.stopPropagation()
          addAttachments(Array.from(event.dataTransfer.files))
        } : undefined}
        onMouseDown={preserveSelectionForRightClickPaste}
        onContextMenu={pasteIntoTextarea}
        data-testid="headless-bot-input"
        value={scope?.draft ?? ''}
        rows={3}
        disabled={!canCompose}
        placeholder={choice === 'none' ? selectCopy : role === 'bot' ? t('headlessBot.placeholder', { bot: providerName }) : ordinaryCopy.placeholder}
        onChange={(event) => {
          const draft = event.target.value
          if (!composing.current && !(event.nativeEvent as InputEvent).isComposing) {
            onDraftContentChange?.(Boolean(draft.trim() || scope?.selectedSkills?.length || scope?.images?.length))
          }
          if (key) patch(key, (current) => ({ ...current, draft }))
          skillPicker.update(draft, event.target.selectionStart, composing.current || (event.nativeEvent as InputEvent).isComposing)
        }}
        onClick={(event) => skillPicker.update(scope?.draft ?? '', event.currentTarget.selectionStart)}
        onCompositionStart={() => { prediction.handlers.onCompositionStart(); composing.current = true; skillPicker.update(scope?.draft ?? '', draftRef.current?.selectionStart ?? 0, true) }}
        onCompositionEnd={(event) => {
          prediction.handlers.onCompositionEnd()
          composing.current = false
          skillPicker.update(event.currentTarget.value, event.currentTarget.selectionStart)
          onDraftContentChange?.(Boolean(event.currentTarget.value.trim() || scope?.selectedSkills?.length || scope?.images?.length))
        }}
        onKeyDown={(event) => { if (skillPicker.open || !prediction.onKeyDown(event)) onKeyDown(event) }}
      />
      {prediction.ghost}
      <footer>
        <div>{botPicker}</div>
        {projectBot && <>
          <input ref={projectFilePicker} hidden multiple type="file" onChange={(event) => {
            addAttachments(Array.from(event.currentTarget.files ?? []))
            event.currentTarget.value = ''
          }} />
          <IconButton label={locale === 'zh-CN' ? '添加附件' : 'Attach files'} disabled={!canCompose} onClick={() => projectFilePicker.current?.click()}><Paperclip size={14} /></IconButton>
        </>}
        {busy && !hasDraft ? <IconButton label={t('headlessBot.stop')} className="headless-bot-workspace__stop" data-testid="headless-bot-cancel" onClick={() => void cancel(role !== 'bot')}><Square size={14} /></IconButton>
          : <button type="submit" className="icon-button" aria-label={t('headlessBot.send')} disabled={!canSubmit}><Send size={14} /></button>}
      </footer>
    </form>}
  </section>
})
