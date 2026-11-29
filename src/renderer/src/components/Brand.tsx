import { useState } from 'react'
import type { View } from './BottomNav'
import { SETTINGS_TITLES, type SettingsTab } from '../lib/settingsTab'

interface TitleProps {
  view: View
  /** The settings section in force: named under «Настройки» on the windows too narrow for the bar's own words. */
  section?: SettingsTab
}

/** What the header says next to the logo: the application on «Главная», the section everywhere else. */
function Title({ view, section }: TitleProps): React.JSX.Element {
  if (view === 'settings')
    return (
      <>
        <span className="brand-name">Настройки</span>
        {section && <span className="brand-version brand-section">{SETTINGS_TITLES[section]}</span>}
      </>
    )
  if (view === 'key') return <span className="brand-name">Ключ</span>
  if (view === 'profile') return <span className="brand-name">Профиль</span>
  return (
    <>
      <span className="brand-name">SenAWG</span>
      <span className="brand-version">v{__APP_VERSION__}-desktop</span>
    </>
  )
}

const sameTitle = (a: TitleProps, b: TitleProps): boolean => a.view === b.view && a.section === b.section

/**
 * The header title. On a change of section it rolls like a drum, as on Android: the old title goes up out of its
 * line as the new one comes up into it, the two as one strip, so they never lie over each other. The first render
 * just stands there, so opening the app does not play a roll nobody asked for. The settings' own sections roll
 * the same way while the bar has no names to give them.
 */
export function Brand({ view, section }: TitleProps): React.JSX.Element {
  const [swap, setSwap] = useState<{ now: TitleProps; prev: TitleProps | null; n: number }>(() => ({
    now: { view, section },
    prev: null,
    n: 0
  }))
  if (!sameTitle(swap.now, { view, section })) setSwap({ now: { view, section }, prev: swap.now, n: swap.n + 1 })

  return (
    <h1 className="brand">
      {swap.prev && (
        <span key={swap.n - 1} className="brand-title brand-out" aria-hidden="true">
          <Title {...swap.prev} />
        </span>
      )}
      <span key={swap.n} className={`brand-title${swap.n > 0 ? ' brand-in' : ''}`}>
        <Title {...swap.now} />
      </span>
    </h1>
  )
}
