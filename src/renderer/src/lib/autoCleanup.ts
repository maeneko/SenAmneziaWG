export type CleanupPhase = { status: 'idle' } | { status: 'running' } | { status: 'error'; message: string }

/** Electron wraps main-process errors as "Error invoking remote method 'x': Error: message". */
const errorText = (err: unknown): string => {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')
}

/**
 * «Восстановить сеть» for leftovers of a dead session: one attempt per launch, made by the window itself.
 * The manager's answer (the pushed state) hides the notice when the network is back; an error stays on the
 * notice, with the words the attempt failed with.
 */
export class AutoCleanup {
  private attempt: Promise<CleanupPhase> | null = null
  private current: CleanupPhase = { status: 'idle' }

  constructor(private readonly cleanup: () => Promise<unknown>) {}

  /** What the notice says now: the attempt in progress, its failure, or nothing of its own. */
  phase(): CleanupPhase {
    return this.current
  }

  /** Whether this launch has already made its attempt — successful or not, it is not repeated. */
  attempted(): boolean {
    return this.attempt !== null
  }

  /** Starts the one attempt; later calls return the same promise and touch nothing. */
  start(): Promise<CleanupPhase> {
    if (this.attempt) return this.attempt
    this.current = { status: 'running' }
    this.attempt = this.cleanup().then(
      () => (this.current = { status: 'idle' }),
      (err: unknown) => (this.current = { status: 'error', message: errorText(err) })
    )
    return this.attempt
  }

  /**
   * «Восстановить сеть» by hand: the automatic attempt is forgotten, so the button works after it failed and
   * may be pressed again later. An attempt already under way is not started twice.
   */
  retry(): Promise<CleanupPhase> {
    if (this.current.status === 'running') return this.attempt ?? Promise.resolve(this.current)
    this.attempt = null
    return this.start()
  }
}
