import { visibleAssistantParts } from '@/lib/events/reduce'
import { useMemo } from 'react'
import { LoaderCircle } from 'lucide-react'
import type { GitStatus, HarnessId, SkillRecord, TranscriptMessage } from '@/types/api'
import { ChangesCard } from './ChangesCard'
import { ErrorBoundary } from './ErrorBoundary'
import { MarkdownText } from './MarkdownText'
import { HARNESS_SHORT_NAMES } from '@/lib/harness'
import { useI18n } from '@/lib/i18n'
import { OmpMark } from './ui'
import { ActivityMessage, AgentMessage, AssistantMessage, GoalMessage, SteerReadMarker, UserMessage } from './transcript/messages'
import { useTranscriptScroll } from './transcript/scroll'
import { ThinkingDots, WorkDisclosure } from './transcript/timeline'

export { classifyTool, formatWorkedDuration } from './transcript/timeline'
export { tokenizeSyntax } from './transcript/syntax'

export function coalesceAssistantTurns(messages: TranscriptMessage[]): TranscriptMessage[] {
  let changed = false
  const grouped: TranscriptMessage[] = []
  for (const message of messages) {
    const previous = grouped.at(-1)
    if (message.role !== 'assistant' || previous?.role !== 'assistant') {
      grouped.push(message)
      continue
    }
    changed = true
    const streaming = Boolean(previous.streaming || message.streaming)
    grouped[grouped.length - 1] = {
      ...previous,
      completedAt: streaming ? undefined : message.completedAt ?? previous.completedAt,
      streaming,
      parts: [...previous.parts, ...message.parts],
    }
  }
  return changed ? grouped : messages
}

interface TranscriptProps {
  messages: TranscriptMessage[]
  git: GitStatus
  /** Active harness; brands the assistant marks and working copy. */
  harness?: HarnessId
  loading?: boolean
  active?: boolean
  showReasoning?: boolean
  showTools?: boolean
  onOpenChanges(): void
  onSuggestion(prompt: string): void
  suggestionsDisabled?: boolean
  /** Render the pinned changes card here; the app docks it beside the composer when false. */
  showPinnedChanges?: boolean
  /** Reserve room for bottom-docked changes and queued-message affordances. */
  onOpenSessionReference?(sessionId: string, harness: HarnessId): void
  /** Discovered skills used for best-effort skill-hit detection on completed assistant turns. */
  skills?: SkillRecord[]
  showWelcome?: boolean
}


const ASSISTANT_MARKS = { omp: OmpMark } satisfies Record<HarnessId, unknown>
function AssistantMark({ harness, size = 24 }: { harness: HarnessId; size?: number }) {
  const Mark = ASSISTANT_MARKS[harness]
  return <Mark size={size} />
}

function ActiveAssistantMessage({ message, harness, showReasoning, showTools }: { message: TranscriptMessage; harness: HarnessId; showReasoning: boolean; showTools: boolean }) {
  const { t } = useI18n()
  const visibleActivity = message.parts.some((part) => part.type === 'thinking' && showReasoning || (part.type === 'toolCall' || part.type === 'toolResult') && showTools || part.type === 'agentMessage')
  return (
    <article className="message message--assistant">
      <div className="assistant-mark"><AssistantMark harness={harness} /></div>
      <div className="message__content">
        {visibleActivity
          ? <WorkDisclosure message={message} parts={message.parts} showReasoning={showReasoning} showTools={showTools} running />
          : <>
            {message.parts.map((part, index) => part.type === 'text' ? <MarkdownText key={index} text={part.text} /> : null)}
            <div className="streaming-state" aria-live="polite"><ThinkingDots /> {t('transcript.assistantWorking', { name: HARNESS_SHORT_NAMES[harness] })}</div>
          </>}
      </div>
    </article>
  )
}



export function Transcript({ messages, git, harness = 'omp', loading, active = false, showReasoning = true, showTools = true, onOpenChanges, onSuggestion, suggestionsDisabled, showPinnedChanges = true, onOpenSessionReference, skills = [], showWelcome = true }: TranscriptProps) {
  const { t } = useI18n()
  const groupedMessages = useMemo(() => coalesceAssistantTurns(messages.map((message) => {
    if (message.role !== 'assistant') return message
    const parts = visibleAssistantParts(message)
    return parts === message.parts ? message : { ...message, parts }
  })), [messages])
  const { announcement, hiddenCount, scrollRef, showEarlier, updatePinnedState, visibleMessages } = useTranscriptScroll(groupedMessages)
  const activeAssistantId = useMemo(() => active && groupedMessages.at(-1)?.role === 'assistant' ? groupedMessages.at(-1)?.id : undefined, [active, groupedMessages])
  const transcriptClasses = [
    'transcript',
    'scroll-area',
    showPinnedChanges && git.files.length ? 'has-pinned-changes' : '',
  ].filter(Boolean).join(' ')

  return <>
    <div ref={scrollRef} className={transcriptClasses} aria-busy={loading} onScroll={updatePinnedState}>
      <div className="sr-only" role="status" aria-live="polite">{announcement}</div>
      <div className="transcript__inner">
        {loading ? <div className="transcript-loading"><LoaderCircle className="spin" size={16} /> {t('transcript.loadingSession')}</div> : null}
        {!loading && messages.length === 0 && showWelcome ? <div className="session-welcome">
          <AssistantMark harness={harness} size={34} />
          <h1>{t('transcript.welcome.title')}</h1>
          <p>{t('transcript.welcome.description', { name: HARNESS_SHORT_NAMES[harness] })}</p>
          <div className="prompt-suggestions">
            <button type="button" disabled={suggestionsDisabled} onClick={() => onSuggestion(t('transcript.suggestion.summarizeProject'))}>{t('transcript.suggestion.summarizeProject')}</button>
            <button type="button" disabled={suggestionsDisabled} onClick={() => onSuggestion(t('transcript.suggestion.findNextTask'))}>{t('transcript.suggestion.findNextTask')}</button>
            <button type="button" disabled={suggestionsDisabled} onClick={() => onSuggestion(t('transcript.suggestion.runTests'))}>{t('transcript.suggestion.runTests')}</button>
          </div>
        </div> : null}
        {hiddenCount > 0 ? <button type="button" className="transcript__show-earlier" onClick={showEarlier}>{t('transcript.showEarlier', { count: Math.min(250, hiddenCount) })}</button> : null}
        {visibleMessages.map((message) => <ErrorBoundary key={message.id} fallback={<div className="message message--render-failure" role="note">{t('transcript.renderFailure')}</div>}>
          {message.kind === 'steer-read-marker' ? <SteerReadMarker message={message} />
            : message.role === 'user' ? <UserMessage message={message} onOpenSessionReference={onOpenSessionReference} />
            : message.role === 'assistant' ? message.streaming || message.id === activeAssistantId
              ? <ActiveAssistantMessage message={message} harness={harness} showReasoning={showReasoning} showTools={showTools} />
              : <AssistantMessage message={message} harness={harness} showReasoning={showReasoning} showTools={showTools} skills={skills} />
            : message.role === 'agent' ? <AgentMessage message={message} />
            : message.role === 'goal' ? <GoalMessage message={message} />
            : message.role === 'tool' || message.role === 'system' ? <ActivityMessage message={message} harness={harness} />
            : <div className={`message message--${message.role}`}>{message.parts.map((part, partIndex) => part.type === 'text' ? <span key={partIndex}>{part.text}</span> : null)}</div>}
        </ErrorBoundary>)}
        {active && !activeAssistantId ? <article className="message message--assistant transcript-active-placeholder" aria-live="polite">
          <div className="assistant-mark"><AssistantMark harness={harness} /></div><div className="streaming-state"><ThinkingDots /> {t('transcript.assistantWorking', { name: HARNESS_SHORT_NAMES[harness] })}</div>
        </article> : null}
        <div />
      </div>
    </div>
    {showPinnedChanges && git.files.length ? <div className="transcript-changes-pin"><ChangesCard git={git} onOpenChanges={onOpenChanges} /></div> : null}
  </>
}
