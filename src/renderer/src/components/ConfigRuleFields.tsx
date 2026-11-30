import { useLayoutEffect, useRef, useState } from 'react'
import { MAX_ROUTING_RULES, parseRoutingLine, parseSites, RULE_PREFIXES } from '@shared/routingRules'
import { pluralApps, pluralSites } from '../lib/format'
import { Icon } from './ui'

/*
 * The lists of «Простой» as both places draw them: the rules' own dialog over the page and the form that makes a
 * set out of them. One markup, one set of counters, one rhythm — a change here is a change in both.
 *
 * Each list is a card of entries, the way the phone draws it: a muted head with the count, the way to add on top
 * of the card (so a long list never pushes the field away), then the values, one row each. A value is added by
 * Enter, by the «+», or by pasting a whole list; the field keeps the focus, so several are typed in a row.
 */

/** The three lists, as «Простой» holds them: one value per entry, exactly as it was typed. */
export interface RuleDraft {
  through: string[]
  bypass: string[]
  block: string[]
}

/** How many entries a card shows before «Показать все». */
const SHOWN = 5

const SITE_ERROR = 'Не похоже на сайт: нужно хотя бы две части, например example.com'
const DUPLICATE = 'Уже есть в этом списке'
const FULL = `Список заполнен: не больше ${MAX_ROUTING_RULES}`

/** `processName:Telegram` — the one prefix the desktop draws as a program rather than a site. */
const APP_LINE = /^processName\s*:\s*(.*)$/i

/** A typed value read as entries: never an empty one, and never a refused one standing beside its reason. */
type Entry = { values: string[] } | { error: string }

/**
 * What one line of the add field makes: a site (a link or a bare address is taken as its site or network), a
 * prefixed line kept exactly as typed, or why neither. Several bare values in one line are all of them, since a
 * pasted line often carries a few.
 */
function entryOf(raw: string): Entry {
  const text = raw.trim()
  if (!text) return { values: [] }
  const colon = text.indexOf(':')
  const prefix = colon > 0 ? text.slice(0, colon).trim().toLowerCase() : ''
  if (RULE_PREFIXES.some((p) => p.toLowerCase() === prefix)) {
    const parsed = parseRoutingLine(text)
    return parsed.rule ? { values: [text] } : { error: parsed.error ?? SITE_ERROR }
  }
  const values: string[] = []
  for (const token of text.split(/[\s,;]+/).filter(Boolean)) {
    const parsed = parseRoutingLine(token)
    if (parsed.rule) {
      values.push(parsed.rule.value)
      continue
    }
    // A link, or a site with a path or a port: the site is what the rules keep.
    const { sites } = parseSites(token)
    if (sites.length !== 1) return { error: SITE_ERROR }
    values.push(sites[0])
  }
  return { values }
}

/** What makes two entries the same one: a domain reads without its case, a prefixed line exactly as it is. */
function keyOf(value: string): string {
  const app = APP_LINE.exec(value)
  if (app) return `app\u0000${app[1].trim()}`
  const parsed = parseRoutingLine(value)
  return parsed.rule ? `${parsed.rule.kind}\u0000${parsed.rule.value}` : value
}

/** «3 сайта», «2 сайта, 1 приложение», «0»: the head's counter. */
function countText(values: readonly string[]): string {
  const apps = values.filter((value) => APP_LINE.test(value)).length
  const sites = values.length - apps
  const parts: string[] = []
  if (sites > 0) parts.push(pluralSites(sites))
  if (apps > 0) parts.push(pluralApps(apps))
  return parts.length ? parts.join(', ') : '0'
}

/**
 * The card's height follows its content instead of jumping to it: a value added, a list unfolded, a block opened.
 * The same flow the dialog itself plays (320ms), a step shorter — a card is one part of a page, not the page.
 */
function useHeightFlow<T extends HTMLElement>(): React.RefObject<T | null> {
  const ref = useRef<T>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let settled = el.offsetHeight
    let timer = 0
    const reset = (): void => {
      el.style.height = ''
      el.style.overflowY = ''
      el.style.transition = ''
    }
    const observer = new ResizeObserver(() => {
      const to = el.offsetHeight
      // A height of ours is still on the element: the observer is watching its own animation.
      if (el.style.height) return
      if (!settled || Math.abs(settled - to) < 1 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        settled = to
        return
      }
      const from = settled
      settled = to
      el.style.height = `${from}px`
      el.style.overflowY = 'hidden'
      void el.offsetHeight // the browser takes the old height first, or there is nothing to move from
      el.style.transition = 'height 180ms cubic-bezier(0.2, 0, 0, 1)'
      el.style.height = `${to}px`
      window.clearTimeout(timer)
      timer = window.setTimeout(reset, 220)
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
      window.clearTimeout(timer)
    }
  }, [])
  return ref
}

/** One value: a site on one line, a program with the line it is stored as under its name, a repeat's warning under it. */
function RuleRow({ value, disabled, warn, onRemove }: {
  value: string
  disabled: boolean
  warn: string | null
  onRemove: () => void
}): React.JSX.Element {
  const app = APP_LINE.exec(value)
  return (
    <li className="rule-row">
      <span className="rule-row-text">
        {app ? (
          <>
            <span className="rule-row-label" title={value}>
              {app[1].trim()}
            </span>
            <span className="rule-row-sub mono" title={value}>
              {value}
            </span>
          </>
        ) : (
          <span className="rule-row-label" title={value}>
            {value}
          </span>
        )}
        {warn && <span className="rule-row-warn">{warn}</span>}
      </span>
      <button type="button" className="rule-remove sl" aria-label={`Убрать ${value}`} disabled={disabled} onClick={onRemove}>
        <Icon name="close" size={18} />
      </button>
    </li>
  )
}

/** One list of the rules: its head with the count, the card, the way to add on top, and the values under it. */
function RuleCard({ title, id, hint, values, used, disabled, warnFor, onAdd, onRemove }: {
  /** The field's and the messages' ids' stem: `config-rule-through`. */
  id: string
  title: string
  hint: string
  values: string[]
  /** The rules the three lists hold together: past the cap nothing more is taken. */
  used: number
  disabled: boolean
  warnFor: (value: string) => string | null
  onAdd: (values: string[]) => void
  onRemove: (value: string) => void
}): React.JSX.Element {
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [all, setAll] = useState(false)
  const flow = useHeightFlow<HTMLDivElement>()
  const errorId = `${id}-error`
  const shown = all ? values : values.slice(0, SHOWN)

  /**
   * The field emptied into the list: every line is read in its turn, and the first one that is not taken stays in
   * the field with its reason, so a pasted list never loses a value without saying which.
   */
  const add = (raw: string): void => {
    if (disabled) return
    const parts = raw.split(/\r?\n/).map((part) => part.trim()).filter(Boolean)
    if (!parts.length) return
    const seen = new Set(values.map(keyOf))
    const fresh: string[] = []
    let refusal: string | null = null
    let rest: string[] = []
    for (let i = 0; i < parts.length && refusal === null; i++) {
      const made = entryOf(parts[i])
      if ('error' in made) {
        refusal = made.error
        rest = parts.slice(i)
        break
      }
      for (const value of made.values) {
        if (seen.has(keyOf(value))) {
          refusal = DUPLICATE
          break
        }
        if (used + fresh.length >= MAX_ROUTING_RULES) {
          refusal = FULL
          break
        }
        seen.add(keyOf(value))
        fresh.push(value)
      }
      if (refusal !== null) rest = parts.slice(i)
    }
    if (fresh.length) onAdd(fresh)
    setText(refusal === null ? '' : rest.join('\n'))
    setError(refusal)
  }

  return (
    <div className="rule-group">
      <div className="rule-head">
        <span className="rule-title">{title}</span>
        <span className="rule-count">{countText(values)}</span>
      </div>
      <div className="rule-card" ref={flow}>
        <div className="rule-add">
          <textarea
            id={id}
            className="input mono rule-add-input"
            rows={1}
            value={text}
            placeholder="example.com"
            readOnly={disabled}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            aria-label={`Новая запись в «${title}»`}
            aria-invalid={error !== null || undefined}
            aria-describedby={`${id}-hint${error !== null ? ` ${errorId}` : ''}`}
            onChange={(e) => {
              setText(e.target.value)
              setError(null)
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
              e.preventDefault()
              add(text)
            }}
            onPaste={(e) => {
              const pasted = e.clipboardData.getData('text')
              // One value goes in the field as it always does; a list is the point of a desktop — it is split.
              if (!/[\r\n]/.test(pasted)) return
              e.preventDefault()
              add(pasted)
            }}
          />
          <button
            type="button"
            className="rule-add-btn sl"
            aria-label={`Добавить в «${title}»`}
            disabled={disabled || text.trim() === ''}
            onClick={() => add(text)}
          >
            <Icon name="plus" size={20} />
          </button>
        </div>
        <span className="visually-hidden" id={`${id}-hint`}>
          {hint}
        </span>
        {error !== null && (
          <p className="rule-error" id={errorId} role="alert">
            {error}
          </p>
        )}
        {values.length > 0 && (
          <>
            <div className="rule-divider" aria-hidden="true" />
            <ul className="rule-list" aria-label={title}>
              {shown.map((value) => (
                <RuleRow
                  key={value}
                  value={value}
                  disabled={disabled}
                  warn={warnFor(value)}
                  onRemove={() => onRemove(value)}
                />
              ))}
            </ul>
            {values.length > SHOWN && (
              <button type="button" className="rule-more sl" aria-expanded={all} onClick={() => setAll(!all)}>
                <span>{all ? 'Свернуть' : `Показать все (${values.length})`}</span>
                <Icon name="chevron" size={16} className={`rule-chevron${all ? '' : ' rule-chevron-down'}`} />
              </button>
            )}
          </>
        )}
      </div>
    </div>
  )
}

/** «Блокировать» with nothing in it: one row that opens the list, so an unused third list takes one line, not a card. */
function BlockFold({ count, disabled, onOpen }: {
  count: string
  disabled: boolean
  onOpen: () => void
}): React.JSX.Element {
  return (
    <div className="rule-group">
      <button type="button" className="rule-fold sl" aria-expanded={false} disabled={disabled} onClick={onOpen}>
        <span className="rule-fold-title">Блокировать</span>
        <span className="rule-fold-dot" aria-hidden="true">
          ·
        </span>
        <span className="rule-fold-count">{count}</span>
        <Icon name="chevron" size={18} className="rule-chevron rule-chevron-down" />
      </button>
    </div>
  )
}

/**
 * The three lists: «Через VPN», «В обход VPN» and «Блокировать» — the last one folded while it holds nothing, so an
 * unused list never takes the room of the two that work. It opens on a click, and finds itself open as soon as a
 * value is in it: a set that blocks something must show what it blocks.
 */
export function RuleFields({ idPrefix, rules, showBlock, disabled, onChange }: {
  /** The ids' stem: two forms are never on screen together, but their labels stay their own. */
  idPrefix: string
  rules: RuleDraft
  showBlock: boolean
  disabled: boolean
  onChange: (key: keyof RuleDraft, values: string[]) => void
}): React.JSX.Element {
  // Opened by hand and never folded back: it is a list now, not a line of the form.
  const [blockOpen, setBlockOpen] = useState(false)
  const total = rules.through.length + rules.bypass.length + rules.block.length
  /** A value in a list that is matched later: a warning on the row, not a refusal — the person may want both. */
  const warnFor = (key: keyof RuleDraft) => (value: string): string | null => {
    const same = (line: string): boolean => keyOf(line) === keyOf(value)
    if (key !== 'through' && rules.through.some(same)) return 'уже есть в «Через VPN»: сработает он'
    if (key === 'block' && rules.bypass.some(same)) return 'уже есть в «В обход VPN»: сработает он'
    return null
  }
  const card = (key: keyof RuleDraft, title: string, hint: string): React.JSX.Element => (
    <RuleCard
      key={key}
      id={`${idPrefix}-${key}`}
      title={title}
      hint={hint}
      values={rules[key]}
      used={total}
      disabled={disabled}
      warnFor={warnFor(key)}
      onAdd={(values) => onChange(key, [...rules[key], ...values])}
      onRemove={(value) => onChange(key, rules[key].filter((line) => line !== value))}
    />
  )
  return (
    <>
      {card('through', 'Через VPN', 'Сайты, которые идут через туннель')}
      {card('bypass', 'В обход VPN', 'Сайты, которые идут напрямую')}
      {showBlock || blockOpen ? (
        card('block', 'Блокировать', 'Сайты, которые не открываются')
      ) : (
        <BlockFold count={countText(rules.block)} disabled={disabled} onOpen={() => setBlockOpen(true)} />
      )}
    </>
  )
}

/** «Загрузить файл» as a row of the settings, as «Обои» stands in them: the square is its picture. */
export function RulesFileRow({ onLoad, disabled }: { onLoad: () => void; disabled: boolean }): React.JSX.Element {
  return (
    <button
      type="button"
      className="config-act"
      onClick={onLoad}
      disabled={disabled}
      aria-label="Загрузить файл"
    >
      <span className="config-act-text">
        <span className="config-act-title">Загрузить файл</span>
        <span className="config-act-hint">Правила маршрутизации из .json</span>
      </span>
      <span className="config-act-square" aria-hidden="true">
        <Icon name="download" />
      </span>
    </button>
  )
}
