import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensureBuiltins } from '../src/main/config/builtin'
import { profilesPath, readProfiles, writeProfiles } from '../src/main/config/profiles'
import { MAX_ROUTING_RULES, sanitizeRouting } from '../src/shared/routingRules'

const NOW = new Date(2026, 10, 30, 12, 0, 0).getTime()

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'senawg-builtin-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('the sets that come with the application', () => {
  it('writes «Россия» on the first start, with nothing applied', () => {
    const state = ensureBuiltins(dir, NOW)

    expect(state).not.toBeNull()
    expect(existsSync(profilesPath(dir))).toBe(true)
    expect(state!.active).toBeNull()
    expect(state!.items.map((item) => item.name)).toEqual(['Россия'])
    expect(state!.items[0].savedAt).toBe(NOW)
    expect(readProfiles(dir).items.map((item) => item.name)).toEqual(['Россия'])
  })

  it('sends Russian sites straight out and everything else through the tunnel', () => {
    ensureBuiltins(dir, NOW)
    const routing = readProfiles(dir).items[0].routing

    expect(routing.mode).toBe('lists')
    expect(routing.final).toBe('proxy')
    expect(routing.name).toBe('Россия')
    expect(routing.through).toEqual({ sites: [], apps: [] })
    expect(routing.block).toEqual({ sites: [] })
    const sites = (routing.bypass as { sites: string[] }).sites
    const apps = (routing.bypass as { apps: string[] }).apps
    // The mobile application's own list, sites only: its 83 applications are Android packages, which a
    // desktop rule (an executable's name) would never match, so they stay on the phone.
    expect(sites.length).toBe(1700)
    expect(apps).toEqual([])
    for (const site of ['gosuslugi.ru', 'sberbank.ru', 'yandex.ru', 'ozon.ru', 'vk.com', 'rzd.ru']) {
      expect(sites).toContain(`suffix:${site}`)
    }
    // Suffix lines and nothing else: no wildcards, URLs or paths, which the helper would reject.
    for (const site of sites) expect(site).toMatch(/^suffix:[\w.-]+$/)
    expect(sites.length).toBeLessThan(MAX_ROUTING_RULES)
    expect(new Set(sites).size).toBe(sites.length)

  })

  it('keeps the rules the sanitizer would write, so a reload changes nothing', () => {
    ensureBuiltins(dir, NOW)
    const routing = readProfiles(dir).items[0].routing

    expect(sanitizeRouting(routing)).toEqual(routing)
  })

  it('does not touch a file that already exists', () => {
    ensureBuiltins(dir, NOW)
    const before = readFileSync(profilesPath(dir), 'utf8')

    expect(ensureBuiltins(dir, NOW + 60_000)).toBeNull()
    expect(readFileSync(profilesPath(dir), 'utf8')).toBe(before)
  })

  it('does not bring back a set a person deleted', () => {
    ensureBuiltins(dir, NOW)
    writeProfiles(dir, { active: null, items: [] })

    expect(ensureBuiltins(dir, NOW + 60_000)).toBeNull()
    expect(readProfiles(dir).items).toEqual([])
  })

  it('leaves a set a person renamed alone', () => {
    ensureBuiltins(dir, NOW)
    const [item] = readProfiles(dir).items
    writeProfiles(dir, { active: 'Моя Россия', items: [{ ...item, name: 'Моя Россия' }] })

    ensureBuiltins(dir, NOW + 60_000)
    expect(readProfiles(dir).items.map((entry) => entry.name)).toEqual(['Моя Россия'])
  })
})
