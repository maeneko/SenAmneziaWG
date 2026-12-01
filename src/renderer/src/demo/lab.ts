/*
 * Browser-only stand-in for the preload bridge (src/preload) for the UI lab, src/renderer/demo/lab.html:
 * main.tsx loads it instead of bridge.ts for ?demo=lab in `vite dev`, so none of this reaches the packaged app.
 * Whatever the main process would decide, the lab's panel decides: the page reads its LabConfig from the
 * parent at the moment of each call, and the panel drives the state through window.awgLab (LabControl).
 * Opened alone (/index.html?demo=lab) it runs on the defaults.
 *
 * Query: `preset` (LabPreset: the servers and keys to start with), `platform` (mac, win, linux — also read
 * by lib/platform.ts).
 */
import type { AppNotice, AppState, AwgApi, KeyDevice, KeyDevices, KeyQuote, LogEntry, LogLevel, LogSource, RevealView, SetupFailure, SetupProgress, SubscriptionLimits, Tunnel, TunnelState, TunnelStats, UpdateState } from '@shared/types'
import { accountName, hasAccessToken } from '@shared/account'
import { BETA_NOTICE } from '@shared/notices'
import { builtinSets } from '@shared/builtinSets'
import { UI_DEFAULTS, type UiSettings } from '@shared/uiSettings'
import { ERRORS, errorArea, type ErrorCode } from '@shared/errorCatalog'
import { labCoded, labLogged } from './labErrors'
import { labDefaults, type LabConfig, type LabControl, type LabMessage, type LabNotice, type LabPlatform, type LabPreset, type LabTheme, type LabTraffic, type LabUpdate } from './labConfig'

const query = new URLSearchParams(location.search)
const platform: LabPlatform = (['mac', 'win', 'linux'] as const).find((p) => p === query.get('platform')) ?? 'mac'
const preset: LabPreset = (['empty', 'one', 'many', 'sen', 'sen-two', 'sen-lot', 'account'] as const).find((p) => p === query.get('preset')) ?? 'one'

const fallback = labDefaults(platform)
/** The panel's settings as they are now; the defaults when the page is opened on its own. */
const cfg = (): LabConfig => {
  try {
    return (window.parent as unknown as { awgLabConfig?: LabConfig }).awgLabConfig ?? fallback
  } catch {
    return fallback
  }
}

/** A catalog error's journal line: the tunnel's own areas under «tunnel», the rest under «app». */
function logError(code: ErrorCode): void {
  const kind = (ERRORS[code] as { kind?: string }).kind
  logLine(kind === 'log' ? 'warn' : 'error', ['TUN', 'NET', 'RTE'].includes(errorArea(code)) ? 'tunnel' : 'app', labLogged(code))
}
/**
 * A refusal in the catalog's words, «КОД: текст», written to the journal as «[КОД] текст», when the panel turns
 * «Коды ошибок» on; else the lab's own words, as before.
 */
const says = (code: ErrorCode, today: string): string => {
  if (!cfg().errorCodes) return today
  logError(code)
  return labCoded(code)
}
const connectError = (): string => says(cfg().connectCode, cfg().connectError)
const importError = (): string => says(cfg().importCode, 'Ключ повреждён: не удалось прочитать настройки')
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms / (cfg().speed || 1)))

// vite.demo.config.ts leaves __APP_VERSION__ a global for the demo bridges to set.
declare const __BUILD_VERSION__: string
const globals = globalThis as unknown as { __APP_VERSION__: string }
const BUILD = typeof __BUILD_VERSION__ === 'string' ? __BUILD_VERSION__ : '0.0.0'
const NEXT = BUILD.replace(/(\d+)(\D*)$/, (_, n: string, rest: string) => `${Number(n) + 1}${rest}`)
globals.__APP_VERSION__ = BUILD

// ——— Servers and keys ———

const AWG = { jc: 4, jmin: 40, jmax: 70, s1: 0, s2: 0, h1: '1', h2: '2', h3: '3', h4: '4', extra: {} }
let serial = 0
function server(name: string, endpoint: string, sub?: { subId: string; serverId: number }): Tunnel {
  serial += 1
  return {
    id: `t${serial}`,
    name,
    endpoint,
    address: `10.8.0.${serial + 1}/32`,
    dns: ['1.1.1.1', '1.0.0.1'],
    allowedIps: ['0.0.0.0/0'],
    peerPublicKey: 'lab',
    awg: AWG,
    ...(sub ? { source: { kind: 'sen' as const, ...sub } } : {})
  }
}
/**
 * The MA7 login the lab's keys are issued to, and the one a pasted `sen://…#ma7_…` link brings — with the access
 * token, as MA7 issues links now; type a link with the bare login to see «Профиль» without promo codes and payment.
 */
const LAB_LOGIN = 'ma7_3f9a1c.7K3MQX9P2HWDR4TN'
// Another account's login, for the replacement demo: a pasted key with it takes the previous profile's place.
const LAB_LOGIN_2 = 'ma7_5d8f2b.ecN41RVQ7LWPZST6'
const DAY = 86_400_000
const GB = 1_000_000_000
const TB = 1_000_000_000_000
/**
 * The plan a key's server sends (GET /sub/v1/config): the everyday one — 32 days left, 1.8 GB of 1 TB — one with a
 * period that ended four days ago, one whose traffic has run out, one close to its end, one close to its limit, and
 * one with no traffic limit at all.
 */
const plan = (kind: 'full' | 'ended' | 'out' | 'ending' | 'heavy' | 'unlimited' | 'manual'): SubscriptionLimits => {
  switch (kind) {
    case 'full':
      return { expiresAt: Date.now() + 32 * DAY, limitBytes: TB, usedBytes: 1_800_000_000, blocked: null }
    case 'ended':
      return { expiresAt: Date.now() - 4 * DAY, limitBytes: TB, usedBytes: 312 * GB, blocked: 'expired' }
    case 'out':
      return { expiresAt: Date.now() + 11 * DAY, limitBytes: TB, usedBytes: 1_234 * GB, blocked: 'traffic' }
    case 'ending':
      return { expiresAt: Date.now() + 5 * DAY, limitBytes: TB, usedBytes: 210 * GB, blocked: null }
    case 'heavy':
      return { expiresAt: Date.now() + 40 * DAY, limitBytes: TB, usedBytes: 960 * GB, blocked: null }
    case 'manual':
      return { expiresAt: Date.now() + 20 * DAY, limitBytes: TB, usedBytes: 30 * GB, blocked: 'manual' }
    case 'unlimited':
      return { expiresAt: Date.now() + 26 * DAY, limitBytes: null, usedBytes: 42 * GB, blocked: null }
  }
}
const masterKey = (id: string, name: string, status: 'ok' | 'offline' | 'revoked' = 'ok', login?: string, limits?: SubscriptionLimits) => ({
  id,
  name,
  status,
  pendingRev: false,
  plain: false,
  checkedAt: Date.now() - 5 * 60_000,
  ...(login ? { login } : {}),
  ...(limits ? { limits } : {})
})

/** A key stops naming the account that left: the profile it showed goes with it (SenManager's «Выйти»). */
const withoutLogin = <T extends { login?: string }>(s: T): T => {
  const { login: _gone, ...rest } = s
  return rest as T
}

function initial(): AppState {
  const nl = (): Tunnel => server('Нидерланды', '185.12.34.56:51820')
  let tunnels: Tunnel[] = []
  let subscriptions: AppState['subscriptions'] = []
  let accounts: string[] = []
  switch (preset) {
    case 'empty':
      break
    case 'account':
      accounts = [LAB_LOGIN]
      break
    case 'one':
      tunnels = [nl()]
      break
    case 'many':
      tunnels = [
        nl(),
        server('Германия · Франкфурт', '203.0.113.20:443'),
        server('Финляндия', '198.51.100.3:51820'),
        server('Очень длинное название сервера, которое не помещается ни в одну строку', '192.0.2.44:8443'),
        server('США · Нью-Йорк', '[2001:db8::1]:51820'),
        server('Япония', '203.0.113.99:51820')
      ]
      break
    case 'sen':
      tunnels = [server('Семья', '203.0.113.7:47619', { subId: 'family', serverId: 0 }), server('Семья · Германия', '198.51.100.9:443', { subId: 'family', serverId: 1 }), nl()]
      subscriptions = [masterKey('family', 'Семья', 'ok', LAB_LOGIN, plan('full'))]
      break
    case 'sen-two':
      tunnels = [
        server('Семья', '203.0.113.7:47619', { subId: 'family', serverId: 0 }),
        server('Семья · Германия', '198.51.100.9:443', { subId: 'family', serverId: 1 }),
        server('Работа', '192.0.2.10:51820', { subId: 'work', serverId: 0 }),
        nl()
      ]
      // The traffic is unlimited; «Работа» is an older server that says nothing of a plan at all.
      subscriptions = [masterKey('family', 'Семья', 'ok', LAB_LOGIN, plan('unlimited')), masterKey('work', 'Работа', 'offline')]
      break
    /* Six master keys with servers of their own, and five servers of no key: the full house for the
       grouped server list. Their plans are the ones a group's one line has to tell apart — a period
       that has ended, traffic that has run out, a key held by hand, a period close to its end, traffic
       near its limit — and a key whose server limits nothing, which says nothing. */
    case 'sen-lot':
      tunnels = [
        server('Семья', '203.0.113.7:47619', { subId: 'family', serverId: 0 }),
        server('Семья · Германия', '198.51.100.9:443', { subId: 'family', serverId: 1 }),
        server('Гость', '192.0.2.70:51820', { subId: 'guest', serverId: 0 }),
        server('Работа', '192.0.2.10:51820', { subId: 'work', serverId: 0 }),
        server('Работа · Франкфурт', '192.0.2.11:443', { subId: 'work', serverId: 1 }),
        server('Офис', '192.0.2.60:51820', { subId: 'office', serverId: 0 }),
        server('Личное', '192.0.2.61:443', { subId: 'personal', serverId: 0 }),
        server('Дача', '192.0.2.62:8443', { subId: 'dacha', serverId: 0 }),
        server('Германия · Франкфурт', '203.0.113.20:443'),
        server('Финляндия', '198.51.100.3:51820'),
        server('Очень длинное название сервера, которое не помещается ни в одну строку', '192.0.2.44:8443'),
        server('США · Нью-Йорк', '[2001:db8::1]:51820'),
        server('Япония', '203.0.113.99:51820')
      ]
      subscriptions = [
        masterKey('family', 'Семья', 'ok', LAB_LOGIN, plan('ended')),
        masterKey('work', 'Работа', 'ok', LAB_LOGIN, plan('out')),
        masterKey('office', 'Офис', 'ok', undefined, plan('ending')),
        masterKey('personal', 'Личное', 'ok', undefined, plan('heavy')),
        masterKey('dacha', 'Дача', 'ok'),
        masterKey('guest', 'Гость', 'ok', undefined, plan('manual'))
      ]
      break
  }
  return {
    tunnels,
    states: Object.fromEntries(tunnels.map((t) => [t.id, { id: t.id, status: 'down' as const }])),
    activeId: null,
    busy: false,
    switching: false,
    needsCleanup: false,
    degraded: null,
    diagnostics: false,
    subscriptions,
    accounts: [...new Set([...accounts, ...subscriptions.flatMap((s) => (s.login ? [s.login] : []))])]
  }
}

// ——— MA7 account ———

/**
 * From the start of today, not from now: MA7's end_time stands still between requests, and the payment dialog
 * reads «the period grew» as the admin's yes.
 */
const labPaidUntil = (c: LabConfig): number | null =>
  c.profileStatus === 'unpaid' ? null : new Date().setHours(0, 0, 0, 0) + c.profileDays * 86_400_000 + 82_800_000

/** The surcharge as MA7 counts it (calcKeyChange in ma7amnesia's telegram.service.ts), without promo codes. */
function labQuote(c: LabConfig, count: number): KeyQuote {
  const round2 = (n: number): number => Math.round(n * 100) / 100
  const paid = Math.max(c.paidKeys, c.profileKeys)
  const addKeys = Math.max(0, count - paid)
  const periodDays = 30
  // Rounded up, as MA7 counts them — the same days «Подписка» shows.
  const until = labPaidUntil(c)
  const daysLeft = until === null ? 0 : Math.max(0, Math.min(periodDays, Math.ceil((until - Date.now()) / 86_400_000)))
  const fullMonthly = addKeys * c.keyPrice
  const amount = round2((fullMonthly * daysLeft) / periodDays)
  return {
    current: c.profileKeys,
    paid,
    target: count,
    price: c.keyPrice,
    addKeys,
    fullMonthly,
    discountMonthly: 0,
    daysLeft,
    periodDays,
    amount,
    monthlyNext: count * c.keyPrice,
    balance: c.balance,
    shortfall: round2(Math.max(0, amount - c.balance)),
    paidUntil: labPaidUntil(c),
    maxKeys: c.maxKeys
  }
}
/** The account's devices, as the key's server lists them: the first is this computer; unbound ones are gone. */
function labDevices(c: LabConfig): KeyDevices {
  const sec = Math.floor(Date.now() / 1000)
  return {
    limit: c.deviceLimit,
    devices: DEVICE_POOL.slice(0, Math.max(1, c.deviceCount))
      .map((d, i) => ({
        ...d,
        id: i + 1,
        current: i === 0,
        createdAt: sec - 86400 * d.createdAt,
        lastSeen: d.lastSeen === null ? null : sec - d.lastSeen
      }))
      .filter((d) => !labGone.has(d.id))
  }
}
/** Devices unbound through «Меньше устройств», by id. */
const labGone = new Set<number>()

/** «Сумма изменилась» has been played: the price stays raised until the purchase goes through. */
let labQuoteMoved = false

// ——— State and who listens to it ———

let state = initial()
/** An MA7 account: «Профиль» is there, and the beta notice with it. */
const hasProfile = (): boolean => state.accounts.length > 0
const noticeListeners = new Set<(n: AppNotice[]) => void>()
let update: UpdateState = { kind: 'idle', checkedAt: Date.now() - 3 * 3_600_000 }
const stateListeners = new Set<(s: AppState) => void>()
const revealListeners = new Set<(view: RevealView) => void>()
/** The panel has no button for a notification's click; the browser's console does: `awgReveal('settings')`. */
const labGlobals = globalThis as unknown as { awgReveal?: (view: RevealView) => void }
labGlobals.awgReveal = (view) => revealListeners.forEach((cb) => cb(view))
const updateListeners = new Set<(s: UpdateState) => void>()
const updatedListeners = new Set<(version: string) => void>()
const labListeners = new Set<(s: AppState, u: UpdateState) => void>()
const tellLab = (): void => labListeners.forEach((cb) => cb(state, update))

const setState = (next: Partial<AppState>): void => {
  const hadProfile = hasProfile()
  state = { ...state, ...next }
  stateListeners.forEach((cb) => cb(state))
  tellLab()
  if (hasProfile() !== hadProfile) noticeListeners.forEach((cb) => cb(shownNotices()))
}
const setTunnel = (id: string, next: TunnelState, states = state.states): AppState['states'] => ({ ...states, [id]: next })
/** Every other server down: one runs at a time. */
const othersDown = (id: string | null): AppState['states'] =>
  Object.fromEntries(state.tunnels.map((t) => [t.id, t.id === id ? state.states[t.id] : { id: t.id, status: 'down' as const }]))

const setUpdateState = (next: UpdateState): void => {
  update = next
  updateListeners.forEach((cb) => cb(update))
  tellLab()
}

const TRAFFIC: Record<LabTraffic, { stats: TunnelStats; ageMs: number }> = {
  zero: { stats: { rxBytes: 0, txBytes: 0, lastHandshakeSec: 1 }, ageMs: 2_000 },
  some: { stats: { rxBytes: 184_000_000, txBytes: 21_000_000, lastHandshakeSec: 4 }, ageMs: 12 * 60_000 },
  lots: { stats: { rxBytes: 48_300_000_000, txBytes: 3_200_000_000, lastHandshakeSec: 12 }, ageMs: 3 * 86_400_000 + 5 * 3_600_000 },
  stale: { stats: { rxBytes: 184_000_000, txBytes: 21_000_000, lastHandshakeSec: 200 }, ageMs: 40 * 60_000 }
}
let traffic: LabTraffic = 'some'
const upState = (id: string): TunnelState => ({ id, status: 'up', since: Date.now() - TRAFFIC[traffic].ageMs, stats: TRAFFIC[traffic].stats })

// ——— A master key that forgot this device ———

/** Master keys whose server no longer knows this device: the panel's «Отвязать неожиданно». */
const unbound = new Set<string>()
const subOf = (tunnelId: string | null): string | undefined => state.tunnels.find((t) => t.id === tunnelId)?.source?.subId
/** Up on a key the server has forgotten: the peer is gone, so nothing comes back past the handshake attempts. */
const deadState = (id: string): TunnelState => ({ id, status: 'up', since: Date.now(), stats: { rxBytes: 0, txBytes: 14_800, lastHandshakeSec: 0 } })
const upOrDead = (id: string): TunnelState => (unbound.has(subOf(id) ?? '') ? deadState(id) : upState(id))

/** The 410, as sen/manager.ts takes it: the key and its servers leave, the account stays, a notice says why. */
function revoke(subId: string): void {
  const sub = state.subscriptions.find((s) => s.id === subId)
  if (!sub) return
  unbound.delete(subId)
  const gone = new Set(state.tunnels.filter((t) => t.source?.subId === subId).map((t) => t.id))
  logLine('warn', 'app', `Мастер-ключ «${sub.name}» отозван: сервер удалил это устройство. Его серверы убраны с компьютера`)
  setState({
    tunnels: state.tunnels.filter((t) => !gone.has(t.id)),
    states: Object.fromEntries(Object.entries(state.states).filter(([k]) => !gone.has(k))),
    activeId: state.activeId && gone.has(state.activeId) ? null : state.activeId,
    busy: false,
    subscriptions: state.subscriptions.filter((s) => s.id !== subId)
  })
  const account = state.accounts.length > 0
  setNotices([
    ...notices,
    {
      id: `sen-revoked-${subId}`,
      tone: 'error',
      priority: 'high',
      title: `Мастер-ключ «${sub.name}» отозван`,
      text: account
        ? 'Его серверы убраны с компьютера. Если подписка оплачена, получите новый ключ в Telegram-боте MA7.'
        : 'Его серверы убраны с компьютера. Чтобы снова подключиться, нужен новый ключ.',
      ...(account ? { action: { label: 'Профиль', view: 'profile' as const } } : {}),
      dismissible: true,
      at: Date.now()
    }
  ])
}

/**
 * As the main process lives it: the server drops the peer, the handshakes stop, the watchdog asks the server
 * for the settings (sen/manager.ts onStale) and hears 410. Nothing of the key running: the next poll hears it.
 */
async function unbind(): Promise<void> {
  const subId = subOf(currentId()) ?? state.subscriptions[0]?.id
  if (!subId || unbound.has(subId)) return
  unbound.add(subId)
  const id = state.activeId
  if (!id || subOf(id) !== subId || state.states[id]?.status !== 'up') {
    await wait(1500)
    if (unbound.has(subId)) revoke(subId)
    return
  }
  const was = state.states[id]
  setState({ states: setTunnel(id, { ...was, stats: was.stats && { ...was.stats, lastHandshakeSec: 180 } }) })
  logLine(WARN.level, WARN.source, WARN.message)
  await wait(2500)
  if (!unbound.has(subId) || state.activeId !== id) return
  if (platform === 'mac') return revoke(subId)
  // Windows and Linux: the tunnel may be what cuts the request off, so it goes down for that one exchange.
  const name = state.subscriptions.find((s) => s.id === subId)?.name ?? ''
  logLine('info', 'app', `Мастер-ключ «${name}»: туннель мешает запросу настроек — отключаю его на время запроса`)
  setState({ busy: true, activeId: null, states: setTunnel(id, { id, status: 'down' }) })
  await wait(700)
  // Gone with its servers: nothing to bring back up.
  revoke(subId)
}

function currentId(): string | null {
  let last: string | null = null
  try {
    last = localStorage.getItem('awg:lastTunnel')
  } catch {
    /* the first server */
  }
  return (state.tunnels.find((t) => t.id === (state.activeId ?? last)) ?? state.tunnels[0])?.id ?? null
}

// ——— Journal ———

const logs: LogEntry[] = []
const logListeners = new Set<(entries: LogEntry[]) => void>()
let logId = 0
const LINES: { level: LogLevel; source: LogSource; message: string }[] = [
  { level: 'info', source: 'app', message: 'Проверка обновлений: новее нет' },
  { level: 'info', source: 'app', message: 'Мастер-ключ «Семья»: настройки актуальны' },
  { level: 'debug', source: 'app', message: 'Настройки интерфейса сохранены' },
  { level: 'info', source: 'tunnel', message: 'Рукопожатие с 185.12.34.56:51820' },
  { level: 'debug', source: 'tunnel', message: 'peer(Qm9v…): отправлен keepalive' },
  { level: 'info', source: 'tunnel', message: 'Маршрут до сервера через en0 (192.168.1.1)' },
  { level: 'info', source: 'tunnel', message: 'DNS: 1.1.1.1, 1.0.0.1' }
]
const WARN = { level: 'warn' as const, source: 'tunnel' as const, message: 'Рукопожатие не пришло за 15 с, повторяю' }
const ERROR = { level: 'error' as const, source: 'tunnel' as const, message: 'Сервер не отвечает: таймаут UDP к 185.12.34.56:51820' }
function logLine(level: LogLevel, source: LogSource, message: string): void {
  const entry: LogEntry = { id: ++logId, ts: Date.now(), level, source, message }
  logs.push(entry)
  logListeners.forEach((cb) => cb([entry]))
}
function pushLogs(count: number, level?: 'info' | 'warn' | 'error'): void {
  const batch: LogEntry[] = []
  for (let i = 0; i < count; i++) {
    const line = level === 'warn' ? WARN : level === 'error' ? ERROR : LINES[(logId + i) % LINES.length]
    batch.push({ id: ++logId, ts: Date.now(), ...line })
  }
  logs.push(...batch)
  logListeners.forEach((cb) => cb(batch))
}
pushLogs(12)
let stream: ReturnType<typeof setInterval> | null = null

// ——— Theme: the page follows prefers-color-scheme only, so the lab rewrites those media rules ———

/** The lab panel's switch stands for the operating system; the app's own «Тема» setting overrides it, as in the real app. */
let theme: LabTheme = 'system'
let appTheme: LabTheme = 'system'
const effectiveTheme = (): LabTheme => (appTheme === 'system' ? theme : appTheme)
/* The CSS rules are only half the story: the app also asks `prefers-color-scheme` through
   matchMedia, which the lab cannot rewrite. Keep the two in step — a stub for the scheme
   queries answers with the simulated theme and wakes its listeners when the theme changes. */
const nativeMatchMedia = window.matchMedia.bind(window)
const schemeQueries = new Map<string, { listeners: Set<() => void>, mql: MediaQueryList }>()
const simulatedDark = (): boolean => {
  const shown = effectiveTheme()
  return shown === 'system'
    ? nativeMatchMedia('(prefers-color-scheme: dark)').matches
    : shown === 'dark'
}
function schemeMql(query: string): MediaQueryList {
  const cached = schemeQueries.get(query)
  if (cached) return cached.mql
  const listeners = new Set<() => void>()
  // While the simulated switch stands on «system», the real OS still owns the scheme:
  // forward its own change event to the stub's listeners.
  nativeMatchMedia(query).addEventListener('change', () => {
    for (const cb of [...listeners]) cb()
  })
  const mql = {
    media: query,
    get matches() {
      return query.includes('light') ? !simulatedDark() : simulatedDark()
    },
    onchange: null,
    addEventListener: (type: string, cb: (() => void) | null) => {
      if (type === 'change' && cb) listeners.add(cb)
    },
    removeEventListener: (type: string, cb: (() => void) | null) => {
      if (type === 'change' && cb) listeners.delete(cb)
    },
    addListener: (cb: (() => void) | null) => {
      if (cb) listeners.add(cb)
    },
    removeListener: (cb: (() => void) | null) => {
      if (cb) listeners.delete(cb)
    },
    dispatchEvent: () => true
  } as unknown as MediaQueryList
  schemeQueries.set(query, { listeners, mql })
  return mql
}
window.matchMedia = ((query: string): MediaQueryList =>
  query.includes('prefers-color-scheme') ? schemeMql(query) : nativeMatchMedia(query)) as typeof window.matchMedia
/** A new simulated scheme: every stub tells its listeners, so the app re-reads its tokens. */
function notifyScheme(): void {
  for (const { listeners } of schemeQueries.values()) for (const cb of [...listeners]) cb()
}
const original = new WeakMap<CSSMediaRule, string>()
function applyTheme(): void {
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList
    try {
      rules = sheet.cssRules
    } catch {
      continue
    }
    for (const rule of Array.from(rules)) {
      if (!(rule instanceof CSSMediaRule)) continue
      const text = original.get(rule) ?? rule.media.mediaText
      if (!text.includes('prefers-color-scheme')) continue
      original.set(rule, text)
      const forDark = text.includes('dark')
      const shown = effectiveTheme()
      rule.media.mediaText = shown === 'system' ? text : (shown === 'dark') === forDark ? 'all' : 'not all'
    }
  }
  notifyScheme()
}
// Vite adds and replaces style elements as modules load and change.
new MutationObserver(() => effectiveTheme() !== 'system' && applyTheme()).observe(document.head, { childList: true, subtree: true, characterData: true })

// ——— Master key devices ———

const DEVICE_POOL: Omit<KeyDevice, 'id' | 'current'>[] = [
  { name: platform === 'win' ? 'Windows-ПК' : platform === 'linux' ? 'artix' : 'MacBook Ивана', platform: platform === 'win' ? 'windows' : platform === 'linux' ? 'linux' : 'macos', version: BUILD, createdAt: 9, lastSeen: 240 },
  { name: 'Pixel 8', platform: 'android', version: '', createdAt: 30, lastSeen: 3 * 3600 },
  { name: 'iPhone', platform: 'ios', version: '1.2.0', createdAt: 60, lastSeen: null },
  { name: 'Рабочий ноутбук с очень длинным именем устройства', platform: 'windows', version: '0.6.2', createdAt: 120, lastSeen: 86400 * 20 },
  { name: 'Сервер дома', platform: 'linux', version: '0.7.0', createdAt: 200, lastSeen: 60 },
  { name: 'iPad', platform: 'ios', version: '1.1.0', createdAt: 300, lastSeen: 86400 * 2 }
]

// ——— Notifications ———

// The page starts as the application does: with the beta notice, shown while there is a «Профиль».
let notices: AppNotice[] = [BETA_NOTICE]
let noticeSerial = 0
/** What MA7 has said since the last look; `refreshNotices` brings it over. */
let onServer: LabNotice[] = []
const shownNotices = (): AppNotice[] => notices.filter((n) => n.id !== BETA_NOTICE.id || hasProfile())
const setNotices = (next: AppNotice[]): void => {
  notices = next
  noticeListeners.forEach((cb) => cb(shownNotices()))
}
const NOTICES: Record<LabNotice, Omit<AppNotice, 'id' | 'at'>> = {
  ending: {
    tone: 'warn',
    priority: 'high',
    title: 'Подписка заканчивается через 2 дня',
    text: 'Оплатите заранее, чтобы VPN не отключился.',
    action: { label: 'Оплатить', view: 'profile' },
    dismissible: true
  },
  overdue: {
    tone: 'error',
    priority: 'high',
    title: 'Подписка просрочена',
    text: 'Баланса не хватило на продление. Уведомление уйдёт само, когда оплата пройдёт.',
    action: { label: 'Оплатить', view: 'profile' },
    dismissible: false
  },
  paid: { tone: 'success', priority: 'low', title: 'Оплата подтверждена', text: 'Подписка продлена до 28 октября.', dismissible: true },
  // As MA7 sends it (rejectPayment in api/src/services/telegram.service.ts)
  rejected: {
    tone: 'error',
    priority: 'high',
    title: 'Оплата не подтверждена',
    text: 'Администратор не нашёл перевод. Если вы оплатили, напишите в Telegram-бот MA7.',
    action: { label: 'Профиль', view: 'profile' },
    dismissible: true
  },
  announce: {
    tone: 'info',
    priority: 'normal',
    title: 'Технические работы',
    text: 'Сегодня с 02:00 до 03:00 МСК сервер «Германия» будет недоступен. Остальные работают как обычно.',
    dismissible: true
  },
  device: {
    tone: 'info',
    priority: 'low',
    title: 'Новое устройство',
    text: 'К ключу «Семья» подключился iPhone.',
    action: { label: 'Открыть ключ', view: 'key' },
    dismissible: true
  },
  unbound: {
    tone: 'warn',
    priority: 'normal',
    title: 'Лимит устройств уменьшен',
    text: 'От ключа «Семья» отвязаны iPad и Pixel 8.',
    action: { label: 'Открыть ключ', view: 'key' },
    dismissible: true
  }
}

// ——— The admin ———

/** How long the admin takes to answer «Подтвердить» or a top-up request, at speed ×1. */
const ADMIN_MS = 6000

/** The admin's answers that are due (LabConfig.paidAnswer, topupAnswer), applied to the account. */
function answerAdmin(): void {
  const c = cfg()
  const now = Date.now()
  const paid = c.paidAnswer
  const topup = c.topupAnswer
  if (paid && paid.at <= now) {
    delete c.paidAnswer
    // Taken off «Проверка оплаты» in the panel meanwhile: nothing left to answer.
    if (c.profileStatus === 'processing') {
      if (paid.answer === 'approve') {
        // As approvePayment does it for an account that has a period: the money on the balance, status 1, the end
        // date where it was — the scheduler renews from the balance when the period ends. One already over is renewed
        // by the scheduler's next round, at once here: a month from the end, or from today if it is long past.
        const amount = c.monthly
        c.profileStatus = 'active'
        c.balance = Math.round((c.balance + amount) * 100) / 100
        if (c.profileDays < 0) {
          c.profileDays = c.profileDays < -30 ? 30 : c.profileDays + 30
          c.balance = Math.round((c.balance - amount) * 100) / 100
        }
        setNotices([
          ...notices,
          { ...NOTICES.paid, text: `На баланс зачислено ${amount} ₽ — с него продлится подписка.`, id: `lab-${++noticeSerial}`, at: Date.now() }
        ])
      } else {
        // As rejectPayment: the status back to what it was before the request, and the payment_rejected notice.
        c.profileStatus = paid.before
        setNotices([...notices, { ...NOTICES.rejected, id: `lab-${++noticeSerial}`, at: Date.now() }])
      }
    }
  }
  if (topup && topup.at <= now) {
    // Only the money comes, as approve_topup_ does — the account stays active.
    delete c.topupAnswer
    c.balance = Math.round((c.balance + topup.amount) * 100) / 100
  }
  if (paid !== c.paidAnswer || topup !== c.topupAnswer) tellLab()
}

/** A timer for the next answer due; on load too, for one asked before a reload. */
function awaitAdmin(): void {
  const c = cfg()
  for (const due of [c.paidAnswer, c.topupAnswer]) if (due) window.setTimeout(answerAdmin, Math.max(0, due.at - Date.now()))
}

// ——— «Настройки → Конфигурация» ———

/**
 * The settings file the lab plays: the application's own keys, so the editor reads like the real one. A set
 * saved beside it is a copy of the file at that moment; «Экспорт» writes the whole thing, as main does.
 */
const configBasics = (): Record<string, unknown> => ({
  ...UI_DEFAULTS,
  notificationsAsked: true,
  diagnostics: false,
  interfaceModeChosen: false,
  lastTunnelId: null,
  dismissedNotices: [],
  notifiedNotices: [],
  notifiedUpdate: null
})
/** «Длинный файл» in the panel: forty rules, so the editor's own scroll has where to go. */
const configLong = (): Record<string, unknown> => ({
  ...configBasics(),
  routing: {
    ...UI_DEFAULTS.routing,
    mode: 'rules',
    rules: Array.from({ length: 40 }, (_, i) => ({
      name: `Правило ${i + 1}`,
      action: i % 3 === 0 ? 'block' : i % 3 === 1 ? 'proxy' : 'direct',
      lines: [`example${i + 1}.com`],
      enabled: i % 4 !== 0
    }))
  }
})
const CONFIG_DAY = 86_400_000
/** The set the application installs itself, then eight a person keeps: a long name to cut, empty lists, rules of every kind. */
const CONFIG_NAMES = [
  'Россия',
  'Домашний',
  'Работа',
  'Поездки',
  'Домашний — ноутбук, роутер и телевизор на даче',
  'Гостевая сеть',
  'Учёба',
  'Без блокировок',
  'Старый телефон'
]
/** Days ago each was saved, in the order above. */
const CONFIG_SAVED_DAYS = [0, 2, 9, 41, 6, 120, 15, 300, 33]
let configSettings: Record<string, unknown> = cfg().configLong ? configLong() : configBasics()
/** The sets differ in their rules — the page's editor shows exactly that part of the file. */
const configSetRouting = [
  builtinSets()[0].routing,
  { ...UI_DEFAULTS.routing, mode: 'simple' as const, simple: { kind: 'except' as const, sites: ['ozon.ru', 'wildberries.ru'] } },
  {
    ...UI_DEFAULTS.routing,
    mode: 'rules' as const,
    rules: [{ name: 'Работа', action: 'proxy' as const, lines: ['example.com', 'intranet.example.com'], enabled: true }]
  },
  { ...UI_DEFAULTS.routing, mode: 'simple' as const, simple: { kind: 'only' as const, sites: ['gosuslugi.ru', 'mos.ru'] } },
  {
    ...UI_DEFAULTS.routing,
    mode: 'lists' as const,
    through: { sites: ['youtube.com', 'discord.com'], apps: [] },
    bypass: { sites: ['ozon.ru', 'wildberries.ru'], apps: [] },
    block: { sites: ['ads.example.net', 'tracker.example.org'] }
  },
  {
    ...UI_DEFAULTS.routing,
    mode: 'lists' as const,
    through: { sites: [], apps: [] },
    bypass: { sites: [], apps: [] },
    block: { sites: [] }
  },
  {
    ...UI_DEFAULTS.routing,
    mode: 'rules' as const,
    rules: [
      { name: 'Учёба', action: 'proxy' as const, lines: ['coursera.org', 'stepik.org'], enabled: true },
      { name: 'Почта', action: 'direct' as const, lines: ['mail.example.com'], enabled: true }
    ]
  },
  { ...UI_DEFAULTS.routing, mode: 'simple' as const, simple: { kind: 'except' as const, sites: ['speedtest.net'] } },
  { ...UI_DEFAULTS.routing, mode: 'simple' as const, simple: { kind: 'only' as const, sites: ['telegram.org'] } }
]
let configSets: { name: string; savedAt: number; settings: Record<string, unknown> }[] = Array.from(
  { length: Math.max(0, Math.min(CONFIG_NAMES.length, cfg().configProfiles)) },
  (_, i) => ({
    name: CONFIG_NAMES[i],
    savedAt: Date.now() - CONFIG_SAVED_DAYS[i] * CONFIG_DAY,
    settings: { ...configBasics(), routing: configSetRouting[i] }
  })
)
/** As profiles.json keeps it: the set the settings were last taken from, null after a hand edit. */
let configActive: string | null = configSets.length > 1 ? configSets[1].name : (configSets[0]?.name ?? null)

/** Where a broken text stopped, as a person counts — the same reading the main process gives it. */
function jsonPosition(text: string, message: string): { line: number; column: number } {
  const explicit = /line (\d+) column (\d+)/i.exec(message)
  if (explicit) return { line: Number(explicit[1]), column: Number(explicit[2]) }
  const offset = /position (\d+)/i.exec(message)
  if (!offset) return { line: 1, column: 1 }
  const stop = Math.max(0, Math.min(text.length, Number(offset[1])))
  let line = 1
  let column = 1
  for (let i = 0; i < stop; i++) {
    if (text[i] === '\n') {
      line += 1
      column = 1
    } else column += 1
  }
  return { line, column }
}

// ——— The bridge ———

// Asked already: the first-entry question is a one-off, and it must not cover the lab on every load.
let ui: UiSettings = { ...UI_DEFAULTS, notificationsAsked: true }
let autoStart = false
let macServiceRemoved = false
const progressListeners = new Set<(e: SetupProgress) => void>()
const failedListeners = new Set<(e: SetupFailure) => void>()
const NOTES = ['Лаборатория интерфейса', 'Состояния можно переключать с панели справа']
const TOTAL = 118_000_000

/** From where a pause left it; «Пауза» stops it at the next step. */
async function download(from = 0): Promise<void> {
  for (let received = from; received < TOTAL; received += TOTAL / 20) {
    setUpdateState({ kind: 'downloading', version: NEXT, notes: NOTES, received, total: TOTAL })
    await wait(120)
    if (update.kind !== 'downloading') return
  }
  setUpdateState({ kind: 'ready', version: NEXT, notes: NOTES })
}

function showUpdated(): void {
  updatedListeners.forEach((cb) => cb(globals.__APP_VERSION__))
}

const api: AwgApi = {
  getState: async () => state,
  onState: (cb) => {
    stateListeners.add(cb)
    return () => stateListeners.delete(cb)
  },
  onReveal: (cb) => {
    revealListeners.add(cb)
    return () => revealListeners.delete(cb)
  },
  testNotification: async () => true,
  firstRunNotification: async () => true,
  previewLink: async (link) => {
    await wait(150)
    const text = link.trim()
    if (/^sen:\/\//i.test(text)) return { ok: true, master: { name: 'Офис', address: '192.0.2.50:40123', tls: text.includes('tls') } }
    if (!/^vpn:\/\//i.test(text)) return { ok: false, error: says('LNK-01', 'Это не ключ: нужна ссылка vpn:// или sen://') }
    if (cfg().importLink === 'error') return { ok: false, error: importError() }
    return { ok: true, tunnel: server('Новый сервер', '192.0.2.77:51820') }
  },
  importLink: async (link, name) => {
    await wait(900)
    const text = link.trim()
    if (cfg().importLink === 'error') return { ok: false, error: importError() }
    if (/^sen:\/\//i.test(text)) {
      const login = /#(ma7_[\w.]+)/.exec(text)?.[1]
      // A link of an account the lab already has stands for the same master key pasted again — a fresh one from the
      // bot, with the access token: as in SenManager, the login with the token wins, and no second key appears.
      const same = login && state.subscriptions.find((s) => s.login && accountName(s.login) === accountName(login))
      if (login && same) {
        if (same.login === login || !hasAccessToken(login)) return { ok: false, error: says('KEY-14', 'Этот мастер-ключ уже добавлен') }
        const name = accountName(login)
        setState({
          subscriptions: state.subscriptions.map((s) => (s.login && accountName(s.login) === name ? { ...s, login } : s)),
          accounts: [...state.accounts.filter((l) => accountName(l) !== name), login]
        })
        return { ok: true, tunnel: state.tunnels.find((t) => t.source?.subId === same.id) as Tunnel }
      }
      if (state.subscriptions.some((s) => s.id === 'office')) return { ok: false, error: says('KEY-14', 'Этот мастер-ключ уже добавлен') }
      const added = [server('Офис', '192.0.2.50:47619', { subId: 'office', serverId: 0 }), server('Офис · резерв', '192.0.2.51:443', { subId: 'office', serverId: 1 })]
      // One profile, as SenManager keeps: a key of another account takes the previous profile's place — the
      // previous one leaves («Выйти» without asking), and keys of the same account take the fresh login.
      const name = login ? accountName(login) : ''
      setState({
        tunnels: [...state.tunnels, ...added],
        states: { ...state.states, ...Object.fromEntries(added.map((t) => [t.id, { id: t.id, status: 'down' as const }])) },
        subscriptions: [
          ...state.subscriptions.map((s) =>
            !s.login || !name ? s : accountName(s.login) === name ? { ...s, login } : withoutLogin(s)
          ),
          { ...masterKey('office', 'Офис', 'ok', login), plain: !text.includes('tls'), checkedAt: Date.now() }
        ],
        accounts: login ? [login] : state.accounts
      })
      return { ok: true, tunnel: added[0], bindings: { used: Math.min(cfg().deviceCount + 1, cfg().deviceLimit), limit: cfg().deviceLimit } }
    }
    if (!/^vpn:\/\//i.test(text)) return { ok: false, error: says('LNK-01', 'Это не ключ: нужна ссылка vpn:// или sen://') }
    const tunnel = server(name?.trim() || `Сервер ${state.tunnels.length + 1}`, '192.0.2.77:51820')
    setState({ tunnels: [...state.tunnels, tunnel], states: setTunnel(tunnel.id, { id: tunnel.id, status: 'down' }) })
    return { ok: true, tunnel }
  },
  // The conf picker never opens in the lab: the made-up main process answers as if one were picked.
  importConfFile: async () => {
    await wait(700)
    if (cfg().importLink === 'error') return { ok: false, error: importError() }
    const tunnel = server('Из .conf', '192.0.2.9:51820')
    setState({ tunnels: [...state.tunnels, tunnel], states: setTunnel(tunnel.id, { id: tunnel.id, status: 'down' }) })
    return { ok: true, tunnel }
  },
  removeTunnel: async (id) => {
    await wait(300)
    const subId = state.tunnels.find((t) => t.id === id)?.source?.subId
    const gone = new Set(state.tunnels.filter((t) => t.id === id || (subId && t.source?.subId === subId)).map((t) => t.id))
    setState({
      tunnels: state.tunnels.filter((t) => !gone.has(t.id)),
      states: Object.fromEntries(Object.entries(state.states).filter(([k]) => !gone.has(k))),
      activeId: state.activeId && gone.has(state.activeId) ? null : state.activeId,
      subscriptions: subId ? state.subscriptions.filter((s) => s.id !== subId) : state.subscriptions
    })
  },
  refreshSubscription: async (id) => {
    await wait(900)
    if (unbound.has(id)) return revoke(id)
    setState({ subscriptions: state.subscriptions.map((s) => (s.id === id ? { ...s, status: cfg().refresh, checkedAt: cfg().refresh === 'offline' ? s.checkedAt : Date.now() } : s)) })
  },
  peekKey: async () => {
    await wait(500)
    return cfg().devices === 'error' ? null : { used: cfg().deviceCount, limit: cfg().deviceLimit }
  },
  getKeyDevices: async (id) => {
    const c = cfg()
    await wait(c.devices === 'slow' ? 3000 : 400)
    if (unbound.has(id)) {
      revoke(id)
      throw new Error(says('KEY-10', 'Сервер не узнал это устройство'))
    }
    if (c.devices === 'error') throw new Error(says('KEY-01', 'Сервер ключа не отвечает'))
    return labDevices(c)
  },
  getAccountDevices: async () => {
    const c = cfg()
    await wait(c.devices === 'slow' ? 3000 : 400)
    if (c.devices === 'error') throw new Error(says('KEY-01', 'Сервер ключа не отвечает'))
    return labDevices(c)
  },
  // As MA7's unbinddevice: the place frees, the device hears 410 on its next poll.
  unbindAccountDevice: async (_login, deviceId) => {
    await wait(500)
    if (labDevices(cfg()).devices.some((d) => d.id === deviceId && d.current)) throw new Error(says('MA7-12', 'Это устройство отвязывается во вкладке «Ключ»'))
    labGone.add(deviceId)
  },
  removeSubscription: async (id) => {
    await wait(900)
    const gone = new Set(state.tunnels.filter((t) => t.source?.subId === id).map((t) => t.id))
    setState({
      tunnels: state.tunnels.filter((t) => !gone.has(t.id)),
      activeId: state.activeId && gone.has(state.activeId) ? null : state.activeId,
      subscriptions: state.subscriptions.filter((s) => s.id !== id)
    })
  },
  getProfile: async (login) => {
    const c = cfg()
    await wait(c.profile === 'slow' ? 3000 : 500)
    if (c.profile === 'error') throw new Error(says('MA7-01', 'Нет связи с MA7'))
    if (c.profile === 'notfound') throw new Error(says('MA7-05', `MA7 не знает логин ${login}`))
    // A timer of a background tab may run late: the account is as the admin has left it by now.
    answerAdmin()
    return {
      login,
      status: c.profileStatus,
      paidUntil: labPaidUntil(c),
      balance: c.balance,
      monthly: c.monthly,
      keys: c.profileKeys
    }
  },
  getKeyQuotes: async () => {
    const c = cfg()
    await wait(c.keyQuote === 'slow' ? 2500 : 450)
    if (c.keyQuote === 'error') throw new Error(says('MA7-01', 'Нет связи с MA7'))
    // MA7's own refusal (keyquote in ma7amnesia's page.controller.ts), word for word.
    if (c.profileStatus !== 'active') throw new Error('Добавить устройства можно при активной подписке.')
    // Every count from 1 up to the most, as MA7 sends it without a count; the raised price once «Сумма изменилась»
    // has been played.
    const priced = labQuoteMoved ? { ...c, keyPrice: c.keyPrice + 30 } : c
    return { maxKeys: c.maxKeys, quotes: Array.from({ length: c.maxKeys }, (_, i) => labQuote(priced, i + 1)) }
  },
  buyKeys: async (_login, count, amount) => {
    const c = cfg()
    await wait(1100)
    if (c.buyKeys === 'error') throw new Error(says('MA7-01', 'Нет связи с MA7'))
    const quote = labQuote(c, count)
    // «Сумма изменилась»: once — the next press, with the new sum, goes through.
    if (c.buyKeys === 'changed' && !labQuoteMoved) {
      labQuoteMoved = true
      const moved = labQuote({ ...c, keyPrice: c.keyPrice + 30 }, count)
      return { ok: false, quote: moved, error: 'Сумма доплаты изменилась — вот новый расчёт' }
    }
    // Fewer: as setUserKeyCount — not below the devices bound to the key, nothing charged, the limit follows.
    if (count < c.profileKeys) {
      const bound = labDevices(c).devices.length
      if (bound > count) throw new Error(`К мастер-ключу привязано устройств: ${bound}. Сначала отвяжите лишние.`)
      c.paidKeys = Math.max(c.paidKeys, c.profileKeys)
      c.profileKeys = count
      c.monthly = count * c.keyPrice
      c.deviceLimit = count
      tellLab()
      return { ok: true, devices: count, charged: 0, balance: null }
    }
    const price = labQuoteMoved ? labQuote({ ...c, keyPrice: c.keyPrice + 30 }, count) : quote
    if (price.amount > amount + 0.001) return { ok: false, quote: price, error: 'Сумма доплаты изменилась — вот новый расчёт' }
    if (price.balance < price.amount) return { ok: false, quote: price, error: 'На балансе не хватает — вот новый расчёт' }
    labQuoteMoved = false
    // As MA7 does it: the money off the balance, the period paid for `count`, then the keys — and the key server's
    // answer decides whether the devices are there now or on the retry, free.
    c.balance = Math.round((c.balance - price.amount) * 100) / 100
    c.paidKeys = Math.max(c.paidKeys, count)
    if (c.buyKeys === 'node') {
      c.buyKeys = 'ok'
      throw new Error(says('MA7-09', 'Доплата прошла, но сервер ключей не ответил. Повторите чуть позже — второй раз не спишем'))
    }
    c.profileKeys = count
    c.monthly = count * c.keyPrice
    c.deviceLimit = count
    tellLab()
    return { ok: true, devices: count, charged: price.amount, balance: c.balance }
  },
  requestTopup: async (_login, _count, amount) => {
    const c = cfg()
    await wait(800)
    if (c.topup === 'error') throw new Error(says('MA7-01', 'Не удалось отправить заявку. Попробуйте позже'))
    if (c.topup !== 'approve') return
    c.topupAnswer = { amount, at: Date.now() + ADMIN_MS / (c.speed || 1) }
    tellLab()
    awaitAdmin()
  },
  logoutProfile: async (login) => {
    await wait(400)
    setState({
      accounts: state.accounts.filter((l) => l !== login),
      subscriptions: state.subscriptions.map((s) => {
        if (s.login !== login) return s
        const { login: _gone, ...rest } = s
        return rest
      })
    })
  },
  applyPromo: async () => {
    const c = cfg()
    await wait(700)
    if (c.promo === 'error') throw new Error(says('MA7-01', 'Нет связи с MA7'))
    if (c.promo === 'invalid') return { ok: false, error: 'Промокод не найден.' }
    if (c.promo === 'used') return { ok: false, error: 'Вы уже использовали этот промокод.' }
    return { ok: true, discount: { kind: 'rubles', value: 50, perDevice: false } }
  },
  // Made-up requisites: the real ones come from MA7, never from the application.
  getNotices: async () => shownNotices(),
  onNotices: (cb) => {
    noticeListeners.add(cb)
    return () => noticeListeners.delete(cb)
  },
  dismissNotice: async (id) => setNotices(notices.filter((n) => n.id !== id)),
  refreshNotices: async () => {
    await new Promise((r) => setTimeout(r, 900))
    const fresh = onServer
    onServer = []
    if (fresh.length) setNotices([...notices, ...fresh.map((kind) => ({ ...NOTICES[kind], id: `lab-${++noticeSerial}`, at: Date.now() }))])
  },
  getPaymentDetails: async () => {
    const c = cfg()
    await wait(c.payment === 'slow' ? 3000 : 400)
    if (c.payment === 'error') throw new Error(says('MA7-01', 'Нет связи с MA7'))
    // As MA7 gives them (api/src/config/payment.ts): no recipient
    return { bank: 'Т-Банк', phone: '+79160252588' }
  },
  prepareReport: async (_login, message, options) => {
    await wait(300)
    // As main/report.ts puts it together: the server by name and address without the port, the journal of the
    // last half hour, the device only when asked.
    const tunnel = options.tunnelId ? state.tunnels.find((t) => t.id === options.tunnelId) : undefined
    const recent = options.withLogs ? logs.filter((e) => e.ts >= Date.now() - 30 * 60_000) : []
    const journal = recent.map((e) => `${new Date(e.ts).toLocaleTimeString('ru-RU')} [${e.level}] ${e.message}`).join('\n')
    return {
      id: `lab-report-${Date.now()}`,
      message,
      server: tunnel ? `${tunnel.name} (${tunnel.endpoint.replace(/:\d+$/, '')})` : null,
      appVersion: 'beta-0.7.6-mac',
      // As main/systemInfo.ts formats it (formatDevice).
      systemInfo: options.withDevice
        ? [
            'Система: macOS 15.6.1',
            'Ядро: 24.6.0',
            'Архитектура: arm64',
            'Процессор: Apple M2, 8 ядер',
            'Память: 16 ГБ, свободно 5,3 ГБ',
            'Загрузка процессора: в среднем 23% за 30 мин, за последнюю минуту 41%',
            'Диск: свободно 245,4 ГБ из 494,4 ГБ',
            'Система работает: 3 д 4 ч',
            'Язык и часовой пояс: ru, Europe/Moscow',
            'Экран: 1512×982 ×2',
            'Движок: amneziawg-go v3.1.20260828 — bundled',
            'Electron 44.4.3 · Chromium 144.0.7000.1 · Node 24.1.0'
          ].join('\n')
        : null,
      logs: journal || null,
      logEntries: recent.length
    }
  },
  sendReport: async () => {
    await wait(700)
  },
  confirmPayment: async () => {
    const c = cfg()
    await wait(800)
    if (c.paid === 'error') throw new Error(says('MA7-01', 'Не удалось отправить заявку. Попробуйте позже'))
    // As MA7 would: the account waits for the admin (markPaymentPending, status 2).
    const before = c.profileStatus
    c.profileStatus = 'processing'
    // The admin's answer, a little later: the payment dialog and the card see it when they next ask for the account.
    if (c.paid === 'approve' || c.paid === 'reject') c.paidAnswer = { answer: c.paid, before, at: Date.now() + ADMIN_MS / (c.speed || 1) }
    else delete c.paidAnswer
    tellLab()
    awaitAdmin()
  },
  connect: async (id) => {
    const previous = state.activeId
    setState({ busy: true, switching: previous !== null && previous !== id, activeId: id, states: setTunnel(id, { id, status: 'connecting' }) })
    await wait(1200)
    const c = cfg()
    const done = { busy: false, switching: false, needsCleanup: false }
    switch (c.connect) {
      case 'ok':
        state = { ...state, states: othersDown(id) }
        setState({ ...done, degraded: null, states: setTunnel(id, upOrDead(id)), subscriptions: state.subscriptions.map((s) => ({ ...s, pendingRev: false })) })
        pushLogs(2)
        return
      case 'error':
        pushLogs(1, 'error')
        setState({ ...done, activeId: null, states: setTunnel(id, { id, status: 'error', error: connectError() }, othersDown(null)) })
        return
      case 'cancel':
        setState({ ...done, activeId: previous, states: setTunnel(id, { id, status: 'down' }) })
        return
      case 'throw':
        setState({ ...done, activeId: previous, states: setTunnel(id, { id, status: 'down' }) })
        throw new Error(`Error invoking remote method 'tunnel:connect': Error: ${connectError()}`)
    }
  },
  disconnect: async (id) => {
    setState({ busy: true })
    await wait(700)
    setState({ busy: false, activeId: null, degraded: null, states: setTunnel(id, { id, status: 'down' }) })
  },
  reconnect: async () => {
    const id = state.activeId
    if (!id) return
    setState({ busy: true, states: setTunnel(id, { id, status: 'connecting' }) })
    await wait(1200)
    setState({ busy: false, degraded: null, states: setTunnel(id, upOrDead(id)), subscriptions: state.subscriptions.map((s) => ({ ...s, pendingRev: false })) })
  },
  copyEndpoint: async () => undefined,
  ping: async () => {
    const answer = cfg().ping
    await wait(answer === 'slow' ? 1500 : 600)
    return answer === 'fast' ? 38 : answer === 'slow' ? 412 : null
  },
  getAppOptions: async () => {
    const c = cfg()
    return { supported: c.optionsSupported, canUninstall: c.canUninstall, autoStart, canRunInBackground: c.canRunInBackground, canSplitTunnel: true, canRouteByApp: platform === 'linux' }
  },
  setAutoStart: async (on) => {
    await wait(400)
    if (cfg().autoStart === 'ok') autoStart = on
    return autoStart
  },
  uninstall: async () => {
    const c = cfg()
    await wait(1200)
    if (c.uninstall === 'cancelled') return 'cancelled'
    for (let step = 0; step < 3; step++) {
      progressListeners.forEach((cb) => cb({ step, state: 'active' }))
      await wait(1100)
      if (c.uninstall === 'failed' && step === 1) {
        failedListeners.forEach((cb) => cb({ step, message: 'Не удалось удалить службу: доступ запрещён' }))
        return 'failed'
      }
      progressListeners.forEach((cb) => cb({ step, state: 'done' }))
    }
    return 'done'
  },
  onUninstallProgress: (cb) => {
    progressListeners.add(cb)
    return () => progressListeners.delete(cb)
  },
  onUninstallFailed: (cb) => {
    failedListeners.add(cb)
    return () => failedListeners.delete(cb)
  },
  // The application would close: here it starts over.
  finishUninstall: async () => location.reload(),
  getMacService: async () => {
    const kind = cfg().macService
    if (kind === 'none') return null
    if (macServiceRemoved) return { installed: false }
    if (kind === 'silent') return { installed: true }
    return { installed: true, version: kind === 'current' ? BUILD : '0.6.9', current: kind === 'current' }
  },
  removeMacService: async () => {
    if (state.activeId) throw new Error(says('TUN-03', 'Сначала отключите VPN'))
    await wait(1000)
    const result = cfg().macServiceRemove
    if (result === 'error') throw new Error(says('INS-12', 'launchctl bootout завершился с ошибкой 5'))
    if (result === 'done') macServiceRemoved = true
    return result
  },
  cleanup: async () => {
    setState({ busy: true })
    await wait(800)
    setState({ busy: false, needsCleanup: false })
  },
  setDiagnostics: async (enabled) => setState({ diagnostics: enabled }),
  getAbout: async () => ({ app: `dev-${globals.__APP_VERSION__}-${platform}`, engine: 'amneziawg-go v3.1 (лаборатория)' }),
  getPywal: async () => ({
    background: '#0f1a24',
    foreground: '#d6e2ee',
    colors: ['#0f1a24', '#c4586b', '#5fae8a', '#d9b45f', '#5a8fd6', '#a371d1', '#4fb3c4', '#d6e2ee', '#506070', '#e07a8c', '#7fcfa8', '#f0cc7a', '#7aaaf0', '#bf92ee', '#74cddb', '#ffffff']
  }),
  // The settings file is one file, as main keeps it: the routing the window reads is the `routing` the config
  // service writes, so a set applied in «Конфигурация» is what the next read brings back.
  getUiSettings: async () => ({ ...ui, routing: (configSettings.routing as UiSettings['routing'] | undefined) ?? ui.routing }),
  // «Настройки → Конфигурация»: the settings file in memory, the sets beside it, and a refusal the panel can ask for.
  // The set the rules in force came from, as the real main process keeps it: none while the sets are empty.
  configActive: async () => (configSets.length ? configActive : null),
  configState: async () => ({
    json: JSON.stringify(configSettings, null, 2),
    profiles: configSets.map(({ name, savedAt, settings }) => ({ name, savedAt, json: JSON.stringify(settings.routing ?? {}, null, 2) })),
    active: configActive
  }),
  applyConfigJson: async (json) => {
    await wait(500)
    if (cfg().configApply === 'error') return { ok: false, error: 'Не удалось разобрать JSON — проверьте запятые и кавычки', line: 4, column: 3 }
    try {
      const parsed: unknown = JSON.parse(json)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: 'Настройки должны быть объектом JSON' }
      configSettings = parsed as Record<string, unknown>
      configActive = null
      tellLab()
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { ok: false, error: 'Не удалось разобрать JSON — проверьте запятые и кавычки', ...jsonPosition(json, message) }
    }
  },
  exportConfig: async () => {
    await wait(600)
    if (cfg().configExport === 'cancel') return { ok: false, canceled: true }
    // Long on purpose: the status line cuts it, the title keeps it whole.
    return { ok: true, path: '/Users/ivan/Documents/Резервные копии SenAWG/senawg-config-2026-11-22.json' }
  },
  importConfig: async () => {
    await wait(700)
    // A file from another computer: its settings come in and no set is behind them any more.
    configSettings = { ...configSettings, recheckSec: 300, dnsCustom: ['9.9.9.9'] }
    configActive = null
    tellLab()
    return { ok: true }
  },
  configLoadFile: async () => {
    await wait(500)
    const how = cfg().configLoadFile
    if (how === 'cancel') return { ok: false, canceled: true }
    if (how === 'error') return { ok: false, error: 'Не удалось разобрать JSON — проверьте запятые и кавычки', line: 4, column: 3 }
    // A file from another computer: its rules alone, as «Продвинутый» shows them — nothing is applied.
    return {
      ok: true,
      text: JSON.stringify(
        {
          ...(configSettings.routing as Record<string, unknown>),
          mode: 'lists',
          through: { sites: ['youtube.com', 'discord.com'], apps: [] },
          bypass: { sites: ['ozon.ru'], apps: [] },
          block: { sites: [] }
        },
        null,
        2
      )
    }
  },
  saveConfigProfile: async (name) => {
    await wait(400)
    const clean = name.trim()
    if (!clean) return { ok: false, error: 'Введите имя набора' }
    if (clean.length > 40) return { ok: false, error: 'Имя набора длиннее 40 символов' }
    if (configSets.some((set) => set.name === clean)) return { ok: false, error: 'Набор с таким именем уже есть' }
    configSets = [...configSets, { name: clean, savedAt: Date.now(), settings: { ...configSettings } }]
    configActive = clean
    tellLab()
    return { ok: true }
  },
  applyConfigProfile: async (name) => {
    await wait(500)
    const set = configSets.find((item) => item.name === name.trim())
    if (!set) return { ok: false, error: 'Набора с таким именем нет' }
    configSettings = { ...set.settings }
    configActive = set.name
    tellLab()
    return { ok: true }
  },
  // «По умолчанию»: the rules stay as they are, only the set behind them goes — the pointer moves, nothing else.
  configProfileClear: async () => {
    await wait(250)
    configActive = null
    tellLab()
    return { ok: true }
  },
  // A new set written in the editor: its text is named, becomes the rules in force, and is kept as the set it came
  // from. The refusals are the main process's, word for word.
  configProfileCreate: async (name, json) => {
    await wait(450)
    const clean = name.trim()
    if (!clean) return { ok: false, error: 'Введите имя набора' }
    if (clean.length > 40) return { ok: false, error: 'Имя набора длиннее 40 символов' }
    if (configSets.some((item) => item.name === clean)) return { ok: false, error: 'Набор с таким именем уже есть' }
    let routing: unknown
    try {
      routing = JSON.parse(json)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { ok: false, error: 'Не удалось разобрать JSON — проверьте запятые и кавычки', ...jsonPosition(json, message) }
    }
    if (!routing || typeof routing !== 'object' || Array.isArray(routing)) {
      return { ok: false, error: 'Правила маршрутизации должны быть объектом JSON' }
    }
    configSettings = { ...configSettings, routing }
    configSets = [...configSets, { name: clean, savedAt: Date.now(), settings: { ...configSettings } }]
    configActive = clean
    tellLab()
    return { ok: true }
  },
  // «Сохранить» in a set's editor: the set's rules are replaced, the name may change with them, and the set becomes
  // the one in force. A broken text is named by line and column, as the main process names it.
  configProfileSet: async (from, to, json) => {
    await wait(450)
    const clean = to.trim()
    if (!clean) return { ok: false, error: 'Введите имя набора' }
    if (clean.length > 40) return { ok: false, error: 'Имя набора длиннее 40 символов' }
    const at = configSets.findIndex((item) => item.name === from.trim())
    if (at < 0) return { ok: false, error: 'Набора с таким именем нет' }
    if (clean !== configSets[at].name && configSets.some((item) => item.name === clean)) {
      return { ok: false, error: 'Набор с таким именем уже есть' }
    }
    let routing: unknown
    try {
      routing = JSON.parse(json)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { ok: false, error: 'Не удалось разобрать JSON — проверьте запятые и кавычки', ...jsonPosition(json, message) }
    }
    if (!routing || typeof routing !== 'object' || Array.isArray(routing)) {
      return { ok: false, error: 'Правила маршрутизации должны быть объектом JSON' }
    }
    configSettings = { ...configSettings, routing }
    configSets = configSets.map((item, i) => (i === at ? { name: clean, savedAt: Date.now(), settings: { ...item.settings, routing } } : item))
    configActive = clean
    tellLab()
    return { ok: true }
  },
  renameConfigProfile: async (from, to) => {
    await wait(300)
    const clean = to.trim()
    if (!clean) return { ok: false, error: 'Введите имя набора' }
    if (!configSets.some((item) => item.name === from)) return { ok: false, error: 'Набора с таким именем нет' }
    if (clean !== from && configSets.some((item) => item.name === clean)) return { ok: false, error: 'Набор с таким именем уже есть' }
    configSets = configSets.map((item) => (item.name === from ? { ...item, name: clean } : item))
    if (configActive === from) configActive = clean
    tellLab()
    return { ok: true }
  },
  deleteConfigProfile: async (name) => {
    await wait(300)
    if (!configSets.some((item) => item.name === name)) return { ok: false, error: 'Набора с таким именем нет' }
    configSets = configSets.filter((item) => item.name !== name)
    if (configActive === name) configActive = null
    tellLab()
    return { ok: true }
  },
  setUiSettings: async (patch) => {
    ui = { ...ui, ...patch }
    // A `routing` written from the window is written into the same file the config service reads.
    if (patch.routing) configSettings = { ...configSettings, routing: patch.routing }
    if (patch.theme && patch.theme !== appTheme) {
      appTheme = patch.theme
      applyTheme()
    }
    return ui
  },
  getLogs: async () => logs,
  clearLogs: async () => void logs.splice(0),
  copyLogs: async () => undefined,
  onLogs: (cb) => {
    logListeners.add(cb)
    return () => logListeners.delete(cb)
  },
  update: {
    getUpdate: async () => update,
    onUpdate: (cb) => {
      updateListeners.add(cb)
      return () => updateListeners.delete(cb)
    },
    async checkForUpdate() {
      setUpdateState({ kind: 'checking' })
      await wait(1200)
      const found = cfg().updateCheck
      if (found === 'latest') return setUpdateState({ kind: 'idle', checkedAt: Date.now() })
      if (found === 'network') return setUpdateState({ kind: 'failed', reason: 'network', message: 'Нет связи с сервером обновлений' })
      if (ui.autoUpdate) return download()
      setUpdateState({ kind: 'available', version: NEXT, notes: NOTES, total: TOTAL })
    },
    async downloadUpdate() {
      if (update.kind === 'available') await download()
      else if (update.kind === 'paused') await download(update.received)
    },
    async pauseUpdate() {
      if (update.kind === 'downloading') setUpdateState({ ...update, kind: 'paused' })
    },
    // The application would quit and come back as the new version: here it just becomes it.
    async installUpdate() {
      setUpdateState({ kind: 'installing', version: NEXT })
      await wait(2500)
      globals.__APP_VERSION__ = NEXT
      setUpdateState({ kind: 'idle', checkedAt: Date.now() })
      showUpdated()
    },
    onUpdated: (cb) => {
      updatedListeners.add(cb)
      return () => updatedListeners.delete(cb)
    }
  }
}

// ——— The panel's handle ———

function updateState(kind: LabUpdate): UpdateState {
  switch (kind) {
    case 'idle':
      return { kind: 'idle', checkedAt: Date.now() - 3 * 3_600_000 }
    case 'idle-never':
      return { kind: 'idle', checkedAt: null }
    case 'checking':
      return { kind: 'checking' }
    case 'available':
      return { kind: 'available', version: NEXT, notes: NOTES, total: TOTAL }
    case 'downloading':
      return { kind: 'downloading', version: NEXT, notes: NOTES, received: TOTAL * 0.42, total: TOTAL }
    case 'paused':
      return { kind: 'paused', version: NEXT, notes: NOTES, received: TOTAL * 0.74, total: TOTAL }
    case 'ready':
      return { kind: 'ready', version: NEXT, notes: NOTES }
    case 'ready-declined':
      return { kind: 'ready', version: NEXT, notes: NOTES, message: 'Установка отменена: пароль администратора не введён' }
    case 'installing':
      return { kind: 'installing', version: NEXT }
    case 'failed-network':
      return { kind: 'failed', reason: 'network', message: 'Нет связи с сервером обновлений' }
    case 'failed-installing':
      return { kind: 'failed', reason: 'network', installing: true, message: 'Образ обновления повреждён, он будет скачан заново' }
    case 'failed-revoked':
      return { kind: 'failed', reason: 'revoked', message: 'Эта версия отозвана. Скачайте новую с сайта' }
    case 'unsupported':
      return { kind: 'failed', reason: 'unsupported', message: 'Эта копия собрана не нами — обновления для неё не предлагаются' }
  }
}

const control: LabControl = {
  state: () => state,
  currentId,
  setStatus(status, error) {
    const id = currentId()
    if (!id) return
    if (status === 'down') {
      setState({ busy: false, switching: false, activeId: state.activeId === id ? null : state.activeId, states: setTunnel(id, { id, status }) })
    } else if (status === 'error') {
      setState({ busy: false, switching: false, activeId: null, states: setTunnel(id, { id, status, error: error || connectError() }, othersDown(null)) })
    } else {
      state = { ...state, states: othersDown(id) }
      setState({ activeId: id, states: setTunnel(id, status === 'up' ? upState(id) : { id, status }) })
    }
  },
  patch: (patch) => setState(patch),
  plate(kind) {
    const id = currentId()
    const subId = subOf(id) ?? state.subscriptions[0]?.id
    const key = (status: 'ok' | 'revoked', pendingRev: boolean): Partial<AppState> => ({
      subscriptions: state.subscriptions.map((s) => (s.id === subId ? { ...s, status, pendingRev } : s))
    })
    // One plate at a time: whatever the last one left — the link, the flags, the key's state — goes first.
    setState({
      activeId: null,
      busy: false,
      switching: false,
      needsCleanup: false,
      degraded: null,
      states: Object.fromEntries(state.tunnels.map((t) => [t.id, { id: t.id, status: 'down' as const }])),
      ...key('ok', false)
    })
    if (kind === 'cleanup') setState({ needsCleanup: true })
    if (kind === 'revoked') setState(key('revoked', false))
    if (kind === 'degraded' || kind === 'pendingRev' || kind === 'splitStale') {
      control.setStatus('up')
      if (kind === 'degraded') setState({ degraded: 'Связь с сервером потеряна' })
      if (kind === 'pendingRev') setState(key('ok', true))
    }
    // «Правила маршрутизации изменены» lives in the page's own state: App.tsx hears this event.
    window.dispatchEvent(new CustomEvent('awg-lab-plate', { detail: kind === 'splitStale' }))
  },
  setTraffic(next) {
    traffic = next
    const id = state.activeId
    if (id && state.states[id]?.status === 'up' && !unbound.has(subOf(id) ?? '')) setState({ states: setTunnel(id, upState(id)) })
  },
  setSub(patch) {
    const id = currentId()
    const subId = subOf(id) ?? state.subscriptions[0]?.id
    // «Активен» from the panel: the server knows the device again.
    if (subId && patch.status === 'ok') unbound.delete(subId)
    // A login put on the key or taken off it brings the account or takes it away, as pasting the link would —
    // and a key of another account takes the previous profile's place: one profile on this computer.
    const old = state.subscriptions.find((s) => s.id === subId)?.login
    // A bare login keeps the account's access token, as SenManager resolves it.
    const put = (login: string): string =>
      hasAccessToken(login) ? login : (state.accounts.find((l) => accountName(l) === accountName(login)) ?? login)
    const accounts =
      patch.login === undefined || !subId
        ? state.accounts
        : patch.login === ''
          ? state.accounts.filter((l) => l !== old)
          : [put(patch.login)]
    setState({
      accounts,
      subscriptions: state.subscriptions.map((s) => {
        if (s.id !== subId) return s
        const next = { ...s, ...patch, ...(patch.login ? { login: put(patch.login) } : {}), checkedAt: patch.status === 'offline' ? s.checkedAt : Date.now() }
        // An empty login takes it away, as a link without «#ma7_…» would.
        if (next.login === '') delete next.login
        return next
      })
    })
  },
  unbind,
  setUpdate: (kind) => setUpdateState(updateState(kind)),
  showUpdated,
  pushNotice: (kind) => setNotices([...notices, { ...NOTICES[kind], id: `lab-${++noticeSerial}`, at: Date.now() }]),
  clearNotices: () => setNotices([]),
  serverNotice: (kind) => void onServer.push(kind),
  addLogs: pushLogs,
  logError,
  routeConfig() {
    // The chip, then the dialog's «Конфигурация» — all as a person does it, and only while
    // the page has painted that far; the page may still be on its first frame.
    const at = Date.now()
    const step = (): void => {
      const dialog = document.querySelector('.scrim-dialog')
      // The configuration page is on screen: the chip and the button have done their work.
      if (dialog && dialog.querySelector('.config-pane')) return
      if (dialog) {
        const open = [...dialog.querySelectorAll<HTMLElement>('.dialog-actions .btn')].find(
          (b) => b.textContent?.trim() === 'Конфигурация'
        )
        open?.click()
      } else {
        document.querySelector<HTMLElement>('.split-chip')?.click()
      }
      if (Date.now() - at < 5000) window.setTimeout(step, 120)
    }
    step()
  },
  streamLogs(on) {
    if (stream) clearInterval(stream)
    stream = on ? setInterval(() => pushLogs(1, Math.random() < 0.1 ? 'warn' : undefined), 700) : null
  },
  setTheme(next) {
    theme = next
    applyTheme()
  },
  onChange(cb) {
    labListeners.add(cb)
    return () => labListeners.delete(cb)
  }
}

window.awg = api
;(window as unknown as { awgLab: LabControl }).awgLab = control
awaitAdmin()
const loaded: LabMessage = { type: 'awg-lab', step: 'loaded' }
if (window.parent !== window) window.parent.postMessage(loaded, location.origin)
