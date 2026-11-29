import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { accountName, hasAccessToken } from '@shared/account'
import { type KeyDevice, type KeyDevices, type SubscriptionBlock, type SubscriptionLimits, type SubscriptionView, OFFLINE_GRACE_MS } from '@shared/types'
import { errorText } from '../lib/errors'
import { formatAgo, formatBytes, formatDate, pluralDays } from '../lib/format'
import { cachedDevices, loadDevices } from '../lib/keyDevices'
import { cachedProfile } from '../lib/profiles'
import { BindingsBar } from './BindingsBar'
import { Dialog } from './Dialog'
import { KeysDialog } from './KeysDialog'
import { ErrorText } from './ErrorText'
import { Button, IconButton } from './ui'

const PLATFORMS: Record<string, string> = { macos: 'macOS', windows: 'Windows', linux: 'Linux', android: 'Android', ios: 'iOS' }

/** One character for the round badge of a device: enough to tell the platforms apart at a glance. */
const PLATFORM_MARK: Record<string, string> = { macos: 'M', windows: 'W', linux: 'L', android: 'A', ios: 'i' }

/** The capsule next to the key's name: a word for the state, and a hint for the long story. */
const STATUS: Record<SubscriptionView['status'], { label: string; hint: string }> = {
  ok: { label: 'Активен', hint: 'Сервер ключа отвечает' },
  offline: { label: 'Нет связи', hint: 'Сервер ключа не отвечает; сохранённые настройки работают 3 дня после его последнего ответа' },
  revoked: { label: 'Отозван', hint: 'Ключ отозван, или устройство удалено в панели' }
}

/** How long a key without its server has left (OFFLINE_GRACE_MS), or that the time is up. */
function GraceNote({ left }: { left: number }): React.JSX.Element {
  const days = Math.floor(left / 86_400_000)
  return (
    <p className={`key-grace${left <= 0 ? ' key-grace-over' : ''}`}>
      {left <= 0
        ? 'Нет связи больше 3 дней — серверы ключа не работают, пока он не ответит'
        : days >= 1
          ? `Без связи серверы ключа работают ещё ${pluralDays(days)}`
          : `Без связи серверы ключа работают ещё ${Math.max(1, Math.floor(left / 3_600_000))} ч`}
    </p>
  )
}

/**
 * Why the key's server holds it, in full: the title of the state capsule, and the servers' groups (TunnelList). The
 * capsule itself says only what fits beside the name, in short (BLOCKED_LABEL).
 */
export const BLOCKED: Record<SubscriptionBlock, string> = {
  expired: 'срок истёк',
  traffic: 'закончился трафик',
  manual: 'заблокирован вручную',
  api: 'заблокирован по API'
}

/** The same reasons short: the capsule's word for them, and a key's line in «Серверы». */
export const BLOCKED_LABEL: Record<SubscriptionBlock, string> = {
  expired: 'срок истёк',
  traffic: 'закончился трафик',
  manual: 'заблокирован',
  api: 'заблокирован'
}

/** «Срок истёк»: a label that starts a line. */
export function blockLabel(blocked: SubscriptionBlock): string {
  const label = BLOCKED_LABEL[blocked]
  return `${label.charAt(0).toUpperCase()}${label.slice(1)}`
}

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

/** «осталось 32 дня», «осталось 5 ч», «осталось меньше часа», «срок истёк»: the paid period, counted from `now`. */
export function periodLeft(expiresAt: number, now: number): string {
  const left = expiresAt - now
  if (left <= 0) return 'срок истёк'
  if (left >= DAY_MS) return `осталось ${pluralDays(Math.ceil(left / DAY_MS))}`
  if (left >= HOUR_MS) return `осталось ${Math.floor(left / HOUR_MS)} ч`
  return 'осталось меньше часа'
}

/** «1,8 ГБ из 1 ТБ», «1,8 ГБ · без лимита», «— из 1 ТБ»: the traffic the key has used of its plan. */
function trafficUsed({ limitBytes, usedBytes }: SubscriptionLimits): string {
  if (limitBytes === null) return usedBytes === null ? 'без лимита' : `${formatBytes(usedBytes)} · без лимита`
  if (usedBytes === null) return `— из ${formatBytes(limitBytes)}`
  return `${formatBytes(usedBytes)} из ${formatBytes(limitBytes)}`
}

/** One bound device: its platform's mark, its name, and one quiet line of where it is and when it was last seen. */
function DeviceRow({ device, now }: { device: KeyDevice; now: number }): React.JSX.Element {
  const platform = [PLATFORMS[device.platform] ?? device.platform, device.version && `v${device.version}`].filter(Boolean).join(' ') || 'неизвестно'
  const ago = device.lastSeen ? formatAgo(device.lastSeen, now) : null
  const seen = ago ? `активность ${ago}` : 'ещё не выходило на связь'
  const full = `${platform} · ${seen}`
  /* The narrow row has ~230px of line: the platform's letter already stands on the mark beside it, so the
     line carries the two facts that change — when it was last seen and which build it runs (the whole line
     stays in the tooltip and for a screen reader). */
  const brief = ago ? (device.version ? `${ago} · v${device.version}` : ago) : `${seen} · ${platform}`
  return (
    <li className={`key-device${device.current ? ' key-device-current' : ''}`}>
      <span className="key-device-mark" aria-hidden="true">
        {PLATFORM_MARK[device.platform] ?? '?'}
      </span>
      <span className="key-device-body">
        <span className="key-device-name" title={device.name || undefined}>
          {device.name || 'Без имени'}
        </span>
        <span className="key-device-sub" title={full}>
          <span className="key-device-sub-wide">{full}</span>
          <span className="key-device-sub-narrow">{brief}</span>
        </span>
      </span>
      {device.current && <span className="key-device-you">это устройство</span>}
    </li>
  )
}

/**
 * The clock the card counts by: it ticks once a minute while there is a period to count, and starts again from the new
 * end when that moves. One clock for the whole card, so the state capsule and the period's capsule turn over at the
 * same minute — «Срок истёк» there, the capsule gone here.
 */
function useNow(expiresAt: number | null): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (expiresAt === null) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(t)
  }, [expiresAt])
  return now
}

/**
 * The plan of a master key, under the name: the traffic used of the limit at the left, the period's capsule at the
 * right end of that row, and the bar of the traffic under both, across the plan's whole width.
 */
function KeyTraffic({ limits, now }: { limits: SubscriptionLimits; now: number }): React.JSX.Element {
  const { limitBytes, usedBytes, expiresAt, blocked } = limits
  const over = limitBytes !== null && usedBytes !== null && usedBytes >= limitBytes
  const percent = limitBytes !== null && limitBytes > 0 && usedBytes !== null ? Math.min(100, Math.round((usedBytes / limitBytes) * 100)) : 0
  // No capsule while the server holds the key or the period has run out: the state capsule says that, by the name.
  const ended = expiresAt !== null && expiresAt <= now
  return (
    <div className="key-plan">
      <div className="key-plan-row">
        <span className="key-plan-value">{trafficUsed(limits)}</span>
        {!blocked && !ended && (
          <span className="key-left" title={expiresAt === null ? undefined : `до ${formatDate(expiresAt)}`}>
            {expiresAt === null ? 'без срока' : periodLeft(expiresAt, now)}
          </span>
        )}
      </div>
      {limitBytes !== null && usedBytes !== null && (
        <div className="key-plan-meter" role="presentation">
          <span className={over ? 'key-plan-meter-full' : undefined} style={{ width: `${percent}%` }} />
        </div>
      )}
    </div>
  )
}

/**
 * The state capsule by the key's name: what its server says of it. A key the server holds — or one whose period ran
 * out while the server stays silent — says so first; the time itself is the plan's capsule, under the name.
 */
function KeyCapsules({ sub, now }: { sub: SubscriptionView; now: number }): React.JSX.Element {
  const limits = sub.limits
  const expiresAt = limits?.expiresAt ?? null
  const blocked = limits?.blocked ?? null
  const ended = expiresAt !== null && expiresAt <= now
  // The server's word first: it outranks the arithmetic, and a period that ran out says so itself.
  const label = blocked ? blockLabel(blocked) : ended ? 'Срок истёк' : STATUS[sub.status].label
  const hint = blocked ? BLOCKED[blocked] : ended ? 'Оплаченный период истёк' : STATUS[sub.status].hint
  return (
    <span className={`key-state key-state-${blocked || ended ? 'blocked' : sub.status}`} title={hint}>
      {label}
    </span>
  )
}

/** Seconds the «Отвязать» button stays locked after the question is asked: a second thought, not a reflex. */
const UNBIND_DELAY = 15

/** How long the bar of the slots is left to shrink before the key is removed. */
const UNBIND_BAR_MS = 1100

/** Where the split's card sends its goods instead of keeping them in the line: the strip's count
 *  and add circle on the left pane's floor, the devices' list in the right pane's pile. */
export interface SplitSlots {
  count: HTMLElement | null
  pane: HTMLElement | null
  add: HTMLElement | null
}

/**
 * «Ключ»: the master keys of this computer — who is bound to each, and the one thing that can be done to
 * a device from here: unbind this one. Other devices are only shown; the panel is where they are removed.
 * `split` (the tablet-and-wider window): one pane of cards above their summon strip, the shown key's
 * devices in the right pane, the way the tunnels' list stands in its own pane.
 */
export function KeyView({ subscriptions: all, runningId, split = false }: { subscriptions: SubscriptionView[]; runningId: string | null; split?: boolean }): React.JSX.Element {
  // The account's own key goes first, then the other keys tied to an account (the sort is stable, the rest keep
  // their order).
  const subscriptions = useMemo(() => [...all].sort((a, b) => keyRank(a) - keyRank(b)), [all])
  if (subscriptions.length === 0) return <></>
  if (split) return <KeyPane subscriptions={subscriptions} runningId={runningId} />
  if (subscriptions.length < 2) {
    return (
      <>
        {subscriptions.map((sub) => (
          <KeySection key={sub.id} sub={sub} running={runningId === sub.id} />
        ))}
      </>
    )
  }
  return <KeyCarousel subscriptions={subscriptions} runningId={runningId} />
}

/**
 * Whether this is the account's own key. MA7 issues one master key per account and names it after the login;
 * other keys (a «Семья» made in the panel) can carry the same login after «#», but are not the account's own.
 */
function ownKey(sub: SubscriptionView): boolean {
  return sub.login !== undefined && sub.name === accountName(sub.login)
}

/**
 * Where a key stands in the list: the account's own, then the others with an account, then the rest.
 */
function keyRank(sub: SubscriptionView): number {
  return ownKey(sub) ? 0 : sub.login !== undefined ? 1 : 2
}

/** The gap between two cards of the carousel, as in app.css (.key-carousel). */
const SLIDE_GAP = 12
/** A mouse that moved less than this between press and release clicked, not dragged. */
const DRAG_SLOP = 6
/** A drag this long turns the page even short of halfway. */
const DRAG_TURN = 48

/**
 * Several master keys: a card each, side by side, scrolled across and snapped to one at a time. The next card shows
 * its edge at the window's side, so it is plain there is more. The dots say which one is shown and take to any,
 * between «‹» and «›», on a bar of their own over the navigation (#key-foot in App.tsx): a card can be taller than
 * the window, so under it they would be out of reach, and floating over it they covered its buttons.
 *
 * Trackpads and Shift+wheel scroll it as they are, arrow keys too once it has the focus. A plain mouse wheel is left
 * to the page (the cards are tall); a mouse drags instead: pressed on a card and pulled aside, the track follows,
 * and let go it settles on the next card — or back, if the pull was short. A press that hardly moved is a click, and
 * reaches the button under it.
 *
 * Nothing in the carousel is positioned or transformed: the dialogs a card opens are laid over the page from above
 * it, and a containing block here would clip them to the card.
 */
function KeyCarousel({ subscriptions, runningId }: { subscriptions: SubscriptionView[]; runningId: string | null }): React.JSX.Element {
  const track = useRef<HTMLDivElement>(null)
  const [shown, setShown] = useState(0)
  const [dragging, setDragging] = useState(false)
  const drag = useRef<{ id: number; x: number; left: number; from: number; moved: boolean } | null>(null)
  // Set as a drag ends, for the click the browser sends right after it; cleared once that moment has passed.
  const dragged = useRef(false)
  const last = subscriptions.length - 1
  // The bar over the navigation the controls go to (App.tsx, #key-foot); here under the cards when there is none.
  const [foot, setFoot] = useState<HTMLElement | null>(null)
  useEffect(() => setFoot(document.getElementById('key-foot')), [])

  const step = (): number => {
    const first = track.current?.firstElementChild as HTMLElement | null | undefined
    return first ? first.offsetWidth + SLIDE_GAP : 1
  }
  const onScroll = (): void => {
    if (!track.current) return
    setShown(Math.min(last, Math.max(0, Math.round(track.current.scrollLeft / step()))))
  }
  const go = (i: number): void => {
    const smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    track.current?.scrollTo({ left: Math.min(last, Math.max(0, i)) * step(), behavior: smooth ? 'smooth' : 'auto' })
  }

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.pointerType !== 'mouse' || e.button !== 0 || !track.current) return
    drag.current = { id: e.pointerId, x: e.clientX, left: track.current.scrollLeft, from: shown, moved: false }
  }
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = drag.current
    if (!d || d.id !== e.pointerId || !track.current) return
    const dx = e.clientX - d.x
    if (!d.moved) {
      if (Math.abs(dx) < DRAG_SLOP) return
      // A drag now: the track follows the hand, unsnapped, and keeps the pointer even past its edges.
      d.moved = true
      setDragging(true)
      track.current.setPointerCapture(e.pointerId)
    }
    track.current.scrollLeft = d.left - dx
  }
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = drag.current
    if (!d || d.id !== e.pointerId) return
    drag.current = null
    if (!d.moved) return
    setDragging(false)
    dragged.current = true
    window.setTimeout(() => {
      dragged.current = false
    }, 0)
    const dx = e.clientX - d.x
    go(dx <= -DRAG_TURN ? d.from + 1 : dx >= DRAG_TURN ? d.from - 1 : d.from)
  }
  // The click that ends a drag is not a press on whatever the pointer was let go over.
  const onClickCapture = (e: React.MouseEvent): void => {
    if (!dragged.current) return
    e.stopPropagation()
    e.preventDefault()
  }

  const controls = (
    <div className="key-dots" role="group" aria-label="Листать ключи">
      <IconButton icon="chevron" className="key-turn key-turn-prev" label="Предыдущий ключ" disabled={shown === 0} onClick={() => go(shown - 1)} />
      {subscriptions.map((sub, i) => (
        <button
          key={sub.id}
          type="button"
          className={`key-dot${i === shown ? ' key-dot-on' : ''}`}
          aria-label={sub.name || `Мастер-ключ ${i + 1}`}
          aria-current={i === shown || undefined}
          title={sub.name || undefined}
          onClick={() => go(i)}
        />
      ))}
      <IconButton icon="chevron" className="key-turn key-turn-next" label="Следующий ключ" disabled={shown === last} onClick={() => go(shown + 1)} />
    </div>
  )

  return (
    <div className="key-carousel-wrap">
      <div
        ref={track}
        className={`key-carousel${dragging ? ' key-carousel-dragging' : ''}`}
        role="region"
        aria-roledescription="карусель"
        aria-label="Мастер-ключи"
        tabIndex={0}
        onScroll={onScroll}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onClickCapture={onClickCapture}
      >
        {subscriptions.map((sub, i) => (
          <div key={sub.id} className="key-slide" role="group" aria-roledescription="ключ" aria-label={`${i + 1} из ${subscriptions.length}: ${sub.name || 'Мастер-ключ'}`}>
            <KeySection sub={sub} running={runningId === sub.id} />
          </div>
        ))}
      </div>
      {foot ? createPortal(controls, foot) : controls}
    </div>
  )
}

/**
 * The split's «Ключ» in the right pane: the same whole card the single column holds — the key's
 * head, the devices' count with the meter and the rows, the actions — one page at a time. The
 * keys turn from the pager the carousel used to drive (#key-foot over the navigator); the
 * connection's hero keeps the left pane, which App.tsx lays out.
 */
function KeyPane({ subscriptions, runningId }: { subscriptions: SubscriptionView[]; runningId: string | null }): React.JSX.Element {
  const many = subscriptions.length > 1
  // The page of keys (the pager keeps the carousel's dots turning).
  const [page, setPage] = useState(0)
  // The pager's stock over the navigator (App.tsx, #key-foot), when several keys stand. The
  // lookup is a layout effect: the portal must be in place before the first paint, or the dots
  // paint one frame inline, jolting the split (the flash on entering the tab).
  const [foot, setFoot] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => setFoot(document.getElementById('key-foot')), [])

  const at = Math.min(page, subscriptions.length - 1)

  const controls = many && (
    <div className="key-dots" role="group" aria-label="Листать ключи">
      <IconButton icon="chevron" className="key-turn key-turn-prev" label="Предыдущий ключ" disabled={at === 0} onClick={() => setPage(at - 1)} />
      {subscriptions.map((sub, i) => (
        <button
          key={sub.id}
          type="button"
          className={`key-dot${i === at ? ' key-dot-on' : ''}`}
          aria-label={sub.name || `Мастер-ключ ${i + 1}`}
          aria-current={i === at || undefined}
          title={sub.name || undefined}
          onClick={() => setPage(i)}
        />
      ))}
      <IconButton icon="chevron" className="key-turn key-turn-next" label="Следующий ключ" disabled={at === subscriptions.length - 1} onClick={() => setPage(at + 1)} />
    </div>
  )

  return (
    <>
      <div className="tunnels-pane tunnels-pane-servers key-pane">
        {/* The full cards, as the single column keeps them: devices inside, the actions under. */}
        <div className="key-panes">
          {subscriptions.map((sub, i) => (
            <div className={`pane-page${i === at ? ' pane-page-on' : ''}`} key={sub.id} hidden={i !== at}>
              <KeySection sub={sub} running={runningId === sub.id} />
            </div>
          ))}
        </div>
      </div>

      {/* The keys' pager keeps its post over the navigator, as the carousel leaves it. */}
      {controls && (foot ? createPortal(controls, foot) : controls)}
    </>
  )
}

function KeySection({ sub, running, shown = true, slots }: { sub: SubscriptionView; running: boolean; shown?: boolean; slots?: SplitSlots }): React.JSX.Element {
  // The last known list stands at once; the fresh one replaces it when the server answers.
  const [info, setInfo] = useState<KeyDevices | null>(() => cachedDevices(sub.id))
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [unbinding, setUnbinding] = useState(false)
  const [wait, setWait] = useState(UNBIND_DELAY)
  const [adding, setAdding] = useState(false)

  // The countdown runs while the question is open, and starts over each time it is asked.
  useEffect(() => {
    if (!confirming) return
    setWait(UNBIND_DELAY)
    const t = setInterval(() => setWait((n) => Math.max(0, n - 1)), 1000)
    return () => clearInterval(t)
  }, [confirming])

  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      setInfo(await loadDevices(sub.id, window.awg.getKeyDevices))
      setError(null)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setLoading(false)
    }
  }, [sub.id])

  // Once on opening, and again whenever the server has just been heard from (a refresh, a poll).
  useEffect(() => {
    void load()
  }, [load, sub.checkedAt])

  async function refresh(): Promise<void> {
    setRefreshing(true)
    try {
      await window.awg.refreshSubscription(sub.id)
    } finally {
      setRefreshing(false)
    }
  }

  async function unbind(): Promise<void> {
    setUnbinding(true)
    try {
      // The bar in the dialog gives up the slot before the key goes: once it does, this page is left at once.
      await new Promise((r) => setTimeout(r, UNBIND_BAR_MS))
      await window.awg.removeSubscription(sub.id)
      // The key leaves the state, and the page goes back to the servers by itself.
    } catch (e) {
      setConfirming(false)
      setError(errorText(e))
    } finally {
      setUnbinding(false)
    }
  }

  // One clock for the card's quiet lines: the period's capsule, the state capsule, «Проверено», the devices'.
  const now = useNow(sub.limits?.expiresAt ?? null)
  const used = info ? Math.min(100, Math.round((info.devices.length / Math.max(1, info.limit)) * 100)) : 0
  // More places are bought on the MA7 account the key was issued to («Устройства», KeysDialog): only for the
  // account's own key (MA7 raises the limit of that one alone), only with its access token, and not while
  // «Профиль» last saw the subscription unpaid — MA7 would only say so.
  const login = sub.login
  const canAdd = login !== undefined && ownKey(sub) && hasAccessToken(login) && (cachedProfile(login)?.profile.status ?? 'active') === 'active'
  const full = info !== null && info.devices.length >= info.limit
  // The split keeps the card's own goods (the head, the warnings, the actions) in the left pane and
  // sends the devices' list to the right pane's pile — shown's key only; the others keep their
  // portals off, one master of the strip's count at a time.
  const split = slots !== undefined
  const devicesPane = split && shown && slots && slots.pane ? (
    createPortal(
      info ? (
        <div className="key-devices-stack">
          <div className="key-meter" role="presentation">
            <span className={used >= 100 ? 'key-meter-full' : undefined} style={{ width: `${used}%` }} />
          </div>
          <ul className="key-devices" aria-label="Устройства мастер-ключа" aria-busy={loading || undefined}>
            {info.devices.map((d) => (
              <DeviceRow key={d.id} device={d} now={now} />
            ))}
          </ul>
        </div>
      ) : loading ? (
        <p className="hint">Загрузка…</p>
      ) : null,
      slots.pane
    )
  ) : null
  const devicesCount = split && shown && slots && slots.count && info ? (
    createPortal(
      <span>
        {info.devices.length} из {info.limit}
      </span>,
      slots.count
    )
  ) : null
  const devicesAdd = split && shown && slots && slots.add && canAdd && info ? (
    createPortal(
      <IconButton icon="plus" tone="accent" className="icon-btn server-bar-add" label="Добавить места" onClick={() => setAdding(true)} />,
      slots.add
    )
  ) : null
  return (
    <>
      <section className="settings-group key-card" aria-labelledby={`key-${sub.id}`}>
        <header className="key-head">
          <div className="key-head-main">
            <h2 id={`key-${sub.id}`} className="key-name">
              {sub.name || 'Мастер-ключ'}
            </h2>
            <KeyCapsules sub={sub} now={now} />
          </div>
          {sub.limits && <KeyTraffic limits={sub.limits} now={now} />}
          <p className="key-checked">{sub.checkedAt ? `Проверено ${formatAgo(sub.checkedAt / 1000, now)}` : 'Ещё не проверялся'}</p>
          {sub.status === 'offline' && sub.checkedAt > 0 && <GraceNote left={sub.checkedAt + OFFLINE_GRACE_MS - now} />}
        </header>

        {/* In the split the devices' head and meter ride the pane's floor strip and the pile, not
           this card: the count stands in the strip, the list in the right pane. */}
        {(!split || !slots) && (
          <>
            <div className="key-devices-head">
              <h3 className="key-devices-title">Устройства</h3>
              {info && (
                <span className="key-devices-side">
                  <span className="key-devices-count" title="Занято мест из лимита ключа">
                    {info.devices.length} из {info.limit}
                  </span>
                  {canAdd && <IconButton icon="plus" tone="accent" className="fact-add" label="Добавить места" onClick={() => setAdding(true)} />}
                </span>
              )}
            </div>
            {info && (
              <div className="key-meter" role="presentation">
                <span className={used >= 100 ? 'key-meter-full' : undefined} style={{ width: `${used}%` }} />
              </div>
            )}
            <ul className="key-devices" aria-label="Устройства мастер-ключа" aria-busy={loading || undefined}>
              {info?.devices.map((d) => (
                <DeviceRow key={d.id} device={d} now={now} />
              ))}
            </ul>
            {!info && loading && <p className="hint">Загрузка…</p>}
          </>
        )}
        {full && canAdd && (
          // The moment a place is wanted: the next device would be turned away.
          <div className="key-full" role="status">
            <span>Все места заняты — новое устройство не подключится.</span>
            <Button variant="tonal" icon="plus" onClick={() => setAdding(true)}>
              Добавить
            </Button>
          </div>
        )}
        {error && <p className="form-error key-error"><ErrorText text={error} /></p>}

        <div className="key-actions">
          <Button variant="tonal" disabled={refreshing} onClick={() => void refresh()}>
            {refreshing ? 'Обновляю…' : 'Обновить настройки'}
          </Button>
          <Button variant="danger" icon="trash" disabled={running} onClick={() => setConfirming(true)}>
            Отвязать это устройство
          </Button>
        </div>
        {running && <p className="key-note">Чтобы отвязать устройство, сначала отключитесь от серверов ключа.</p>}
      </section>

      {/* The split's goods: the count and the add circle ride the strip on the floor, the devices'
         list stands in the right pane's pile. */}
      {devicesCount}
      {devicesAdd}
      {devicesPane}

      {/* A place bought shows at once: the server raises the key's limit as MA7 issues the keys. */}
      {adding && login && <KeysDialog login={login} keys={info?.limit ?? 0} onClose={() => setAdding(false)} onChanged={() => void load()} />}

      {confirming && (
        <Dialog
          title="Отвязать это устройство?"
          fluid
          onClose={() => !unbinding && setConfirming(false)}
          actions={
            <>
              <Button variant="tonal" disabled={unbinding} onClick={() => setConfirming(false)}>
                Оставить
              </Button>
              <Button variant="danger" icon="trash" disabled={unbinding || wait > 0} onClick={() => void unbind()}>
                {wait > 0 ? `Отвязать (${wait})` : 'Отвязать'}
              </Button>
            </>
          }
        >
          <p>
            Сервер забудет этот компьютер, а место в лимите освободится. Серверы ключа «{sub.name}» и их ключи
            удалятся с компьютера. Чтобы вернуть их, понадобится ссылка sen:// снова.
          </p>
          {info && (
            <BindingsBar
              from={info.devices.length}
              to={unbinding ? Math.max(0, info.devices.length - 1) : info.devices.length}
              limit={info.limit}
            />
          )}
        </Dialog>
      )}
    </>
  )
}
