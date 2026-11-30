# Architecture: where things live and how a change travels

SenAWG is an Electron application (main + preload + renderer), a Go service called `awg-helper`, and a Go
engine that wraps `amneziawg-go`. Everything the person sees is React; nothing the person sees talks to the
operating system directly.

| Layer | Entry | Size | Built by |
|---|---|---|---|
| main | `src/main/index.ts` | 1 367 lines | `electron.vite.config.ts` → `out/main/index.js` |
| preload | `src/preload/index.ts` | 165 lines | same config → `out/preload/index.js` |
| renderer, app | `src/renderer/index.html` → `src/renderer/src/main.tsx` → `src/renderer/src/App.tsx` | App 958 lines | same config, input `index` |
| renderer, setup screen | `src/renderer/installer/index.html` → `installer.js` | — | same config, input `installer` |
| renderer, lab | `src/renderer/demo/lab.html` → `src/renderer/src/demo/*` | — | `vite.demo.config.ts`, dev only |
| helper | `helper/main_{windows,darwin,linux}.go` | 97 `.go` files | `scripts/build-helper-*.mjs` |
| engine | `engine/` | Go, gomobile | `npm run build:awg` |

## Boundaries

- **renderer is sandboxed**: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, CSP with
  `script-src 'self'`, and `lockDown()` denies `window.open` and in-window navigation. Zero `node:` imports under
  `src/renderer/src` — they resolve to nothing at build time. All authority lives in main.
- **preload is the only bridge**: `contextBridge.exposeInMainWorld('awg', api)`. A second, conditional bridge
  `window.awgSetup` is exposed only to the setup screen (argv `--awg-setup=`).
- **`tsconfig.node.json` includes `src/renderer/src/lib/**/*`** on purpose (it has no DOM), so those files must
  stay node-free and DOM-free. `npm run typecheck` runs both projects; `tsconfig.json` is a solution file.
- **`@shared` is configured three times** (main, preload, renderer in `electron.vite.config.ts`, plus both
  tsconfigs). `@renderer` exists for the renderer only. A new alias means editing all of them.

## The contract

`src/shared/types.ts` holds both halves: `IPC` (channel names, `domain:verb`) and `AwgApi` (camelCase methods).

```
channel name      src/shared/types.ts      IPC.configActive = 'config:active'
type              src/shared/types.ts      AwgApi.configActive(): Promise<string | null>
bridge            src/preload/index.ts     configActive: () => ipcRenderer.invoke(IPC.configActive)
handler           src/main/index.ts        handle(IPC.configActive, () => config.configActive())
fake for the lab  src/renderer/src/demo/lab.ts   (and bridge.ts for the macOS-update harness)
```

`handle()` is the only error boundary: it converts a throw into an `AppError`, writes `[КОД] текст · detail` to
the journal, and rethrows. Electron rewrites the rejection to `Error invoking remote method '…': Error: TUN-08: …`;
`errorText()` strips that prefix, `ErrorText` splits the code back out and renders it as a click-to-copy chip.
Never print `e.message` raw in UI chrome.

Push side (state, logs, notices, update progress) goes the other way: `webContents.send`, subscribed in the
renderer with `on*` methods that return an unsubscribe closure.

## State on disk

`app.getPath('userData')`, every write is write-then-rename:

| File | What |
|---|---|
| `settings.json` (+`.bak`) | `Settings extends UiSettings` plus `routing`, `diagnostics`, `lastTunnelId`, dismissed/notified notices, `notifiedUpdate`, `interfaceModeChosen` |
| `routing-profiles.json` | named routing sets (`{version:1, active, items}`) |
| `tunnels.json` | tunnels |
| `secrets.json` | private/preshared keys, sealed with `safeStorage` |
| `subscriptions.json`, `accounts.json`, `device.json` | master keys, MA7 logins, this computer's id |

Renderer keeps convenience only, all `awg:` keys in `localStorage`: `awg:view`, `awg:lastTunnel`,
`awg:settingsTab`, `awg:profiles`, `awg:keyDevices`, `awg:payments`, `awg:wallpaper`. Only the wallpaper cannot
be rebuilt — see `installer.md` for why that matters during updates.

## Background loops

Loops live in the module that owns them and expose `start()`/`dispose()`; `before-quit` disposes them.

| Loop | File | Period |
|---|---|---|
| tunnel stats/status poll | `src/main/tunnel/manager.ts` | 150 ms while the handshake is missing (first 10 s), then 1 s |
| daemon log tail | `src/main/tunnel/fileTail.ts` | 1 s |
| master-key refresh | `src/main/sen/manager.ts` | 15 min ± 10 %, jittered `setTimeout` chain, plus on focus/resume/network/connect |
| update checks | `src/main/update/index.ts` | 10 s after start, then 6 h, only when automatic updates are on |
| MA7 notices | `src/main/ma7Notices.ts` | 5 min |
| network watch | `src/main/index.ts` | 30 s `net.isOnline()` |

Rules: always `.unref?.()` so a timer never keeps the app alive; a jittered `setTimeout` chain where the server
must not see synchronized clients; no `setInterval` in new code unless the period is trivial.

## Where a change goes

- **A main-process feature**: `IPC` + `AwgApi` + bridge + `handle()` + the lab stub + the module that owns the
  logic and its test. If it mutates tunnel state, also `webContents.send(IPC.stateEvent, manager.snapshot())`.
- **A settings tab**: `src/renderer/src/lib/settingsTab.ts` (`SettingsTab`, `SETTINGS_TITLES`, `TABS`, legacy
  remap), `SettingsBar.tsx` (modern stops, icon), `SettingsView.tsx` (legacy bar and panel body), `Brand.tsx`
  (header line), plus `tests/settingsTab.test.ts`.
- **A bottom-nav screen**: `BottomNav.tsx` (`View`, `ITEMS`, `FILLED`), the render branch and the auto-bounce in
  `App.tsx`, `Brand.tsx` title, `Icon.tsx` (both icon sets).
- **An icon**: `Icon.tsx` has two sets, `LEGACY` (24-grid strokes) and `SYMBOLS` (Material, 960 grid). A glyph
  added to one set only is missing in the other theme.
- **A code for a visible failure**: `errors.md` in this folder.
- **Routing, sets, JSON**: `routing.md` in this folder.
- **Installer, updates, handoff**: `installer.md` in this folder.
- **Looking at the UI without packaging**: `lab.md` in this folder.

## Helper

`awg-helper` has **no shared `main.go`**: `go build .` picks `main_<goos>.go`, so a new verb means editing three
files and three `usage` strings.

| Platform | Verbs |
|---|---|
| Windows | `service`, `tunnel <conf>`, `install [--dev]`, `uninstall`, `setup --app-from/--app-to`, `remove`, `version` |
| macOS | `service`, `install --from <Resources>`, `uninstall`, `version` |
| Linux | `service [--daemon]`, `setup --app-from/--app-to`, `remove`, `pty <cmd>`, `version` |

The version is stamped at build (`-X main.version=` from `package.json`).

## Tests

Vitest, 64 files, flat `tests/*.test.ts`, no global setup, explicit imports of `describe/it/expect/vi`.

- Main modules: `vi.hoisted` registry + `vi.mock('electron', …)` + dynamic `await import()` of the module under
  test (`tests/setupIpc.test.ts` is the model), or dependency injection with fakes passed to the constructor and
  `vi.useFakeTimers()` (`tests/manager.test.ts`).
- Renderer logic: pure modules only (`tests/renderer-logs.test.ts`, `tests/settingsTab.test.ts`).
- `tests/awgScript.test.ts` and `tests/awgUpDown.test.ts` are excluded off macOS (they drive bash/perl/BSD tools);
  62 vs 64 files is expected.

## Style

No linter, no formatter: 2 spaces, no semicolons, single quotes, trailing commas, `type` imports, English
comments, Russian user strings, `Intl` with `ru-RU`. Modules are lowercase, components PascalCase.
