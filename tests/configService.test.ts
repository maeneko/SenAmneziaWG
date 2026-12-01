import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RoutingSettings } from '../src/shared/routingRules'
import type { ConfigDialogs } from '../src/main/config/service'

// settings.ts asks Electron for userData; the tests hand it a fresh folder per case.
const env = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({ app: { getPath: () => env.userData } }))

const { ConfigService, bundleFileName } = await import('../src/main/config/service')
const { DUPLICATE_PROFILE, profilesPath } = await import('../src/main/config/profiles')
const { loadSettings, settingsPath, writeSettings, writeSettingsFile } = await import('../src/main/settings')
const { MAX_ADVANCED_RULES, MAX_ROUTING_RULES, ROUTING_DEFAULTS, sanitizeRouting } = await import('../src/shared/routingRules')

const NOW = new Date(2026, 10, 22, 10, 30, 0).getTime()
/** The old, whole-settings file: must be ignored, never migrated or deleted. */
const OLD_PROFILES = (): string => join(env.userData, 'profiles.json')

const ROUTING: RoutingSettings = {
  name: 'Дом',
  mode: 'simple',
  simple: { kind: 'except', sites: ['example.com', 'example.org'] },
  through: { sites: [], apps: [] },
  bypass: { sites: [], apps: [] },
  block: { sites: [] },
  final: 'proxy',
  rules: []
}

/** The settings the tests start from: a few values that differ from the defaults, plus routing. */
const START = {
  traffic: 'split' as const,
  theme: 'dark' as const,
  diagnostics: true,
  lastTunnelId: 't-1',
  dismissedNotices: ['n1'],
  notifiedNotices: ['n2'],
  notifiedUpdate: '1.2.3',
  routing: ROUTING
}

/** Every key but `routing`: a deep equal on this proves the rest of the file was not touched. */
const withoutRouting = (value: Record<string, unknown>): Record<string, unknown> => {
  const { routing: _routing, ...rest } = value
  return rest
}

const settingsOnDisk = (): Record<string, unknown> => JSON.parse(readFileSync(settingsPath(), 'utf8')) as Record<string, unknown>

const clean = (routing: unknown): Record<string, unknown> => sanitizeRouting(routing) as unknown as Record<string, unknown>

interface StoredProfile {
  name: string
  savedAt: number
  routing: Record<string, unknown>
  settings?: unknown
}

interface ProfileFile {
  version: number
  active: string | null
  items: StoredProfile[]
}

const profileFile = (): ProfileFile => JSON.parse(readFileSync(profilesPath(env.userData), 'utf8')) as ProfileFile

beforeEach(() => {
  env.userData = mkdtempSync(join(tmpdir(), 'senawg-config-'))
  writeSettings({ ...loadSettings(), ...START })
  // A key the application does not know, to prove it survives an apply.
  const raw = settingsOnDisk()
  raw.futureKey = { keep: [1, 2] }
  writeFileSync(settingsPath(), JSON.stringify(raw, null, 2), 'utf8')
})

afterEach(() => {
  rmSync(env.userData, { recursive: true, force: true })
})

const service = (dialogs?: ConfigDialogs): InstanceType<typeof ConfigService> =>
  new ConfigService({ dir: env.userData, load: loadSettings, write: writeSettingsFile, dialogs, now: () => NOW })

/** All three dialogs answer with the same path, or null for a canceled one. */
const dialogsFor = (path: string | null): ConfigDialogs => ({
  save: async () => path,
  open: async () => path,
  load: async () => path
})

describe('configState', () => {
  it('shows only the routing object, pretty-printed', () => {
    const state = service().configState()
    expect(state.json).toBe(JSON.stringify(ROUTING, null, 2))
    expect(JSON.parse(state.json)).toEqual(ROUTING)
    expect(state.json).not.toContain('"traffic"')
    expect(state.json).not.toContain('"theme"')
    expect(state.profiles).toEqual([])
    expect(state.active).toBeNull()
  })

  it('falls back to the sanitised default when settings.json has no routing', () => {
    const raw = settingsOnDisk()
    delete raw.routing
    writeFileSync(settingsPath(), JSON.stringify(raw, null, 2), 'utf8')
    expect(JSON.parse(service().configState().json)).toEqual(ROUTING_DEFAULTS)
  })

  it('falls back to the default when routing is garbage or the file does not read', () => {
    writeFileSync(settingsPath(), JSON.stringify({ traffic: 'split', routing: 'nope' }, null, 2), 'utf8')
    expect(JSON.parse(service().configState().json)).toEqual(ROUTING_DEFAULTS)
    writeFileSync(settingsPath(), '{broken', 'utf8')
    expect(JSON.parse(service().configState().json)).toEqual(ROUTING_DEFAULTS)
  })
})

describe('applyConfigJson', () => {
  it('points at the line and column of a fault JSON.parse words without a position', () => {
    const result = service().applyConfigJson('{\n  "mode": "simple",\n  "bad": ,\n}')
    expect(result.ok).toBe(false)
    expect(result.line).toBe(3)
    expect(result.column).toBe(10)
  })

  it('reads the line and column JSON.parse does name', () => {
    const result = service().applyConfigJson('{\n  "mode": "simple",\n  "bad": 1\n')
    expect(result.ok).toBe(false)
    expect(result.line).toBe(4)
    expect(result.column).toBe(1)
  })

  it('replaces routing and leaves every other key of settings.json exactly as it was', () => {
    const before = settingsOnDisk()
    const next: RoutingSettings = { ...ROUTING, name: 'Новый', bypass: { sites: ['suffix:example.net'], apps: [] } }
    expect(service().applyConfigJson(JSON.stringify(next))).toEqual({ ok: true })

    const after = settingsOnDisk()
    expect(after.routing).toEqual(next)
    expect(withoutRouting(after)).toEqual(withoutRouting(before))
    expect(after.futureKey).toEqual({ keep: [1, 2] })
    // The whole text is the old one with the routing value swapped: key order and values untouched.
    expect(readFileSync(settingsPath(), 'utf8')).toBe(JSON.stringify({ ...before, routing: clean(next) }, null, 2))
    expect(service().configState().json).toBe(JSON.stringify(next, null, 2))
  })

  it('keeps the previous file in settings.json.bak before writing', () => {
    const previous = readFileSync(settingsPath(), 'utf8')
    expect(service().applyConfigJson(JSON.stringify({ ...ROUTING, name: 'Изменено' }))).toEqual({ ok: true })
    expect(readFileSync(`${settingsPath()}.bak`, 'utf8')).toBe(previous)
    expect(settingsOnDisk().routing).toMatchObject({ name: 'Изменено' })
  })

  it('takes nothing but an object', () => {
    const previous = readFileSync(settingsPath(), 'utf8')
    expect(service().applyConfigJson('[1, 2]')).toEqual({ ok: false, error: 'Правила маршрутизации должны быть объектом JSON' })
    expect(service().applyConfigJson('"rules"')).toEqual({ ok: false, error: 'Правила маршрутизации должны быть объектом JSON' })
    expect(readFileSync(settingsPath(), 'utf8')).toBe(previous)
  })

  it('refuses rules the helper cannot parse, without touching the file', () => {
    const previous = readFileSync(settingsPath(), 'utf8')
    const result = service().applyConfigJson(JSON.stringify({ ...ROUTING, through: { sites: ['nonsense:1.2.3.4'], apps: [] } }))
    expect(result.ok).toBe(false)
    expect(result.error).toContain('не прошли проверку')
    expect(readFileSync(settingsPath(), 'utf8')).toBe(previous)
    expect(existsSync(`${settingsPath()}.bak`)).toBe(false)
  })

  it('enforces the routing caps through the shared sanitiser', () => {
    const rules = Array.from({ length: MAX_ADVANCED_RULES + 1 }, (_, i) => ({ name: `Правило ${i}`, action: 'proxy' as const, lines: [], enabled: true }))
    const result = service().applyConfigJson(JSON.stringify({ ...ROUTING, mode: 'rules', rules }))
    expect(result.ok).toBe(false)
    expect(settingsOnDisk().routing).toEqual(ROUTING)
  })
})

describe('profiles', () => {
  it('saves the current routing alone in routing-profiles.json and makes the set active', () => {
    const config = service()
    expect(config.saveConfigProfile('  Игра  ')).toEqual({ ok: true })
    const state = config.configState()
    expect(state.profiles.map((p) => p.name)).toEqual(['Игра'])
    expect(state.profiles[0].savedAt).toBe(NOW)
    expect(state.profiles[0].json).toBe(JSON.stringify(ROUTING, null, 2))
    expect(state.active).toBe('Игра')

    const file = profileFile()
    expect(file.version).toBe(1)
    expect(file.active).toBe('Игра')
    expect(file.items[0].routing).toEqual(ROUTING)
    expect(file.items[0].settings).toBeUndefined()
    expect(Object.keys(file.items[0]).sort()).toEqual(['name', 'routing', 'savedAt'])
  })

  it('ignores a leftover profiles.json from the whole-settings scope', () => {
    const oldText = JSON.stringify(
      { version: 1, active: 'Старое', items: [{ name: 'Старое', savedAt: 1, settings: { traffic: 'hidden' } }] },
      null,
      2
    )
    writeFileSync(OLD_PROFILES(), oldText, 'utf8')
    const config = service()
    expect(config.configState()).toMatchObject({ profiles: [], active: null })
    expect(config.saveConfigProfile('Игра')).toEqual({ ok: true })
    // Not migrated, not deleted, not rewritten.
    expect(readFileSync(OLD_PROFILES(), 'utf8')).toBe(oldText)
    expect(existsSync(profilesPath(env.userData))).toBe(true)
    expect(config.configState().profiles.map((p) => p.name)).toEqual(['Игра'])
  })

  it('refuses an empty, a too-long and a duplicate name, trimming first', () => {
    const config = service()
    expect(config.saveConfigProfile('   ')).toEqual({ ok: false, error: 'Введите имя набора' })
    expect(config.saveConfigProfile('x'.repeat(41)).ok).toBe(false)
    expect(config.saveConfigProfile('Работа')).toEqual({ ok: true })
    expect(config.saveConfigProfile(' Работа ')).toEqual({ ok: false, error: DUPLICATE_PROFILE })
    expect(config.saveConfigProfile('x'.repeat(40))).toEqual({ ok: true })
  })

  it('applies a set through the same validate and backup path, and marks it active', () => {
    const config = service()
    config.saveConfigProfile('Игра')
    config.applyConfigJson(JSON.stringify({ ...ROUTING, name: 'Другое', bypass: { sites: ['suffix:other.example'], apps: [] } }))
    expect(config.configState().active).toBeNull()
    const previous = readFileSync(settingsPath(), 'utf8')
    expect(config.applyConfigProfile('Игра')).toEqual({ ok: true })
    expect(readFileSync(`${settingsPath()}.bak`, 'utf8')).toBe(previous)
    expect(settingsOnDisk().routing).toEqual(ROUTING)
    expect(settingsOnDisk().traffic).toBe('split')
    expect(settingsOnDisk().theme).toBe('dark')
    expect(settingsOnDisk().lastTunnelId).toBe('t-1')
    expect(config.configState().active).toBe('Игра')
  })

  it('sanitises a hand-edited set and refuses one whose routing is not rules', () => {
    const config = service()
    config.saveConfigProfile('Игра')
    const file = profileFile()
    file.items[0].routing = { ...clean(ROUTING), name: 'Изменено', extra: 'dropped' }
    writeFileSync(profilesPath(env.userData), JSON.stringify(file), 'utf8')
    expect(config.applyConfigProfile('Игра')).toEqual({ ok: true })
    expect(settingsOnDisk().routing).toEqual({ ...clean(ROUTING), name: 'Изменено' })
    expect(settingsOnDisk().routing).not.toHaveProperty('extra')

    const previous = readFileSync(settingsPath(), 'utf8')
    file.items[0].routing = 42 as unknown as Record<string, unknown>
    writeFileSync(profilesPath(env.userData), JSON.stringify(file), 'utf8')
    const refused = config.applyConfigProfile('Игра')
    expect(refused.ok).toBe(false)
    expect(readFileSync(settingsPath(), 'utf8')).toBe(previous)
  })

  it("renames a set, follows it when active, and refuses another set's name", () => {
    const config = service()
    config.saveConfigProfile('Игра')
    config.saveConfigProfile('Работа')
    expect(config.renameConfigProfile('Работа', 'Дом')).toEqual({ ok: true })
    expect(config.configState().profiles.map((p) => p.name)).toEqual(['Игра', 'Дом'])
    expect(config.renameConfigProfile('Дом', 'Игра')).toEqual({ ok: false, error: DUPLICATE_PROFILE })
    expect(config.renameConfigProfile('Дом', 'x'.repeat(41))).toEqual({ ok: false, error: `Имя набора длиннее 40 символов` })
    expect(config.renameConfigProfile('Нет', 'Что-то')).toEqual({ ok: false, error: 'Набора с таким именем нет' })
    // The active set followed its new name.
    expect(config.configState().active).toBe('Дом')
    expect(config.applyConfigProfile('Дом')).toEqual({ ok: true })
    expect(config.configState().active).toBe('Дом')
  })

  it('deletes a set and clears active only when it pointed there', () => {
    const config = service()
    config.saveConfigProfile('Игра')
    config.saveConfigProfile('Работа')
    expect(config.deleteConfigProfile('Работа')).toEqual({ ok: true })
    expect(config.configState().active).toBeNull()
    config.applyConfigProfile('Игра')
    expect(config.configState().active).toBe('Игра')
    expect(config.deleteConfigProfile('Нет')).toEqual({ ok: false, error: 'Набора с таким именем нет' })
    expect(config.deleteConfigProfile('Игра')).toEqual({ ok: true })
    expect(config.configState()).toMatchObject({ profiles: [], active: null })
  })

  it('starts with no sets when routing-profiles.json is corrupt', () => {
    writeFileSync(profilesPath(env.userData), '{not json', 'utf8')
    const config = service()
    expect(config.configState()).toMatchObject({ profiles: [], active: null })
    expect(config.saveConfigProfile('Игра')).toEqual({ ok: true })
    expect(config.configState().profiles.map((p) => p.name)).toEqual(['Игра'])
  })

  it('drops broken entries, old-scope entries and an active name that points nowhere', () => {
    writeFileSync(
      profilesPath(env.userData),
      JSON.stringify({
        version: 1,
        active: 'Пропавший',
        items: [
          null,
          { name: '', routing: {} },
          { name: 'Без правил' },
          { name: 'Старая', savedAt: 2, settings: { traffic: 'hidden' } },
          { name: 'Целая', savedAt: 1, routing: ROUTING }
        ]
      }),
      'utf8'
    )
    const state = service().configState()
    expect(state.profiles).toEqual([{ name: 'Целая', savedAt: 1, json: JSON.stringify(ROUTING, null, 2) }])
    expect(state.active).toBeNull()
  })
})

describe('configProfileSet', () => {
  const NEXT: RoutingSettings = { ...ROUTING, name: 'Новое', bypass: { sites: ['suffix:next.example'], apps: [] } }

  it("replaces a set's rules, writes them live and makes the set active", () => {
    const config = service()
    config.saveConfigProfile('Игра')
    config.applyConfigJson(JSON.stringify({ ...ROUTING, name: 'Другое' }))
    const before = settingsOnDisk()
    const previous = readFileSync(settingsPath(), 'utf8')

    expect(config.configProfileSet('Игра', 'Игра', JSON.stringify(NEXT))).toEqual({ ok: true })

    const state = config.configState()
    expect(state.profiles.map((p) => p.name)).toEqual(['Игра'])
    expect(state.profiles[0].json).toBe(JSON.stringify(NEXT, null, 2))
    expect(state.active).toBe('Игра')
    expect(settingsOnDisk().routing).toEqual(NEXT)
    expect(withoutRouting(settingsOnDisk())).toEqual(withoutRouting(before))
    expect(settingsOnDisk().futureKey).toEqual({ keep: [1, 2] })
    expect(readFileSync(`${settingsPath()}.bak`, 'utf8')).toBe(previous)
    expect(profileFile().items[0].routing).toEqual(clean(NEXT))
  })

  it('renames and rewrites the set in one call, leaving no duplicate behind', () => {
    const config = service()
    config.saveConfigProfile('Игра')
    config.saveConfigProfile('Работа')

    expect(config.configProfileSet('Работа', 'Дом', JSON.stringify(NEXT))).toEqual({ ok: true })

    const state = config.configState()
    expect(state.profiles.map((p) => p.name)).toEqual(['Игра', 'Дом'])
    expect(state.profiles.filter((p) => p.name === 'Дом')).toHaveLength(1)
    expect(state.profiles.find((p) => p.name === 'Дом')?.json).toBe(JSON.stringify(NEXT, null, 2))
    expect(state.active).toBe('Дом')
    expect(settingsOnDisk().routing).toEqual(NEXT)
    expect(config.applyConfigProfile('Дом')).toEqual({ ok: true })
  })

  it("refuses another set's name, an invalid name and a missing set without touching anything", () => {
    const config = service()
    config.saveConfigProfile('Игра')
    config.saveConfigProfile('Работа')
    const previous = readFileSync(settingsPath(), 'utf8')

    expect(config.configProfileSet('Работа', 'Игра', JSON.stringify(NEXT))).toEqual({ ok: false, error: DUPLICATE_PROFILE })
    expect(config.configProfileSet('Работа', '   ', JSON.stringify(NEXT))).toEqual({ ok: false, error: 'Введите имя набора' })
    expect(config.configProfileSet('Нет', 'Что-то', JSON.stringify(NEXT))).toEqual({ ok: false, error: 'Набора с таким именем нет' })

    expect(readFileSync(settingsPath(), 'utf8')).toBe(previous)
    expect(config.configState().profiles.map((p) => p.name)).toEqual(['Игра', 'Работа'])
    expect(config.configState().active).toBe('Работа')
  })

  it('points at the line and column of broken JSON and keeps the set as it was', () => {
    const config = service()
    config.saveConfigProfile('Игра')
    const previous = readFileSync(settingsPath(), 'utf8')

    const result = config.configProfileSet('Игра', 'Игра', '{\n  "mode": "simple",\n  "bad": ,\n}')
    expect(result.ok).toBe(false)
    expect(result.line).toBe(3)
    expect(result.column).toBe(10)
    expect(readFileSync(settingsPath(), 'utf8')).toBe(previous)
    expect(config.configState().profiles[0].json).toBe(JSON.stringify(ROUTING, null, 2))
  })

  it('takes nothing but an object, and refuses rules the sanitiser rejects', () => {
    const config = service()
    config.saveConfigProfile('Игра')
    const previous = readFileSync(settingsPath(), 'utf8')

    expect(config.configProfileSet('Игра', 'Игра', '[1, 2]')).toEqual({
      ok: false,
      error: 'Правила маршрутизации должны быть объектом JSON'
    })
    const refused = config.configProfileSet('Игра', 'Игра', JSON.stringify({ ...NEXT, through: { sites: ['nonsense:1.2.3.4'], apps: [] } }))
    expect(refused.ok).toBe(false)
    expect(refused.error).toContain('не прошли проверку')

    expect(readFileSync(settingsPath(), 'utf8')).toBe(previous)
    expect(config.configState().profiles[0].json).toBe(JSON.stringify(ROUTING, null, 2))
  })

  it('stamps the set with the time of this save', () => {
    service().saveConfigProfile('Игра')
    expect(service().configState().profiles[0].savedAt).toBe(NOW)

    const later = new ConfigService({ dir: env.userData, load: loadSettings, write: writeSettingsFile, now: () => NOW + 1000 })
    expect(later.configProfileSet('Игра', 'Игра', JSON.stringify(NEXT))).toEqual({ ok: true })
    expect(later.configState().profiles[0].savedAt).toBe(NOW + 1000)
  })
})

describe('configProfileCreate', () => {
  const NEXT: RoutingSettings = { ...ROUTING, name: 'Новый', bypass: { sites: ['suffix:created.example'], apps: [] } }

  it('writes the new rules live and keeps them as a new active set', () => {
    const config = service()
    config.saveConfigProfile('Игра')
    const before = settingsOnDisk()
    const previous = readFileSync(settingsPath(), 'utf8')

    expect(config.configProfileCreate('  Новое  ', JSON.stringify(NEXT))).toEqual({ ok: true })

    expect(settingsOnDisk().routing).toEqual(NEXT)
    expect(withoutRouting(settingsOnDisk())).toEqual(withoutRouting(before))
    expect(settingsOnDisk().futureKey).toEqual({ keep: [1, 2] })
    expect(readFileSync(`${settingsPath()}.bak`, 'utf8')).toBe(previous)

    const state = config.configState()
    expect(state.profiles.map((p) => p.name)).toEqual(['Игра', 'Новое'])
    expect(state.profiles[1].json).toBe(JSON.stringify(NEXT, null, 2))
    expect(state.profiles[1].savedAt).toBe(NOW)
    expect(state.active).toBe('Новое')
    expect(profileFile().active).toBe('Новое')
    expect(profileFile().items[1].routing).toEqual(clean(NEXT))
  })

  it('refuses a duplicate or an invalid name and writes nothing', () => {
    const config = service()
    config.saveConfigProfile('Игра')
    const previous = readFileSync(settingsPath(), 'utf8')
    const profilesBefore = readFileSync(profilesPath(env.userData), 'utf8')
    const hadBackup = existsSync(`${settingsPath()}.bak`)

    expect(config.configProfileCreate(' Игра ', JSON.stringify(NEXT))).toEqual({ ok: false, error: DUPLICATE_PROFILE })
    expect(config.configProfileCreate('   ', JSON.stringify(NEXT))).toEqual({ ok: false, error: 'Введите имя набора' })

    expect(readFileSync(settingsPath(), 'utf8')).toBe(previous)
    expect(readFileSync(profilesPath(env.userData), 'utf8')).toBe(profilesBefore)
    expect(existsSync(`${settingsPath()}.bak`)).toBe(hadBackup)
  })

  it('points at the line and column of broken JSON and writes nothing', () => {
    const previous = readFileSync(settingsPath(), 'utf8')
    const result = service().configProfileCreate('Новое', '{\n  "mode": "simple",\n  "bad": ,\n}')
    expect(result.ok).toBe(false)
    expect(result.line).toBe(3)
    expect(result.column).toBe(10)
    expect(readFileSync(settingsPath(), 'utf8')).toBe(previous)
    expect(existsSync(profilesPath(env.userData))).toBe(false)
    expect(existsSync(`${settingsPath()}.bak`)).toBe(false)
  })

  it('takes nothing but an object', () => {
    const config = service()
    const previous = readFileSync(settingsPath(), 'utf8')
    for (const text of ['[1, 2]', '"rules"', '42', 'null']) {
      expect(config.configProfileCreate('Новое', text)).toEqual({
        ok: false,
        error: 'Правила маршрутизации должны быть объектом JSON'
      })
    }
    expect(readFileSync(settingsPath(), 'utf8')).toBe(previous)
    expect(existsSync(profilesPath(env.userData))).toBe(false)
  })

  it('refuses rules the sanitiser rejects, over the limits or not parseable, and writes nothing', () => {
    const config = service()
    const previous = readFileSync(settingsPath(), 'utf8')

    const many = Array.from({ length: MAX_ROUTING_RULES + 1 }, (_, i) => `s${i}.example`)
    const overLimit = config.configProfileCreate('Новое', JSON.stringify({ ...ROUTING, through: { sites: many, apps: [] } }))
    expect(overLimit.ok).toBe(false)
    expect(overLimit.error).toContain('не прошли проверку')

    const unparseable = config.configProfileCreate(
      'Новое',
      JSON.stringify({ ...ROUTING, through: { sites: ['nonsense:1.2.3.4'], apps: [] } })
    )
    expect(unparseable.ok).toBe(false)
    expect(unparseable.error).toContain('не прошли проверку')

    expect(readFileSync(settingsPath(), 'utf8')).toBe(previous)
    expect(existsSync(profilesPath(env.userData))).toBe(false)
    expect(existsSync(`${settingsPath()}.bak`)).toBe(false)
  })
})

describe('configProfileClear', () => {
  it('takes the set off active, leaving the live rules and the sets themselves as they were', () => {
    const config = service()
    config.saveConfigProfile('Игра')
    const edited: RoutingSettings = { ...ROUTING, name: 'Изменено' }
    config.applyConfigJson(JSON.stringify(edited))
    config.saveConfigProfile('Работа')
    expect(config.configState().active).toBe('Работа')
    const profilesBefore = config.configState().profiles
    const liveBefore = readFileSync(settingsPath(), 'utf8')

    expect(config.configProfileClear()).toEqual({ ok: true })

    const state = config.configState()
    expect(state.active).toBeNull()
    // The rules did not change: only the pointer did.
    expect(state.json).toBe(JSON.stringify(edited, null, 2))
    expect(readFileSync(settingsPath(), 'utf8')).toBe(liveBefore)
    // The sets are all there, savedAt included.
    expect(state.profiles).toEqual(profilesBefore)
    expect(state.profiles.map((p) => p.name)).toEqual(['Игра', 'Работа'])
    expect(profileFile().items.map((item) => item.name)).toEqual(['Игра', 'Работа'])
  })

  it('answers ok when nothing is active, and writes nothing on a repeated call', () => {
    const config = service()
    // No sets at all: nothing to write.
    expect(config.configProfileClear()).toEqual({ ok: true })

    config.saveConfigProfile('Игра')
    expect(config.configProfileClear()).toEqual({ ok: true })
    const file = profilesPath(env.userData)
    const text = readFileSync(file, 'utf8')
    const stamp = statSync(file).mtimeMs

    expect(config.configProfileClear()).toEqual({ ok: true })

    expect(readFileSync(file, 'utf8')).toBe(text)
    expect(statSync(file).mtimeMs).toBe(stamp)
    expect(config.configState()).toMatchObject({ active: null })
    expect(config.configState().profiles.map((p) => p.name)).toEqual(['Игра'])
  })

  it('lets a set become active again after the default is chosen', () => {
    const config = service()
    config.saveConfigProfile('Игра')
    expect(config.configProfileClear()).toEqual({ ok: true })
    expect(config.configState().active).toBeNull()

    expect(config.applyConfigProfile('Игра')).toEqual({ ok: true })
    expect(config.configState().active).toBe('Игра')
  })
})

describe('export and import', () => {
  it('names the file by the day and writes a routing bundle', async () => {
    const path = join(env.userData, 'picked.json')
    let offered = ''
    const dialogs: ConfigDialogs = {
      save: async (name) => {
        offered = name
        return path
      },
      open: async () => path,
      load: async () => path
    }
    const config = service(dialogs)
    expect(await config.exportConfig()).toEqual({ ok: true, path })
    expect(offered).toBe('senawg-config-2026-11-22.json')
    expect(bundleFileName(NOW)).toBe(offered)
    const bundle = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    expect(bundle.format).toBe('senawg-routing')
    expect(bundle.version).toBe(1)
    expect(bundle.exportedAt).toBe(NOW)
    expect(bundle.routing).toEqual(ROUTING)
    // The rest of the settings file is not in the bundle.
    expect(bundle).not.toHaveProperty('settings')
    expect(JSON.stringify(bundle)).not.toContain('"traffic"')
  })

  it('brings the exported routing back, every other setting untouched', async () => {
    const path = join(env.userData, 'roundtrip.json')
    const dialogs: ConfigDialogs = { save: async () => path, open: async () => path, load: async () => path }
    const config = service(dialogs)
    expect(await config.exportConfig()).toEqual({ ok: true, path })
    config.applyConfigJson(JSON.stringify({ ...ROUTING, name: 'Изменено', bypass: { sites: ['suffix:changed.example'], apps: [] } }))
    config.saveConfigProfile('После')
    expect(config.configState().active).toBe('После')

    expect(await config.importConfig()).toEqual({ ok: true })
    expect(settingsOnDisk().routing).toEqual(ROUTING)
    expect(settingsOnDisk().traffic).toBe('split')
    expect(settingsOnDisk().theme).toBe('dark')
    expect(settingsOnDisk().lastTunnelId).toBe('t-1')
    // An import is not a set: nothing is active afterwards.
    expect(config.configState().active).toBeNull()
  })

  it('reports a canceled dialog without an error', async () => {
    const config = service({ save: async () => null, open: async () => null, load: async () => null })
    expect(await config.exportConfig()).toEqual({ ok: false, canceled: true })
    expect(await config.importConfig()).toEqual({ ok: false, canceled: true })
  })

  it('refuses a bundle from another version, another application, or without routing', async () => {
    const path = join(env.userData, 'bundle.json')
    const config = service(dialogsFor(path))

    writeFileSync(path, JSON.stringify({ format: 'senawg-routing', version: 2, routing: { ...ROUTING, name: 'Изменено' } }), 'utf8')
    const newer = await config.importConfig()
    expect(newer.ok).toBe(false)
    expect(newer.error).toContain('другой версией')
    expect(settingsOnDisk().routing).toEqual(ROUTING)

    writeFileSync(path, JSON.stringify({ format: 'senawg-config', version: 1, routing: ROUTING }), 'utf8')
    expect(await config.importConfig()).toEqual({ ok: false, error: 'Это не файл конфигурации маршрутизации SenAWG' })
    expect(settingsOnDisk().routing).toEqual(ROUTING)

    writeFileSync(path, JSON.stringify({ format: 'senawg-routing', version: 1, routing: null }), 'utf8')
    expect(await config.importConfig()).toEqual({ ok: false, error: 'В файле нет правил маршрутизации' })
    expect(settingsOnDisk().routing).toEqual(ROUTING)
  })
})

describe('plain routing files', () => {
  it('imports an object without a bundle envelope and applies it like «Применить»', async () => {
    const path = join(env.userData, 'plain.json')
    const plain: RoutingSettings = { ...ROUTING, name: 'Вручную', bypass: { sites: ['suffix:plain.example'], apps: [] } }
    writeFileSync(path, JSON.stringify(plain, null, 2), 'utf8')
    const config = service(dialogsFor(path))

    expect(await config.importConfig()).toEqual({ ok: true })
    expect(settingsOnDisk().routing).toEqual(plain)
    // Every other setting stays as it was, and an import is not a set.
    expect(settingsOnDisk().traffic).toBe('split')
    expect(settingsOnDisk().theme).toBe('dark')
    expect(config.configState().active).toBeNull()
  })

  it('refuses an array, a string, a number or null with a sentence', async () => {
    const path = join(env.userData, 'not-a-routing.json')
    const config = service(dialogsFor(path))
    for (const text of ['[1, 2]', '"rules"', '42', 'null']) {
      writeFileSync(path, text, 'utf8')
      expect(await config.importConfig()).toEqual({ ok: false, error: 'Это не файл конфигурации маршрутизации SenAWG' })
    }
    expect(settingsOnDisk().routing).toEqual(ROUTING)
  })

  it('refuses plain rules the sanitiser rejects, without touching the file', async () => {
    const path = join(env.userData, 'bad-plain.json')
    writeFileSync(path, JSON.stringify({ ...ROUTING, through: { sites: ['nonsense:1.2.3.4'], apps: [] } }), 'utf8')
    const previous = readFileSync(settingsPath(), 'utf8')
    const result = await service(dialogsFor(path)).importConfig()
    expect(result.ok).toBe(false)
    expect(result.error).toContain('не прошли проверку')
    expect(readFileSync(settingsPath(), 'utf8')).toBe(previous)
  })
})

describe('configLoadFile', () => {
  it('reduces a bundle to its routing, pretty-printed, and applies nothing', async () => {
    const path = join(env.userData, 'bundle.json')
    writeFileSync(path, JSON.stringify({ format: 'senawg-routing', version: 1, exportedAt: NOW, routing: ROUTING }, null, 2), 'utf8')
    const before = readFileSync(settingsPath(), 'utf8')

    expect(await service(dialogsFor(path)).configLoadFile()).toEqual({ ok: true, text: JSON.stringify(ROUTING, null, 2) })
    expect(readFileSync(settingsPath(), 'utf8')).toBe(before)
  })

  it('shows a plain routing file as it is, unknown keys and all', async () => {
    const path = join(env.userData, 'plain.json')
    const plain = { ...ROUTING, name: 'Из файла', futureKey: { keep: [1] } }
    writeFileSync(path, JSON.stringify(plain), 'utf8')

    expect(await service(dialogsFor(path)).configLoadFile()).toEqual({ ok: true, text: JSON.stringify(plain, null, 2) })
  })

  it('points at the line and column of invalid JSON', async () => {
    const path = join(env.userData, 'broken.json')
    writeFileSync(path, '{\n  "mode": "simple",\n  "bad": ,\n}', 'utf8')
    const result = await service(dialogsFor(path)).configLoadFile()
    expect(result.ok).toBe(false)
    expect(result.error).toContain('JSON')
    expect(result.line).toBe(3)
    expect(result.column).toBe(10)
  })

  it('reports a canceled dialog without an error', async () => {
    expect(await service(dialogsFor(null)).configLoadFile()).toEqual({ ok: false, canceled: true })
  })

  it('refuses a file over 1 MiB before reading it', async () => {
    const path = join(env.userData, 'huge.json')
    writeFileSync(path, 'x'.repeat(1024 * 1024 + 1), 'utf8')
    const before = readFileSync(settingsPath(), 'utf8')

    expect(await service(dialogsFor(path)).configLoadFile()).toEqual({ ok: false, error: 'Файл больше 1 МБ' })
    expect(readFileSync(settingsPath(), 'utf8')).toBe(before)
  })
})
