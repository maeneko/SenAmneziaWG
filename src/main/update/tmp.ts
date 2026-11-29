import { readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** The folder `restartInto` makes to talk to the installer (update/index.ts) — always under the temp directory. */
export const HANDOFF_PREFIX = 'senawg-update-'

/**
 * How long a folder may sit there before it is taken for a leftover. The application waits for the
 * installer's word for five minutes at most (update/handoff.ts: `HANDOFF_TIMEOUT_MS`), so anything this
 * old belongs to an update that ended long ago — whether it took, was called off, or broke.
 */
export const HANDOFF_STALE_MS = 60 * 60_000

/**
 * Removes the folders past updates left behind. The one an update is using right now is seconds old and
 * stays; a folder still being read at this age cannot be — nothing holds it for an hour.
 */
export async function sweepHandoffDirs(
  { now = Date.now(), maxAgeMs = HANDOFF_STALE_MS, base = tmpdir() }: { now?: number; maxAgeMs?: number; base?: string } = {}
): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(base)
  } catch {
    return []
  }
  const gone: string[] = []
  for (const name of names) {
    if (!name.startsWith(HANDOFF_PREFIX)) continue
    const dir = join(base, name)
    try {
      const info = await stat(dir)
      if (!info.isDirectory() || now - info.mtimeMs < maxAgeMs) continue
      await rm(dir, { recursive: true, force: true })
      gone.push(dir)
    } catch {
      /* already gone, or in use by something that is not ours */
    }
  }
  return gone
}
