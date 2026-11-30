import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  CONFIG_BUNDLE_FORMAT,
  CONFIG_BUNDLE_VERSION,
  CONFIG_PROFILE_NAME_MAX,
  type ConfigExportResult,
  type ConfigFileResult,
  type ConfigProfileView,
  type ConfigResult,
  type ConfigState
} from '@shared/configBundle'
import { SIMPLE_KINDS, parseRoutingLine, parseSites, routingSummary, sanitizeRouting } from '@shared/routingRules'
import { errorText } from '../lib/errors'
import { formatDate } from '../lib/format'
import { CopyButton } from './CopyButton'
import { Dialog } from './Dialog'
import { RuleFields, RulesFileRow, type RuleDraft } from './ConfigRuleFields'
import { ErrorText } from './ErrorText'
import { Button, Icon, IconButton } from './ui'

/*
 * «Маршрутизация → Конфигурация»: the rules themselves — «Простой» as the sites that go through the VPN and the
 * sites that go past it, «Продвинутый» as the JSON they are stored as — and the named sets kept beside them. Both
 * editors are local: nothing reaches the main process until «Применить», so «изменено» stands on the page and
 * «Применить» is dark only while the text differs.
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

/** A failure the page shows: the sentence, the place in the text, and the text it was said about. */
interface Problem {
  text: string
  line?: number
  column?: number
  /** The editor's text at the attempt: the line is marked only while that is still what is on screen. */
  at?: string
}

/** What a finished action says under the buttons. */
interface Note {
  text: string
  /** Where «Экспорт» put the file. */
  path?: string
}

/** The request in flight; one at a time, and every button waits for it. */
type Busy = 'apply' | 'export' | 'import' | 'load' | 'save' | 'apply-set' | 'save-set' | 'clear-set' | 'delete'

/** The two tabs: the saved sets, or the rules' own text. */
export type ConfigViewMode = 'simple' | 'advanced'
type Mode = ConfigViewMode

const MODES: { key: Mode; label: string }[] = [
  { key: 'simple', label: 'Простой' },
  { key: 'advanced', label: 'Продвинутый' }
]

/** A set asked for while the editor held changes: the question comes first. */
type Pending = { kind: 'import' } | { kind: 'set'; name: string }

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
 * A file dropped on the page, as the editor takes it: a bundle gives up its `routing`, pretty-printed; anything
 * else is kept exactly as it was written. Broken JSON is refused here, with its place — the editor is never
 * filled with text that cannot be read.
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
  return { text: raw }
}

const EMPTY_RULES: RuleDraft = { through: [], bypass: [], block: [] }

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i])

const sameRules = (a: RuleDraft, b: RuleDraft): boolean =>
  sameList(a.through, b.through) && sameList(a.bypass, b.bypass) && sameList(a.block, b.block)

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

/** «12 сайтов», «3 сайта», «1 сайт»: the summary counts the way the chip does. The space is unbreakable, so a
 *  count never ends a line with a lone «сайта» — the summary wraps between its entries instead. */
function sites(n: number): string {
  const mod100 = n % 100
  const mod10 = n % 10
  const word = mod100 >= 11 && mod100 <= 14 ? 'сайтов' : mod10 === 1 ? 'сайт' : mod10 >= 2 && mod10 <= 4 ? 'сайта' : 'сайтов'
  return `${n}\u00a0${word}`
}

/** Brings a row of the sets' scroller into its frame, without moving the page around it. */
function revealRow(list: HTMLElement, row: HTMLElement): void {
  const box = list.getBoundingClientRect()
  const at = row.getBoundingClientRect()
  // A row taller than the frame is shown from its top; the others are nudged the short way.
  if (at.height >= box.height || at.top < box.top) list.scrollTop += at.top - box.top
  else if (at.bottom > box.bottom) list.scrollTop += at.bottom - box.bottom
}

/** «2 программы», «5 программ»: the Linux groups keep programs beside their sites. */
function programs(n: number): string {
  const mod100 = n % 100
  const mod10 = n % 10
  const word = mod100 >= 11 && mod100 <= 14 ? 'программ' : mod10 === 1 ? 'программа' : mod10 >= 2 && mod10 <= 4 ? 'программы' : 'программ'
  return `${n}\u00a0${word}`
}

/** «6 правил», «1 правило»: the advanced rules the card counts when they are what is in force. */
function rulesWord(n: number): string {
  const mod100 = n % 100
  const mod10 = n % 10
  const word = mod100 >= 11 && mod100 <= 14 ? 'правил' : mod10 === 1 ? 'правило' : mod10 >= 2 && mod10 <= 4 ? 'правила' : 'правил'
  return `${n}\u00a0${word}`
}

/** The programs of the two groups as the file holds them: «Простой» has none of its own, and its groups are not
 *  what is in force then. */
function appsIn(json: string): { through: number; bypass: number } {
  const routing = readRouting(json)
  const count = (value: unknown): number =>
    isRecord(value) && Array.isArray(value.apps)
      ? value.apps.filter((name): name is string => typeof name === 'string' && name.trim() !== '').length
      : 0
  if (!isRecord(routing) || routing.mode !== 'lists') return { through: 0, bypass: 0 }
  return { through: count(routing.through), bypass: count(routing.bypass) }
}

/** The advanced rules in force: the file has them only in the `rules` mode. */
function advancedRules(json: string): number {
  const routing = readRouting(json)
  return isRecord(routing) && routing.mode === 'rules' && Array.isArray(routing.rules) ? routing.rules.length : 0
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

/** The fields of a settings file, as «Простой» shows them. */
function rulesOf(json: string): RuleDraft {
  return draftOfRouting(readRouting(json))
}

/** The rules inside a file's text, whichever shape it came in; null when the text cannot be read at all. */
function routingOfText(text: string): Record<string, unknown> | null {
  return rulesIn(text)?.routing ?? null
}

/** «Блокировать» as the rules hold it now: kept as it is while its field is not on screen. */
function blockedSitesOf(routing: Record<string, unknown>): string[] {
  if (!isRecord(routing.block) || !Array.isArray(routing.block.sites)) return []
  return routing.block.sites.filter((line): line is string => typeof line === 'string')
}

/** Whether the config holds advanced rules in force: a note says that the lists here would replace them. */
function onAdvancedRules(json: string): boolean {
  const routing = readRouting(json)
  return isRecord(routing) && routing.mode === 'rules'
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
 * The rules «Применить» writes: the fields made `lists`, every other part of the rules kept as the file has it
 * (the name, «Всё остальное», the advanced rules). «Блокировать» is only rewritten while its field is on screen, so
 * a block list that came from «Продвинутый» is never dropped by a silent edit here.
 * `base` is the rules a file brought into «Простой»: they are what the fields are laid over, so the file's ordered
 * rules survive the write; without one, the settings file's own rules are the base.
 */
function rulesJson(json: string, rules: RuleDraft, withBlock: boolean, base: Record<string, unknown> | null): { json: string } | { error: string } {
  const found = rulesIn(json)
  if (!found) return { error: 'Не удалось прочитать файл настроек' }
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
  return merged === null ? { error: 'Не удалось прочитать файл настроек' } : { json: merged }
}

/** Whether any of the three lists holds an entry: the draft never keeps a blank one. */
const hasSites = (rules: RuleDraft): boolean =>
  rules.through.length > 0 || rules.bypass.length > 0 || rules.block.length > 0

/**
 * A set's rules as its own editor writes them: the three lists laid over the set's rules, everything else kept —
 * its name, «Всё остальное», the ordered rules and the groups' programs. Two things differ from «Применить» on the
 * settings file: a set kept as `simple` brings the default its kind implies along (its sites alone do not say it),
 * and a set whose rules are in order (`rules`) keeps them while all three lists stay empty — opening a set to
 * rename it must not put empty lists in force where its rules were.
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

/**
 * The configuration of the rules, as the dialog «Маршрутизация» shows it: «Простой» — the sites that go through the
 * VPN, the sites that go past it, and the sets that keep them; «Продвинутый» — the `routing` part of the settings
 * file, edited as JSON and put back through «Применить». «Экспорт» and «Импорт» keep the whole configuration
 * in one file.
 */
export function ConfigView({ initialMode = 'simple', onRouting, onModeChange }: {
  /** The tab to open on: «Простой» unless the dialog was left on the other one. */
  initialMode?: Mode
  /** The rules the file holds now, after every read: the page's own lists follow them without a restart. */
  onRouting?: (routing: unknown) => void
  /** The tab the person moved to: the dialog keeps it for the next time it opens. */
  onModeChange?: (mode: Mode) => void
}): React.JSX.Element {
  const [loaded, setLoaded] = useState<ConfigState | null>(null)
  const [mode, setMode] = useState<Mode>(initialMode)
  const [text, setText] = useState('')
  const [loading, setLoading] = useState(true)
  /** The rules could not be read at all: the page stands down but for the reason. */
  const [fatal, setFatal] = useState<string | null>(null)
  const [busy, setBusy] = useState<Busy | null>(null)
  const [problem, setProblem] = useState<Problem | null>(null)
  const [note, setNote] = useState<Note | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  /** More text under the frame's bottom edge: the short fade there says «scroll», not «cut». */
  const [more, setMore] = useState(false)
  // «Создать набор»: the button under the sets, and the small editor it opens — the name and the same
  // three lists the rules' dialog shows, laid over the rules in force.
  const [saveOpen, setSaveOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [newError, setNewError] = useState<string | null>(null)
  const [newRules, setNewRules] = useState<RuleDraft>(EMPTY_RULES)
  /** A file's rules laid over the form: they keep their order and programs when the set is written. */
  const [newRulesFile, setNewRulesFile] = useState<Record<string, unknown> | null>(null)
  const [newRulesProblem, setNewRulesProblem] = useState<string | null>(null)
  /** The lists as the form opened on them: what «отбросить» would go back to, and what makes it ask. */
  const [newBase, setNewBase] = useState<RuleDraft>(EMPTY_RULES)
  /** The new set's dialog was asked to close while it held changes: the question stands over it. */
  const [saveAsk, setSaveAsk] = useState(false)
  const [deleting, setDeleting] = useState<{ name: string; error: string | null } | null>(null)
  const [pending, setPending] = useState<Pending | null>(null)
  // «Простой»: the sites in their own dialog over this one, the values it was opened with, and what it said.
  const [rulesOpen, setRulesOpen] = useState(false)
  /**
   * The same dialog opened on one set instead of the settings: the set as it was opened — its name goes into the
   * title and comes back with «Откатить», its rules are the fields' base — or null for the settings' own rules.
   */
  const [rulesSet, setRulesSet] = useState<{ from: string; json: string } | null>(null)
  const [rulesName, setRulesName] = useState('')
  /** A refusal of the name itself: the one sentence that stands under its field rather than over the lists. */
  const [rulesNameError, setRulesNameError] = useState<string | null>(null)
  const [rules, setRules] = useState<RuleDraft>(EMPTY_RULES)
  /** The values as they were when the editor opened: «Откатить», and whether there is anything to ask about. */
  const [rulesBase, setRulesBase] = useState<RuleDraft>(EMPTY_RULES)
  const [rulesProblem, setRulesProblem] = useState<string | null>(null)
  /** A file the rules editor refused: a sentence above the fields, where a load was asked for. */
  const [rulesFileProblem, setRulesFileProblem] = useState<string | null>(null)
  const [rulesNote, setRulesNote] = useState<string | null>(null)
  /** The rules a file brought into «Простой»: the fields lay their lists over them, so the rest of the file stays. */
  const [rulesFile, setRulesFile] = useState<Record<string, unknown> | null>(null)
  /** A file was let go over «Простой» and the fields held something: the replacement is asked about first. */
  const [fileAsk, setFileAsk] = useState<Record<string, unknown> | null>(null)
  /** A file refused while «Простой» was shown: the page says so beside the rules it did not touch. */
  const [simpleProblem, setSimpleProblem] = useState<string | null>(null)
  /** The editor was asked to close while it held changes: the question stands over it. */
  const [askClose, setAskClose] = useState(false)
  /** A file is held over the page: the pane says where it would go. */
  const [dragging, setDragging] = useState(false)
  /** More sets under the list's third row: the fade there says «scroll», and it goes at the end. */
  const [setsMore, setSetsMore] = useState(false)

  const pane = useRef<HTMLDivElement>(null)
  /** The rules editor's form: a file's line and the fields it brought are read from its top. */
  const ruleForm = useRef<HTMLDivElement>(null)
  /** The name's refusal under its field: the page brings it into view when the list has pushed it out. */
  const saveError = useRef<HTMLParagraphElement>(null)
  /** The button that opens «Новый набор»: the focus comes back to it however the dialog goes. */
  const createButton = useRef<HTMLButtonElement>(null)
  const wasSaveOpen = useRef(false)
  /** The sets' own scroller: three rows stand in it, the rest wait under the fade. */
  const setList = useRef<HTMLUListElement>(null)
  /** How deep inside the pane the file is: the frame stays while it moves between the pane's parts. */
  const dragDepth = useRef(0)

  const area = useRef<HTMLTextAreaElement>(null)
  /** Where the caret goes after a Tab has rewritten the text. */
  const caret = useRef<number | null>(null)
  /** The page's handler for the rules as they are in the file: the newest one, without re-reading on every render. */
  const report = useRef(onRouting)
  useEffect(() => {
    report.current = onRouting
  })

  const loadedRouting = useMemo(() => (loaded ? routingOf(loaded.json) : ''), [loaded])
  const loadedRules = useMemo(() => (loaded ? rulesOf(loaded.json) : EMPTY_RULES), [loaded])
  const dirty = loaded !== null && text !== loadedRouting
  /** The set's own rules, as its editor opened them: `simple` keeps a list in force, `rules` keeps them in order. */
  const setRouting = useMemo(() => (rulesSet ? readRouting(rulesSet.json) : null), [rulesSet])
  /** A set whose rules are in order: the three lists cannot hold them, but they stay in the set. */
  const setKeepsRules = isRecord(setRouting) && setRouting.mode === 'rules' && Array.isArray(setRouting.rules) && setRouting.rules.length > 0
  /** The editor's own changes — the name too, when it is a set's — and whether closing it would throw anything away. */
  const rulesDirty = !sameRules(rules, rulesBase) || (rulesSet !== null && rulesName.trim() !== rulesSet.from)
  /** «Блокировать» stands only while there is something blocked — but a set's editor always shows all three. */
  const showBlock = rulesSet !== null || rulesBase.block.length > 0 || rules.block.length > 0
  /** The same for the form under the sets: the rules in force, or what has been typed into it, say. */
  const newBlockShown = loadedRules.block.length > 0 || newRules.block.length > 0
  /** The file brought rules in order: the fields cannot hold them, but «Применить» keeps them in the settings. */
  const rulesKept = rulesFile !== null && Array.isArray(rulesFile.rules) && rulesFile.rules.length > 0
  /** Advanced rules in force: the note in the editor says its «Применить» would put lists there instead. */
  const advancedOn = useMemo(() => (loaded ? onAdvancedRules(loaded.json) : false), [loaded])
  /** The programs of the groups and the advanced rules in force: the rest of what the card may have to say. */
  const apps = useMemo(() => (loaded ? appsIn(loaded.json) : { through: 0, bypass: 0 }), [loaded])
  const advancedCount = useMemo(() => (loaded ? advancedRules(loaded.json) : 0), [loaded])
  const busyAny = busy !== null
  const lineCount = useMemo(() => 1 + (text.match(/\n/g)?.length ?? 0), [text])
  const numbers = useMemo(() => Array.from({ length: lineCount }, (_, i) => i + 1), [lineCount])
  // The line is marked only while the text is still the one that failed; the sentence stays either way.
  const marked = problem && problem.at === text && problem.line !== undefined ? problem.line : null
  const gutter = useMemo(
    () =>
      numbers.map((n) => (
        <span key={n} className={`config-gutter-line${marked === n ? ' config-gutter-mark' : ''}`}>
          {n}
        </span>
      )),
    [numbers, marked]
  )

  useEffect(() => {
    let alive = true
    window.awg.configState().then(
      (next) => {
        if (!alive) return
        setLoaded(next)
        setText(routingOf(next.json))
        setRules(rulesOf(next.json))
        setLoading(false)
        report.current?.(readRouting(next.json))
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
  }, [])

  /** Whether the sets run on under the list's third row: the fade there is what says so. */
  const measureSets = (): void => {
    const el = setList.current
    if (!el) return
    setSetsMore(el.scrollHeight - el.clientHeight - el.scrollTop > 1)
  }

  // «Создать набор» stands in the list's column: the rows live inside the scroller's padding-inline and its
  // scrollbar lane, so the lane's width is measured into `--sets-bar` and the button takes it as its own margin.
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
  }, [loaded?.profiles, mode])

  // The sets' scroller follows the window too, and the set in force is brought into view when the list opens or
  // when another one is applied.
  const shownActive = useRef<string | null>(null)
  useLayoutEffect(() => {
    const el = setList.current
    // The list is measured only while its tab is on screen: a hidden one has no frame to scroll within.
    if (!el || el.clientHeight === 0) return
    const active = loaded?.active ?? null
    if (active && shownActive.current !== active) {
      const row = el.querySelector<HTMLElement>('.config-set-active')
      if (row) revealRow(el, row)
      shownActive.current = active
    }
    measureSets()
  }, [loaded?.profiles, loaded?.active, mode])

  useEffect(() => {
    const el = setList.current
    if (!el) return
    const observer = new ResizeObserver(() => measureSets())
    observer.observe(el)
    return () => observer.disconnect()
  }, [loaded?.profiles])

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
  }, [mode, text])

  /** Reads the state back: the sets always, the editors' drafts only when the rules themselves were replaced. */
  const readState = async (takeText: boolean): Promise<void> => {
    const next = await window.awg.configState()
    setLoaded(next)
    const fresh = routingOf(next.json)
    const freshRules = rulesOf(next.json)
    setText((cur) => (takeText || (loaded !== null && cur === loadedRouting) ? fresh : cur))
    setRules((cur) => (takeText || sameRules(cur, rulesBase) ? freshRules : cur))
    if (takeText) {
      if (area.current) area.current.scrollTop = 0
      setScrollTop(0)
    }
    report.current?.(readRouting(next.json))
  }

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
   * The tabs only change what is on screen: neither the draft nor the file is touched. «Продвинутый» reads the
   * rules back, so a set applied in «Простом» opens the text as it is now — a draft that differs from it stays,
   * with «изменено» on it, until it is applied or rolled back by hand.
   */
  const switchMode = (next: Mode): void => {
    if (next === mode) return
    setMode(next)
    onModeChange?.(next)
    if (next === 'advanced') void readState(false).catch(() => undefined)
  }

  const applyText = (): void => {
    // The text is the rules, not the whole file: it is read here and put back into the file as `routing`.
    const parsed = parseRules(text)
    if (!parsed.ok) {
      setNote(null)
      setProblem({ text: parsed.error, line: parsed.line, column: parsed.column, at: text })
      return
    }
    const merged = withRouting(loaded?.json ?? '', parsed.value)
    if (merged === null) {
      setProblem({ text: 'Не удалось прочитать файл настроек', at: text })
      return
    }
    void send('apply', () => window.awg.applyConfigJson(merged), async () => {
      await readState(true)
      setNote({ text: 'Применено' })
    }, setProblem)
  }

  const rollback = (): void => {
    if (loaded === null) return
    setText(loadedRouting)
    setProblem(null)
    setNote(null)
    if (area.current) area.current.scrollTop = 0
    setScrollTop(0)
  }

  /**
   * A file's text taken as the draft: «Продвинутый» shows it, «изменено» stands on the page, and «Применить» is
   * the person's to press. Nothing is stored by this — «Откатить» still goes back to the rules the settings hold.
   */
  const adopt = (next: string): void => {
    setMode('advanced')
    setText(next)
    setProblem(null)
    setNote(null)
    caret.current = 0
    if (area.current) area.current.scrollTop = 0
    setScrollTop(0)
  }

  /** «Загрузить файл…»: the picked file comes back as text, and the editor shows it as a draft. */
  const loadFile = (): void => {
    void send<ConfigFileResult>('load', () => window.awg.configLoadFile(), (result) => {
      if (result.text === undefined) {
        setProblem({ text: 'В файле нет правил маршрутизации', at: text })
        return
      }
      adopt(result.text)
    }, setProblem)
  }

  /**
   * A dropped file's rules and «Простой»'s fields: what was typed there is not thrown away without a word — the
   * question comes first when the fields hold something of their own.
   */
  const takeDroppedRules = (routing: Record<string, unknown>): void => {
    const draft = draftOfRouting(routing)
    const typed = (rulesOpen && rulesDirty) || (rulesFile !== null && !sameRules(draft, rules))
    if (typed) {
      setFileAsk(routing)
      return
    }
    stageRulesFile(routing)
  }

  /**
   * A file let go over the page: read and checked here, then kept as a draft — never applied. In «Продвинутом»
   * it is the editor's text; in «Простом» its lists fill the three fields and the editor opens over them. A refusal
   * is a sentence, and what was there stays exactly as it was.
   */
  const takeFile = async (file: File): Promise<void> => {
    if (loading || busyAny) return
    setNote(null)
    /** Where this page's refusals go: «Простой» keeps its own line, «Продвинутый» marks the text. */
    const refuse = (message: string, line?: number, column?: number): void => {
      if (mode === 'simple') {
        const said = line === undefined ? message : `${message} (${positionOf({ text: message, line, column })})`
        // With the editor open the sentence belongs to it; otherwise it stands on the page beside the rules.
        if (rulesOpen) setRulesFileProblem(said)
        else setSimpleProblem(said)
        return
      }
      setProblem({ text: message, line, column, at: text })
    }
    if (mode === 'simple') {
      setSimpleProblem(null)
      setRulesFileProblem(null)
    }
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
    const read = droppedFile(raw)
    if ('error' in read) {
      refuse(read.error, read.line, read.column)
      return
    }
    if (mode === 'simple') {
      const routing = routingOfText(read.text)
      if (!routing) {
        refuse('В файле нет правил маршрутизации')
        return
      }
      takeDroppedRules(routing)
      return
    }
    adopt(read.text)
  }

  // The pane's drop zone. The listeners are the element's own: a dialog opened over the page is a portal outside
  // it, so a file let go there is not this page's. The handler is read through a ref, so the listeners stay put.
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

  /** One list of the rules editor: the sentence of the last attempt goes as soon as the values change. */
  const setRule = (key: keyof RuleDraft, value: string[]): void => {
    setRulesProblem(null)
    setRules((cur) => ({ ...cur, [key]: value }))
  }

  /** «Редактировать»: the editor opens on what the file holds now, and that is also «Откатить». */
  const openRules = (): void => {
    setRulesSet(null)
    setRulesName('')
    setRulesNameError(null)
    setRules(loadedRules)
    setRulesBase(loadedRules)
    setRulesProblem(null)
    setRulesFileProblem(null)
    setRulesNote(null)
    setRulesFile(null)
    setSimpleProblem(null)
    setAskClose(false)
    setRulesOpen(true)
  }

  /**
   * The pencil on a set: the same dialog, on that set — its name and its rules. The set's own JSON is the base the
   * fields are laid over, so its name, «Всё остальное», its programs and its ordered rules all survive the save.
   */
  const openSet = (profile: ConfigProfileView): void => {
    const draft = draftOfRouting(readRouting(profile.json))
    setRulesSet({ from: profile.name, json: profile.json })
    setRulesName(profile.name)
    setRulesNameError(null)
    setRules(draft)
    setRulesBase(draft)
    setRulesProblem(null)
    setRulesFileProblem(null)
    setRulesNote(null)
    setRulesFile(null)
    setSimpleProblem(null)
    setAskClose(false)
    setRulesOpen(true)
  }

  const closeRules = (): void => {
    setRulesOpen(false)
    setRulesSet(null)
    setRulesName('')
    setRulesNameError(null)
    setAskClose(false)
    setRulesProblem(null)
    setRulesFileProblem(null)
    setRulesFile(null)
  }

  /** Escape and the scrim: a draft that was not applied asks before it goes. */
  const requestCloseRules = (): void => {
    if (rulesDirty) {
      setAskClose(true)
      return
    }
    closeRules()
  }

  /**
   * A file's rules put into «Простой»: the three fields show them and the editor opens, so they are read and
   * pressed «Применить» by the person. The rest of the file — its name, «Всё остальное», the ordered rules and the
   * programs — is kept beside the fields and goes back into the settings with them.
   */
  const stageRulesFile = (routing: Record<string, unknown>): void => {
    if (!rulesOpen) {
      setRulesBase(loadedRules)
      setRulesNote(null)
      setAskClose(false)
      setRulesOpen(true)
    }
    setRulesFile(routing)
    setRules(draftOfRouting(routing))
    setRulesProblem(null)
    setRulesFileProblem(null)
    setSimpleProblem(null)
  }

  /** «Загрузить файл…» in the rules editor: the same file the «Продвинутый» tab takes, laid out as three lists. */
  const loadRulesFile = (): void => {
    setRulesFileProblem(null)
    void send<ConfigFileResult>('load', () => window.awg.configLoadFile(), (result) => {
      const routing = result.text === undefined ? null : routingOfText(result.text)
      if (!routing) {
        setRulesFileProblem('В файле нет правил маршрутизации')
        return
      }
      stageRulesFile(routing)
    }, (p) => setRulesFileProblem(p.line === undefined ? p.text : `${p.text} (${positionOf(p)})`))
  }

  /** «Простой»: the sites become the three groups — the same thing the tab stands for — and go to the main process. */
  const applyRules = (): void => {
    if (loaded === null) return
    const built = rulesJson(loaded.json, rules, showBlock, rulesFile)
    if ('error' in built) {
      setRulesProblem(built.error)
      return
    }
    void send('apply', () => window.awg.applyConfigJson(built.json), async () => {
      await readState(true)
      setAskClose(false)
      setRulesOpen(false)
      setRulesProblem(null)
      setRulesFile(null)
      setRulesNote('Правила применены')
    }, (p) => setRulesProblem(p.text))
  }

  /**
   * «Сохранить» a set: its name and its rules go back together, and the rules become the ones in force — the main
   * process renames, applies and marks the set in one step. A save with nothing changed is a save too: the set
   * keeps what it holds and gets a new date. A refusal leaves the dialog open with every value as it was typed.
   */
  const saveSetRules = (): void => {
    const editor = rulesSet
    if (!editor) return
    const name = rulesName.trim()
    if (!name) {
      setRulesNameError(EMPTY_NAME)
      return
    }
    const built = setRulesJson(editor.json, rules, rulesFile)
    if ('error' in built) {
      setRulesProblem(built.error)
      return
    }
    setRulesNameError(null)
    void send('save-set', () => window.awg.configProfileSet(editor.from, name, built.json), async () => {
      closeRules()
      await readState(true)
      setRulesNote(`Набор «${name}» сохранён`)
    }, (p) => setRulesProblem(p.line === undefined ? p.text : `${p.text} (${positionOf(p)})`))
  }

  // A file's rules and their sentence stand at the top of the form: the body goes back there to show them, so a
  // load asked for at the bottom of a long editor is not answered out of sight.
  useLayoutEffect(() => {
    if (!rulesFile && !rulesFileProblem) return
    ruleForm.current?.closest('.dialog-body')?.scrollTo({ top: 0 })
  }, [rulesFile, rulesFileProblem])

  // A refusal under the name's field: the body is scrolled to it, so the sentence is not left below the edge.
  useLayoutEffect(() => {
    if (!newError) return
    saveError.current?.scrollIntoView({ block: 'nearest' })
  }, [newError])

  // «Правила применены»: a quiet line, gone after a couple of seconds — the card is read, not announced.
  useEffect(() => {
    if (!rulesNote) return
    const t = window.setTimeout(() => setRulesNote(null), 2600)
    return () => window.clearTimeout(t)
  }, [rulesNote])
  const exportConfig = (): void => {
    void send<ConfigExportResult>('export', () => window.awg.exportConfig(), (result) => {
      // The trailing space keeps «Сохранено в» a word of its own for a screen reader; the line's gap does the rest.
      setNote(result.path ? { text: 'Сохранено в ', path: result.path } : { text: 'Файл сохранён' })
    }, (p) => setProblem({ text: p.text }))
  }

  const importConfig = (): void => {
    void send('import', () => window.awg.importConfig(), async () => {
      await readState(true)
      setNote({ text: 'Импортировано и применено' })
    }, (p) => setProblem({ text: p.text }))
  }

  const applySet = (name: string): void => {
    void send('apply-set', () => window.awg.applyConfigProfile(name), async () => {
      await readState(true)
      setNote({ text: `Набор «${name}» применён` })
    }, setProblem)
  }

  /**
   * «Создать набор»: the form opens on the rules in force — the
   * name is what is missing, and the lists are there to be changed before they are kept as a set.
   */
  const openSave = (): void => {
    setNewError(null)
    setNewName('')
    setNewRules(loadedRules)
    setNewBase(loadedRules)
    setNewRulesFile(null)
    setNewRulesProblem(null)
    setSaveAsk(false)
    setSaveOpen(true)
  }

  /** The dialog goes, and its draft with it — «Сохранить» reads the state itself before this. */
  const closeSave = (): void => {
    setSaveOpen(false)
    setSaveAsk(false)
    setNewName('')
    setNewError(null)
    setNewRules(EMPTY_RULES)
    setNewBase(EMPTY_RULES)
    setNewRulesFile(null)
    setNewRulesProblem(null)
  }

  // The focus comes back to the opener once the dialog is gone — after the dialogs' own cleanups, which would
  // otherwise hand it to the question's field, already unmounted.
  useLayoutEffect(() => {
    if (wasSaveOpen.current && !saveOpen) createButton.current?.focus()
    wasSaveOpen.current = saveOpen
  }, [saveOpen])

  /** Escape and the scrim: a name typed or lists changed ask before they go. */
  const requestCloseSave = (): void => {
    if (newName.trim() !== '' || !sameRules(newRules, newBase)) {
      setSaveAsk(true)
      return
    }
    closeSave()
  }

  /** The form's own list: a refusal of the last attempt goes as soon as the values change. */
  const setNewRule = (key: keyof RuleDraft, value: string[]): void => {
    setNewRulesProblem(null)
    setNewRules((cur) => ({ ...cur, [key]: value }))
  }

  /** «Загрузить файл…» in the form: the same file the dialog takes, laid out as the three lists. */
  const loadSaveFile = (): void => {
    setNewRulesProblem(null)
    void send<ConfigFileResult>('load', () => window.awg.configLoadFile(), (result) => {
      const routing = result.text === undefined ? null : routingOfText(result.text)
      if (!routing) {
        setNewRulesProblem('В файле нет правил маршрутизации')
        return
      }
      setNewRulesFile(routing)
      setNewRules(draftOfRouting(routing))
    }, (p) => setNewRulesProblem(p.line === undefined ? p.text : `${p.text} (${positionOf(p)})`))
  }

  /**
   * The set is made from the form: the lists become its rules — the ones in force too, since the new set is the
   * active one — and the name is the server's to accept or refuse. Nothing is touched before both halves fit.
   */
  const saveSet = (): void => {
    const name = newName.trim()
    if (!name) {
      setNewError(EMPTY_NAME)
      return
    }
    const built = rulesJson(loaded?.json ?? '', newRules, newBlockShown, newRulesFile)
    if ('error' in built) {
      setNewRulesProblem(built.error)
      return
    }
    // The set keeps the rules themselves, not the file around them: the page may be handed either shape.
    const routing = readRouting(built.json)
    if (!isRecord(routing) || !sanitizeRouting(routing)) {
      setNewRulesProblem('Правила не прошли проверку — сократите списки')
      return
    }
    const stored = JSON.stringify(routing, null, 2)
    setNewError(null)
    // The set first: a taken name refuses here, before anything in the settings changes. Then the rules go into
    // it — the same step the set's own editor takes — and become the ones in force.
    void send('save', async () => {
      const made = await window.awg.saveConfigProfile(name)
      return made.ok ? window.awg.configProfileSet(name, name, stored) : made
    }, async () => {
      closeSave()
      await readState(false)
      // The page says so where the sets are — the advanced tab's own line is not on screen here.
      setRulesNote(`Набор «${name}» сохранён`)
    }, (p) => setNewError(p.text))
  }

  const removeSet = (): void => {
    if (!deleting) return
    const name = deleting.name
    void send('delete', () => window.awg.deleteConfigProfile(name), async () => {
      setDeleting(null)
      await readState(false)
      setNote({ text: `Набор «${name}» удалён` })
    }, (p) => setDeleting((cur) => (cur ? { ...cur, error: p.text } : cur)))
  }

  /** Import and «Применить» of a set would replace the editor's text: changes that are not applied ask first. */
  const requestImport = (): void => (dirty ? setPending({ kind: 'import' }) : importConfig())
  const requestSet = (name: string): void => (dirty ? setPending({ kind: 'set', name }) : applySet(name))

  const continuePending = (): void => {
    const ask = pending
    setPending(null)
    if (!ask) return
    if (ask.kind === 'import') importConfig()
    else applySet(ask.name)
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

  /** «По умолчанию»'s own line: what the rules in force hold — the same words the main screen's chip uses. */
  const defaultSummary = useMemo(() => {
    if (!loaded) return ''
    const routing = readRouting(loaded.json)
    if (!routing) return 'Правила из файла не читаются'
    const clean = sanitizeRouting(routing)
    return clean ? routingSummary(clean).text : 'Правила из файла не читаются'
  }, [loaded])

  /** «По умолчанию»: the rules stay exactly as they are, only their source changes — no set behind them. */
  const clearSet = (): void => {
    void send('clear-set', () => window.awg.configProfileClear(), async () => {
      await readState(true)
    }, (p) => setSimpleProblem(p.text))
  }

  const profiles = loaded?.profiles ?? []
  const position = problem ? positionOf(problem) : ''
  const labelFor = (name: string): string => `набор «${name}»`

  return (
    <div ref={pane} className={`config-pane${dragging ? ' config-pane-drag' : ''}`}>
      <div className="config-top">
        <div className="config-head">
          <h2 className="config-title">Конфигурация</h2>
          {/* The text itself is the advanced tab's subject: its copy and its «изменено» live there. */}
          {mode === 'advanced' && (
            <div className="config-head-actions">
              {dirty && <span className="config-badge">изменено</span>}
              <CopyButton text={text} label="Скопировать правила" />
            </div>
          )}
        </div>
        <p id="config-hint" className="hint config-hint">
          {mode === 'simple'
            ? 'Что идёт через VPN, а что мимо.'
            : 'Правила из файла настроек. Файл .json можно перетащить сюда; правки — по «Применить».'}
        </p>

        {fatal !== null ? (
          <p className="config-empty" role="alert">
            <ErrorText text={fatal} />
          </p>
        ) : (
          <div className="config-tabs">
            <div className="seg config-seg" role="tablist" aria-label="Вид конфигурации">
              {MODES.map((m) => (
                <button
                  key={m.key}
                  type="button"
                  role="tab"
                  id={`config-tab-${m.key}`}
                  aria-selected={mode === m.key}
                  aria-controls={`config-panel-${m.key}`}
                  className={`seg-btn sl${mode === m.key ? ' seg-btn-active' : ''}`}
                  onClick={() => switchMode(m.key)}
                >
                  {m.label}
                </button>
              ))}
            </div>
            {/* The way into the rules stays here, on the row's edge — the only entry into «Простой»'s rules. */}
            {mode === 'simple' && (
              <IconButton
                icon="plus"
                label="Правила маршрутизации"
                className="config-rules-edit"
                onClick={openRules}
                disabled={loading || busyAny}
              />
            )}
          </div>
        )}
      </div>

      {/* «Простой»: one line about the sites, the way into their editor, and the sets they can be kept as.
          The panel stays mounted while «Продвинутый» is shown, so nothing typed here is lost on the way back. */}
      <div
        className="config-body config-body-sets"
        id="config-panel-simple"
        role="tabpanel"
        aria-labelledby="config-tab-simple"
        hidden={mode !== 'simple'}
      >
        {simpleProblem && (
          <p className="config-problem" role="alert">
            <span className="config-problem-text">
              <ErrorText text={simpleProblem} />
            </span>
          </p>
        )}

        {rulesNote && (
          <p className="config-note" role="status">
            <Icon name="check" size={15} />
            <span className="config-note-text">{rulesNote}</span>
          </p>
        )}

        <h3 className="config-section-title config-sets-title">Наборы</h3>

        <div className="config-sets">
          {/* Three rows stand in the pane and the rest scroll inside it; the save action stays under the list. */}
          <ul className="config-set-list" ref={setList} tabIndex={0} aria-label="Наборы" onScroll={measureSets}>
            {/* «По умолчанию»: the rules in force, attributed to no set — always the first row, whatever the
                sets are. No pencil and no bin: there is nothing to rename and nothing to delete. */}
            <li className={`config-set${loaded?.active === null ? ' config-set-active' : ''}`}>
              <button
                type="button"
                className="config-set-main"
                disabled={busyAny || loaded?.active === null}
                onClick={clearSet}
              >
                <span className="config-set-line">
                  <span className="config-set-name">По умолчанию</span>
                  {loaded?.active === null && <span className="config-set-tag">активен</span>}
                </span>
                <span className="config-set-meta">{defaultSummary}</span>
              </button>
              <span className="config-set-actions" aria-hidden="true" />
            </li>
            {profiles.map((profile) => {
              const active = loaded?.active === profile.name
              return (
                <li key={profile.name} className={`config-set${active ? ' config-set-active' : ''}`}>
                  {/* The row itself puts the set in force: no button of its own, as a settings row. */}
                  <button
                    type="button"
                    className="config-set-main"
                    disabled={busyAny || active}
                    onClick={() => requestSet(profile.name)}
                  >
                    <span className="config-set-line">
                      <span className="config-set-name">{profile.name}</span>
                      {active && (
                        <span className="config-set-tag">
                          активен
                        </span>
                      )}
                    </span>
                    <span className="config-set-meta">сохранён {formatDate(profile.savedAt)}</span>
                  </button>
                  <span className="config-set-actions">
                    {/* The pencil is the set's editor: its name and its rules, the way «Правила» opens them. */}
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

        {/* One action for the whole card, with or without sets: as wide as the card and a little taller. Its tone
            stays tonal — «Готово» is what closes the dialog, this only starts the list. */}
        <Button
          ref={createButton}
          variant="tonal"
          icon="plus"
          block
          className="config-create-set"
          onClick={openSave}
          disabled={busyAny}
        >
          Создать набор
        </Button>
      </div>

      {/* «Продвинутый»: the rules as the JSON they are saved as. */}
      <div
        className="config-body config-body-text"
        id="config-panel-advanced"
        role="tabpanel"
        aria-labelledby="config-tab-advanced"
        hidden={mode !== 'advanced'}
      >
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
              readOnly={loading}
              wrap="off"
              spellCheck={false}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              aria-labelledby="config-tab-advanced"
              aria-describedby={problem ? 'config-hint config-problem' : 'config-hint'}
              aria-invalid={marked !== null || undefined}
              onScroll={(e) => {
                setScrollTop(e.currentTarget.scrollTop)
                measureMore()
              }}
              onKeyDown={onKeyDown}
              onChange={(e) => setText(e.target.value)}
            />
            <span className={`config-more${more ? ' config-more-on' : ''}`} aria-hidden="true" />
          </div>
        </div>

        {problem && (
          <div className="config-problem" id="config-problem" role="alert">
            <span className="config-problem-text">
              <ErrorText text={problem.text} />
            </span>
            {position && <span className="config-problem-at">{position}</span>}
          </div>
        )}

        {/* The actions of the text as one line of tiles: the square of each stands as the settings keep theirs,
            and a short caption under it says what the icon does — an icon alone is a guess. The filled check is
            the page's own action; the four tonal ones are what may be done beside it. */}
        <div className="config-actions">
          <button
            type="button"
            className="config-act-btn config-act-btn-primary"
            onClick={applyText}
            disabled={!dirty || busyAny}
            aria-label="Применить"
          >
            <span className="config-act-sq sl" aria-hidden="true">
              <Icon name="check" />
            </span>
            <span className="config-act-cap">Применить</span>
          </button>
          <button
            type="button"
            className="config-act-btn"
            onClick={rollback}
            disabled={!dirty || busyAny}
            aria-label="Откатить"
          >
            <span className="config-act-sq sl" aria-hidden="true">
              <Icon name="undo" />
            </span>
            <span className="config-act-cap">Откатить</span>
          </button>
          <button
            type="button"
            className="config-act-btn"
            onClick={exportConfig}
            disabled={busyAny}
            aria-label="Экспорт…"
          >
            <span className="config-act-sq sl" aria-hidden="true">
              <Icon name="export" />
            </span>
            <span className="config-act-cap">Экспорт</span>
          </button>
          <button
            type="button"
            className="config-act-btn"
            onClick={requestImport}
            disabled={busyAny}
            aria-label="Импорт…"
          >
            <span className="config-act-sq sl" aria-hidden="true">
              <Icon name="import" />
            </span>
            <span className="config-act-cap">Импорт</span>
          </button>
          <button
            type="button"
            className="config-act-btn"
            onClick={loadFile}
            disabled={busyAny}
            aria-label="Загрузить файл…"
          >
            <span className="config-act-sq sl" aria-hidden="true">
              <Icon name="download" />
            </span>
            <span className="config-act-cap">Файл</span>
          </button>
        </div>

        {note && (
          <p className="config-note" role="status">
            <Icon name="check" size={15} />
            <span className="config-note-text">{note.text}</span>
            {note.path && (
              <span className="config-path" title={note.path}>
                {note.path}
              </span>
            )}
          </p>
        )}
      </div>

      {rulesOpen && (
        <Dialog
          title={rulesSet ? `Изменить набор «${rulesSet.from}»` : 'Правила маршрутизации'}
          onClose={requestCloseRules}
          canClose={busy === null}
          actions={
            <>
              <Button variant="tonal" onClick={closeRules} disabled={busy !== null}>
                Отменить
              </Button>
              {/* A set's save keeps it as it is when nothing changed: the set gets a new date and is the one in force. */}
              <Button
                onClick={rulesSet ? saveSetRules : applyRules}
                disabled={rulesSet ? busy !== null : !rulesDirty || busy !== null}
              >
                {rulesSet ? 'Сохранить' : 'Применить'}
              </Button>
            </>
          }
        >
          <div className="config-rule-form" ref={ruleForm}>
            {rulesSet && (
              <label className="field" htmlFor="config-rule-name">
                <span className="field-label">Имя набора</span>
                <input
                  id="config-rule-name"
                  className="input config-rule-name"
                  autoFocus
                  maxLength={CONFIG_PROFILE_NAME_MAX}
                  autoComplete="off"
                  spellCheck={false}
                  readOnly={busy !== null}
                  aria-invalid={rulesNameError !== null || undefined}
                  aria-describedby={rulesNameError ? 'config-rule-name-error' : undefined}
                  value={rulesName}
                  onChange={(e) => {
                    setRulesNameError(null)
                    setRulesProblem(null)
                    setRulesName(e.target.value)
                  }}
                />
              </label>
            )}
            {rulesSet && rulesNameError && (
              <p className="form-error config-rule-name-error" id="config-rule-name-error" role="alert">
                <ErrorText text={rulesNameError} />
              </p>
            )}
            {/* A set's refusal — a taken name, a line that is not a site — stands over the lists it is about. */}
            {rulesSet && rulesProblem && (
              <p className="form-error" role="alert">
                <ErrorText text={rulesProblem} />
              </p>
            )}

            {!rulesSet && advancedOn && (
              <p className="hint">Сейчас действуют правила из «Продвинутого»: «Применить» заменит их списками.</p>
            )}

            {rulesFile && <p className="hint">Правила из файла — проверьте и {rulesSet ? 'сохраните' : 'примените'}.</p>}
            {(rulesKept || setKeepsRules) && (
              <p className="hint">Правила по порядку из файла сохранятся; редактировать их можно в «Продвинутом».</p>
            )}

            {rulesFileProblem && (
              <p className="form-error" role="alert">
                <ErrorText text={rulesFileProblem} />
              </p>
            )}

            <RuleFields
              idPrefix="config-rule"
              rules={rules}
              showBlock={showBlock}
              disabled={busy !== null}
              onChange={setRule}
            />

            {!rulesSet && rulesProblem && (
              <p className="form-error" role="alert">
                <ErrorText text={rulesProblem} />
              </p>
            )}

            {/* A set is edited by its own lists: the file belongs to the settings' rules. */}
            {!rulesSet && (
              <div className="config-act-list">
                <RulesFileRow onLoad={loadRulesFile} disabled={busy !== null} />
              </div>
            )}
          </div>
        </Dialog>
      )}

      {saveOpen && (
        <Dialog
          title="Новый набор"
          onClose={requestCloseSave}
          canClose={busy === null}
          actions={
            <>
              <Button variant="tonal" onClick={closeSave} disabled={busy === 'save'}>
                Отмена
              </Button>
              <Button onClick={saveSet} disabled={busy === 'save' || !newName.trim()}>
                Сохранить
              </Button>
            </>
          }
        >
          <form
            className="config-create-form"
            onSubmit={(e) => {
              e.preventDefault()
              saveSet()
            }}
          >
            <label className="field" htmlFor="config-set-name">
              <span className="field-label">Название набора</span>
              <input
                id="config-set-name"
                className="input config-rule-name"
                autoFocus
                maxLength={CONFIG_PROFILE_NAME_MAX}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={newError !== null || undefined}
                aria-describedby={newError ? 'config-create-error' : undefined}
                value={newName}
                onChange={(e) => {
                  setNewError(null)
                  setNewName(e.target.value)
                }}
              />
            </label>
            {newError && (
              <p className="form-error config-rule-name-error" id="config-create-error" role="alert" ref={saveError}>
                <ErrorText text={newError} />
              </p>
            )}

            {/* The set is not only a name: the lists are the rules it will hold, laid over the ones in force. */}
            <RuleFields
              idPrefix="config-create"
              rules={newRules}
              showBlock={newBlockShown}
              disabled={busyAny}
              onChange={setNewRule}
            />

            {newRulesProblem && (
              <p className="form-error" role="alert">
                <ErrorText text={newRulesProblem} />
              </p>
            )}

            <div className="config-act-list">
              <RulesFileRow onLoad={loadSaveFile} disabled={busyAny} />
            </div>
          </form>
        </Dialog>
      )}

      {saveAsk && (
        <Dialog
          title="Отбросить изменения?"
          onClose={() => setSaveAsk(false)}
          actions={
            <>
              <Button variant="tonal" onClick={() => setSaveAsk(false)}>
                Отмена
              </Button>
              <Button
                onClick={() => {
                  setSaveAsk(false)
                  closeSave()
                }}
              >
                Закрыть
              </Button>
            </>
          }
        >
          <p>В новом наборе есть изменения, которые ещё не сохранены. Если закрыть, они пропадут.</p>
        </Dialog>
      )}

      {fileAsk && (
        <Dialog
          title="Заменить правила из файла?"
          onClose={() => setFileAsk(null)}
          actions={
            <>
              <Button variant="tonal" onClick={() => setFileAsk(null)}>
                Отмена
              </Button>
              <Button
                onClick={() => {
                  const next = fileAsk
                  setFileAsk(null)
                  stageRulesFile(next)
                }}
              >
                Заменить
              </Button>
            </>
          }
        >
          <p>В полях есть правила, которые ещё не применены. Если загрузить файл, они заменятся.</p>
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
                  closeRules()
                }}
              >
                Закрыть
              </Button>
            </>
          }
        >
          <p>
            {rulesSet
              ? 'В наборе есть изменения, которые ещё не сохранены. Если закрыть, они пропадут.'
              : 'В правилах есть изменения, которые ещё не применены. Если закрыть, они пропадут.'}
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

      {pending && (
        <Dialog
          title="Отбросить изменения?"
          onClose={() => setPending(null)}
          actions={
            <>
              <Button variant="tonal" onClick={() => setPending(null)}>
                Отмена
              </Button>
              <Button onClick={continuePending}>Продолжить</Button>
            </>
          }
        >
          <p>В редакторе есть изменения, которые ещё не применены. Если продолжить, они пропадут.</p>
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
