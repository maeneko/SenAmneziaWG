# Error codes

One catalog, one shape: a code, a sentence a person can read, and (for authors) when it happens.
`src/shared/errorCatalog.ts` is the source; `docs/errors.md` is the prose version of the same table, kept in
step by hand — if you add a code and not the row, the next person will not find it.

## Shape

```ts
'KEY-10': { text: 'Сервер ключа отозвал доступ этого устройства', situation: 'revoked' },
```

- `text` is what the screen shows. Russian, one sentence, no code, no punctuation games, no «попробуйте
  позже» unless waiting really helps.
- `situation` is a note for whoever wires it up, not a UI string.
- Six prefixes, two digits: LNK, CFG, KEY, MA7, REP, UPD, TUN, NET, RTE, SVC, PRM, STO, INS, SYS — plus
  `ERR-00` for «что-то не предусмотренное». A code is never renamed, never reused and never given a second
  meaning; a code that no longer happens stays in the table so old logs and old reports keep their meaning.

## Getting a code onto the screen

The renderer only shows a code chip when the message starts with `CODE:` — `splitErrorCode` in
`errorCatalog.ts` is the single parser, `ErrorText` (`src/renderer/src/components/ErrorText.tsx`) is the single
renderer: the sentence, then a quiet chip a click copies.

```ts
codedMessage('TUN-08')                        // 'TUN-08: VPN неожиданно отключился'
codedMessage('INS-04', { folder: 'C:\\…' })   // fills {placeholders}
```

Two rules that keep the chip working:

- Build the whole sentence with `codedMessage` (or put the code first yourself) and pass that string through.
  Prefixing it — `` `Не удалось: ${coded}` `` — deletes the chip, because the message no longer starts with the
  code. If you need a lead-in, put it in a sibling element, not in the string.
- Technical words (the helper's stderr, a socket name, an OS error) go to the journal, never to the message:
  ``setupLog(`install: elevated step failed — ${raw}`)`` or `logMessage('TUN-08', 'сокет … закрыт')`. The
  message is for the person, the journal is for you.

`logMessage(code, detail?)` gives `[КОД] detail` and is what the journal format expects. `handle()` in
`src/main/index.ts` writes that line for any throw that carries a code, so a thrown `AppError`
(`src/main/appError.ts`) already leaves a trail.

## Where codes come from

- Main-process failures throw `AppError` with the code; the renderer receives the coded message and shows it
  through `ErrorText`.
- Long-running states (tunnel degraded, key revoked, update failed) build the message where the state is set,
  not in the view.
- `docs/errors.md` marks which situations are wired and which are still prose; a `— ` in its «Сейчас» column
  means no code is emitted there yet. Turning one of those into a code is a normal small task: pick the code
  from the table, use `codedMessage` at the throw site, extend the row.

## What does not need a code

Field hints and validation next to an input (`RTE-*` help text), anything the person fixes by typing, and
states that are not failures at all. A code on «Введите адрес» is noise.

## Adding one

1. Pick the prefix by subsystem and the next free number; add the entry to `ERRORS`.
2. Add the row to `docs/errors.md` (`Код | Что значит | Когда`), same wording as `text`.
3. Use `codedMessage` where it is raised; put details into `logMessage`/`setupLog`.
4. Test it where the state is produced, not in the view: assert `error` matches `/^TUN-08: /` and that the
   journal has `[TUN-08]`. `tests/manager.test.ts` and `tests/setupIpc.test.ts` are the reference suites.
