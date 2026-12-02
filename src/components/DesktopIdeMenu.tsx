import { AppWindow, LoaderCircle } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import cursorDarkIcon from '@/assets/desktop-ides/cursor-dark.png'
import cursorLightIcon from '@/assets/desktop-ides/cursor-light.png'
import vscodeIcon from '@/assets/desktop-ides/vscode.svg'
import type { DesktopIde, DesktopIdeId } from '@/types/api'
import { errorMessage } from '@/lib/errors'
import { useI18n } from '@/lib/i18n'
import { IconButton } from './ui'
import './DesktopIdeMenu.css'

const USAGE_KEY = 'aio.desktop-ide-usage.v1'

type UsageCounts = Partial<Record<DesktopIdeId, number>>

function readUsage(): UsageCounts {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(USAGE_KEY) ?? '{}')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [DesktopIdeId, number] =>
      ['vscode', 'cursor', 'trae'].includes(entry[0]) && Number.isSafeInteger(entry[1]) && entry[1] >= 0,
    ))
  } catch {
    return {}
  }
}

function writeUsage(usage: UsageCounts): void {
  try {
    window.localStorage.setItem(USAGE_KEY, JSON.stringify(usage))
  } catch {
    // A restricted WebView may disable local storage. IDE launching still works.
  }
}

export function sortDesktopIdes(ides: readonly DesktopIde[], usage: UsageCounts): DesktopIde[] {
  return ides
    .map((ide, index) => ({ ide, index }))
    .sort((left, right) => (usage[right.ide.id] ?? 0) - (usage[left.ide.id] ?? 0) || left.index - right.index)
    .map(({ ide }) => ide)
}

function DesktopIdeMark({ ide }: { ide: DesktopIde }) {
  return <span className={`desktop-ide-menu__mark is-${ide.id}`} data-ide-icon={ide.id} aria-hidden="true">
    {ide.id === 'vscode' ? <img src={vscodeIcon} alt="" draggable={false} /> : null}
    {ide.id === 'cursor' ? <>
      <img src={cursorLightIcon} className="desktop-ide-menu__mark-light" alt="" draggable={false} />
      <img src={cursorDarkIcon} className="desktop-ide-menu__mark-dark" alt="" draggable={false} />
    </> : null}
    {ide.id === 'trae' ? ide.name.slice(0, 1).toUpperCase() : null}
  </span>
}

function focusMenuItem(menu: HTMLElement | null, direction: 'first' | 'last' | 'next' | 'previous'): void {
  const items = [...(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])]
  if (!items.length) return
  const active = items.indexOf(document.activeElement as HTMLButtonElement)
  const index = direction === 'first' ? 0
    : direction === 'last' ? items.length - 1
      : direction === 'next' ? (active + 1 + items.length) % items.length
        : (active - 1 + items.length) % items.length
  items[index]?.focus()
}

export function DesktopIdeMenu({ projectRoot }: { projectRoot?: string }) {
  const { t } = useI18n()
  const rootRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const requestRef = useRef(0)
  const pendingFocusRef = useRef<'first' | 'last' | undefined>(undefined)
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [ides, setIdes] = useState<DesktopIde[]>([])
  const [usage, setUsage] = useState<UsageCounts>(readUsage)
  const usageRef = useRef(usage)
  const [failure, setFailure] = useState('')
  const [launching, setLaunching] = useState<DesktopIdeId>()

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      rootRef.current?.querySelector<HTMLButtonElement>('[data-testid="desktop-ide-menu-trigger"]')?.focus()
    }
    document.addEventListener('pointerdown', closeOutside, true)
    document.addEventListener('keydown', closeOnEscape, true)
    return () => {
      document.removeEventListener('pointerdown', closeOutside, true)
      document.removeEventListener('keydown', closeOnEscape, true)
    }
  }, [open])

  useEffect(() => {
    if (!open || loading || !pendingFocusRef.current) return
    const direction = pendingFocusRef.current
    pendingFocusRef.current = undefined
    focusMenuItem(menuRef.current, direction)
  }, [loading, open])

  const scan = useCallback(async (showStatus = false) => {
    const revision = ++requestRef.current
    if (showStatus) {
      setLoading(true)
      setFailure('')
    }
    try {
      const next = await window.prime?.app?.listDesktopIdes?.()
      if (revision === requestRef.current) setIdes(next ?? [])
    } catch (error) {
      if (revision === requestRef.current) {
        setIdes([])
        if (showStatus) setFailure(errorMessage(error))
      }
    } finally {
      if (revision === requestRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void scan()
    return () => { requestRef.current += 1 }
  }, [scan])

  const discover = () => {
    setOpen(true)
    void scan(true)
  }

  const launch = async (ide: DesktopIde) => {
    setFailure('')
    const nextUsage = { ...usageRef.current, [ide.id]: (usageRef.current[ide.id] ?? 0) + 1 }
    usageRef.current = nextUsage
    setUsage(nextUsage)
    writeUsage(nextUsage)
    setLaunching(ide.id)
    try {
      const launchIde = window.prime?.app?.openDesktopIde
      if (!launchIde) throw new Error(t('desktopIde.unavailable'))
      await launchIde(ide.id, projectRoot)
      setOpen(false)
    } catch (error) {
      setFailure(errorMessage(error))
      setOpen(true)
    } finally {
      setLaunching(undefined)
    }
  }

  const ordered = sortDesktopIdes(ides, usage)
  return <div className="desktop-ide-menu" ref={rootRef}>
    <IconButton
      data-testid="desktop-ide-menu-trigger"
      label={t('desktopIde.openMenu')}
      aria-haspopup="menu"
      aria-expanded={open}
      className={open ? 'is-active' : ''}
      onClick={() => {
        if (open) {
          setOpen(false)
        } else {
          void discover()
        }
      }}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        event.preventDefault()
        if (!open) {
          pendingFocusRef.current = event.key === 'ArrowDown' ? 'first' : 'last'
          void discover()
        }
        else focusMenuItem(menuRef.current, event.key === 'ArrowDown' ? 'first' : 'last')
      }}
    >{ordered[0] ? <DesktopIdeMark ide={ordered[0]} /> : <AppWindow size={17} />}</IconButton>
    {open ? <div
      ref={menuRef}
      className="desktop-ide-menu__popup"
      role="menu"
      aria-label={t('desktopIde.menuAria')}
      onKeyDown={(event) => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        focusMenuItem(menuRef.current, event.key === 'ArrowDown' ? 'next' : event.key === 'ArrowUp' ? 'previous' : event.key === 'Home' ? 'first' : 'last')
      }}
    >
      <strong>{t('desktopIde.title')}</strong>
      {loading ? <p className="desktop-ide-menu__state"><LoaderCircle className="spin" size={14} />{t('desktopIde.scanning')}</p> : null}
      {!loading && ordered.length === 0 && !failure ? <p className="desktop-ide-menu__state">{t('desktopIde.empty')}</p> : null}
      {!loading ? ordered.map((ide) => <button type="button" role="menuitem" key={ide.id} disabled={launching !== undefined} onClick={() => void launch(ide)}>
        <DesktopIdeMark ide={ide} />
        <span>{ide.name}</span>{launching === ide.id ? <LoaderCircle className="spin" size={13} /> : null}
      </button>) : null}
      {failure ? <p className="desktop-ide-menu__error" role="alert">{t('desktopIde.error', { message: failure })}</p> : null}
    </div> : null}
  </div>
}
