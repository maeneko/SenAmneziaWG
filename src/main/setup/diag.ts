import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * An installer started by hand over a running application leaves nothing in the application's journal when the
 * handoff never gets that far: the installer simply exits with the lock it could not take, and a running copy of
 * an older version never hears the payload. Nothing on screen, nothing to ask the person for.
 *
 * So both sides write the few lines that tell them apart — mode, the lock and its payload, who received it and
 * what came back — into one file every process can append to. `%TEMP%\senawg-setup.log` on Windows,
 * `$TMPDIR/senawg-setup.log` elsewhere. A diagnostic, not a journal: a line that cannot be written must never
 * break the install.
 */
export const SETUP_LOG = join(tmpdir(), 'senawg-setup.log')

export function setupLog(line: string): void {
  try {
    appendFileSync(SETUP_LOG, `${new Date().toISOString()} [${process.pid}] ${line}\n`, 'utf8')
  } catch {
    // See above: losing a diagnostic line is always better than losing the install.
  }
}
