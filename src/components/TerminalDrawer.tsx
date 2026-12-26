import { ChevronDown, ClipboardPaste, Copy, Maximize2, Minimize2, Plus, Terminal as TerminalIcon, Trash2, X } from 'lucide-react'
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ITheme, Terminal } from '@xterm/xterm'
import { WorkbenchTerminal } from '@/lib/workbench-terminal'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { readClipboardText, writeClipboardText } from '@/lib/clipboard'
import { detectRendererPlatform } from '@/lib/platform-shortcuts'
import { createTerminalColorNormalizer } from '@/lib/terminal-colors'
import { boundTerminalText, TERMINAL_CONTEXT_MAX_CHARS, TERMINAL_SELECTION_MAX_CHARS } from '@/lib/terminal-context'
import { isTerminalCopyShortcut, isTerminalPasteShortcut } from '@/lib/terminal-paste'
import type { TerminalAgent, TerminalPromptContext, TerminalSelectionContext } from '@/types/api'
import { useI18n } from '@/lib/i18n'
import { IconButton } from './ui'
import { ResizeHandle } from './ResizeHandle'

export interface TerminalTaskTarget { tabId: string; submit(text: string, signal?: AbortSignal): Promise<void> }

export interface TerminalLaunch {
  cwd: string
  branch?: string
  ownerProjectId?: string
  shell?: string
  workspaceGeneration: number
  sessionPath?: string
  agent?: TerminalAgent
  fresh?: boolean
  projectId?: string
  restoreId?: string
  role?: 'bot'
  companionAgent?: TerminalAgent
  companionGatewayRoute?: string
  adoptedTerminalId?: string
  adoptedShell?: string
  onConnect?(result: TerminalTaskTarget | Error): void
  connectedTarget?: Promise<TerminalTaskTarget>
}

interface TerminalDrawerProps {
  visible: boolean
  initialLaunch: TerminalLaunch
  workspaceGeneration: number
  sessionPath?: string
  onNewTerminal(): Promise<TerminalLaunch | undefined>
  height: number
  minHeight: number
  maxHeight: number
  defaultHeight: number
  preserveInputFocus?: boolean
  showPaneActions?: boolean
  launches?: TerminalLaunchRequest[]
  onLaunchesConsumed(ids: string[]): void
  onActiveAgentChange?(agent?: TerminalAgent, role?: 'bot', isolated?: boolean, tabId?: string, gatewayRoute?: string, companionAgent?: TerminalAgent, companionGatewayRoute?: string): void
  onTabInteract?(tabId: string): void
  onBotChange?(agent?: TerminalAgent): void
  onBotTerminated?(agent: TerminalAgent): void
  onRestoreSettled?(id: string, started: boolean): void
  onHeightChange(height: number): void
  onHide(): void
  onClose(): void
  onError?(message: string): void
  onSelectionChange?(selection?: TerminalSelectionContext): void
}

export interface TerminalLaunchRequest { id: string; launch: TerminalLaunch }

interface TerminalTab {
  id: string
  number: number
  shellName: string
  connected: boolean
  agent?: TerminalAgent
  gatewayRoute?: string
  launch: TerminalLaunch
}

interface TerminalViewHandle extends TerminalTaskTarget {
  switchGatewayModel(route: string): Promise<void>
  focus(): void
  routeKey(event: KeyboardEvent): boolean
  clear(): void
  clearSelection(): void
  readSelection(): Pick<TerminalPromptContext, 'text' | 'truncated'>
}

interface TerminalViewProps {
  tabId: string
  cwd?: string
  branch?: string
  ownerProjectId?: string
  sessionPath?: string
  shell?: string
  agent?: TerminalAgent
  fresh?: boolean
  projectId?: string
  restoreId?: string
  role?: 'bot'
  adoptedTerminalId?: string
  adoptedShell?: string
  onConnect?: TerminalLaunch['onConnect']
  label: string
  visible: boolean
  preserveInputFocus?: boolean
  onInteract?(): void
  onRestoreSettled?(id: string, started: boolean): void
  onStateChange(state: Pick<TerminalTab, 'shellName' | 'connected'> & { gatewayRoute?: string }): void
  onSelectionChange(text: string, truncated: boolean): void
  onTerminated?(): void
  onError?(message: string): void
}

export interface TerminalDrawerHandle {
  focus(): void
  routeKey(event: KeyboardEvent): boolean
  clearSelection(): void
  readSelectionContext(): TerminalPromptContext | undefined
  submitToAgent(agent: TerminalAgent, text: string): Promise<void>
  getActiveWorkspaceAgent(agent: TerminalAgent, role?: 'bot'): TerminalTaskTarget | Promise<TerminalTaskTarget> | undefined
  getActiveModelSwitchTarget(agent: TerminalAgent): { tabId: string; switchModel(route: string): Promise<void> } | undefined
  activateWorkspaceAgent(agent?: TerminalAgent, cwd?: string, role?: 'bot'): TerminalTaskTarget | undefined
  submitToBot(agent: TerminalAgent, text: string): Promise<void>
  closeBot(): void
}

const AGENT_LABELS: Record<TerminalAgent, string> = { omp: 'OMP', claude: 'Claude Code', codex: 'Codex', pi: 'PI' }

const terminalTheme = (): ITheme => {
  const computed = getComputedStyle(document.documentElement)
  const read = (name: string, fallback: string) => computed.getPropertyValue(name).trim() || fallback
  return {
    background: read('--terminal-bg', '#ffffff'),
    foreground: read('--terminal-text', '#20201e'),
    cursor: read('--accent', '#4d6bfe'),
    selectionBackground: read('--terminal-selection', '#c8beff99'),
    black: read('--terminal-black', '#242423'),
    red: read('--terminal-red', '#b42318'),
    green: read('--terminal-green', '#18794e'),
    yellow: read('--terminal-yellow', '#8a5a00'),
    blue: read('--terminal-blue', '#2768b4'),
    magenta: read('--terminal-magenta', '#7b4bb7'),
    cyan: read('--terminal-cyan', '#197a7d'),
    white: read('--terminal-white', '#686863'),
    brightBlack: read('--terminal-bright-black', '#8b8b83'),
    brightRed: read('--terminal-bright-red', '#b42318'),
    brightGreen: read('--terminal-bright-green', '#18794e'),
    brightYellow: read('--terminal-bright-yellow', '#8a5a00'),
    brightBlue: read('--terminal-bright-blue', '#2768b4'),
    brightMagenta: read('--terminal-bright-magenta', '#7046a3'),
    brightCyan: read('--terminal-bright-cyan', '#177f83'),
    brightWhite: read('--terminal-bright-white', '#20201e'),
  }
}

function readTerminalContent(terminal: Terminal): { content: string; contentTruncated: boolean } {
  const buffer = terminal.buffer.active
  const lines: string[] = []
  let current = ''
  for (let index = 0; index < buffer.length; index += 1) {
    const line = buffer.getLine(index)
    if (!line) continue
    const text = line.translateToString(true)
    if (line.isWrapped) current += text
    else {
      if (current) lines.push(current)
      current = text
    }
  }
  if (current) lines.push(current)
  const bounded = boundTerminalText(lines.join('\n'), TERMINAL_CONTEXT_MAX_CHARS)
  return { content: bounded.text, contentTruncated: bounded.truncated }
}

const TerminalView = forwardRef<TerminalViewHandle, TerminalViewProps>(function TerminalView({ tabId, cwd, branch, ownerProjectId, sessionPath, shell, agent, fresh, projectId, restoreId, role, adoptedTerminalId, adoptedShell, onConnect, label, visible, preserveInputFocus, onInteract, onRestoreSettled, onStateChange, onSelectionChange, onTerminated, onError }, ref) {
  const { t } = useI18n()
  const [starting, setStarting] = useState(Boolean(agent && cwd && window.prime))
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null)
  // Captured on right mousedown: xterm clears the live selection when the TUI
  // receives the mouse report, so the menu cannot read it later.
  const [menuSelection, setMenuSelection] = useState('')
  const containerRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const terminalIdRef = useRef<string | null>(null)
  const runningRef = useRef(false)
  const fitRef = useRef<FitAddon | null>(null)
  const sessionPathRef = useRef(sessionPath)
  const visibleRef = useRef(visible)
  const onRestoreSettledRef = useRef(onRestoreSettled)
  onRestoreSettledRef.current = onRestoreSettled
  const onStateChangeRef = useRef(onStateChange)
  const onSelectionChangeRef = useRef(onSelectionChange)
  const onErrorRef = useRef(onError)
  const onTerminatedRef = useRef(onTerminated)
  const labelRef = useRef(label)
  const tRef = useRef(t)
  const activeContextTimerRef = useRef<number | undefined>(undefined)
  const mountGeneration = useRef(0)
  visibleRef.current = visible
  sessionPathRef.current = sessionPath
  onStateChangeRef.current = onStateChange
  onSelectionChangeRef.current = onSelectionChange
  onErrorRef.current = onError
  onTerminatedRef.current = onTerminated
  labelRef.current = label
  tRef.current = t

  const submit = useCallback(async (text: string, signal?: AbortSignal) => {
    if (signal?.aborted) throw new Error('Terminal submission cancelled')
    const terminal = terminalRef.current
    const id = terminalIdRef.current
    if (!terminal || !id || !runningRef.current || !window.prime) {
      throw new Error(tRef.current('terminal.agentNotReady'))
    }
    const normalized = text.replace(/\r\n?|\n/g, '\r')
    for (const character of normalized) {
      const code = character.charCodeAt(0)
      if ((code < 32 && code !== 9 && code !== 13) || (code >= 127 && code <= 159)) {
        throw new Error(tRef.current('terminal.promptControls'))
      }
    }
    const bridge = window.prime.terminal
    if (bridge.submitTask) {
      if (!signal || !bridge.cancelTaskSubmission) {
        await bridge.submitTask(id, text)
        return
      }
      const submissionId = crypto.randomUUID()
      const cancel = () => { void bridge.cancelTaskSubmission?.(submissionId).catch(() => undefined) }
      const pending = bridge.submitTask(id, text, submissionId)
      signal.addEventListener('abort', cancel, { once: true })
      try {
        await pending
      } finally {
        signal.removeEventListener('abort', cancel)
      }
      return
    }
    const bracketed = terminal.modes.bracketedPasteMode
    if (!bracketed && /[\r\t]/.test(normalized)) throw new Error(tRef.current('terminal.promptMultiline'))
    const input = bracketed ? `\x1b[200~${normalized}\x1b[201~\r` : `${normalized}\r`
    await window.prime.terminal.input(id, input, true)
  }, [])

  useImperativeHandle(ref, () => ({
    tabId,
    switchGatewayModel: async (route) => {
      const id = terminalIdRef.current
      const terminal = window.prime?.terminal
      if (!id || !runningRef.current || !terminal?.switchModel) throw new Error(t('terminal.agentNotReady'))
      await terminal.switchModel(id, route)
    },
    focus: () => terminalRef.current?.focus(),
    routeKey: (event) => {
      const terminal = terminalRef.current
      const input = terminal?.textarea
      if (!terminal || !input || !visibleRef.current || input.closest('[inert]')) return false
      terminal.focus()
      const forwarded = new KeyboardEvent('keydown', event)
      // xterm uses the native key code to map navigation and control combinations.
      Object.defineProperty(forwarded, 'keyCode', { value: event.keyCode })
      if (input.dispatchEvent(forwarded) && !event.ctrlKey && !event.altKey && !event.metaKey && [...event.key].length === 1) {
        terminal.input(event.key, true)
      }
      return true
    },
    clear: () => terminalRef.current?.clear(),
    clearSelection: () => terminalRef.current?.clearSelection(),
    readSelection: () => {
      const terminal = terminalRef.current
      return terminal ? boundTerminalText(terminal.getSelection(), TERMINAL_SELECTION_MAX_CHARS) : { text: '', truncated: false }
    },
    submit,
  }), [submit, tabId])

  const publishActiveContext = () => {
    const terminal = terminalRef.current
    const terminalId = terminalIdRef.current
    if (!visibleRef.current || !terminal || !terminalId || !window.prime) return
    const content = readTerminalContent(terminal)
    window.prime.terminal.setActiveContext(terminalId, { label: labelRef.current, content: content.content, truncated: content.contentTruncated })
  }

  const scheduleActiveContext = () => {
    if (activeContextTimerRef.current !== undefined) return
    activeContextTimerRef.current = window.setTimeout(() => {
      activeContextTimerRef.current = undefined
      publishActiveContext()
    }, 100)
  }

  useEffect(() => {
    if (!visible) {
      const terminalId = terminalIdRef.current
      if (terminalId && window.prime) window.prime.terminal.clearActiveContext(terminalId)
      return
    }
    const frame = requestAnimationFrame(() => {
      try { fitRef.current?.fit() } catch { /* tab is transitioning */ }
      if (!preserveInputFocus || !document.activeElement?.closest('.terminal-workspace-input, [data-workspace-pane="headless"]')) {
        terminalRef.current?.focus()
      }
      scheduleActiveContext()
    })
    return () => cancelAnimationFrame(frame)
  }, [visible, label, preserveInputFocus])

  useEffect(() => {
    const terminalId = terminalIdRef.current
    if (!terminalId || !sessionPath || !window.prime) return
    void window.prime.terminal.bindSession(terminalId, sessionPath).then(() => scheduleActiveContext()).catch(() => undefined)
  }, [sessionPath])

  useEffect(() => {
    if (!contextMenu) return
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('.terminal-context-menu')) setContextMenu(null)
    }
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setContextMenu(null)
    }
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('keydown', dismissOnEscape, true)
    return () => {
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('keydown', dismissOnEscape, true)
    }
  }, [contextMenu])

  const copySelection = () => {
    const terminal = terminalRef.current
    const text = menuSelection || terminal?.getSelection() || ''
    setContextMenu(null)
    if (!terminal) return
    terminal.focus()
    if (text) void writeClipboardText(text).catch(() => undefined)
  }

  const pasteClipboard = () => {
    const terminal = terminalRef.current
    setContextMenu(null)
    if (!terminal) return
    terminal.focus()
    void readClipboardText().then((text) => {
      if (text && terminalRef.current === terminal) terminal.paste(text)
    })
  }

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const generation = ++mountGeneration.current
    const terminal = new WorkbenchTerminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      // Include a CJK face. The IME composition view copies this family; a Latin-only
      // stack makes the preedit wider than the cells and the Chinese glyphs clip.
      fontFamily: '"Cascadia Mono", Consolas, "Microsoft YaHei Mono", "Microsoft YaHei", "PingFang SC", monospace',
      // xterm uses CSS pixels: 11pt is about 14.67px at 96dpi.
      fontSize: 15,
      lineHeight: 1.35,
      scrollback: 5000,
      allowProposedApi: false,
      // screenReaderMode leaves keydown uncancelled, so a Chinese IME commits the
      // same composition twice and the preedit draws on top of itself.
      screenReaderMode: false,
      theme: terminalTheme(),
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(container)
    terminalRef.current = terminal
    fitRef.current = fit
    const platform = detectRendererPlatform()
    // xterm turns Ctrl+V/Ctrl+C into ^V/^C and cancels the browser clipboard
    // events, so paste and selection copy are handled explicitly.
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true
      if (isTerminalPasteShortcut(event, platform)) {
        event.preventDefault()
        event.stopPropagation()
        void readClipboardText().then((text) => {
          if (terminalRef.current !== terminal) return
          if (text) terminal.paste(text)
          // Keep TUI image paste and readline quoted-insert working for an empty text clipboard.
          else terminal.input('\x16', true)
        })
        return false
      }
      if (isTerminalCopyShortcut(event, platform) && terminal.hasSelection()) {
        event.preventDefault()
        event.stopPropagation()
        void writeClipboardText(terminal.getSelection()).catch(() => undefined)
        return false
      }
      return true
    })
    const input = terminal.textarea
    let compositionTimer: number | undefined
    let compositionBeforeBlur: string | undefined
    const onCompositionEnd = (event: CompositionEvent) => {
      if (!event.data) return
      window.clearTimeout(compositionTimer)
      // xterm reads the committed text on its next timer, but clears the textarea on blur.
      compositionTimer = window.setTimeout(() => {
        if (input && document.activeElement !== input && input.value === compositionBeforeBlur) input.value = ''
        compositionTimer = undefined
        compositionBeforeBlur = undefined
      }, 0)
    }
    const beforeInputBlur = () => {
      if (compositionTimer !== undefined) compositionBeforeBlur = input?.value
    }
    const afterInputBlur = () => {
      if (input && compositionBeforeBlur !== undefined) input.value = compositionBeforeBlur
    }
    input?.addEventListener('compositionend', onCompositionEnd)
    input?.addEventListener('blur', beforeInputBlur, true)
    input?.addEventListener('blur', afterInputBlur)
    // Spawn the shell at the drawer's real dimensions. Creating the PTY at
    // xterm's 80x24 default and fitting on the next frame makes zsh redraw its
    // first prompt, leaving its reverse-video `%` end-of-line marker behind.
    try { fit.fit() } catch { /* initial layout is not ready */ }
    requestAnimationFrame(() => { try { fit.fit() } catch { /* initial layout is not ready */ } })

    const themeObserver = new MutationObserver(() => { terminal.options.theme = terminalTheme() })
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

    let offData: (() => void) | undefined
    let offExit: (() => void) | undefined
    let cancelled = false
    let waitingForOutput = Boolean(agent && cwd && window.prime)
    setStarting(waitingForOutput)
    const finishStartup = () => {
      if (!waitingForOutput || cancelled) return
      waitingForOutput = false
      setStarting(false)
    }
    const checkStartupOutput = () => {
      if (!waitingForOutput || cancelled) return
      const buffer = terminal.buffer.active
      for (let row = buffer.viewportY; row < buffer.viewportY + terminal.rows; row++) {
        if (buffer.getLine(row)?.translateToString(true).trim()) {
          finishStartup()
          return
        }
      }
    }
    const bufferedData = new Map<string, string>()
    const bufferedExits = new Map<string, number>()
    let processName = agent ? AGENT_LABELS[agent] : shell?.split(/[\\/]/).at(-1) ?? 'terminal'
    let terminated = false
    const announceExit = (exitCode: number) => {
      if (terminated) return
      terminated = true
      finishStartup()
      runningRef.current = false
      if (restoreId && exitCode !== 0) onRestoreSettledRef.current?.(restoreId, false)
      terminal.writeln(`\r\n\x1b[90m${tRef.current('terminal.processExited', { code: exitCode })}\x1b[0m`)
      onStateChangeRef.current({ shellName: processName, connected: false })
      onTerminatedRef.current?.()
    }
    const inputDisposable = terminal.onData((data) => {
      const id = terminalIdRef.current
      if (id && runningRef.current && window.prime) void window.prime.terminal.input(id, data)
    })
    const resizeDisposable = terminal.onResize(({ cols, rows }) => {
      const id = terminalIdRef.current
      if (id && window.prime) window.prime.terminal.resize(id, cols, rows)
    })
    const selectionDisposable = terminal.onSelectionChange(() => {
      const selection = boundTerminalText(terminal.getSelection(), TERMINAL_SELECTION_MAX_CHARS)
      onSelectionChangeRef.current(selection.text, selection.truncated)
    })

    if (window.prime && cwd) {
      const normalizeColors = createTerminalColorNormalizer()
      // Subscribe before create resolves: a fast shell can emit its prompt or exit before the IPC reply.
      offData = window.prime.terminal.onData((event) => {
        if (event.terminalId === terminalIdRef.current) terminal.write(normalizeColors(event.data), () => {
          checkStartupOutput()
          scheduleActiveContext()
        })
        else if (!terminalIdRef.current) {
          const next = `${bufferedData.get(event.terminalId) ?? ''}${event.data}`
          bufferedData.set(event.terminalId, next.slice(-256 * 1024))
        }
      })
      offExit = window.prime.terminal.onExit((event) => {
        if (event.terminalId === terminalIdRef.current) announceExit(event.exitCode)
        else if (!terminalIdRef.current) bufferedExits.set(event.terminalId, event.exitCode)
      })
      const acceptTerminal = async ({ terminalId, shell: actualShell, gatewayRoute }: { terminalId: string; shell: string; gatewayRoute?: string }) => {
        if (cancelled) { void window.prime.terminal.kill(terminalId); return }
        if (restoreId) onRestoreSettledRef.current?.(restoreId, true)
        terminalIdRef.current = terminalId
        runningRef.current = true
        processName = actualShell.split(/[\\/]/).at(-1) ?? actualShell
        onStateChangeRef.current({ shellName: processName, connected: true, gatewayRoute })
        const replay = adoptedTerminalId && window.prime.terminal.adopt
          ? await window.prime.terminal.adopt(terminalId)
          : undefined
        if (cancelled) return
        const initialOutput = `${bufferedData.get(terminalId) ?? ''}${replay?.data ?? ''}`
        const bindCurrentSession = async () => {
          if (sessionPathRef.current) await window.prime.terminal.bindSession(terminalId, sessionPathRef.current)
          scheduleActiveContext()
        }
        if (initialOutput) terminal.write(normalizeColors(initialOutput), () => {
          checkStartupOutput()
          void bindCurrentSession().catch(() => undefined)
        })
        else void bindCurrentSession().catch(() => undefined)
        const earlyExit = replay?.exit?.exitCode ?? bufferedExits.get(terminalId)
        bufferedData.clear()
        bufferedExits.clear()
        if (earlyExit !== undefined) {
          announceExit(earlyExit)
          onConnect?.(new Error(tRef.current('terminal.processExited', { code: earlyExit })))
        } else {
          onConnect?.({ tabId, submit })
        }
      }
      const creation = adoptedTerminalId
        ? Promise.resolve({ terminalId: adoptedTerminalId, shell: adoptedShell ?? processName })
        : window.prime.terminal.create({ cwd, ...(agent ? {
          agent,
          ...(fresh ? { fresh } : {}),
          ...(projectId ? { projectId } : {}),
          ...(ownerProjectId ? { ownerProjectId } : {}),
          ...(branch ? { branch } : {}),
          ...(restoreId ? { restoreId } : {}),
          ...(role ? { role } : {}),
        } : { shell }), cols: terminal.cols, rows: terminal.rows })
      creation.then(acceptTerminal).catch((error: unknown) => {
        if (cancelled) return
        finishStartup()
        if (restoreId) onRestoreSettledRef.current?.(restoreId, false)
        const message = error instanceof Error ? error.message : typeof error === 'string' && error ? error : tRef.current('terminal.unableToStart')
        onConnect?.(new Error(message))
        terminal.writeln(`\x1b[31m${message}\x1b[0m`)
        onErrorRef.current?.(message)
        if (!terminated) {
          terminated = true
          onTerminatedRef.current?.()
        }
      })
    } else {
      onConnect?.(new Error(tRef.current('terminal.agentNotReady')))
      terminal.writeln(`\x1b[38;5;141m${tRef.current('terminal.placeholder.title')}\x1b[0m`)
      terminal.writeln(`\x1b[90m${tRef.current('terminal.placeholder.description')}\x1b[0m`)
      terminal.write('\r\n\x1b[32m➜\x1b[0m \x1b[36mprime-work\x1b[0m \x1b[90mgit:(main)\x1b[0m ')
    }

    const observer = new ResizeObserver(() => {
      if (!visibleRef.current) return
      requestAnimationFrame(() => { try { fit.fit() } catch { /* drawer is transitioning */ } })
    })
    observer.observe(container)
    return () => {
      cancelled = true
      if (onConnect) queueMicrotask(() => {
        if (mountGeneration.current === generation) onConnect(new Error(tRef.current('terminal.agentNotReady')))
      })
      window.clearTimeout(compositionTimer)
      input?.removeEventListener('compositionend', onCompositionEnd)
      input?.removeEventListener('blur', beforeInputBlur, true)
      input?.removeEventListener('blur', afterInputBlur)
      if (restoreId && !terminalIdRef.current) onRestoreSettledRef.current?.(restoreId, false)
      themeObserver.disconnect()
      observer.disconnect()
      offData?.()
      offExit?.()
      inputDisposable.dispose()
      resizeDisposable.dispose()
      selectionDisposable.dispose()
      if (activeContextTimerRef.current !== undefined) window.clearTimeout(activeContextTimerRef.current)
      const id = terminalIdRef.current
      terminalIdRef.current = null
      runningRef.current = false
      if (id && window.prime) void window.prime.terminal.kill(id)
      terminal.dispose()
      terminalRef.current = null
      fitRef.current = null
    }
  }, [tabId, cwd, branch, ownerProjectId, shell, agent, fresh, projectId, restoreId, role, adoptedTerminalId, adoptedShell, onConnect, submit])

  return <>
    <div
      className="terminal-surface"
      ref={containerRef}
      hidden={!visible}
      onPointerDownCapture={(event) => {
        if (visible && event.button === 0) onInteract?.()
      }}
      onMouseDownCapture={(event) => {
        // Keep the xterm selection and remember it before the TUI can clear it.
        if (event.button !== 2) return
        setMenuSelection(terminalRef.current?.getSelection() ?? '')
        event.preventDefault()
        event.stopPropagation()
      }}
      onContextMenuCapture={(event) => {
        const terminal = terminalRef.current
        if (!visible || !terminal || event.button !== 2) return
        event.preventDefault()
        event.stopPropagation()
        terminal.focus()
        setContextMenu({ x: event.clientX, y: event.clientY })
      }}
    />
    {visible && agent && starting ? <div className="terminal-startup" role="status">{t('terminal.startingAgent', { agent: AGENT_LABELS[agent] })}</div> : null}
    {visible && contextMenu ? createPortal(
      <div
        className="terminal-context-menu"
        role="menu"
        aria-label={t('terminal.contextMenu.aria')}
        style={{ left: Math.max(4, Math.min(contextMenu.x, window.innerWidth - 152)), top: Math.max(4, Math.min(contextMenu.y, window.innerHeight - 84)) }}
        onPointerDown={(event) => event.preventDefault()}
      >
        <button type="button" role="menuitem" disabled={!menuSelection} onClick={copySelection}><Copy size={12}/> {t('common.copy')}</button>
        <button type="button" role="menuitem" onClick={pasteClipboard}><ClipboardPaste size={12}/> {t('common.paste')}</button>
      </div>,
      document.body,
    ) : null}
  </>
})

function createTab(number: number, launch: TerminalLaunch): TerminalTab {
  return {
    id: crypto.randomUUID(),
    number,
    shellName: launch.agent ? `${AGENT_LABELS[launch.agent]}${launch.role === 'bot' ? '_Bot' : ''}` : launch.shell?.split(/[\\/]/).at(-1) ?? 'terminal',
    connected: false,
    agent: launch.agent,
    launch,
  }
}

export const TerminalDrawer = forwardRef<TerminalDrawerHandle, TerminalDrawerProps>(function TerminalDrawer({ visible, initialLaunch, workspaceGeneration, sessionPath, onNewTerminal, height, minHeight, maxHeight, defaultHeight, preserveInputFocus, showPaneActions = true, launches, onLaunchesConsumed, onActiveAgentChange, onTabInteract, onBotChange, onBotTerminated, onRestoreSettled, onHeightChange, onHide, onClose, onError, onSelectionChange }, ref) {
  const { t } = useI18n()
  const nextNumberRef = useRef(2)
  const viewRefs = useRef(new Map<string, TerminalViewHandle>())
  const [tabs, setTabs] = useState<TerminalTab[]>(() => [createTab(1, initialLaunch)])
  const [activeTabId, setActiveTabId] = useState(() => tabs[0].id)
  const lastLaunchRef = useRef<string | undefined>(undefined)
  const [maximized, setMaximized] = useState(false)
  const addingRef = useRef(false)
  const activeTab = tabs.find((tab) => tab.id === activeTabId)
  const cwd = activeTab?.launch.cwd
  // Selection follows the workspace the user is looking at. The PTY itself stays
  // pinned to the cwd captured when the tab opened.
  const selectionAvailable = visible && Boolean(activeTab && (activeTab.launch.sessionPath
    ? activeTab.launch.sessionPath === sessionPath
    : activeTab.launch.workspaceGeneration === workspaceGeneration))
  const tabsRef = useRef(tabs)
  const activeTabIdRef = useRef(activeTabId)
  const onSelectionChangeRef = useRef(onSelectionChange)
  const onActiveAgentChangeRef = useRef(onActiveAgentChange)
  const onBotChangeRef = useRef(onBotChange)
  const onBotTerminatedRef = useRef(onBotTerminated)
  tabsRef.current = tabs
  activeTabIdRef.current = activeTabId
  onSelectionChangeRef.current = onSelectionChange
  onActiveAgentChangeRef.current = onActiveAgentChange
  onBotChangeRef.current = onBotChange
  onBotTerminatedRef.current = onBotTerminated
  const activeAgent = activeTab?.agent

  const closeTab = (tabId: string) => {
    const currentTabs = tabsRef.current
    const index = currentTabs.findIndex((tab) => tab.id === tabId)
    if (index === -1) return
    if (currentTabs.length === 1) {
      onClose()
      return
    }
    const nextTabs = currentTabs.filter((tab) => tab.id !== tabId)
    setTabs(nextTabs)
    viewRefs.current.delete(tabId)
    setActiveTabId((current) => current === tabId ? nextTabs[Math.min(index, nextTabs.length - 1)].id : current)
  }

  const currentSelection = (tabId: string): TerminalSelectionContext | undefined => {
    const tab = tabsRef.current.find((candidate) => candidate.id === tabId)
    const value = viewRefs.current.get(tabId)?.readSelection()
    if (!tab || !value) return undefined
    return { tabId, label: `${tab.shellName} ${tab.number}`, text: value.text, truncated: value.truncated }
  }

  useImperativeHandle(ref, () => ({
    focus: () => { if (visible) viewRefs.current.get(activeTabIdRef.current)?.focus() },
    routeKey: (event) => visible && (viewRefs.current.get(activeTabIdRef.current)?.routeKey(event) ?? false),
    clearSelection: () => viewRefs.current.get(activeTabIdRef.current)?.clearSelection(),
    readSelectionContext: () => {
      if (!selectionAvailable) return undefined
      const tabId = activeTabIdRef.current
      const tab = tabsRef.current.find((candidate) => candidate.id === tabId)
      const value = viewRefs.current.get(tabId)?.readSelection()
      if (!tab || !value?.text) return undefined
      return { tabId, label: `${tab.shellName} ${tab.number}`, cwd, ...value }
    },
    submitToAgent: async (agent, text) => {
      const tabId = activeTabIdRef.current
      const tab = tabsRef.current.find((candidate) => candidate.id === tabId)
      const terminal = viewRefs.current.get(tabId)
      if (tab?.agent !== agent || !terminal) throw new Error(t('terminal.agentNotReady'))
      await terminal.submit(text)
    },
    getActiveWorkspaceAgent: (agent, role) => {
      const id = activeTabIdRef.current
      const tab = tabsRef.current.find((candidate) => candidate.id === id)
      if (tab?.agent !== agent || tab.launch.role !== role) return undefined
      return tab.connected ? viewRefs.current.get(id) : tab.launch.connectedTarget ?? viewRefs.current.get(id)
    },
    getActiveModelSwitchTarget: (agent) => {
      const tabId = activeTabIdRef.current
      const tab = tabsRef.current.find((candidate) => candidate.id === tabId)
      const view = viewRefs.current.get(tabId)
      if ((agent !== 'omp' && agent !== 'pi') || tab?.agent !== agent || tab.launch.role === 'bot' || !tab.connected || !view) return undefined
      return { tabId, switchModel: async (route) => {
        await view.switchGatewayModel(route)
        setTabs((current) => current.map((entry) => entry.id === tabId ? { ...entry, gatewayRoute: route } : entry))
      } }
    },
    activateWorkspaceAgent: (agent, cwd, role) => {
      const candidates = tabsRef.current.filter((tab) => tab.connected
        && (agent === undefined || tab.agent === agent)
        && tab.launch.role === role
        && (cwd === undefined || tab.launch.cwd === cwd))
      const tab = candidates.find(({ id }) => id === activeTabIdRef.current) ?? candidates.at(-1)
      if (!tab) return undefined
      setActiveTabId(tab.id)
      return viewRefs.current.get(tab.id)
    },
    submitToBot: async (agent, text) => {
      const tab = tabsRef.current.find((candidate) => candidate.agent === agent && candidate.launch.role === 'bot')
      const terminal = tab && viewRefs.current.get(tab.id)
      if (!tab || !terminal) throw new Error(t('terminal.agentNotReady'))
      await terminal.submit(text)
    },
    closeBot: () => {
      const tab = tabsRef.current.find((candidate) => candidate.launch.role === 'bot')
      if (tab) closeTab(tab.id)
    },
  }), [cwd, selectionAvailable, t, visible])

  useLayoutEffect(() => {
    if (visible) onActiveAgentChangeRef.current?.(
      activeAgent,
      activeTab?.launch.role,
      Boolean(activeTab?.launch.branch),
      activeTab?.id,
      activeTab?.gatewayRoute,
      activeTab?.launch.companionAgent,
      activeTab?.launch.companionGatewayRoute,
    )
  }, [activeAgent, activeTab?.gatewayRoute, activeTab?.launch.role, activeTab?.launch.branch, activeTab?.launch.companionAgent, activeTab?.launch.companionGatewayRoute, activeTab?.id, visible])

  useEffect(() => {
    onBotChangeRef.current?.(tabs.find((tab) => tab.launch.role === 'bot')?.agent)
  }, [tabs])

  useEffect(() => {
    onSelectionChangeRef.current?.(selectionAvailable ? currentSelection(activeTabId) : undefined)
  }, [activeTabId, selectionAvailable])

  useEffect(() => {
    const needsSessionPath = (tab: TerminalTab) => tab.launch.workspaceGeneration === workspaceGeneration && !tab.launch.sessionPath && !tab.launch.restoreId
    if (!sessionPath || !tabs.some(needsSessionPath)) return
    setTabs((current) => current.map((tab) => needsSessionPath(tab)
      ? { ...tab, launch: { ...tab.launch, sessionPath } }
      : tab))
  }, [sessionPath, tabs, workspaceGeneration])

  useEffect(() => () => onSelectionChangeRef.current?.(undefined), [])

  useEffect(() => {
    if (!launches?.length) return
    const alreadyConsumed = launches.findIndex((launch) => launch.id === lastLaunchRef.current)
    const pending = launches.slice(alreadyConsumed + 1)
    if (!pending.length) return
    lastLaunchRef.current = pending.at(-1)?.id
    const nextTabs = pending.map(({ launch }) => createTab(nextNumberRef.current++, launch))
    const newestTab = nextTabs.at(-1)
    if (newestTab) {
      setTabs((current) => [...current, ...nextTabs])
      setActiveTabId(newestTab.id)
    }
    onLaunchesConsumed(pending.map(({ id }) => id))
  }, [launches, onLaunchesConsumed])

  const addTerminal = async () => {
    if (addingRef.current) return
    addingRef.current = true
    try {
      const launch = await onNewTerminal()
      if (!launch) return
      const tab = createTab(nextNumberRef.current++, launch)
      setTabs((current) => [...current, tab])
      setActiveTabId(tab.id)
    } finally {
      addingRef.current = false
    }
  }

  const closeTerminal = (tabId: string) => closeTab(tabId)

  const updateTab = (tabId: string, state: Pick<TerminalTab, 'shellName' | 'connected'> & { gatewayRoute?: string }) => {
    setTabs((current) => current.map((tab) => tab.id === tabId ? { ...tab, ...state } : tab))
  }

  return (
    <section className={`terminal-drawer ${maximized ? 'is-maximized' : ''}`} aria-label={t('terminal.aria.section')} hidden={!visible}>
      <div className="terminal-views">
        {tabs.map((tab) => (
          <TerminalView
            key={tab.id}
            tabId={tab.id}
            ref={(handle) => { if (handle) viewRefs.current.set(tab.id, handle); else viewRefs.current.delete(tab.id) }}
            cwd={tab.launch.cwd}
            branch={tab.launch.branch}
            ownerProjectId={tab.launch.ownerProjectId}
            sessionPath={tab.launch.sessionPath ?? (!tab.launch.restoreId && tab.launch.workspaceGeneration === workspaceGeneration ? sessionPath : undefined)}
            shell={tab.agent ? undefined : tab.launch.shell}
            agent={tab.agent}
            fresh={tab.launch.fresh}
            projectId={tab.launch.projectId}
            restoreId={tab.launch.restoreId}
            role={tab.launch.role}
            adoptedTerminalId={tab.launch.adoptedTerminalId}
            adoptedShell={tab.launch.adoptedShell}
            onConnect={tab.launch.onConnect}
            preserveInputFocus={preserveInputFocus}
            onInteract={onTabInteract && (() => onTabInteract(tab.id))}
            onRestoreSettled={onRestoreSettled}
            label={`${tab.shellName} ${tab.number}`}
            visible={visible && tab.id === activeTabId}
            onStateChange={(state) => updateTab(tab.id, tab.launch.role === 'bot' && tab.agent
              ? { ...state, shellName: `${AGENT_LABELS[tab.agent]}_Bot` }
              : state)}
            onSelectionChange={(text, truncated) => {
              if (!selectionAvailable || activeTabIdRef.current !== tab.id) return
              onSelectionChangeRef.current?.({ tabId: tab.id, label: `${tab.shellName} ${tab.number}`, text, truncated })
            }}
            onTerminated={tab.launch.role === 'bot' && tab.agent ? () => {
              if (tab.agent) onBotTerminatedRef.current?.(tab.agent)
              closeTab(tab.id)
            } : undefined}
            onError={onError}
          />
        ))}
      </div>
      <div className="terminal-control-bar">
        <div className="terminal-tabs" role="tablist" aria-label={t('terminal.tabs.aria')}>
        {tabs.map((tab) => (
          <div className={`terminal-tab ${tab.id === activeTabId ? 'is-active' : ''}`} key={tab.id}>
            <button type="button" role="tab" aria-label={`${tab.shellName} ${tab.number}`} aria-selected={tab.id === activeTabId} onClick={() => {
              onTabInteract?.(tab.id)
              if (activeTabId === tab.id) viewRefs.current.get(tab.id)?.focus()
              else setActiveTabId(tab.id)
            }}>
              <TerminalIcon size={14}/>
              <span title={tab.launch.branch ? `${tab.launch.branch}\n${tab.launch.cwd}` : undefined}>{tab.shellName} {tab.number}</span>
              {tab.launch.branch ? <small>{tab.launch.branch.split('/').at(-1)}</small> : null}
              <span className={`terminal-live-dot ${tab.connected ? 'is-connected' : ''}`}/>
            </button>
            <button type="button" className="terminal-tab__close" aria-label={t('terminal.tab.close', { number: tab.number })} onClick={() => closeTerminal(tab.id)}><X size={11}/></button>
          </div>
        ))}
        <IconButton label={t('terminal.new')} size="small" onClick={() => { void addTerminal() }}><Plus size={14}/></IconButton>
        </div>
        <div className="terminal-actions">
          {showPaneActions ? <>
          <IconButton label={t('terminal.clear')} onClick={() => viewRefs.current.get(activeTabId)?.clear()}><Trash2 size={13}/></IconButton>
          <IconButton label={maximized ? t('terminal.restore') : t('terminal.maximize')} onClick={() => setMaximized((value) => !value)}>{maximized ? <Minimize2 size={13}/> : <Maximize2 size={13}/>}</IconButton>
          <IconButton label={t('terminal.hide')} onClick={onHide}><ChevronDown size={14}/></IconButton>
          </> : null}
          <IconButton label={t('terminal.close')} onClick={() => closeTerminal(activeTabId)}><X size={14}/></IconButton>
        </div>
      </div>
      {!maximized ? <ResizeHandle orientation="horizontal" inverted label={t('terminal.resize.label')} value={height} min={minHeight} max={maxHeight} defaultValue={defaultHeight} onChange={onHeightChange} /> : null}
    </section>
  )
})
