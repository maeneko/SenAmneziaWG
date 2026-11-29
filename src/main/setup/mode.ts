import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { HANDOFF_TIMEOUT_MS } from '../update/handoff'

/** Where helper/setup_linux.go's `register` writes what it installed (registry.go's Linux counterpart). */
export const LINUX_INSTALL_JSON = '/etc/senawg/install.json'

/**
 * Setup mode: this process is the installer's window, not the application. It is what the downloaded
 * exe starts after unpacking itself (electron-builder's portable target sets PORTABLE_EXECUTABLE_FILE;
 * the Linux `.run` stub sets SENAWG_RUN_FILE the same way, see scripts/make-run.sh), and what `--setup`
 * asks for by hand — `npm run dev -- --setup` plays the screen without installing anything.
 */
export function isSetupMode(argv: readonly string[], env: NodeJS.ProcessEnv): boolean {
  return argv.includes('--setup') || Boolean(env['PORTABLE_EXECUTABLE_FILE']) || Boolean(env['SENAWG_RUN_FILE'])
}

/**
 * The file the person started: the portable exe (or the Linux `.run` stub) the build unpacked itself from,
 * not the copy in the temporary folder it runs as. Null from `npm run dev -- --setup`, which installs nothing.
 */
export function installerFileOf(env: NodeJS.ProcessEnv = process.env): string | null {
  return env['PORTABLE_EXECUTABLE_FILE'] || env['SENAWG_RUN_FILE'] || null
}

/**
 * The version an installer's file name carries — `SenAWG-0.9.3-setup.exe` and its Linux and macOS siblings,
 * the same names the update source accepts. The person who opened it by hand is told on screen which version
 * is arriving, and the name is the only thing that says it before the files are swapped.
 */
export function versionFromInstaller(file: string): string | null {
  const name = file.split(/[\\/]/).pop() ?? ''
  const m = /^SenAWG-([\w.-]+)-(?:setup\.exe|linux-x64\.run|arm64\.dmg)$/i.exec(name)
  return m ? m[1] : null
}

/**
 * A setup started by hand while the application runs: the taken single-instance lock is not a dead end, the
 * installer names itself in this payload and the application runs it as the seamless update it would have
 * started itself (update/index.ts), staging beside the running copy and swapping once this process is gone.
 * The setup then exits as it always did — nothing shows an installer over a running application.
 */
export const SETUP_HANDOFF_KEY = 'senawgSetup'

/**
 * `senawg --maintenance` on Linux: the installed application opens as the installer's «уже установлен» screen —
 * open, update or remove it — since a Linux desktop has no «Программы и компоненты» to remove it from. From
 * `npm run dev` it works on any system, for the screen's sake.
 */
export const MAINTENANCE_FLAG = '--maintenance'
export function isMaintenanceMode(argv: readonly string[], platform: NodeJS.Platform = process.platform, packaged = true): boolean {
  return argv.includes(MAINTENANCE_FLAG) && (platform === 'linux' || !packaged)
}

/** Where the express install puts the application. */
export function defaultInstallDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'linux') return '/opt/SenAWG'
  return `${env['ProgramFiles'] ?? 'C:\\Program Files'}\\SenAWG`
}

/**
 * `reg query` prints «    AppPath    REG_SZ    D:\Programs\SenAWG». The value may hold spaces, so it is taken
 * as everything after the type, not as a column.
 */
export function parseRegQuery(stdout: string): string | null {
  const match = /^\s*AppPath\s+REG_SZ\s+(.+?)\s*$/m.exec(stdout)
  return match ? match[1] : null
}

/** helper/setup_linux.go's installInfo, read back the way parseRegQuery reads the registry. */
export function parseInstallJSON(text: string): string | null {
  try {
    const info = JSON.parse(text) as { appPath?: unknown }
    return typeof info.appPath === 'string' && info.appPath ? info.appPath : null
  } catch {
    return null
  }
}

/** helper/setup_linux.go's installInfo.version: which version the previous install put there. */
export function parseInstallJSONVersion(text: string): string | null {
  try {
    const info = JSON.parse(text) as { version?: unknown }
    return typeof info.version === 'string' && info.version ? info.version : null
  } catch {
    return null
  }
}

/** «    DisplayVersion    REG_SZ    0.7.5» from the uninstall key helper/setup_windows.go's `register` writes. */
export function parseRegVersion(stdout: string): string | null {
  const match = /^\s*DisplayVersion\s+REG_SZ\s+(.+?)\s*$/m.exec(stdout)
  return match ? match[1] : null
}

/**
 * The version a previous install put there: the helper writes its own, which the build takes from
 * package.json — the same string as app.getVersion().
 */
export function readInstalledVersion(): Promise<string | null> {
  if (process.platform === 'linux') {
    return readFile(LINUX_INSTALL_JSON, 'utf8').then(parseInstallJSONVersion).catch(() => null)
  }
  if (process.platform !== 'win32') return Promise.resolve(null)
  return new Promise((resolve) => {
    execFile(
      'reg.exe',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\SenAWG', '/v', 'DisplayVersion'],
      { windowsHide: true },
      (err, stdout) => resolve(err ? null : parseRegVersion(stdout))
    )
  })
}

/**
 * What the installed application is started with from the installer: without what made this process the
 * installer (isSetupMode), or it would open as the installer again.
 */
export function installedAppEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env }
  for (const key of Object.keys(clean)) {
    if (key.startsWith('PORTABLE_EXECUTABLE_') || key === 'SENAWG_RUN_FILE') delete clean[key]
  }
  return clean
}

/** Where a previous install put the application — its presence turns the screen into an update. */
export function readInstalledDir(): Promise<string | null> {
  if (process.platform === 'linux') {
    return readFile(LINUX_INSTALL_JSON, 'utf8').then(parseInstallJSON).catch(() => null)
  }
  if (process.platform !== 'win32') return Promise.resolve(null)
  return new Promise((resolve) => {
    execFile('reg.exe', ['query', 'HKLM\\SOFTWARE\\SenAWG', '/v', 'AppPath'], { windowsHide: true }, (err, stdout) => {
      resolve(err ? null : parseRegQuery(stdout))
    })
  })
}

/**
 * «Перезапустить и обновить»: the application starts the downloaded installer with these and quits. The
 * installer then plays the update screen without asking again, once that application is gone — it holds
 * the single-instance lock and the files about to be replaced.
 */
const FROM_APP = '--update-from-app'
const WAIT_PID = '--wait-pid='
const SEAMLESS = '--seamless'
const HANDOFF = '--handoff='
const BOUNDS = '--bounds='
const RECONNECT = '--reconnect='
const MAXIMIZED = '--maximized'

export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
}

/**
 * The seamless update («Перезапустить и обновить» without the gap): the application keeps running while the
 * installer prepares its copy, closes as soon as the installer says it is staged, and is opened again from
 * the installed folder once that installer has quit. The installer's own window is never shown; this is what
 * it needs to know about the application it replaces.
 */
export interface SeamlessArgs {
  /** A folder both sides watch for markers (src/main/update/handoff.ts). */
  handoff: string
  /** Where the application's window was, so the new one opens over it. */
  bounds: WindowBounds | null
  /** The server that was connected; connected again once the new version is up. */
  reconnect: string | null
  /** The window was maximized: `bounds` are then its restored size, and the new one is maximized too. */
  maximized?: boolean
}

export function updateFromAppArgs(pid: number, seamless?: SeamlessArgs): string[] {
  const args = [FROM_APP, `${WAIT_PID}${pid}`]
  if (!seamless) return args
  args.push(SEAMLESS, `${HANDOFF}${seamless.handoff}`)
  const b = seamless.bounds
  if (b) args.push(`${BOUNDS}${[b.x, b.y, b.width, b.height].map(Math.round).join(',')}`)
  if (seamless.reconnect) args.push(`${RECONNECT}${seamless.reconnect}`)
  if (seamless.maximized) args.push(MAXIMIZED)
  return args
}

/**
 * Null for a start without --seamless — the older, visible update, which every application that predates
 * this one still starts. That path stays as it is.
 */
export function seamlessOf(argv: readonly string[]): SeamlessArgs | null {
  if (!argv.includes(SEAMLESS) || !isUpdateFromApp(argv)) return null
  const value = (prefix: string): string | null => argv.find((a) => a.startsWith(prefix))?.slice(prefix.length) || null
  const handoff = value(HANDOFF)
  if (!handoff) return null
  return { handoff, bounds: parseBounds(value(BOUNDS)), reconnect: value(RECONNECT), maximized: argv.includes(MAXIMIZED) }
}

function parseBounds(text: string | null): WindowBounds | null {
  if (!text) return null
  const parts = text.split(',').map((p) => Number(p))
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null
  const [x, y, width, height] = parts
  return width > 0 && height > 0 ? { x, y, width, height } : null
}

/**
 * macOS (update/mac.ts): no installer runs, the new version is simply opened once the old one has gone.
 * It is told where the window stood, what was connected, and which version it is meant to be — the old
 * copy, put back after a failed swap, gets the same arguments and must not announce an update.
 */
const UPDATED = '--updated='

export interface RelaunchArgs {
  version: string
  bounds: WindowBounds | null
  reconnect: string | null
  maximized: boolean
}

export function updatedArgs(r: RelaunchArgs): string[] {
  const args = [`${UPDATED}${r.version}`]
  const b = r.bounds
  if (b) args.push(`${BOUNDS}${[b.x, b.y, b.width, b.height].map(Math.round).join(',')}`)
  if (r.reconnect) args.push(`${RECONNECT}${r.reconnect}`)
  if (r.maximized) args.push(MAXIMIZED)
  return args
}

export function updatedOf(argv: readonly string[]): RelaunchArgs | null {
  const value = (prefix: string): string | null => argv.find((a) => a.startsWith(prefix))?.slice(prefix.length) || null
  const version = value(UPDATED)
  if (!version) return null
  return { version, bounds: parseBounds(value(BOUNDS)), reconnect: value(RECONNECT), maximized: argv.includes(MAXIMIZED) }
}

/**
 * The installed copy a finished seamless update leaves the person with: started by the setup process once
 * the application it replaced is gone, it waits for the setup itself to quit (`--wait-pid=`) and opens with
 * the flags update/mac.ts already writes — where the window stood, the server to connect again, and the
 * version it is meant to be, so `updatedOf()` in its start says «Обновлено до …».
 */
export function relaunchArgs(version: string, seamless: SeamlessArgs, pid: number): string[] {
  return [`${WAIT_PID}${pid}`, ...updatedArgs({ version, bounds: seamless.bounds, reconnect: seamless.reconnect, maximized: seamless.maximized === true })]
}

export function isUpdateFromApp(argv: readonly string[]): boolean {
  return argv.includes(FROM_APP)
}

/** The application to wait for, if this was started by one. */
export function waitPidOf(argv: readonly string[]): number | null {
  const arg = argv.find((a) => a.startsWith(WAIT_PID))
  const pid = arg ? Number(arg.slice(WAIT_PID.length)) : NaN
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

/**
 * How long a start waits for the process named by `--wait-pid=`: the update over a running application has
 * already covered its window, so this is only the moment that application needs to let go of the lock and
 * of the files about to be replaced.
 */
export const EXIT_WAIT_MS = 15_000

/**
 * The same wait in a seamless update's setup: the application it replaces stays up until the setup has staged
 * everything and said `shown`, which on a cold machine — unpacking, the consent prompt, a slow antivirus —
 * takes far longer than a quarter of a minute. It is the very budget the application gives the setup to say
 * `shown` (update/handoff.ts), so neither side outlasts the other.
 */
export const SEAMLESS_EXIT_WAIT_MS = HANDOFF_TIMEOUT_MS

/** The budget this start waits with: the seamless setup gets its five minutes, every other start the 15 s. */
export function exitWaitMs(argv: readonly string[]): number {
  return seamlessOf(argv) ? SEAMLESS_EXIT_WAIT_MS : EXIT_WAIT_MS
}

/**
 * Resolves once `pid` has exited (`true`), or after `timeoutMs` whatever it is doing (`false`). A null pid
 * is nothing to wait for.
 */
export async function waitForExit(pid: number | null, timeoutMs = EXIT_WAIT_MS, stepMs = 100): Promise<boolean> {
  if (pid === null) return true
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    try {
      process.kill(pid, 0)
    } catch {
      return true // ESRCH: gone (EPERM cannot happen for our own user's process)
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs))
  }
  return false
}
