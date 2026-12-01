# Routing rules and named sets

Two words matter here: a **правило** (rule) is one line — a site or an app and what to do with it; a
**набор** (set) is a whole saved routing kept under a name. The panel's first tab is «Правила», the second is
«Наборы»; mixing the words is what makes the UI confusing.

## The model

`src/shared/routingRules.ts` is the only place the shape is defined:

```ts
{
  name: string,
  mode: 'simple' | 'lists' | 'rules',
  simple: { kind: 'only' | 'except' | 'block', sites: string[] },
  through: { sites: string[], apps: string[] },   // «Через VPN»
  bypass:  { sites: string[], apps: string[] },   // «В обход VPN»
  block:   { sites: string[] },                   // «Блокировать» — sites only, by design
  final: 'direct' | 'proxy',
  rules: [{ name, action: 'proxy' | 'direct' | 'block', enabled: boolean, lines: string[] }]
}
```

- `simple` is the one-switch question: only these / everything except these / block these, with `final` the
  answer for the rest. `SIMPLE_KINDS` holds the final/action pair for each kind; do not re-derive it.
- `through`/`bypass`/`block` are the plain lists the person edits; `rules` are ordered advanced rules applied
  after the lists.
- `sanitizeRouting(input)` is the gate. It reads both this shape and the old flat one (`proxy`/`direct`/`block`
  as multi-line strings, `processName: x` lines, `splitMode`/`splitInclude`/`splitExclude`), and **always
  returns the nested shape**. Old `settings.json` files are migrated on load; do not add a second migration
  path anywhere else. Empty lines and `#…` comments are dropped, values trimmed, limits enforced
  (`MAX_ROUTING_RULES`, `MAX_ROUTING_TEXT`, `MAX_ROUTING_NAME`, `MAX_ADVANCED_RULES`).
- `resolveRouting(...)` (and `parseRouting`) turn a settings object into the helper's `RoutingConfig`
  `{ final, rules: RoutingRule[] }` — «Через VPN» rules first, then «В обход», then «Блокировать».
  Within a group, sites come before apps. The engine sees only this, so a change to `RoutingRule` must be
  reflected there and in `tests/routingRules.test.ts`.

## Named sets

Stored next to the app's settings in `app.getPath('userData')/routing-profiles.json`:

```json
{ "version": 1, "active": "Работа", "items": [{ "name": "Работа", "savedAt": 1764…, "routing": { … } }] }
```

- **Built-in set.** On the first start, when `routing-profiles.json` does not exist yet,
  `ensureBuiltins()` (`src/main/config/builtin.ts`, called from `index.ts` next to `new ConfigService`) writes
  «Россия»: `mode: 'lists'`, `final: 'proxy'`, `bypass.sites` = 1700 `suffix:` lines taken from the mobile application's
  `assets/routing/rossiya.json` and generated into `src/shared/rossiyaSet.ts` (`apps` stays empty: the phone's
  83 entries are Android packages, which a desktop rule — an executable's name — would never match) (the builder itself is `src/shared/builtinSets.ts`; regenerate rather than edit).
  `active` stays `null`, so the routing in force is still «По умолчанию». Only a *missing file* is seeded: a set
  the person deleted or renamed stays that way. The lab builds the same first row from `builtinSets()`.
- `active` is the name of the set in force, or `null`. `null` is the «По умолчанию» row the person sees first:
  their own rules with no set name. That row has no edit and no delete; tapping it clears `active` and leaves
  the rules untouched (`configProfileClear`).
- Applying a set writes its `routing` into `settings.routing` and sets `active`.
- Saving a set (from the editor or from «Изменить набор») writes the routing **and** makes the set active —
  the person is looking at the rules they just saved.
- Set names are plain strings, `CONFIG_PROFILE_NAME_MAX = 40`, duplicates refused by the main process.
- `settings.routing` remains the truth for the engine; a set is a snapshot, not a pointer.

## Files and JSON

- Import/export is a bundle: `{ format: 'senawg-routing', version: 1, exportedAt, routing }`
  (`src/shared/configBundle.ts`). A file whose object has no `format` is accepted as plain routing — people
  hand-edit these. Anything else is refused with a sentence, and a malformed document reports `line`/`column`.
- «Загрузить файл…» and a dropped file only fill the editor (or the simple modal's fields) — they never apply,
  and they cap the file at 1 MB. «Импорт…» applies immediately and does not check the size.
- The editor works on the pretty-printed `routing` object, not on the whole `settings.json`: applying must not
  touch the other keys. `src/main/config/service.ts` writes `{ ...rawSettingsFile, routing }` and keeps a
  `.bak` of the previous file.

## Where it is wired

| Layer | File |
|---|---|
| Shape, sanitize, resolve, summary | `src/shared/routingRules.ts` |
| Settings persistence, sets, bundles, file loading | `src/main/config/{service,profiles,bundle}.ts` |
| IPC: `config:state`, `config:apply-json`, `config:export`, `config:import`, `config:profile-*`, `config:load-file`, `config:active` | `src/shared/types.ts` (`AwgApi`, `IPC`), `src/preload/index.ts`, `src/main/index.ts` |
| Screens | `src/renderer/src/components/{RoutingEditor,ConfigView,ConfigRuleFields}.tsx` |
| Home chip (set name or the rule summary) | `src/renderer/src/App.tsx` |

The «Конфигурация» page lives **inside** the «Маршрутизация» dialog, not in Settings: it edits routing, and
nothing else. Its two tabs are «Простой» (sets plus the rules modal) and «Продвинутый» (the JSON editor).

## Documentation rules

`docs/routing.md` holds the syntax reference: the list format, the app prefix, the examples. Its fenced
`routing-lines` blocks are covered by `tests/routingDocs.test.ts` — if you change a block, the test tells you
whether the parser still reads it. Keep the prefix list and those blocks as they are unless the parser itself
changes.
