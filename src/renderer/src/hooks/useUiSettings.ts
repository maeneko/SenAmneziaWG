import { useCallback, useEffect, useState } from 'react'
import { UI_DEFAULTS, type UiSettings } from '@shared/uiSettings'

/**
 * Display preferences from settings.json; a change shows at once and is then confirmed by main. `reload` reads
 * the file again: the rules are written by the main process behind the window's back (a set applied in
 * «Конфигурация»), and nothing is pushed to it — the page that made the change says so, and the window follows.
 */
export function useUiSettings(): [UiSettings, (patch: Partial<UiSettings>) => void, boolean, () => Promise<void>] {
  const [settings, setSettings] = useState<UiSettings>(UI_DEFAULTS)
  // False until the file has been read: a question that must be asked once must not flash up before its answer is known.
  const [ready, setReady] = useState(false)

  const reload = useCallback(async (): Promise<void> => {
    // A file that does not answer leaves what is on screen as it is: a read is a guess at what changed, not news.
    const fresh = await window.awg.getUiSettings().catch(() => null)
    if (!fresh) return
    setSettings(fresh)
    setReady(true)
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const update = useCallback((patch: Partial<UiSettings>) => {
    setSettings((prev) => ({ ...prev, ...patch }))
    void window.awg.setUiSettings(patch).then(setSettings)
  }, [])

  return [settings, update, ready, reload]
}
