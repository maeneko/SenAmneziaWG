# The installer and the update handoff

The installer is the application itself, started in setup mode. There is no separate installer UI to
maintain: `src/renderer/installer/` is an HTML page the same main process loads, and everything that touches
the disk is `src/main/setup/` talking to `awg-helper`.

## Modes

| Mode | How it is entered |
|---|---|
| Setup | `--setup` in argv, or the portable stub's `PORTABLE_EXECUTABLE_FILE` / `SENAWG_RUN_FILE` |
| Maintenance | `--maintenance` — only on Linux or an unpackaged build (`isMaintenanceMode`) |
| Update, started by the app | `--update-from-app --wait-pid=<pid> --seamless --handoff=<dir>` |
| Normal run | neither flag |
| Relaunched after an update | `--wait-pid=<setup pid> --updated=<version> [--bounds=…] [--reconnect=…] [--maximized]` |

`src/main/setup/mode.ts` owns all of this: `isSetupMode`, `seamlessOf`, `updatedOf`, `waitPidOf`, `installerFileOf`,
`versionFromInstaller`, `relaunchArgs`, `exitWaitMs`. Anything argv-shaped belongs there, not in `index.ts`.

## What installation does

1. The renderer picks a folder (`defaultInstallDir()` → `C:\Program Files\SenAWG`) and asks the helper to
   install. The helper is the copy unpacked next to the running process (`resources\win\awg-helper.exe`).
2. `src/main/setup/elevate.ts` runs `powershell.exe -EncodedCommand` with
   `Start-Process -Verb RunAs -Wait` — that is the UAC prompt. Its script also sets
   `[Console]::OutputEncoding` to UTF-8 and writes its failure text to a UTF-8 file, because a redirected
   stderr arrives in the console code page and a Russian message would come back unreadable.
3. `awg-helper setup` copies the app files, copies **its own exe** and `wintun.dll` into the folder, points the
   `SenAWGHelper` service's `BinaryPathName` at the new copy, restarts it, and writes `DisplayVersion` and
   `UninstallString` under `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\SenAWG`.
4. Progress comes back as JSON lines in `%TEMP%\awg-setup-<hex>.jsonl` (`ProgressFollower`); the helper-side
   step numbers are mapped to catalog codes in `src/main/setup/index.ts` (`installFailure`).
5. The unelevated side adds the Start menu shortcut, then the app starts.

Rights are asked **every time**, even when the service is running: the files and the service's own exe live in
`Program Files`, the version lives in HKLM, and the service has to be repointed at the new copy. This is not a
bug, and the first installer screen says so (`#admin-note`). Removing the prompt would mean signing the
payload, pinning its hashes, authenticating the service channel, adding a protocol operation and a detached
SYSTEM process that can replace the service — and the first install would still prompt. Nothing less is worth
attempting.

## Update started from the running app

`src/main/index.ts` (`startSeamlessFromInstaller`) and `src/main/update/index.ts` (`restartInto`):

1. The running application takes the single-instance lock with a payload:
   `{ senawgSetup: '<path to setup>' }`. A second setup instance started by hand finds the lock taken and quits;
   the running app receives `second-instance` with that payload.
2. It sets the updater state to `installing` (the pill says «Устанавливается SenAWG 0.9.3» within a second),
   raises its window, and calls `installFrom(file, version)`.
3. `restartInto` spawns the setup with `--update-from-app --wait-pid=<app pid> --seamless --handoff=<dir>`
   plus `--bounds`, `--reconnect`, `--maximized` from the current window and tunnel, then waits for a marker
   in the handoff directory and quits on `shown`.
4. The setup process opens its window in its **own** partition (`persist:senawg-setup`) so it can never write
   into the app's storage — that is what keeps the wallpaper and the last screen. It waits up to five minutes
   (`SEAMLESS_EXIT_WAIT_MS`) for the old pid to go, swaps the files, shows «Обновление до X», and then
   **relaunches the installed copy** (`relaunchInstalled`) instead of becoming the app itself. The installed
   copy starts with `--updated=<version>`, reopens on the same bounds, reconnects the tunnel, and shows
   «Обновлено до X».
5. `sweepHandoffDirs({ keep })` at startup removes leftover `%TEMP%\senawg-update-*` directories; the setup
   removes its own right after the relaunch.

Do not "improve" step 4 back into running the app from `%TEMP%`: a process whose Chromium profile was already
held by the closing app gets an empty `localStorage`, which costs the wallpaper and can leave a blank window.

## Diagnostics

Every step writes to **`%TEMP%\senawg-setup.log`** (`src/main/setup/diag.ts`, `setupLog`), one line per event
with an ISO time and a pid. It is the only log the installer keeps; the app's own journal is in memory.

Lines worth recognising:

```
boot v0.9.3 setup=true maintenance=false packaged=true installer=E:\SenAWG-0.9.3-setup.exe
lock: requesting handoff={"senawgSetup":"E:\\SenAWG-0.9.3-setup.exe"}
lock: got=true
lock: got=false → quitting
second-instance: argv=--allow-file-access-from-files data={"senawgSetup":"…"}
handoff: starting seamless update from …
installFrom: platform=win32 file=…
restartInto: spawned … --update-from-app --wait-pid=9248 --seamless --handoff=…
restartInto: marker=shown exited=false
handoff: relaunching C:\Program Files\SenAWG\SenAWG.exe --wait-pid=19796 --updated=0.9.3 …
handoff: старая копия не закрылась за 5 минут — выходим
update: убрано каталогов переноса — N
install: elevated step failed (code 1) — …
```

`marker=shown exited=false` is normal: the old app quits on its own. A `boot … setup=false` line means the
installed copy really started; its absence after a full run means the tested build predates the diagnostics.

## Codes

`PRM-02` the consent prompt was declined, `PRM-04` the elevated step failed for another reason (the tool's
words go to the log, not to the screen), `INS-04` files could not be copied into `{folder}`, `INS-05`/`INS-14`
the service or launchd entry could not be written, `INS-12` the service could not be removed, `SVC-13` `pkexec`
is missing, `UPD-22` the installer reported a failure of its own, `UPD-17` no installer exists on macOS.
The catalog lives in `src/shared/errorCatalog.ts`; visible failures must carry a code, details belong in
`setupLog`/the journal.

## Other platforms

macOS installs without a prompt (`src/main/update/mac.ts`: `plutil`, `ditto`, relaunch) — that is the only
path where an update needs no rights. Linux elevates `awg-helper setup` through `pkexec` and writes the
`.desktop` entry, the polkit action and `/etc/senawg/install.json` itself.

## Trying it without a Windows machine

```bash
npm run build
npx electron . --setup --user-data-dir=/tmp/awg-setup      # setup screens
```

The installer page also runs in the lab (`?platform=win`, «Показать: Установщик»); that shows layout only —
no files are touched. Real packaging is `npm run build:win` (helper → `npm run build` → electron-builder);
see `docs/windows.md`.
