import { existsSync } from 'node:fs'
import { builtinSets } from '../../shared/builtinSets'
import { profilesPath, writeProfiles, type ConfigProfile, type ConfigProfiles } from './profiles'

/** The built-in sets as saves: the day the file was written is when they were «saved». */
export function builtinProfiles(now: number): ConfigProfile[] {
  return builtinSets().map(({ name, routing }) => ({
    name,
    savedAt: now,
    routing: routing as unknown as Record<string, unknown>
  }))
}

/**
 * The first run: routing-profiles.json does not exist yet, so the built-in sets are written and the current
 * routing stays «По умолчанию» (no set applied). Only a missing file counts — a person who deleted «Россия»
 * must not get it back on the next start.
 */
export function ensureBuiltins(dir: string, now: number): ConfigProfiles | null {
  if (existsSync(profilesPath(dir))) return null
  const items = builtinProfiles(now)
  if (!items.length) return null
  const state: ConfigProfiles = { active: null, items }
  writeProfiles(dir, state)
  return state
}
