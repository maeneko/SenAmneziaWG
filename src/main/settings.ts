import { app } from 'electron'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { UI_DEFAULTS, interfaceModeFor, sanitizeUiSettings, type UiSettings } from '../shared/uiSettings'

/** Display preferences (Настройки) live in the same file as the diagnostics switch. */
export interface Settings extends UiSettings {
  /** Packet capture + root snapshot on connect (Logs → «Диагностика подключения»). Off by default. */
  diagnostics: boolean
  /** Which server to bring up at start when autoConnect is on. Written by main, never by the page. */
  lastTunnelId: string | null
  /** Notices closed on the main screen, by id: they do not come back. */
  dismissedNotices: string[]
  /** Important notices the system has already shown, by id: each is said once, across restarts too. */
  notifiedNotices: string[]
  /** The version the system has already told about: one message per version. */
  notifiedUpdate: string | null
  /** The interface was picked in «Настройки» rather than inherited: it then survives updates. */
  interfaceModeChosen: boolean
}

/**
 * The part of the settings only main writes. They are read from the file, never from a text pasted in the window,
 * so a pasted text cannot forge which server was last used or which notices were already shown.
 */
interface MainOwnedSettings {
  lastTunnelId: string | null
  dismissedNotices: string[]
  notifiedNotices: string[]
  notifiedUpdate: string | null
}

const DEFAULTS: Settings = {
  diagnostics: false,
  lastTunnelId: null,
  dismissedNotices: [],
  notifiedNotices: [],
  notifiedUpdate: null,
  interfaceModeChosen: false,
  ...UI_DEFAULTS
}

const path = (): string => join(app.getPath('userData'), 'settings.json')

/** The settings file, for the copy taken before a routing change. */
export const settingsPath = (): string => path()

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The main-owned values of the settings in use, as read from the file. */
const mainOwnedFrom = (raw: Record<string, unknown>): MainOwnedSettings => ({
  lastTunnelId: typeof raw.lastTunnelId === 'string' ? raw.lastTunnelId : null,
  dismissedNotices: Array.isArray(raw.dismissedNotices) ? raw.dismissedNotices.filter((id): id is string => typeof id === 'string') : [],
  notifiedNotices: Array.isArray(raw.notifiedNotices) ? raw.notifiedNotices.filter((id): id is string => typeof id === 'string') : [],
  notifiedUpdate: typeof raw.notifiedUpdate === 'string' ? raw.notifiedUpdate : null
})

/**
 * A settings object as the application may use it: unknown keys are dropped and wrong types fall back to the
 * defaults. The main-owned keys are read from the same object, as the file is the only writer of them.
 */
export function sanitizeSettings(input: unknown): Settings {
  const raw = isRecord(input) ? input : {}
  const ui = sanitizeUiSettings(raw)
  return {
    ...DEFAULTS,
    diagnostics: raw.diagnostics === true,
    ...mainOwnedFrom(raw),
    interfaceModeChosen: raw.interfaceModeChosen === true,
    ...ui,
    // After an update the shell opens on the modern default unless the person picked otherwise.
    interfaceMode: interfaceModeFor(ui.interfaceMode, raw.interfaceModeChosen === true)
  }
}

export function loadSettings(): Settings {
  try {
    // A hand-edited or older file must not put unknown values into the UI.
    return sanitizeSettings(JSON.parse(readFileSync(path(), 'utf8')))
  } catch {
    return sanitizeSettings({})
  }
}

/** Writes an arbitrary settings object, every key it carries kept: «Применить» in «Конфигурация» replaces `routing` alone. */
export function writeSettingsFile(raw: Record<string, unknown>): void {
  mkdirSync(app.getPath('userData'), { recursive: true })
  writeFileSync(`${path()}.tmp`, JSON.stringify(raw, null, 2))
  renameSync(`${path()}.tmp`, path())
}

/** Writes the whole file at once: a reader never sees half of it. */
export function writeSettings(next: Settings): Settings {
  writeSettingsFile(next as unknown as Record<string, unknown>)
  return next
}

export function saveSettings(patch: Partial<Settings>): Settings {
  return writeSettings({ ...loadSettings(), ...patch })
}

/** «Нет, стереть» on removal. */
export function forgetSettings(): void {
  rmSync(path(), { force: true })
  rmSync(`${path()}.tmp`, { force: true })
  rmSync(`${path()}.bak`, { force: true })
}

export function loadUiSettings(): UiSettings {
  const { traffic, units, dnsCustom, doh, dohUrl, autoConnect, autoUpdate, notifications, notificationsAsked, runInBackground, linuxTray, pywal, theme, interfaceMode, recheckSec, navBlur, navBlurOn, routing } = loadSettings()
  return { traffic, units, dnsCustom, doh, dohUrl, autoConnect, autoUpdate, notifications, notificationsAsked, runInBackground, linuxTray, pywal, theme, interfaceMode, recheckSec, navBlur, navBlurOn, routing }
}
