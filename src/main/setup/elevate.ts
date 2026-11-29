import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codedMessage } from '../../shared/errorCatalog'

/** ERROR_CANCELLED: the user pressed «Нет» in the UAC prompt. Not a failure — nothing was touched. */
export const ERROR_CANCELLED = 1223

/**
 * The consent prompt was never answered: declined at the protected desktop, or Windows refused to show it.
 * The rights are needed every time — the files and the service go to Program Files, where only an
 * administrator writes, and a running SenAWGHelper does not change that — so the way out is to say yes to
 * that prompt, not to fix something first.
 */
export const ELEVATION_REFUSED_MESSAGE =
  'Установка отменена: Windows спросила права администратора, а запрос отклонили. ' +
  'Повторите и подтвердите запрос — служба и файлы программы ставятся в Program Files.'

/**
 * One argument the way CommandLineToArgvW reads it back: quoted, with backslashes doubled only where
 * they sit in front of a quote (Windows paths end in backslashes and contain spaces all the time).
 */
export function quoteWinArg(arg: string): string {
  let out = '"'
  let slashes = 0
  for (const ch of arg) {
    if (ch === '\\') {
      slashes++
      continue
    }
    out += ch === '"' ? '\\'.repeat(slashes * 2 + 1) + '"' : '\\'.repeat(slashes) + ch
    slashes = 0
  }
  return out + '\\'.repeat(slashes * 2) + '"'
}

const psQuote = (s: string): string => `'${s.replaceAll("'", "''")}'`

/** Written by the trap below before its message: the one part of stderr a console encoding cannot garble. */
export const ELEVATION_FAILED_MARK = 'SENAWG-ELEVATION-FAILED'

/**
 * The PowerShell that runs `exe` behind the UAC prompt and comes back with its exit code. Start-Process
 * -Verb RunAs is how an unelevated process asks for a consent prompt; -Wait is what lets us know when it
 * ended. Declining the prompt is reported as ERROR_CANCELLED where the exception says so, and otherwise as
 * 1 with its text on stderr, marked so the side that reads it knows the prompt was never answered.
 *
 * `words` names a file the failure text also goes to, in UTF-8: a redirected stderr arrives in the console's
 * own code page and a Russian message comes back unreadable, while a file the script writes itself does not.
 */
export function elevationScript(exe: string, args: readonly string[], words?: string): string {
  const argumentList = args.map(quoteWinArg).join(' ')
  return [
    // A redirected stderr is written in the console's code page, which on a Russian Windows is not UTF-8:
    // without this the words reach us as «?», while the log is the only place they are read from.
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    "$ErrorActionPreference = 'Stop'",
    'try {',
    `  $p = Start-Process -FilePath ${psQuote(exe)} -ArgumentList ${psQuote(argumentList)} -Verb RunAs -PassThru -Wait -WindowStyle Hidden`,
    '  exit $p.ExitCode',
    '} catch {',
    `  if ($_.Exception.NativeErrorCode -eq ${ERROR_CANCELLED}) { exit ${ERROR_CANCELLED} }`,
    ...(words
      ? [`  try { $_.Exception.Message | Out-File -FilePath ${psQuote(words)} -Encoding utf8 } catch { }`]
      : []),
    `  [Console]::Error.WriteLine(${psQuote(`${ELEVATION_FAILED_MARK} `)} + $_.Exception.Message)`,
    '  exit 1',
    '}'
  ].join('\n')
}

const XML_ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }

/** CLIXML's escapes: `_x000D_` for a carriage return, `&#10;` for a line feed, `&lt;` for a bracket. */
function decodeXml(text: string): string {
  return text
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#x([0-9A-Fa-f]+);/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCharCode(Number(dec)))
    .replace(/&(lt|gt|amp|quot|apos);/g, (_m, name: string) => XML_ENTITIES[name])
}

/** PowerShell's error records, in the serialisation it writes when its error stream is not a console. */
const CLIXML_ERROR = /<S S="Error">([\s\S]*?)<\/S>/g
const CLIXML = /#< CLIXML|<Objs[\s>]/

/** The first line of an error record: the message itself; the location hints below it are for a terminal. */
const firstLine = (text: string): string =>
  text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? ''

/**
 * What PowerShell said, read back as text. Its stderr is not always plain words: with the stream redirected it
 * is a CLIXML document, progress records included, and the message sits in `<S S="Error">` — escaped, and with
 * the console's own encoding in between. Progress records alone carry no words of ours and give ''.
 */
export function plainPowerShellText(stderr: string): string {
  const raw = stderr.trim()
  if (!raw) return ''
  const records = [...raw.matchAll(CLIXML_ERROR)].map((m) => firstLine(decodeXml(m[1]))).filter(Boolean)
  if (records.length) return records.join(' ')
  if (CLIXML.test(raw)) return ''
  return raw
    .split(/\r\n?|\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .join(' ')
}

/** A prompt that was declined or never shown, in the words of any locale the exception may come in. */
const ELEVATION_REFUSED =
  /SENAWG-ELEVATION-FAILED|\b1223\b|800704c7|cancel+ed by the user|operation (?:has been|was) cancel+ed|отмен[её]н|отклон[её]н/i

/**
 * The elevated step ended without the helper ever reporting a step of its own: `code` is what PowerShell
 * exited with, `stderr` what it left there, and `words` the same message read back from the file the script
 * writes it to (the stream's code page may have mangled the Cyrillic, the file's UTF-8 cannot). A prompt that
 * was declined is PRM-02 and says how to get out of it; anything else is PRM-04, because all we know is that
 * the rights were not granted — guessing «права администратора» for a missing file would be a lie. `detail`
 * is what only the diagnostic log sees, and `raw` stays untouched.
 */
export function readElevationFailure(code: number, stderr: string, words?: string): { message: string; detail: string; raw: string } {
  const raw = stderr.trim()
  const said = (words ?? '').trim()
  const text = said || plainPowerShellText(raw)
  const refused = code === ERROR_CANCELLED || ELEVATION_REFUSED.test(raw) || ELEVATION_REFUSED.test(text)
  return {
    message: refused ? codedMessage('PRM-02', { action: 'переустановить SenAWG' }) : codedMessage('PRM-04'),
    detail: refused ? ELEVATION_REFUSED_MESSAGE : text || `Установщик завершился с кодом ${code}.`,
    raw
  }
}

export interface ElevatedResult {
  code: number
  stderr: string
  /** The failure text the script wrote to a file, in UTF-8 — unreadable stream or not, this one is not. */
  words?: string
}

/** UTF-8 from `Out-File`, with the byte-order mark PowerShell 5 puts in front of it. */
function readWords(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8').replace(/^\uFEFF/, '').trim() || undefined
  } catch {
    return undefined
  }
}

/** Letters, digits and punctuation in either alphabet: what a sentence is made of, mojibake is not. */
const PLAUSIBLE = /[\p{Script=Cyrillic}\p{Script=Latin}\p{Nd}\s.,:;!?()[\]{}<>«»"'/\\|@#$%^&*+=~`_-]/u

function plausibleShare(text: string): number {
  const chars = [...text]
  if (!chars.length) return 0
  return chars.filter((ch) => PLAUSIBLE.test(ch)).length / chars.length
}

/** Decodes a single-byte code page through ICU; a build without it simply offers no candidate. */
function tryDecode(bytes: Buffer, label: string): string | null {
  try {
    return new TextDecoder(label).decode(bytes)
  } catch {
    return null
  }
}

/**
 * PowerShell's stderr as text. The script asks for UTF-8, but a build that ignored it still writes in the
 * console's own code page — CP866 on a Russian Windows, CP1251 behind `chcp 1251` — and reading those bytes as
 * UTF-8 turned every word into «?». So: UTF-8 when it decodes cleanly, otherwise the code pages a Russian
 * console uses, and the one that reads as a sentence wins (CP866 when both do — it is the default).
 */
export function decodeStderr(bytes: Buffer): string {
  if (!bytes.length) return ''
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le')
  const utf8 = (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes).toString('utf8')
  if (!utf8.includes('\uFFFD')) return utf8
  const candidates = [tryDecode(bytes, 'ibm866'), tryDecode(bytes, 'windows-1251')].filter((t): t is string => t !== null)
  let best = candidates[0] ?? utf8
  let bestScore = plausibleShare(best)
  for (const candidate of candidates.slice(1)) {
    const score = plausibleShare(candidate)
    if (score > bestScore) {
      best = candidate
      bestScore = score
    }
  }
  return best
}

/** Runs exe with administrator rights; resolves with its exit code once it has finished. */
export function runElevated(exe: string, args: readonly string[]): Promise<ElevatedResult> {
  const words = join(tmpdir(), `senawg-elevation-${randomBytes(6).toString('hex')}.txt`)
  const encoded = Buffer.from(elevationScript(exe, args, words), 'utf16le').toString('base64')
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, encoding: 'buffer' },
      (err, _stdout, stderr: Buffer) => {
        const said = readWords(words)
        rmSync(words, { force: true })
        const text = decodeStderr(stderr).trim()
        if (!err) return resolve({ code: 0, stderr: '', words: said })
        const code = typeof err.code === 'number' ? err.code : 1
        resolve({ code, stderr: text, words: said })
      }
    )
  })
}
