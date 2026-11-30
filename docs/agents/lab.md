# The lab: looking at the UI without building the app

`npm run demo` starts Vite on **`http://localhost:5199/demo/lab.html`** and opens it. The page has a control
panel on the right and an iframe on the left; the iframe is the real renderer (`src/renderer/src/App.tsx`)
running against a stub bridge instead of the main process. Nothing from `src/renderer/demo/` or
`src/renderer/src/demo/` ships in a build — `vite.demo.config.ts` is a separate config, the demo entry is not
part of `electron-vite build`.

Use it for layout, copy and interaction work. It cannot check anything that needs real IPC: tunnels, files,
the helper, the updater's network calls. For those, run the packaged app (see `installer.md`).

## What the panel gives you

| Section | What it does |
|---|---|
| Окно | `Показать: Приложение / Установщик`; platform (`macOS`/`Windows`/`Linux`); frame size; theme; animation speed |
| Данные → Набор | the fixture: `Пусто`, `Один сервер`, `Много серверов`, `Мастер-ключ`, `Два мастер-ключа`, `Шесть ключей и серверы`, `Аккаунт без ключа` |
| Данные → Открыть | jumps the app to a screen: `Серверы`, `Ключ`, `Профиль`, `Приложение`, `Интерфейс`, `Сеть`, `Конфигурация`, `Диагностика` |
| Плашки | raises one of the five app notices (`Нет`, `Прошлое без отключения`, `Связь потеряна`, `Ключ отозван`, `Новые настройки`, `Правила маршрутизации`) |
| Конфигурация / Профиль / Обновление | states for the pieces that have many: tabs, number of saved sets, profile status and days, update states |

Frame sizes are **segmented buttons** (`420×780`, `360×640`, `760×720`, `1180×800`) plus two number inputs
for a custom size. The inputs apply on `blur`, not on Enter.

Never assume the lab frame equals a window: an Electron window is ~31 px taller than its page. A 420×880
window is a **420×849** viewport, a 360×520 window is **360×489**. Test the viewport, not the button label.

## Driving it from a script

Playwright is a dev dependency and the bundled browsers are not downloaded; use the installed Chrome:

```js
import { chromium } from '/Users/ribm/Projects/awg-test/node_modules/playwright/index.mjs'
const browser = await chromium.launch({ channel: 'chrome' })
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
await page.goto('http://localhost:5199/demo/lab.html')
// the app is in an iframe: page.getByRole() does not see it
const app = page.frameLocator('iframe')
```

Things that save an hour:

- **State is a `localStorage` key**, `awgLab:config`, not a URL. `?preset=` does not select a fixture. Set the
  key and reload: `{ page: 'app', preset: 'sen-lot', plate: 'none', cfg: { profileStatus: 'overdue' } }`.
- For DOM reads (`getBoundingClientRect`, `scrollWidth`), get the frame object:
  `const frame = page.frames().find((f) => f !== page.mainFrame())`.
- Bottom navigation: `nav.bottom-nav button[title="Ключ"]` does not always match; `nav button` by index
  (0 Главная, 1 Ключ, 2 Профиль, 3 Настройки) is more reliable.
- Key cards live in a carousel; the dots' `aria-label` is the key's name. The visible card is the one whose
  `getBoundingClientRect().x >= 0`.
- The installer page needs `?platform=win` and «Показать: Установщик». Opening
  `src/renderer/installer/index.html` over `file://` fails (module script blocked by CORS) — use the lab or a
  local http server.

## What to check, and how to prove it

Layout work is accepted on numbers, not impressions: `documentElement.scrollWidth === innerWidth`,
`scrollHeight === clientHeight` for a page that should not scroll, every target ≥ 44 px, and the same values
in both themes. Keep the screenshots and name them by state, not by attempt.

The sizes that matter: **420×849** (default window), **360×489** (minimum window), 760×720 and 1180×800
(wide layouts). The narrow breakpoint in CSS is 479 px; `ui-modern` vs legacy is a separate switch.

## Update and installer simulations

The demo can drive update and setup flows without a server:
`AWG_UPDATE_SIMULATE`, `AWG_UPDATE_DEMO`, `AWG_UPDATE_LEGACY` (update), `AWG_SETUP_SIMULATE` (installer),
`AWG_UNINSTALL_SIMULATE` (removal). `/demo/mac-update.html` walks the macOS update steps
(`check → download → stage → quit → open → done`).

## Running the real thing

```bash
npm run build                                   # typecheck + electron-vite build, no packaging
npx electron . --setup --user-data-dir=/tmp/awg-setup   # installer screens
SENAWG_MAC_SERVICE=1 npm run dev                # macOS: real root service instead of the mock
```

`npm run dev` first runs `scripts/sign-dev-electron.mjs` (ad-hoc signature of `Electron.app`, needed for
notifications on macOS). That step is expected in the log; it does nothing on other platforms.
