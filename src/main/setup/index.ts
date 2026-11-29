import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { app, dialog, ipcMain, shell, type BrowserWindow } from 'electron'
import {
  IPC,
  type SetupFailure,
  type SetupInfo,
  type SetupInstallResult,
  type SetupOptions,
  type SetupProgress
} from '../../shared/types'
import { codedMessage, type ErrorCode } from '../../shared/errorCatalog'
import { ERROR_CANCELLED, readElevationFailure, runElevated } from './elevate'
import { type AskPassword, PKEXEC_CANCELLED, runElevatedLinux } from './elevateLinux'
import { hasCommand, packageHint } from '../linuxPackages'
import { installedAppEnv, readInstalledDir, MAINTENANCE_FLAG } from './mode'
import { setupLog } from './diag'
import { createSetupUpdater, type Updater } from '../update'
import { createUninstaller } from '../uninstall'
import { ProgressFollower, type SetupEvent } from './progress'

export interface SetupHost {
  info: SetupInfo
  window(): BrowserWindow | null
  /**
   * The service is up: build the application behind the window and load its first screen. Resolves when
   * that screen is ready to be shown, so laying it over the window later is instant.
   */
  prepareApp(): Promise<void>
  /** Lays the prepared application over the window. */
  showApp(): void
  /** Only for the seamless update (see SeamlessHost). */
  seamless?: SeamlessHost
}

/**
 * The seamless update's side of this window: it is not shown at all, so a prompt that is declined, or a copy
 * that fails, leaves the person where they were — in the application — and no one ever saw an installer.
 */
export interface SeamlessHost {
  /** The application being replaced. The helper waits for it to exit before swapping folders. */
  waitPid: number
  /**
   * Staged: tell the application it may close. It does so within a moment, and the installed copy opens in
   * its place once this process has quit — the window of this process is never shown.
   */
  staged(): void
  /**
   * Linux, no polkit agent: the password is asked on this window, so it is shown over the application's
   * before anything is staged. The application stays until staged (or aborted, if the person says no).
   */
  reveal(): void
  /** Ended before anything was replaced: nothing to show, the application carries on. */
  aborted(why: { kind: 'cancelled' } | { kind: 'failed'; message: string }): void
}

/**
 * The `setup:*` channels. The screen (src/renderer/installer) drives the whole thing; this is the other
 * end of its bridge. From the packaged installer the work is `awg-helper setup`, elevated; from
 * `npm run dev -- --setup` it is played on made-up timings, so the screen and the handoff to the
 * application can be worked on anywhere (AWG_SETUP_SIMULATE=fail|cancel plays the other endings).
 */
export function registerSetupIpc(host: SetupHost): void {
  let stagedSeen = false
  let lastFailure = ''
  const staged = (): void => {
    if (stagedSeen) return
    stagedSeen = true
    host.seamless?.staged()
  }
  const send = (channel: string, payload: SetupProgress | SetupFailure): void => {
    if (channel === IPC.setupFailed && 'message' in payload) {
      // A failure after the swap begins is nobody's to watch: the seamless update shows no window, and the
      // application it replaced is already gone. The way out is to open SenAWG again (the helper puts the
      // old version back when it can), so the message says so.
      lastFailure = payload.message
      if (stagedSeen) payload = { ...payload, message: `${payload.message} Откройте SenAWG заново.` }
    }
    host.window()?.webContents.send(channel, payload)
  }
  const forward = (events: SetupEvent[], forScreen: (f: SetupFailure) => SetupFailure): boolean => {
    let failed = false
    for (const e of events) {
      if (e.kind === 'staged') staged()
      else if (e.kind === 'step') send(IPC.setupProgress, { step: e.step, state: e.state })
      else {
        failed = true
        // The helper words themselves are never shown: a code that fits replaces them on the screen, and they
        // stay in the setup's diagnostic log either way.
        setupLog(`setup: step ${e.step} failed — ${e.message.replace(/\s+/g, ' ').slice(0, 4000)}`)
        send(IPC.setupFailed, forScreen({ step: e.step, message: e.message }))
      }
    }
    return failed
  }
  const seamlessArgs = host.seamless ? ['--update-wait-pid', String(host.seamless.waitPid)] : []

  // Only when pkexec finds no polkit agent to ask (elevateLinux.ts): the screen shows a password field.
  let answer: ((password: string | null) => void) | null = null
  ipcMain.on(IPC.setupPasswordAnswer, (_e, password: unknown) => {
    const reply = answer
    answer = null
    reply?.(typeof password === 'string' ? password : null)
  })
  const askPassword: AskPassword = (request) =>
    new Promise((resolve) => {
      const win = host.window()
      if (!win) return resolve(null)
      host.seamless?.reveal()
      answer = resolve
      win.webContents.send(IPC.setupPassword, request)
    })

  let running = false
  let prepared: Promise<void> | null = null

  ipcMain.handle(IPC.setupPickFolder, async (): Promise<string | null> => {
    const win = host.window()
    const options = {
      title: 'Куда установить SenAWG',
      defaultPath: host.info.defaultPath,
      properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  ipcMain.handle(IPC.setupInstall, async (_e, path: string, options?: SetupOptions): Promise<SetupInstallResult> => {
    if (running) return { ok: false, cancelled: false }
    running = true
    try {
      const outcome = !app.isPackaged
        ? await simulate(send)
        : process.platform === 'win32'
          ? await installForReal(path, forward, send, seamlessArgs)
          : process.platform === 'linux'
            ? await installForRealLinux(path, forward, send, askPassword, seamlessArgs)
            : await simulate(send)
      if (host.seamless && !stagedSeen) {
        // Nothing was staged: the prompt was declined or the copy failed, and the window was never shown.
        // (An update the helper did the older way, in one go, never reports it: it is over, show it now.)
        if (outcome === 'ok') staged()
        else host.seamless.aborted(outcome === 'cancelled' ? { kind: 'cancelled' } : { kind: 'failed', message: lastFailure })
      }
      if (outcome === 'cancelled') return { ok: false, cancelled: true }
      if (outcome === 'failed') return { ok: false, cancelled: false }
      if (options?.desktopIcon === true && app.isPackaged) await addDesktopShortcut()
      // The service is running: the application can be built now, while the screen plays its last beats.
      prepared = host.prepareApp()
      void prepared.catch(() => undefined) // reported where it is awaited, in entered
      return { ok: true }
    } finally {
      running = false
    }
  })

  ipcMain.on(IPC.setupEntered, () => {
    // Shown even if preparing it broke: otherwise the window stays on the greeting's picture for good,
    // with a key field that is only a drawing.
    void (prepared ?? Promise.resolve())
      .catch((err: unknown) => console.error('setup: the application did not prepare', err))
      .then(() => host.showApp())
  })

  ipcMain.on(IPC.setupOpenInstalled, () => {
    // The installed copy takes the single-instance lock this process holds, so it goes first; the copy is
    // started detached, as if from its shortcut, and outlives the installer.
    const exe = join(host.info.defaultPath, process.platform === 'win32' ? 'SenAWG.exe' : 'senawg')
    app.releaseSingleInstanceLock()
    if (host.info.maintenance) {
      // `--maintenance`: this is the installed application already; it starts again as itself.
      app.relaunch({ args: process.argv.slice(1).filter((a) => a !== MAINTENANCE_FLAG) })
    } else if (app.isPackaged && existsSync(exe)) {
      try {
        spawn(exe, [], { cwd: host.info.defaultPath, detached: true, stdio: 'ignore', env: installedAppEnv(process.env) }).unref()
      } catch (err) {
        console.error('setup: could not start the installed application', err)
      }
    }
    app.quit()
  })

  // «Обновить» and «Удалить» on the «уже установлен» screen.
  const log = (level: 'info' | 'warn' | 'error', message: string): void => {
    setupLog(`setup: ${message}`)
    console[level === 'info' ? 'log' : level](`setup: ${message}`)
  }
  let updater: Updater | null = null
  ipcMain.on(IPC.setupUpdate, () => {
    const u = (updater ??= createSetupUpdater({ send: (state) => host.window()?.webContents.send(IPC.setupUpdateState, state), log }))
    // A version found is downloaded within the check; once it is on disk there is nothing left to ask.
    void u.check().then(() => (u.get().kind === 'ready' ? u.install() : undefined))
  })
  const uninstaller = createUninstaller({
    // The screen gets the code the removal step has; the helper's sentence stays in the log above.
    send: (channel, payload) =>
      host.window()?.webContents.send(channel, channel === IPC.uninstallFailed ? removalFailure(payload as SetupFailure) : payload),
    // Nothing in this window talks to the service, so there is nothing to hold off or let go again.
    pause: () => undefined,
    resume: () => undefined,
    log
  })
  ipcMain.handle(IPC.setupUninstall, (_e, keepData: unknown) => uninstaller.start(keepData !== false))
  ipcMain.on(IPC.setupFinishUninstall, () => uninstaller.finish())
}

type Outcome = 'ok' | 'failed' | 'cancelled'
/** Whatever the helper reports, with each failure turned into what the screen should show it as. */
type Forward = (events: SetupEvent[], forScreen: (failure: SetupFailure) => SetupFailure) => boolean

/** The steps the helper reports (helper/internal/setup/report.go — the numbers must agree). */
const STEP_FILES = 0
const STEP_SERVICE = 1
/** helper/internal/setup/remove.go: the removal's middle step is the service, as the install's is. */
const REMOVE_STEP_SERVICE = 1

/**
 * The catalogue code for the step the helper broke at, or null where no code fits — then its own sentence
 * stays on screen. The step, not the words: step 1 is the service on every platform, and the one place the
 * words have to tell two things apart is macOS, where the plist or launchctl failed rather than the service.
 */
export function installFailureCode(step: number, message: string): ErrorCode | null {
  if (step === STEP_FILES) return 'INS-04'
  if (step === STEP_SERVICE) return /plist|launchctl|launchd/i.test(message) ? 'INS-14' : 'INS-05'
  return null
}

/** The removal shows INS-12 for its service step; a stop or a file step has no code of its own. */
export function removalFailureCode(step: number): ErrorCode | null {
  return step === REMOVE_STEP_SERVICE ? 'INS-12' : null
}

/** The picked folder the helper really installs into: helper/internal/setup/appdir.go's AppDir. */
export function appDirOf(picked: string): string {
  const p = picked.trim().replace(/[\\/]+$/, '')
  if (!p) return ''
  const cut = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  if (p.slice(cut + 1).toLowerCase() === 'senawg') return p
  return p.startsWith('/') ? `${p}/SenAWG` : `${p}\\SenAWG`
}

/** An install failure as the screen shows it; `folder` fills INS-04's «в {folder}». */
export function installFailure(failure: SetupFailure, folder: string): SetupFailure {
  const code = installFailureCode(failure.step, failure.message)
  if (!code) return failure
  return { ...failure, message: codedMessage(code, code === 'INS-04' ? { folder: appDirOf(folder) } : undefined) }
}

/** A removal failure as the screen shows it, its step's code or its own words. */
export function removalFailure(failure: SetupFailure): SetupFailure {
  const code = removalFailureCode(failure.step)
  return code ? { ...failure, message: codedMessage(code) } : failure
}

async function installForReal(
  path: string,
  forward: Forward,
  send: (channel: string, payload: SetupFailure) => void,
  extraArgs: string[] = []
): Promise<Outcome> {
  // The unpacked installer: the application, and next to it in resources\win the helper that does the work.
  const from = dirname(process.execPath)
  const helper = join(from, 'resources', 'win', 'awg-helper.exe')
  const progressFile = join(tmpdir(), `awg-setup-${randomBytes(6).toString('hex')}.jsonl`)
  writeFileSync(progressFile, '')
  const follower = new ProgressFollower(progressFile)
  let reportedFailure = false
  const onScreen = (f: SetupFailure): SetupFailure => installFailure(f, path)
  const timer = setInterval(() => {
    reportedFailure = forward(follower.read(), onScreen) || reportedFailure
  }, 150)

  let code: number
  let stderr: string
  let words: string | undefined
  try {
    ;({ code, stderr, words } = await runElevated(helper, ['setup', '--app-from', from, '--app-to', path, '--progress', progressFile, ...extraArgs]))
  } finally {
    clearInterval(timer)
  }
  reportedFailure = forward(follower.read(), onScreen) || reportedFailure // whatever came in the last moments
  rmSync(progressFile, { force: true })

  if (code === ERROR_CANCELLED) return 'cancelled'
  if (code !== 0) {
    // The helper says what broke itself; this is only for when it could not even start. PowerShell's stderr is
    // not for the screen: with the stream redirected it is a CLIXML document, and a declined consent prompt is
    // the usual reason the helper never started (its text is kept in the diagnostic log either way).
    if (!reportedFailure) {
      const { message, detail, raw } = readElevationFailure(code, stderr, words)
      const said = [detail, raw.replace(/\s+/g, ' ').slice(0, 4000)].filter(Boolean).join(' · ')
      if (said) setupLog(`install: elevated step failed (code ${code}) — ${said}`)
      send(IPC.setupFailed, { step: 0, message })
    }
    return 'failed'
  }
  await addStartMenuShortcut()
  return 'ok'
}

/**
 * Linux's counterpart of installForReal: `awg-helper setup`, elevated through pkexec instead of a UAC
 * prompt. helper/setup_linux.go writes the .desktop entry, the polkit action and /etc/senawg/install.json
 * itself, so there is no unelevated follow-up step here the way there is on Windows (addStartMenuShortcut).
 */
async function installForRealLinux(
  path: string,
  forward: Forward,
  send: (channel: string, payload: SetupFailure) => void,
  ask: AskPassword,
  extraArgs: string[] = []
): Promise<Outcome> {
  // Nothing here can ask for the administrator's rights without it: say which package, before trying.
  if (!hasCommand('pkexec')) {
    setupLog(`install: pkexec not found — ${packageHint('pkexec')}`)
    send(IPC.setupFailed, { step: 0, message: codedMessage('SVC-13', { package: packageHint('pkexec') }) })
    return 'failed'
  }
  const from = dirname(process.execPath)
  const helper = join(from, 'resources', 'linux', 'awg-helper')
  const progressFile = join(tmpdir(), `awg-setup-${randomBytes(6).toString('hex')}.jsonl`)
  // Not pre-created (unlike installForReal above): a file this process creates in /tmp can end up one
  // root — via pkexec — cannot open (permission denied), depending on the distribution's PAM/SELinux
  // setup. ProgressFollower.read() already tolerates the file not existing yet, and `awg-helper setup`
  // creates it itself (internal/setup/report.go, O_CREATE) the moment it has something to report.
  const follower = new ProgressFollower(progressFile)
  let reportedFailure = false
  const onScreen = (f: SetupFailure): SetupFailure => installFailure(f, path)
  const timer = setInterval(() => {
    reportedFailure = forward(follower.read(), onScreen) || reportedFailure
  }, 150)

  let code: number
  let stderr: string
  try {
    ;({ code, stderr } = await runElevatedLinux(helper, ['setup', '--app-from', from, '--app-to', path, '--progress', progressFile, ...extraArgs], ask))
  } finally {
    clearInterval(timer)
  }
  reportedFailure = forward(follower.read(), onScreen) || reportedFailure
  // Owned by root (awg-helper created it), so this unprivileged process cannot always remove it — /tmp's
  // sticky bit means only the owner (or root) may unlink a file there. Best effort; /tmp takes care of it.
  try {
    rmSync(progressFile, { force: true })
  } catch {
    /* left for /tmp's own cleanup */
  }

  if (code === PKEXEC_CANCELLED) return 'cancelled'
  if (code !== 0) {
    if (!reportedFailure) {
      send(IPC.setupFailed, { step: 0, message: stderr || `Установщик завершился с кодом ${code}.` })
    }
    return 'failed'
  }
  return 'ok'
}

/**
 * «Добавить значок на рабочий стол»: made here, unelevated, like the Start-menu one, so it is the user's.
 * On Linux a .desktop file in the desktop folder, marked executable so file managers launch it.
 */
async function addDesktopShortcut(): Promise<void> {
  try {
    const dir = await readInstalledDir()
    if (!dir) return
    const desktop = app.getPath('desktop')
    if (process.platform === 'win32') {
      shell.writeShortcutLink(join(desktop, 'SenAWG.lnk'), { target: join(dir, 'SenAWG.exe'), cwd: dir, description: 'SenAWG' })
    } else if (process.platform === 'linux') {
      const file = join(desktop, 'senawg.desktop')
      writeFileSync(
        file,
        `[Desktop Entry]\nType=Application\nName=SenAWG\nExec=${join(dir, 'senawg')}\nIcon=senawg\nTerminal=false\nCategories=Network;\n`,
        { mode: 0o755 }
      )
    }
  } catch {
    /* a missing icon is not worth failing an install that worked */
  }
}

/** In the user's own Start menu: made here, unelevated, so it belongs to the user who will use it. */
async function addStartMenuShortcut(): Promise<void> {
  try {
    const dir = await readInstalledDir()
    if (!dir) return
    shell.writeShortcutLink(join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'SenAWG.lnk'), {
      target: join(dir, 'SenAWG.exe'),
      cwd: dir,
      description: 'SenAWG'
    })
  } catch {
    /* a missing shortcut is not worth failing an install that worked */
  }
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function simulate(send: (channel: string, payload: SetupProgress | SetupFailure) => void): Promise<Outcome> {
  const scenario = process.env['AWG_SETUP_SIMULATE'] ?? 'ok'
  await wait(800) // the time the administrator prompt would take
  if (scenario === 'cancel') return 'cancelled'
  for (const step of [0, 1, 2]) {
    send(IPC.setupProgress, { step, state: 'active' })
    await wait(step === 1 ? 1400 : 900)
    if (scenario === 'fail' && step === 1) {
      send(IPC.setupFailed, { step, message: 'Не удалось установить службу SenAWG: Access is denied. Изменения отменены.' })
      return 'failed'
    }
    send(IPC.setupProgress, { step, state: 'done' })
  }
  return 'ok'
}
