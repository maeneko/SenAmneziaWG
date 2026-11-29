import { spawn } from 'node:child_process'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { decodeStderr, ERROR_CANCELLED, ELEVATION_FAILED_MARK, ELEVATION_REFUSED_MESSAGE, elevationScript, plainPowerShellText, quoteWinArg, readElevationFailure } from '../src/main/setup/elevate'
import {
  defaultInstallDir,
  exitWaitMs,
  EXIT_WAIT_MS,
  isSetupMode,
  isMaintenanceMode,
  installerFileOf,
  isUpdateFromApp,
  installedAppEnv,
  parseInstallJSON,
  parseInstallJSONVersion,
  parseRegQuery,
  parseRegVersion,
  relaunchArgs,
  seamlessOf,
  SEAMLESS_EXIT_WAIT_MS,
  updateFromAppArgs,
  updatedOf,
  versionFromInstaller,
  waitForExit,
  waitPidOf
} from '../src/main/setup/mode'
import { HANDOFF_TIMEOUT_MS } from '../src/main/update/handoff'
import { ProgressFollower, parseProgressLine } from '../src/main/setup/progress'

describe('isSetupMode', () => {
  it('is the unpacked installer, or --setup by hand', () => {
    expect(isSetupMode(['SenAWG.exe'], {})).toBe(false)
    expect(isSetupMode(['SenAWG.exe', '--setup'], {})).toBe(true)
    expect(isSetupMode(['SenAWG.exe'], { PORTABLE_EXECUTABLE_FILE: 'C:\\Users\\u\\Downloads\\SenAWG-0.1.0-setup.exe' })).toBe(true)
  })

  it('is also the Linux .run stub (scripts/make-run.sh sets SENAWG_RUN_FILE)', () => {
    expect(isSetupMode(['senawg'], { SENAWG_RUN_FILE: '/home/u/Downloads/SenAWG-0.1.0-linux-x64.run' })).toBe(true)
  })

  it('puts the express install under Program Files', () => {
    expect(defaultInstallDir({})).toBe('C:\\Program Files\\SenAWG')
    expect(defaultInstallDir({ ProgramFiles: 'D:\\PF' })).toBe('D:\\PF\\SenAWG')
  })

  it('is fixed at /opt/SenAWG on Linux — the installer offers no other choice there', () => {
    expect(defaultInstallDir({}, 'linux')).toBe('/opt/SenAWG')
  })
})

describe('installerFileOf', () => {
  it('names the portable exe the person started, not the unpacked copy it runs as', () => {
    const file = 'C:\\Users\\u\\Downloads\\SenAWG-0.9.3-setup.exe'
    expect(installerFileOf({ PORTABLE_EXECUTABLE_FILE: file })).toBe(file)
  })

  it('is the .run stub on Linux', () => {
    expect(installerFileOf({ SENAWG_RUN_FILE: '/home/u/Downloads/SenAWG-0.9.3-linux-x64.run' })).toBe(
      '/home/u/Downloads/SenAWG-0.9.3-linux-x64.run'
    )
  })

  it('is nothing from `npm run dev -- --setup`, which installs nothing', () => {
    expect(installerFileOf({})).toBeNull()
  })
})

describe('parseInstallJSON', () => {
  it('reads helper/setup_linux.go’s install.json', () => {
    expect(parseInstallJSON('{"appPath":"/opt/SenAWG","version":"0.6.0"}')).toBe('/opt/SenAWG')
  })

  it('is null for anything else', () => {
    expect(parseInstallJSON('{}')).toBeNull()
    expect(parseInstallJSON('not json')).toBeNull()
  })
})

describe('installed version', () => {
  it('is read from install.json on Linux', () => {
    expect(parseInstallJSONVersion('{"appPath":"/opt/SenAWG","version":"0.7.5"}')).toBe('0.7.5')
    expect(parseInstallJSONVersion('{"appPath":"/opt/SenAWG"}')).toBeNull()
    expect(parseInstallJSONVersion('not json')).toBeNull()
  })

  it('is DisplayVersion of the uninstall key on Windows', () => {
    const out = '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\SenAWG\r\n    DisplayVersion    REG_SZ    0.7.5\r\n\r\n'
    expect(parseRegVersion(out)).toBe('0.7.5')
    expect(parseRegVersion('ERROR: The system was unable to find the specified registry key or value.')).toBeNull()
  })
})

describe('isMaintenanceMode', () => {
  it('is `senawg --maintenance` on Linux only', () => {
    expect(isMaintenanceMode(['senawg', '--maintenance'], 'linux')).toBe(true)
    expect(isMaintenanceMode(['senawg'], 'linux')).toBe(false)
    expect(isMaintenanceMode(['SenAWG.exe', '--maintenance'], 'win32')).toBe(false)
    expect(isMaintenanceMode(['SenAWG', '--maintenance'], 'darwin')).toBe(false)
  })

  it('works anywhere from `npm run dev`, for the screen', () => {
    expect(isMaintenanceMode(['electron', '.', '--maintenance'], 'darwin', false)).toBe(true)
  })
})

describe('installedAppEnv', () => {
  it('drops what made this process the installer, keeps the rest', () => {
    const env = installedAppEnv({ PORTABLE_EXECUTABLE_FILE: 'x.exe', PORTABLE_EXECUTABLE_DIR: 'C:\\d', SENAWG_RUN_FILE: 'a.run', PATH: '/bin' })
    expect(env).toEqual({ PATH: '/bin' })
    expect(isSetupMode(['SenAWG.exe'], env)).toBe(false)
  })
})

describe('parseRegQuery', () => {
  it('takes the whole value, spaces included', () => {
    const out = '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\SenAWG\r\n    AppPath    REG_SZ    D:\\My Programs\\SenAWG\r\n\r\n'
    expect(parseRegQuery(out)).toBe('D:\\My Programs\\SenAWG')
  })

  it('finds nothing in an error', () => {
    expect(parseRegQuery('ERROR: The system was unable to find the specified registry key or value.')).toBeNull()
  })
})

describe('quoteWinArg', () => {
  it('quotes paths with spaces and keeps a trailing backslash from eating the quote', () => {
    expect(quoteWinArg('C:\\Program Files\\SenAWG')).toBe('"C:\\Program Files\\SenAWG"')
    expect(quoteWinArg('D:\\Programs\\')).toBe('"D:\\Programs\\\\"')
  })

  it('escapes an embedded quote and the backslashes before it', () => {
    expect(quoteWinArg('a"b')).toBe('"a\\"b"')
    expect(quoteWinArg('a\\"b')).toBe('"a\\\\\\"b"')
  })
})

/** The version a hand-started installer's name says, so the window can name it in the first second. */
describe('versionFromInstaller', () => {
  it('reads the version out of every name the update source hands out', () => {
    expect(versionFromInstaller('C:\\Users\\RibM\\Downloads\\SenAWG-0.9.3-setup.exe')).toBe('0.9.3')
    expect(versionFromInstaller('/home/ribm/SenAWG-0.9.10-linux-x64.run')).toBe('0.9.10')
    expect(versionFromInstaller('/Volumes/NEW/SenAWG-1.0.0-arm64.dmg')).toBe('1.0.0')
  })

  it('says nothing when the name is not one of ours', () => {
    expect(versionFromInstaller('setup.exe')).toBeNull()
    expect(versionFromInstaller('SenAWG-0.9.3-setup (1).exe')).toBeNull()
    expect(versionFromInstaller('')).toBeNull()
  })
})

describe('elevationScript', () => {
  const script = elevationScript("C:\\It's here\\awg-helper.exe", ['setup', '--app-to', 'D:\\My Apps\\SenAWG'])

  it('asks for the consent prompt and waits for the result', () => {
    expect(script).toContain('-Verb RunAs')
    expect(script).toContain('-Wait')
    expect(script).toContain('exit $p.ExitCode')
  })

  it('doubles a single quote inside the PowerShell string', () => {
    expect(script).toContain("-FilePath 'C:\\It''s here\\awg-helper.exe'")
  })

  it('separates a declined prompt from every other failure', () => {
    expect(script).toContain(`NativeErrorCode -eq ${ERROR_CANCELLED}`)
    expect(ERROR_CANCELLED).toBe(1223)
  })

  it('marks a failed prompt in ASCII, whatever console encoding is in between', () => {
    expect(script).toContain(ELEVATION_FAILED_MARK)
    expect(ELEVATION_FAILED_MARK).toMatch(/^[\x20-\x7e]+$/)
  })
})

/** What PowerShell leaves on stderr when its error stream is not a console: progress records, then the error. */
const CLIXML_REFUSED = `#< CLIXML
<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T><TN>1</TN><MS><I32 N="SourceId">1</I32><PR N="Record"><AV>Подготовка модулей к запуску.</AV><AI>0</AI><Nil /><PI>-1</PI><PC>-1</PC><T>Completed</T><SR>-1</SR><SD>Завершено</SD></PR></MS></Obj><Obj S="progress" RefId="1"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T><TN>1</TN><MS><I32 N="SourceId">1</I32><PR N="Record"><AV>Подготовка к запуску процесса.</AV><AI>0</AI><Nil /><PI>-1</PI><PC>-1</PC><T>Completed</T><SR>-1</SR><SD>Завершено</SD></PR></MS></Obj><S S="Error">Start-Process : This command cannot be run due to the error: The operation was canceled by the user._x000D__x000A_At line:4 char:8_x000D__x000A_+   $p = Start-Process -FilePath &apos;F:\\SenAWG-0.9.3-setup.exe&apos; -Verb RunAs_x000D__x000A_+ CategoryInfo          : InvalidOperation: (:) [Start-Process], InvalidOperationException_x000D__x000A_+ FullyQualifiedErrorId : InvalidOperationException,Microsoft.PowerShell.Commands.StartProcessCommand_x000D__x000A_ </S></Objs>`

/** CP866 is what a Russian console writes by default; TextDecoder can read it but not write it. */
const CP866_BYTE: Record<string, number> = (() => {
  const map: Record<string, number> = {}
  for (let b = 0x80; b <= 0xff; b++) {
    const ch = new TextDecoder('ibm866').decode(Buffer.from([b]))
    if (ch.length === 1) map[ch] = b
  }
  return map
})()
const cp866 = (text: string): Buffer =>
  Buffer.from([...text].map((ch) => CP866_BYTE[ch] ?? ch.charCodeAt(0)))

describe('stderr, which does not always arrive in UTF-8', () => {
  const said = 'Операция была отменена пользователем.'

  it('reads the console code page back as a sentence, not as «?»', () => {
    expect(decodeStderr(cp866(said))).toBe(said)
  })

  it('keeps UTF-8 when it decodes cleanly, byte-order mark and all', () => {
    expect(decodeStderr(Buffer.from(said, 'utf8'))).toBe(said)
    expect(decodeStderr(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(said, 'utf8')]))).toBe(said)
  })

  it('reads UTF-16 with a byte-order mark, and nothing at all as nothing', () => {
    expect(decodeStderr(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(said, 'utf16le')]))).toBe(said)
    expect(decodeStderr(Buffer.alloc(0))).toBe('')
  })

  it('sets the console to UTF-8 before anything can be written', () => {
    const script = elevationScript('C:\\SenAWG\\awg-helper.exe', ['setup'])
    expect(script).toContain('[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)')
    expect(script.indexOf('[Console]::OutputEncoding')).toBeLessThan(script.indexOf('Start-Process'))
  })
})

describe('the elevated step that never started', () => {
  it('reads the words out of the error record instead of the document around them', () => {
    expect(plainPowerShellText(CLIXML_REFUSED)).toBe(
      'Start-Process : This command cannot be run due to the error: The operation was canceled by the user.'
    )
  })

  it('shows a declined prompt as PRM-02, and keeps the human way out and the raw stream for the log', () => {
    const failed = readElevationFailure(1, CLIXML_REFUSED)
    expect(failed.message).toBe('PRM-02: Без прав администратора переустановить SenAWG нельзя')
    expect(failed.detail).toBe(ELEVATION_REFUSED_MESSAGE)
    expect(failed.detail).toContain('Start-Service SenAWGHelper')
    expect(failed.raw).toBe(CLIXML_REFUSED.trim())
  })

  it('takes a refusal the exception reported itself — the words are not always there', () => {
    expect(readElevationFailure(ERROR_CANCELLED, '').message).toMatch(/^PRM-02: /)
    expect(readElevationFailure(1, 'SENAWG-ELEVATION-FAILED Отменено пользователем.').message).toMatch(/^PRM-02: /)
  })

  it('has nothing but the code when only progress records came back; it is not a refusal, and says so', () => {
    const progressOnly = CLIXML_REFUSED.slice(0, CLIXML_REFUSED.indexOf('<S S="Error">')) + '</Objs>'
    expect(plainPowerShellText(progressOnly)).toBe('')
    const failed = readElevationFailure(1, progressOnly)
    expect(failed.message).toBe('PRM-04: Не удалось выполнить действие с правами администратора')
    expect(failed.detail).toBe('Установщик завершился с кодом 1.')
  })

  it('keeps plain words as the detail, never on the screen', () => {
    const denied = readElevationFailure(1, 'Access is denied.\r\n')
    expect(denied.message).toBe('PRM-04: Не удалось выполнить действие с правами администратора')
    expect(denied.detail).toBe('Access is denied.')
    expect(readElevationFailure(7, '').message).toBe('PRM-04: Не удалось выполнить действие с правами администратора')
    expect(readElevationFailure(7, '').detail).toBe('Установщик завершился с кодом 7.')
  })

  it('reads the words from the file the script writes, where no console encoding can reach', () => {
    const words = 'Start-Process : Не удалось выполнить операцию из-за следующей ошибки: Операция была отменена пользователем.'
    // The stream itself arrives as mojibake in the console's code page; the file does not.
    const garbled = '\uFFFD?\uFFFD\x27\uFFFD\uFFFD\uFFFD? \uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD'
    expect(readElevationFailure(1, garbled, words).detail).toBe(ELEVATION_REFUSED_MESSAGE)
    expect(readElevationFailure(1, '', 'Доступ запрещён.').detail).toBe('Доступ запрещён.')
    expect(readElevationFailure(1, 'Access is denied.', '').detail).toBe('Access is denied.')
  })
})

describe('elevationScript and the words file', () => {
  it('writes the failure text to a file in UTF-8 when given a path', () => {
    const script = elevationScript('C:\\helper.exe', ['setup'], 'C:\\Temp\\senawg-elevation-1.txt')
    expect(script).toContain("Out-File -FilePath 'C:\\Temp\\senawg-elevation-1.txt' -Encoding utf8")
    expect(script.indexOf('Out-File')).toBeLessThan(script.indexOf(ELEVATION_FAILED_MARK))
  })

  it('leaves the script alone when there is no path', () => {
    expect(elevationScript('C:\\helper.exe', ['setup'])).not.toContain('Out-File')
  })
})

describe('parseProgressLine', () => {
  it('reads «staged»: the new version is copied beside the old one', () => {
    expect(parseProgressLine('{"staged":true}')).toEqual({ kind: 'staged' })
    expect(parseProgressLine('{"staged":false}')).toBeNull()
  })

  it('reads the two shapes the helper writes', () => {
    expect(parseProgressLine('{"step":1,"state":"active"}')).toEqual({ kind: 'step', step: 1, state: 'active' })
    expect(parseProgressLine('{"step":2,"state":"done"}')).toEqual({ kind: 'step', step: 2, state: 'done' })
    expect(parseProgressLine('{"failed":{"step":1,"message":"нет доступа"}}')).toEqual({
      kind: 'failed',
      step: 1,
      message: 'нет доступа'
    })
  })

  it('ignores whatever else', () => {
    for (const line of ['', 'не json', '[]', 'null', '{"step":1}', '{"step":1,"state":"paused"}', '{"failed":{"step":1}}']) {
      expect(parseProgressLine(line)).toBeNull()
    }
  })
})

describe('ProgressFollower', () => {
  let dir = ''
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('hands over each event once, and waits for a line to be finished', () => {
    dir = mkdtempSync(join(tmpdir(), 'awg-progress-'))
    const path = join(dir, 'p.jsonl')
    const follower = new ProgressFollower(path)
    expect(follower.read()).toEqual([]) // the file does not exist yet

    writeFileSync(path, '{"step":0,"state":"active"}\n{"step":0,"sta')
    expect(follower.read()).toEqual([{ kind: 'step', step: 0, state: 'active' }])

    appendFileSync(path, 'te":"done"}\n')
    expect(follower.read()).toEqual([{ kind: 'step', step: 0, state: 'done' }])
    expect(follower.read()).toEqual([])
  })

  it('reads non-ASCII messages that arrive in one piece', () => {
    dir = mkdtempSync(join(tmpdir(), 'awg-progress-'))
    const path = join(dir, 'p.jsonl')
    writeFileSync(path, '{"failed":{"step":1,"message":"Служба не запустилась"}}\n')
    expect(new ProgressFollower(path).read()).toEqual([{ kind: 'failed', step: 1, message: 'Служба не запустилась' }])
  })
})

describe('ProgressFollower and multi-byte text', () => {
  it('does not break a character that arrives in two reads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'awg-progress-'))
    try {
      const path = join(dir, 'p.jsonl')
      const line = Buffer.from('{"failed":{"step":1,"message":"Ошибка"}}\n', 'utf8')
      const cut = line.indexOf(0xd0) + 1 // between the two bytes of «О»
      writeFileSync(path, line.subarray(0, cut))
      const follower = new ProgressFollower(path)
      expect(follower.read()).toEqual([])
      appendFileSync(path, line.subarray(cut))
      expect(follower.read()).toEqual([{ kind: 'failed', step: 1, message: 'Ошибка' }])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the seamless update', () => {
  const seamless = { handoff: '/tmp/senawg-update-x', bounds: { x: 10.4, y: 20, width: 420, height: 780 }, reconnect: 'abc-1' }

  it('carries the handoff folder, where the window was and what to reconnect', () => {
    const argv = ['SenAWG.exe', ...updateFromAppArgs(4242, seamless)]
    expect(isUpdateFromApp(argv)).toBe(true)
    expect(waitPidOf(argv)).toBe(4242)
    expect(seamlessOf(argv)).toEqual({ ...seamless, bounds: { x: 10, y: 20, width: 420, height: 780 }, maximized: false })
  })

  it('leaves out what it does not have', () => {
    const argv = ['SenAWG.exe', ...updateFromAppArgs(1, { handoff: '/h', bounds: null, reconnect: null })]
    expect(seamlessOf(argv)).toEqual({ handoff: '/h', bounds: null, reconnect: null, maximized: false })
  })

  it('says when the window was maximized', () => {
    const argv = ['SenAWG.exe', ...updateFromAppArgs(1, { handoff: '/h', bounds: null, reconnect: null, maximized: true })]
    expect(seamlessOf(argv)?.maximized).toBe(true)
  })

  it('is not seamless without --seamless: the older application starts the older, visible update', () => {
    // What every application that predates this one runs. It must keep opening as an ordinary update.
    const legacy = ['SenAWG.exe', '--update-from-app', '--wait-pid=4242']
    expect(isUpdateFromApp(legacy)).toBe(true)
    expect(waitPidOf(legacy)).toBe(4242)
    expect(seamlessOf(legacy)).toBeNull()
    expect(updateFromAppArgs(4242)).toEqual(['--update-from-app', '--wait-pid=4242'])
  })

  it('needs its handoff folder, and ignores window bounds that make no sense', () => {
    expect(seamlessOf(['x', '--update-from-app', '--seamless'])).toBeNull()
    expect(seamlessOf(['x', '--seamless', '--handoff=/h'])).toBeNull() // not started by an application
    const odd = seamlessOf(['x', '--update-from-app', '--seamless', '--handoff=/h', '--bounds=1,2,0,780'])
    expect(odd?.bounds).toBeNull()
    expect(seamlessOf(['x', '--update-from-app', '--seamless', '--handoff=/h', '--bounds=a,b,c,d'])?.bounds).toBeNull()
  })
})

describe('update started from the application', () => {
  it('passes its pid and is recognised on the other side', () => {
    const argv = ['SenAWG.exe', ...updateFromAppArgs(4242)]
    expect(isUpdateFromApp(argv)).toBe(true)
    expect(waitPidOf(argv)).toBe(4242)
    expect(isUpdateFromApp(['SenAWG.exe'])).toBe(false)
    expect(waitPidOf(['SenAWG.exe'])).toBeNull()
    expect(waitPidOf(['SenAWG.exe', '--wait-pid=abc'])).toBeNull()
    expect(waitPidOf(['SenAWG.exe', '--wait-pid=0'])).toBeNull()
  })

  it('waits for the application to exit, and no longer than it has to', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300)'])
    const started = Date.now()
    expect(await waitForExit(child.pid ?? null, 5000, 20)).toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(200)
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it('gives up waiting after the timeout, and says so', async () => {
    const started = Date.now()
    expect(await waitForExit(process.pid, 150, 20)).toBe(false)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('is nothing to wait for in an ordinary start — the flag is only ever passed by us', async () => {
    // What the installed copy looks like after the update, and every ordinary start: no --wait-pid=, no wait.
    const started = Date.now()
    expect(await waitForExit(waitPidOf(['C:\\Program Files\\SenAWG\\SenAWG.exe', '--updated=0.9.3']))).toBe(true)
    expect(Date.now() - started).toBeLessThan(500)
  })
})

describe('the budget a start waits for the application it replaces', () => {
  const seamless = ['SenAWG.exe', '--update-from-app', '--wait-pid=18856', '--seamless', '--handoff=C:\\Temp\\senawg-update-gX1mH6']

  it('gives a seamless setup the five minutes the application gives it to say «shown»', () => {
    expect(EXIT_WAIT_MS).toBe(15_000)
    expect(SEAMLESS_EXIT_WAIT_MS).toBe(HANDOFF_TIMEOUT_MS)
    expect(SEAMLESS_EXIT_WAIT_MS).toBe(5 * 60_000)
    expect(exitWaitMs(seamless)).toBe(SEAMLESS_EXIT_WAIT_MS)
  })

  it('leaves every other start as it was: the older visible update, and an ordinary one', () => {
    expect(exitWaitMs(['SenAWG.exe', '--update-from-app', '--wait-pid=18856'])).toBe(EXIT_WAIT_MS)
    expect(exitWaitMs(['SenAWG.exe', '--wait-pid=18856', '--updated=0.9.3'])).toBe(EXIT_WAIT_MS)
    expect(exitWaitMs(['SenAWG.exe'])).toBe(EXIT_WAIT_MS)
  })
})

describe('the installed copy a finished seamless update leaves behind', () => {
  const seamless = {
    handoff: '/tmp/senawg-update-x',
    bounds: { x: 750, y: 126, width: 420, height: 780 },
    reconnect: 'abc-1',
    maximized: true
  }

  it('is started with the wait, the version, the window and the server', () => {
    expect(relaunchArgs('0.9.3', seamless, 9248)).toEqual([
      '--wait-pid=9248',
      '--updated=0.9.3',
      '--bounds=750,126,420,780',
      '--reconnect=abc-1',
      '--maximized'
    ])
  })

  it('is read back the way the application reads it: the version, the place, the server', () => {
    const argv = ['C:\\Program Files\\SenAWG\\SenAWG.exe', ...relaunchArgs('0.9.3', { ...seamless, maximized: false }, 9248)]
    expect(updatedOf(argv)).toEqual({
      version: '0.9.3',
      bounds: { x: 750, y: 126, width: 420, height: 780 },
      reconnect: 'abc-1',
      maximized: false
    })
    // It waits for the setup process that started it, and is no installer itself.
    expect(waitPidOf(argv)).toBe(9248)
    expect(isSetupMode(argv, {})).toBe(false)
    expect(seamlessOf(argv)).toBeNull()
  })

  it('leaves out what there was none of', () => {
    expect(relaunchArgs('0.9.3', { handoff: '/h', bounds: null, reconnect: null }, 7)).toEqual(['--wait-pid=7', '--updated=0.9.3'])
  })
})
