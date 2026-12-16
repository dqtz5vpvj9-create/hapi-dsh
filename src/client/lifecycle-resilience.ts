/**
 * Mobile & Web Application Lifecycle + Weak-Network Resilience ("WeChat-grade"
 * silent foreground wakeup, transient disconnect grace window, and runtime
 * state-drift anomaly sentinel).
 */
import { useEffect, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { recordStateDrift, type DiagnosticIdentity } from './diagnostics/index.ts'

const DEFAULT_RECONNECT_GRACE_MS = 15_000
const EXPLICIT_MODEL_STORAGE_KEY = 'hapi-dsh:explicit-models:v1'

export function silentReconnectGraceMs(): number {
  const override = Reflect.get(globalThis, '__hapiReconnectGraceMs')
  if (typeof override === 'number' && Number.isFinite(override) && override >= 0) {
    return override
  }
  // Keep synchronous unit-test mocks deterministic unless they opt into real-time grace.
  if (Boolean(Reflect.get(globalThis, '__vitest_worker__'))) {
    return 0
  }
  return DEFAULT_RECONNECT_GRACE_MS
}

/**
 * Suppresses transient offline/reconnecting banners during normal app/tab
 * background-to-foreground switches and brief cellular/Wi-Fi handoffs.
 * Surfaces offline status only if disconnection persists past the grace window.
 */
export function useDebouncedOffline(rawOffline: boolean): boolean {
  const graceMs = silentReconnectGraceMs()
  const [debounced, setDebounced] = useState(() => (graceMs <= 0 ? rawOffline : false))

  useEffect(() => {
    if (graceMs <= 0) {
      setDebounced(rawOffline)
      return
    }
    if (!rawOffline) {
      setDebounced(false)
      return
    }
    // If browser is currently hidden in background, never arm a visible error banner yet.
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      setDebounced(false)
      return
    }
    const timer = setTimeout(() => {
      setDebounced(true)
    }, graceMs)
    return () => { clearTimeout(timer) }
  }, [rawOffline, graceMs])

  return graceMs <= 0 ? rawOffline : (rawOffline && debounced)
}

/**
 * Wraps `ctx.connection` so that:
 * 1. Foreground resume (`visibilitychange` -> visible, `pageshow`, `focus`, `online`)
 *    triggers immediate zero-delay `connection.reconnect()` instead of waiting
 *    out stale 2s-10s exponential backoff timers;
 * 2. Transient `connecting`/`disconnected` states shorter than `graceMs` stay
 *    `'connected'` to shell chrome (preventing bottom-left "重新连接中" / "连接成功"
 *    pill flicker on every mobile app switch).
 */
export function installConnectionLifecycleGuard(
  ctx: Context,
  onForegroundWake?: () => void,
): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}
  const connection = ((typeof ctx.get === 'function' ? ctx.get('connection') : undefined)
    ?? (ctx as unknown as { connection?: ConnectionHandle }).connection) as ConnectionHandle | undefined
  if (!connection?.state) return () => {}

  const rawState = connection.state
  let graceMs = silentReconnectGraceMs()
  let effective: ReturnType<typeof rawState.getSnapshot> = 'connected'
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  let hiddenAt: number | undefined = document.visibilityState === 'hidden' ? Date.now() : undefined
  const listeners = new Set<() => void>()

  const notify = (): void => {
    for (const listener of listeners) {
      try { listener() } catch { /* isolate subscriber errors */ }
    }
  }

  const syncFromRaw = (): void => {
    graceMs = silentReconnectGraceMs()
    const raw = rawState.getSnapshot()
    if (graceMs <= 0) {
      if (graceTimer !== undefined) { clearTimeout(graceTimer); graceTimer = undefined }
      if (effective !== raw) { effective = raw; notify() }
      return
    }
    if (raw === 'connected') {
      if (graceTimer !== undefined) { clearTimeout(graceTimer); graceTimer = undefined }
      if (effective !== 'connected') { effective = 'connected'; notify() }
      return
    }
    // Raw is 'connecting' or 'disconnected'. Hold 'connected' during silent grace window!
    if (document.visibilityState === 'hidden') return
    if (effective !== 'connected') {
      if (effective !== raw) { effective = raw; notify() }
      return
    }
    if (graceTimer === undefined) {
      graceTimer = setTimeout(() => {
        graceTimer = undefined
        const latest = rawState.getSnapshot()
        if (latest !== 'connected' && effective !== latest) {
          effective = latest
          notify()
        }
      }, graceMs)
    }
  }

  const stopRaw = rawState.subscribe(syncFromRaw)
  // Initialize: if startup is already connected or within grace, start clean.
  syncFromRaw()

  // Patch connection.state in-place if configurable so upstream shell slots (SettingsRoot)
  // read the lifecycle-stabilized state without flashing "重新连接中" on tab switches.
  let restoredState = false
  const stabilizedStore = {
    getSnapshot: () => (silentReconnectGraceMs() <= 0 ? rawState.getSnapshot() : effective),
    subscribe: (listener: () => void) => {
      if (silentReconnectGraceMs() <= 0) return rawState.subscribe(listener)
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  try {
    Object.defineProperty(connection, 'state', {
      value: stabilizedStore,
      configurable: true,
      writable: true,
    })
    restoredState = true
  } catch {
    // Non-configurable handle in synthetic test doubles; individual hooks still debounce.
  }

  let lastWakeAt = 0
  const wakeNow = (forceRefresh = false): void => {
    if (document.visibilityState === 'hidden') return
    const now = Date.now()
    const wasHiddenMs = hiddenAt !== undefined ? now - hiddenAt : 0
    hiddenAt = undefined
    if (rawState.getSnapshot() !== 'connected') {
      try { connection.reconnect() } catch { /* best-effort immediate wake */ }
    }
    if ((forceRefresh || wasHiddenMs >= 1_500 || rawState.getSnapshot() !== 'connected') && now - lastWakeAt >= 800) {
      lastWakeAt = now
      onForegroundWake?.()
    }
    syncFromRaw()
  }

  const onVisibility = (): void => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now()
      if (graceTimer !== undefined) { clearTimeout(graceTimer); graceTimer = undefined }
    } else {
      wakeNow(false)
    }
  }
  const onPageShow = (): void => wakeNow(true)
  const onOnline = (): void => wakeNow(true)
  const onFocus = (): void => {
    if (rawState.getSnapshot() !== 'connected') wakeNow(false)
  }

  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('pageshow', onPageShow)
  window.addEventListener('online', onOnline)
  window.addEventListener('focus', onFocus)

  return () => {
    if (graceTimer !== undefined) clearTimeout(graceTimer)
    stopRaw()
    document.removeEventListener('visibilitychange', onVisibility)
    window.removeEventListener('pageshow', onPageShow)
    window.removeEventListener('online', onOnline)
    window.removeEventListener('focus', onFocus)
    if (restoredState) {
      try {
        Object.defineProperty(connection, 'state', { value: rawState, configurable: true, writable: true })
      } catch { /* ignore */ }
    }
  }
}

// ─── Client-Side Abnormal State-Drift Sentinel (#131) ───────────────────────

interface ExplicitModelRecord {
  model: string
  effort?: string | undefined
  updatedAt: number
}

const explicitModelsMemory = new Map<string, ExplicitModelRecord>()
let storageLoaded = false

function ensureExplicitModelsLoaded(): void {
  if (storageLoaded) return
  storageLoaded = true
  try {
    const raw = sessionStorage.getItem(EXPLICIT_MODEL_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Record<string, ExplicitModelRecord>
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v.model === 'string') explicitModelsMemory.set(k, v)
    }
  } catch { /* sessionStorage optional */ }
}

function persistExplicitModels(): void {
  try {
    const obj: Record<string, ExplicitModelRecord> = {}
    for (const [k, v] of explicitModelsMemory) obj[k] = v
    sessionStorage.setItem(EXPLICIT_MODEL_STORAGE_KEY, JSON.stringify(obj))
  } catch { /* sessionStorage optional */ }
}

export function recordExplicitModelIntent(sessionKey: string, model: string, effort?: string): void {
  if (!sessionKey || !model || model === 'host-settings') return
  ensureExplicitModelsLoaded()
  explicitModelsMemory.set(sessionKey, { model, ...(effort ? { effort } : {}), updatedAt: Date.now() })
  persistExplicitModels()
}

export function verifyObservedModelAgainstIntent(
  sessionKey: string,
  observedModel: string | undefined,
  pendingUserChange: boolean,
  identity?: DiagnosticIdentity,
): void {
  if (!sessionKey || !observedModel || observedModel === 'host-settings' || pendingUserChange) return
  ensureExplicitModelsLoaded()
  const expected = explicitModelsMemory.get(sessionKey)
  if (!expected) return
  if (expected.model !== observedModel) {
    recordStateDrift(
      sessionKey,
      'modelSelection',
      expected.model,
      observedModel,
      identity,
    )
  }
}
