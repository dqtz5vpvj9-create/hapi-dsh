import assert from 'node:assert/strict'
import test from 'node:test'
import { ReadStateService } from '../src/workspace/read-state-service.ts'
import type { AppSourceRoute } from '../src/workspace/app-service-types.ts'

test('batch authorization deduplicates routes, admits at most 16 concurrently, and rejects a denied batch', async t => {
    const service = new ReadStateService({ path: ':memory:' })
    t.after(() => service.close())
    const scope = { origin: 'https://example.invalid', accountId: 'account' }
    const sources = Array.from({ length: 40 }, (_, i) => ({ kind: 'local-dsh', hostId: 'local', sessionId: 'session-' + i } as const))
    const gate = Promise.withResolvers<void>(), seen: string[] = []
    let active = 0, peak = 0
    const context = { scope, async authorizeSource(source: AppSourceRoute) {
        seen.push(source.sessionId)
        peak = Math.max(peak, ++active)
        await gate.promise
        --active
    } }
    const batch = service.appReadStates(context, { sources: [...sources, sources[0]!] })
    assert.equal(active, 16)
    gate.resolve()
    assert.equal((await batch).length, 41)
    assert.equal(peak, 16)
    assert.equal(seen.length, 40)
    assert.equal(new Set(seen).size, 40)
    await assert.rejects(service.appReadStates({ scope, authorizeSource(source) {
        if (source.sessionId === sources.at(-1)!.sessionId) throw new Error('denied')
    } }, { sources }), /denied/)
})
