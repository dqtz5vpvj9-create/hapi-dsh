/** One unchanged official store engine and persistence namespace per Client graph. */
type OfficialStore = typeof import('@deepseek-ai/dsh-client-store')

// Embedded by scripts/build.mjs from the pinned npm source and dependencies.
// The module is evaluated per graph, so its localStorage closure is not shared
// with the primary Web application or another pane.
declare const __HAPI_DSH_OFFICIAL_STORE_SOURCE__: string

export const GRAPH_STORE_MODULE = '@deepseek-ai/dsh-client-store'

export function sweepOrphanedPaneLocalStorage(storage: Storage): void {
    try {
        const retained: { old: string; next: string }[] = []
        for (let i = storage.length - 1; i >= 0; i--) {
            const key = storage.key(i)
            if (!key) continue
            const match = /^hapi-dsh:host:(.+?):pane:([^:]+):(.*)$/s.exec(key)
            if (!match) continue
            if (match[2] === 'shared' || match[2] === 'catalog') {
                retained.push({ old: key, next: `hapi-dsh:host:${encodeURIComponent(match[1]!)}:${match[2]}:${match[3]}` })
            } else storage.removeItem(key)
        }
        for (const { old, next } of retained) {
            const value = storage.getItem(old)
            if (value !== null && storage.getItem(next) === null) storage.setItem(next, value)
            storage.removeItem(old)
        }
    } catch { /* Storage access can be revoked. */ }
}

interface GraphStorage extends Storage {
    readonly hhpiStoragePartition: string
    checkpoint(): void
    setDurableItem(key: string, value: string): void
    sweepPaneStorage(): void
}

export function graphStorage(storage: Storage | undefined, hostId: string, scope: string): GraphStorage {
    const persistent = scope === 'shared' || scope === 'catalog' ? storage : undefined
    const prefix = `hapi-dsh:host:${encodeURIComponent(hostId)}:${scope}:`
    const writes = new Map<string, string | null>()
    const fallback = new Map<string, string | null>()
    const keys = () => {
        const names = new Set<string>()
        try {
            for (let i = 0; persistent && i < persistent.length; i++) {
                const key = persistent.key(i)
                if (key?.startsWith(prefix)) names.add(key.slice(prefix.length))
            }
        } catch { /* Use the memory overlay. */ }
        for (const [key, value] of fallback) if (value === null) names.delete(key); else names.add(key)
        return [...names]
    }
    return {
        hhpiStoragePartition: prefix,
        sweepPaneStorage() { if (storage) sweepOrphanedPaneLocalStorage(storage) },
        setDurableItem(key, value) {
            if (!persistent) throw new Error('This pane has no persistent browser storage.')
            persistent.setItem(prefix + key, value)
            fallback.delete(key)
        },
        getItem(key) {
            if (fallback.has(key)) return fallback.get(key)!
            try { return persistent?.getItem(prefix + key) ?? null } catch { return null }
        },
        setItem(key, value) {
            if (persistent) writes.set(key, value)
            if (persistent) try { persistent.setItem(prefix + key, value); fallback.delete(key); return } catch {}
            fallback.set(key, value)
        },
        removeItem(key) {
            if (persistent) writes.set(key, null)
            try { persistent?.removeItem(prefix + key); fallback.delete(key) } catch { fallback.set(key, null) }
        },
        clear() { for (const key of keys()) this.removeItem(key) },
        key: index => keys()[index] ?? null,
        get length() { return keys().length },
        checkpoint() {
            for (const [key, expected] of writes) {
                if (persistent?.getItem(prefix + key) !== expected)
                    throw new Error('A plugin draft or preference did not reach browser storage.')
            }
        },
    }
}

export function createGraphStore(storage: Storage, source = __HAPI_DSH_OFFICIAL_STORE_SOURCE__): OfficialStore {
    const load = new Function('localStorage', `${source}\nreturn __HAPI_DSH_OFFICIAL_STORE__;\n//# sourceURL=hapi-dsh-official-store.js`)
    return load(storage) as OfficialStore
}
