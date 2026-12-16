import { act, render, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { diagnosticsCore } from '../../src/client/diagnostics/index.ts'
import { PaneOpenError } from '../../src/client/pane-open-error.tsx'
import { recoverableSourceRead } from '../../src/client/remote-read-recovery.ts'
import {
  installConnectionLifecycleGuard,
  recordExplicitModelIntent,
  useDebouncedOffline,
  verifyObservedModelAgainstIntent,
} from '../../src/client/lifecycle-resilience.ts'

describe('lifecycle resilience & state-drift detector', () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, '__hapiReconnectGraceMs')
    vi.useRealTimers()
  })

  it('suppresses transient offline banners during background/foreground switch and wakes connection immediately', () => {
    vi.useFakeTimers()
    Reflect.set(globalThis, '__hapiReconnectGraceMs', 5_000)

    let rawState: 'connected' | 'connecting' | 'disconnected' = 'connected'
    const subs = new Set<() => void>()
    const setRaw = (next: typeof rawState) => {
      rawState = next
      for (const fn of subs) fn()
    }
    const reconnect = vi.fn(() => {
      setRaw('connected')
    })
    const connection = {
      state: {
        getSnapshot: () => rawState,
        subscribe: (fn: () => void) => { subs.add(fn); return () => { subs.delete(fn) } },
      },
      reconnect,
    }
    const wake = vi.fn()
    const dispose = installConnectionLifecycleGuard({ connection } as never, wake)

    try {
      // Simulate transient socket loss while switching back from background (< 5s)
      setRaw('connecting')
      expect(connection.state.getSnapshot()).toBe('connected')

      const { result, rerender } = renderHook(({ offline }) => useDebouncedOffline(offline), {
        initialProps: { offline: true },
      })
      // Within 5s grace window, no "会话来源已断开连接" or "重新连接中" banner flashes!
      expect(result.current).toBe(false)

      // Foreground resume triggers immediate zero-delay reconnect
      act(() => {
        window.dispatchEvent(new Event('pageshow'))
      })
      expect(reconnect).toHaveBeenCalledTimes(1)
      expect(wake).toHaveBeenCalledTimes(1)
      expect(connection.state.getSnapshot()).toBe('connected')

      rerender({ offline: false })
      act(() => { vi.advanceTimersByTime(6_000) })
      expect(result.current).toBe(false)

      // Genuine prolonged outage (> 5s) still surfaces accurately
      setRaw('disconnected')
      rerender({ offline: true })
      act(() => { vi.advanceTimersByTime(5_100) })
      expect(result.current).toBe(true)
      expect(connection.state.getSnapshot()).toBe('disconnected')
    } finally {
      dispose()
    }
  })

  it('detects unauthorized modelSelection drift (e.g. reverting to gemini-4-neon) in diagnostics', () => {
    const core = diagnosticsCore()
    const beforeLen = core.getSnapshot().entries.length
    recordExplicitModelIntent('hhpi:atlas:chris-antigravity:antigravity:24e03945', 'gemini-4-carbon', 'high')

    // Matching observation produces zero drift alerts
    verifyObservedModelAgainstIntent('hhpi:atlas:chris-antigravity:antigravity:24e03945', 'gemini-4-carbon', false)
    expect(core.getSnapshot().entries.slice(beforeLen).filter(e => e.event === 'state.drift')).toHaveLength(0)

    // Unexpected silent revert to gemini-4-neon is caught immediately!
    verifyObservedModelAgainstIntent('hhpi:atlas:chris-antigravity:antigravity:24e03945', 'gemini-4-neon', false, {
      sessionId: 'hhpi:atlas:chris-antigravity:antigravity:24e03945',
      engine: 'antigravity',
    })
    const drifts = core.getSnapshot().entries.slice(beforeLen).filter(e => e.event === 'state.drift')
    expect(drifts).toHaveLength(1)
    expect(drifts[0]).toMatchObject({
      event: 'state.drift',
      target: 'modelSelection',
      message: 'gemini-4-carbon -> gemini-4-neon',
    })
  })

  it('treats federated hhpi/read HTTP 503 as recoverable and auto-heals PaneOpenError on wakeup/timer', () => {
    vi.useFakeTimers()
    const raw503 = new Error('client api: hhpi/read failed: transport failure for /api/hhpi/read: HTTP 503')
    expect(recoverableSourceRead(raw503)).toBe(true)

    const retry = vi.fn()
    const view = render(
      <PaneOpenError
        lease={{
          hostId: 'eb3551ef-b3fc-4e70-8182-842b10b6e396',
          sessionId: 'hhpi:eb3551ef-b3fc-4e70-8182-842b10b6e396:win-native:codex:01a1f1c6',
          status: 'failed',
          reason: 'binding-failed',
          causeMessage: raw503.message,
          detail: `host=eb3551ef · error=${raw503.message}`,
          retryable: true,
        }}
        language="zh-CN"
        t={key => key}
        retry={retry}
      />,
    )
    expect(view.container.textContent).toContain('正在等待连接恢复')
    expect(view.container.textContent).not.toContain('openFailed')

    // Foreground wakeup triggers immediate auto-retry without clicking Retry
    act(() => {
      window.dispatchEvent(new Event('pageshow'))
    })
    expect(retry).toHaveBeenCalledTimes(1)

    // Background backoff timer also auto-retries when connection stays visible
    act(() => {
      vi.advanceTimersByTime(2_600)
    })
    expect(retry).toHaveBeenCalledTimes(2)
  })
})
