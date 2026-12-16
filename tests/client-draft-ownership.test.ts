import test from 'node:test'
import assert from 'node:assert/strict'
import { DraftOwnership } from '../src/client/draft-ownership.ts'

test('duplicate panes share one persistence owner and hand over on close', () => {
    const ownership = new DraftOwnership(), one = {}, two = {}, other = {}
    const closeOne = ownership.retain('original', one), closeTwo = ownership.retain('original', two)
    const closeOther = ownership.retain('another', other)
    assert.equal(ownership.owner('original'), one)
    assert.equal(ownership.owner('another'), other)
    closeOne()
    assert.equal(ownership.owner('original'), two)
    closeTwo(); closeOther()
    assert.equal(ownership.owner('original'), undefined)
})

test('account drafts use the same key for the wrapped and native session, isolated by Host and scope', async () => {
    const { parseCanonicalWorkspaceSession, formatCanonicalWorkspaceSession } = await import('../src/shared/session-resource-id.ts')
    const { accountComposerDraftKey, ComposerDraftStore } = await import('../src/client/composer-autosave.ts')
    const id = 'hhpi:machine:source:codex:native%3A1'
    const wire = formatCanonicalWorkspaceSession({ hostId: 'host:2', sessionId: id })
    const ref = parseCanonicalWorkspaceSession(wire)
    assert.equal(ref.source?.nativeId, 'native:1')
    assert.equal(Object.isFrozen(ref.source) && Object.isFrozen(ref), true)
    const key = accountComposerDraftKey('account', 'host:2', id)
    assert.equal(accountComposerDraftKey('account', 'local', wire), key)
    assert.notEqual(accountComposerDraftKey('other', 'host:2', id), key)
    const store = new ComposerDraftStore({ getItem: () => null, setItem() { throw new DOMException('Quota', 'QuotaExceededError') } })
    store.write(key, 'pending')
    assert.equal(store.get(key), 'pending')
    store.write(key, null)
    assert.equal(store.get(key), null)
})

test('composer hydrates a legacy draft once, removes its recovery stack after commit, and deletes a sent draft', async t => {
    // The IndexedDB boundary schedules the same request-success and transaction-complete events separately.
    const { ComposerDraftStore } = await import('../src/client/composer-autosave.ts')
    const table = new Map<string, string>(), legacy = new Map([['key', 'original'], ['key:recovered', 'legacy copies']])
    let created: string | undefined
    const database = {
        close() {}, onversionchange: () => {},
        createObjectStore(name: string) { created = name },
        transaction(name: string, mode: string) {
            assert.equal(name, 'drafts')
            assert.equal(mode, 'readwrite')
            const tx = { oncomplete: () => {}, objectStore: () => ({
                get(key: string) {
                    const request = { result: table.get(key), onsuccess: () => {} }
                    queueMicrotask(() => request.onsuccess())
                    return request
                },
                put(value: string, key: string) { table.set(key, value) },
                delete(key: string) { table.delete(key) },
            }) }
            setImmediate(() => tx.oncomplete())
            return tx
        },
    }
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: {
        open(name: string, version: number) {
            assert.deepEqual([name, version], ['hapi-dsh-composer-drafts', 1])
            const request = { result: database, onupgradeneeded: () => {}, onsuccess: () => {} }
            queueMicrotask(() => { request.onupgradeneeded(); request.onsuccess() })
            return request
        },
    } })
    t.after(() => {
        database.onversionchange()
        if (descriptor) Object.defineProperty(globalThis, 'indexedDB', descriptor)
        else Reflect.deleteProperty(globalThis, 'indexedDB')
    })
    const adapter = { getItem: (key: string) => legacy.get(key) ?? null,
        setItem() { assert.fail('a migrated draft must use IndexedDB') }, removeItem: (key: string) => { legacy.delete(key) } }
    const store = new ComposerDraftStore(adapter)
    await store.hydrate('key')
    assert.equal(created, 'drafts')
    assert.equal(store.get('key'), 'original')
    assert.deepEqual([...legacy], [])
    assert.equal(table.get('key'), 'original')
    store.write('key', 'edited')
    assert.equal(store.get('key'), 'edited')
    await store.settled('key')
    const reopened = new ComposerDraftStore(adapter)
    await reopened.hydrate('key')
    assert.equal(reopened.get('key'), 'edited')
    reopened.write('key', null)
    assert.equal(reopened.get('key'), null)
    await reopened.settled('key')
    assert.equal(table.has('key'), false)
})

for (const failure of ['open', 'put', 'abort']) test(`failed IndexedDB ${failure} keeps the legacy draft and recovery key`, async t => {
    const { ComposerDraftStore } = await import('../src/client/composer-autosave.ts')
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
    const legacy = new Map([['draft', 'only durable copy'], ['draft:recovered', 'legacy']])
    const error = new DOMException('Storage unavailable', 'QuotaExceededError')
    const factory = { databases: async () => [], open() {
        if (failure === 'open') throw error
        const request = { onsuccess() {}, result: { transaction() {
            const tx = { onabort() {}, abort() { this.onabort() }, error, objectStore: () => ({ get() {
                const read = { onsuccess() {}, result: undefined }
                queueMicrotask(() => read.onsuccess())
                return read
            }, put() {
                if (failure === 'put') throw error
                queueMicrotask(() => tx.onabort())
            } }) }
            return tx
        } } }
        queueMicrotask(() => request.onsuccess())
        return request
    } }
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: factory })
    t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'indexedDB', descriptor); else Reflect.deleteProperty(globalThis, 'indexedDB') })
    const store = new ComposerDraftStore({ getItem: key => legacy.get(key) ?? null, setItem() {}, removeItem: key => { legacy.delete(key) } })
    await store.hydrate('draft')
    assert.equal(store.get('draft'), 'only durable copy')
    assert.equal(legacy.get('draft'), 'only durable copy')
    assert.equal(legacy.get('draft:recovered'), 'legacy')
})
