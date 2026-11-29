export type SettingsTab = 'app' | 'interface' | 'network' | 'diagnostics' | 'experimental'

/** What each section is called: on the sections' own bar, and under «Настройки» in the header where the bar
    has no room for words (the narrowest windows). */
export const SETTINGS_TITLES: Record<SettingsTab, string> = {
  app: 'Приложение',
  interface: 'Интерфейс',
  network: 'Сеть',
  diagnostics: 'Диагностика',
  experimental: 'Экспериментальные'
}

const TAB_KEY = 'awg:settingsTab'
const TABS: SettingsTab[] = ['app', 'interface', 'network', 'diagnostics', 'experimental']

/** Which settings tab to open. Falls back to the first one whenever the stored value is unusable. */
export function readSettingsTab(): SettingsTab {
  try {
    const saved = localStorage.getItem(TAB_KEY)
    // «logs» is what this tab was called before it became «Диагностика».
    if (saved === 'logs') return 'diagnostics'
    // «Об SenAWG» was a tab of its own; it is the last block of «Приложение» now.
    if (saved === 'about') return 'app'
    // «Конфигурация» lived here for a while: it is a page of «Маршрутизация» now, and the settings open plainly.
    if (saved === 'config') return 'app'
    return TABS.find((t) => t === saved) ?? 'app'
  } catch {
    return 'app'
  }
}

export function writeSettingsTab(tab: SettingsTab): void {
  try {
    localStorage.setItem(TAB_KEY, tab)
  } catch {
    /* per-viewer convenience only */
  }
}
