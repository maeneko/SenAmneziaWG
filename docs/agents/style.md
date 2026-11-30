# Code style

No linter and no formatter: the style is enforced by review and by matching what is already there. Facts below
are from the tree at `138fe6c`; when in doubt, read the nearest file of the same kind.

## Language

- Identifiers, comments, doc comments and test names: **English**.
- Anything a person reads: **Russian** — UI strings, journal lines that reach the log a person may open, commit
  messages. `Intl` with `ru-RU` for numbers and dates.
- A comment explains *why*, not *what*. One sentence is usually enough, and it often says what breaks otherwise:

```ts
/** Values end up on lines of a .conf: a line break would let the server (or whoever forged it) add keys. */
const clean = (v: string): boolean => !/[\r\n]/.test(v)
```

## Shape of the text

- 2 spaces, **no semicolons**, single quotes, trailing commas in multi-line literals, ~110 columns.
- `import type { X }` for type-only, `import { type X, fn }` inline when mixing. Node builtins keep the `node:`
  prefix (`node:fs`, `node:path`).
- Import order: node/electron, then shared/relative. The renderer uses the `@shared` alias (38 files); main,
  preload and tests use relative paths (`../../shared/types`). `@renderer` exists but is unused so far.
- Curly braces always; no single-line `if (x) do()`.

## Names

| Thing | Style | Example |
|---|---|---|
| files, modules | camelCase or one word | `errorCatalog.ts`, `fileTail.ts`, `wireguard.ts` |
| React components | PascalCase, one per file | `KeyView.tsx`, `ErrorText.tsx` |
| constants | `UPPER_SNAKE` | `POLL_MS`, `SEAMLESS_EXIT_WAIT_MS` |
| functions, variables | camelCase, booleans read as questions | `isSetupMode`, `hasKey`, `canMore` |
| CSS classes | `block-element`, state as a modifier or pseudo-class | `.notice-action`, `.config-set-active` |
| IPC channels | `domain:verb` | `'config:profile-set'` |
| error codes | `AREA-NN`, never renamed | `TUN-08` |

## Types

- `interface` for object shapes, `type` for unions and aliases. `readonly` on arrays a module must not mutate.
- `unknown` at the boundary (IPC args, JSON, helper output) and narrow with a guard; `any` appears three times in
  the whole tree — do not add a fourth.
- `satisfies` where a literal must stay literal: `ERRORS = {…} as const satisfies Record<string, CatalogError>`.
- Exported functions annotate the return type; locals usually do not.

## Exports and modules

- **Named exports everywhere.** `src/renderer/src/App.tsx` is the only default export in the tree.
- Small helpers as `const` arrows at the top of the module (`isRecord`, `str`, `clean`), exported functions as
  `export function`.
- Stateful things are classes with an explicit lifecycle: `start()` / `dispose()`, dependencies injected through
  the constructor (`new TunnelManager(controller, onChange, logger, tail, probe, …)`), so tests pass fakes
  instead of mocking modules. There are 24 classes, all in main.
- A module owns its loop and its `dispose`; nothing schedules work in `index.ts` that belongs to a feature.

## Errors

- `throw new AppError('KEY-08', { n: '3' }, 'HTTP 429')` — code from `src/shared/errorCatalog.ts`, message built
  from the catalog, technical detail as the third argument (journal only).
- Never `throw new Error('Не удалось …')`: a Russian sentence without a code is the bug this catalog exists to
  prevent. `handle()` in `src/main/index.ts` is the only place that converts errors for the UI.
- The renderer never prints `e.message` bare: `errorText(err)` strips Electron's wrapper and `ErrorText` renders
  the code as a chip. Messages that already start with `КОД: ` must not be prefixed, or the chip disappears.
- Background work (timers, listeners, `webContents.send`) is wrapped in `try/catch` +
  `logger.error(failureLine(err))` — a throw there reaches no code and no journal line.

## Async

- `void promise` for fire-and-forget, with the rejection handled inside; `await` inside `try/finally` when a flag
  such as `inFlight` must be released (`finally` also covers the early returns).
- No `console.log` in main (0 occurrences): `logger.info/warn/error`. The renderer may `console.error` in the
  installer screen where no logger exists.
- Timers: `.unref?.()`; jittered `setTimeout` chains where a server must not see synchronized clients.

## React

- Function components, hooks at the top, no default exports. Return type `React.JSX.Element` on exported
  components.
- Props destructured in the signature with an inline type; no `React.FC`.
- State is the minimum that cannot be derived; `useEffect` always returns a cleanup when it subscribes or sets a
  timer (`setInterval` for a ticking clock is cleaned on unmount).
- The renderer holds no authority: every fact comes over `window.awg`, and a missing method in the lab stub
  (`src/renderer/src/demo/lab.ts`) breaks the web typecheck on purpose.
- Text that can be long gets `min-width: 0` and `text-overflow: ellipsis`, plus a `title` only when the text is
  actually cut (`ResizeObserver`), not as a reflex.

## CSS

- One file, `src/renderer/src/styles/app.css`, plus `tokens.css`. Sections are marked with
  `/* ── Buttons ── */`; comments there are English and state the rule, not the property.
- **Colours come only from tokens** (`--surface-container-high`, `--error-container`, `--primary`…). No hex in a
  component rule; a new colour is a new token.
- Two font weights only, 400 and 500 — nothing renders bold. State layers follow MD3: 8 % hover, 12 %
  pressed/focus, and only on real actions.
- Media queries are written desktop-first (`max-width`, `max-height`): 479, 419, 400, heights 780 and 620,
  `hover: hover`, `prefers-reduced-motion: reduce`.
- Structural states are expressed with `:has()` where it saves a class (`.app-wide.ui-modern .content-body:has(>
  .tunnels-split) > .notice`).

## Tests

- One behaviour per `it`, the name is a sentence in the present tense: `'is reported on start, with a warning in
  the journal'`, `'a cancelled admin prompt keeps the warning'`.
- Arrange with `vi.hoisted` + `vi.mock('electron', …)` + dynamic `import()` of the module, or with fakes through
  the constructor and `vi.useFakeTimers()`. No global setup file, no helpers folder.
- Assert the user-visible contract: `/^TUN-08: /` on the message, `[TUN-08]` in the journal, the exact Russian
  phrase when the copy is the point.

## Commits

Russian, imperative, `Площадка: что изменилось` — «Ноды: хаб больше не пересоздаёт идентичность молча».
Body only when the why needs it. No ticket ids, no co-author lines, no mention of AI. Version bumps are their own
commit («Версия 0.9.3»). Work happens on `dev`.
