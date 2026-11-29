import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC, type SetupInfo } from '../src/shared/types'
import type { SetupHost } from '../src/main/setup'

const { ipc } = vi.hoisted(() => ({ ipc: { listeners: new Map<string, (...args: never[]) => unknown>() } }))

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getVersion: () => '0.9.3',
    getPath: () => '/tmp',
    quit: vi.fn(),
    releaseSingleInstanceLock: vi.fn(),
    relaunch: vi.fn()
  },
  ipcMain: {
    on: (channel: string, listener: (...args: never[]) => unknown) => ipc.listeners.set(channel, listener),
    handle: (channel: string, listener: (...args: never[]) => unknown) => ipc.listeners.set(channel, listener)
  },
  dialog: { showOpenDialog: vi.fn() },
  shell: { writeShortcutLink: vi.fn() },
  net: { fetch: vi.fn() }
}))

const { registerSetupIpc } = await import('../src/main/setup')

const info: SetupInfo = {
  mode: 'update',
  defaultPath: 'C:\\Program Files\\SenAWG',
  buildId: 'beta-0.9.3-win',
  auto: true,
  seamless: true,
  version: '0.9.3'
}

/**
 * A host that records what the screen asked of it. The seamless update's handover — the installed copy
 * started and this process quitting — is what main/index.ts does in `showApp`, and this is the only way
 * there: the screen asks for it once the install has finished. Nothing short of that reaches it.
 */
function host(): { host: SetupHost; calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    host: {
      info,
      window: () => null,
      prepareApp: async () => void calls.push('prepareApp'),
      showApp: () => void calls.push('showApp'),
      seamless: {
        waitPid: 9248,
        staged: () => void calls.push('staged'),
        reveal: () => void calls.push('reveal'),
        aborted: (why) => void calls.push(`aborted:${why.kind}`)
      }
    }
  }
}

/** The screen's «the install is done, take the window» — the one thing that leads to the handover. */
const entered = (): void => (ipc.listeners.get(IPC.setupEntered) as () => void)()

const install = (): Promise<{ ok: boolean; cancelled: boolean }> =>
  (ipc.listeners.get(IPC.setupInstall) as (_e: unknown, path: string) => Promise<{ ok: boolean; cancelled: boolean }>)(null, 'C:\\Program Files\\SenAWG')

describe('the seamless update where the install ends', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    ipc.listeners.clear()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  it('does not hand over when the prompt was declined', async () => {
    vi.stubEnv('AWG_SETUP_SIMULATE', 'cancel')
    const h = host()
    registerSetupIpc(h.host)

    const done = install()
    await vi.advanceTimersByTimeAsync(5000)

    expect(await done).toEqual({ ok: false, cancelled: true })
    expect(h.calls).toEqual(['aborted:cancelled'])
  })

  it('does not hand over when the copy failed', async () => {
    vi.stubEnv('AWG_SETUP_SIMULATE', 'fail')
    const h = host()
    registerSetupIpc(h.host)

    const done = install()
    await vi.advanceTimersByTimeAsync(5000)

    expect(await done).toEqual({ ok: false, cancelled: false })
    expect(h.calls).toEqual(['aborted:failed'])
    expect(h.calls).not.toContain('staged')
    expect(h.calls).not.toContain('prepareApp')
  })

  it('stages and prepares a finished install, and only then hands over', async () => {
    vi.stubEnv('AWG_SETUP_SIMULATE', 'ok')
    const h = host()
    registerSetupIpc(h.host)

    const done = install()
    await vi.advanceTimersByTimeAsync(5000)

    expect(await done).toEqual({ ok: true })
    expect(h.calls).toEqual(['staged', 'prepareApp'])
    expect(h.calls).not.toContain('showApp')

    entered()
    await vi.advanceTimersByTimeAsync(1)
    expect(h.calls.at(-1)).toBe('showApp')
  })
})
