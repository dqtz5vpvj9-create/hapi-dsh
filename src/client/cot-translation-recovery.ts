/**
 * Recovers `@deepseek-ai/dsh-experimental-client-ui-cot-translation` if its
 * initial `cotTranslation/limits` probe fails transiently during boot or
 * host restart. Upstream `mountTranslation` permanently disposes both Remote
 * and Slot on a single startup error; this bounded backoff loop re-applies the
 * module without mutating sealed upstream packages.
 */
import type { Context, Fiber } from '@deepseek-ai/cordis'

export const COT_TRANSLATION_PLUGIN = '@deepseek-ai/dsh-experimental-client-ui-cot-translation'
const REASONING_BODY_SLOT = 'conversation.chat.reasoning.body'
const OFFICIAL_FALLBACK_PRIORITY = 100
const DEFAULT_DELAYS_MS = [1000, 2000, 4000, 8000, 15_000] as const
const DEFAULT_MAX_ATTEMPTS = 12

export interface CotTranslationRecoveryOptions {
    readonly delaysMs?: readonly number[]
    readonly maxAttempts?: number
    readonly initialCheckDelayMs?: number
}

type LoaderEntryLike = {
    options?: { name?: string; disabled?: boolean | null }
    fiber?: { state?: number; uid?: number | null }
}

type ContextLike = Context & {
    loader?: { entries(): Iterable<LoaderEntryLike> }
    modules?: { import(name: string, parent: string, options: Record<string, unknown>): Promise<unknown> }
    slots?: { entries(name: string): ReadonlyArray<{ options?: { priority?: number } }> }
    get?(key: string): unknown
    on?(event: string, listener: () => void): () => void
    plugin?(plugin: unknown): Fiber
}

function getService<T>(ctx: ContextLike, name: string): T | undefined {
    if (typeof ctx.get === 'function') {
        const value = ctx.get(name) as T | undefined
        if (value !== undefined) return value
    }
    try {
        return (ctx as unknown as Record<string, unknown>)[name] as T | undefined
    } catch {
        return undefined
    }
}

function findCotEntry(ctx: ContextLike): LoaderEntryLike | undefined {
    const loader = getService<ContextLike['loader']>(ctx, 'loader')
    if (!loader || typeof loader.entries !== 'function') return undefined
    for (const entry of loader.entries()) {
        if (entry?.options?.name === COT_TRANSLATION_PLUGIN && !entry.options.disabled) {
            return entry
        }
    }
    return undefined
}

function hasActiveTranslationUi(ctx: ContextLike, entry: LoaderEntryLike, recoveryFiber: Fiber | undefined): boolean {
    if (entry.fiber?.state === 2 || recoveryFiber?.state === 2) return true
    const slots = getService<ContextLike['slots']>(ctx, 'slots')
    if (slots && typeof slots.entries === 'function') {
        const entries = slots.entries(REASONING_BODY_SLOT)
        if (entries.some(slot => (slot.options?.priority ?? 0) < OFFICIAL_FALLBACK_PRIORITY)) return true
    }
    return false
}

function isTranslationPending(ctx: ContextLike, entry: LoaderEntryLike, recoveryFiber: Fiber | undefined): boolean {
    if (entry.fiber?.state === 1 || recoveryFiber?.state === 1) return true
    if (typeof ctx.get === 'function' && ctx.get('remote.cotTranslation') !== undefined) return true
    return false
}

export function installCotTranslationRecovery(ctx: Context, options: CotTranslationRecoveryOptions = {}): () => void {
    const host = ctx as ContextLike
    const entry = findCotEntry(host)
    const modules = getService<ContextLike['modules']>(host, 'modules')
    if (!entry || !modules || typeof modules.import !== 'function' || typeof host.plugin !== 'function') {
        return () => {}
    }

    const delaysMs = options.delaysMs ?? DEFAULT_DELAYS_MS
    const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
    const initialCheckDelayMs = options.initialCheckDelayMs ?? 1000
    const lifetime = new AbortController()
    let recoveryFiber: Fiber | undefined
    let running = false
    let wakeSleep: (() => void) | undefined

    const sleep = (ms: number): Promise<void> => new Promise(resolve => {
        if (lifetime.signal.aborted) { resolve(); return }
        let settled = false
        const finish = (): void => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            lifetime.signal.removeEventListener('abort', finish)
            if (wakeSleep === finish) wakeSleep = undefined
            resolve()
        }
        const timer = setTimeout(finish, ms)
        wakeSleep = finish
        lifetime.signal.addEventListener('abort', finish, { once: true })
    })

    const ensureLoop = (initialDelayMs: number): void => {
        if (running || lifetime.signal.aborted) return
        running = true
        void (async () => {
            try {
                if (initialDelayMs > 0) await sleep(initialDelayMs)
                let attempts = 0
                while (!lifetime.signal.aborted && attempts < maxAttempts) {
                    if (hasActiveTranslationUi(host, entry, recoveryFiber)) return
                    if (isTranslationPending(host, entry, recoveryFiber)) {
                        await sleep(delaysMs[0] ?? 1000)
                        continue
                    }
                    attempts += 1
                    let fiber: Fiber | undefined
                    try {
                        const mod = await modules.import(COT_TRANSLATION_PLUGIN, '', {})
                        if (lifetime.signal.aborted || hasActiveTranslationUi(host, entry, recoveryFiber)) return
                        fiber = host.plugin!(mod)
                        recoveryFiber = fiber
                        await fiber
                        if (lifetime.signal.aborted) {
                            await fiber.dispose().catch(() => {})
                            return
                        }
                        if (hasActiveTranslationUi(host, entry, recoveryFiber)) return
                    } catch {
                        if (fiber) {
                            if (recoveryFiber === fiber) recoveryFiber = undefined
                            await fiber.dispose().catch(() => {})
                        }
                    }
                    if (lifetime.signal.aborted || attempts >= maxAttempts) return
                    const delay = delaysMs[Math.min(attempts - 1, delaysMs.length - 1)] ?? 1000
                    await sleep(delay)
                }
            } finally {
                running = false
            }
        })()
    }

    const onReconnect = (): void => {
        if (lifetime.signal.aborted) return
        if (hasActiveTranslationUi(host, entry, recoveryFiber)) return
        if (wakeSleep) wakeSleep()
        else ensureLoop(0)
    }

    const stopReset = typeof host.on === 'function' ? host.on('connection/reset', onReconnect) : undefined
    ensureLoop(initialCheckDelayMs)

    return () => {
        lifetime.abort()
        wakeSleep?.()
        stopReset?.()
        const active = recoveryFiber
        recoveryFiber = undefined
        if (active) void active.dispose().catch(() => {})
    }
}
