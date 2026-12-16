import assert from 'node:assert/strict'
import test from 'node:test'
import { COT_TRANSLATION_PLUGIN, installCotTranslationRecovery } from '../src/client/cot-translation-recovery.ts'

test('installCotTranslationRecovery retries after initial startup failure and wakes early on connection/reset', async () => {
    let slotMounted = false
    let attempts = 0
    let disposedCount = 0
    let resetListener: (() => void) | undefined

    const fakeCtx = {
        loader: {
            entries: () => [{
                options: { name: COT_TRANSLATION_PLUGIN },
                fiber: { state: 0, uid: null },
            }],
        },
        slots: {
            entries: () => (slotMounted ? [{ options: { priority: 0 } }, { options: { priority: 100 } }] : [{ options: { priority: 100 } }]),
        },
        get: () => undefined,
        on: (event: string, listener: () => void) => {
            if (event === 'connection/reset') resetListener = listener
            return () => { if (resetListener === listener) resetListener = undefined }
        },
        modules: {
            import: async (name: string) => {
                assert.equal(name, COT_TRANSLATION_PLUGIN)
                return { name: 'cot-translation-fake' }
            },
        },
        plugin: () => {
            attempts += 1
            const shouldSucceed = attempts >= 2
            const promise = shouldSucceed
                ? Promise.resolve().then(() => { slotMounted = true })
                : Promise.reject(new Error('transient cotTranslation/limits failure'))
            const fiber = Object.assign(promise, {
                state: shouldSucceed ? 2 : 0,
                dispose: async () => { disposedCount += 1 },
            })
            return fiber
        },
    }

    const stop = installCotTranslationRecovery(fakeCtx as never, {
        initialCheckDelayMs: 5,
        delaysMs: [5000],
        maxAttempts: 4,
    })

    try {
        // Wait for first failed attempt to settle into backoff sleep.
        for (let i = 0; i < 40 && attempts < 1; i++) await new Promise(r => setTimeout(r, 10))
        assert.equal(attempts, 1)
        assert.equal(slotMounted, false)
        assert.equal(disposedCount, 1)

        // Trigger connection/reset to wake backoff immediately instead of waiting 5000ms.
        resetListener?.()
        for (let i = 0; i < 40 && !slotMounted; i++) await new Promise(r => setTimeout(r, 10))
        assert.equal(attempts, 2)
        assert.equal(slotMounted, true)
    } finally {
        stop()
    }
})

test('installCotTranslationRecovery is a no-op when cot-translation is already active or absent', async () => {
    let importCalls = 0
    const activeCtx = {
        loader: { entries: () => [{ options: { name: COT_TRANSLATION_PLUGIN }, fiber: { state: 2, uid: 1 } }] },
        slots: { entries: () => [{ options: { priority: 0 } }] },
        get: () => ({}),
        modules: { import: async () => { importCalls += 1; return {} } },
        plugin: () => { throw new Error('should not mount') },
    }
    const stop = installCotTranslationRecovery(activeCtx as never, { initialCheckDelayMs: 5, delaysMs: [10] })
    await new Promise(r => setTimeout(r, 30))
    stop()
    assert.equal(importCalls, 0)
})
