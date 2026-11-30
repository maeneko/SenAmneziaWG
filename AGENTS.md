# AGENTS.md

SenAWG is a desktop VPN client for the SenAmnesia service: Electron 44 + React 19 + TypeScript in the app,
Go for the privileged `awg-helper` service and the `amneziawg-go` engine. Targets: macOS (arm64), Windows x64,
Linux x64. Channel `beta` (`src/main/buildId.ts`). The UI is Russian; the code, comments and these agent notes
are English.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | app in dev mode; on macOS it first ad-hoc signs Electron (`scripts/sign-dev-electron.mjs`) for notifications — that line in the log is expected |
| `npm run demo` | the lab on **http://localhost:5199/demo/lab.html** — the renderer over a stub bridge, no main process, nothing shipped (see `docs/agents/lab.md`) |
| `npm run typecheck` | `tsc -p tsconfig.node.json && tsc -p tsconfig.web.json` |
| `npm test` | vitest, 64 files; two suites run on macOS only |
| `npm run build` | typecheck + `electron-vite build` — **no packaging** |
| `npm run build:mac` / `build:win` / `build:linux` | helper builds → `npm run build` → electron-builder (or `scripts/build-linux.mjs`) |
| `npm run build:helper` | Go helper binaries into `resources/` |

`electron-builder` on its own ships an installer with empty `extraResources` — always go through the `build:*`
script. Full packaging facts are in `docs/windows.md`, `docs/macos.md`, `docs/linux.md`.

## Map

```
src/shared      types, IPC channel map, error catalog, routing rules, UI settings (imported by every layer)
src/main        windows, tunnel manager, subscriptions, updates, installer, tray, storage
src/preload     the only bridge: window.awg
src/renderer    src/ (app) · installer/ (setup screen) · demo/ (lab, dev only)
helper/         Go service + CLI: tunnel up/down, install, setup, remove
engine/         amneziawg-go binding
tests/          flat vitest files
docs/           Russian prose: errors, installer, routing, windows, macos, linux, ci, todo
docs/agents/    English notes for agents: architecture, style, design, errors, installer, routing, lab
```

## Rules

- **Commits**: Russian, imperative, `Площадка: что изменилось` («Профиль: устройства можно уменьшать и при
  просрочке»), no ticket IDs, no co-author lines, no mention of Claude or any AI. Version bumps are their own
  commit («Версия 0.9.3»). Work happens on `dev`.
- **Version lives only in `package.json`.** `electron.vite.config.ts` reads it into `__APP_VERSION__`; the helper
  gets it via `-ldflags`. Do not add a version to `electron-builder.yml`.
- **Never commit** `node_modules`, `out/`, `dist/`, or anything under `%TEMP%`/`tmpdir()`.
- **Visible failures need a catalog code** (`src/shared/errorCatalog.ts` + a row in `docs/errors.md`); technical
  words go to the journal, not the screen. See `docs/agents/errors.md`.
- **A new `AwgApi` method** also needs the fake in `src/renderer/src/demo/lab.ts` (and `src/renderer/src/demo/bridge.ts` for the macOS-update harness), or the
  web typecheck fails.
- **Do not add lint/format tooling**; match the existing style — 2 spaces, no semicolons, single quotes, trailing
  commas, English comments, Russian strings.
- **Do not run the app's updates, installer or service against your own machine** to "see if it works": use the
  lab, `--user-data-dir=/tmp/…`, or the simulation env vars listed in `docs/agents/lab.md`.
- Tests must not spawn real services; `tests/awgUpDown.test.ts` and `tests/awgScript.test.ts` are the only ones
  that touch the system, and they are excluded off macOS on purpose.

## Where to read before touching

| Area | Doc |
|---|---|
| layers, IPC, state on disk, loops, tests | `docs/agents/architecture.md` |
| code style: language, shape, names, errors, React, CSS, tests, commits | `docs/agents/style.md` |
| design system: tokens, typography, components, icons, breakpoints, motion, copy | `docs/agents/design.md` |
| installer, UAC, update handoff, `%TEMP%\senawg-setup.log` | `docs/agents/installer.md` |
| routing model, named sets, import/export | `docs/agents/routing.md` |
| error codes and how they reach the screen | `docs/agents/errors.md` |
| running and driving the UI | `docs/agents/lab.md` |
| syntax of routing lists, install layout, CI, per-platform notes | `docs/*.md` (Russian) |

## First hour

1. `npm run typecheck` and `npm test` before and after a change; both are fast (~20 s).
2. The renderer is sandboxed: no node, no `require`, no `Buffer`. Authority lives in main, reached over IPC.
3. `tsconfig.node.json` also typechecks `src/renderer/src/lib/**` — keep those files free of node and DOM.
4. `@shared` is configured in three places (`electron.vite.config.ts` ×3, both tsconfigs); `@renderer` is renderer-only.
5. The setup screen is a separate renderer entry with its own bridge (`window.awgSetup`); `window.awg` is not there.
6. A throw outside `handle()` (a timer, an event listener, a `webContents.send`) reaches no code and no journal
   line — wrap background work in `try/catch` + `logger.error(failureLine(err))`.
