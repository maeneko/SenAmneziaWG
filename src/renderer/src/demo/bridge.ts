/*
 * Browser-only stand-in for the preload bridge (src/preload), loaded by main.tsx in `vite dev` when there is
 * no `window.awg` — so none of this reaches the packaged app. It plays one scenario, picked by the page's
 * query, for the harness in src/renderer/demo/:
 *
 *   ?demo=mac-update   the update on macOS (src/main/update/mac.ts): check, download, «Перезапустить и
 *                      обновить», then the harness closes this page and opens it again with `updated=`.
 *
 *   ?sen=ok|pending|revoked   a server that a sen:// master key keeps up to date, in that state (and a
 *                      `sen://` link previews as a master key); look at it at /index.html?sen=pending.
 *
 * Query: `speed` (0.5, 1, 2), `start=ready` (skip to «готова к установке»), `updated=<version>` (this is the
 * new copy, opened by the update), `failed=1` (the swap failed: the old copy opened, it says nothing).
 */
import type { AppState, AwgApi, LogEntry, UpdateState } from '@shared/types'
import type { ConfigResult } from '@shared/configBundle'
import { UI_DEFAULTS, type UiSettings } from '@shared/uiSettings'

const query = new URLSearchParams(location.search)
const speed = Number(query.get('speed')) || 1
const updated = query.get('updated')
const failed = query.get('failed') === '1'
const current = updated && !failed ? updated : null
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms / speed))

// vite.demo.config.ts leaves __APP_VERSION__ a global for this file to set: the version being played.
declare const __BUILD_VERSION__: string
/** The page reads the version as a global (env.d.ts); here it is written. */
const globals = globalThis as unknown as { __APP_VERSION__: string }
const BUILD = typeof __BUILD_VERSION__ === 'string' ? __BUILD_VERSION__ : '0.0.0'

/** One patch above this build: what the site offers. */
const NEXT = BUILD.replace(/(\d+)(\D*)$/, (_, n: string, rest: string) => `${Number(n) + 1}${rest}`)

/** Tell the harness (the parent page) what is happening; nothing listens when the page is opened alone. */
const tell = (step: string, data: Record<string, unknown> = {}): void => window.parent.postMessage({ type: 'senawg-demo', step, ...data }, '*')

globals.__APP_VERSION__ = current ?? BUILD

// The macOS window: the strip for the traffic lights, whatever the viewer's own system is.
document.documentElement.dataset.platform = 'mac'
// Opened on «Настройки → Приложение», where the update card is. The new copy opens where the old one was.
try {
  if (!updated) {
    localStorage.setItem('awg:view', 'settings')
    localStorage.setItem('awg:settingsTab', 'app')
  }
} catch {
  /* the card is one click away */
}

const tunnel = {
  id: 'nl',
  name: 'Нидерланды',
  endpoint: '185.12.34.56:51820',
  address: '10.8.0.2/32',
  dns: ['1.1.1.1'],
  allowedIps: ['0.0.0.0/0'],
  peerPublicKey: 'demo',
  awg: { jc: 4, jmin: 40, jmax: 70, s1: 0, s2: 0, h1: '1', h2: '2', h3: '3', h4: '4', extra: {} }
}
const since = Date.now() - 12 * 60_000
const stats = { rxBytes: 184_000_000, txBytes: 21_000_000, lastHandshakeSec: 4 }

// The new copy starts with the tunnel down — it went with the old process — and connects again.
const reconnecting = updated !== null && !failed
let state: AppState = {
  tunnels: [tunnel],
  states: { nl: reconnecting ? { id: 'nl', status: 'connecting' } : { id: 'nl', status: 'up', since, stats } },
  activeId: 'nl',
  busy: reconnecting,
  switching: false,
  needsCleanup: false,
  degraded: null,
  diagnostics: false,
  subscriptions: [],
  accounts: []
}
// A master key's server: `?sen=pending` (new settings wait for the next connect) or `revoked` (the server
// no longer knows this device); `ok` is the plain case.
const senMode = query.get('sen')
if (senMode) {
  const senTunnel = { ...tunnel, id: 'sen', name: 'Семья', endpoint: '203.0.113.7:47619', source: { kind: 'sen' as const, subId: 'demo-sub', serverId: 0 } }
  const senTunnel2 = { ...senTunnel, id: 'sen2', name: 'Семья · Германия', endpoint: '198.51.100.9:443', source: { kind: 'sen' as const, subId: 'demo-sub', serverId: 1 } }
  const on = senMode !== 'revoked'
  state = {
    ...state,
    tunnels: [senTunnel, tunnel, senTunnel2],
    states: {
      sen: on ? { id: 'sen', status: 'up', since, stats } : { id: 'sen', status: 'down' },
      nl: { id: 'nl', status: 'down' },
      sen2: { id: 'sen2', status: 'down' }
    },
    activeId: on ? 'sen' : null,
    busy: false,
    subscriptions: [{ id: 'demo-sub', name: 'Семья', status: senMode === 'revoked' ? 'revoked' : 'ok', pendingRev: senMode === 'pending', plain: true, checkedAt: Date.now() }]
  }
}
const stateListeners = new Set<(s: AppState) => void>()
const setState = (next: AppState): void => {
  state = next
  stateListeners.forEach((cb) => cb(state))
}
if (reconnecting) {
  void wait(2400).then(() => setState({ ...state, busy: false, states: { nl: { id: 'nl', status: 'up', since: Date.now(), stats: { rxBytes: 0, txBytes: 0, lastHandshakeSec: 1 } } } }))
}

const NOTES = ['Обновления на macOS', 'Окно после обновления открывается на прежнем месте']
const TOTAL = 118_000_000
let update: UpdateState =
  query.get('start') === 'ready' && !updated
    ? { kind: 'ready', version: NEXT, notes: NOTES }
    : { kind: 'idle', checkedAt: updated ? null : Date.now() - 3 * 3_600_000 }
const updateListeners = new Set<(s: UpdateState) => void>()
const setUpdate = (next: UpdateState): void => {
  update = next
  updateListeners.forEach((cb) => cb(update))
  tell(update.kind, 'version' in update ? { version: update.version } : {})
}

let ui: UiSettings = { ...UI_DEFAULTS, notificationsAsked: true }
const noop = (): (() => void) => () => undefined
const logs: LogEntry[] = []

// ——— «Настройки → Конфигурация» ———

/**
 * The settings file this demo plays: the keys the application keeps, so the editor reads like the real
 * one. The sets beside it are the settings taken at other moments; «Экспорт» writes the whole thing.
 */
const configBasics = (): Record<string, unknown> => ({
  ...UI_DEFAULTS,
  notificationsAsked: true,
  diagnostics: false,
  interfaceModeChosen: false,
  lastTunnelId: 'nl',
  dismissedNotices: ['beta'],
  notifiedNotices: ['beta'],
  notifiedUpdate: null
})
let configSettings: Record<string, unknown> = configBasics()
const day = 86_400_000
let configSets: { name: string; savedAt: number; settings: Record<string, unknown> }[] = [
  { name: 'Домашний', savedAt: Date.now() - 2 * day, settings: { ...configBasics(), recheckSec: 30 } },
  { name: 'Работа', savedAt: Date.now() - 9 * day, settings: { ...configBasics(), recheckSec: 300, navBlurOn: false } },
  { name: 'Поездки', savedAt: Date.now() - 41 * day, settings: { ...configBasics(), dnsCustom: ['9.9.9.9'] } },
  {
    name: 'Домашний — ноутбук, роутер и телевизор на даче',
    savedAt: Date.now() - 6 * day,
    settings: {
      ...configBasics(),
      routing: {
        ...UI_DEFAULTS.routing,
        mode: 'lists',
        through: { sites: ['youtube.com', 'discord.com'], apps: [] },
        bypass: { sites: ['ozon.ru', 'wildberries.ru'], apps: [] },
        block: { sites: ['ads.example.net', 'tracker.example.org'] }
      }
    }
  },
  {
    name: 'Гостевая сеть',
    savedAt: Date.now() - 120 * day,
    settings: {
      ...configBasics(),
      routing: { ...UI_DEFAULTS.routing, mode: 'lists', through: { sites: [], apps: [] }, bypass: { sites: [], apps: [] }, block: { sites: [] } }
    }
  },
  { name: 'Учёба', savedAt: Date.now() - 15 * day, settings: { ...configBasics(), recheckSec: 900, dnsCustom: ['1.1.1.1'] } },
  { name: 'Без блокировок', savedAt: Date.now() - 300 * day, settings: { ...configBasics(), routing: { ...UI_DEFAULTS.routing, mode: 'simple', simple: { kind: 'except', sites: ['speedtest.net'] } } } },
  { name: 'Старый телефон', savedAt: Date.now() - 33 * day, settings: { ...configBasics(), navBlurOn: false, routing: { ...UI_DEFAULTS.routing, mode: 'simple', simple: { kind: 'only', sites: ['telegram.org'] } } } }
]
let configActive: string | null = 'Работа'
const configJson = (): string => JSON.stringify(configSettings, null, 2)

/** Where a broken text stopped, as a person counts: the same wording the main process uses. */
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
/** The demo's own «Применить»: reads like the real one, and names the place when the text does not parse. */
function applyConfigText(json: string): ConfigResult {
  try {
    const parsed: unknown = JSON.parse(json)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: 'Настройки должны быть объектом JSON' }
    configSettings = parsed as Record<string, unknown>
    configActive = null
    return { ok: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, error: 'Не удалось разобрать JSON — проверьте запятые и кавычки', ...jsonPosition(json, message) }
  }
}

const api: AwgApi = {
  getState: async () => state,
  onState: (cb) => {
    stateListeners.add(cb)
    return () => stateListeners.delete(cb)
  },
  onReveal: () => () => undefined,
  testNotification: async () => true,
  firstRunNotification: async () => true,
  previewLink: async (link) =>
    link.trim().startsWith('sen://')
      ? { ok: true, master: { name: 'Семья', address: '203.0.113.7:40123', tls: link.includes('tls') } }
      : { ok: false, error: 'В демо ключи не добавляются' },
  // A sen:// link adds the demo master key with its two servers (once); a vpn:// key is refused.
  importLink: async (link) => {
    if (!link.trim().startsWith('sen://')) return { ok: false, error: 'В демо добавляются только ключи sen://' }
    if (state.subscriptions.length) return { ok: false, error: 'Этот мастер-ключ уже добавлен' }
    await wait(900)
    const base = { ...tunnel, name: 'Семья', endpoint: '203.0.113.7:47619' }
    const first = { ...base, id: 'sen', source: { kind: 'sen' as const, subId: 'demo-sub', serverId: 0 } }
    const second = { ...base, id: 'sen2', name: 'Семья · Германия', endpoint: '198.51.100.9:443', source: { kind: 'sen' as const, subId: 'demo-sub', serverId: 1 } }
    setState({
      ...state,
      tunnels: [...state.tunnels, first, second],
      states: { ...state.states, sen: { id: 'sen', status: 'down' }, sen2: { id: 'sen2', status: 'down' } },
      subscriptions: [{ id: 'demo-sub', name: 'Семья', status: 'ok', pendingRev: false, plain: !link.includes('tls'), checkedAt: Date.now() }]
    })
    return { ok: true, tunnel: first, bindings: { used: 3, limit: 5 } }
  },
  importConfFile: async () => ({ ok: false, error: 'В демо импорт из .conf не показан' }),
  removeTunnel: async () => undefined,
  refreshSubscription: async () => {
    await wait(700)
    setState({ ...state, subscriptions: state.subscriptions.map((x) => ({ ...x, checkedAt: Date.now() })) })
  },
  peekKey: async () => {
    await wait(500)
    return { used: 2, limit: 5 }
  },
  getKeyDevices: async () => {
    await wait(400)
    const sec = Math.floor(Date.now() / 1000)
    return {
      limit: 5,
      devices: [
        { id: 1, name: 'MacBook Ивана', platform: 'macos', version: '0.6.5', createdAt: sec - 86400 * 9, lastSeen: sec - 240, current: true },
        { id: 2, name: 'Windows-ПК', platform: 'windows', version: '0.6.2', createdAt: sec - 86400 * 30, lastSeen: sec - 3 * 3600, current: false },
        { id: 3, name: 'Pixel 8', platform: 'android', version: '', createdAt: sec - 86400, lastSeen: null, current: false }
      ]
    }
  },
  // Unbinding is only offered while the key's servers are not connected: try it at ?sen=revoked.
  removeSubscription: async () => {
    await wait(800)
    setState({ ...state, tunnels: state.tunnels.filter((t) => !t.source), subscriptions: [], activeId: null })
  },
  // The scenarios here have no MA7 account: «Профиль» is tried in the lab (demo/lab.html).
  getProfile: async () => {
    throw new Error('В этом демо нет аккаунта MA7')
  },
  applyPromo: async () => ({ ok: false, error: 'В этом демо нет аккаунта MA7' }),
  logoutProfile: async () => undefined,
  getPaymentDetails: async () => {
    throw new Error('В этом демо нет аккаунта MA7')
  },
  confirmPayment: async () => {
    throw new Error('В этом демо нет аккаунта MA7')
  },
  getKeyQuotes: async () => {
    throw new Error('В этом демо нет аккаунта MA7')
  },
  buyKeys: async () => {
    throw new Error('В этом демо нет аккаунта MA7')
  },
  requestTopup: async () => {
    throw new Error('В этом демо нет аккаунта MA7')
  },
  getAccountDevices: async () => {
    throw new Error('В этом демо нет аккаунта MA7')
  },
  unbindAccountDevice: async () => {
    throw new Error('В этом демо нет аккаунта MA7')
  },
  prepareReport: async () => {
    throw new Error('В этом демо нет аккаунта MA7')
  },
  sendReport: async () => {
    throw new Error('В этом демо нет аккаунта MA7')
  },
  getNotices: async () => [],
  onNotices: () => () => undefined,
  dismissNotice: async () => undefined,
  refreshNotices: async () => undefined,
  // Connecting and disconnecting work, so that «Отвязать» (offered only with the key's servers down) can be tried.
  connect: async (id) => {
    setState({ ...state, busy: true, activeId: id, states: { ...state.states, [id]: { id, status: 'connecting' } } })
    await wait(900)
    setState({ ...state, busy: false, states: { ...state.states, [id]: { id, status: 'up', since: Date.now(), stats } } })
  },
  disconnect: async (id) => {
    setState({ ...state, busy: true })
    await wait(600)
    setState({ ...state, busy: false, activeId: null, states: { ...state.states, [id]: { id, status: 'down' } } })
  },
  reconnect: async () => {
    const id = state.activeId
    if (!id) return
    setState({ ...state, busy: true, states: { ...state.states, [id]: { id, status: 'connecting' } } })
    await wait(900)
    setState({
      ...state,
      busy: false,
      states: { ...state.states, [id]: { id, status: 'up', since: Date.now(), stats } },
      // The new settings are in: the note about them goes.
      subscriptions: state.subscriptions.map((x) => ({ ...x, pendingRev: false }))
    })
  },
  copyEndpoint: async () => undefined,
  ping: async () => 38,
  getAppOptions: async () => ({ supported: true, canUninstall: false, autoStart: false, canRunInBackground: false, canSplitTunnel: true, canRouteByApp: false }),
  setAutoStart: async (on) => on,
  uninstall: async () => 'cancelled',
  onUninstallProgress: noop,
  onUninstallFailed: noop,
  finishUninstall: async () => undefined,
  // The demo plays the macOS build: the service is there and current, and removing it is declined.
  getMacService: async () => ({ installed: true, version: globals.__APP_VERSION__, current: true }),
  removeMacService: async () => 'cancelled',
  cleanup: async () => undefined,
  setDiagnostics: async () => undefined,
  getAbout: async () => ({ app: `release-${globals.__APP_VERSION__}-mac`, engine: 'amneziawg-go (демо)' }),
  getPywal: async () => ({
    background: '#0f1a24',
    foreground: '#d6e2ee',
    colors: ['#0f1a24', '#c4586b', '#5fae8a', '#d9b45f', '#5a8fd6', '#a371d1', '#4fb3c4', '#d6e2ee', '#506070', '#e07a8c', '#7fcfa8', '#f0cc7a', '#7aaaf0', '#bf92ee', '#74cddb', '#ffffff']
  }),
  // One file, as main keeps it: the routing the window reads is the one the config service writes.
  getUiSettings: async () => ({ ...ui, routing: (configSettings.routing as UiSettings['routing'] | undefined) ?? ui.routing }),
  setUiSettings: async (patch) => {
    ui = { ...ui, ...patch }
    if (patch.routing) configSettings = { ...configSettings, routing: patch.routing }
    return ui
  },
  // «Настройки → Конфигурация»: the settings file, the sets beside it, and the one exported file.
  // The set the rules in force came from, as the real main process keeps it: none while the sets are empty.
  configActive: async () => (configSets.length ? configActive : null),
  configState: async () => ({
    json: configJson(),
    profiles: configSets.map(({ name, savedAt, settings }) => ({ name, savedAt, json: JSON.stringify(settings.routing ?? {}, null, 2) })),
    active: configActive
  }),
  applyConfigJson: async (json) => {
    await wait(500)
    return applyConfigText(json)
  },
  exportConfig: async () => {
    await wait(600)
    return { ok: true, path: '/Users/ivan/Documents/Резервные копии SenAWG/senawg-config-2026-11-22.json' }
  },
  importConfig: async () => {
    await wait(700)
    // A file from another computer: the settings come in, no set is behind them any more.
    configSettings = { ...configSettings, recheckSec: 300, dnsCustom: ['9.9.9.9'] }
    configActive = null
    return { ok: true }
  },
  configLoadFile: async () => {
    await wait(500)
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
    if (configSets.some((set) => set.name === clean)) return { ok: false, error: 'Набор с таким именем уже есть' }
    configSets = [...configSets, { name: clean, savedAt: Date.now(), settings: { ...configSettings } }]
    configActive = clean
    return { ok: true }
  },
  applyConfigProfile: async (name) => {
    await wait(500)
    const set = configSets.find((item) => item.name === name.trim())
    if (!set) return { ok: false, error: 'Набора с таким именем нет' }
    configSettings = { ...set.settings }
    configActive = set.name
    return { ok: true }
  },
  // «По умолчанию»: the rules stay as they are, only the set behind them goes — the pointer moves, nothing else.
  configProfileClear: async () => {
    await wait(250)
    configActive = null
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
    return { ok: true }
  },
  // «Сохранить» in a set's editor: the rules replace the set's own, the name may change with them, and the set
  // becomes the one in force. The refusals are the main process's, word for word.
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
    return { ok: true }
  },
  deleteConfigProfile: async (name) => {
    await wait(300)
    if (!configSets.some((item) => item.name === name)) return { ok: false, error: 'Набора с таким именем нет' }
    configSets = configSets.filter((item) => item.name !== name)
    if (configActive === name) configActive = null
    return { ok: true }
  },
  getLogs: async () => logs,
  clearLogs: async () => undefined,
  copyLogs: async () => undefined,
  onLogs: noop,
  update: {
    getUpdate: async () => update,
    onUpdate: (cb) => {
      updateListeners.add(cb)
      return () => updateListeners.delete(cb)
    },
    async checkForUpdate() {
      setUpdate({ kind: 'checking' })
      await wait(1400)
      setUpdate({ kind: 'available', version: NEXT, notes: NOTES, total: TOTAL })
    },
    async downloadUpdate() {
      if (update.kind !== 'available' && update.kind !== 'paused') return
      for (let received = update.kind === 'paused' ? update.received : 0; received < TOTAL; received += TOTAL / 24) {
        setUpdate({ kind: 'downloading', version: NEXT, notes: NOTES, received, total: TOTAL })
        await wait(110)
        // «Пауза» while it waited.
        if ((update as UpdateState).kind !== 'downloading') return
      }
      setUpdate({ kind: 'ready', version: NEXT, notes: NOTES })
    },
    async pauseUpdate() {
      if (update.kind === 'downloading') setUpdate({ ...update, kind: 'paused' })
    },
    async installUpdate() {
      // update/mac.ts: the image is mounted, checked and copied beside the running copy, then this quits.
      setUpdate({ kind: 'installing', version: NEXT })
      await wait(2600)
      tell('quit', { version: NEXT })
    },
    // The new copy: main/index.ts sends this once its page has loaded (resumeAfterUpdate).
    onUpdated: (cb) => {
      if (!updated || failed) return () => undefined
      const t = setTimeout(() => cb(updated), 50)
      return () => clearTimeout(t)
    }
  }
}

window.awg = api
if (update.kind === 'ready') tell('ready', { version: update.version })
tell('loaded', { version: globals.__APP_VERSION__, updated: current !== null })
