/**
 * The routing configuration as the person sees it in «Маршрутизация → Конфигурация»: the `routing` part of the settings
 * file as JSON, the named sets kept beside it, and the one file «Экспорт» writes. It is routing, not the whole app
 * settings: the theme, the tray and the rest of `settings.json` are not here and are never touched by «Применить».
 * Secrets are not here either: tunnel and subscription keys live in the secret store.
 */

/** A named set of routing rules: what «Сохранить текущее как…» keeps and «Применить» puts back. */
export interface ConfigProfileMeta {
  name: string
  /** Epoch ms the set was saved. */
  savedAt: number
}

/** A set as the dialog reads it: its meta, and its routing as pretty-printed JSON. */
export interface ConfigProfileView extends ConfigProfileMeta {
  json: string
}

export interface ConfigState {
  /** The routing rules, pretty-printed: exactly what the editor shows and «Применить» takes back. */
  json: string
  profiles: ConfigProfileView[]
  /** The set the current routing was last taken from; null when it was edited by hand or never came from one. */
  active: string | null
}

/**
 * How an action ended. `canceled` is the person closing the file dialog — not a failure, and nothing to report.
 * `error` is a sentence for the person; `line`/`column` point into the JSON they pasted when it does not parse.
 */
export interface ConfigResult {
  ok: boolean
  canceled?: boolean
  error?: string
  line?: number
  column?: number
}

export interface ConfigExportResult extends ConfigResult {
  /** Where the bundle was written, when `ok`. */
  path?: string
}

/** What «Загрузить файл…» reads: the file's text, not applied — the editor shows it and the person decides. */
export interface ConfigFileResult extends ConfigResult {
  /** The file's text, when `ok`; a bundle is already reduced to its `routing` part, pretty-printed. */
  text?: string
}

/** The file «Экспорт» writes and «Импорт» reads. `version` guards against a bundle from a newer build. */
export interface ConfigBundle {
  format: 'senawg-routing'
  version: 1
  /** Epoch ms. */
  exportedAt: number
  /** The routing rules, as they were exported. */
  routing: Record<string, unknown>
}

export const CONFIG_BUNDLE_FORMAT = 'senawg-routing'
export const CONFIG_BUNDLE_VERSION = 1

/** Longest set name the store accepts; the dialog trims to it too. */
export const CONFIG_PROFILE_NAME_MAX = 40
