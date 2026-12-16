import { parseCanonicalWorkspaceSession } from '../shared/session-resource-id.ts'
import { z } from 'zod'
import type { CommandClaim, DraftSnapshot, InputActions, InputState, SessionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'

const draftSchema = z.object({
    text: z.string(),
    references: z.array(z.object({ source: z.string(), ref: z.string(), offset: z.number().int().nonnegative(),
        length: z.number().int().nonnegative(), label: z.string(), clipboardText: z.string(),
        appearance: z.enum(['session', 'file', 'folder']).optional(), invalid: z.boolean().optional() })),
    command: z.object({ token: z.string() }).optional(),
})
const savedSchema = z.object({ version: z.literal(1), draft: draftSchema })
type DraftStorage = Pick<Storage, 'getItem' | 'setItem'> & Partial<Pick<Storage, 'removeItem'>>
type Composer = Pick<SessionInput, 'state' | 'setDraft' | 'insertReference' | 'beginCommand'>

export interface ComposerAuthenticatedIdentity {
    getSnapshot(): { readonly scope: string; readonly signal: AbortSignal } | undefined
    subscribe(listener: () => void): () => void
}
/** Unscoped legacy copies are retained; an authenticated owner never guesses their account. */
export function accountComposerDraftKey(scope: string, hostId: string, sessionId: string): string {
    const parsed = parseCanonicalWorkspaceSession(sessionId)
    return `hhpi:composer-draft:v2:${JSON.stringify([scope, parsed.hostId === 'local' ? hostId : parsed.hostId, parsed.sessionId])}`
}

const databases = new WeakMap<IDBFactory, Promise<IDBDatabase>>()
const inFlightDatabaseLists = new WeakMap<IDBFactory, Promise<IDBDatabaseInfo[]>>()
function listDatabasesOnce(factory: IDBFactory): Promise<IDBDatabaseInfo[]> {
    let pending = inFlightDatabaseLists.get(factory)
    if (!pending) {
        pending = Promise.resolve().then(() => factory.databases()).finally(() => {
            if (inFlightDatabaseLists.get(factory) === pending) inFlightDatabaseLists.delete(factory)
        })
        inFlightDatabaseLists.set(factory, pending)
    }
    return pending
}
function openDrafts(factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
    let pending = databases.get(factory)
    if (!pending) {
        pending = new Promise<IDBDatabase>((resolve, reject) => {
            const request = factory.open('hapi-dsh-composer-drafts', 1)
            request.onupgradeneeded = () => request.result.createObjectStore('drafts')
            request.onerror = () => reject(request.error)
            request.onsuccess = () => {
                const db = request.result
                db.onversionchange = () => { db.close(); databases.delete(factory) }
                resolve(db)
            }
        }).catch(error => { databases.delete(factory); throw error })
        databases.set(factory, pending)
    }
    return pending
}

async function readExistingDraftFromIdb(key: string, factory: IDBFactory): Promise<string | undefined> {
    const hasDbList = typeof factory.databases === 'function'
    if (hasDbList) {
        const list = await listDatabasesOnce(factory)
        if (!list.some(entry => entry.name === 'hapi-dsh-composer-drafts')) return undefined
    }
    const db = await openDrafts(factory)
    if (db.objectStoreNames && !db.objectStoreNames.contains('drafts')) return undefined
    const mode = hasDbList ? 'readonly' : 'readwrite'
    return await new Promise<string | undefined>((resolve, reject) => {
        const tx = db.transaction('drafts', mode)
        const read = tx.objectStore('drafts').get(key)
        read.onsuccess = () => resolve(typeof read.result === 'string' ? read.result : undefined)
        read.onerror = () => reject(read.error)
    })
}

function parseSavedDraft(raw: string | null): z.infer<typeof draftSchema> | undefined {
    if (!raw) return undefined
    const parsed = (() => { try { return JSON.parse(raw) as unknown } catch { return null } })()
    if (!parsed) return undefined
    const wrapped = savedSchema.safeParse(parsed)
    if (wrapped.success) return wrapped.data.draft
    const single = draftSchema.safeParse(parsed)
    if (single.success) return single.data
    return undefined
}

function parseLegacyRecoveries(raw: string | null): z.infer<typeof draftSchema>[] {
    if (!raw) return []
    const parsed = (() => { try { return JSON.parse(raw) as unknown } catch { return null } })()
    if (!parsed) return []
    const list = z.array(draftSchema).safeParse(parsed)
    if (list.success) return list.data
    const wrapped = savedSchema.safeParse(parsed)
    return wrapped.success ? [wrapped.data.draft] : []
}

function isMeaningfulDraft(draft: z.infer<typeof draftSchema> | undefined): draft is z.infer<typeof draftSchema> {
    return !!draft && (draft.text.length > 0 || draft.references.length > 0 || draft.command !== undefined)
}

function hasMeaningfulSavedDraft(raw: string | null): boolean {
    return isMeaningfulDraft(parseSavedDraft(raw))
}

function mergeDrafts(base: z.infer<typeof draftSchema>, extra: z.infer<typeof draftSchema>): z.infer<typeof draftSchema> {
    if (!isMeaningfulDraft(extra)) return base
    if (!isMeaningfulDraft(base)) return extra
    if (base.text === extra.text && JSON.stringify(base.references) === JSON.stringify(extra.references)) return base
    const prefix = base.text ? `${base.text}\n\n` : ''
    return {
        text: prefix + extra.text,
        references: [...base.references, ...extra.references.map(ref => ({ ...ref, offset: prefix.length + ref.offset }))],
        ...(base.command ? { command: base.command } : extra.command ? { command: extra.command } : {}),
    }
}

function chooseLegacyDraft(primary: string | null, recovered: string | null): string | null {
    const primaryDraft = parseSavedDraft(primary)
    const recoveries = parseLegacyRecoveries(recovered).filter(isMeaningfulDraft)
    if (recoveries.length > 0) {
        let merged = primaryDraft ?? { text: '', references: [] }
        for (const item of recoveries) merged = mergeDrafts(merged, item)
        return JSON.stringify({ version: 1, draft: merged })
    }
    if (isMeaningfulDraft(primaryDraft)) return JSON.stringify({ version: 1, draft: primaryDraft })
    return primary ?? (recovered && parseSavedDraft(recovered) ? JSON.stringify({ version: 1, draft: parseSavedDraft(recovered)! }) : null)
}

export class ComposerDraftStore {
    private readonly cache = new Map<string, string | null>()
    private readonly loading = new Map<string, Promise<void>>()
    private readonly failures = new Map<string, unknown>()
    private readonly writes = new Map<string, Promise<void>>()
    constructor(private readonly legacy?: DraftStorage) {}
    stage(key: string, raw: string | null): void { this.cache.set(key, raw) }
    resetDisposedFailure(key: string): void {
        if (typeof indexedDB !== 'undefined' || !this.failures.has(key)) return
        try {
            if ((this.legacy?.getItem(key) ?? null) === null && (this.legacy?.getItem(key + ':recovered') ?? null) === null) {
                this.cache.delete(key)
                this.failures.delete(key)
            }
        } catch {}
    }
    get(key: string): string | null {
        if (this.cache.has(key) && (typeof indexedDB !== 'undefined' || !this.legacy || this.failures.has(key))) return this.cache.get(key)!
        try {
            return chooseLegacyDraft(this.legacy?.getItem(key) ?? null, this.legacy?.getItem(key + ':recovered') ?? null)
        } catch { return null }
    }
    hydrate(key: string, refresh = false): Promise<void> | undefined {
        const factory = globalThis.indexedDB
        if (!factory || !refresh && this.cache.has(key)) return
        const initial = this.cache.get(key)
        const pending = this.loading.get(key)
        if (pending) return pending
        const load = (async () => {
            let legacyPrimary: string | null = null
            let legacyRecovered: string | null = null
            try {
                legacyPrimary = this.legacy?.getItem(key) ?? null
                legacyRecovered = this.legacy?.getItem(key + ':recovered') ?? null
            } catch {}
            const legacy = chooseLegacyDraft(legacyPrimary, legacyRecovered)
            let raw = legacy, durablyImported = false
            try {
                if (legacy === null) raw = await readExistingDraftFromIdb(key, factory) ?? null
                else {
                    const db = await openDrafts(factory)
                    durablyImported = await new Promise<boolean>((resolve, reject) => {
                        let stored = false
                        const tx = db.transaction('drafts', 'readwrite'), table = tx.objectStore('drafts')
                        const request = table.get(key)
                        request.onsuccess = () => {
                            const existing = typeof request.result === 'string' ? request.result : null
                            raw = hasMeaningfulSavedDraft(existing) ? existing : (legacy ?? existing)
                            stored = hasMeaningfulSavedDraft(existing) || (existing !== null && !hasMeaningfulSavedDraft(legacy))
                            if (!stored && raw !== null && this.cache.get(key) === initial) {
                                try { table.put(raw, key); stored = true }
                                catch (error) { tx.abort(); reject(error) }
                            }
                        }
                        tx.oncomplete = () => resolve(stored)
                        tx.onabort = () => reject(tx.error)
                    })
                }
            } catch { /* Keep the legacy copy available until IndexedDB commits. */ }
            if (this.cache.get(key) === initial) this.cache.set(key, raw)
            if (durablyImported || (legacyPrimary === null && legacyRecovered === null)) {
                this.removeLegacy(key, legacyPrimary, legacyRecovered)
            }
        })().finally(() => this.loading.delete(key))
        this.loading.set(key, load)
        return load
    }
    private removeLegacy(key: string, expectedPrimary: string | null, expectedRecovered: string | null): void {
        try {
            if ((this.legacy?.getItem(key) ?? null) === expectedPrimary && expectedPrimary !== null) {
                this.legacy?.removeItem?.(key)
            }
            if ((this.legacy?.getItem(key + ':recovered') ?? null) === expectedRecovered && expectedRecovered !== null) {
                this.legacy?.removeItem?.(key + ':recovered')
            }
        } catch {}
    }
    write(key: string, raw: string | null): void {
        this.cache.set(key, raw)
        if (typeof indexedDB === 'undefined') {
            try {
                if (raw === null) {
                    if (this.legacy?.removeItem) this.legacy.removeItem(key)
                    else this.legacy?.setItem(key, JSON.stringify({ version: 1, draft: { text: '', references: [] } }))
                }
                else this.legacy?.setItem(key, raw)
                this.legacy?.removeItem?.(key + ':recovered')
                this.failures.delete(key)
            } catch (error) { this.failures.set(key, error) }
            return
        }
        let legacyPrimary: string | null = null
        let legacyRecovered: string | null = null
        try {
            legacyPrimary = this.legacy?.getItem(key) ?? null
            legacyRecovered = this.legacy?.getItem(key + ':recovered') ?? null
        } catch {}
        const work = openDrafts().then(db => new Promise<void>((resolve, reject) => {
            const tx = db.transaction('drafts', 'readwrite'), table = tx.objectStore('drafts')
            if (raw === null) table.delete(key); else table.put(raw, key)
            tx.oncomplete = () => { this.removeLegacy(key, legacyPrimary, legacyRecovered); resolve() }
            tx.onabort = () => reject(tx.error)
        }))
        this.writes.set(key, work)
        void work.then(() => { if (this.writes.get(key) === work) this.writes.delete(key) }, () => {})
    }
    settled(key: string) {
        if (this.failures.has(key)) {
            this.write(key, this.cache.get(key) ?? null)
            if (this.failures.has(key)) throw this.failures.get(key)
        }
        return this.writes.get(key)
    }
}

const stores = new WeakMap<object, ComposerDraftStore>()
const memoryStore = new ComposerDraftStore()
export function draftStore(storage?: DraftStorage): ComposerDraftStore {
    if (!storage) return memoryStore
    let store = stores.get(storage)
    if (!store) { store = new ComposerDraftStore(storage); stores.set(storage, store) }
    return store
}

/** Keep an omitted session reachable while its account has an unsent draft. */
export function hasStoredComposerDraft(storage: DraftStorage | undefined, key: string): boolean {
    try {
        const raw = draftStore(storage).get(key)
        const draft = raw === null ? undefined : savedSchema.parse(JSON.parse(raw)).draft
        return !!draft && !!(draft.text || draft.references.length || draft.command)
    } catch { return true }
}

/** Read the existing attachment owner; never create a database or move bytes. */
export async function hasStoredComposerAttachments(key: string, factory: IDBFactory | undefined = globalThis.indexedDB): Promise<boolean> {
    if (!factory) return typeof window !== 'undefined'
    let database: IDBDatabase | undefined
    try {
        if (typeof factory.databases !== 'function') return true
        const name = 'hapi-dsh-composer-attachments'
        if (!(await listDatabasesOnce(factory)).some(entry => entry.name === name)) return false
        database = await new Promise<IDBDatabase | undefined>(resolve => {
            const request = factory.open(name, 1)
            let abandoned = false
            const unknown = () => { abandoned = true; resolve(undefined) }
            request.onerror = request.onblocked = unknown
            request.onupgradeneeded = () => { request.transaction?.abort(); unknown() }
            request.onsuccess = () => { if (abandoned) request.result.close(); else resolve(request.result) }
        })
        if (!database || !database.objectStoreNames.contains('drafts')) return true
        return await new Promise<boolean>(resolve => {
            const request = database!.transaction('drafts', 'readonly').objectStore('drafts').get(key)
            request.onerror = () => resolve(true)
            request.onsuccess = () => {
                const entry = request.result
                if (entry == null || entry.version === 1 && typeof entry.revision === 'string' && entry.value === null) { resolve(false); return }
                const value = entry.value
                if (entry.version !== 1 || typeof entry.revision !== 'string' || value?.version !== 1 || typeof value.text !== 'string'
                    || !Array.isArray(value.files) || !['draft', 'pending'].includes(value.mode) || value.previous !== undefined && !Array.isArray(value.previous)) { resolve(true); return }
                resolve(!!(value.text || value.files.length || value.mode === 'pending' || value.previous?.length))
            }
        })
    } catch { return true }
    finally { database?.close() }
}

/** A display generation and a pane are views, not owners of an unsent draft. */
export function composerDraftKey(hostId: string, sessionId: string, source?: { hubId: string; hapiSessionId: string }): string {
    if (!source) {
        try {
            const parsed = parseCanonicalWorkspaceSession(sessionId)
            if (parsed.hostId !== 'local') { hostId = parsed.hostId; sessionId = parsed.sessionId }
        } catch { /* Preserve malformed draft address verbatim rather than failing editor creation. */ }
    }
    return `hapi-dsh:composer-draft:v1:${JSON.stringify(source ? ['hapi', source.hubId, source.hapiSessionId] : ['dsh', hostId, sessionId])}`
}

export function composerDraftSnapshot(state: InputState): DraftSnapshot {
    return { text: state.draft, references: state.occurrences.map(({ occurrenceId: _id, ...reference }) => reference),
        ...(state.claim ? { command: { token: state.claim.token } } : {}) }
}

/** A same-native route correction preserves this account's exact draft. No receipts or bytes cross Hosts. */
export function copySourceRouteDraft(storage: DraftStorage, sourceKey: string, targetKey: string, draft: DraftSnapshot): boolean {
    try {
        const store = draftStore(storage)
        const loads = [store.hydrate(sourceKey), store.hydrate(targetKey)]
        if (loads.some(Boolean)) { void Promise.all(loads).catch(() => {}); return false }
        const sourceRaw = store.get(sourceKey), targetRaw = store.get(targetKey)
        const source = sourceRaw === null ? undefined : savedSchema.parse(JSON.parse(sourceRaw)).draft
        const target = targetRaw === null ? undefined : savedSchema.parse(JSON.parse(targetRaw)).draft
        const same = (value: z.infer<typeof draftSchema>) => JSON.stringify(value) === JSON.stringify(draft)
        const nonempty = (value: { text: string; references: readonly unknown[]; command?: unknown } | undefined) => !!value && !!(value.text || value.references.length || value.command)
        // An older live owner, another tab, or a target's existing draft wins over migration.
        if (source && !same(source) || nonempty(draft) && nonempty(target) && !same(target!)) return false
        if (store.get(sourceKey) !== sourceRaw || store.get(targetKey) !== targetRaw) return false
        const raw = JSON.stringify({ version: 1, draft })
        if (nonempty(draft) && !nonempty(target)) store.write(targetKey, raw)
        return true
    } catch { return false }
}

/** Restore through the published editor verbs, preserving reference identities. */
export function restoreDraft(composer: Composer, actions: Pick<InputActions, 'insertText'>, draft: z.infer<typeof draftSchema>): void {
    composer.setDraft(draft.text)
    // Rightmost spans first: earlier clipboard offsets are still plain text.
    for (const reference of [...draft.references].sort((a, b) => b.offset - a.offset)) {
        const { source, ref, label, clipboardText, appearance, offset, length } = reference
        if (!composer.insertReference({ source, ref, label, clipboardText, ...(appearance ? { appearance } : {}) },
            { start: offset, end: offset + length, draftRev: composer.state.getSnapshot().draftRev })) {
            throw new Error('The saved draft reference could not be restored. The saved copy was retained.')
        }
        if (draft.text.slice(offset + length, offset + length + 1) !== ' ' && !actions.insertText('', {
            start: offset + 1, end: offset + 2, draftRev: composer.state.getSnapshot().draftRev,
        })) throw new Error('The saved draft reference separator could not be restored. The saved copy was retained.')
    }
}

interface AutosaveOptions {
    key: string
    storage?: DraftStorage | undefined
    composer: Composer
    actions: Pick<InputActions, 'insertText'>
    resolveCommand?(token: string, signal: AbortSignal): Promise<CommandClaim | undefined>
    report(error: unknown): void
    signal?: AbortSignal
}

interface AutosaveBinding {
    flushPending?(): void
    stop(): void
    resume(): void
    checkpoint(): void | Promise<void>
}

/** One subscription per actual official input, even when it has several panes. */
export class ComposerAutosaves {
    private readonly seats = new Map<Composer, AutosaveBinding & { key: string; users: number }>()
    private readonly owners = new Map<string, Composer>()
    private membership = 0
    private readonly identities = new WeakMap<Composer, string>()

    /** Used by update prepare/verify; revisions belong to the actual official inputs. */
    revision(): string { return JSON.stringify([this.membership, [...this.seats].map(([composer, seat]) => {
        const state = composer.state.getSnapshot(); return [seat.key, state.draftRev, state.phase, state.attachmentIds]
    })]) }
    checkpoint(): void | Promise<void> {
        const pending: Promise<void>[] = []
        const revision = this.revision(), failures: unknown[] = []
        for (const seat of this.seats.values()) {
            try {
                const res = seat.checkpoint()
                if (res && typeof (res as Promise<void>).then === 'function') pending.push(res as Promise<void>)
            } catch (error) { failures.push(error) }
        }
        if (failures.length) throw new AggregateError(failures, failures.map(error => error instanceof Error ? error.message : String(error)).join('\n'))
        if (!pending.length) {
            if (revision !== this.revision()) throw new Error('A conversation changed while its draft was being saved. Try the update again.')
            return
        }
        return Promise.all(pending).then(() => { if (revision !== this.revision()) throw new Error('A conversation changed while its draft was being saved. Try the update again.') })
    }

    retain(options: AutosaveOptions): () => void {
        const { composer, key } = options
        const originalKey = this.identities.get(composer)
        if (originalKey !== undefined && originalKey !== key) throw new Error('This input belongs to an earlier authenticated draft. Reopen the conversation to use the current account; its original draft is retained.')
        this.identities.set(composer, key)
        let seat = this.seats.get(composer)
        if (seat && seat.key !== key) throw new Error('The same composer cannot save drafts for two different source identities.')
        if (!seat) {
            const previousOwner = this.owners.get(key)
            if (previousOwner) this.seats.get(previousOwner)?.flushPending?.()
            else draftStore(options.storage).resetDisposedFailure(key)
            this.owners.set(key, composer)
            seat = { key, users: 0, ...this.bind(options, () => this.owners.get(key) === composer) }
            this.seats.set(composer, seat)
            this.membership++
        }
        seat.users++
        let released = false
        return () => {
            if (released) return
            released = true
            if (--seat.users) return
            seat.stop(); this.seats.delete(composer); this.membership++
            if (this.owners.get(key) !== composer) return
            let replacement: Composer | undefined
            for (const [candidate, active] of this.seats) if (active.key === key) replacement = candidate
            if (replacement) {
                this.owners.set(key, replacement)
                this.seats.get(replacement)!.resume()
            } else this.owners.delete(key)
        }
    }

    private bind({ key, storage, composer, actions, resolveCommand, report, signal }: AutosaveOptions, owns: () => boolean): AutosaveBinding {
        const lifetime = new AbortController()
        let previous: string | undefined, failed = false
        let resumedAt: number | undefined
        let command: { token: string; revision: number } | undefined
        const store = draftStore(storage)
        let staged: string | null | undefined
        const save = (defer = false) => {
            if ((!ready && composer.state.getSnapshot().draftRev === initialRevision) || !owns() || signal?.aborted) return
            const state = composer.state.getSnapshot()
            // Reclaim persistence for future edits without flushing an older
            // editor over the final backup left by the departed owner.
            if (state.draftRev === resumedAt) return
            if (state.phase === 'adjudicating' || state.phase === 'submitting' || state.phase === 'sending') return
            const draft = composerDraftSnapshot(state)
            if (command && state.draftRev === command.revision && !draft.command) {
                Object.assign(draft, { command: { token: command.token } })
            } else command = undefined
            const raw = JSON.stringify({ version: 1, draft })
            if (raw !== previous) {
                staged = draft.text || draft.references.length || draft.command ? raw : null
                store.stage(key, staged)
                previous = raw
            }
            if (staged === undefined || defer && staged !== null) return
            try { store.write(key, staged); staged = undefined; failed = false }
            catch (error) { if (!failed) report(error); failed = true }
        }
        const initialRevision = composer.state.getSnapshot().draftRev
        let ready = false
        const restore = () => {
            if (signal?.aborted || lifetime.signal.aborted || !owns()) return
            const raw = store.get(key)
            const saved = raw === null ? null : savedSchema.parse(JSON.parse(raw)).draft
            const state = composer.state.getSnapshot()
            // Existing official/user input wins. Never restore during a send.
            if (state.draftRev === initialRevision && saved?.text && !state.draft && !state.attachmentIds.length && state.phase === 'plain') {
                restoreDraft(composer, actions, saved)
                if (saved.command) command = { token: saved.command.token, revision: composer.state.getSnapshot().draftRev }
            }
            ready = true
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        const flushPending = () => {
            if (timer === undefined) return
            clearTimeout(timer); timer = undefined
            save()
        }
        const schedule = () => {
            clearTimeout(timer)
            if (composer.state.getSnapshot().draft.length && (typeof indexedDB !== 'undefined' || composer.state.getSnapshot().draft.length > 50_000)) { save(true); timer = setTimeout(flushPending, 150) }
            else { timer = undefined; save() }
        }
        if (typeof window !== 'undefined') window.addEventListener('pagehide', flushPending, { signal: lifetime.signal })
        const restoreCommand = () => {
            if (command && resolveCommand) {
                const pending = command
                const commandSignal = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal
                void resolveCommand(pending.token.trimEnd(), commandSignal).then(claim => {
                    if (lifetime.signal.aborted || signal?.aborted || !owns() || !claim) return
                    const state = composer.state.getSnapshot()
                    if (state.draftRev !== pending.revision || state.phase !== 'plain') return
                    composer.beginCommand(claim, { start: 0, end: pending.token.trimEnd().length, draftRev: state.draftRev })
                }).catch(error => { if (!lifetime.signal.aborted && !signal?.aborted) report(error) })
            }
        }
        const initialize = () => { restore(); if (ready) { restoreCommand(); schedule() } }
        let initializationError: unknown
        const pending = store.hydrate(key, true)
        const initialized = pending?.catch(error => { report(error) }).then(initialize).catch(error => { initializationError = error; report(error) })
        if (!pending) try { initialize() } catch (error) { initializationError = error; report(error) }
        const stop = composer.state.subscribe(schedule)
        return {
            flushPending,
            stop: () => { clearTimeout(timer); save(); stop(); lifetime.abort() },
            resume: () => { previous = undefined; resumedAt = composer.state.getSnapshot().draftRev },
            checkpoint: () => {
                signal?.throwIfAborted()
                const state = composer.state.getSnapshot()
                if (state.phase === 'adjudicating' || state.phase === 'submitting' || state.phase === 'sending') throw new Error('Wait for the current conversation submission to settle before updating.')
                const commit = () => {
                    if (initializationError) throw initializationError
                    flushPending(); save()
                    return store.settled(key)
                }
                return initialized ? initialized.then(commit) : commit()
            },
        }
    }
}
