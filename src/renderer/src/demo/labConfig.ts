/*
 * The UI lab (src/renderer/demo/lab.html): what its panel decides in place of the main process. Kept apart
 * from lab.ts, which installs the bridge the moment it is imported, so the panel can import this freely.
 */
import type { AppState, ProfileStatus, UpdateState } from '@shared/types'
import type { ErrorCode } from '@shared/errorCatalog'

export type LabPlatform = 'mac' | 'win' | 'linux'

/** The servers and keys the page starts with. `account`: an MA7 account whose master key was revoked, nothing else. */
export type LabPreset = 'empty' | 'one' | 'many' | 'sen' | 'sen-two' | 'sen-lot' | 'account'

export type LabTheme = 'system' | 'light' | 'dark'

/** The update card's states, as the panel names them; lab.ts turns each into an UpdateState. */
export type LabUpdate =
  | 'idle'
  | 'idle-never'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'paused'
  | 'ready'
  | 'ready-declined'
  | 'installing'
  | 'failed-network'
  | 'failed-installing'
  | 'failed-revoked'
  | 'unsupported'

export type LabTraffic = 'zero' | 'some' | 'lots' | 'stale'

/** The warning the lab's panel raises on «Главная» (`LabControl.plate`), one at a time. */
export type LabPlate = 'none' | 'cleanup' | 'degraded' | 'revoked' | 'pendingRev' | 'splitStale'

/** Notifications the panel can send to the main screen, as the app or MA7 would. */
export type LabNotice = 'ending' | 'overdue' | 'paid' | 'rejected' | 'announce' | 'device' | 'unbound'

/**
 * How the made-up main process answers. The page reads it from its parent at the moment of each call, so a
 * change in the panel applies to the next click without reloading.
 */
export interface LabConfig {
  speed: number
  /** «Подключиться»: works; ends in the error state (the script failed); the call itself rejects. */
  connect: 'ok' | 'error' | 'throw' | 'cancel'
  connectError: string
  /**
   * The error catalog's draft (src/shared/errorCatalog.ts): the made-up main process answers «КОД: текст» and writes
   * «[КОД] текст» to the journal; «Подключиться» and adding a key end with the codes picked here instead of
   * `connectError` and the lab's own refusal. `logCode`: what «Записать в журнал» writes.
   */
  errorCodes: boolean
  connectCode: ErrorCode
  importCode: ErrorCode
  logCode: ErrorCode
  /** Adding a key: works, or the link is refused. */
  importLink: 'ok' | 'error'
  /** «Проверить скорость». */
  ping: 'fast' | 'slow' | 'none'
  /** «Проверить обновления»: a newer version, nothing newer, no network. */
  updateCheck: 'newer' | 'latest' | 'network'
  /** The master key's server listing the devices. */
  devices: 'ok' | 'error' | 'slow'
  deviceCount: number
  deviceLimit: number
  /** The master key's server answering «Проверить снова». */
  refresh: 'ok' | 'offline' | 'revoked'
  /** MA7 answering «Профиль»: the account, slowly, not found, no network. */
  profile: 'ok' | 'slow' | 'notfound' | 'error'
  profileStatus: ProfileStatus
  /** Days to the end of the paid period; negative: that many days ago. */
  profileDays: number
  balance: number
  monthly: number
  profileKeys: number
  /** MA7 answering «Применить» with a promo code. */
  promo: 'ok' | 'invalid' | 'used' | 'error'
  /** MA7 giving the requisites when «Оплатить» opens. */
  payment: 'ok' | 'slow' | 'error'
  /**
   * MA7 taking «Подтвердить»: the account then turns `processing`. `approve` / `reject`: a few seconds later the
   * admin answers — the period grows by a month, or the account goes back to where it was.
   */
  paid: 'ok' | 'approve' | 'reject' | 'error'
  /**
   * The admin's answers still to come (epoch ms), kept here rather than in a timer of the page, so «Перезапустить
   * приложение» or a reload in between does not leave the account waiting for good.
   */
  paidAnswer?: { answer: 'approve' | 'reject'; before: ProfileStatus; at: number }
  topupAnswer?: { amount: number; at: number }
  /** «Устройства»: one device a month, the most MA7 gives, and how many this period is paid for already. */
  keyPrice: number
  maxKeys: number
  paidKeys: number
  /** MA7 counting the surcharge (keyquote). */
  keyQuote: 'ok' | 'slow' | 'error'
  /**
   * MA7 taking «Оплатить с баланса» (setkeycount): done; the sum moved since it was shown (the new quote comes
   * back, once); the money went but the key server did not answer; no network.
   */
  buyKeys: 'ok' | 'changed' | 'node' | 'error'
  /** The top-up request when the balance lacks: the admin stays silent, confirms in 6 s, or the request fails. */
  topup: 'ok' | 'approve' | 'error'
  /**
   * «Маршрутизация → Конфигурация»: what «Применить» in the rules' editor answers (a refusal names line 4,
   * column 3), how many sets the page has beside «Ответы на действия», and whether the rules are long enough to
   * scroll in the editor. The last two need the page opened again. Eight sets fill the list past its three rows,
   * so it scrolls.
   */
  configApply: 'ok' | 'error'
  configExport: 'ok' | 'cancel'
  /** «Файл…» and «Импортировать…»: the file comes back as a draft, the dialog is closed, or it is refused. */
  configLoadFile: 'ok' | 'cancel' | 'error'
  configProfiles: number
  configLong: boolean
  /** «Настройки → Приложение»: what the system allows. */
  optionsSupported: boolean
  canUninstall: boolean
  canRunInBackground: boolean
  autoStart: 'ok' | 'refuse'
  macService: 'none' | 'current' | 'stale' | 'silent'
  macServiceRemove: 'done' | 'cancelled' | 'error'
  uninstall: 'done' | 'failed' | 'cancelled'
}

/** What each platform's build would say about itself. */
export function labDefaults(platform: LabPlatform): LabConfig {
  return {
    speed: 1,
    connect: 'ok',
    connectError: 'Не удалось поднять интерфейс: awg-quick завершился с кодом 1',
    errorCodes: false,
    connectCode: 'TUN-07',
    importCode: 'LNK-05',
    logCode: 'NET-11',
    importLink: 'ok',
    ping: 'fast',
    updateCheck: 'newer',
    devices: 'ok',
    deviceCount: 3,
    deviceLimit: 5,
    refresh: 'ok',
    profile: 'ok',
    profileStatus: 'active',
    profileDays: 18,
    balance: 350,
    monthly: 300,
    profileKeys: 2,
    promo: 'ok',
    payment: 'ok',
    paid: 'ok',
    keyPrice: 150,
    maxKeys: 5,
    paidKeys: 2,
    keyQuote: 'ok',
    buyKeys: 'ok',
    topup: 'approve',
    configApply: 'ok',
    configExport: 'ok',
    configLoadFile: 'ok',
    configProfiles: 9,
    configLong: false,
    optionsSupported: true,
    canUninstall: platform !== 'mac',
    canRunInBackground: platform === 'win',
    autoStart: 'ok',
    macService: platform === 'mac' ? 'current' : 'none',
    macServiceRemove: 'done',
    uninstall: 'done'
  }
}

/** window.awgLab in the page: the panel's handle on the made-up main process. */
export interface LabControl {
  state(): AppState
  /** The server the main screen shows: the running one, else the last picked, else the first. */
  currentId(): string | null
  setStatus(status: 'down' | 'connecting' | 'up' | 'error', error?: string): void
  patch(patch: Partial<Pick<AppState, 'busy' | 'switching' | 'needsCleanup' | 'degraded' | 'diagnostics'>>): void
  setTraffic(traffic: LabTraffic): void
  /**
   * Show one warning plate on «Главная» (`none` clears them): the dirty finish, the lost link, the revoked key, the
   * settings waiting for a reconnect, or the routing rules changed while the editor was open.
   */
  plate(kind: LabPlate): void
  /** The master key of the shown server (or the first one). */
  setSub(patch: { status?: 'ok' | 'offline' | 'revoked'; pendingRev?: boolean; plain?: boolean; login?: string }): void
  /**
   * The server forgets this device, as when it is removed in the panel or its master key is deleted: the key of
   * the shown server (or the first one) hears 410 and leaves with its servers; its MA7 account stays.
   * (`setSub({ status: 'revoked' })` is an older server's 401, which keeps the key.)
   */
  unbind(): Promise<void>
  setUpdate(update: LabUpdate): void
  /** «Обновлено до …», as a seamless update's new copy says it. */
  showUpdated(): void
  pushNotice(kind: LabNotice): void
  clearNotices(): void
  /** Something new at MA7's notice center: the window learns of it only on «Обновить» (or the next round). */
  serverNotice(kind: LabNotice): void
  addLogs(count: number, level?: 'info' | 'warn' | 'error'): void
  /** A catalog error's journal line, «[КОД] текст», as the main process would write it. */
  logError(code: ErrorCode): void
  /** «Маршрутизация → Конфигурация»: open the dialog's sets page and leave the rest to the person. */
  routeConfig(): void
  streamLogs(on: boolean): void
  setTheme(theme: LabTheme): void
  onChange(cb: (state: AppState, update: UpdateState) => void): () => void
}

/** What the page tells its parent through postMessage. */
export interface LabMessage {
  type: 'awg-lab'
  step: 'loaded'
}
