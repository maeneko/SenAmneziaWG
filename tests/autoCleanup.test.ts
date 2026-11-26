import { describe, expect, it, vi } from 'vitest'
import { AutoCleanup } from '../src/renderer/src/lib/autoCleanup'

describe('restoring the network by itself', () => {
  it('makes one attempt per launch and goes quiet when it succeeds', async () => {
    const cleanup = vi.fn(async () => undefined)
    const runner = new AutoCleanup(cleanup)
    expect(runner.attempted()).toBe(false)
    expect(runner.phase()).toEqual({ status: 'idle' })

    const attempt = runner.start()
    expect(runner.attempted()).toBe(true)
    expect(runner.phase()).toEqual({ status: 'running' })
    expect(await attempt).toEqual({ status: 'idle' })

    // The state that raised the notice may be pushed again; the attempt is not repeated.
    await runner.start()
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it('keeps the notice with the error when the attempt fails, and does not try again by itself', async () => {
    const cleanup = vi.fn(async () => {
      throw new Error("Error invoking remote method 'tunnel:cleanup': Error: TUN-18: Не удалось восстановить сеть")
    })
    const runner = new AutoCleanup(cleanup)
    expect(await runner.start()).toEqual({
      status: 'error',
      message: 'TUN-18: Не удалось восстановить сеть'
    })
    expect(await runner.start()).toMatchObject({ status: 'error' })
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it('the button works after a failed automatic attempt: the retry is a new attempt', async () => {
    const cleanup = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(undefined)
    const runner = new AutoCleanup(cleanup)
    expect(await runner.start()).toMatchObject({ status: 'error', message: 'boom' })

    const retry = runner.retry()
    expect(runner.phase()).toEqual({ status: 'running' })
    expect(await retry).toEqual({ status: 'idle' })
    expect(cleanup).toHaveBeenCalledTimes(2)
  })

  it('a retry does not start a second call while the first one is still running', async () => {
    let finish: (() => void) | undefined
    const cleanup = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const runner = new AutoCleanup(cleanup)
    const first = runner.start()
    const second = runner.retry()
    expect(cleanup).toHaveBeenCalledOnce()
    finish?.()
    await Promise.all([first, second])
    expect(cleanup).toHaveBeenCalledOnce()
  })
})
