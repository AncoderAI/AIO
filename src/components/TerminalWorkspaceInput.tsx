import { Send, SquareTerminal } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type FormEvent, type ReactNode } from 'react'
import type { CodingCliPluginStatus, TerminalAgent } from '@/types/api'
import { pasteIntoTextarea, preserveSelectionForRightClickPaste } from '@/lib/right-click-paste'
import { useI18n, type MessageKey } from '@/lib/i18n'
import { useChoiceFrequency } from '@/hooks/useChoiceFrequency'
import { isComposerImage, readPromptImage } from '@/hooks/useComposerImages'
import { MenuSelect } from './ui'
import './TerminalWorkspaceInput.css'

export interface TerminalWorkspaceInputProps {
  cwd?: string
  agent: TerminalAgent
  selectionPending?: boolean
  worktreeAvailable?: boolean
  useWorktree?: boolean
  onUseWorktreeChange?(enabled: boolean): void
  cliPlugins?: readonly CodingCliPluginStatus[]
  onSelect(agent: TerminalAgent): void
  agentModelPicker?: ReactNode
  botPicker: ReactNode
  botModelPicker?: ReactNode
  targetLabel?: string
  onSend(prompt: string): Promise<void>
  messageEnterAction?: 'send' | 'newline'
}

const choices: TerminalAgent[] = ['omp', 'claude', 'codex', 'pi']
const agentLabelKeys: Record<TerminalAgent, MessageKey> = {
  omp: 'dualWorkspace.agent.omp',
  claude: 'dualWorkspace.agent.claude',
  codex: 'dualWorkspace.agent.codex',
  pi: 'dualWorkspace.agent.pi',
}

export function TerminalWorkspaceInput({ cwd, agent, selectionPending, worktreeAvailable, useWorktree = false, onUseWorktreeChange, cliPlugins, onSelect, agentModelPicker, botPicker, botModelPicker, targetLabel, onSend, messageEnterAction = 'send' }: TerminalWorkspaceInputProps) {
  const { t } = useI18n()
  const { countSelection, rankOptions } = useChoiceFrequency('terminal-cli')
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [attaching, setAttaching] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)
  const draftRef = useRef<HTMLTextAreaElement>(null)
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
      setError(t('dualWorkspace.terminal.imageUnavailable'))
      return
    }
    if (!event.clipboardData.getData('text/plain')) event.preventDefault()
    const caret = event.currentTarget.selectionStart ?? draft.length
    setAttaching(true)
    setError('')
    try {
      const paths: string[] = []
      for (const file of files) paths.push(await attach(await readPromptImage(file)))
      const insertion = paths.map((path) => `${path} `).join('')
      setDraft((current) => current.slice(0, caret) + insertion + current.slice(caret))
      pendingCaret.current = caret + insertion.length
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setAttaching(false)
    }
  }

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    const prompt = draft.trim()
    if (!cwd || !prompt || selectionPending || inFlight.current) return
    inFlight.current = true
    setSending(true)
    setError('')
    try {
      await onSend(prompt)
      setDraft((current) => current === draft ? '' : current)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      inFlight.current = false
      setSending(false)
    }
  }

  return <form className="terminal-workspace-input" data-testid="terminal-workspace-input" onSubmit={submit}>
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
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.key !== 'Enter' || event.shiftKey || event.altKey) return
        const modified = event.ctrlKey || event.metaKey
        const shouldSend = messageEnterAction === 'send' ? !modified : modified
        if (!shouldSend) return
        event.preventDefault()
        if (!event.repeat) event.currentTarget.form?.requestSubmit()
      }}
    />
    {error ? <p className="terminal-workspace-input__error" role="alert">{error}</p> : null}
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
      <button type="submit" className="icon-button terminal-workspace-input__send" aria-label={t('dualWorkspace.terminal.send')} disabled={!cwd || !draft.trim() || sending || attaching || selectionPending}><Send size={14} /></button>
    </div>
  </form>
}
