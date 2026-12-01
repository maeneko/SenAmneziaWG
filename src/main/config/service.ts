import { copyFileSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ConfigExportResult, ConfigFileResult, ConfigResult, ConfigState } from '../../shared/configBundle'
import { ROUTING_DEFAULTS, sanitizeRouting, type RoutingSettings } from '../../shared/routingRules'
import type { Settings } from '../settings'
import { configBundle, parseJson, readBundle, readConfigFile } from './bundle'
import {
  DUPLICATE_PROFILE,
  profileName,
  profileNameError,
  profileViews,
  readProfiles,
  writeProfiles,
  type ConfigProfiles
} from './profiles'

/** The two file dialogs «Конфигурация» opens: a path, or null when the person closed the dialog. */
export interface ConfigDialogs {
  save(defaultName: string): Promise<string | null>
  /** «Импорт»: a bundle or a plain routing file. */
  open(): Promise<string | null>
  /** «Загрузить файл…»: the file's text goes to the editor, nothing is applied. */
  load(): Promise<string | null>
}

export interface ConfigServiceDeps {
  /** Usually app.getPath('userData'): settings.json and routing-profiles.json live here. */
  dir: string
  /** The settings in use now, main-owned values included. */
  load(): Settings
  /** Writes a settings object as it is: other keys keep exactly what the file had. */
  write(next: Record<string, unknown>): void
  /** The routing changed: the window may pick it up. */
  changed?(): void
  /** Absent where there is no window to ask; «Экспорт» и «Импорт» then say so. */
  dialogs?: ConfigDialogs
  now?(): number
}

const SETTINGS_FILE = 'settings.json'
const DATE_PAD = (n: number): string => String(n).padStart(2, '0')
const NOT_OBJECT = 'Правила маршрутизации должны быть объектом JSON'
const REFUSED = 'Правила маршрутизации не прошли проверку — проверьте режим, списки и правила'
/** «Загрузить файл…» takes a routing file, not a dump: the size is read before the text, so a huge one is never read. */
const MAX_CONFIG_FILE_BYTES = 1024 * 1024

/** senawg-config-YYYY-MM-DD.json, in the person's own day. */
export const bundleFileName = (at: number): string => {
  const date = new Date(at)
  return `senawg-config-${date.getFullYear()}-${DATE_PAD(date.getMonth() + 1)}-${DATE_PAD(date.getDate())}.json`
}

const sentence = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * «Маршрутизация → Конфигурация»: the `routing` rules as text, the named sets beside them, and the one file that
 * carries the rules to another computer. It is routing, not the application settings: the theme, the tray and every
 * other key of settings.json are never touched. Every entry point answers with a ConfigResult — a failure is a
 * sentence for the person, never an exception reaching the window.
 */
export class ConfigService {
  constructor(private readonly deps: ConfigServiceDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private settingsFile(): string {
    return join(this.deps.dir, SETTINGS_FILE)
  }

  private profiles(): ConfigProfiles {
    return readProfiles(this.deps.dir)
  }

  /** settings.json as it is on disk, unknown keys and all; null when there is none or it does not read. */
  private rawSettings(): Record<string, unknown> | null {
    try {
      const raw: unknown = JSON.parse(readFileSync(this.settingsFile(), 'utf8'))
      return isRecord(raw) ? raw : null
    } catch {
      return null
    }
  }

  /**
   * The routing in force: what the file keeps, else what the application loaded, and a sanitised default when
   * neither carries readable rules (a hand-edited or older file). Never a failure: the editor must open.
   */
  private currentRouting(): RoutingSettings {
    const source = this.rawSettings()?.routing ?? this.deps.load().routing
    return sanitizeRouting(source) ?? sanitizeRouting(ROUTING_DEFAULTS) ?? ROUTING_DEFAULTS
  }

  /**
   * The previous file, kept beside the new one. There is nothing to keep on a first write; an older backup is
   * then removed so `.bak` always means «the version before the last change», not one from weeks ago.
   */
  private backup(): void {
    const file = this.settingsFile()
    try {
      copyFileSync(file, `${file}.bak`)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      rmSync(`${file}.bak`, { force: true })
    }
  }

  /**
   * Validates the rules, backs up, replaces `routing` in the settings file and records which set (if any) they
   * now are. Every other key of the file is written back exactly as it was.
   */
  private store(routing: unknown, active: string | null): ConfigResult {
    const clean = sanitizeRouting(routing)
    if (!clean) return { ok: false, error: REFUSED }
    try {
      const base = this.rawSettings() ?? (this.deps.load() as unknown as Record<string, unknown>)
      this.backup()
      this.deps.write({ ...base, routing: clean })
      const profiles = this.profiles()
      if (profiles.active !== active) writeProfiles(this.deps.dir, { ...profiles, active })
      this.deps.changed?.()
      return { ok: true }
    } catch (err) {
      return { ok: false, error: `Не удалось сохранить настройки: ${sentence(err)}` }
    }
  }

  /** The set the current routing was last taken from, for the screen that only needs the name. */
  configActive(): string | null {
    return this.profiles().active
  }

  configState(): ConfigState {
    const profiles = this.profiles()
    return {
      json: JSON.stringify(this.currentRouting(), null, 2),
      profiles: profileViews(profiles.items),
      active: profiles.active
    }
  }

  applyConfigJson(json: string): ConfigResult {
    const parsed = parseJson(typeof json === 'string' ? json : '')
    if (!parsed.ok) return parsed
    if (!isRecord(parsed.value)) return { ok: false, error: NOT_OBJECT }
    return this.store(parsed.value, null)
  }

  async exportConfig(): Promise<ConfigExportResult> {
    if (!this.deps.dialogs) return { ok: false, error: 'Сохранение файла недоступно' }
    try {
      const at = this.now()
      const path = await this.deps.dialogs.save(bundleFileName(at))
      if (!path) return { ok: false, canceled: true }
      const routing = this.currentRouting() as unknown as Record<string, unknown>
      writeFileSync(path, JSON.stringify(configBundle(routing, at), null, 2))
      return { ok: true, path }
    } catch (err) {
      return { ok: false, error: `Не удалось сохранить файл: ${sentence(err)}` }
    }
  }

  async importConfig(): Promise<ConfigResult> {
    if (!this.deps.dialogs) return { ok: false, error: 'Выбор файла недоступен' }
    try {
      const path = await this.deps.dialogs.open()
      if (!path) return { ok: false, canceled: true }
      const parsed = parseJson(readFileSync(path, 'utf8'))
      if (!parsed.ok) return parsed
      const bundle = readBundle(parsed.value)
      if (!bundle.ok) return bundle
      return this.store(bundle.routing, null)
    } catch (err) {
      return { ok: false, error: `Не удалось прочитать файл: ${sentence(err)}` }
    }
  }

  /**
   * «Загрузить файл…»: the picked file's text for the editor, applied by nothing — the person looks it over and
   * presses «Применить» themselves. A bundle is reduced to its `routing`, a plain routing file is shown as it is.
   * The size is read first: a file over 1 MiB is refused rather than slurped into memory.
   */
  async configLoadFile(): Promise<ConfigFileResult> {
    if (!this.deps.dialogs) return { ok: false, error: 'Выбор файла недоступен' }
    try {
      const path = await this.deps.dialogs.load()
      if (!path) return { ok: false, canceled: true }
      if (statSync(path).size > MAX_CONFIG_FILE_BYTES) return { ok: false, error: 'Файл больше 1 МБ' }
      const parsed = parseJson(readFileSync(path, 'utf8'))
      if (!parsed.ok) return parsed
      const file = readConfigFile(parsed.value)
      if (!file.ok) return file
      return { ok: true, text: JSON.stringify(file.plain ? parsed.value : file.routing, null, 2) }
    } catch (err) {
      return { ok: false, error: `Не удалось прочитать файл: ${sentence(err)}` }
    }
  }

  saveConfigProfile(name: string): ConfigResult {
    const problem = profileNameError(name)
    if (problem) return { ok: false, error: problem }
    const clean = profileName(name)
    const profiles = this.profiles()
    if (profiles.items.some((item) => item.name === clean)) return { ok: false, error: DUPLICATE_PROFILE }
    try {
      const routing = this.currentRouting() as unknown as Record<string, unknown>
      const items = [...profiles.items, { name: clean, savedAt: this.now(), routing }]
      // The routing was just taken as this set: it is the one it came from.
      writeProfiles(this.deps.dir, { active: clean, items })
      return { ok: true }
    } catch (err) {
      return { ok: false, error: `Не удалось сохранить набор: ${sentence(err)}` }
    }
  }

  applyConfigProfile(name: string): ConfigResult {
    const clean = typeof name === 'string' ? name.trim() : ''
    const item = this.profiles().items.find((profile) => profile.name === clean)
    if (!item) return { ok: false, error: 'Набора с таким именем нет' }
    return this.store(item.routing, item.name)
  }

  /**
   * «По умолчанию»: the routing in force is no longer attributed to a set. Only the pointer moves: the live
   * `settings.routing` and the sets themselves stay exactly as they were, and nothing is written when no set
   * was active in the first place.
   */
  configProfileClear(): ConfigResult {
    const profiles = this.profiles()
    if (profiles.active === null) return { ok: true }
    try {
      writeProfiles(this.deps.dir, { ...profiles, active: null })
      return { ok: true }
    } catch (err) {
      return { ok: false, error: `Не удалось отменить выбор набора: ${sentence(err)}` }
    }
  }

  /**
   * «Применить» from a set's rules editor: the text replaces the set's rules, the set may be renamed in the same
   * step, and the routing in force becomes exactly it. The live settings are written first, through the same
   * validate, backup and write path as «Применить» on the text; the set is rewritten only after that succeeds.
   */
  configProfileSet(from: string, to: string, json: string): ConfigResult {
    const problem = profileNameError(to)
    if (problem) return { ok: false, error: problem }
    const fromName = typeof from === 'string' ? from.trim() : ''
    const target = profileName(to)
    const profiles = this.profiles()
    const index = profiles.items.findIndex((item) => item.name === fromName)
    if (index < 0) return { ok: false, error: 'Набора с таким именем нет' }
    if (target !== fromName && profiles.items.some((item) => item.name === target)) {
      return { ok: false, error: DUPLICATE_PROFILE }
    }
    const parsed = parseJson(typeof json === 'string' ? json : '')
    if (!parsed.ok) return parsed
    if (!isRecord(parsed.value)) return { ok: false, error: NOT_OBJECT }
    const clean = sanitizeRouting(parsed.value)
    if (!clean) return { ok: false, error: REFUSED }
    try {
      const base = this.rawSettings() ?? (this.deps.load() as unknown as Record<string, unknown>)
      this.backup()
      this.deps.write({ ...base, routing: clean })
      const savedAt = this.now()
      const items = profiles.items.map((item, at) =>
        at === index ? { name: target, savedAt, routing: clean as unknown as Record<string, unknown> } : item
      )
      writeProfiles(this.deps.dir, { active: target, items })
      this.deps.changed?.()
      return { ok: true }
    } catch (err) {
      return { ok: false, error: `Не удалось сохранить набор: ${sentence(err)}` }
    }
  }

  /**
   * A new set written in the rules editor: its text is validated and becomes the routing in force through the same
   * backup and write path as «Применить», and is then kept as the set it came from. Nothing is written until the
   * name, the text and the rules have all been accepted.
   */
  configProfileCreate(name: string, json: string): ConfigResult {
    const problem = profileNameError(name)
    if (problem) return { ok: false, error: problem }
    const clean = profileName(name)
    const profiles = this.profiles()
    if (profiles.items.some((item) => item.name === clean)) return { ok: false, error: DUPLICATE_PROFILE }
    const parsed = parseJson(typeof json === 'string' ? json : '')
    if (!parsed.ok) return parsed
    if (!isRecord(parsed.value)) return { ok: false, error: NOT_OBJECT }
    const routing = sanitizeRouting(parsed.value)
    if (!routing) return { ok: false, error: REFUSED }
    try {
      const base = this.rawSettings() ?? (this.deps.load() as unknown as Record<string, unknown>)
      this.backup()
      this.deps.write({ ...base, routing })
      const items = [
        ...profiles.items,
        { name: clean, savedAt: this.now(), routing: routing as unknown as Record<string, unknown> }
      ]
      writeProfiles(this.deps.dir, { active: clean, items })
      this.deps.changed?.()
      return { ok: true }
    } catch (err) {
      return { ok: false, error: `Не удалось сохранить набор: ${sentence(err)}` }
    }
  }

  renameConfigProfile(from: string, to: string): ConfigResult {
    const problem = profileNameError(to)
    if (problem) return { ok: false, error: problem }
    const fromName = typeof from === 'string' ? from.trim() : ''
    const target = profileName(to)
    const profiles = this.profiles()
    const index = profiles.items.findIndex((item) => item.name === fromName)
    if (index < 0) return { ok: false, error: 'Набора с таким именем нет' }
    if (target === fromName) return { ok: true }
    if (profiles.items.some((item) => item.name === target)) return { ok: false, error: DUPLICATE_PROFILE }
    try {
      const items = profiles.items.map((item, at) => (at === index ? { ...item, name: target } : item))
      const active = profiles.active === fromName ? target : profiles.active
      writeProfiles(this.deps.dir, { active, items })
      return { ok: true }
    } catch (err) {
      return { ok: false, error: `Не удалось переименовать набор: ${sentence(err)}` }
    }
  }

  deleteConfigProfile(name: string): ConfigResult {
    const clean = typeof name === 'string' ? name.trim() : ''
    const profiles = this.profiles()
    if (!profiles.items.some((item) => item.name === clean)) return { ok: false, error: 'Набора с таким именем нет' }
    try {
      writeProfiles(this.deps.dir, {
        active: profiles.active === clean ? null : profiles.active,
        items: profiles.items.filter((item) => item.name !== clean)
      })
      return { ok: true }
    } catch (err) {
      return { ok: false, error: `Не удалось удалить набор: ${sentence(err)}` }
    }
  }
}
