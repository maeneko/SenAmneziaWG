import { useEffect, useRef, useState } from 'react'
import { Button, Icon } from './ui'

interface RoutingActiveCardProps {
  /** The set the rules in force came from. */
  name: string
  /** What those rules count as — «1700 сайтов · 83 приложения» — or what they do when there is nothing to count. */
  summary: string
  /** The way into «Конфигурация»: the set is changed there, not here. */
  onConfigure: () => void
}

/**
 * The «Маршрутизация» dialog while a saved set is in force: the set itself, one card that owns the way into
 * «Конфигурация», instead of the free editor — as the phone shows it. The rules are not edited here at all:
 * anything typed in the editor would leave the set behind, so the card says where the set changes instead.
 */
export function RoutingActiveCard({ name, summary, onConfigure }: RoutingActiveCardProps): React.JSX.Element {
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
    <div className="route-set-card">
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
      <Button variant="tonal" icon="sliders" block onClick={onConfigure}>
        Конфигурация
      </Button>
      <p className="route-set-note">
        Набор меняется только в «Конфигурации». Для ручной правки нажмите там «По умолчанию».
      </p>
    </div>
  )
}
