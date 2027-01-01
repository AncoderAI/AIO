import { Send, SquareTerminal } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type FormEvent, type ReactNode } from 'react'
import type { CodingCliPluginStatus, SkillRecord, TerminalAgent } from '@/types/api'
import { pasteIntoTextarea, preserveSelectionForRightClickPaste } from '@/lib/right-click-paste'
import { useI18n, type MessageKey } from '@/lib/i18n'
import { useChoiceFrequency } from '@/hooks/useChoiceFrequency'
import { isComposerImage, readPromptImage } from '@/hooks/useComposerImages'
import { MenuSelect } from './ui'
import { SelectedSkillChips, SlashSkillPicker, useSlashSkillPicker, withSelectedSkills } from './SlashSkillPicker'
import './TerminalWorkspaceInput.css'

export interface TerminalWorkspaceInputProps {
  cwd?: string
  agent: TerminalAgent
  selectionPending?: boolean
  worktreeAvailable?: boolean
  useWorktree?: boolean
  onUseWorktreeChange?(enabled: boolean): void
  cliPlugins?: readonly CodingCliPluginStatus[]
  skills?: SkillRecord[]
  onEnableSkill?(path: string): Promise<string | undefined>
  onSelect(agent: TerminalAgent): void
  agentModelPicker?: ReactNode
  botPicker: ReactNode
  botModelPicker?: ReactNode
  targetLabel?: string
  submissionTarget?: string
  canCancelSubmission?: boolean
  onSend(prompt: string, bindTarget: (target: string) => void, signal: AbortSignal): Promise<void>
  messageEnterAction?: 'send' | 'newline'
}

const choices: TerminalAgent[] = ['omp', 'claude', 'codex', 'pi']
const agentLabelKeys: Record<TerminalAgent, MessageKey> = {
  omp: 'dualWorkspace.agent.omp',
  claude: 'dualWorkspace.agent.claude',
  codex: 'dualWorkspace.agent.codex',
  pi: 'dualWorkspace.agent.pi',
}

export function TerminalWorkspaceInput({ cwd, agent, selectionPending, worktreeAvailable, useWorktree = false, onUseWorktreeChange, cliPlugins, skills, onEnableSkill, onSelect, agentModelPicker, botPicker, botModelPicker, targetLabel, submissionTarget = agent, canCancelSubmission = false, onSend, messageEnterAction = 'send' }: TerminalWorkspaceInputProps) {
  const { locale, t } = useI18n()
  const { countSelection, rankOptions } = useChoiceFrequency('terminal-cli')
  const [draft, setDraft] = useState('')
  const [selectedSkills, setSelectedSkills] = useState<SkillRecord[]>([])
  const skillScope = useRef(`${cwd}\0${submissionTarget}`)
  const [sendingTargets, setSendingTargets] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const [attaching, setAttaching] = useState(false)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const inFlight = useRef(new Map<string, AbortController>())
  const activeTarget = useRef(submissionTarget)
  const draftRevision = useRef(0)
  const sending = sendingTargets.has(submissionTarget)
  const cancelling = sendingTargets.get(submissionTarget) === true
  const error = errors[submissionTarget]
  const notSent = error?.startsWith('Coding CLI did not become ready for terminal input')
    || error === t('terminal.agentNotReady') || error === 'Terminal is not running'
  const cancelled = error?.startsWith('Terminal submission cancelled')
  const uncertain = error?.startsWith('Terminal submission status unknown:') || error?.includes('No response from AIO service:')
  const draftRef = useRef<HTMLTextAreaElement>(null)
  const skillPicker = useSlashSkillPicker({ value: draft, skills, onEnableSkill, inputRef: draftRef, onInsert: (value, skill) => {
    draftRevision.current += 1
    setDraft(value)
    setSelectedSkills((current) => current.some((item) => item.path === skill.path) ? current : [...current, skill])
  } })
  const pendingCaret = useRef<number | undefined>(undefined)
  const plugin = cliPlugins?.find(({ id }) => id === agent)
  const options = useMemo(() => choices.filter((choice) => choice !== 'pi' || cliPlugins?.some(({ id, installed }) => id === 'pi' && installed)).map((choice) => {
    const candidate = cliPlugins?.find(({ id }) => id === choice)
    const unavailable = cliPlugins !== undefined && !candidate?.ready
    return {
      value: choice,
      label: candidate?.name ?? t(agentLabelKeys[choice]),
      disabled: unavailable,
      hint: unavailable ? t('dualWorkspace.agent.unavailable') : undefined,
    }
  }), [cliPlugins, t])

  useLayoutEffect(() => {
    activeTarget.current = submissionTarget
    const next = `${cwd}\0${submissionTarget}`
    if (skillScope.current !== next) { skillScope.current = next; setSelectedSkills([]) }
  }, [cwd, submissionTarget])

  const setTargetError = (target: string, message: string) => {
    setErrors((current) => ({ ...current, [target]: message }))
  }

  const updateSendingTargets = () => {
    setSendingTargets(new Map([...inFlight.current].map(([target, controller]) => [target, controller.signal.aborted])))
  }

  useEffect(() => {
    if (pendingCaret.current === undefined) return
    const caret = pendingCaret.current
    pendingCaret.current = undefined
    draftRef.current?.focus()
    draftRef.current?.setSelectionRange(caret, caret)
  }, [draft])

  // A terminal only carries text, so a pasted image becomes a temporary file
  // whose path is inserted into the draft for the CLI to open.
  const pasteImages = async (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!cwd || sending) return
    const files = Array.from(event.clipboardData?.items ?? [])
      .flatMap((item) => {
        const file = item.kind === 'file' ? item.getAsFile() : null
        return file && isComposerImage(file) ? [file] : []
      })
    if (!files.length) return
    const attach = window.prime?.terminal?.attachImage
    if (!attach) {
      setTargetError(submissionTarget, t('dualWorkspace.terminal.imageUnavailable'))
      return
    }
    if (!event.clipboardData.getData('text/plain')) event.preventDefault()
    const caret = event.currentTarget.selectionStart ?? draft.length
    setAttaching(true)
    setTargetError(submissionTarget, '')
    try {
      const paths: string[] = []
      for (const file of files) paths.push(await attach(await readPromptImage(file)))
      const insertion = paths.map((path) => `${path} `).join('')
      draftRevision.current += 1
      setDraft((current) => current.slice(0, caret) + insertion + current.slice(caret))
      pendingCaret.current = caret + insertion.length
    } catch (reason) {
      setTargetError(submissionTarget, reason instanceof Error ? reason.message : String(reason))
    } finally {
      setAttaching(false)
    }
  }

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    const prompt = withSelectedSkills(draft, selectedSkills, locale)
    let target = submissionTarget
    if (!cwd || !prompt || attaching || selectionPending || uncertain || inFlight.current.has(target)) return
    const revision = draftRevision.current
    const controller = new AbortController()
    inFlight.current.set(target, controller)
    updateSendingTargets()
    setTargetError(target, '')
    try {
      await onSend(prompt, (resolvedTarget) => {
        if (target === resolvedTarget) return
        if (inFlight.current.has(resolvedTarget)) throw new Error(t('terminal.agentNotReady'))
        inFlight.current.delete(target)
        target = resolvedTarget
        skillScope.current = `${cwd}\0${resolvedTarget}`
        inFlight.current.set(target, controller)
        updateSendingTargets()
        setTargetError(target, '')
      }, controller.signal)
      if (draftRevision.current === revision) {
        if (activeTarget.current === target) setDraft('')
        setSelectedSkills([])
      }
    } catch (reason) {
      setTargetError(target, reason instanceof Error ? reason.message : String(reason))
    } finally {
      inFlight.current.delete(target)
      updateSendingTargets()
    }
  }

  return <form className="terminal-workspace-input" data-testid="terminal-workspace-input" onSubmit={submit}>
    {skillPicker.open ? <SlashSkillPicker skills={skillPicker.filtered} selected={skillPicker.selected} locale={locale} onChoose={skillPicker.choose} /> : null}
    <SelectedSkillChips skills={selectedSkills} locale={locale} onRemove={(index) => { setSelectedSkills((current) => current.filter((_, itemIndex) => itemIndex !== index)); draftRevision.current += 1 }} />
    <textarea
      ref={draftRef}
      onPaste={pasteImages}
      onMouseDown={preserveSelectionForRightClickPaste}
      onContextMenu={pasteIntoTextarea}
      data-testid="terminal-workspace-draft"
      rows={3}
      value={draft}
      disabled={!cwd || sending}
      placeholder={cwd ? t('dualWorkspace.terminal.placeholder', { agent: targetLabel ?? plugin?.name ?? t(agentLabelKeys[agent]) }) : t('dualWorkspace.noProject')}
      onChange={(event) => {
        draftRevision.current += 1
        setDraft(event.target.value)
        skillPicker.update(event.target.value, event.target.selectionStart, (event.nativeEvent as InputEvent).isComposing)
      }}
      onClick={(event) => skillPicker.update(draft, event.currentTarget.selectionStart)}
      onCompositionStart={() => skillPicker.update(draft, draftRef.current?.selectionStart ?? draft.length, true)}
      onCompositionEnd={(event) => skillPicker.update(event.currentTarget.value, event.currentTarget.selectionStart)}
      onKeyDown={(event) => {
        if (skillPicker.onKeyDown(event)) return
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.key !== 'Enter' || event.shiftKey || event.altKey) return
        const modified = event.ctrlKey || event.metaKey
        const shouldSend = messageEnterAction === 'send' ? !modified : modified
        if (!shouldSend) return
        event.preventDefault()
        if (!event.repeat) event.currentTarget.form?.requestSubmit()
      }}
    />
    {sending ? <div className="terminal-workspace-input__status" role="status">
      <span title={t(cancelling ? 'dualWorkspace.terminal.cancelling' : 'dualWorkspace.terminal.waitingToSend')}>{t(cancelling ? 'dualWorkspace.terminal.cancelling' : 'dualWorkspace.terminal.waitingToSend')}</span>
      {canCancelSubmission ? <button type="button" disabled={cancelling} onClick={() => {
        inFlight.current.get(submissionTarget)?.abort()
        updateSendingTargets()
      }}>{t('common.cancel')}</button> : null}
    </div> : notSent || cancelled || uncertain ? <div className="terminal-workspace-input__status" role="status">
      {cancelled ? <span title={t('dualWorkspace.terminal.submissionCancelled')}>{t('dualWorkspace.terminal.submissionCancelled')}</span>
        : <details className="terminal-workspace-input__diagnostic">
          <summary title={t(uncertain ? 'dualWorkspace.terminal.submissionUnknown' : 'dualWorkspace.terminal.notSent')}>{t(uncertain ? 'dualWorkspace.terminal.submissionUnknown' : 'dualWorkspace.terminal.notSent')}</summary>
          <p>{error}</p>
        </details>}
      {uncertain ? <button type="button" onClick={() => setTargetError(submissionTarget, '')}>{t('dualWorkspace.terminal.confirmChecked')}</button> : null}
    </div> : error ? <p className="terminal-workspace-input__error composer-notice" role="alert" title={error}>{error.replace(/\s+/g, ' ')}</p> : null}
    <div className="terminal-workspace-input__controls">
      <MenuSelect
        compact
        label={t('dualWorkspace.terminal.selectAgent')}
        icon={<SquareTerminal size={13} />}
        value={agent}
        valueLabel={plugin?.name ?? t(agentLabelKeys[agent])}
        groups={[{ key: 'terminal-agents', options: rankOptions(options) }]}
        disabled={!cwd}
        onChange={(value) => { countSelection(value); onSelect(value as TerminalAgent) }}
      />
      {agentModelPicker}
      {botPicker}
      {botModelPicker}
      {worktreeAvailable ? <label className="terminal-workspace-input__edit"><input type="checkbox" checked={useWorktree} disabled={!cwd || sending} onChange={(event) => onUseWorktreeChange?.(event.currentTarget.checked)} />{t('dualWorkspace.terminal.editMode')}</label> : null}
      <button type="submit" className="icon-button terminal-workspace-input__send" aria-label={t(notSent || cancelled ? 'dualWorkspace.terminal.retry' : 'dualWorkspace.terminal.send')} disabled={!cwd || (!draft.trim() && !selectedSkills.length) || sending || attaching || selectionPending || uncertain}><Send size={14} /></button>
    </div>
  </form>
}
