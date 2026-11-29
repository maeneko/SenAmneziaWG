import { readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** The folder `restartInto` makes to talk to the installer (update/index.ts) — always under the temp directory. */
export const HANDOFF_PREFIX = 'senawg-update-'

/**
 * How long an update may be under way before a folder is taken for a leftover: the application waits for the
 * installer's word for five minutes at most (update/handoff.ts: `HANDOFF_TIMEOUT_MS`), so anything this old
 * belongs to an update that ended long ago. The start-up sweep no longer uses it — nothing of ours is in
 * flight when the application opens (see sweepHandoffDirs) — but a caller that cannot vouch for that still can.
 */
export const HANDOFF_STALE_MS = 60 * 60_000

/** The same path however it was written: Windows holds folder names case-insensitively and with either slash. */
const samePath = (a: string, b: string): boolean => {
  const left = resolve(a)
  const right = resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/**
 * Removes the folders past updates left behind. At start-up there is nothing of ours in flight — the update
 * that ran is over either way — so every folder goes: one per update was left behind, and the temp directory
 * should not collect them.
 *
 * `keep` is the folder the starting process itself talks through (`--handoff=` in its argv): a seamless setup
 * writes its markers there, so deleting it would break the handshake with the application it replaces. Only
 * directories are ever touched, and only ones named `senawg-update-*`. `maxAgeMs` is for a caller that may
 * find a live folder instead: 0, the default, takes every one of them.
 */
export async function sweepHandoffDirs(
  { now = Date.now(), maxAgeMs = 0, base = tmpdir(), keep = null }: { now?: number; maxAgeMs?: number; base?: string; keep?: string | null } = {}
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
    if (keep !== null && samePath(dir, keep)) continue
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
