import { useEffect, useRef, useState } from 'react'
import { Button, Icon } from './ui'

/** The id the actions that cannot act point their `aria-describedby` at. */
export const LOCKED_ID = 'route-locked'
/** What the plate says: one short line, and the why of it in the tooltip. */
export const LOCKED_TEXT = 'Отключите VPN, чтобы изменить маршрутизацию.'
/** Why the routing waits for the tunnel to go down: the same words wherever the actions stand. */
export const LOCKED_HINT =
  'Правила применяются при подключении: пока VPN включён, их можно посмотреть, но не изменить.'

/**
 * The plate over a page or a dialog whose actions are off while the tunnel is up: the app's own informing notice —
 * the same ground, the same row — with the mark and the one line, and no action of its own. The whole of the why
 * is in the tooltip, so the line stays a line.
 */
export function RoutingLocked({ id = LOCKED_ID }: { id?: string }): React.JSX.Element {
  return (
    <div className="notice notice-info route-locked" id={id} role="status" title={LOCKED_HINT}>
      <span className="route-locked-text">
        <Icon name="info" size={18} />
        <span>{LOCKED_TEXT}</span>
      </span>
    </div>
  )
}

interface RoutingActiveCardProps {
  /** The set the rules in force came from. */
  name: string
  /** What those rules count as — «1700 сайтов · 83 приложения» — or what they do when there is nothing to count. */
  summary: string
  /** The way into «Конфигурация»: the set is changed there, not here. */
  onConfigure: () => void
  /** The tunnel is up: the rules wait for the next connection, so the way in says so and does nothing. */
  locked?: boolean
}

/**
 * The «Маршрутизация» dialog while a saved set is in force: the set itself, one card that owns the way into
 * «Конфигурация», instead of the free editor — as the phone shows it. The rules are not edited here at all:
 * anything typed in the editor would leave the set behind, so the card says where the set changes instead.
 * With the tunnel up the card keeps its shape — the plate above it says why, and its button is off.
 */
export function RoutingActiveCard({ name, summary, onConfigure, locked = false }: RoutingActiveCardProps): React.JSX.Element {
  // The name's tooltip stands only while the name has to be cut, as the main screen's chip does.
  const nameEl = useRef<HTMLParagraphElement>(null)
  const [nameCut, setNameCut] = useState(false)
  useEffect(() => {
    const el = nameEl.current
    if (!el) {
      setNameCut(false)
      return
    }
    const check = (): void => setNameCut(el.scrollWidth > el.clientWidth + 1)
    check()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(check)
    observer.observe(el)
    return () => observer.disconnect()
  }, [name])

  return (
    /* A pointer over a disabled button shows no tooltip in Chromium: the why is on the card, which keeps its own
       size and place whether the button can be pressed or not. The plate itself is the dialog's, above both
       faces of it — the card and the free editor. */
    <div className="route-set-card" title={locked ? LOCKED_HINT : undefined}>
      <div className="route-set-head">
        <span className="route-set-mark" aria-hidden="true">
          <Icon name="sliders" size={22} />
        </span>
        <div className="route-set-title">
          <p className="route-set-name" ref={nameEl} title={nameCut ? name : undefined}>
            {name}
          </p>
          <p className="route-set-meta">{summary}</p>
        </div>
      </div>
      <Button
        className="route-set-config"
        variant="tonal"
        icon="sliders"
        block
        disabled={locked}
        aria-describedby={locked ? LOCKED_ID : undefined}
        title={locked ? LOCKED_HINT : undefined}
        onClick={onConfigure}
      >
        Конфигурация
      </Button>
      <p className="route-set-note">Набор меняется только в «Конфигурации». Для ручной правки нажмите там «По умолчанию».</p>
    </div>
  )
}
