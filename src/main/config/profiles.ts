import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_PROFILE_NAME_MAX, type ConfigProfileMeta, type ConfigProfileView } from '../../shared/configBundle'

/** A named set of routing rules, as routing-profiles.json keeps it. */
export interface ConfigProfile extends ConfigProfileMeta {
  /** The `routing` object when the set was saved; sanitised again on the way back in. */
  routing: Record<string, unknown>
}

/** routing-profiles.json: the sets, and which one the current routing was last taken from. */
export interface ConfigProfiles {
  active: string | null
  items: ConfigProfile[]
}

export const PROFILES_VERSION = 1
/** Beside settings.json; the old profiles.json (whole settings) is a different scope and is not read. */
export const PROFILES_FILE = 'routing-profiles.json'

export const profilesPath = (dir: string): string => join(dir, PROFILES_FILE)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const profileFrom = (value: unknown): ConfigProfile | null => {
  if (!isRecord(value) || typeof value.name !== 'string' || !value.name.trim()) return null
  if (!isRecord(value.routing)) return null
  return {
    name: value.name.trim(),
    savedAt: typeof value.savedAt === 'number' && Number.isFinite(value.savedAt) ? value.savedAt : 0,
    routing: value.routing
  }
}

/**
 * The sets on disk. A missing or corrupt file is no sets at all: a broken routing-profiles.json must not keep the
 * application from starting, and the settings file beside it is untouched by it.
 */
export function readProfiles(dir: string): ConfigProfiles {
  try {
    const raw: unknown = JSON.parse(readFileSync(profilesPath(dir), 'utf8'))
    if (!isRecord(raw) || !Array.isArray(raw.items)) return { active: null, items: [] }
    const seen = new Set<string>()
    const items = raw.items
      .map(profileFrom)
      .filter((item): item is ConfigProfile => item !== null)
      // A hand-edited file may repeat a name; the first one is the set, the rest are not addressable.
      .filter((item) => {
        if (seen.has(item.name)) return false
        seen.add(item.name)
        return true
      })
    const active = typeof raw.active === 'string' && seen.has(raw.active) ? raw.active : null
    return { active, items }
  } catch {
    return { active: null, items: [] }
  }
}

/** Writes routing-profiles.json atomically, like the settings file. */
export function writeProfiles(dir: string, state: ConfigProfiles): void {
  mkdirSync(dir, { recursive: true })
  const file = profilesPath(dir)
  writeFileSync(`${file}.tmp`, JSON.stringify({ version: PROFILES_VERSION, active: state.active, items: state.items }, null, 2))
  renameSync(`${file}.tmp`, file)
}

/** What the dialog reads: names, when each was saved, and its rules pretty-printed. */
export const profileViews = (items: ConfigProfile[]): ConfigProfileView[] =>
  items.map(({ name, savedAt, routing }) => ({ name, savedAt, json: JSON.stringify(routing, null, 2) }))

/** Why a set cannot be named so; null when it can. The name is taken trimmed, as the dialog trims it. */
export function profileNameError(name: unknown): string | null {
  if (typeof name !== 'string' || !name.trim()) return 'Введите имя набора'
  if (name.trim().length > CONFIG_PROFILE_NAME_MAX) return `Имя набора длиннее ${CONFIG_PROFILE_NAME_MAX} символов`
  return null
}

/** Trims a name the way the store keeps it. */
export const profileName = (name: string): string => name.trim()

/** The sentence for a name already in the store. */
export const DUPLICATE_PROFILE = 'Набор с таким именем уже есть'
