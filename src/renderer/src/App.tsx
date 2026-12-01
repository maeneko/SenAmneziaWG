import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Tunnel } from '@shared/types'
import { AddTunnelDialog } from './components/AddTunnelDialog'
import { Dialog } from './components/Dialog'
import { Sheet } from './components/Sheet'
import { LogsView } from './components/LogsView'
import { Brand } from './components/Brand'
import { RemoveScreen } from './components/RemoveScreen'
import { SettingsTabs, SettingsView } from './components/SettingsView'
import { ConfigView } from './components/ConfigView'
import { Welcome } from './components/Welcome'
import { BottomNav, type View } from './components/BottomNav'
import { KeyView } from './components/KeyView'
import { ProfileView } from './components/ProfileView'
import { Notices, useNotices } from './components/Notices'
import { RoutingEditor, useRoutingOptions } from './components/RoutingEditor'
import { RoutingActiveCard, RoutingLocked } from './components/RoutingActiveCard'
import { UpdatePill, useUpdateState } from './components/UpdateCard'
import { ErrorText } from './components/ErrorText'
import {
  AddServerButton,
  ConnectionHero,
  NoKeyHero,
  ServerBar,
  TunnelList,
  UsageLine,
  type RowModel,
  type TunnelActions
} from './components/TunnelViews'
import { Button, Icon, IconButton, Logo } from './components/ui'
import { usePywal } from './hooks/usePywal'
import { isLinux, isMac } from './lib/platform'
import { useAppState } from './hooks/useAppState'
import { useLayoutMode } from './hooks/useLayoutMode'
import { useLogs } from './hooks/useLogs'
import { useUiSettings } from './hooks/useUiSettings'
import { errorText } from './lib/errors'
import { pluralApps, pluralSites } from './lib/format'
import { AutoCleanup, type CleanupPhase } from './lib/autoCleanup'
import { syncDevices } from './lib/keyDevices'
import { syncProfiles } from './lib/profiles'
import type { PingModel } from './lib/ping'
import { routingKey, routingSummary } from '@shared/routingRules'
import { readSettingsTab, writeSettingsTab, type SettingsTab } from './lib/settingsTab'
import { Wallpaper } from './components/Wallpaper'
import { UiModeContext } from './components/ui'

/** A measurement describes one server at one moment; after this long it is no longer about now. */
const PING_TTL_MS = 15_000

const LAST_KEY = 'awg:lastTunnel'
const readLast = (): string | null => {
  try {
    return localStorage.getItem(LAST_KEY)
  } catch {
    return null
  }
}
const VIEW_KEY = 'awg:view'
const readView = (): View => {
  try {
    const saved = localStorage.getItem(VIEW_KEY)
    // «logs» was its own tab before it moved into Настройки.
    return saved === 'logs' || saved === 'settings' ? 'settings' : saved === 'key' || saved === 'profile' ? saved : 'tunnels'
  } catch {
    return 'tunnels'
  }
}
const writeView = (view: View): void => {
  try {
    localStorage.setItem(VIEW_KEY, view)
  } catch {
    /* per-viewer convenience only */
  }
}
const writeLast = (id: string): void => {
  try {
    localStorage.setItem(LAST_KEY, id)
  } catch {
    /* per-viewer convenience only */
  }
}

/**
 * The setup screen opens the application with ?from=setup (src/main/index.ts, prepareApp): it has just played
 * the greeting's entrance itself, so the greeting here must already stand assembled — the two are swapped
 * without a frame of difference, and playing the entrance again would show the swap.
 */
/** How long «Обновлено до …» stays under the header, and how long it takes to go. */
const UPDATED_TOAST_MS = 3200
const UPDATED_LEAVE_MS = 320
const FROM_SETUP = new URLSearchParams(window.location.search).get('from') === 'setup'
/** Installed over servers kept from an earlier install: «С возвращением!» first (main/index.ts, SetupInfo.returning). */
/** The seamless update's screen ended with its logo in the header's corner: the rest comes in on IPC.updated. */
const ARRIVING = FROM_SETUP && new URLSearchParams(window.location.search).get('arrive') === '1'
/** macOS, opened again by an update (main/index.ts, update/mac.ts): on the main screen from the first frame. */
const REOPENED = new URLSearchParams(window.location.search).has('updated')
const WELCOME_BACK = FROM_SETUP && new URLSearchParams(window.location.search).get('back') === '1'

export default function App(): React.JSX.Element {
  const state = useAppState()
  const layout = useLayoutMode()
  const narrow = layout === 'narrow'
  const { entries: logEntries, clear: clearLogs } = useLogs()
  const notices = useNotices()
  const [ui, setUi, uiReady, reloadUi] = useUiSettings()
  // The «Ключ» tab opens on the devices already known, so they are fetched before it is first opened.
  const subIds = state?.subscriptions.map((s) => s.id).join('\n')
  useEffect(() => {
    if (subIds !== undefined) syncDevices(subIds ? subIds.split('\n') : [], window.awg.getKeyDevices)
  }, [subIds])

  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<Tunnel | null>(null)
  // «Удалить SenAWG»: the removal screen covers the window; `returning` while it flies back out.
  const [uninstall, setUninstall] = useState<{ keepData: boolean; returning: boolean } | null>(null)
  const [uninstallError, setUninstallError] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  // First run: the welcome screen stays up after the first key is saved, until its note has been seen.
  const [welcoming, setWelcoming] = useState(false)
  const [welcomingBack, setWelcomingBack] = useState(WELCOME_BACK)
  const [entered, setEntered] = useState(false)
  // A seamless update just opened this version over the old one: the main screen rises in, with a note.
  const [updatedTo, setUpdatedTo] = useState<string | null>(null)
  const [updatedLeaving, setUpdatedLeaving] = useState(false)
  // On its way, it is over the server bar too (UpdatePill).
  const update = useUpdateState(window.awg.update)
  // 'waiting': only the header's logo, where the update's logo landed; 'playing': the rest comes in around it.
  const [arrival, setArrival] = useState<'waiting' | 'playing' | null>(ARRIVING ? 'waiting' : null)
  useEffect(
    () =>
      window.awg.update.onUpdated((version) => {
        if (ARRIVING) setArrival('playing')
        else setEntered(true)
        // The update was started from «Настройки», but the new version opens on the main screen, as the
        // seamless one does (ARRIVING): the note and the connection coming back are what there is to see.
        setView('tunnels')
        writeView('tunnels')
        setUpdatedTo(version)
      }),
    []
  )
  // Never left waiting: the page must not stay empty if the word from the main process is lost.
  useEffect(() => {
    if (arrival !== 'waiting') return
    const t = setTimeout(() => setArrival('playing'), 4000)
    return () => clearTimeout(t)
  }, [arrival])
  // It fades away rather than vanishing: a note that simply blinks out reads as something having gone wrong.
  useEffect(() => {
    if (!updatedTo) return
    const leave = setTimeout(() => setUpdatedLeaving(true), UPDATED_TOAST_MS)
    const gone = setTimeout(() => {
      setUpdatedTo(null)
      setUpdatedLeaving(false)
    }, UPDATED_TOAST_MS + UPDATED_LEAVE_MS)
    return () => {
      clearTimeout(leave)
      clearTimeout(gone)
    }
  }, [updatedTo])
  const [notice, setNotice] = useState<string | null>(null)
  // «Что идёт через VPN»: the chip on the main screen opens the editor; a list changed while connected waits for a new connection.
  // «Конфигурация» is the same dialog's other page: the `routing` part of the settings file, as the JSON it is saved as.
  const routingOptions = useRoutingOptions()
  const [splitOpen, setSplitOpen] = useState(false)
  /** The dialog shows its file page instead of the rules. */
  const [splitConfig, setSplitConfig] = useState(false)
  /** The set the rules in force came from: the chip under the ring says so, and goes when there is none. */
  const [activeSet, setActiveSet] = useState<string | null>(null)
  /** Raised by «Конфигурация» whenever it changed the rules: the rules' own editor starts afresh on them, and the
   *  set behind them is read again even when two sets hold the same rules. */
  const [routingRev, setRoutingRev] = useState(0)
  // «Набор: …»: read on the way in, and again whenever the rules change or the dialog closes on new ones. The
  // revision stands for «the file changed» as well: two sets may hold the same rules, and the name still moved.
  useEffect(() => {
    let alive = true
    void window.awg.configActive().then(
      (name) => alive && setActiveSet(name),
      () => alive && setActiveSet(null)
    )
    return () => {
      alive = false
    }
  }, [ui.routing, splitOpen, routingRev])
  /** The chip's name field: its tooltip says the whole name only while the name has to be cut. */
  const chipName = useRef<HTMLSpanElement>(null)
  const [chipNameCut, setChipNameCut] = useState(false)
  useEffect(() => {
    const el = chipName.current
    if (!el) {
      setChipNameCut(false)
      return
    }
    const check = (): void => setChipNameCut(el.scrollWidth > el.clientWidth + 1)
    check()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(check)
    observer.observe(el)
    return () => observer.disconnect()
  }, [activeSet, ui.routing])
  const [splitStale, setSplitStale] = useState(false)
  const splitAtOpen = useRef('')
  const connectedNow = state?.activeId ?? null
  useEffect(() => {
    if (connectedNow === null) setSplitStale(false)
  }, [connectedNow])
  // The rules are applied by an automatic reconnect: once an operation has run and a tunnel is still there,
  // the notice has said its piece and goes. If the reconnect was refused, it stays as information.
  const splitBusy = useRef(false)
  useEffect(() => {
    if (!splitStale) {
      splitBusy.current = false
      return
    }
    if (state?.busy) {
      splitBusy.current = true
      return
    }
    if (splitBusy.current && state?.activeId !== null) {
      splitBusy.current = false
      setSplitStale(false)
    }
  }, [splitStale, state?.busy, state?.activeId])
  // Leftovers of a dead session are restored once, by the window itself: no button, and no second attempt.
  const autoCleanup = useRef<AutoCleanup | null>(null)
  if (!autoCleanup.current) autoCleanup.current = new AutoCleanup(() => window.awg.cleanup())
  const [cleanupPhase, setCleanupPhase] = useState<CleanupPhase>({ status: 'idle' })
  useEffect(() => {
    // A connect already under way removes the leftovers itself: wait for it instead of racing the busy manager.
    if (!state?.needsCleanup || state.activeId !== null || state.busy) return
    const runner = autoCleanup.current!
    if (runner.attempted()) {
      setCleanupPhase(runner.phase())
      return
    }
    setCleanupPhase({ status: 'running' })
    let alive = true
    void runner.start().then((phase) => {
      if (alive) setCleanupPhase(phase)
    })
    return () => {
      alive = false
    }
  }, [state?.needsCleanup, state?.activeId, state?.busy])
  // The lab's panel (src/renderer/demo) raises the one warning this screen keeps in its own state: the rules changed
  // while the routing editor was open. Only the lab sends this.
  useEffect(() => {
    const onPlate = (e: Event): void => setSplitStale(Boolean((e as CustomEvent<boolean>).detail))
    window.addEventListener('awg-lab-plate', onPlate)
    return () => window.removeEventListener('awg-lab-plate', onPlate)
  }, [])
  // Tied to the server it was measured on, so switching servers does not carry the number over.
  const [ping, setPing] = useState<{ id: string; ms: number | null } | null>(null)
  const [pinging, setPinging] = useState(false)
  const forgetPing = useCallback(() => setPing(null), [])
  const [lastId, setLastId] = useState<string | null>(readLast)
  // After an update the main screen, whatever section the update was started from.
  const [view, setView] = useState<View>(() => (ARRIVING || REOPENED ? 'tunnels' : readView()))
  useEffect(() => {
    if (ARRIVING) writeView('tunnels')
  }, [])
  const [settingsTab, setSettingsTab] = useState<SettingsTab>(() => {
    try {
      // «Логи» was a tab of its own before it moved into Настройки, where it is now «Диагностика».
      if (localStorage.getItem('awg:view') === 'logs') return 'diagnostics'
    } catch {
      /* fall through */
    }
    return readSettingsTab()
  })
  // A system notification opens the section it is about: the update card is on «Приложение», a notice
  // about the subscription on «Профиль» (main/index.ts, systemNotices.ts). Show the window — the lab's
  // `awgReveal(view)` stands in for the operating system's click.
  useEffect(
    () =>
      window.awg.onReveal((next) => {
        setPicking(false)
        if (next === 'settings') {
          setSettingsTab('app')
          writeSettingsTab('app')
        }
        setView(next)
        writeView(next)
      }),
    []
  )

  // Пять быстрых тапов по логотипу в Настройках (на любой платформе) открывают скрытый «Экспериментальные» tab, пока вы там.
  const pywal = usePywal(ui.pywal && isLinux)
  const [experimental, setExperimental] = useState(false)
  // Leaving Настройки hides it again.
  useEffect(() => {
    if (view !== 'settings') setExperimental(false)
  }, [view])
  const [logoShake, setLogoShake] = useState(0)
  const logoTaps = useRef({ n: 0, at: 0 })
  const tapLogo = (): void => {
    if (view !== 'settings' || experimental) return
    const now = Date.now()
    const taps = logoTaps.current
    taps.n = now - taps.at < 1500 ? taps.n + 1 : 1
    taps.at = now
    if (taps.n < 5) return
    taps.n = 0
    setExperimental(true)
    setLogoShake((n) => n + 1)
    setSettingsTab('experimental')
  }

  const run = useCallback(async (job: () => Promise<unknown>): Promise<void> => {
    try {
      await job()
    } catch (e) {
      setNotice(errorText(e))
    }
  }, [])

  const actions: TunnelActions = useMemo(
    () => ({
      connect: (id) => {
        writeLast(id)
        setLastId(id)
        setNotice(null)
        forgetPing()
        void run(() => window.awg.connect(id))
      },
      disconnect: (id) => {
        forgetPing()
        void run(() => window.awg.disconnect(id))
      },
      remove: (t) => setRemoving(t)
    }),
    [forgetPing, run]
  )

  // Nothing else on screen tells the number how old it is, so it goes on its own.
  useEffect(() => {
    if (!ping) return
    const timer = setTimeout(forgetPing, PING_TTL_MS)
    return () => clearTimeout(timer)
  }, [ping, forgetPing])
  // And it goes the moment the screen changes under it — the list opening or closing, a new view.
  // One rule instead of a call in each handler: Escape and the scrim leave by their own paths.
  useEffect(forgetPing, [picking, view, forgetPing])
  /* The split's summoned list carries no sheet, so it answers to Escape on its own (the sheet has
     the key on its card, unless a dialog above it takes the press first). */
  useEffect(() => {
    if (!picking) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (document.querySelector('.scrim-dialog')) return
      setPicking(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [picking])

  const holdWelcome = useCallback((on: boolean) => {
    setWelcoming(on)
    if (!on) {
      setWelcomingBack(false)
      setView('tunnels')
      writeView('tunnels')
      setEntered(true)
    }
  }, [])

  // The page has scrolled under the header: a hairline says where the fixed part ends.
  const [scrolled, setScrolled] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)
  // Another section or tab opens at its top, as it did when each was its own page.
  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 })
    setScrolled(false)
  }, [view, settingsTab])

  // «Ключ» has nothing to say once the master key is gone (unbound here, or removed): back to the servers.
  // «Профиль» likewise, once the last MA7 account has left (it outlives its key, until «Выйти»).
  const logins = useMemo(() => state?.accounts ?? [], [state?.accounts])
  // Accounts with no key left on this computer: «Профиль» says so, and how to get one.
  const keyless = useMemo(
    () => logins.filter((l) => !state?.subscriptions.some((s) => s.login === l)),
    [logins, state?.subscriptions]
  )
  const keyGone = view === 'key' && state !== null && state.subscriptions.length === 0
  const profileGone = view === 'profile' && state !== null && logins.length === 0
  // And «Профиль» opens on the account already known. Not before the state has come: no logins yet is not
  // no logins, and would clear the saved accounts.
  const loginList = state ? logins.join('\n') : undefined
  useEffect(() => {
    if (loginList !== undefined) syncProfiles(loginList ? loginList.split('\n') : [], window.awg.getProfile)
  }, [loginList])
  useEffect(() => {
    if (!keyGone && !profileGone) return
    setView('tunnels')
    writeView('tunnels')
  }, [keyGone, profileGone])

  // macOS shows its own permission question the first time a notification goes out. At the first entry we
  // make that first one go out — and never again, whatever the answer: «Настройки» has the switch.
  const askedSystem = useRef(false)
  useEffect(() => {
    if (!uiReady || !isMac || ui.notificationsAsked || ARRIVING || askedSystem.current) return
    if (!state || welcoming || welcomingBack || (state.tunnels.length === 0 && logins.length === 0)) return
    askedSystem.current = true
    void window.awg.firstRunNotification().then(
      (shown) => setUi({ notificationsAsked: true, notifications: shown }),
      () => setUi({ notificationsAsked: true, notifications: false })
    )
  }, [uiReady, ui.notificationsAsked, state, logins, welcoming, welcomingBack, setUi])

  if (!state) return <div className="app" aria-busy="true" />
  // An account with its key gone is not a first run: the main screen stays, to say what happened and to reach «Профиль».
  if ((state.tunnels.length === 0 && logins.length === 0) || welcoming || welcomingBack) {
    return (
      <div className={`app app-${layout}${FROM_SETUP ? ' app-still' : ''} ui-${ui.interfaceMode}`}>
      <UiModeContext.Provider value={ui.interfaceMode}>
        <Welcome hold={holdWelcome} back={welcomingBack && state.tunnels.length > 0} />
      </UiModeContext.Provider>
      </div>
    )
  }

  const { tunnels, states, activeId, busy } = state
  const current = tunnels.find((t) => t.id === (activeId ?? lastId)) ?? tunnels[0]
  const rows: RowModel[] = tunnels.map((tunnel) => ({
    tunnel,
    state: states[tunnel.id] ?? { id: tunnel.id, status: 'down' },
    current: tunnel.id === current?.id
  }))
  const currentSub = current?.source ? state.subscriptions.find((s) => s.id === current.source?.subId) : undefined
  const selectable = !busy
  // Picking another server while one is running switches to it right away.
  const select = (id: string): void => {
    setPicking(false)
    if (activeId !== null && activeId !== id) {
      actions.connect(id)
      return
    }
    writeLast(id)
    setLastId(id)
  }

  const checkPing = (): void => {
    if (!current) return
    const { id } = current
    setPinging(true)
    void window.awg
      .ping(id)
      .then((ms) => setPing({ id, ms }))
      .catch(() => setPing({ id, ms: null }))
      .finally(() => setPinging(false))
  }
  const live = current !== undefined && activeId === current.id
  const pingModel: PingModel = {
    // Only the running server's own number: disconnecting or switching takes it off the bar.
    ms: live && ping?.id === current.id ? ping.ms : undefined,
    busy: pinging,
    enabled: live && !busy,
    check: checkPing
  }

  // From the sheet: the list it was opened for is replaced by the dialog, so the sheet goes away first.
  const addServer = (): void => {
    setPicking(false)
    setAdding(true)
  }

  const selectSettingsTab = (tab: SettingsTab): void => {
    setSettingsTab(tab)
    writeSettingsTab(tab)
  }
  // The journal fills the page instead of scrolling with it.
  const showingJournal = view === 'settings' && settingsTab === 'diagnostics'
  const navigate = (next: View): void => {
    setPicking(false)
    // The gear's landing: settings always open on «Приложение» — the last tab is not remembered.
    if (next === 'settings') selectSettingsTab('app')
    setView(next)
    writeView(next)
  }

  const routing = routingSummary(ui.routing, routingOptions?.caps)
  /** The chip names its set while that set's rules are the ones in force — and says what the rules do otherwise. */
  const showSet = activeSet !== null && activeSet !== ''
  /* The card's one line: what the rules in force count as — «1700 сайтов · 83 приложения», each list that has
     something in it. Lists empty (a simple set, the defaults): the rules say what they do instead of «0 сайтов». */
  const routingCountsText = (): string => {
    const sites =
      ui.routing.through.sites.length + ui.routing.bypass.sites.length + ui.routing.block.sites.length
    const apps = ui.routing.through.apps.length + ui.routing.bypass.apps.length
    if (!sites && !apps) return routing.text
    const parts: string[] = []
    if (sites) parts.push(pluralSites(sites))
    if (apps) parts.push(pluralApps(apps))
    return parts.join(' · ')
  }
  const openSplit = (): void => {
    splitAtOpen.current = routingKey(ui.routing)
    setSplitConfig(false)
    setSplitOpen(true)
  }
  /* The rules changed in «Конфигурация»: they were written by the main process, so the window reads the file
     again rather than applying anything itself. The revision goes up too — the chip's set is read on it (two sets
     may hold the same rules and still be different names), and the rules' editor starts afresh on what it would
     otherwise go on showing the rules it opened with. A plain function, not a hook: it stands below the early
     returns, where hooks may not be declared. */
  const adoptConfigChange = (): void => {
    void reloadUi()
    setRoutingRev((n) => n + 1)
  }
  const closeSplit = (): void => {
    setSplitOpen(false)
    if (activeId !== null && routingKey(ui.routing) !== splitAtOpen.current) setSplitStale(true)
  }
  /* In the wide modern window the data and age pills climb above the connect capsule, the top of
     the column; elsewhere (the phone, the legacy interface) they keep floating above the server bar. */
  const atTop = layout === 'wide' && ui.interfaceMode === 'modern'
  /* The wide modern tunnels' screen in two panes, the way the tablet shell lays it out:
     the hero owns the left one — the navigator's pair floats over it — the servers the right one. */
  /* The wide modern window in two panes on every tab, the way the tablet shell lays it out:
     the connection owns the left one — the hero (the power button, the routing chip) with the
     server bar under it — and the right one carries the tab's own goods: the servers' pile on
     «Главная», the keys with their devices on «Ключ», the accounts on «Профиль». The bar keeps
     showing the current server on every tab; its list ANSWERS the strip only on «Главная». */
  const splitTunnels = atTop && view === 'tunnels' && current !== null
  const splitKey = atTop && view === 'key' && state.subscriptions.length > 0
  const splitProfile = atTop && view === 'profile' && logins.length > 0
  /* The settings ride the right half as in the tablet shell: the connection keeps the
     left one — the hero and its server bar stay live — while the sections open beside it. The
     settings' own bar stands on the same floor, over Home's half. */
  const splitSettings = atTop && view === 'settings'
  const splitWide = splitTunnels || splitKey || splitProfile || splitSettings
  /* The strip summons nothing but the tunnels' servers: the sheet keeps its summoning duty only
     where there is no visible list (narrow, legacy). */
  const sheetOpen = picking && view === 'tunnels' && tunnels.length > 0 && !splitTunnels
  /* The split's servers pane lists the other servers: the current one already sits in the strip on
     the hero's side, and its row would speak the name twice. */
  const paneRows = splitTunnels ? rows.filter((r) => r.tunnel.id !== current?.id) : rows
  const usageNode = current ? <UsageLine state={states[current.id] ?? { id: current.id, status: 'down' }} ui={ui} hidden={sheetOpen} /> : null
  const barNode = current && (
    <ServerBar
      tunnel={current}
      /* In the split the list answers the strip on «Главная» alone; on the other tabs the bar
         stands for keeps — the same hero, but the summon has nothing to call. */
      expanded={view === 'tunnels' ? (splitTunnels ? picking : sheetOpen) : false}
      onToggle={view === 'tunnels' ? () => setPicking((v) => !v) : () => {}}
      usage={atTop ? undefined : usageNode}
      add={
        <button type="button" className="icon-btn server-bar-add" aria-label="Добавить сервер" title="Добавить сервер" onClick={() => setAdding(true)}>
          <Icon name="plus" size={22} />
        </button>
      }
      above={
        <UpdatePill
          state={update}
          onInstall={() => void window.awg.update.installUpdate()}
          onDownload={() => void window.awg.update.downloadUpdate()}
          onOpen={() => {
            selectSettingsTab('app')
            navigate('settings')
          }}
        />
      }
      ping={pingModel}
    />
  )

  const list = current ? (
    <ConnectionHero
      tunnel={current}
      state={states[current.id] ?? { id: current.id, status: 'down' }}
      busy={busy}
      switching={state.switching}
      actions={actions}
      usage={atTop ? usageNode : undefined}
      extra={
        routingOptions?.can ? (
          /* One fact, not two: the set the rules came from when there is one — otherwise what the rules do. The
             name only stands while the rules are in force, so a stale name never outlives its rules. */
          <button
            type="button"
            className={`split-chip${routing.on ? ' split-chip-on' : ''}`}
            aria-haspopup="dialog"
            title={showSet && chipNameCut ? `Набор «${activeSet ?? ''}»` : undefined}
            aria-label={showSet ? `Набор «${activeSet ?? ''}»` : undefined}
            onClick={openSplit}
          >
            <Icon name="shield" size={16} />
            {showSet ? (
              <span className="split-chip-set">
                <span className="split-chip-set-label">Набор:</span>
                <span className="split-chip-name" ref={chipName}>
                  {activeSet}
                </span>
              </span>
            ) : (
              <span className="split-chip-text">{routing.text}</span>
            )}
          </button>
        ) : undefined
      }
    />
  ) : (
    <NoKeyHero logins={logins} onAdd={() => setAdding(true)} onProfile={() => navigate('profile')} />
  )

  /* The sections' page: in the wide modern window it fills the right half beside Home, on the
     phone it keeps the whole stage. */
  const settingsNode = (
    <SettingsView
      tab={settingsTab}
      experimental={experimental}
      pywal={pywal}
      logs={<LogsView entries={logEntries} onClear={clearLogs} accounts={logins} tunnels={tunnels} currentId={current?.id ?? null} />}
      settings={ui}
      keyDns={current?.dns ?? []}
      diagnostics={state.diagnostics}
      onChange={setUi}
      onDiagnostics={(enabled) => void run(() => window.awg.setDiagnostics(enabled))}
      uninstallError={uninstallError}
      onUninstall={(keepData) => {
        setUninstallError(null)
        setUninstall({ keepData, returning: false })
      }}
    />
  )

  return (
    <div className={`app app-${layout}${entered ? ' app-enter' : ''}${arrival ? ` app-arrive-${arrival}` : ''}${uninstall && !uninstall.returning ? ' app-removing' : ''} ui-${ui.interfaceMode}`}
      style={{
        '--nav-blur': `${ui.navBlur}px`,
        '--nav-frost': ui.navBlur === 0 ? 'none' : `blur(${ui.navBlur}px) saturate(1.4)`
      } as React.CSSProperties}
      data-navglass={ui.navBlurOn ? 'on' : 'off'}
    >
      {/* The wallpaper's negative backdrop stands first, so it lies under all the app's content. */}
      <Wallpaper theme={ui.theme} connected={activeId !== null && states[activeId]?.status === 'up'} />
      {/* The key and profile tabs read on translucent cards, and the summoned servers' list rides
         on one too: the picture behind them goes one step quieter — a veil right over the
         wallpaper, under every piece of interface. The blur reaches the background only, no
         button ever blurs. It catches nothing. */}
      {(view === 'key' || view === 'profile' || (view === 'tunnels' && picking)) && (
        <div className="bg-veil" aria-hidden="true" />
      )}
      <UiModeContext.Provider value={ui.interfaceMode}>
      <div className="stage">
        <main className="content" inert={sheetOpen || uninstall !== null}>
          <div className="titlebar-drag" aria-hidden="true" />
          {/* The header — and in «Настройки» the tabs — stay put; only what is under them scrolls. */}
          <div className={`page-top${scrolled ? ' page-top-scrolled' : ''}`}>
            {/* Hangs just under the header, in the free space above the page: it covers nothing there. */}
            {updatedTo && (
              <p className={`updated-toast${updatedLeaving ? ' updated-toast-leaving' : ''}`} role="status">
                <Icon name="check" size={18} />
                Обновлено до {updatedTo}
              </p>
            )}
            <header className="page-header">
              <Logo key={logoShake} className={logoShake ? 'logo-shake' : ''} onClick={tapLogo} />
              <Brand view={view} section={view === 'settings' ? settingsTab : undefined} />
              {/* Every split names its summoned list through this pass-through slot: the component
                  that owns the list portals its h2 in, and the header lays it out as its own. */}
              <div id="pane-name" className="pane-name-slot" />
              {/* The bell and the page's action, right after the name on the wide tablet header (app.css keeps them
                  there); on a phone the brand's own room pushes them to the window's right end. */}
              <Notices notices={notices} onNavigate={navigate} />
              {view === 'tunnels' && tunnels.length > 0 &&
                (narrow ? (
                  <IconButton
                    className="header-action header-add"
                    icon="plus"
                    label="Добавить сервер"
                    onClick={() => setAdding(true)}
                  />
                ) : (
                  <Button className="header-action" variant="text" icon="plus" onClick={() => setAdding(true)}>
                    Добавить сервер
                  </Button>
                ))}
              {/* The split's servers pane names itself in the header when its list is summoned; its own margin takes
                  the row's free room, so the title stays at the right edge. */}
              {splitWide && picking && <h2 className="pane-title">Серверы</h2>}
            </header>
            {/* In the modern interface the sections ride the bottom bar (the navigator's own stage),
                so the top row of tabs lives in the legacy one alone. */}
            {view === 'settings' && ui.interfaceMode === 'legacy' && (
              <div className="page-sub">
                <SettingsTabs tab={settingsTab} experimental={experimental} onTab={selectSettingsTab} />
              </div>
            )}
          </div>

          <div
            ref={scroller}
            className={`content-scroll${view === 'settings' ? ' content-settings' : ''}${showingJournal ? ' content-locked' : ''}`}
            onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}
          >
            <div className={`content-body${showingJournal ? ' content-fill' : ' content-hero'}`}>
              {view === 'key' ? (
                splitKey ? null : <KeyView
                  subscriptions={state.subscriptions}
                  runningId={tunnels.find((t) => t.id === activeId)?.source?.subId ?? null}
                />
              ) : view === 'profile' ? (
                splitProfile ? null : <ProfileView logins={logins} keyless={keyless} />
              ) : view === 'settings' ? (
                splitSettings ? null : settingsNode
              ) : (
                <>
                  {state.needsCleanup && !activeId && (
                    <div className="notice notice-info" role="status">
                      <span>
                        {cleanupPhase.status === 'running'
                          ? 'Прошлое подключение завершилось без отключения. Восстанавливаем сеть…'
                          : cleanupPhase.status === 'error'
                            ? (
                                <>
                                  Прошлое подключение завершилось без отключения. Не удалось восстановить сеть:{' '}
                                  <ErrorText text={cleanupPhase.message} />
                                </>
                              )
                            : 'Прошлое подключение завершилось без отключения — его DNS и маршрут до сервера могут быть ещё применены.'}
                      </span>
                      <IconButton
                        icon="refresh"
                        className="notice-action"
                        label="Восстановить сеть"
                        disabled={busy}
                        onClick={() => {
                          setCleanupPhase({ status: 'running' })
                          void autoCleanup.current!.retry().then(setCleanupPhase)
                        }}
                      />
                    </div>
                  )}
                  {state.degraded && activeId && (
                    <div className="notice notice-warn" role="alert">
                      <span>{state.degraded}.</span>
                      <IconButton
                        icon="power"
                        className="notice-action"
                        label="Переподключиться"
                        disabled={busy}
                        onClick={() => void run(() => window.awg.reconnect())}
                      />
                    </div>
                  )}
                  {currentSub?.status === 'revoked' && (
                    <div className="notice notice-warn" role="alert">
                      <span>
                        <ErrorText
                          text={`KEY-10: Сервер больше не признаёт это устройство — мастер-ключ «${currentSub.name}» отозван или устройство удалено в панели. Если это не так, проверьте время на компьютере.`}
                        />
                      </span>
                      <IconButton
                        icon="refresh"
                        className="notice-action"
                        label="Проверить снова"
                        disabled={busy}
                        onClick={() => void run(() => window.awg.refreshSubscription(currentSub.id))}
                      />
                    </div>
                  )}
                  {currentSub?.pendingRev && activeId === current?.id && !state.degraded && (
                    <div className="notice notice-info" role="status">
                      <span>
                        {busy
                          ? 'Сервер обновил настройки. Переподключаемся…'
                          : 'Сервер обновил настройки. Они применятся при следующем подключении.'}
                      </span>
                      <IconButton
                        icon="refresh"
                        className="notice-action"
                        label="Переподключиться"
                        disabled={busy}
                        onClick={() => void run(() => window.awg.reconnect())}
                      />
                    </div>
                  )}
                  {splitStale && activeId && (
                    <div className="notice notice-info" role="status">
                      <span>
                        {busy
                          ? 'Правила маршрутизации изменены. Переподключаемся…'
                          : 'Правила маршрутизации изменены. Они применятся при переподключении.'}
                      </span>
                      <IconButton
                        icon="refresh"
                        className="notice-action"
                        label="Переподключиться"
                        disabled={busy}
                        onClick={() => void run(() => window.awg.reconnect())}
                      />
                    </div>
                  )}
                  {notice && (
                    <div className="notice" role="alert">
                      <span><ErrorText text={notice} /></span>
                      <IconButton icon="close" label="Закрыть сообщение" onClick={() => setNotice(null)} />
                    </div>
                  )}
                  {splitTunnels ? null : list}
                </>
              )}
              {/* The wide window's two panes: the hero keeps the left one on every tab — the power
                 button, the routing chip, the server bar with its floor press — and the right one
                 takes the tab's own goods: the servers' pile on «Главная», the keys and their
                 devices on «Ключ», the accounts on «Профиль». */}
              {splitWide && (
                <div className={`tunnels-split${splitSettings ? ' settings-split' : ''}`}>
                  <div className="tunnels-pane">
                    {list}
                    {barNode}
                  </div>
                  {view === 'key' ? (
                    <KeyView
                      subscriptions={state.subscriptions}
                      runningId={tunnels.find((t) => t.id === activeId)?.source?.subId ?? null}
                      split
                    />
                  ) : view === 'profile' ? (
                    <ProfileView logins={logins} keyless={keyless} split />
                  ) : view === 'settings' ? (
                    /* The sections scroll inside their own half; Home stays where it was. */
                    <div className="tunnels-pane settings-pane">{settingsNode}</div>
                  ) : (
                    <div className={`tunnels-pane tunnels-pane-servers${picking ? ' pane-list-open' : ''}`}>
                      {/* The pile rides up from the pane's floor (.pane-list-open); its name lives
                         in the page header, on the SenAWG line. */}
                      <div className="pane-pile">
                        <TunnelList rows={paneRows} subscriptions={state.subscriptions} selectable={selectable} onSelect={select} actions={actions} />
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </main>

        <Sheet open={sheetOpen} title="Серверы" onClose={() => setPicking(false)} action={<AddServerButton onClick={addServer} />}>
          {activeId !== null && selectable && <p className="hint">Выбор другого сервера сразу переключит на него.</p>}
          <TunnelList rows={rows} subscriptions={state.subscriptions} selectable={selectable} onSelect={select} actions={actions} />
        </Sheet>
      </div>

      {view === 'tunnels' && current && !splitWide && barNode}
      {/* «Ключ» with several master keys: «‹ • • ›» to turn the cards, over the navigation as the server bar is on
          «Главная» — always in reach, never over a card (KeyView puts them here). */}
      {view === 'key' && state.subscriptions.length > 1 && <div id="key-foot" className="page-foot" />}
      <BottomNav
        view={view}
        onNavigate={navigate}
        hasKey={state.subscriptions.length > 0}
        hasProfile={logins.length > 0}
        settingsTab={settingsTab}
        onSettingsTab={selectSettingsTab}
        experimental={experimental}
        inert={uninstall !== null}
      />
      {uninstall && (
        <RemoveScreen
          keepData={uninstall.keepData}
          onReturn={() => setUninstall((u) => (u ? { ...u, returning: true } : u))}
          onClosed={(error) => {
            setUninstall(null)
            setUninstallError(error)
          }}
        />
      )}


      {adding && (
        <AddTunnelDialog
          onClose={() => setAdding(false)}
          onAdded={() => {
            setAdding(false)
            setNotice(null)
          }}
        />
      )}

      {splitOpen && (
        <Dialog
          title="Маршрутизация"
          fluid
          onClose={() => {
            setSplitConfig(false)
            closeSplit()
          }}
          actions={
            <>
              {/* The card carries «Конфигурация» while a set is in force: one way in, not two. The file page is
                  its own page and keeps the way back. */}
              {(!showSet || splitConfig) && (
                <Button
                  variant="text"
                  icon={splitConfig ? 'back' : 'logs'}
                  onClick={() => setSplitConfig(!splitConfig)}
                >
                  {splitConfig ? 'К правилам' : 'Конфигурация'}
                </Button>
              )}
              <Button
                variant="tonal"
                onClick={() => {
                  setSplitConfig(false)
                  closeSplit()
                }}
              >
                Готово
              </Button>
            </>
          }
        >
          {/* The rules keep their own state while the file page stands: the page is hidden, not unmounted.
              A set in force takes the editor's place: its card stands where the rules were, and the way into
              «Конфигурация» — where a set is changed — is the card's own button. */}
          {/* With the tunnel up the rules wait for the next connection: one plate over the whole face of the
              dialog — the card of a set or the free editor — and both read-only. It is the page's own plate too,
              so a set and a hand-made list say the same thing. */}
          <div className={`route-rules${connectedNow !== null ? ' route-rules-locked' : ''}`} hidden={splitConfig}>
            {connectedNow !== null && <RoutingLocked />}
            {showSet ? (
              <>
                <p className="route-set-lead">Какие сайты и приложения идут через VPN, а какие напрямую.</p>
                <RoutingActiveCard
                  name={activeSet ?? ''}
                  summary={routingCountsText()}
                  locked={connectedNow !== null}
                  onConfigure={() => setSplitConfig(true)}
                />
              </>
            ) : (
              <>
                <p className="hint">Что через VPN, что напрямую, что не открывается. Применится при следующем подключении; открытые сайты перезагрузите.</p>
                <RoutingEditor
                  key={routingRev}
                  settings={ui}
                  onChange={setUi}
                  idPrefix="home-routing"
                  caps={routingOptions?.caps ?? { process: false, ruleset: false }}
                  locked={connectedNow !== null}
                />
              </>
            )}
          </div>
          {splitConfig && <ConfigView locked={connectedNow !== null} onChanged={adoptConfigChange} />}
        </Dialog>
      )}

      {removing && (
        <Dialog
          title="Удалить сервер?"
          onClose={() => setRemoving(null)}
          solid
          actions={
            <>
              <Button variant="tonal" onClick={() => setRemoving(null)}>
                Отмена
              </Button>
              <Button
                variant="danger"
                icon="trash"
                onClick={() => {
                  const id = removing.id
                  setRemoving(null)
                  void run(() => window.awg.removeTunnel(id))
                }}
              >
                Удалить
              </Button>
            </>
          }
        >
          {removing.source ? (
            <p>
              «{removing.name}» получен по мастер-ключу: устройство будет отвязано от ключа (место в лимите
              освободится), а серверы этого ключа и их ключи удалятся с компьютера. Чтобы вернуть их, понадобится
              ссылка sen:// снова.
            </p>
          ) : (
            <p>
              «{removing.name}» и его ключи будут удалены с этого компьютера. Чтобы вернуть сервер, понадобится
              ссылка vpn:// снова.
            </p>
          )}
        </Dialog>
      )}
      </UiModeContext.Provider>
    </div>
  )
}
