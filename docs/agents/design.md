# Design: tokens, type, components, and how a screen fits the window

The interface is dressed by `src/renderer/src/styles/`: `tokens.css` (colour, shape, type families), `app.css`
(every component, one `/* ── … ── */` section each), plus `update.css` for the update card and `remove.css` for
the removal screen, and `fonts.css` (the bundled Roboto Flex the modern mode re-points `--font-sans` at). The
root `design.md` is the old prose spec; the palette has moved to the MA7 orange since (see the header of
`tokens.css`), so where it disagrees with the code, the code wins. Code conventions are in `style.md`, how to
look at the result in `lab.md`.

| Need | Where |
|---|---|
| a colour, a radius, `--touch` | `styles/tokens.css` |
| a component's look, a breakpoint, an animation | `styles/app.css` |
| `Button`, `IconButton`, `Icon`, `Select`, `Switch`, `TextField` | `components/ui/` |
| the shell, the screens, dialogs, the bar | `App.tsx`, `components/*.tsx` |

## 1. Two interfaces, two themes

**Interface.** `.app` carries `ui-modern` or `ui-legacy` (`ui-${ui.interfaceMode}`); `UiModeContext` hands the
same value to `Icon`. Chosen in «Настройки → Интерфейс → Режим интерфейса» («Современный» / «Легаси»),
stored as `UiSettings.interfaceMode` + `interfaceModeChosen`: a file with no choice opens modern
(`interfaceModeFor`), and the choice survives updates.

- **modern** — MD3 expressive: the floating capsule navigation, the settings strip morphing into «Назад» +
  sections, the server bar as a pill of the navigator's stock, Material symbols.
- **legacy** — the 0.9.0 drawing: the bar is a strip in the flow (a 64×32 pill per stop, label under it), the
  settings tabs sit in the header (`.page-sub` → `.settings-tabs`), icons are hand-stroked on the 24px grid.
  The wide split panes exist in modern only (`atTop = wide && modern`).

**Theme.** `UiSettings.theme` is `system | light | dark` («Как в системе / Светлая / Тёмная»). The renderer never
toggles a class: main sets `nativeTheme.themeSource` from the setting, and `tokens.css` carries the dark scheme
under `@media (prefers-color-scheme: dark)`. Do not add `data-theme` or a class-based scheme; the lab rewrites
those media rules itself to preview a theme.

**Norm:** a screen both modes show must be whole in both, and every screen in both themes — that is the
baseline, not an extra. A modern-only flourish is fine only if the legacy screen stays complete without it.

## 2. Tokens

`tokens.css` is the only place a colour is *defined*, and the only one with a palette hex. A component rule names
roles. The exceptions in `app.css` are deliberate and few: `#000` inside `color-mix` where the glass must read
darker than its own tone (the navigator's capsule), and four `rgb(… / alpha)` shadows (black, one olive) that are
occlusion, not palette.

| Group | Roles |
|---|---|
| ground | `--surface` (page), `--surface-container`, `--surface-container-high` (steps up), `--surface-bright` (cards, fields, dialogs) |
| text | `--on-surface`, `--on-surface-muted` (hints, labels, 12–13px), `--nav-text` |
| accent | `--primary` / `--on-primary`, `--primary-container`, `--secondary-container` (tonal, quiet), `--tertiary-container` (warn/info), `--accent-icon` (large icons only) |
| wrong | `--error`, `--error-container` / `--on-error-container`, `--danger-text`, `--danger-outline` |
| lines | `--outline` (field borders), `--outline-variant` (hairlines, card borders) |
| status | `--status-{ok,neutral,error}-{bg,fg,dot}` |
| over the picture | `--scrim`, `--inverse-surface` / `--inverse-on-surface`, `--wall-tone-*`, `--wall-bare-*` |
| shape | `--radius-pill: 100px`, `--radius-card: 24px`, `--radius-inner: 16px`, `--radius-logo: 9px` |
| type | `--font-sans`, `--font-mono`, `--weight-regular: 400`, `--weight-medium: 500` |
| size | `--touch: 44px` |

- **Adding a colour:** add the role to `:root` *and* to the dark block, name it after its job
  (`--status-ok-bg`, not `--green-2`), then use it. If it must stay readable over a wallpaper, it may need a
  `-solid` twin (below) — otherwise leave it alone.
- **Spacing has no token scale.** The rhythm in use: 16px between cards in a column (`.content-body`), card
  padding 20 top / 12 sides / 12 bottom (`.settings-group`), rows 44 tall, inner gaps 8–14. Reuse those numbers
  instead of inventing a new one.
- **Elevation is tone, not shadow:** `--surface-bright` on the page's `--surface`, plus a 1px `--outline-variant`.
  A real shadow belongs only to something that floats free of the layout — the notices popover, the drag hint,
  the «Обновлено до» toast — plus the bell badge's 2px `--surface` ring. A card in the flow gets a tone, not a
  shadow.
- **Gradients are not decoration.** The file has two kinds: the recheck slider's two solid segments, and the
  12–14px fade that says a list continues under its edge (`.config-more`, `.config-sets-more`: a
  `linear-gradient` from `--surface-bright` to transparent). Both are made of roles, never of a raw colour.
- **The wallpaper is a layer, not a theme.** When a picture is on, `Wallpaper.tsx` rewrites the surface and
  container roles to `rgb(… / alpha)` from the picture's palette (`fade` is the «Непрозрачность интерфейса»
  slider) and writes an opaque `--surface-solid` twin of each, plus `--wall-bare-*` for text that lies on the
  picture itself (the header) and `--wall-tone-*` for the dim. So: a control that must stay readable at rest
  (the routing chip) uses the `-solid` twin; everything else keeps the translucent role and lets the picture
  through.
- **Linux's experimental pywal mode** (`lib/pywalTheme.ts`) puts the same roles on `:root` as inline properties,
  which beat both blocks. Read a role's *token* in a rule, never a computed colour you saw on screen.

## 3. Typography

Body is `400 14px/1.45 var(--font-sans)` (modern re-points `--font-sans` to the bundled Roboto Flex). Two
weights only, 400 and 500 — nothing renders bold.

| Size | Where |
|---|---|
| 30 | a sum being paid (`.pay-amount-sum`) |
| 28 | the greeting's title (`.welcome-title`) |
| 20 | dialog title, the key's name (`.key-name`), the keyless hero, the devices' stepper |
| 17 | the ring's label (`.power-text`), 14 in the shortest windows |
| 16 | screen title (`.brand-name`), card title (`.settings-title`), sheet title, a saved set's name |
| 15 | a sub-heading inside a card (`.key-devices-title`, `.config-section-title`), key values, the greeting's line |
| 14 | body, buttons, the navigator's labels, row names at weight 500, field values |
| 13 | notices, segmented tabs, form errors, the key table's labels, empty states |
| 12 | `.hint`, `.field-label`, the version line, tags, the period capsule |
| 11.5 | the error code chip (mono) |
| 11 | the bell's badge |
| 10 | only where it already is (the «это устройство» tag in a row, the JSON tiles' captions) |

- **Screen title goes through `Brand`** (`h1.brand`, 16 medium, 35px box, drum roll on change), never a second
  heading in the page. In «Настройки» the section name may ride under it (`.brand-section`, compact widths —
  see §6). Card titles are `h2.settings-title` (16, padded 12); dialog `h2.dialog-title`; sheet `h2.sheet-title`.
- **Mono** (`--font-mono`, `.mono`) only for things you would copy: addresses, keys, IDs, JSON, the error code.
  `.input.mono` exists because `.input` resets `font`.
- **`font-variant-numeric: tabular-nums`** wherever a number changes in place: the stopwatch and pings, the
  key's traffic row, the profile's facts, the payment sum, the stepper, the JSON gutter.
- **Numbers and dates through `lib/format.ts`**, `Intl` with `ru-RU` (`formatBytes`, `formatRubles`,
  `formatDate`, `formatAgo`, plural helpers). Never hand-format digits or months.
- **Floor for a caption: 11–12px**, and 12 for anything a person must read at arm's length (hints, field labels).
  Nothing new at 9–10px: that size is for the labels already there.

## 4. Components

**`Button`** (`ui/Button.tsx`) — `filled` (primary, one per screen area), `tonal` (secondary), `text` (no
ground, primary text), `danger` (outline only). 44 min height, `0 20px` padding (`text` 14), pill, 14/500,
`gap: 8px` for the icon, `block` to fill the row. Disabled is `opacity: .38` from the global `button:disabled`.
**`IconButton`** — 44×44 circle, a required `label` that becomes both `aria-label` and `title`; tones
`default`/`accent`/`danger`. Variants built from it: `.notice-action` (square, tonal ground, inside a notice),
`.wall-actions .icon-btn` (square `--radius-inner` on `--secondary-container`), `.theme-btn-on` (primary ground).

**`Dialog`** (`components/Dialog.tsx`) — portalled into `.app`; `.scrim-dialog` is fixed over the window, the card
is `min(480px, 100%)`, 24 padding, 16 gap, `--surface-bright` (opaque on narrow windows, see §6), title 20; the
actions are the card's last row (right, wrapping). Behaviour is in the component, not the page:

- Escape closes it — **only for the topmost** dialog in the stack (`isTopmost`); a click on the scrim lands on
  the topmost one by stacking. The dialog underneath keeps its place and its focus;
- focus goes to `autoFocus`, else the first field; Tab cycles inside; the previous focus is restored on close;
- `animateClose` plays a 200ms leave before `onClose`; `step` swaps content with a 160/320ms fade-through and a
  320ms height flow; `fluid` keeps the height flowing as the content changes; `solid` is for decisions that must
  not show the picture through;
- long content: by default the card itself scrolls (`overflow-y: auto`). A dialog that must keep its footer — the
  routing rules (`:has(.route-rules)`), the wallpaper framing, the rule forms — hands the scroll to
  `.dialog-body` inside a flex column whose step is `flex: 1; min-height: 0`, so the title and the actions stay
  put. `max-height: min(100%, calc(100dvh - 32px))` keeps the card inside the window whatever the grid measured.

**Fields** — `.field` (column, 6 gap) with `.field-label` (12, muted) + control. `.input` and `.select-field` are
44 tall, `--surface-bright`, 1px `--outline`, pill, 18px side padding (the select keeps 14 on the right for its
chevron). Focus is **one closed ring drawn inside**:
`outline: 2px solid var(--primary); outline-offset: -2px` and the border goes transparent — do not use the
outside `+2px` offset on a field. `aria-invalid="true"` turns the border (and the ring) `--error`; the message
under it is `.form-error` (13, error). A textarea (`.split-list`) is `--radius-card`, at least 7.5em, resizable
vertically, and gives way first in a short window (8em under `max-height: 780`).
**`Select`** — the same pill as a button plus a chevron, list as a card one tone down, rows 44.
**`Switch`** — 40×24 track over the native checkbox (the checkbox keeps the click and the keyboard).

**`ErrorText`** (`components/ErrorText.tsx`) — the sentence, then the code as a quiet mono chip (11.5) that
copies on click and shows a check for 1.5s. It only appears when the message starts with `CODE:`; prefixing the
message in the view deletes the chip. Codes are made in main, not here — see `errors.md`.

**Banners** — `.notice` (error ground, 13px) for a failure; `.notice-warn` / `.notice-info` are the same row on
`--tertiary-container` for a state worth saying («Правила маршрутизации изменены…», «Восстанавливаем сеть…»); the
action on the right is an `IconButton.notice-action`. The bell's panel is a different thing: `.notice-card` rows
that fold away by `grid-template-rows: 0fr` in 220ms (`Notices.tsx`).

**Tabs** — `.seg` (a pill-shaped row on `--surface-container`, 3px padding) with `.seg-btn` (32 min height, 13px,
the chosen one on `--surface-bright`); `.seg-capsule` spreads the same shape across the width with real radios
underneath (44 tall, 40 on the phone) for «Через VPN / В обход VPN». Settings sections: modern puts them in the
navigator (`SettingsBar`), legacy in the header (`.settings-tabs`), where the row scrolls rather than squashing.

**A settings row with an action** — the pattern of «Обои»: `.wall-head` (flex, space-between, 12 gap) holding a
`div` with `h2.settings-title` + `.hint`, and `.wall-actions` with one or more square `IconButton`s
(`--radius-inner`, `--secondary-container`; the chosen one `--primary`/`--on-primary`). A row whose action is a
word is `.settings-row` (14 gap, text `flex: 1`, `.btn` `flex: none`); a radio/checkbox row is `.choice`
(44 min, 10/12 padding, 20px control, `accent-color: var(--primary)`).

**Cards** — `.settings-group`: `--surface-bright`, 1px `--outline-variant`, `--radius-card`, padding 20/12/12,
8 gap, children padded 12 from the sides (`.settings-title`, `.hint`). «Настройки» is a column of these with 16
between. Named routing sets are `.config-set` rows: 64 tall, `--radius-inner`, `--surface-container`, the whole
name a button (`.config-set-main`), the row's hover tint covering the actions too, the active set on a
`primary-container`-toned ground.

**The seam.** Any real action carries `.sl`: a `::after` in `currentColor` at 8% on hover (`hover: hover` only)
and 12% on press/focus, sitting under the content and over the ground. Add it to buttons, rows, tabs; never to
text or decoration.

## 5. Icons

`ui/Icon.tsx` holds four maps and one component:

| Map | What it is |
|---|---|
| `SYMBOLS` | Material Symbols, filled paths on the 960 grid (`viewBox="0 -960 960 960"`) — the modern set |
| `LEGACY` | hand-stroked paths on a 24px grid, `stroke-width: 1.75`, round caps — the legacy twin of a symbol |
| `STROKED` | shapes with no symbol behind them (`bell`, `tunnel`, `move`, `themeLight/Dark/Auto`): always stroked, in both modes |
| `GLYPHS` | brand marks with their own viewBox (`github`), filled |

**A glyph goes into both sets.** `Icon` draws `LEGACY[name]` when the mode is legacy *and the name exists
there*, otherwise the symbol — so a glyph present in `SYMBOLS` alone changes drawing in legacy. Add the same
shape to `LEGACY` (a 24-grid path, `stroke-width: 1.75`), or, if it has no honest stroke form, to `STROKED`
where it is drawn the same in both modes. Keep the two at the same visual weight at 20px: a filled Material
symbol and a 1.75px stroke read alike, a thin filled outline does not.

Sizes actually in use: **20 default** (buttons, rows), **24** in the navigator's stops, **22** in the header's
action and the server bar's chevron, **18** in buttons, selects and notice rows, **16–14** inside pills and
lines, **12** inside the code chip, **32** in an empty state. Icons are `aria-hidden` — the button owns the
name.

Check a new glyph at 20px **beside its neighbours**, in both modes: if two glyphs can be confused in silhouette,
they are. The file already carries that reasoning — `import` is a box rather than the open tray of `download`
so the two do not read as the same arrow.

## 6. Grid and adaptation

The shell: `.app` (column) → `.stage` → `.content` → `.page-top` (header, fixed) + `.content-scroll` (only
scroller) → `.content-body` (the column). The navigator is `position: absolute` over everything; the server bar
is a sibling of the stage in the flow; the sheet and dialogs float above both.

| Number | Value |
|---|---|
| column | 1100 wide, 40 gutters, 32 bottom (wide) · 640 / 16 / 24 (`app-narrow`) |
| gap between cards | 16 |
| header | min 44+24 = 68 tall (wide), 44+20 = 64 (narrow), 8/40/16 and 8/16/12 padding |
| the navigator's block | 92 = 12 + 64 + 16; on a narrow window a page with no server bar reserves it (`stage { padding-bottom: 92px }`) |
| the server bar | `margin-bottom: 92px`, so its capsule stands on the navigator's floor |
| drag strip above the header | 28 (macOS traffic lights), 8 elsewhere (`html[data-platform='other']`) |

**Breakpoints that exist — do not invent others.** `959px` is JS (`useLayoutMode` → `app-wide` / `app-narrow`,
the two-pane split from 960). In CSS: `max-width: 479px`, `419px`, `400px`; `max-height: 620px`, `780px`;
`hover: hover`; `prefers-color-scheme`; `prefers-reduced-motion`. The lab's 760×720 and 1180×800 are frame
sizes, not breakpoints: nothing switches there that does not switch at 960.

What changes: **479** — the devices' «это устройство» tag hides, the capsule segments go 44→40, the JSON
tiles shrink to 36 squares with a 10px caption («Применить» is their widest word); **419** — the settings strip
drops its labels (the section moves into the header) and a device row shortens its line, because five controls
cannot carry words in 360px; **400** — the key's name steps 20→18 and the profile's tools tighten; **620 tall** —
the ring shrinks so the chip and the bar stay whole; **780 tall** — the routing textarea gives way first. The
«Цвет затемнения» picker has no breakpoint of its own: it wraps under its title when the row is tight
(`.wall-tone > div:first-child { flex: 1 1 160px }`).

**Rules that are checked, not felt:**

- The page ends at the navigator's band: a scrolling page's last card stops 16px above it (that is the body's
  own bottom padding) at the end of its scroll, and no content runs under the capsules or shows in the gaps
  beside them.
- `documentElement.scrollWidth === innerWidth` at every size — no sideways scroll, ever.
- Every target ≥ 44px; 48 is the navigator's stop, 56 its round button. 36 (`server-bar-ping`, the JSON tiles on
  the phone) and 32–40 (`.seg-btn`, `.seg-capsule-btn` at 479) are the existing inside-a-control sizes — do not
  add new small ones.
- Nothing is cut mid-word, and nothing hangs half-visible at an edge: a row that must shorten gets a shorter
  wording, not a bigger ellipsis.
- The window is ~31px taller than its page: a 420×880 window is a **420×849** viewport, 360×520 is **360×489**.
  Build for the viewport (`lab.md`).

## 7. Motion

Three curves carry almost everything: **standard** `cubic-bezier(0.2, 0, 0, 1)` (colour, height, folding),
**decelerate** `cubic-bezier(0.05, 0.7, 0.1, 1)` (something arrives), **accelerate**
`cubic-bezier(0.3, 0, 0.8, 0.15)` (something leaves). **Spring** `cubic-bezier(0.34, 1.4, 0.64, 1)` is for a
size that grows (the bar's stops, the tab label unrolling); the softer 1.3 and 1.14 variants of it exist for a
single nudge and are not worth inventing new ones for.

| Moment | What plays |
|---|---|
| a section opens | `app-enter` 420ms decelerate: 8px up + fade |
| the header's title changes | `Brand`'s drum: 300ms up, the old one fading in the first 150ms |
| a settings tab changes | the strip's slab glides 340ms spring; the strip itself never travels |
| the bar morphs into «Назад» + sections | fade-through: 90ms out, 210ms in; widths walk on the spring |
| a dialog | 320ms in (decelerate) / 200ms out (accelerate); scrim 200ms; steps 160/320 with a 320ms height flow |
| the sheet | 320ms in / 200ms out, the same pair as a dialog |
| a notice folds away | 220ms on `grid-template-rows` (nothing jumps); a new one rises 260ms |
| the stats appear | `usage-rise` 420ms, one item 80ms after the other |

Rules: one idea per moment (a card does not slide *and* fade *and* resize); animate `transform`, `opacity`,
`grid-template-rows`, and sizes when the shape really changes; never animate the page's scroll position, a
paragraph's colour, or anything while the person is typing.

**`prefers-reduced-motion: reduce`:** transitions are neutralised globally (`transition-duration: .01ms !important`),
**animations are not** — every entrance or movement needs its `animation: none` in a reduced-motion block next to
it. A progress ring is the one thing that may keep turning, slower (`.power-spin` 4s, `.power-load-arc` 2.4s).
Forget the block and the reduced-motion build plays your entrance at full speed.

## 8. Copy

Russian, second person, present tense, no formal padding. An action is a verb in the imperative («Подключиться»,
«Сохранить», «Отвязать это устройство»); a state is a short fact («Подключено», «Проверено 5 мин назад»,
«осталось 32 дня», «4 из 5»). Sentence case, «ёлочки» for quotes, an em dash with spaces. No exclamation marks,
no «упс», no «Ой, что-то пошло не так».

| Thing | Word |
|---|---|
| a key pasted as a `vpn://` link | **ключ**; it brings one **сервер** of its own |
| a key pasted as `sen://` | **мастер-ключ** — it keeps its servers up to date and has devices. The tag beside a server is lowercase (`мастер-ключ`); a heading starts it with a capital («Мастер-ключ») |
| one connection entry | **сервер** |
| the named routing collection | **набор** («Набор: Работа», «Создать набор») |
| one line inside a set | **правило** («2 правила») |
| the act / the state | **подключение**, **подключено**; «Подключение…», «Отключение…» with the ellipsis |
| a device bound to a key | **устройство** («4 из 5», «это устройство») |
| the MA7 account | **аккаунт** (it lives in «Профиль») |

- **Where the code goes:** after the sentence, as the quiet chip `ErrorText` renders. The sentence itself stays
  human and carries no code, no socket name, no file path — those go to the journal (`errors.md`).
- **Numbers:** `Intl` `ru-RU` from `lib/format.ts`; units «МБ», «%», «₽» with a non-breaking space where the
  formatter puts one. Do not write «1,8GB».
- **Do not** put technical words in the interface: `helper`, `awg-quick`, `tun0`, `%APPDATA%`, `settings.json`.
  Name the thing the person can act on («Служба SenAWG», «папка программы»).
- A refused field is a sentence beside it (`.form-error`), not a code.

## 9. Before you hand a screen over

1. Both themes, both interface modes — or, for a modern-only piece, the legacy screen still whole.
2. **420×849** and **360×489** viewports (and 760×720 if the wide layout is involved): no sideways scroll
   (`scrollWidth === innerWidth`), and `scrollHeight === clientHeight` where the screen must not scroll.
3. A scrolling screen ends 16px above the navigator's band; nothing shows in the gaps beside the capsules.
4. Every target ≥44px (inside a control, the existing 32–40); the navigator's stops 48.
5. No «…» on something a person needs: shorten the wording, keep the full line in `title`/`aria-label`.
6. The focus ring is visible on every control (2px `--primary`, offset 2 — inside the field).
7. Dialog: Escape and a click outside close only the top card, the first field is focused, focus returns, the
   footer stays visible and the body scrolls.
8. Numbers do not jitter: `tabular-nums` on anything that ticks.
9. A long word or a long name does not break the row: `min-width: 0` + ellipsis + `title` only when cut.
10. The screen reads in the lab with a wallpaper on (`__fsw.demo(1)`): cards translucent, the header readable,
    the chip and the bar still legible.
11. Copy read aloud: does it name the thing, or the mechanism? Is the code where it belongs?
12. `npm run typecheck` and `npm run build`; screenshots kept and named by state (`lab.md`).
