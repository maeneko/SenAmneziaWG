import { Icon } from './ui'

/*
 * The lists of «Простой» as both places draw them: the rules' own dialog over the page and the form that makes a
 * set out of them. One markup, one set of hints, one rhythm — a change here is a change in both.
 */

/** The three fields, as «Простой» holds them: a site per line. */
export interface RuleDraft {
  through: string
  bypass: string
  block: string
}

/**
 * The three lists: «Через VPN», «В обход VPN» and «Блокировать» — the last one only while there is something
 * blocked, so an empty list never adds a row of its own. The fields grow with what is typed (three lines up to
 * six, then they scroll), as the dialog's editor does.
 */
export function RuleFields({ idPrefix, rules, showBlock, disabled, onChange }: {
  /** The ids' stem: two forms are never on screen together, but their labels stay their own. */
  idPrefix: string
  rules: RuleDraft
  showBlock: boolean
  disabled: boolean
  onChange: (key: keyof RuleDraft, value: string) => void
}): React.JSX.Element {
  const field = (key: keyof RuleDraft, label: string, hint: string): React.JSX.Element => (
    <label className="field" htmlFor={`${idPrefix}-${key}`}>
      <span className="field-label">{label}</span>
      <textarea
        id={`${idPrefix}-${key}`}
        className="input mono config-rule-input"
        rows={3}
        readOnly={disabled}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        aria-describedby={`${idPrefix}-${key}-hint`}
        value={rules[key]}
        onChange={(e) => onChange(key, e.target.value)}
      />
      <span className="hint" id={`${idPrefix}-${key}-hint`}>
        {hint}
      </span>
    </label>
  )
  return (
    <>
      {field('through', 'Через VPN', 'Сайты, которые идут через туннель')}
      {field('bypass', 'В обход VPN', 'Сайты, которые идут напрямую')}
      {showBlock && field('block', 'Блокировать', 'Сайты, которые не открываются')}
    </>
  )
}

/** «Загрузить файл» as a row of the settings, as «Обои» stands in them: the square is its picture. */
export function RulesFileRow({ onLoad, disabled }: { onLoad: () => void; disabled: boolean }): React.JSX.Element {
  return (
    <button
      type="button"
      className="config-act"
      onClick={onLoad}
      disabled={disabled}
      aria-label="Загрузить файл"
    >
      <span className="config-act-text">
        <span className="config-act-title">Загрузить файл</span>
        <span className="config-act-hint">Правила маршрутизации из .json</span>
      </span>
      <span className="config-act-square" aria-hidden="true">
        <Icon name="download" />
      </span>
    </button>
  )
}
