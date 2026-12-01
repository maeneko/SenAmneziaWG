import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  CONFIG_BUNDLE_FORMAT,
  CONFIG_BUNDLE_VERSION,
  CONFIG_PROFILE_NAME_MAX,
  type ConfigFileResult,
  type ConfigProfileView,
  type ConfigResult,
  type ConfigState
} from '@shared/configBundle'
import { SIMPLE_KINDS, parseRoutingLine, parseSites, routingSummary, sanitizeRouting } from '@shared/routingRules'
import { errorText } from '../lib/errors'
import { formatDate } from '../lib/format'
import { Dialog } from './Dialog'
import { LOCKED_ID, RoutingLocked } from './RoutingActiveCard'
import { RuleFields, type RuleDraft } from './ConfigRuleFields'
import { ErrorText } from './ErrorText'
import { Button, Icon, IconButton, type IconName } from './ui'

/*
 * «Маршрутизация → Конфигурация»: the named sets the rules are kept as, and one editor for all of them — a new set,
 * a saved one, or the rules the settings hold with no set behind them. The editor's «Простой» is the sites that go
 * through the VPN and the sites that go past it, its «Продвинутый» the JSON they are stored as; both write one
 * draft, so switching between them loses nothing. The draft is local: nothing reaches the main process until
 * «Применить»/«Сохранить», and «изменено» stands on it until then.
 */

/** A line of the editor, its gutter number and the mark under an error: all three count on this. */
const LINE = 20
/** Where the first line starts under the editor's border (the textarea's own top padding). */
const PAD_Y = 10
/** Past this many lines the gutter is not drawn: the rules are dozens of lines, thousands would only slow typing. */
const LINES_MAX = 2000
/** The most a dropped file may weigh: the same 1 MiB the main process refuses «Загрузить файл…» over. */
const FILE_MAX = 1024 * 1024
/** The name's own refusal: it stands under the field, not over the lists. */
const EMPTY_NAME = 'Введите имя набора'
/** The name an imported file opens with when it has none of its own: the app's own export is one of those. */
const IMPORT_NAME = 'Импорт'

/** A failure the page shows: the sentence, the place in the text, and the text it was said about. */
interface Problem {
  text: string
  line?: number
  column?: number
  /** The editor's text at the attempt: the line is marked only while that is still what is on screen. */
  at?: string
}

/** The request in flight; one at a time, and every button waits for it. */
type Busy = 'apply' | 'create' | 'load' | 'save' | 'clear-set' | 'delete'

/** The editor's two tabs: the three lists, or the rules' own text. */
type Mode = 'simple' | 'advanced'

const MODES: { key: Mode; label: string }[] = [
  { key: 'simple', label: 'Простой' },
  { key: 'advanced', label: 'Продвинутый' }
]

/**
 * The one editor, opened on one of three things. `text` is the draft it took and «Откатить» goes back to, `name`
 * the name field's own; `from` is the set being changed — its `from` for the save, and its name in the title.
 * «Правила по умолчанию» have no name field at all, and `file` keeps the whole settings file a save writes into.
 */
interface Editing {
  kind: 'default' | 'set' | 'new'
  from?: string
  file?: string
  name: string
  text: string
}

/** «строка 4, символ 3», as the brief puts it; nothing when there is no place to name. */
function positionOf({ line, column }: Problem): string {
  const parts: string[] = []
  if (line !== undefined) parts.push(`строка ${line}`)
  if (column !== undefined) parts.push(`символ ${column}`)
  return parts.join(', ')
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The rules inside the JSON the page was given. The main process hands the `routing` object itself; a settings
 * file (and the lab) keeps it under `routing`. Both are read, and `wrapped` says which one it was, so a write
 * puts the rules back where they came from.
 */
function rulesIn(json: string): { routing: Record<string, unknown>; outer: Record<string, unknown>; wrapped: boolean } | null {
  try {
    const parsed: unknown = JSON.parse(json)
    if (!isRecord(parsed)) return null
    if (isRecord(parsed.routing)) return { routing: parsed.routing, outer: parsed, wrapped: true }
    return { routing: parsed, outer: parsed, wrapped: false }
  } catch {
    return null
  }
}

/** `routing` of a settings file, as the editor shows it: the rules themselves, pretty-printed. */
function routingOf(json: string): string {
  return JSON.stringify(rulesIn(json)?.routing ?? {}, null, 2)
}

/** The `routing` itself, for the page that mirrors it; undefined when the file cannot be read. */
function readRouting(json: string): unknown {
  return rulesIn(json)?.routing
}

/** The JSON with its rules replaced by the edited ones; null when it cannot be read. */
function withRouting(json: string, routing: unknown): string | null {
  const found = rulesIn(json)
  if (!found) return null
  return JSON.stringify(found.wrapped ? { ...found.outer, routing } : routing, null, 2)
}

/** 1-based line and column of a 0-based offset. */
function positionAt(text: string, offset: number): { line: number; column: number } {
  const stop = Math.max(0, Math.min(text.length, offset))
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

/** Where a broken text stopped: the place JSON.parse names, or the place its offset points at. */
function placeOf(text: string, message: string): { line: number; column: number } {
  const explicit = /line (\d+) column (\d+)/i.exec(message)
  if (explicit) return { line: Number(explicit[1]), column: Number(explicit[2]) }
  const offset = /position (\d+)/i.exec(message)
  return offset ? positionAt(text, Number(offset[1])) : { line: 1, column: 1 }
}

type ParsedRules = { ok: true; value: unknown } | { ok: false; error: string; line?: number; column?: number }

/**
 * The text read as rules: it has to be JSON, an object, and something `sanitizeRouting` takes — so a typo in
 * `final` or a list is refused here rather than quietly replaced by the defaults on the way in.
 */
function parseRules(text: string): ParsedRules {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, error: 'Не удалось разобрать JSON — проверьте запятые и кавычки', ...placeOf(text, message) }
  }
  if (!isRecord(value)) return { ok: false, error: 'Правила маршрутизации — объект JSON' }
  if (!sanitizeRouting(value)) return { ok: false, error: 'Не похоже на правила: проверьте final, mode и списки' }
  return { ok: true, value }
}

type DroppedFile = { text: string } | { error: string; line?: number; column?: number }

/**
 * A file dropped on the page or picked by «Файл…», as the editor takes it: a bundle gives up its `routing`,
 * pretty-printed; a settings file gives up the rules inside it; anything else is kept exactly as it was written.
 * Broken JSON is refused here, with its place — the editor is never filled with text that cannot be read.
 */
function droppedFile(raw: string): DroppedFile {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { error: 'Не удалось разобрать JSON — проверьте запятые и кавычки', ...placeOf(raw, message) }
  }
  if (isRecord(parsed) && parsed.format === CONFIG_BUNDLE_FORMAT) {
    if (parsed.version !== CONFIG_BUNDLE_VERSION) return { error: 'Файл сохранён другой версией SenAWG — обновите приложение' }
    if (!isRecord(parsed.routing)) return { error: 'В файле нет правил маршрутизации' }
    return { text: JSON.stringify(parsed.routing, null, 2) }
  }
  if (isRecord(parsed) && isRecord(parsed.routing)) return { text: JSON.stringify(parsed.routing, null, 2) }
  return { text: raw }
}

/**
 * The name a picked file comes with: its own, without the extension, the separators made words. The app's own
 * export — `senawg-routing-2026-12-01.json`, or `senawg-config-2026-12-01.json` — has nothing of its own in it,
 * so that one is «Импорт».
 */
function nameOfFile(fileName: string): string {
  const stem = fileName.replace(/\.json$/i, '').trim()
  const rest = stem
    .replace(/^senawg/i, '')
    .replace(/-?(routing|config)/i, ' ')
    .replace(/\d{4}-\d{2}-\d{2}/g, ' ')
    .replace(/[-_.\s]+/g, ' ')
    .trim()
  return (rest || IMPORT_NAME).slice(0, CONFIG_PROFILE_NAME_MAX)
}

const EMPTY_RULES: RuleDraft = { through: [], bypass: [], block: [] }

/**
 * One group of the rules as the list shows it: its sites, then its programs as the `processName:` lines they are
 * kept as — the editor draws a line per entry, and a program is one of them.
 */
function listEntries(value: unknown): string[] {
  if (!isRecord(value)) return []
  const lines: string[] = []
  const linesOf = (raw: unknown): string[] =>
    Array.isArray(raw) ? raw.filter((line): line is string => typeof line === 'string') : []
  for (const line of linesOf(value.sites)) {
    const trimmed = line.trim()
    if (trimmed !== '' && !trimmed.startsWith('#')) lines.push(trimmed)
  }
  for (const app of linesOf(value.apps)) {
    const name = app.trim()
    if (name !== '') lines.push(`processName:${name}`)
  }
  return lines
}

/** Brings a row of the sets' scroller into its frame, without moving the page around it. */
function revealRow(list: HTMLElement, row: HTMLElement): void {
  const box = list.getBoundingClientRect()
  const at = row.getBoundingClientRect()
  // A row taller than the frame is shown from its top; the others are nudged the short way.
  if (at.height >= box.height || at.top < box.top) list.scrollTop += at.top - box.top
  else if (at.bottom > box.bottom) list.scrollTop += at.bottom - box.bottom
}

/** Where «Простой» starts: `lists` has its three groups, `simple` its one list, `rules` nothing (that is «Продвинутый»). */
function draftOfRouting(routing: unknown): RuleDraft {
  if (!isRecord(routing)) return EMPTY_RULES
  if (routing.mode === 'lists') {
    return { through: listEntries(routing.through), bypass: listEntries(routing.bypass), block: listEntries(routing.block) }
  }
  if (routing.mode === 'simple' && isRecord(routing.simple)) {
    const sites = listEntries(routing.simple)
    if (routing.simple.kind === 'only') return { ...EMPTY_RULES, through: sites }
    if (routing.simple.kind === 'except') return { ...EMPTY_RULES, bypass: sites }
    if (routing.simple.kind === 'block') return { ...EMPTY_RULES, block: sites }
  }
  return EMPTY_RULES
}

/** «Блокировать» as the rules hold it now: kept as it is while its field is not on screen. */
function blockedSitesOf(routing: Record<string, unknown>): string[] {
  if (!isRecord(routing.block) || !Array.isArray(routing.block.sites)) return []
  return routing.block.sites.filter((line): line is string => typeof line === 'string')
}

/**
 * The entries of one list as the rules keep them: trimmed, blanks and `#…` dropped, a pasted link taken as its site.
 * A `processName:` entry is a program, and goes to the list's `apps` where the entry is drawn as one. An entry that
 * is neither a rule nor a site is refused here, by itself — this is a list of sites, not the JSON editor, so it is
 * never a line and a column.
 */
function ruleLines(values: readonly string[], takeApps: boolean): { lines: string[]; apps: string[] } | { error: string } {
  const lines: string[] = []
  const apps: string[] = []
  for (const raw of values) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const parsed = parseRoutingLine(line)
    if (parsed.rule) {
      if (takeApps && parsed.rule.kind === 'processName') {
        apps.push(parsed.rule.value)
        continue
      }
      lines.push(line)
      continue
    }
    // A bare site that the rules read as one (a link, a site with a path): its site is what is kept.
    const { sites, errors } = parseSites(line)
    if (errors.length || sites.length === 0) return { error: `Не похоже на сайт: «${line}»` }
    lines.push(...sites)
  }
  return { lines, apps }
}

/**
 * The rules «Простой» writes: the fields made `lists`, every other part of the rules kept as the draft has it
 * (the name, «Всё остальное», the advanced rules). «Блокировать» is only rewritten while its field is on screen, so
 * a block list that came from «Продвинутый» is never dropped by a silent edit here.
 */
function rulesJson(json: string, rules: RuleDraft, withBlock: boolean, base: Record<string, unknown> | null): { json: string } | { error: string } {
  const found = rulesIn(json)
  if (!found) return { error: 'Не удалось прочитать правила' }
  const source = base ?? found.routing
  const through = ruleLines(rules.through, true)
  if ('error' in through) return through
  const bypass = ruleLines(rules.bypass, true)
  if ('error' in bypass) return bypass
  let block = blockedSitesOf(source)
  if (withBlock) {
    const edited = ruleLines(rules.block, false)
    if ('error' in edited) return edited
    block = edited.lines
  }
  const merged = withRouting(json, {
    ...source,
    mode: 'lists',
    through: { sites: through.lines, apps: through.apps },
    bypass: { sites: bypass.lines, apps: bypass.apps },
    block: { sites: block }
  })
  return merged === null ? { error: 'Не удалось прочитать правила' } : { json: merged }
}

/** Whether any of the three lists holds an entry: the draft never keeps a blank one. */
const hasSites = (rules: RuleDraft): boolean =>
  rules.through.length > 0 || rules.bypass.length > 0 || rules.block.length > 0

/**
 * A set's rules as its own editor writes them: the three lists laid over the set's rules, everything else kept —
 * its name, «Всё остальное», the ordered rules and the groups' programs. Two things differ from the settings'
 * rules: a set kept as `simple` brings the default its kind implies along (its sites alone do not say it), and a
 * set whose rules are in order (`rules`) keeps them while all three lists stay empty — opening a set to rename it
 * must not put empty lists in force where its rules were.
 */
function setRulesJson(json: string, rules: RuleDraft, base: Record<string, unknown> | null): { json: string } | { error: string } {
  const found = rulesIn(json)
  if (!found) return { error: 'Не удалось прочитать правила набора' }
  const source = base ?? found.routing
  if (!hasSites(rules) && source.mode === 'rules' && Array.isArray(source.rules) && source.rules.length > 0) {
    const kept = withRouting(json, source)
    return kept === null ? { error: 'Не удалось прочитать правила набора' } : { json: kept }
  }
  const kind = isRecord(source.simple) ? source.simple.kind : undefined
  const simpleFinal = kind === 'only' || kind === 'except' || kind === 'block' ? SIMPLE_KINDS[kind].final : null
  const laid = source.mode === 'simple' && simpleFinal !== null ? { ...source, final: simpleFinal } : source
  return rulesJson(json, rules, true, laid)
}

/** One tile of the editor's actions: the square the settings rows carry, with its caption under it. */
function ActTile({ icon, caption, label, primary, disabled, onClick }: {
  icon: IconName
  caption: string
  /** The whole sentence for a screen reader; the caption is what the eye reads. */
  label?: string
  primary?: boolean
  disabled?: boolean
  onClick: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      className={`config-act-btn${primary ? ' config-act-btn-primary' : ''}`}
      onClick={onClick}
      disabled={disabled}
      aria-label={label ?? caption}
    >
      <span className="config-act-sq sl" aria-hidden="true">
        <Icon name={icon} />
      </span>
      <span className="config-act-cap">{caption}</span>
    </button>
  )
}

/**
 * The configuration of the rules: the sets they are kept as, on the page — «По умолчанию» first, then every saved
 * set, and the actions that grow the list or carry it to another computer. The rules themselves are edited in the
 * one dialog: «Простой» as three lists, «Продвинутый» as the JSON they are stored as, both over one draft.
 */
export function ConfigView({ onChanged, locked = false }: {
  /**
   * The rules in the file changed: anything already on screen — the chip on «Главная», the rules' own editor —
   * reads them again. Only successful writes call it; a canceled dialog and a refusal change nothing.
   */
  onChanged?: () => void
  /**
   * The tunnel is up: the rules reach it only on the next connection, so nothing here is written while it stands —
   * a set is not applied by its row, and the editor's save is off. The plate at the top says why.
   */
  locked?: boolean
}): React.JSX.Element {
  const [loaded, setLoaded] = useState<ConfigState | null>(null)
  const [loading, setLoading] = useState(true)
  /** The rules could not be read at all: the page stands down but for the reason. */
  const [fatal, setFatal] = useState<string | null>(null)
  const [busy, setBusy] = useState<Busy | null>(null)
  /** What the page's last action said, under it: «Правила применены», «Набор «…» сохранён». */
  const [note, setNote] = useState<string | null>(null)
  /** A refusal of the page's own actions: applying a set, clearing it, exporting, reading a file. */
  const [problem, setProblem] = useState<string | null>(null)
  /** More sets under the list's third row: the fade there says «scroll», and it goes at the end. */
  const [setsMore, setSetsMore] = useState(false)
  const [deleting, setDeleting] = useState<{ name: string; error: string | null } | null>(null)
  /** A file is held over the page: the pane says what a release would do. */
  const [dragging, setDragging] = useState(false)

  // The one editor and its draft: the rules as text, the same rules as three lists, and the name a set carries.
  const [editing, setEditing] = useState<Editing | null>(null)
  const [text, setText] = useState('')
  const [rules, setRules] = useState<RuleDraft>(EMPTY_RULES)
  /** The lists as the editor opened them: «Блокировать» showing, and what «Откатить» goes back to. */
  const [baseRules, setBaseRules] = useState<RuleDraft>(EMPTY_RULES)
  const [tab, setTab] = useState<Mode>('simple')
  const [name, setName] = useState('')
  /** A refusal of the name itself: the one sentence that stands under its field rather than over the lists. */
  const [nameError, setNameError] = useState<string | null>(null)
  /** A refusal of the lists: an entry that is not a site, a settings file that cannot be read back. */
  const [rulesProblem, setRulesProblem] = useState<string | null>(null)
  /** The main process's own refusal of the draft — a taken name, a text it would not take. */
  const [refusal, setRefusal] = useState<Problem | null>(null)
  /** The draft came from a file: «Простой» says so, since a file's rules are not the ones it opened on. */
  const [fromFile, setFromFile] = useState(false)
  /** The editor was asked to close while it held changes: the question stands over it. */
  const [askClose, setAskClose] = useState(false)
  /** The copy tile says it copied for a moment, as the copy button of the header does. */
  const [copied, setCopied] = useState(false)
  /** Where each tab was scrolled to: hiding a panel takes its scroll with it, and a switch has to give it back. */
  const listsAt = useRef(0)
  const [scrollTop, setScrollTop] = useState(0)
  /** More text under the frame's bottom edge: the short fade there says «scroll», not «cut». */
  const [more, setMore] = useState(false)

  const pane = useRef<HTMLDivElement>(null)
  /** The sets' own scroller: three rows stand in it, the rest wait under the fade. */
  const setList = useRef<HTMLUListElement>(null)
  /** «Простой»'s own scroller: its cards outgrow the window, and the name and the tabs above it do not move. */
  const listsPanel = useRef<HTMLDivElement>(null)
  const area = useRef<HTMLTextAreaElement>(null)
  /** Where the caret goes after a Tab has rewritten the text. */
  const caret = useRef<number | null>(null)
  /** The name's refusal under its field: the body is scrolled to it when the dialog has pushed it out. */
  const nameField = useRef<HTMLParagraphElement>(null)
  /** What opened the editor: the focus goes back to it however the dialog goes. */
  const opener = useRef<HTMLElement | null>(null)
  const wasEditing = useRef(false)
  /** How deep inside the pane the file is: the frame stays while it moves between the pane's parts. */
  const dragDepth = useRef(0)

  const profiles = loaded?.profiles ?? []
  const busyAny = busy !== null

  const parsed = useMemo(() => parseRules(text), [text])
  /** The sentence the draft gives away by itself: a text that does not parse says where it broke. */
  const liveProblem: Problem | null = parsed.ok
    ? null
    : { text: parsed.error, line: parsed.line, column: parsed.column, at: text }
  const shownProblem = refusal ?? liveProblem
  // The line is marked only while the text is still the one that failed; the sentence stays either way.
  const marked = shownProblem && shownProblem.at === text && shownProblem.line !== undefined ? shownProblem.line : null
  const position = shownProblem ? positionOf(shownProblem) : ''
  const lineCount = useMemo(() => 1 + (text.match(/\n/g)?.length ?? 0), [text])
  const numbers = useMemo(() => Array.from({ length: lineCount }, (_, i) => i + 1), [lineCount])
  const gutter = useMemo(
    () =>
      numbers.map((n) => (
        <span key={n} className={`config-gutter-line${marked === n ? ' config-gutter-mark' : ''}`}>
          {n}
        </span>
      )),
    [numbers, marked]
  )

  /** Whether the draft differs from what the editor opened: «изменено», «Откатить», and the closing question. */
  const dirty =
    editing !== null && (text !== editing.text || (editing.kind !== 'default' && name.trim() !== editing.name.trim()))
  /** «Блокировать» stands only while there is something blocked — but a set's editor always shows all three. */
  const showBlock =
    editing !== null && editing.kind !== 'default' ? true : baseRules.block.length > 0 || rules.block.length > 0
  /** What the draft's own rules say: whether «Продвинутый» is what is in force, and whether rules are in order. */
  const draft = useMemo(() => {
    const routing = readRouting(text)
    const ordered = isRecord(routing) && routing.mode === 'rules' && Array.isArray(routing.rules) && routing.rules.length > 0
    return { advanced: isRecord(routing) && routing.mode === 'rules', ordered }
  }, [text])
  const saveLabel = editing?.kind === 'default' ? 'Применить' : 'Сохранить'
  const canSave =
    editing !== null &&
    busy === null &&
    !locked &&
    parsed.ok &&
    (editing.kind === 'default' ? dirty : editing.kind === 'set' ? true : name.trim() !== '')

  /** «По умолчанию»'s own line: what the rules in force hold — the same words the main screen's chip uses. */
  const defaultSummary = useMemo(() => {
    if (!loaded) return ''
    const routing = readRouting(loaded.json)
    if (!routing) return 'Правила из файла не читаются'
    const clean = sanitizeRouting(routing)
    return clean ? routingSummary(clean).text : 'Правила из файла не читаются'
  }, [loaded])

  useEffect(() => {
    let alive = true
    window.awg.configState().then(
      (next) => {
        if (!alive) return
        setLoaded(next)
        setLoading(false)
      },
      (err: unknown) => {
        if (!alive) return
        setFatal(errorText(err))
        setLoading(false)
      }
    )
    return () => {
      alive = false
    }
  }, [])

  /**
   * Reads the state back after anything that changes it: the sets and the rules they hold. Every caller got here
   * through a write the main process accepted, so this is also where the window is told the file has moved under
   * it — the sets are the page's own, the rules are what the chip and the editor read from the file.
   */
  const readState = async (): Promise<void> => {
    const next = await window.awg.configState()
    setLoaded(next)
    onChanged?.()
  }

  /** Whether the sets run on under the list's third row: the fade there is what says so. */
  const measureSets = (): void => {
    const el = setList.current
    if (!el) return
    setSetsMore(el.scrollHeight - el.clientHeight - el.scrollTop > 1)
  }

  // «Создать набор» stands in the list's column: the rows live inside the scroller's padding-inline and its
  // scrollbar lane, so the lane's width is measured into `--sets-bar` and the actions take it as their own margin.
  useLayoutEffect(() => {
    const list = setList.current
    const host = pane.current
    if (!host) return
    if (!list || list.clientHeight === 0) {
      host.style.removeProperty('--sets-bar')
      return
    }
    const measure = (): void => {
      const lane = Math.max(0, list.offsetWidth - list.clientWidth)
      host.style.setProperty('--sets-bar', `${lane}px`)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(list)
    return () => observer.disconnect()
  }, [loaded?.profiles])

  // The sets' scroller follows the window too, and the set in force is brought into view when the list opens or
  // when another one is applied.
  const shownActive = useRef<string | null>(null)
  useLayoutEffect(() => {
    const el = setList.current
    if (!el || el.clientHeight === 0) return
    const active = loaded?.active ?? null
    if (active && shownActive.current !== active) {
      const row = el.querySelector<HTMLElement>('.config-set-active')
      if (row) revealRow(el, row)
      shownActive.current = active
    }
    measureSets()
  }, [loaded?.profiles, loaded?.active])

  useEffect(() => {
    const el = setList.current
    if (!el) return
    const observer = new ResizeObserver(() => measureSets())
    observer.observe(el)
    return () => observer.disconnect()
  }, [loaded?.profiles])

  /** Whether the text runs on under the frame's bottom edge. */
  const measureMore = (): void => {
    const el = area.current
    if (!el) return
    setMore(el.scrollHeight - el.clientHeight - el.scrollTop > 1)
  }

  // The frame's height follows the window (and the tab): a new size may leave nothing to scroll.
  useEffect(() => {
    const el = area.current
    if (!el) return
    const observer = new ResizeObserver(() => measureMore())
    observer.observe(el)
    return () => observer.disconnect()
  }, [editing])

  // The caret after an insertion: the textarea has been re-rendered with the new text by now.
  useLayoutEffect(() => {
    const el = area.current
    const at = caret.current
    if (!el || at === null) return
    el.selectionStart = at
    el.selectionEnd = at
    caret.current = null
  }, [text])

  // An error that names a line far from the view brings it into it: the mark would otherwise be off screen.
  useLayoutEffect(() => {
    const el = area.current
    if (!el || marked === null) return
    const top = PAD_Y + (marked - 1) * LINE
    if (top >= el.scrollTop && top + LINE <= el.scrollTop + el.clientHeight) return
    el.scrollTop = Math.max(0, top - el.clientHeight / 3)
    setScrollTop(el.scrollTop)
    measureMore()
  }, [marked])

  // Another text, another tab, another frame height: the edge's fade is re-asked.
  useLayoutEffect(() => {
    measureMore()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, text])

  // The text is the rules: a text that parses says what the lists hold, wherever the change came from.
  useEffect(() => {
    if (!parsed.ok) return
    setRules(draftOfRouting(parsed.value))
  }, [parsed])

  // A refusal under the name's field: the body is scrolled to it, so the sentence is not left below the edge.
  useLayoutEffect(() => {
    if (!nameError) return
    nameField.current?.scrollIntoView({ block: 'nearest' })
  }, [nameError])

  // The focus comes back to the opener once the dialog is gone — after the dialogs' own cleanups, which would
  // otherwise hand it to the question's field, already unmounted.
  useLayoutEffect(() => {
    if (wasEditing.current && editing === null) opener.current?.focus()
    wasEditing.current = editing !== null
  }, [editing])

  // «Правила применены», «Набор сохранён»: a quiet line, gone after a couple of seconds — the list is read, not
  // announced.
  useEffect(() => {
    if (!note) return
    const t = window.setTimeout(() => setNote(null), 2600)
    return () => window.clearTimeout(t)
  }, [note])

  // The copy tile: the check on it is the only thing that says it worked.
  useEffect(() => {
    if (!copied) return
    const t = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(t)
  }, [copied])

  /** One request: a refusal is a sentence on screen, a canceled dialog is silence. */
  const send = async <R extends ConfigResult>(
    kind: Busy,
    job: () => Promise<R>,
    done: (result: R) => Promise<void> | void,
    fail: (problem: Problem) => void
  ): Promise<void> => {
    setBusy(kind)
    // The sentence of the last attempt goes at once — it is about text that may have changed. A note stays
    // until this attempt has something of its own to say; a canceled dialog leaves it as it was.
    setProblem(null)
    setRefusal(null)
    try {
      const result = await job()
      if (result.canceled) return
      if (!result.ok) {
        setNote(null)
        fail({ text: result.error ?? 'Не получилось', line: result.line, column: result.column, at: text })
        return
      }
      await done(result)
    } catch (err) {
      setNote(null)
      fail({ text: errorText(err), at: text })
    } finally {
      setBusy(null)
    }
  }

  /**
   * The editor takes the draft of `next` and nothing of the last one: its tab, its sentences, its caret. The name
   * field opens on the draft's name; «Правила по умолчанию» have no name at all.
   */
  const openEditor = (next: Editing, fromFile = false): void => {
    opener.current = document.activeElement as HTMLElement | null
    const draftRules = draftOfRouting(readRouting(next.text))
    setEditing(next)
    setText(next.text)
    setRules(draftRules)
    setBaseRules(draftRules)
    setName(next.name)
    setNameError(null)
    setRulesProblem(null)
    setRefusal(null)
    setFromFile(fromFile)
    setAskClose(false)
    setCopied(false)
    setTab('simple')
    setScrollTop(0)
    listsAt.current = 0
    caret.current = null
    if (area.current) area.current.scrollTop = 0
  }

  const closeEditor = (): void => {
    setEditing(null)
    setAskClose(false)
    setNameError(null)
    setRulesProblem(null)
    setRefusal(null)
    setCopied(false)
  }

  /** Escape and the scrim: a draft that was not applied asks before it goes. */
  const requestCloseEditor = (): void => {
    if (dirty) {
      setAskClose(true)
      return
    }
    closeEditor()
  }

  /** The pencil on «По умолчанию»: the rules the settings hold, with no set behind them — no name of their own. */
  const openDefault = (): void => {
    if (!loaded) return
    openEditor({ kind: 'default', file: loaded.json, name: '', text: routingOf(loaded.json) })
  }

  /** The pencil on a set: the same editor — its name and its rules, over the set's own text. */
  const openSet = (profile: ConfigProfileView): void => {
    openEditor({ kind: 'set', from: profile.name, name: profile.name, text: routingOf(profile.json) })
  }

  /** «Создать набор»: the editor opens on the rules in force — the name is what is missing. */
  const openCreate = (): void => {
    if (!loaded) return
    openEditor({ kind: 'new', name: '', text: routingOf(loaded.json) })
  }

  /** A file's rules into a new set's draft — «Импортировать…», and a file let go over the page. Nothing applied. */
  const openImport = (fileText: string, fileName: string): void => {
    const read = droppedFile(fileText)
    if ('error' in read) {
      setProblem(read.line === undefined ? read.error : `${read.error} (${positionOf({ text: read.error, line: read.line, column: read.column })})`)
      return
    }
    openEditor({ kind: 'new', name: nameOfFile(fileName), text: routingOf(read.text) }, true)
  }

  /**
   * One tab of the editor: both write the one draft, so the switch only changes what is on screen — the dialog
   * keeps its height, and each tab keeps the place it was scrolled to. A hidden panel loses its scroll, so the
   * one being left says where it was and the one arriving is put back there.
   */
  const switchTab = (next: Mode): void => {
    if (next === tab) return
    if (tab === 'simple') listsAt.current = listsPanel.current?.scrollTop ?? 0
    setTab(next)
    if (next === 'advanced') {
      // The panel is on screen by now: the text goes back to its line, the gutter with it.
      requestAnimationFrame(() => {
        const el = area.current
        if (el) el.scrollTop = scrollTop
        measureMore()
      })
      return
    }
    setRulesProblem(null)
    requestAnimationFrame(() => {
      const el = listsPanel.current
      if (el) el.scrollTop = listsAt.current
    })
  }

  /**
   * One list of «Простой»: the lists are the draft, and its text is written from them at once — the person may
   * look at «Продвинутый» and find there exactly what they have just typed. A refusal keeps the text as it was.
   */
  const setRule = (key: keyof RuleDraft, value: string[]): void => {
    if (!editing) return
    const next = { ...rules, [key]: value }
    setRules(next)
    setRulesProblem(null)
    const built = editing.kind === 'default' ? rulesJson(text, next, showBlock, null) : setRulesJson(text, next, null)
    if ('error' in built) {
      setRulesProblem(built.error)
      return
    }
    setText(routingOf(built.json))
  }

  /** «Откатить»: the draft goes back to what the editor opened on — the text, the lists and the name with them. */
  const rollback = (): void => {
    if (!editing) return
    setText(editing.text)
    setRules(draftOfRouting(readRouting(editing.text)))
    setName(editing.name)
    setNameError(null)
    setRulesProblem(null)
    setRefusal(null)
    caret.current = 0
    if (area.current) area.current.scrollTop = 0
    setScrollTop(0)
  }

  /**
   * A file's text taken as the draft: «Продвинутый» shows it, «изменено» stands on it, and «Сохранить» is the
   * person's to press. Nothing is stored by this — «Откатить» still goes back to the rules the editor opened on.
   */
  const adopt = (next: string): void => {
    setTab('advanced')
    setText(next)
    setRefusal(null)
    setRulesProblem(null)
    setFromFile(true)
    caret.current = 0
    if (area.current) area.current.scrollTop = 0
    setScrollTop(0)
  }

  /** «Файл…»: the picked file comes back as text, and the editor shows it as a draft. */
  const loadFile = (): void => {
    void send<ConfigFileResult>('load', () => window.awg.configLoadFile(), (result) => {
      if (result.text === undefined) {
        setRefusal({ text: 'В файле нет правил маршрутизации', at: text })
        return
      }
      const read = droppedFile(result.text)
      if ('error' in read) {
        setRefusal({ text: read.error, line: read.line, column: read.column, at: text })
        return
      }
      adopt(read.text)
    }, (p) => setRefusal(p))
  }

  /**
   * «Сохранить» — or «Применить» for the settings' own rules. The draft's text is what goes: into the settings
   * file with its other keys kept, as a new set, or over the set the editor was opened on. A refusal that is about
   * the name stands under its field; one about the text stands over the buttons with its place in the text.
   */
  const save = (): void => {
    const editor = editing
    if (!editor || locked) return
    if (!parsed.ok) {
      setRefusal({ text: parsed.error, line: parsed.line, column: parsed.column, at: text })
      return
    }
    const fail = (p: Problem): void => {
      // The main process's refusals count the text's lines where they are about the text; a name has no line.
      if (p.line === undefined) setNameError(p.text)
      else setRefusal(p)
    }
    if (editor.kind === 'default') {
      const merged = withRouting(editor.file ?? '', parsed.value)
      if (merged === null) {
        setRefusal({ text: 'Не удалось прочитать файл настроек', at: text })
        return
      }
      void send('apply', () => window.awg.applyConfigJson(merged), async () => {
        closeEditor()
        await readState()
        setNote('Правила применены')
      }, fail)
      return
    }
    const clean = name.trim()
    if (!clean) {
      setNameError(EMPTY_NAME)
      return
    }
    setNameError(null)
    const job =
      editor.kind === 'set'
        ? () => window.awg.configProfileSet(editor.from ?? '', clean, text)
        : () => window.awg.configProfileCreate(clean, text)
    void send(editor.kind === 'set' ? 'save' : 'create', job, async () => {
      closeEditor()
      await readState()
      setNote(`Набор «${clean}» сохранён`)
    }, fail)
  }

  /** Tab is two spaces, Shift+Tab takes them back: JSON is read in columns, not as prose. */
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key !== 'Tab') return
    const el = e.currentTarget
    const { value, selectionStart: start, selectionEnd: end } = el
    if (!e.shiftKey) {
      e.preventDefault()
      setText(`${value.slice(0, start)}  ${value.slice(end)}`)
      caret.current = start + 2
      return
    }
    // Shift+Tab takes two spaces back from the line's start; a line without them keeps the key for leaving.
    const lineStart = value.lastIndexOf('\n', start - 1) + 1
    if (value.slice(lineStart, lineStart + 2) !== '  ') return
    e.preventDefault()
    setText(`${value.slice(0, lineStart)}${value.slice(lineStart + 2)}`)
    caret.current = Math.max(lineStart, start - 2)
  }

  /** The page's file dialog: its rules open a new set's draft, with the file's own name — nothing is applied. */
  const importFile = (): void => {
    void send<ConfigFileResult>('load', () => window.awg.configLoadFile(), async (result) => {
      if (result.text === undefined) {
        setProblem('В файле нет правил маршрутизации')
        return
      }
      // The main process hands the text alone: the name the file had is not in it, so the draft takes «Импорт».
      openImport(result.text, `${IMPORT_NAME}.json`)
    }, (p) => setProblem(p.line === undefined ? p.text : `${p.text} (${positionOf(p)})`))
  }

  const applySet = (setName: string): void => {
    if (locked) return
    void send('apply', () => window.awg.applyConfigProfile(setName), async () => {
      await readState()
      setNote(`Набор «${setName}» применён`)
    }, (p) => setProblem(p.text))
  }

  /** «По умолчанию»: the rules stay exactly as they are, only their source changes — no set behind them. */
  const clearSet = (): void => {
    if (locked) return
    void send('clear-set', () => window.awg.configProfileClear(), async () => {
      await readState()
    }, (p) => setProblem(p.text))
  }

  const removeSet = (): void => {
    if (!deleting) return
    const setName = deleting.name
    void send('delete', () => window.awg.deleteConfigProfile(setName), async () => {
      setDeleting(null)
      await readState()
      setNote(`Набор «${setName}» удалён`)
    }, (p) => setDeleting((cur) => (cur ? { ...cur, error: p.text } : cur)))
  }

  // The pane's drop zone. The listeners are the element's own: the editor is a portal outside it, so a file let go
  // there is not this page's. The handler is read through a ref, so the listeners stay put.
  const takeFile = async (file: File): Promise<void> => {
    if (loading || busyAny) return
    setProblem(null)
    const refuse = (message: string): void => setProblem(message)
    if (!/\.json$/i.test(file.name)) {
      refuse(`Нужен файл .json, а это «${file.name}»`)
      return
    }
    if (file.size > FILE_MAX) {
      refuse('Файл больше 1 МБ')
      return
    }
    let raw: string
    try {
      raw = await file.text()
    } catch {
      refuse('Не удалось прочитать файл')
      return
    }
    openImport(raw, file.name)
  }
  const takeFileRef = useRef<(file: File) => void>(() => undefined)
  useEffect(() => {
    takeFileRef.current = (file) => void takeFile(file)
  })
  useEffect(() => {
    const el = pane.current
    if (!el) return
    const carriesFiles = (e: DragEvent): boolean => Array.from(e.dataTransfer?.types ?? []).includes('Files')
    const enter = (e: DragEvent): void => {
      if (!carriesFiles(e)) return
      e.preventDefault()
      dragDepth.current += 1
      setDragging(true)
    }
    const over = (e: DragEvent): void => {
      if (!carriesFiles(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    }
    // Leaving is counted whatever the types say: the count keeps the frame up as the file crosses the pane's parts.
    const leave = (): void => {
      dragDepth.current = Math.max(0, dragDepth.current - 1)
      if (dragDepth.current === 0) setDragging(false)
    }
    // A drag that ends anywhere — over a dialog, outside the window — leaves nothing lit behind it.
    const clear = (): void => {
      dragDepth.current = 0
      setDragging(false)
    }
    const drop = (e: DragEvent): void => {
      const file = e.dataTransfer?.files?.[0]
      if (!file) return
      e.preventDefault()
      clear()
      takeFileRef.current(file)
    }
    el.addEventListener('dragenter', enter)
    el.addEventListener('dragover', over)
    el.addEventListener('dragleave', leave)
    el.addEventListener('drop', drop)
    window.addEventListener('drop', clear)
    window.addEventListener('dragend', clear)
    return () => {
      el.removeEventListener('dragenter', enter)
      el.removeEventListener('dragover', over)
      el.removeEventListener('dragleave', leave)
      el.removeEventListener('drop', drop)
      window.removeEventListener('drop', clear)
      window.removeEventListener('dragend', clear)
    }
  }, [])

  const labelFor = (setName: string): string => `набор «${setName}»`

  return (
    <div ref={pane} className={`config-pane${dragging ? ' config-pane-drag' : ''}`}>
      {/* The tunnel is up: the page still reads everything, and nothing is written until it goes. */}
      {locked && <RoutingLocked />}
      <div className="config-top">
        <div className="config-head">
          <h2 className="config-title">Конфигурация</h2>
        </div>
        <p className="hint config-hint">Что идёт через VPN, а что мимо.</p>
      </div>

      {fatal !== null ? (
        <p className="config-empty" role="alert">
          <ErrorText text={fatal} />
        </p>
      ) : (
        <div className="config-body">
          {problem && (
            <p className="config-problem" role="alert">
              <span className="config-problem-text">
                <ErrorText text={problem} />
              </span>
            </p>
          )}

          <h3 className="config-section-title config-sets-title">Наборы</h3>

          <div className="config-sets">
            {/* Three rows stand in the pane and the rest scroll inside it; the actions stay under the list. */}
            <ul className="config-set-list" ref={setList} tabIndex={0} aria-label="Наборы" onScroll={measureSets}>
              {/* «По умолчанию»: the rules in force, attributed to no set — always the first row, whatever the
                  sets are. The row puts them back; the pencil is the only way into their editor, and the bin is
                  missing: there is nothing to rename and nothing to delete. */}
              <li className={`config-set${loaded?.active === null ? ' config-set-active' : ''}`}>
                <button
                  type="button"
                  className="config-set-main"
                  disabled={busyAny || locked || loaded?.active === null}
                  aria-describedby={locked ? LOCKED_ID : undefined}
                  onClick={clearSet}
                >
                  <span className="config-set-line">
                    <span className="config-set-name">По умолчанию</span>
                    {loaded?.active === null && <span className="config-set-tag">активен</span>}
                  </span>
                  <span className="config-set-meta">{defaultSummary}</span>
                </button>
                <span className="config-set-actions">
                  {/* The pencil is the default rules' editor: the same dialog the sets open, with no name of
                      its own — the row beside it keeps putting the rules back in force. */}
                  <IconButton
                    icon="edit"
                    label="Изменить правила по умолчанию"
                    disabled={busyAny || loading || fatal !== null}
                    onClick={openDefault}
                  />
                </span>
              </li>
              {profiles.map((profile) => {
                const active = loaded?.active === profile.name
                return (
                  <li key={profile.name} className={`config-set${active ? ' config-set-active' : ''}`}>
                    {/* The row itself puts the set in force: no button of its own, as a settings row. */}
                    <button
                      type="button"
                      className="config-set-main"
                      disabled={busyAny || locked || active}
                      aria-describedby={locked ? LOCKED_ID : undefined}
                      onClick={() => applySet(profile.name)}
                    >
                      <span className="config-set-line">
                        <span className="config-set-name">{profile.name}</span>
                        {active && <span className="config-set-tag">активен</span>}
                      </span>
                      <span className="config-set-meta">сохранён {formatDate(profile.savedAt)}</span>
                    </button>
                    <span className="config-set-actions">
                      {/* The pencil is the set's editor: its name and its rules, the way the pencil on
                          «По умолчанию» opens the settings' own. */}
                      <IconButton
                        icon="edit"
                        label={`Изменить набор «${profile.name}»`}
                        disabled={busyAny}
                        onClick={() => openSet(profile)}
                      />
                      <IconButton
                        icon="trash"
                        tone="danger"
                        label={`Удалить ${labelFor(profile.name)}`}
                        disabled={busyAny}
                        onClick={() => setDeleting({ name: profile.name, error: null })}
                      />
                    </span>
                  </li>
                )
              })}
            </ul>
            <span className={`config-sets-more${setsMore ? ' config-sets-more-on' : ''}`} aria-hidden="true" />
          </div>

          {profiles.length === 0 && (
            <p className="config-empty">Сохранённых наборов пока нет — создайте первый из текущих правил.</p>
          )}

          <div className="config-sets-foot">
            {/* One action for the whole card, with or without sets: it takes what the row leaves and stands a
                little taller. Its tone stays tonal — «Готово» is what closes the dialog, this only starts the
                list. */}
            <Button
              variant="tonal"
              icon="plus"
              className="config-create-set"
              onClick={openCreate}
              disabled={busyAny || loading}
            >
              Создать набор
            </Button>
            {/* The quiet way in from a file, beside it: a square of the row's own height, and it changes nothing
                by itself — «Импортировать…» only fills a new set's draft. */}
            <IconButton
              icon="import"
              label="Импортировать…"
              className="config-import"
              onClick={importFile}
              disabled={busyAny || loading}
            />
          </div>

          {note && (
            <p className="config-note" role="status">
              <Icon name="check" size={15} />
              <span className="config-note-text">{note}</span>
            </p>
          )}
        </div>
      )}

      {editing && (
        <Dialog
          title={
            editing.kind === 'default'
              ? 'Правила по умолчанию'
              : editing.kind === 'set'
                ? `Изменить набор «${editing.from}»`
                : 'Новый набор'
          }
          onClose={requestCloseEditor}
          canClose={busy === null}
          actions={
            <>
              <Button variant="tonal" onClick={closeEditor} disabled={busy !== null}>
                {tab === 'advanced' ? 'Закрыть' : 'Отмена'}
              </Button>
              {tab === 'simple' && (
                <Button onClick={save} disabled={!canSave}>
                  {saveLabel}
                </Button>
              )}
            </>
          }
        >
          <div className="config-edit">
            {editing.kind !== 'default' && (
              <label className="field" htmlFor="config-edit-name">
                <span className="field-label">Название набора</span>
                <input
                  id="config-edit-name"
                  className="input config-edit-name"
                  autoFocus
                  maxLength={CONFIG_PROFILE_NAME_MAX}
                  autoComplete="off"
                  spellCheck={false}
                  readOnly={busy !== null}
                  aria-invalid={nameError !== null || undefined}
                  aria-describedby={nameError ? 'config-edit-name-error' : undefined}
                  value={name}
                  onChange={(e) => {
                    setNameError(null)
                    setRefusal(null)
                    setName(e.target.value)
                  }}
                />
              </label>
            )}
            {nameError && (
              <p className="form-error config-edit-name-error" id="config-edit-name-error" role="alert" ref={nameField}>
                <ErrorText text={nameError} />
              </p>
            )}

            {/* The two ways of the one draft: the lists and the text. They change only what is on screen. */}
            <div className="seg config-seg config-edit-seg" role="tablist" aria-label="Вид правил">
              {MODES.map((m) => (
                <button
                  key={m.key}
                  type="button"
                  role="tab"
                  id={`config-edit-tab-${m.key}`}
                  aria-selected={tab === m.key}
                  aria-controls={`config-edit-panel-${m.key}`}
                  className={`seg-btn sl${tab === m.key ? ' seg-btn-active' : ''}`}
                  onClick={() => switchTab(m.key)}
                >
                  {m.label}
                </button>
              ))}
            </div>

            <div
              className="config-edit-panel config-edit-panel-lists"
              ref={listsPanel}
              id="config-edit-panel-simple"
              role="tabpanel"
              aria-labelledby="config-edit-tab-simple"
              hidden={tab !== 'simple'}
            >
              {/* A text that does not parse keeps its last good lists on screen: they are read, not edited, until
                  the text is put right — saving is off meanwhile, so what is shown is never what is written. */}
              {!parsed.ok && <p className="config-edit-soft">В JSON ошибка — исправьте её в «Продвинутом».</p>}

              {editing.kind === 'default' && draft.advanced && (
                <p className="hint">Сейчас действуют правила из «Продвинутого»: «Применить» заменит их списками.</p>
              )}
              {fromFile && (
                <p className="hint">
                  Правила из файла — проверьте и {editing.kind === 'default' ? 'примените' : 'сохраните'}.
                </p>
              )}
              {editing.kind !== 'default' && draft.ordered && (
                <p className="hint">Правила по порядку из файла сохранятся; редактировать их можно в «Продвинутом».</p>
              )}

              <RuleFields
                idPrefix="config-edit"
                rules={rules}
                showBlock={showBlock}
                disabled={busy !== null || !parsed.ok}
                onChange={setRule}
              />

              {rulesProblem && (
                <p className="form-error" role="alert">
                  <ErrorText text={rulesProblem} />
                </p>
              )}
            </div>

            <div
              className="config-edit-panel config-edit-panel-text"
              id="config-edit-panel-advanced"
              role="tabpanel"
              aria-labelledby="config-edit-tab-advanced"
              hidden={tab !== 'advanced'}
            >
              {dirty && (
                <p className="config-edit-status">
                  <span className="config-badge">изменено</span>
                </p>
              )}

              <div className="config-editor">
                {lineCount <= LINES_MAX && (
                  <div className="config-gutter" aria-hidden="true">
                    <div className="config-gutter-rows" style={{ transform: `translateY(${-scrollTop}px)` }}>
                      {gutter}
                    </div>
                  </div>
                )}
                <div className="config-code">
                  {marked !== null && (
                    <span className="config-band" style={{ top: `${PAD_Y + (marked - 1) * LINE - scrollTop}px` }} aria-hidden="true" />
                  )}
                  <textarea
                    ref={area}
                    className="config-text"
                    value={text}
                    readOnly={loading || busy !== null}
                    wrap="off"
                    spellCheck={false}
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    aria-labelledby="config-edit-tab-advanced"
                    aria-describedby={shownProblem ? 'config-edit-problem' : undefined}
                    aria-invalid={marked !== null || undefined}
                    onScroll={(e) => {
                      setScrollTop(e.currentTarget.scrollTop)
                      measureMore()
                    }}
                    onKeyDown={onKeyDown}
                    onChange={(e) => {
                      setRefusal(null)
                      setText(e.target.value)
                    }}
                  />
                  <span className={`config-more${more ? ' config-more-on' : ''}`} aria-hidden="true" />
                </div>
              </div>

              {shownProblem && (
                <div className="config-problem" id="config-edit-problem" role="alert">
                  <span className="config-problem-text">
                    <ErrorText text={shownProblem.text} />
                  </span>
                  {position && <span className="config-problem-at">{position}</span>}
                </div>
              )}

              {/* The actions of the text as one line of tiles: the square of each stands as the settings keep
                  theirs, and a short caption under it says what the icon does — an icon alone is a guess. The
                  filled check is the draft's own action; the three tonal ones are what may be done beside it. */}
              <div className="config-actions">
                <ActTile
                  icon="check"
                  caption={saveLabel}
                  primary
                  disabled={!canSave}
                  onClick={save}
                />
                <ActTile icon="undo" caption="Откатить" disabled={!dirty || busy !== null} onClick={rollback} />
                <ActTile icon="download" caption="Файл…" label="Загрузить файл…" disabled={busy !== null} onClick={loadFile} />
                <ActTile
                  icon={copied ? 'check' : 'copy'}
                  caption="Копировать"
                  label={copied ? 'Скопировано' : 'Скопировать правила'}
                  onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true), () => undefined)}
                />
              </div>
            </div>
          </div>
        </Dialog>
      )}

      {askClose && (
        <Dialog
          title="Отбросить изменения?"
          onClose={() => setAskClose(false)}
          actions={
            <>
              <Button variant="tonal" onClick={() => setAskClose(false)}>
                Отмена
              </Button>
              <Button
                onClick={() => {
                  setAskClose(false)
                  closeEditor()
                }}
              >
                Закрыть
              </Button>
            </>
          }
        >
          <p>
            {editing?.kind === 'default'
              ? 'В правилах есть изменения, которые ещё не применены. Если закрыть, они пропадут.'
              : editing?.kind === 'set'
                ? 'В наборе есть изменения, которые ещё не сохранены. Если закрыть, они пропадут.'
                : 'В новом наборе есть изменения, которые ещё не сохранены. Если закрыть, они пропадут.'}
          </p>
        </Dialog>
      )}

      {deleting && (
        <Dialog
          title="Удалить набор?"
          onClose={() => setDeleting(null)}
          canClose={busy !== 'delete'}
          actions={
            <>
              <Button variant="tonal" onClick={() => setDeleting(null)} disabled={busy === 'delete'}>
                Отмена
              </Button>
              <Button variant="danger" icon="trash" onClick={removeSet} disabled={busy === 'delete'}>
                Удалить
              </Button>
            </>
          }
        >
          <p>Набор «{deleting.name}» удалится. Правила, которые действуют сейчас, останутся как есть.</p>
          {deleting.error && (
            <p className="form-error" role="alert">
              <ErrorText text={deleting.error} />
            </p>
          )}
        </Dialog>
      )}

      {/* The file over the page: the whole pane says where it would go, and the release keeps it a draft. */}
      {dragging && (
        <div className="config-drop" aria-hidden="true">
          <span className="config-drop-label">
            <Icon name="down" size={16} />
            Отпустите файл .json
          </span>
        </div>
      )}
    </div>
  )
}
