import { CONFIG_BUNDLE_FORMAT, CONFIG_BUNDLE_VERSION, type ConfigBundle } from '../../shared/configBundle'

/** Where a JSON text broke, as a person counts: from 1. */
export interface JsonPosition {
  line: number
  column: number
}

export type ParsedJson = { ok: true; value: unknown } | ({ ok: false; error: string } & Partial<JsonPosition>)

type Scan = { end: number } | { bad: number }

const WHITESPACE = new Set([' ', '\t', '\n', '\r'])

const skipSpace = (text: string, at: number): number => {
  let i = at
  while (i < text.length && WHITESPACE.has(text[i])) i += 1
  return i
}

/** The index after the closing quote, or -1 when the string never closes. */
const scanString = (text: string, at: number): number => {
  let i = at + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"') return i + 1
    if (ch === '\\') {
      const next = text[i + 1]
      if (next === 'u') {
        if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) return -1
        i += 6
        continue
      }
      if (next === undefined || !'"\\/bfnrt'.includes(next)) return -1
      i += 2
      continue
    }
    // A control character is never allowed raw inside a JSON string.
    if (ch < ' ') return -1
    i += 1
  }
  return -1
}

/**
 * A small scanner that only finds where a text stops being JSON. JSON.parse's own messages name the position in
 * newer V8 in one wording and omit it in another («Unexpected token ',', …»); this gives the line either way.
 */
const scanValue = (text: string, at: number): Scan => {
  const start = skipSpace(text, at)
  if (start >= text.length) return { bad: start }
  const ch = text[start]
  if (ch === '"') {
    const end = scanString(text, start)
    return end < 0 ? { bad: text.length } : { end }
  }
  if (ch === '{') {
    let i = skipSpace(text, start + 1)
    if (text[i] === '}') return { end: i + 1 }
    for (;;) {
      i = skipSpace(text, i)
      if (text[i] !== '"') return { bad: i }
      const keyEnd = scanString(text, i)
      if (keyEnd < 0) return { bad: text.length }
      i = skipSpace(text, keyEnd)
      if (text[i] !== ':') return { bad: i }
      const value = scanValue(text, i + 1)
      if ('bad' in value) return value
      i = skipSpace(text, value.end)
      if (text[i] === ',') {
        i += 1
        continue
      }
      return text[i] === '}' ? { end: i + 1 } : { bad: i }
    }
  }
  if (ch === '[') {
    let i = skipSpace(text, start + 1)
    if (text[i] === ']') return { end: i + 1 }
    for (;;) {
      const value = scanValue(text, i)
      if ('bad' in value) return value
      i = skipSpace(text, value.end)
      if (text[i] === ',') {
        i += 1
        continue
      }
      return text[i] === ']' ? { end: i + 1 } : { bad: i }
    }
  }
  for (const word of ['true', 'false', 'null']) {
    if (text.startsWith(word, start)) return { end: start + word.length }
  }
  const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(start))
  if (number) return { end: start + number[0].length }
  return { bad: start }
}

/** The offset of the first fault, as far as the scanner can tell; null when the text reads. */
const firstFault = (text: string): number | null => {
  const value = scanValue(text, 0)
  if ('bad' in value) return value.bad
  const end = skipSpace(text, value.end)
  return end === text.length ? null : end
}

/** 1-based line and column of a 0-based offset. */
const positionAt = (text: string, offset: number): JsonPosition => {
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

/** JSON.parse keeps the position of the fault in its message; newer V8 sometimes leaves it to a token snippet. */
function positionOf(message: string, text: string): JsonPosition | null {
  const explicit = /line (\d+) column (\d+)/i.exec(message)
  if (explicit) return { line: Number(explicit[1]), column: Number(explicit[2]) }
  const offset = /position (\d+)/i.exec(message)
  if (offset) return positionAt(text, Number(offset[1]))
  const fault = firstFault(text)
  return fault === null ? null : positionAt(text, fault)
}

/** Parses a text the person typed or picked, saying where it broke rather than only that it did. */
export function parseJson(text: string): ParsedJson {
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, error: 'Не удалось разобрать JSON — проверьте запятые и кавычки', ...(positionOf(message, text) ?? {}) }
  }
}

/** The file «Экспорт» writes: the routing rules, not the whole settings file. */
export function configBundle(routing: Record<string, unknown>, exportedAt: number): ConfigBundle {
  return { format: CONFIG_BUNDLE_FORMAT, version: CONFIG_BUNDLE_VERSION, exportedAt, routing }
}

export type ReadBundle = { ok: true; routing: Record<string, unknown> } | { ok: false; error: string }

/**
 * What a picked file holds: a bundle's `routing`, or a plain routing object such as «Продвинутый» shows and a
 * person may save by hand. `plain` says which, so «Загрузить файл…» can show the file as it is rather than a
 * bundle reduced to its rules.
 */
export type ReadConfigFile = { ok: true; routing: Record<string, unknown>; plain: boolean } | { ok: false; error: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * What «Импорт» will take from a parsed file: a bundle of ours, checked against another application's JSON and
 * a newer build; or an object without `format`, taken whole as plain routing rules — `store` then runs it
 * through `sanitizeRouting`, exactly the path «Применить» takes.
 */
export function readConfigFile(value: unknown): ReadConfigFile {
  if (!isRecord(value)) return { ok: false, error: 'Это не файл конфигурации маршрутизации SenAWG' }
  if ('format' in value) {
    if (value.format !== CONFIG_BUNDLE_FORMAT) return { ok: false, error: 'Это не файл конфигурации маршрутизации SenAWG' }
    if (value.version !== CONFIG_BUNDLE_VERSION) {
      return { ok: false, error: 'Файл сохранён другой версией SenAWG — обновите приложение' }
    }
    if (!isRecord(value.routing)) return { ok: false, error: 'В файле нет правил маршрутизации' }
    return { ok: true, routing: value.routing, plain: false }
  }
  return { ok: true, routing: value, plain: true }
}

/** What «Импорт» takes from a parsed file, whichever of the two shapes it is. */
export function readBundle(value: unknown): ReadBundle {
  const read = readConfigFile(value)
  return read.ok ? { ok: true, routing: read.routing } : read
}
