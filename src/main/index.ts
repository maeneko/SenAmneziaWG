import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, net, Notification, powerMonitor, screen, shell, WebContentsView, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { BETA_NOTICE } from '../shared/notices'
import { IPC, REPORT_MESSAGE_MAX, type ReportOptions, type ReportPreview, type AboutInfo, type AppNotice, type ImportResult, type KeyDevices, type LogSource, type PreviewResult, type RevealView, type SetupInfo, type UpdateState } from '../shared/types'
import { AWG_VERSION_LABEL, detectAwgVersion } from '../shared/awgVersion'
import { VpnLinkError } from './config/vpnLink'
import { parseVpnLink, parseWgConfig } from './config/wgConfig'
import { AppError, asAppError, failureLine } from './appError'
import { resolveEndpoint, systemEndpoint } from './doh'
import { SenLinkError, isSenLink } from './config/senLink'
import { senRequest } from './sen/client'
import { deviceIdFor, deviceName } from './sen/device'
import { SenManager } from './sen/manager'
import { ma7Client, type Ma7Report } from './ma7'
import { buildReport } from './report'
import { Ma7Notices } from './ma7Notices'
import { importantNotices, updateNotice, type SystemNotice } from './systemNotices'
import { buildId } from './buildId'
import { describeSystem } from './systemInfo'
import { describeDevice, startCpuSampler } from './deviceInfo'
import { Logger, RepeatFilter, formatEntries, parseDaemonLine } from './logger'
import { readPywal } from './pywal'
import { loadSettings, loadUiSettings, saveSettings, writeSettingsFile } from './settings'
import { ensureBuiltins } from './config/builtin'
import { ConfigService } from './config/service'
import { resolveRouting } from '../shared/routingRules'
import { resolveDns, sanitizeUiSettings } from '../shared/uiSettings'
import { listTunnels, removeTunnel, saveTunnel, useKeyVault } from './store'
import type { Backend } from './tunnel/backend'
import { createBackend } from './tunnel/createBackend'
import { readMacService, removeMacService, SOCKET_PATH as MAC_SOCKET_PATH } from './tunnel/macos/service'
import { usesService } from './tunnel/macosBackend'
import { HelperClient } from './tunnel/windows/helperClient'
import { TunnelManager } from './tunnel/manager'
import { measurePing } from './tunnel/ping'
import { canRouteByApp, canRunInBackground, readAppOptions, writeAutoStart } from './appOptions'
import { createTray, type AppTray } from './tray'
import { createUninstaller } from './uninstall'
import { startUpdater } from './update'
import { registerSetupIpc } from './setup'
import {
  defaultInstallDir,
  installedAppEnv,
  isSetupMode,
  isMaintenanceMode,
  isUpdateFromApp,
  installerFileOf,
  readInstalledDir,
  readInstalledVersion,
  relaunchArgs,
  seamlessOf,
  exitWaitMs,
  EXIT_WAIT_MS,
  SEAMLESS_EXIT_WAIT_MS,
  MAINTENANCE_FLAG,
  SETUP_HANDOFF_KEY,
  updatedOf,
  versionFromInstaller,
  waitForExit,
  waitPidOf,
  type SeamlessArgs
} from './setup/mode'
import { SETUP_LOG, setupLog } from './setup/diag'
import { sweepHandoffDirs } from './update/tmp'
import { writeMarker } from './update/handoff'

// design.md: surface (light) / surface (dark) — avoids a white flash before the renderer paints.
const BG_LIGHT = '#faf6f0'
const BG_DARK = '#1a1611'

const logger = new Logger()

/**
 * ipcMain.handle, with what a handler throws in the catalog's words (src/shared/errorCatalog.ts): written to the
 * journal as «[КОД] текст · подробности», and passed to the window as «КОД: текст» — ERR-00 for anything the
 * catalog does not know, its own words in the journal only.
 */
function handle<A extends unknown[]>(channel: string, listener: (event: IpcMainInvokeEvent, ...args: A) => unknown): void {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      return await listener(event, ...(args as A))
    } catch (err) {
      const failed = asAppError(err)
      logger.error(failureLine(failed))
      throw failed
    }
  })
}
let window: BrowserWindow | null = null
/**
 * Setup mode only: the application, loaded behind the setup screen and laid over the window once the
 * screen has turned into its first page (see showApp).
 */
let appView: WebContentsView | null = null
let manager: TunnelManager
let sen: SenManager
let ma7Notices: Ma7Notices | null = null
let backend: Backend
let tray: AppTray | null = null
/** Set by before-quit: from then on a close is a close, whoever asked for the quit (tray, update, removal). */
let quitting = false
/** The pending «all windows have been focused for a moment» refresh of the master keys. */
let focusPoll: NodeJS.Timeout | null = null
/**
 * The window shows the application, not the setup screen: only then does closing it leave the process
 * running. During an install a close still means «stop».
 */
let appShown = false

/** A window coming forward starts this soon after the last one did: switching between windows is one trigger. */
const FOCUS_POLL_MS = 2_500
/** On waking, the network needs a moment to come back before the key servers can be asked anything. */
const RESUME_POLL_MS = 3_000
/** The main process has no «network came back» event: this often is enough to hear it without a real cost. */
const NET_WATCH_MS = 30_000

/** Where the application's pushes go: its window, or — after a setup — the view laid over that window. */
const ui = (): WebContents | undefined => (appView ?? window)?.webContents

/** `--maintenance` (Linux): the installed application opens as the installer's «уже установлен» screen. */
const maintenanceMode = isMaintenanceMode(process.argv, process.platform, app.isPackaged)
const setupMode = isSetupMode(process.argv, process.env) || maintenanceMode
setupLog(
  `boot v${app.getVersion()} setup=${setupMode} maintenance=${maintenanceMode} packaged=${app.isPackaged} ` +
    `installer=${installerFileOf() ?? '—'} argv=${process.argv.slice(1).join(' ') || '—'} log=${SETUP_LOG}`
)

// Windows locks a folder while any process has it as its current directory — and an update started by an
// older version hands this setup the installed folder as its cwd. Step out before staging or swapping, or
// the swap's rename is refused with «used by another process» even though nothing holds a file open.
if (setupMode && process.platform === 'win32') {
  try {
    process.chdir(tmpdir())
  } catch (err) {
    logger.warn(`Не удалось выйти из папки программы: ${String(err)}`)
  }
}

/** Windows and Linux: closing the window hides it behind the notification-area icon (Настройки → «Работать в фоне»). */
/** Linux: the tray is an experimental switch (a bare WM has no host for it), and with it off the window just closes. */
const backgroundOn = (): boolean =>
  canRunInBackground() && loadSettings().runInBackground && (process.platform !== 'linux' || loadSettings().linuxTray)

/** The square Windows icon (build/icon-win.png) or the regular one on Linux, shipped next to the helper
 * so the tray can use it without asking the desktop to already know the app (see docs/linux.md on
 * GNOME needing an AppIndicator extension for the tray icon to show up at all). */
const trayIconFile = (): string => (process.platform === 'win32' ? 'icon-win.png' : 'icon.png')
const winIcon = (): string =>
  app.isPackaged
    ? join(process.resourcesPath, process.platform === 'win32' ? 'win' : 'linux', trayIconFile())
    : join(__dirname, '../../build', trayIconFile())

const backgroundColor = (): string => (nativeTheme.shouldUseDarkColors ? BG_DARK : BG_LIGHT)

// The renderer is a single local page: never navigate away or open new windows inside the app.
function lockDown(contents: WebContents): void {
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  contents.on('will-navigate', (e) => e.preventDefault())
}

/** `page`: the application, or the setup screen (a second entry of the renderer build). */
function loadPage(contents: WebContents, page: 'app' | 'setup', query?: Record<string, string>): void {
  const dev = process.env['ELECTRON_RENDERER_URL']
  if (dev) {
    const url = new URL(page === 'setup' ? 'installer/index.html' : '', dev.endsWith('/') ? dev : `${dev}/`)
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v)
    void contents.loadURL(url.toString())
    return
  }
  const file = page === 'setup' ? '../renderer/installer/index.html' : '../renderer/index.html'
  void contents.loadFile(join(__dirname, file), query ? { query } : undefined)
}

const PRELOAD = (): string => join(__dirname, '../preload/index.js')

/** The window it opens at: phone-sized by default (the single-column layout, design.md Part III §1). */
const DEFAULT_SIZE = { width: 420, height: 880 }

/**
 * Room enough for the page as it stands: the tallest screens («Маршрутизация», «Профиль») fit at 880, and the
 * short ones fit with room to spare. A smaller display gets the window it can hold — never below the minimum,
 * and never larger than the work area, so the title bar does not end up under the taskbar.
 */
function defaultSize(): { width: number; height: number } {
  const area = screen.getPrimaryDisplay().workAreaSize
  return {
    width: Math.min(DEFAULT_SIZE.width, Math.max(360, area.width - 40)),
    height: Math.min(DEFAULT_SIZE.height, Math.max(520, area.height - 40))
  }
}

/** `bounds`: where to open — the window it replaces, so the swap does not move anything. */
function createWindow(
  setup?: SetupInfo,
  bounds?: Electron.Rectangle,
  opts: { hidden?: boolean; query?: Record<string, string>; isolated?: boolean } = {}
): void {
  const win = new BrowserWindow({
    ...defaultSize(),
    ...bounds,
    minWidth: 360,
    minHeight: 520,
    show: false,
    backgroundColor: backgroundColor(),
    // macOS keeps its traffic lights over the page (the renderer reserves a strip for them); elsewhere the native frame stays.
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    autoHideMenuBar: true,
    ...(canRunInBackground() ? { icon: winIcon() } : {}),
    webPreferences: {
      preload: PRELOAD(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // A window of its own gets storage of its own: the seamless setup opens one while the application it
      // replaces still holds the profile, and Chromium gives such a latecomer an empty storage — which is
      // exactly how an updated application once came up without its wallpaper.
      ...(opts.isolated ? { partition: 'persist:senawg-setup' } : {}),
      // The setup bridge is for this window alone: the preload exposes it only when it finds this argument.
      additionalArguments: setup ? [`--awg-setup=${Buffer.from(JSON.stringify(setup)).toString('base64')}`] : []
    }
  })

  window = win
  appView = null
  // Again once it exists: on a display scaled differently from the main one, Windows sizes a window created
  // with bounds for the wrong scale, and the replacement comes up a few pixels off the one it replaces.
  if (bounds) win.setBounds(bounds)
  // The seamless update's window opens only once the new version is staged (see `staged` below): earlier it
  // would only be the old screen again, and the installed copy takes its place right after.
  win.once('ready-to-show', () => {
    if (!opts.hidden) win.show()
  })
  win.on('close', (e) => {
    if (quitting || window !== win || !appShown || !backgroundOn()) return
    e.preventDefault()
    win.hide()
    tray?.notifyHidden()
  })
  win.on('closed', () => {
    if (window !== win) return // replaced by another window, which is the one that counts now
    window = null
    appView = null
  })
  win.on('resize', layoutAppView)

  lockDown(win.webContents)
  loadPage(win.webContents, setup ? 'setup' : 'app', opts.query)
}

function layoutAppView(): void {
  if (!window || !appView) return
  const [width, height] = window.getContentSize()
  appView.setBounds({ x: 0, y: 0, width, height })
}

/**
 * Setup mode, after the service is running: builds the application in a view that is not on screen yet.
 * `?from=setup` makes its first page appear already assembled — the setup screen has just played that
 * greeting's entrance, and playing it a second time would be seen.
 */
async function prepareApp(returning: boolean, arrive = false): Promise<void> {
  if (!window) return
  startApp()
  await buildAppView(true, returning, arrive)
}

/**
 * `init`: a fresh application, whose manager has yet to learn the state of the tunnel. `returning`: the
 * servers were kept from an earlier install, so the first page is «С возвращением!» (SetupInfo.returning).
 * `arrive`: the seamless update, whose screen ends with the logo in the header's corner.
 */
async function buildAppView(init: boolean, returning = false, arrive = false): Promise<void> {
  if (!window) return
  const view = new WebContentsView({
    webPreferences: { preload: PRELOAD(), contextIsolation: true, nodeIntegration: false, sandbox: true }
  })
  view.setBackgroundColor(backgroundColor())
  lockDown(view.webContents)
  appView = view
  const loaded = new Promise<void>((resolve) => view.webContents.once('did-finish-load', () => resolve()))
  // `arrive`: the seamless update's logo has flown to the header's corner; the page shows only that logo
  // until IPC.updated brings the rest in around it (App.tsx).
  loadPage(view.webContents, 'app', { from: 'setup', ...(returning ? { back: '1' } : {}), ...(arrive ? { arrive: '1' } : {}) })
  await loaded
  if (init) void manager.init()
  // The page has loaded, but its first screen appears once the state has arrived.
  for (let i = 0; i < 100; i++) {
    const ready = await view.webContents
      .executeJavaScript(`Boolean(document.querySelector('.app')) && !document.querySelector('.app[aria-busy]')`)
      .catch(() => false)
    if (ready) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

function showApp(): void {
  if (!window || !appView) return
  appShown = true
  window.contentView.addChildView(appView)
  layoutAppView()
  appView.webContents.focus()
}

/** The seamless update: the application it replaces is watching for this; failing to write it only costs that one its timeout. */
function tellApplication(dir: string, marker: 'shown' | 'cancelled' | 'failed', text = ''): void {
  try {
    writeMarker(dir, marker, text)
  } catch (err) {
    logger.error(`Не удалось сообщить приложению об обновлении: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * The seamless update's last step, taken in the setup process: hand over to the installed copy and go.
 *
 * This process is the installer unpacked into a temporary folder, and it opened a window while the
 * application it replaced still held the Chromium profile. From that moment renderer storage loads empty
 * here for good — the wallpaper (localStorage, «awg:wallpaper») and everything else kept there — and the
 * window may stay blank for minutes. The installed copy is a process of its own, started once that profile
 * is free, so it is what stays up. If it cannot be started at all, the application is laid over this
 * window instead: no worse than an update seen through to the end.
 */
async function relaunchInstalled(info: SetupInfo, seamless: SeamlessArgs, reveal: () => void): Promise<void> {
  const exe = join(info.defaultPath, process.platform === 'win32' ? 'SenAWG.exe' : 'senawg')
  const args = relaunchArgs(app.getVersion(), seamless, process.pid)
  try {
    // staged() has just told the application to go; the profile, and the files just swapped in, are still
    // held until it has.
    await waitForExit(waitPidOf(process.argv), EXIT_WAIT_MS, 100)
    if (!existsSync(exe)) throw new Error('нет такого файла')
    const child = spawn(exe, args, { cwd: info.defaultPath, detached: true, stdio: 'ignore', env: installedAppEnv(process.env) })
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('spawn', () => resolve())
    })
    child.unref()
    setupLog(`handoff: relaunching ${exe} ${args.join(' ')}`)
    // The folder of markers has said its piece: both sides of the update are done with it, and leaving it
    // behind puts one more `senawg-update-*` in the temp directory with every update.
    void rm(seamless.handoff, { recursive: true, force: true }).catch(() => undefined)
    // The copy is up and waits for this pid: let it take the lock even if this quit takes its time.
    app.releaseSingleInstanceLock()
    app.quit()
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err)
    setupLog(`handoff: relaunch failed — ${exe}: ${text}`)
    logger.error(`Не удалось открыть установленную программу ${exe}: ${text}`)
    reveal()
    showApp()
    resumeAfterUpdate(seamless.reconnect)
  }
}

/**
 * The new version is on screen where the old one was: it says so (a note at the foot, the main screen
 * rising in) and connects again to the server that was connected, which the update had dropped.
 */
function resumeAfterUpdate(reconnectId: string | null, version = app.getVersion()): void {
  logger.info(`Обновлено до ${version}`)
  // A frame or so after the view is laid over the window, so its entrance is painted where it can be seen.
  // A process opened this way has no setup view — the application's page is the window's own: macOS has no
  // installer, and on Windows and Linux the installed copy is what the setup process handed over to.
  const contents = (appView ?? window)?.webContents
  setTimeout(() => contents?.send(IPC.updated, version), 50)
  if (!reconnectId || !listTunnels().some((t) => t.id === reconnectId)) return
  manager.connect(reconnectId).catch((err: unknown) => {
    logger.error(failureLine(err))
  })
}

let updateScreenIpc = false

/**
 * `npm run dev` with AWG_UPDATE_SIMULATE, «Перезапустить и обновить»: the update screen as the downloaded
 * installer will show it — in place of the window, already at work, then the application again. The real
 * one is a new process with new files; here nothing is replaced, so this process plays both parts.
 */
function playUpdateScreen(version: string): void {
  // macOS has no update screen (update/mac.ts); AWG_UPDATE_DEMO=installer shows the Windows and Linux one there too.
  if (process.platform === 'darwin' && process.env['AWG_UPDATE_DEMO'] !== 'installer') return playMacRelaunch(version)
  const old = window
  // The real update is seamless; AWG_UPDATE_LEGACY=1 plays the older one, with its steps and ring.
  const seamless = process.env['AWG_UPDATE_LEGACY'] !== '1'
  const info: SetupInfo = {
    mode: 'update',
    defaultPath: defaultInstallDir(),
    buildId: buildId(app.getVersion()),
    auto: true,
    seamless,
    version: app.getVersion()
  }
  if (!updateScreenIpc) {
    registerSetupIpc({
      info,
      window: () => window,
      prepareApp: () => buildAppView(false, false, seamless),
      showApp: () => {
        showApp()
        if (seamless) resumeAfterUpdate(null)
      }
    })
    updateScreenIpc = true
  }
  appShown = false
  createWindow(info, old?.getBounds())
  // destroy, not close: a close would be taken for the user's and only hide the old window.
  old?.destroy()
}

/**
 * `npm run dev` with AWG_UPDATE_SIMULATE on macOS: «Перезапустить и обновить» as update/mac.ts plays it.
 * The new version is copied beside the old one while the card says «Установка…»; the window goes; Launch
 * Services opens the new copy a moment later where the old window stood, and it says «Обновлено до …».
 * Nothing is replaced and the process stays, so the tunnel is not dropped and nothing reconnects.
 */
function playMacRelaunch(version: string): void {
  const STAGING_MS = 1500 // hdiutil and ditto of a real image take a few seconds
  const GAP_MS = 1200 // from the old process quitting to the new window being painted
  setTimeout(() => {
    const old = window
    if (!old) return
    const maximized = old.isMaximized()
    const bounds = maximized ? old.getNormalBounds() : old.getBounds()
    // Hidden, not destroyed: with no window left the application would quit for real.
    old.hide()
    setTimeout(() => {
      createWindow(undefined, bounds)
      const page = window?.webContents
      page?.once('did-finish-load', () => resumeAfterUpdate(null, version))
      if (maximized) window?.once('ready-to-show', () => window?.maximize())
      old.destroy()
    }, GAP_MS)
  }, STAGING_MS)
}

function parse(link: string, name?: string): PreviewResult {
  try {
    if (isSenLink(link)) return { ok: true, master: sen.preview(link) }
    return { ok: true, tunnel: parseVpnLink(link, name).tunnel }
  } catch (err) {
    if (err instanceof VpnLinkError || err instanceof SenLinkError) return { ok: false, error: err.message }
    const failed = asAppError(err)
    logger.error(failureLine(failed))
    return { ok: false, error: failed.message }
  }
}

/**
 * The notices on the main screen: the beta one while there is a «Профиль», a master key the server revoked
 * (until the app restarts: the key itself is gone by then), and what MA7's notice center says to each account —
 * each until it is closed.
 */
function notices(): AppNotice[] {
  const accounts = sen.accounts()
  const beta = accounts.length ? [BETA_NOTICE] : []
  const revoked = sen.revoked().map(
    (k): AppNotice => ({
      id: `sen-revoked-${k.id}`,
      tone: 'error',
      priority: 'high',
      title: `Мастер-ключ «${k.name}» отозван`,
      text: accounts.length
        ? 'Его серверы убраны с компьютера. Если подписка оплачена, получите новый ключ в Telegram-боте MA7.'
        : 'Его серверы убраны с компьютера. Чтобы снова подключиться, нужен новый ключ.',
      ...(accounts.length ? { action: { label: 'Профиль', view: 'profile' as const } } : {}),
      dismissible: true,
      at: k.at
    })
  )
  return [...revoked, ...(ma7Notices?.list() ?? []), ...beta].filter((n) => !loadSettings().dismissedNotices.includes(n.id))
}

/**
 * The operating system's own notification. A click brings the window back at the section the message is
 * about (app:reveal); the card on the main screen stays as it was. The instances are kept until they are
 * clicked or closed: one dropped by the garbage collector would not hear its click.
 */
const liveSystemNotices = new Set<Notification>()
function systemNotify(notice: SystemNotice): Promise<boolean> {
  if (!Notification.isSupported()) return Promise.resolve(false)
  const shown = new Notification({ title: notice.title, body: notice.body })
  const forget = (): void => {
    liveSystemNotices.delete(shown)
  }
  liveSystemNotices.add(shown)
  return new Promise((resolve) => {
    let settled = false
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    shown.once('show', () => done(true))
    // macOS refuses unsigned builds (UNErrorDomain 1); Windows can refuse a toast its settings hide.
    shown.once('failed', (_event, error) => {
      logger.warn(`Системное уведомление не показано: ${error}`)
      forget()
      done(false)
    })
    shown.on('click', () => {
      revealInApp(notice.view)
      forget()
    })
    shown.on('close', forget)
    shown.show()
    // Linux does not always report either way: handed to the desktop is as much as can be known.
    setTimeout(() => done(true), 3000).unref?.()
  })
}

/**
 * Whether the operating system's notifications are wanted: macOS asks at the first entry (App.tsx), the
 * other systems leave it to their own notification settings.
 */
function systemNotificationsOn(): boolean {
  const settings = loadSettings()
  return settings.notifications && (process.platform !== 'darwin' || settings.notificationsAsked)
}

/**
 * Important notices — the subscription the VPN depends on — go to the system once each, remembered by id
 * across restarts. Announcements and confirmations stay on the main screen.
 */
function notifyImportant(): void {
  if (!systemNotificationsOn()) return
  const shown = loadSettings().notifiedNotices
  const fresh = importantNotices(notices(), shown)
  if (!fresh.length) return
  saveSettings({ notifiedNotices: [...shown, ...fresh.map((n) => n.id)] })
  for (const notice of fresh) void systemNotify(notice)
}

/** A new version is said once: `available` without automatic updates, `ready` with them. */
function notifyUpdate(state: UpdateState): void {
  if (!systemNotificationsOn()) return
  const fresh = updateNotice(state, loadSettings().notifiedUpdate)
  if (!fresh) return
  saveSettings({ notifiedUpdate: fresh.version })
  void systemNotify(fresh.notice)
}

function registerIpc(): void {
  const updater = startUpdater({
    send: (channel, state) => {
      ui()?.send(channel, state)
      if (channel === IPC.updateState) notifyUpdate(state)
    },
    log: (level, message) => logger[level](message),
    automatic: () => loadSettings().autoUpdate,
    playUpdateScreen,
    // Where the window really is: getBounds, not getNormalBounds — a window snapped to half the screen has
    // «normal» bounds from before it was snapped, and the new window would open there instead. A maximized one
    // passes its restored size and is maximized again on the other side.
    windowState: () =>
      window
        ? window.isMaximized()
          ? { bounds: window.getNormalBounds(), maximized: true }
          : { bounds: window.getBounds(), maximized: false }
        : null,
    activeTunnelId: () => manager.snapshot().activeId
  })
  // A setup started by hand over this application (second-instance above) runs through the same path.
  installFromInstaller = (file) => updater.installFrom?.(file, versionFromInstaller(file) ?? app.getVersion()) ?? Promise.resolve()

  handle(IPC.getState, () => manager.snapshot())
  handle(IPC.previewLink, (_e, link: string) => parse(link))

  /**
   * «Маршрутизация → Конфигурация»: the `routing` rules as text, the named sets beside them, and the one file that
   * carries the rules. Every apply replaces `routing` alone in settings.json and leaves the previous file in
   * settings.json.bak; the rest of the settings is not this screen's to change.
   */
  // «Россия» comes with the application: written on the first start, when routing-profiles.json does not exist yet.
  try {
    ensureBuiltins(app.getPath('userData'), Date.now())
  } catch (err) {
    logger.warn(`config: встроенные наборы не записались — ${failureLine(err)}`)
  }
  const config = new ConfigService({
    dir: app.getPath('userData'),
    load: loadSettings,
    write: writeSettingsFile,
    changed: () => ui()?.send(IPC.stateEvent, manager.snapshot()),
    dialogs: {
      save: async (defaultName) => {
        const options = {
          title: 'Экспорт конфигурации',
          defaultPath: defaultName,
          filters: [{ name: 'Конфигурация SenAWG', extensions: ['json'] }]
        }
        const picked = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options))
        return picked.canceled || !picked.filePath ? null : picked.filePath
      },
      open: async () => {
        const options = {
          title: 'Импорт конфигурации',
          filters: [
            { name: 'Конфигурация SenAWG', extensions: ['json'] },
            { name: 'Все файлы', extensions: ['*'] }
          ],
          properties: ['openFile' as const]
        }
        const picked = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options))
        return picked.canceled || picked.filePaths.length === 0 ? null : picked.filePaths[0]
      },
      load: async () => {
        const options = {
          title: 'Загрузить конфигурацию маршрутизации',
          filters: [{ name: 'JSON', extensions: ['json'] }],
          properties: ['openFile' as const]
        }
        const picked = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options))
        return picked.canceled || picked.filePaths.length === 0 ? null : picked.filePaths[0]
      }
    }
  })

  handle(IPC.importLink, async (_e, link: string, name?: string): Promise<ImportResult> => {
    try {
      if (isSenLink(link)) {
        const { tunnel, bindings } = await sen.import(link)
        ui()?.send(IPC.stateEvent, manager.snapshot())
        return { ok: true, tunnel, bindings }
      }
      const parsed = parseVpnLink(link, name)
      const place = await saveTunnel(parsed)
      logger.info(
        `Добавлен сервер «${parsed.tunnel.name}» (${parsed.tunnel.endpoint}, ${AWG_VERSION_LABEL[detectAwgVersion(parsed.tunnel.awg)]})`
      )
      if (place === 'service') {
        logger.info('Хранилище ключей системы недоступно — ключи сохранены в службе SenAWG (доступны только root)')
      }
      ui()?.send(IPC.stateEvent, manager.snapshot())
      return { ok: true, tunnel: parsed.tunnel }
    } catch (err) {
      // A link refused is the person's to fix, not a failure: the window says why, the journal is spared.
      if (err instanceof VpnLinkError || err instanceof SenLinkError) return { ok: false, error: err.message }
      const failed = asAppError(err, 'STO-02')
      logger.error(failureLine(failed))
      return { ok: false, error: failed.message }
    }
  })

  handle(IPC.importConfFile, async (): Promise<ImportResult | null> => {
    const picked = await (window
      ? dialog.showOpenDialog(window, {
          title: 'Импорт конфигурации',
          filters: [
            { name: 'Конфигурация WireGuard / AmneziaWG', extensions: ['conf'] },
            { name: 'Все файлы', extensions: ['*'] }
          ],
          properties: ['openFile']
        })
      : dialog.showOpenDialog({
          title: 'Импорт конфигурации',
          filters: [
            { name: 'Конфигурация WireGuard / AmneziaWG', extensions: ['conf'] },
            { name: 'Все файлы', extensions: ['*'] }
          ],
          properties: ['openFile']
        }))
    // The dialog was closed without a pick: not an error, nothing happens.
    if (picked.canceled || picked.filePaths.length === 0) return null
    const file = picked.filePaths[0]
    try {
      const text = await readFile(file, 'utf8')
      const parsed = parseWgConfig(text, { name: basename(file).replace(/\.conf$/i, '') })
      const place = await saveTunnel(parsed)
      logger.info(
        `Добавлен сервер «${parsed.tunnel.name}» (${parsed.tunnel.endpoint}, ${AWG_VERSION_LABEL[detectAwgVersion(parsed.tunnel.awg)]}) из ${basename(file)}`
      )
      if (place === 'service') {
        logger.info('Хранилище ключей системы недоступно — ключи сохранены в службе SenAWG (доступны только root)')
      }
      ui()?.send(IPC.stateEvent, manager.snapshot())
      return { ok: true, tunnel: parsed.tunnel }
    } catch (err) {
      // A config refused is the person's to fix, not a failure: the window says why, the journal is spared.
      if (err instanceof VpnLinkError) return { ok: false, error: err.message }
      const failed = asAppError(err, 'STO-02')
      logger.error(failureLine(failed))
      return { ok: false, error: failed.message }
    }
  })

  handle(IPC.removeTunnel, async (_e, id: string) => {
    if (manager.isActive(id)) throw new AppError('TUN-03')
    const source = listTunnels().find((t) => t.id === id)?.source
    // A card of a master key cannot be told apart from the key: the next refresh would bring it back.
    if (source) return sen.removeSubscription(source.subId)
    const name = listTunnels().find((t) => t.id === id)?.name
    await removeTunnel(id).catch((err: unknown) => {
      // The server is gone from the list already; only the service's copy of its keys is left behind.
      logger.warn(`Не удалось удалить ключи из службы SenAWG: ${err instanceof Error ? err.message : String(err)}`)
    })
    logger.info(`Удалён сервер «${name ?? id}»`)
    manager.forget(id)
  })

  handle(IPC.refreshSubscription, async (_e, id: string) => {
    await sen.refresh(id, { force: false })
  })

  handle(IPC.peekKey, (_e, link: string) => (isSenLink(link) ? sen.peek(link).catch(() => null) : null))
  handle(IPC.getKeyDevices, (_e, id: string) => sen.devices(id))
  handle(IPC.removeSubscription, (_e, id: string) => sen.removeSubscription(id))

  // «Профиль»: MA7 is asked only about the accounts this computer's master keys were issued to.
  const ma7 = ma7Client({ fetch: net.fetch as typeof fetch })
  const account = (login: unknown): string => {
    if (typeof login === 'string' && sen.accounts().includes(login)) return login
    throw new AppError('MA7-11')
  }
  handle(IPC.getProfile, (_e, login: unknown) => ma7.profile(account(login)))
  ma7Notices = new Ma7Notices({
    accounts: () => sen.accounts(),
    fetch: (login) => ma7.notices(login),
    dismissed: () => loadSettings().dismissedNotices,
    forget: (ids) => saveSettings({ dismissedNotices: loadSettings().dismissedNotices.filter((id) => !ids.includes(id)) }),
    changed: () => {
      ui()?.send(IPC.noticesEvent, notices())
      notifyImportant()
    },
    log: (level, message) => logger[level](message)
  })
  ma7Notices.start()
  app.on('browser-window-focus', () => ma7Notices?.poke())
  // A window coming forward is the moment the person looks at their keys: catch their settings up. One timer
  // for all windows, and pollNow's own minute per key keeps a shuffle between windows from asking again.
  app.on('browser-window-focus', () => {
    if (focusPoll) clearTimeout(focusPoll)
    focusPoll = setTimeout(() => {
      focusPoll = null
      void sen.pollNow('фокус окна')
    }, FOCUS_POLL_MS)
    focusPoll.unref()
  })
  app.on('before-quit', () => ma7Notices?.stop())
  handle(IPC.logoutProfile, (_e, login: unknown) => sen.logout(account(login)))
  handle(IPC.applyPromo, (_e, login: unknown, code: unknown) => {
    const text = typeof code === 'string' ? code.trim() : ''
    if (!text || text.length > 64) return { ok: false, error: 'Введите промокод' }
    return ma7.promo(account(login), text)
  })
  // Notifications on the main screen: the beta one, a revoked key, and MA7's notice center (announcements, the
  // subscription running out or overdue, a confirmed payment — ma7Notices.ts). A closed one is remembered and
  // does not come back.
  // TODO: a new device on the master key, its device limit lowered — and a switch for each kind in the settings.
  handle(IPC.getNotices, () => notices())
  handle(IPC.refreshNotices, () => ma7Notices?.refresh())
  // «Проверить уведомление» in «Экспериментальные»: the same channel the important ones take, said at once.
  handle(IPC.testNotification, () =>
    systemNotify({
      id: 'test',
      title: 'SenAWG',
      body: 'Это очень важное уведомление! В целом поздравляю что добрались до него, это весьма сложно для этой системы...',
      view: 'tunnels'
    })
  )
  // macOS's first entry (App.tsx): this notification is what makes the system ask for its permission.
  handle(IPC.firstRunNotification, () =>
    systemNotify({
      id: 'first-run',
      title: 'SenAWG',
      body: 'Так выглядят важные уведомления. Нажмите, чтобы открыть приложение.',
      view: 'tunnels'
    })
  )
  handle(IPC.dismissNotice, (_e, id: unknown) => {
    const dismissed = loadSettings().dismissedNotices
    if (typeof id !== 'string' || !notices().some((n) => n.id === id && n.dismissible)) return
    saveSettings({ dismissedNotices: [...dismissed, id] })
    ui()?.send(IPC.noticesEvent, notices())
  })
  handle(IPC.getPaymentDetails, (_e, login: unknown) => ma7.payment(account(login)))
  handle(IPC.confirmPayment, async (_e, login: unknown) => {
    await ma7.paid(account(login))
    logger.info('Отправлена заявка на подтверждение оплаты MA7')
  })
  // «Устройства» in «Профиль»: more devices on the account and its master key, paid for the days left.
  const deviceCount = (count: unknown): number => {
    if (typeof count === 'number' && Number.isInteger(count) && count >= 1 && count <= 100) return count
    throw new AppError('MA7-13', undefined, 'неверное число устройств')
  }
  const rubles = (amount: unknown): number => {
    if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) return amount
    throw new AppError('MA7-13', undefined, 'неверная сумма')
  }
  handle(IPC.getKeyQuotes, (_e, login: unknown) => ma7.keyQuotes(account(login)))
  handle(IPC.buyKeys, async (_e, login: unknown, count: unknown, amount: unknown) => {
    const result = await ma7.buyKeys(account(login), deviceCount(count), rubles(amount))
    if (result.ok) logger.info(`MA7: устройств стало ${result.devices}, списано ${result.charged} ₽`)
    return result
  })
  // «Меньше устройств»: who is bound to the account's key, to pick the ones to unbind. From the key's own server when
  // this computer has it — only that one knows which device is this one; MA7 otherwise. A key whose server does not
  // answer fails rather than falls back to MA7: without «это устройство» this computer could be unbound by mistake.
  const accountDevices = (login: string): Promise<KeyDevices> => {
    const own = sen.views().find((s) => s.login === login && s.status !== 'revoked')
    return own ? sen.devices(own.id) : ma7.masterDevices(login)
  }
  handle(IPC.getAccountDevices, (_e, login: unknown) => accountDevices(account(login)))
  handle(IPC.unbindAccountDevice, async (_e, login: unknown, deviceId: unknown) => {
    const who = account(login)
    if (typeof deviceId !== 'number' || !Number.isInteger(deviceId)) throw new AppError('MA7-13', undefined, 'неверное устройство')
    const { devices } = await accountDevices(who)
    if (devices.some((d) => d.id === deviceId && d.current)) throw new AppError('MA7-12')
    await ma7.unbindDevice(who, deviceId)
    logger.info('MA7: отвязано устройство мастер-ключа')
  })
  handle(IPC.requestTopup, async (_e, login: unknown, count: unknown, amount: unknown) => {
    await ma7.topup(account(login), deviceCount(count), rubles(amount))
    logger.info('Отправлена заявка на пополнение баланса MA7 под устройства')
  })
  // «Репорт» in the journal, in two steps. «Далее» puts the report together (main/report.ts) and keeps it;
  // «Отправить» sends that very report — the one the person looked over, not one put together again with a few
  // more journal lines. One at a time: a new «Далее» replaces it.
  let preparedReport: { id: string; login: string; report: Ma7Report } | null = null
  handle(IPC.prepareReport, async (_e, login: unknown, message: unknown, options: unknown): Promise<ReportPreview> => {
    const text = typeof message === 'string' ? message.trim() : ''
    if (!text) throw new AppError('REP-02')
    if (text.length > REPORT_MESSAGE_MAX) throw new AppError('REP-03', { max: String(REPORT_MESSAGE_MAX) })
    const o = (options && typeof options === 'object' ? options : {}) as Partial<Record<keyof ReportOptions, unknown>>
    // The page sends only the server's id; its name and address are taken from the saved tunnels.
    const tunnel = typeof o.tunnelId === 'string' ? listTunnels().find((t) => t.id === o.tunnelId) : undefined
    const { report, logEntries } = buildReport({
      message: text,
      tunnel,
      entries: logger.list(),
      now: Date.now(),
      appVersion: buildId(app.getVersion()),
      // Read only when it goes: the engine is asked of the backend, and that takes a moment.
      systemInfo:
        o.withDevice === true
          ? await describeDevice(async () => {
              const info = await backend.describe()
              return `${info.engine} — ${info.detail}`
            })
          : '',
      withLogs: o.withLogs === true,
      withDevice: o.withDevice === true
    })
    const id = randomUUID()
    preparedReport = { id, login: account(login), report }
    return { id, ...report, logEntries }
  })
  handle(IPC.sendReport, async (_e, id: unknown) => {
    const prepared = preparedReport
    if (!prepared || prepared.id !== id) throw new AppError('REP-04')
    await ma7.report(prepared.login, prepared.report)
    if (preparedReport?.id === id) preparedReport = null
    logger.info(`Отправлен репорт MA7${prepared.report.logs ? ' с журналом' : ''}`)
  })

  handle(IPC.connect, (_e, id: string) => {
    saveSettings({ lastTunnelId: id })
    return manager.connect(id)
  })
  handle(IPC.disconnect, (_e, id: string) => manager.disconnect(id))
  handle(IPC.cleanup, () => manager.cleanup())
  handle(IPC.reconnect, () => manager.reconnect())
  handle(IPC.setDiagnostics, (_e, enabled: boolean) => {
    saveSettings({ diagnostics: enabled === true })
    logger.info(enabled ? 'Диагностика подключения включена (со следующего подключения)' : 'Диагностика подключения выключена')
    ui()?.send(IPC.stateEvent, manager.snapshot())
  })

  // «Об SenAWG» shows this, so a failure is an answer too, not an error dialog — but not the exception's own
  // words: the engine is simply unknown, and what broke goes to the journal as every other failure does.
  handle(IPC.getAbout, async (): Promise<AboutInfo> => {
    const info = { app: buildId(app.getVersion()) }
    try {
      return { ...info, engine: (await backend.describe()).engine }
    } catch (err) {
      logger.warn(failureLine(err))
      return { ...info, engine: 'неизвестно' }
    }
  })

  handle(IPC.getPywal, () => readPywal())
  handle(IPC.getUiSettings, () => loadUiSettings())
  handle(IPC.setUiSettings, (_e, patch: unknown) => {
    const clean = sanitizeUiSettings(patch)
    const wasAutomatic = loadSettings().autoUpdate
    // Picking the interface in «Настройки» is a choice of its own: from then on it survives updates.
    saveSettings(clean.interfaceMode ? { ...clean, interfaceModeChosen: true } : clean)
    if (clean.theme) {
      nativeTheme.themeSource = clean.theme
      appView?.setBackgroundColor(backgroundColor())
    }
    if (typeof clean.runInBackground === 'boolean' || typeof clean.linuxTray === 'boolean') tray?.setEnabled(backgroundOn())
    // Switched back on: catch up now instead of at the next scheduled check, hours away.
    if (clean.autoUpdate === true && !wasAutomatic) void updater.check()
    // «Разрешить» in the first-entry question: what came while the system was not allowed to speak goes now.
    if (clean.notifications === true) {
      notifyImportant()
      notifyUpdate(updater.get())
    }
    return loadUiSettings()
  })

  handle(IPC.configState, () => config.configState())
  handle(IPC.configActive, () => config.configActive())
  handle(IPC.applyConfigJson, (_e, json: unknown) => {
    const before = JSON.stringify(loadSettings().routing)
    const result = config.applyConfigJson(typeof json === 'string' ? json : '')
    // The rules are on disk; a live tunnel needs them too. The dialog closes first (the short pause), and the
    // tunnel manager decides whether a reconnect is safe right now.
    if (result.ok && JSON.stringify(loadSettings().routing) !== before) {
      const activeId = manager.snapshot().activeId
      if (activeId) manager.reconnectForSettings(activeId, 'правила маршрутизации изменены', 2_000)
    }
    return result
  })
  handle(IPC.exportConfig, () => config.exportConfig())
  handle(IPC.importConfig, () => config.importConfig())
  handle(IPC.configLoadFile, () => config.configLoadFile())
  handle(IPC.saveConfigProfile, (_e, name: unknown) => config.saveConfigProfile(typeof name === 'string' ? name : ''))
  handle(IPC.applyConfigProfile, (_e, name: unknown) => config.applyConfigProfile(typeof name === 'string' ? name : ''))
  handle(IPC.configProfileClear, () => config.configProfileClear())
  handle(IPC.configProfileSet, (_e, from: unknown, to: unknown, json: unknown) =>
    config.configProfileSet(
      typeof from === 'string' ? from : '',
      typeof to === 'string' ? to : '',
      typeof json === 'string' ? json : ''
    )
  )
  handle(IPC.configProfileCreate, (_e, name: unknown, json: unknown) =>
    config.configProfileCreate(typeof name === 'string' ? name : '', typeof json === 'string' ? json : '')
  )
  handle(IPC.renameConfigProfile, (_e, from: unknown, to: unknown) =>
    config.renameConfigProfile(typeof from === 'string' ? from : '', typeof to === 'string' ? to : '')
  )
  handle(IPC.deleteConfigProfile, (_e, name: unknown) => config.deleteConfigProfile(typeof name === 'string' ? name : ''))

  // Electron 44's clipboard API is promise-based: await it so a failure reaches the renderer.
  handle(IPC.copyEndpoint, async (_e, id: string) => {
    const tunnel = listTunnels().find((t) => t.id === id)
    if (tunnel) await clipboard.writeText(tunnel.endpoint)
  })

  // Only while the tunnel is up: with it down the query would go out over the plain connection and
  // the number would be the latency of the provider, not of the server.
  handle(IPC.ping, async (_e, id: string): Promise<number | null> => {
    if (manager.snapshot().activeId !== id) return null
    const tunnel = listTunnels().find((t) => t.id === id)
    return tunnel ? measurePing(tunnel.dns) : null
  })

  handle(IPC.getLogs, () => logger.list())
  handle(IPC.clearLogs, () => logger.clear())
  handle(IPC.copyLogs, async (_e, source: LogSource | 'all') => {
    await clipboard.writeText(formatEntries(logger.list(source)))
  })

  handle(IPC.getAppOptions, () => readAppOptions())
  handle(IPC.setAutoStart, (_e, enabled: boolean) => writeAutoStart(enabled === true))
  const uninstaller = createUninstaller({
    send: (channel, payload) => ui()?.send(channel, payload),
    pause: () => manager.pause(),
    resume: () => manager.resume(),
    log: (level, message) => logger[level](message)
  })
  handle(IPC.uninstall, (_e, keepData: unknown) => uninstaller.start(keepData !== false))
  handle(IPC.finishUninstall, () => uninstaller.finish())

  // macOS: the service connections go through (tunnel/macos/service.ts), and the way to take it off.
  const macService = process.platform === 'darwin' && usesService(app.isPackaged)
  const appResources = (): string => (app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources'))
  handle(IPC.getMacService, () => (macService ? readMacService(appResources(), new HelperClient(MAC_SOCKET_PATH)) : null))
  handle(IPC.removeMacService, async () => {
    if (!macService) throw new AppError('SVC-01', undefined, 'служба macOS не установлена')
    // Taking the service off takes the tunnel down with it (awg.sh down), behind the manager's back.
    if (manager.snapshot().activeId !== null) throw new AppError('TUN-03')
    const result = await removeMacService(appResources())
    logger.info(result === 'done' ? 'Служба SenAWG удалена' : 'Удаление службы отменено')
    return result
  })

  handle(IPC.getUpdate, () => updater.get())
  handle(IPC.checkForUpdate, () => updater.check())
  handle(IPC.downloadUpdate, () => updater.download())
  handle(IPC.pauseUpdate, () => updater.pause())
  handle(IPC.installUpdate, () => updater.install())
}

/**
 * The update machinery, once the application proper has started (`registerIpc`): a setup started by hand is
 * run through it as the seamless update. Null in setup mode and before the bridge is up.
 */
let installFromInstaller: ((file: string) => Promise<void>) | null = null
/** The installer being run that way right now, so a second double-click does not start a second swap. */
let installFromFile: string | null = null

// Two windows would mean two UIs steering one tunnel. The update screen started by «Перезапустить и
// обновить» comes up while that application is still closing, and must not take it for a second window.
// `--wait-pid=` is only ever passed by us — to the installer, and to the installed copy the seamless setup
// hands over to — so it is honoured whoever asks: the lock belongs to the one the pid names until it has gone.
// A seamless setup waits for the application it replaces with its five minutes (setup/mode.ts: exitWaitMs):
// it is not idle meanwhile — it unpacks, asks for the rights and copies — and the application does not go
// before the setup has said `shown`. Running out of that budget is not a lost lock race: the setup has not
// even started its work, so it must leave the lock alone (taking it would only make the application report a
// failed update) and go.
const primary = waitForExit(waitPidOf(process.argv), exitWaitMs(process.argv)).then(async (gone) => {
  if (!gone && seamlessOf(process.argv) !== null) {
    setupLog(`handoff: старая копия не закрылась за ${SEAMLESS_EXIT_WAIT_MS / 60_000} минут — выходим`)
    app.quit()
    return false
  }
  // A setup the person started by hand while this application runs: the taken lock is not a dead end, the
  // payload tells the running application which installer it is and it runs it as the seamless update.
  const handoff = setupMode && !seamlessOf(process.argv) ? { [SETUP_HANDOFF_KEY]: installerFileOf() } : undefined
  const relaunched = updatedOf(process.argv) !== null
  setupLog(`lock: requesting handoff=${JSON.stringify(handoff ?? null)}`)
  let got = app.requestSingleInstanceLock(handoff)
  setupLog(`lock: got=${got}${got ? '' : ' → quitting'}${maintenanceMode || relaunched ? ' (retries)' : ''}`)
  // `--maintenance` over a running application: that one is asked to close (second-instance below) and given
  // a few seconds to let go of the lock — removing it under itself would only start its service again. The
  // copy the seamless setup relaunched (`--updated=`) waits the same way: quitting here would be a window
  // that never appears.
  for (let i = 0; !got && (maintenanceMode || relaunched) && i < 25; i++) {
    await new Promise((resolve) => setTimeout(resolve, 200))
    got = app.requestSingleInstanceLock(handoff)
  }
  if (!got) app.quit()
  return got
})
app.on('second-instance', (_e, argv, _cwd, data) => {
  setupLog(`second-instance: argv=${argv.slice(1).join(' ') || '—'} data=${JSON.stringify(data ?? null)}`)
  if (!setupMode && argv.includes(MAINTENANCE_FLAG)) {
    app.releaseSingleInstanceLock()
    app.quit()
    return
  }
  const installer = (data as Record<string, unknown> | undefined)?.[SETUP_HANDOFF_KEY]
  if (!setupMode && typeof installer === 'string' && installer) {
    void startSeamlessFromInstaller(installer)
    return
  }
  showWindow()
})

/**
 * The setup that was started by hand over this application: the same seamless update a downloaded installer
 * runs — staged beside the running copy, window handed over, swapped, the new version up. The setup itself
 * exits with the lock it could not take.
 */
async function startSeamlessFromInstaller(file: string): Promise<void> {
  // One installer at a time: a second double-click while the first stages would put two swaps side by side.
  if (!installFromInstaller || installFromFile) {
    setupLog(`handoff: skipped (bridge=${Boolean(installFromInstaller)} busy=${installFromFile ?? '—'})`)
    showWindow()
    return
  }
  setupLog(`handoff: starting seamless update from ${file}`)
  installFromFile = file
  // The window comes up in the same second the installer is opened: staging the files takes seconds, and until
  // now nothing on screen said the update had begun — a second double-click was the only visible answer.
  showWindow()
  logger.info(`Установщик запущен поверх работающего приложения — обновляюсь без перезапуска вручную: ${file}`)
  try {
    await installFromInstaller(file)
  } catch (err) {
    setupLog(`handoff: failed — ${err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err)}`)
    logger.error(failureLine(err))
    showWindow()
  } finally {
    installFromFile = null
  }
}

/** From the tray, or a second launch: the window back from wherever it went. */
function showWindow(): void {
  if (!window) {
    if (!setupMode) createWindow()
    return
  }
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

/**
 * A system notification's click: the window back, at the section the message was about. A page still
 * loading takes the word once it can hear it.
 */
function revealInApp(view: RevealView): void {
  showWindow()
  const contents = ui()
  if (!contents) return
  const send = (): void => contents.send(IPC.reveal, view)
  if (contents.isLoading()) contents.once('did-finish-load', send)
  else send()
}

/** One line in the journal at start-up: which daemon the tunnels will actually run on. */
async function reportEngine(): Promise<void> {
  try {
    const info = await backend.describe()
    logger.info(`${info.engine} — ${info.detail}`)
    if (info.warning) logger.warn(info.warning)
  } catch (err) {
    logger.error(err instanceof Error ? err.message : String(err))
  }
}

/** The application proper: the tunnel manager behind the backend of this platform, and the IPC the page talks to. */
function startApp(): void {
  // Folders of past seamless updates: one per update, never read again once it is over. Nothing of ours is in
  // flight at a start — the update that ran is over either way — so all of them go, save the one this process
  // talks through (a seamless setup: deleting it would take the markers the application is watching for).
  void sweepHandoffDirs({ keep: seamlessOf(process.argv)?.handoff ?? null }).then((gone) => {
    if (gone.length) setupLog(`update: убрано каталогов переноса — ${gone.length}`)
  })
  // «Репорт» says how loaded the processor was over the last half hour: that needs readings from before it.
  startCpuSampler()
  const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
  // Packaged builds get build/icon.png through electron-builder; in development the Dock would show Electron's.
  // Cosmetic only: a missing or unreadable file must never stop the window from opening.
  if (!app.isPackaged) {
    try {
      app.dock?.setIcon(join(__dirname, '../../build/icon.png'))
    } catch {
      /* keep Electron's icon */
    }
  }
  const repeats = new RepeatFilter()
  backend = createBackend({
    resources,
    userData: app.getPath('userData'),
    packaged: app.isPackaged,
    logger,
    diagnostics: () => loadSettings().diagnostics,
    dnsFor: (tunnel) => resolveDns(tunnel.dns, loadSettings()),
    endpointResolve: (host) => {
      const settings = loadSettings()
      // «Своя DNS» и DoH — взаимоисключающие: own servers win, the endpoint resolves as always.
      return settings.dnsCustom.length ? systemEndpoint(host) : resolveEndpoint(host, settings.doh, settings.dohUrl)
    },
    routingFor: () => resolveRouting(loadSettings().routing, { process: canRouteByApp(), ruleset: false }),
    daemonLines: (lines) => {
      logger.addMany(repeats.filter(lines.map(parseDaemonLine)))
      manager.daemonLines(lines)
    }
  })
  useKeyVault(backend.vault ?? null)
  if (canRunInBackground()) {
    tray = createTray({
      icon: winIcon(),
      show: showWindow,
      disconnect: (id) =>
        void manager.disconnect(id).catch((err) => logger.error(failureLine(err))),
      quit: () => app.quit()
    })
    tray.setEnabled(backgroundOn())
  }
  sen = new SenManager({
    request: senRequest,
    now: Date.now,
    version: app.getVersion(),
    platform: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
    deviceId: deviceIdFor,
    deviceName,
    serviceSign: backend.signSen,
    tunnels: {
      isActive: (id) => manager.isActive(id),
      connect: (id) => manager.connect(id),
      disconnect: (id) => manager.disconnect(id),
      reconnect: () => manager.reconnect(),
      forget: (id) => manager.forget(id),
      reconnectForSettings: (id, reason, delayMs) => manager.reconnectForSettings(id, reason, delayMs)
    },
    log: logger,
    changed: () => {
      ui()?.send(IPC.stateEvent, manager.snapshot())
      // An account added or gone: the beta notice comes or goes with «Профиль»; a key revoked brings its own.
      ui()?.send(IPC.noticesEvent, notices())
      notifyImportant()
      // A new account has nothing from MA7 yet: ask now rather than in a quarter of an hour.
      ma7Notices?.poke()
    }
  })
  manager = new TunnelManager(
    backend.controller,
    (state) => {
      ui()?.send(IPC.stateEvent, state)
      tray?.update(state)
    },
    logger,
    backend.tail,
    backend.probe,
    () => loadSettings().diagnostics,
    {
      beforeConnect: (id) => sen.beforeConnect(id),
      onStale: (id) => sen.onStale(id),
      subscriptions: () => sen.views(),
      accounts: () => sen.accounts()
    },
    () => loadSettings().recheckSec * 1000,
    () => resolveRouting(loadSettings().routing, { process: canRouteByApp(), ruleset: false }),
    () => net.isOnline()
  )
  powerMonitor.on('resume', () => {
    manager.woke()
    // The keys are as stale as the sleep was long, and a running tunnel is no reason to skip it: whether or not
    // one comes back, its settings may have changed. A moment's grace lets the network return first.
    setTimeout(() => void sen.pollNow('пробуждение'), RESUME_POLL_MS).unref?.()
  })
  logger.subscribe((entries) => ui()?.send(IPC.logsEvent, entries))
  logger.info(`SenAWG ${app.getVersion()} запущен`)
  logger.info(describeSystem())
  void reportEngine()
  registerIpc()
}

/**
 * «Подключаться к последнему серверу при запуске». It runs after init, so a tunnel left up from the
 * previous session is already known and nothing is dialled twice. A server that has since been
 * removed is simply not there any more, which is not a failure worth a message.
 */
async function autoConnect(): Promise<void> {
  const id = autoConnectId()
  if (!id || manager.snapshot().activeId !== null) return
  try {
    await manager.connect(id)
  } catch (err) {
    logger.error(failureLine(err))
  }
}

/** The server autoConnect brings up, if any. */
function autoConnectId(): string | null {
  const { autoConnect: on, lastTunnelId } = loadSettings()
  return on && lastTunnelId && listTunnels().some((t) => t.id === lastTunnelId) ? lastTunnelId : null
}

app.whenReady().then(async () => {
  // Windows toasts go out under the same Application User Model ID as the installer's shortcut (electron-builder.yml).
  if (process.platform === 'win32') app.setAppUserModelId('com.senawg.desktop')
  nativeTheme.themeSource = loadSettings().theme
  const installed = setupMode ? await readInstalledDir() : null
  // The seamless update starts before the application it replaces has closed, so it cannot take the
  // single-instance lock yet (`primary` waits for that application to go); it does so before it builds the
  // new one. Without --seamless — every application older than this one — it waits here, as it always did.
  const seamless = setupMode && installed ? seamlessOf(process.argv) : null
  if (!seamless && !(await primary)) return

  if (setupMode) {
    // The downloaded exe, unpacked: the window is the installer, and the application starts only once the
    // service it connects through exists. Nothing of the application runs until then — its first act is to
    // ask that service for its state.
    const info: SetupInfo = {
      mode: installed || maintenanceMode ? 'update' : 'install',
      defaultPath: installed ?? defaultInstallDir(),
      buildId: buildId(app.getVersion()),
      auto: Boolean(installed) && isUpdateFromApp(process.argv),
      returning: !installed && !maintenanceMode && listTunnels().length > 0,
      seamless: seamless !== null,
      version: app.getVersion(),
      // Opened again by hand over the same version: nothing to update. One the application started never is.
      alreadyInstalled:
        !maintenanceMode && Boolean(installed) && !isUpdateFromApp(process.argv) && (await readInstalledVersion()) === app.getVersion(),
      maintenance: maintenanceMode
    }
    const reveal = (): void => {
      if (window?.isVisible()) return
      // Maximized here, not at creation: maximizing a hidden window shows it at once.
      if (seamless?.maximized) window?.maximize()
      window?.show()
      window?.focus()
    }
    registerSetupIpc({
      info,
      window: () => window,
      prepareApp: async () => {
        if (seamless && !(await primary)) return app.quit()
        const preparing = prepareApp(info.returning === true, seamless !== null)
        // The seamless update builds this application only to have something to fall back on: this process
        // is about to quit and the installed copy is what shows. A page that never finished loading here —
        // exactly what the profile shared with the application it replaced used to cost — must not keep the
        // installed copy from opening, so it gets a moment and no more.
        if (seamless) await Promise.race([preparing, new Promise((resolve) => setTimeout(resolve, 10_000))])
        else await preparing
      },
      showApp: () => {
        // The seamless update does not continue as the application here: it hands over to the installed
        // copy and quits, so what stays up is a process whose profile was never held by another one.
        if (seamless) {
          void relaunchInstalled(info, seamless, reveal)
          return
        }
        showApp()
        // Any update ends the same way on screen; the older, visible one carries nothing to connect again.
        if (info.mode === 'update') resumeAfterUpdate(null)
      },
      seamless: seamless
        ? {
            waitPid: waitPidOf(process.argv) ?? 0,
            // Shown before the application is told to go: swapping the files and starting the installed copy
            // takes seconds, and an update that shows nothing meanwhile looks like a crash. The window goes
            // with the files it replaced; the new one opens on the same place.
            staged: () => {
              reveal()
              tellApplication(seamless.handoff, 'shown')
            },
            // Still shown for the password field: Linux with no polkit agent asks on this window, and the
            // application keeps running until the work is staged (or is told it was called off).
            reveal,
            aborted: (why) => {
              tellApplication(seamless.handoff, why.kind, why.kind === 'failed' ? why.message : '')
              app.quit()
            }
          }
        : undefined
    })
    // In a seamless update this window is the installer's, never the application's: it shows the progress
    // that is already running and goes with the files it replaced. Keeping its storage apart is what keeps
    // the installed application's own storage (wallpaper, last screen, caches) out of its reach.
    createWindow(info, seamless?.bounds ?? undefined, { hidden: seamless !== null, isolated: seamless !== null })
    return
  }

  // macOS, or — on Windows and Linux — the installed copy the setup process handed over to: it was told
  // where the old window stood, what to connect again, and which version it is meant to be.
  const updated = updatedOf(process.argv)
  startApp()
  appShown = true
  // `updated`: the page opens on the main screen from its first frame, not after the note arrives.
  createWindow(undefined, updated?.bounds ?? undefined, updated ? { query: { updated: updated.version } } : {})
  const page = window?.webContents
  const loaded = page ? new Promise<void>((resolve) => page.once('did-finish-load', () => resolve())) : null
  if (updated?.maximized) window?.once('ready-to-show', () => window?.maximize())
  // A dead session's leftovers go at once, unless a connect follows: it removes them itself, the traffic held meanwhile.
  const connects = updated && updated.version === app.getVersion() ? updated.reconnect : autoConnectId()
  await manager.init({ cleanup: !connects })
  sen.start()
  // Electron's main process has no «network came back» event, and the page is not the place for this: a check
  // every half minute is cheap, and one offline → online transition is one poll. pollNow's minute per key deals
  // with a link that flaps. Timers are unref'd: they never keep the application alive.
  let online = net.isOnline()
  setInterval(() => {
    const isOnline = net.isOnline()
    if (isOnline && !online) void sen.pollNow('сеть вернулась')
    online = isOnline
  }, NET_WATCH_MS).unref?.()
  // The swap may have failed and put the old copy back: that one was not updated, and says nothing.
  if (updated && updated.version === app.getVersion()) {
    await loaded
    resumeAfterUpdate(updated.reconnect)
  } else {
    if (updated) logger.warn(`Обновление до ${updated.version} не установилось, открыта прежняя версия`)
    await autoConnect()
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// The tunnel never outlives the application, on either system, and neither needs this process to be
// alive to manage it: on Windows the service watches it, on macOS the root monitor started by awg.sh
// does. That is deliberate — a quit can be a crash or a Force Quit, and an unprivileged dying process
// cannot be asked to put the network back the way it was.
app.on('before-quit', () => {
  quitting = true
  tray?.dispose()
  manager?.dispose()
  sen?.dispose()
})
