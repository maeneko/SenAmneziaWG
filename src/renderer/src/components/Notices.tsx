import { useCallback, useEffect, useRef, useState } from 'react'
import type { AppNotice } from '@shared/types'
import { orderNotices } from '../lib/notices'
import type { View } from './BottomNav'
import { Button, Icon, IconButton, type IconName } from './ui'

/** How long a closed card takes to fold away (app.css, .notice-card-leaving). */
const LEAVE_MS = 220

const ICON: Record<AppNotice['tone'], IconName> = { info: 'info', success: 'check', warn: 'alert', error: 'alert' }

/** The notifications of the main screen, most important first; kept up to date by the main process. */
export function useNotices(): AppNotice[] {
  const [notices, setNotices] = useState<AppNotice[]>([])
  useEffect(() => {
    let live = true
    void window.awg.getNotices().then((n) => live && setNotices(n))
    const off = window.awg.onNotices(setNotices)
    return () => {
      live = false
      off()
    }
  }, [])
  return orderNotices(notices)
}

/**
 * The notifications behind the bell in the window's chrome: the button carries how many there are, and the panel
 * unfolds under it, over the page — never in its flow. The app's own warnings stand on the page themselves.
 */
export function Notices({ notices, onNavigate }: {
  notices: AppNotice[]
  onNavigate: (view: View) => void
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const [leaving, setLeaving] = useState<Set<string>>(new Set())
  const [refreshing, setRefreshing] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const bell = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)

  // The last one closed: nothing left to open.
  useEffect(() => {
    if (!notices.length) setOpen(false)
  }, [notices.length])

  // A closed card stays folded until the list without it comes: let go sooner, it would show again for a moment.
  const ids = notices.map((n) => n.id).join('\n')
  useEffect(() => {
    const present = new Set(ids.split('\n'))
    setLeaving((s) => ([...s].every((id) => present.has(id)) ? s : new Set([...s].filter((id) => present.has(id)))))
  }, [ids])

  const close = useCallback((restoreFocus = true): void => {
    setOpen(false)
    // Back to the button the panel came from — unless the bell is gone with the last notice. A frame later: a click
    // on the bare page would blur the button again after this handler.
    if (restoreFocus && notices.length) requestAnimationFrame(() => bell.current?.focus())
  }, [notices.length])

  useEffect(() => {
    if (!open) return
    panel.current?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    // A click anywhere outside the bell and its panel folds it; a click on another action keeps its own focus.
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Element | null
      if (!target || root.current?.contains(target)) return
      close(target.closest('button, a, input, select, textarea, [tabindex]') === null)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onDown)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onDown)
    }
  }, [open, close])

  if (!notices.length) return null
  const count = notices.length
  const dismiss = (id: string): void => {
    setLeaving((s) => new Set(s).add(id))
    setTimeout(() => {
      // Gone from the list, it is let go there (above); refused, it comes back.
      void window.awg.dismissNotice(id).catch(() =>
        setLeaving((s) => {
          const next = new Set(s)
          next.delete(id)
          return next
        })
      )
    }, LEAVE_MS)
  }
  const refresh = (): void => {
    setRefreshing(true)
    void window.awg.refreshNotices().finally(() => setRefreshing(false))
  }
  const go = (view: View): void => {
    close()
    onNavigate(view)
  }
  // The important ones under a heading of their own, only when there is something else to set them apart from.
  const high = notices.filter((n) => n.priority === 'high')
  const rest = notices.filter((n) => n.priority !== 'high')
  // Keyed by kind, not by whether there are headings, so the group that stays is the same one and nothing remounts.
  // A group whose every card is closing folds away whole, and the other one's heading with it — it has nothing to
  // be set apart from any more.
  const gone = (items: AppNotice[]): boolean => items.every((n) => leaving.has(n.id))
  const groups =
    high.length && rest.length
      ? [
          { key: 'high', title: 'Важное', items: high, leaving: gone(high), titleLeaving: gone(high) || gone(rest) },
          { key: 'rest', title: 'Остальные', items: rest, leaving: gone(rest), titleLeaving: gone(high) || gone(rest) }
        ]
      : [{ key: high.length ? 'high' : 'rest', title: null, items: notices, leaving: false, titleLeaving: false }]

  const card = (n: AppNotice): React.JSX.Element => (
    <li key={n.id} className={`notice-card notice-card-${n.tone}${leaving.has(n.id) ? ' notice-card-leaving' : ''}`}>
      <div className="notice-card-inner">
        <span className="notice-card-icon" aria-hidden="true">
          <Icon name={ICON[n.tone]} size={18} />
        </span>
        <div className="notice-card-body">
          <p className="notice-card-title">{n.title}</p>
          {n.text && <p className="notice-card-text">{n.text}</p>}
          {n.action && (
            <Button className="notice-card-action" variant="text" onClick={() => go(n.action!.view)}>
              {n.action.label}
            </Button>
          )}
        </div>
        {n.dismissible && <IconButton className="notice-card-close" icon="close" label="Закрыть уведомление" onClick={() => dismiss(n.id)} />}
      </div>
    </li>
  )

  return (
    <div className="notices" ref={root}>
      {/* The badge sits beside the button, not inside it: the button's round clipping (.sl) would cut its corner. */}
      <span className="notices-bell-wrap">
        <button
          ref={bell}
          type="button"
          className="icon-btn sl notices-bell"
          aria-label="Уведомления"
          aria-expanded={open}
          aria-controls={open ? 'notices-panel' : undefined}
          onClick={() => (open ? close() : setOpen(true))}
        >
          <Icon name="bell" size={22} />
        </button>
        <span className="notices-count" aria-hidden="true">
          {count > 9 ? '9+' : count}
        </span>
      </span>

      {open && (
        <div id="notices-panel" ref={panel} className="notices-panel" role="dialog" aria-label="Уведомления" tabIndex={-1}>
          <div className="notices-panel-head">
            <h2 className="notices-panel-title">Уведомления</h2>
            <div className="notices-panel-actions">
              <IconButton
                className={refreshing ? 'notices-refreshing' : undefined}
                icon="refresh"
                label="Обновить"
                disabled={refreshing}
                onClick={refresh}
              />
              <IconButton icon="chevron" label="Свернуть" onClick={() => close()} />
            </div>
          </div>
          {groups.map((g) => (
            <section key={g.key} className={`notices-group${g.leaving ? ' notices-group-leaving' : ''}`} aria-label={g.title ?? undefined}>
              <div className="notices-group-inner">
                {g.title && <h3 className={`notices-group-title${g.titleLeaving ? ' notices-group-title-leaving' : ''}`}>{g.title}</h3>}
                <ul className="notices-list">{g.items.map(card)}</ul>
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  )
}
