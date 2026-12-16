import { RemoteOperationLedger } from './remote-operation-ledger.ts'
/** Browser persistence is selected by the authenticated Host/account, never by a session label. */
export interface SourceStorage { storage: Storage; scope: string }
export const nativeActionStoragePrefix = (scope: string): string => `hhpi:native-actions:v1:${scope}:`
const clearListeners = new WeakMap<Storage, Set<() => void>>()
export function onSourceStorageClear(storage: Storage, listener: () => void): () => void {
  let listeners = clearListeners.get(storage)
  if (!listeners) { listeners = new Set(); clearListeners.set(storage, listeners) }
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Explicit Host revocation clears only HHPI's retained source data. */
export function clearSourceStorage(storage: Storage): void {
  for (const listener of clearListeners.get(storage) ?? []) listener()
  const retirements: Promise<unknown>[] = [RemoteOperationLedger.clearUnmirrored(storage)]
  const keys: string[] = []
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index)
    if (key?.startsWith('hhpi:reading:v1:') || key?.startsWith('hhpi:outbox:v1:') || key?.startsWith('hhpi:native-actions:v1:') || key?.startsWith('hhpi:creation:v1:') || key?.startsWith('hhpi:question-presentation:v1:')) keys.push(key)
  }
  for (const key of keys) {
    if (key.startsWith('hhpi:outbox:v1:') || key.startsWith('hhpi:native-actions:v1:') || key.startsWith('hhpi:creation:v1:')) {
      const separator = key.lastIndexOf(':')
      const prefix = key.startsWith('hhpi:outbox:v1:') ? 'hhpi:outbox:v1:' : key.startsWith('hhpi:creation:v1:') ? 'hhpi:creation:v1:' : 'hhpi:native-actions:v1:'
      const scope = key.slice(prefix.length, separator)
      let id: string
      try { id = decodeURIComponent(key.slice(separator + 1)) } catch { storage.removeItem(key); continue }
      retirements.push(new RemoteOperationLedger({ storage, scope }).transition(id, () => null, () => storage.removeItem(key)))
    }
    storage.removeItem(key)
  }
  void Promise.all(retirements).catch(() => { console.error('HHPI could not finish clearing transactional operation storage.') })
}

// Keep the authenticated ledger scope when the browser denies the localStorage getter.
const restrictedStorage: Storage = { length: 0, key: () => null, getItem: () => null, removeItem() {}, clear() {},
  setItem() { throw new DOMException('Browser storage is restricted.', 'SecurityError') } }
export function browserSourceStorage(scope?: string): SourceStorage | undefined {
  const identity: unknown = scope ?? Reflect.get(globalThis, '__HHPI_STORAGE_SCOPE__')
  if (typeof identity !== 'string' || !identity.trim()) return undefined
  try { return { storage: localStorage, scope: identity } } catch { return { storage: restrictedStorage, scope: identity } }
}

function isProtectedStorageKey(key: string): boolean {
  return key.includes('hhpi:outbox:v1:') || key.includes('hhpi:native-actions:v1:')
    || key.includes('hhpi:creation:v1:') || key.includes('composer-draft') || key.includes('draft')
}

function isOrphanedPaneStorageKey(key: string): boolean {
  if (!key.startsWith('hapi-dsh:host:') || isProtectedStorageKey(key)) return false
  const match = /^hapi-dsh:host:[^:]+:pane:([^:]+):/.exec(key)
  if (!match) return false
  const instanceId = match[1]!
  if (instanceId === 'shared' || instanceId === 'catalog') return false
  if (typeof document !== 'undefined') {
    try {
      if (document.querySelector(`[data-hapi-pane-instance="${CSS.escape(instanceId)}"]`)) return false
    } catch { /* ignore selector errors */ }
  }
  return true
}

/**
 * Persist a critical durable write (outbox message, image pointer, native action).
 * When browser localStorage hits its origin quota (typically 5 MiB across all Hosts),
 * evict strictly optional server-reconstructible reading caches (`hhpi:reading:v1:*`)
 * and orphaned closed-pane keys incrementally until the write succeeds — never touching
 * drafts, outbox entries, native actions, or workspace layout.
 */
export function writeWithOptionalCacheReclaim(storage: Storage, write: () => void): void {
  try { write(); return } catch (initialError) {
    const stores: Storage[] = [storage]
    if (typeof window !== 'undefined') {
      try {
        if (window.localStorage && window.localStorage !== storage) stores.push(window.localStorage)
      } catch { /* unavailable */ }
    }
    const candidates: Array<{ store: Storage; key: string; size: number; tier: number }> = []
    const seen = new Set<string>()
    for (let s = 0; s < stores.length; s++) {
      const store = stores[s]!
      try {
        for (let i = 0; i < store.length; i++) {
          const key = store.key(i)
          if (!key) continue
          const dedup = `${s}:${key}`
          if (seen.has(dedup)) continue
          let tier = -1
          if (key.includes('hhpi:reading:v1:') && !isProtectedStorageKey(key)) {
            tier = key.endsWith(':index') ? 1 : 0
          } else if (isOrphanedPaneStorageKey(key)) {
            tier = 2
          }
          if (tier < 0) continue
          seen.add(dedup)
          const value = store.getItem(key)
          candidates.push({ store, key, size: value ? value.length : 0, tier })
        }
      } catch { /* unreadable storage */ }
    }
    // Tier 0: optional reading bodies (largest first) -> Tier 1: reading indices -> Tier 2: orphaned closed-pane keys
    candidates.sort((a, b) => a.tier - b.tier || b.size - a.size)
    for (const item of candidates) {
      try { item.store.removeItem(item.key) } catch { /* ignore */ }
      try { write(); return } catch { /* keep reclaiming */ }
    }
    throw initialError
  }
}
