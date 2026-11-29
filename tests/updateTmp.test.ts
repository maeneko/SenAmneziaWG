import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HANDOFF_PREFIX, sweepHandoffDirs } from '../src/main/update/tmp'

const made: string[] = []

async function base(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senawg-sweep-test-'))
  made.push(dir)
  return dir
}

/** A folder as `restartInto` left it: one marker file, an age of its own. */
async function leftover(root: string, name: string, ageMs: number): Promise<string> {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'shown'), '')
  const when = new Date(Date.now() - ageMs)
  await utimes(dir, when, when)
  return dir
}

afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('sweepHandoffDirs', () => {
  it('removes folders of updates that ended an hour ago and keeps the rest', async () => {
    const root = await base()
    const old = await leftover(root, `${HANDOFF_PREFIX}old`, 2 * 60 * 60_000)
    const fresh = await leftover(root, `${HANDOFF_PREFIX}fresh`, 5_000)
    const foreign = await leftover(root, 'senawg-other', 2 * 60 * 60_000)

    const gone = await sweepHandoffDirs({ base: root })

    expect(gone).toEqual([old])
    expect((await readdir(root)).sort()).toEqual(['senawg-other', `${HANDOFF_PREFIX}fresh`])
    expect(fresh).toBeTruthy()
    expect(foreign).toBeTruthy()
  })

  it('takes a file named like a folder for nothing and does not touch it', async () => {
    const root = await base()
    const file = join(root, `${HANDOFF_PREFIX}file`)
    await writeFile(file, 'not a folder')

    const gone = await sweepHandoffDirs({ base: root, maxAgeMs: 0 })

    expect(gone).toEqual([])
    expect(await readdir(root)).toEqual([`${HANDOFF_PREFIX}file`])
  })

  it('says nothing about a directory it cannot read', async () => {
    expect(await sweepHandoffDirs({ base: join(tmpdir(), 'senawg-sweep-none-', String(Date.now())) })).toEqual([])
  })
})
