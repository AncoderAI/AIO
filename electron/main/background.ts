import { app, Menu, nativeImage, Tray } from 'electron'
import type { BrowserWindow, MenuItemConstructorOptions, NativeImage } from 'electron'
import type { AppSettings } from '../../shared/types/api'
import { noopLogger, type Logger } from './logging'

export const BACKGROUND_START_ARG = '--background'

type BackgroundSettings = Pick<AppSettings, 'keepRunningInBackground' | 'launchAtLogin'>

export function shouldStartInBackground(
  argv: readonly string[],
  wasOpenedAtLogin: boolean,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'darwin') return wasOpenedAtLogin || argv.includes(BACKGROUND_START_ARG)
  // Windows login items are configured with this argument below. Unlike macOS,
  // Electron does not reliably report `wasOpenedAtLogin` for every installer,
  // so the argument is the portable source of truth on Windows.
  return platform === 'win32' && argv.includes(BACKGROUND_START_ARG)
}

export interface MacBackgroundControllerOptions {
  iconPath: string
  getSettings(): BackgroundSettings
  onOpen(): void
  onSettings(): void
  onQuit(): void
  startInBackground?: boolean
  platform?: NodeJS.Platform
  packaged?: boolean
  logger?: Logger
}

/**
 * Owns the desktop background lifetime. The historical name is retained for
 * callers and persisted integration points, although the controller now also
 * supports Windows.
 */
export class MacBackgroundController {
  private tray: Tray | null = null
  private backgrounded = false
  private tooltip = 'AncoderWork'
  private readonly platform: NodeJS.Platform
  private readonly packaged: boolean
  private readonly logger: Logger

  constructor(private readonly options: MacBackgroundControllerOptions) {
    this.platform = options.platform ?? process.platform
    this.packaged = options.packaged ?? app.isPackaged
    this.logger = options.logger ?? noopLogger
  }

  start(): void {
    if (!this.supportsBackgroundMode()) return
    const settings = this.options.getSettings()
    this.syncLoginItem(settings.launchAtLogin)
    if (this.options.startInBackground) {
      this.backgrounded = true
      this.ensureTray()
      this.enterBackgroundPresentation()
    } else if (settings.keepRunningInBackground) {
      this.ensureTray()
    }
  }

  isBackgrounded(): boolean {
    return this.backgrounded
  }

  handleWindowClose(window: BrowserWindow): boolean {
    if (!this.supportsBackgroundMode() || !this.options.getSettings().keepRunningInBackground) return false
    this.backgrounded = true
    this.ensureTray()
    window.hide()
    this.enterBackgroundPresentation()
    return true
  }

  handleAllWindowsClosed(): boolean {
    if (!this.supportsBackgroundMode() || (!this.backgrounded && !this.options.getSettings().keepRunningInBackground)) return false
    this.backgrounded = true
    this.ensureTray()
    this.enterBackgroundPresentation()
    return true
  }

  open(): void {
    this.reveal(this.options.onOpen)
  }

  private openSettings(): void {
    this.reveal(this.options.onSettings)
  }

  private reveal(action: () => void, keepTray = this.options.getSettings().keepRunningInBackground): void {
    this.backgrounded = false
    if (this.isMac()) {
      app.setActivationPolicy('regular')
      app.show()
    }
    action()
    if (!keepTray) this.destroyTray()
  }

  setToolTip(text: string): void {
    this.tooltip = text
    this.tray?.setToolTip(text)
  }

  applySettings(previous: AppSettings, next: AppSettings): void {
    if (!this.supportsBackgroundMode()) return
    if (previous.launchAtLogin !== next.launchAtLogin) this.syncLoginItem(next.launchAtLogin)
    if (previous.keepRunningInBackground === next.keepRunningInBackground) return
    if (next.keepRunningInBackground) {
      this.ensureTray()
    } else if (this.backgrounded) {
      this.reveal(this.options.onOpen, false)
    } else {
      this.destroyTray()
    }
  }

  dispose(): void {
    this.destroyTray()
  }

  private isMac(): boolean {
    return this.platform === 'darwin'
  }

  private isWindows(): boolean {
    return this.platform === 'win32'
  }

  private supportsBackgroundMode(): boolean {
    return this.isMac() || this.isWindows()
  }

  private ensureTray(): void {
    if (this.tray) return
    const iconSize = this.isMac() ? 18 : 16
    const icon = nativeImage.createFromPath(this.options.iconPath).resize({ width: iconSize, height: iconSize })
    // Template rendering is a macOS menu-bar feature. Marking a Windows tray
    // icon as a template causes it to lose its normal packaged artwork.
    if (this.isMac()) icon.setTemplateImage(true)
    const tray = new Tray(icon)
    tray.setToolTip(this.tooltip)
    const template: MenuItemConstructorOptions[] = [
      this.menuItem('Open AncoderWork', '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>', () => this.open()),
      { type: 'separator' },
      this.menuItem('Settings...', '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.38a2 2 0 0 0-.73-2.73l-.15-.09a2 2 0 0 1-1-1.74v-.51a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>', () => this.openSettings()),
      this.menuItem('Quit', '<path d="m18 6-12 12M6 6l12 12"/>', () => this.options.onQuit()),
    ]
    tray.setContextMenu(Menu.buildFromTemplate(template))
    // The optional form keeps lightweight Electron mocks usable while real
    // trays on macOS and Windows restore the window on a primary click.
    const eventfulTray = tray as unknown as { on?: (event: string, listener: () => void) => void }
    eventfulTray.on?.('click', () => this.open())
    this.tray = tray
  }

  private enterBackgroundPresentation(): void {
    if (this.isMac()) app.setActivationPolicy('accessory')
  }

  private syncLoginItem(openAtLogin: boolean): void {
    if (!this.packaged || !this.supportsBackgroundMode()) return
    try {
      const current = app.getLoginItemSettings()
      if (this.isWindows()) {
        // Windows has no dependable `wasOpenedAtLogin` signal. Always persist
        // the explicit flag while enabled so its login item starts hidden.
        if (!openAtLogin && !current.openAtLogin) return
        app.setLoginItemSettings(openAtLogin
          ? { openAtLogin: true, args: [BACKGROUND_START_ARG] }
          : { openAtLogin: false })
        return
      }
      if (current.openAtLogin === openAtLogin) return
      app.setLoginItemSettings({ openAtLogin })
    } catch (error) {
      this.logger.error('could not update login item', { reason: error instanceof Error ? error.message : String(error) })
    }
  }

  private menuItem(label: string, iconBody: string, click: () => void): MenuItemConstructorOptions {
    return {
      label,
      ...(this.isMac() ? { icon: menuIcon(iconBody) } : {}),
      click,
    }
  }

  private destroyTray(): void {
    this.tray?.destroy()
    this.tray = null
  }
}

function menuIcon(body: string): NativeImage {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`
  const icon = nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`)
  icon.setTemplateImage(true)
  return icon
}
