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

const { registerSetupIpc, installFailureCode, removalFailureCode, installFailure, removalFailure } = await import('../src/main/setup')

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

describe('the helper’s failing step on the install screen', () => {
  it('is INS-04 for the file copy, with the folder the helper really copies into', () => {
    const failed = installFailure({ step: 0, message: 'не удалось скопировать файлы программы в C:\\Program Files\\SenAWG: доступ запрещён' }, 'C:\\Program Files')
    expect(failed.message).toBe('INS-04: Не удалось скопировать файлы SenAWG в C:\\Program Files\\SenAWG — изменения отменены')
    expect(installFailureCode(0, 'что угодно')).toBe('INS-04')
  })

  it('is INS-05 for the service, INS-14 only where the plist or launchctl is named', () => {
    expect(installFailureCode(1, 'не удалось установить службу SenAWG: Access is denied.')).toBe('INS-05')
    expect(installFailureCode(1, 'launchd не принял службу SenAWG (Bootstrap failed: 5)')).toBe('INS-14')
    expect(installFailureCode(1, 'не удалось записать /Library/LaunchDaemons/com.senawg.helper.plist: permission denied')).toBe('INS-14')
  })

  it('is INS-12 for the removal’s service step', () => {
    expect(removalFailureCode(1)).toBe('INS-12')
    expect(removalFailure({ step: 1, message: 'служба не останавливается' }).message).toBe(
      'INS-12: Не удалось удалить службу SenAWG — перезагрузите компьютер и повторите удаление'
    )
  })

  it('leaves a step with no code of its own alone, words and all', () => {
    expect(installFailureCode(2, 'установленный awg-helper не запускается: exit status 1')).toBeNull()
    const failure = { step: 2, message: 'установленный awg-helper не запускается: exit status 1' }
    expect(installFailure(failure, '/opt')).toEqual(failure)
    expect(removalFailureCode(0)).toBeNull()
    expect(removalFailure({ step: 2, message: 'файлы заняты' })).toEqual({ step: 2, message: 'файлы заняты' })
  })
})
