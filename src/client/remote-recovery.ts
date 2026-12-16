/** Coalesces the same recovery target while always advancing to its replacement. */
export class RemoteRecovery {
  private target = ''
  private perform: ((current: () => boolean) => Promise<void>) | undefined
  private running: Promise<void> | undefined
  get pending(): Promise<void> | undefined { return this.running }
  request(target: string, perform: (current: () => boolean) => Promise<void>): Promise<void> {
    this.target = target
    this.perform = perform
    if (this.running) return this.running
    let resolveWork!: () => void, rejectWork!: (error: unknown) => void
    const work = new Promise<void>((resolve, reject) => { resolveWork = resolve; rejectWork = reject })
    this.running = work
    void (async () => {
      try {
        for (;;) {
          const requested = this.target
          const run = this.perform!
          try { await run(() => requested === this.target) }
          catch (error) { if (requested === this.target) throw error }
          if (requested === this.target) return
        }
      } finally {
        // Clear synchronously before resolving. A later microtask must never
        // join an already completed Promise for a different recovery target.
        this.running = undefined
        this.perform = undefined
      }
    })().then(resolveWork, rejectWork)
    return work
  }
}
