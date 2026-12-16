import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
    canonicalizeWorkspaceSessionId,
    formatCanonicalWorkspaceSession,
    isRemoteWorkspaceSessionId,
    parseCanonicalWorkspaceSession,
    parseSessionResourceId,
    sessionResourceId,
} from '../src/shared/session-resource-id.ts'
import { isInternalIdentifier } from '../src/client/locales.ts'
import { initialWorkspace, panes, parsePaneResource, parseWorkspaceState, type WorkspaceState } from '../src/client/model.ts'
import { WorkspaceRepository } from '../src/hub/workspaces.ts'
import { WorkspaceController, type WorkspaceOptions } from '../src/client/controller.ts'
import { SidebarState } from '../src/workspace/sidebar-state.ts'
import { KnownSessionTitles } from '../src/workspace/presentation.ts'
import { accountComposerDraftKey, composerDraftKey, ComposerDraftStore } from '../src/client/composer-autosave.ts'
import { SourceReadSync } from '../src/workspace/read-sync.ts'
import { ReadStateService } from '../src/workspace/read-state-service.ts'
import { sourceRoute } from '../src/shared/source-capability.ts'
import { deferWorkspaceEntry, WORKSPACE_BOOT_SCRIPT } from '../src/shared/workspace-boot.ts'
import { COMPACT_WORKSPACE_QUERY } from '../src/shared/workspace-presentation.ts'

const machineId = 'eb3551ef-1111-2222-3333-444444444444'
const nativeId = '422f0f07-5555-6666-7777-888888888888'
const innerId = `hhpi:${machineId}:win-antigravity:antigravity:${nativeId}`
const legacyDoubleId = `hapi-remote:${encodeURIComponent(machineId)}:${encodeURIComponent(innerId)}`
const canonicalSingleId = `hhpi-route:${innerId}`

function makeWorkspaceWithSession(sessionId: string, windowId = 'w1', paneId = 'p1', revision = 1): WorkspaceState {
    return {
        schemaVersion: 1,
        revision,
        activeWindowId: windowId,
        focused: { [windowId]: paneId },
        zoomed: {},
        windows: [{
            id: windowId,
            name: 'W1',
            autoName: true,
            root: { type: 'pane', id: paneId, resource: { kind: 'chat', sessionId } },
        }],
    }
}

function minimalControllerOptions(storage: Pick<Storage, 'getItem' | 'setItem'>, storageKey = 'workspace-upgrade'): WorkspaceOptions {
    const empty = { ids: [] as SessionId[], byId: {}, phase: 'ready' as const, projectionsBySession: {} }
    return {
        storage,
        storageKey,
        sessions: {
            list: { getSnapshot: () => empty, subscribe: () => () => {} },
            retain: () => ({ binding: {} as never, ready: Promise.resolve({} as never), release() {} }),
            refresh: async () => {},
        } as unknown as WorkspaceOptions['sessions'],
        navigation: {
            selectSession() {},
            startNewSession: async () => 'created' as SessionId,
            forkSession: async () => 'forked' as SessionId,
        } as unknown as WorkspaceOptions['navigation'],
    }
}

test('single-layer canonical format avoids duplicate machineId and nested percent-encoding while accepting legacy hapi-remote IDs', () => {
    // 1. Local stays bare
    assert.equal(sessionResourceId('local', innerId), innerId)
    assert.equal(sessionResourceId('local', 'local-dsh-1'), 'local-dsh-1')
    assert.equal(isRemoteWorkspaceSessionId(innerId), false)
    assert.equal(isRemoteWorkspaceSessionId('local-dsh-1'), false)

    // 2. Direct remote HHPI route (hostId === source.machineId): machineId appears ONCE, zero %3A
    const direct = sessionResourceId(machineId, innerId)
    assert.equal(direct, canonicalSingleId)
    assert.equal(direct.includes('%3A'), false)
    assert.equal(direct.split(machineId).length - 1, 1)
    assert.deepEqual(parseSessionResourceId(direct), { hostId: machineId, sessionId: innerId })
    assert.equal(isRemoteWorkspaceSessionId(direct), true)
    assert.equal(isInternalIdentifier(direct), true)

    // 3. Multi-hop remote HHPI route (hostId !== source.machineId): zero percent-encoding of sessionId, machineId not duplicated
    const relayHost = 'relay:edge/1'
    const multiHop = formatCanonicalWorkspaceSession({ hostId: relayHost, sessionId: innerId })
    assert.equal(multiHop, `hhpi-route@${encodeURIComponent(relayHost)}:${innerId}`)
    assert.equal(multiHop.endsWith(`:${innerId}`), true)
    assert.equal(multiHop.split(machineId).length - 1, 1)
    assert.deepEqual(parseSessionResourceId(multiHop), { hostId: relayHost, sessionId: innerId })
    assert.equal(parseCanonicalWorkspaceSession(multiHop).source?.nativeId, nativeId)
    assert.equal(isRemoteWorkspaceSessionId(multiHop), true)
    assert.equal(isInternalIdentifier(multiHop), true)

    // 4. Ordinary non-HHPI remote DSH session keeps hapi-remote:
    const ordinaryRemote = sessionResourceId('paired-host', 'dsh-native:1')
    assert.equal(ordinaryRemote, 'hapi-remote:paired-host:dsh-native%3A1')
    assert.deepEqual(parseSessionResourceId(ordinaryRemote), { hostId: 'paired-host', sessionId: 'dsh-native:1' })
    assert.equal(canonicalizeWorkspaceSessionId(ordinaryRemote), ordinaryRemote)
    assert.equal(isRemoteWorkspaceSessionId(ordinaryRemote), true)

    // 5. Legacy double-encoded hapi-remote HHPI ID parses & upgrades one-way
    assert.deepEqual(parseSessionResourceId(legacyDoubleId), { hostId: machineId, sessionId: innerId })
    assert.equal(canonicalizeWorkspaceSessionId(legacyDoubleId), canonicalSingleId)
    const legacyMultiHop = `hapi-remote:${encodeURIComponent(relayHost)}:${encodeURIComponent(innerId)}`
    assert.equal(canonicalizeWorkspaceSessionId(legacyMultiHop), multiHop)

    // 6. Strict validation on malformed remote addresses
    for (const bad of [
        'hhpi-route:',
        'hhpi-route:not-hhpi',
        'hhpi-route:hhpi:only:three',
        'hhpi-route:hhpi:local:src:codex:t1',
        'hhpi-route@',
        'hhpi-route@:hhpi:m:s:codex:t1',
        'hhpi-route@local:hhpi:m:s:codex:t1',
        'hhpi-route@%:hhpi:m:s:codex:t1',
        'hhpi-route@relay:not-hhpi',
        'hapi-remote:invalid',
        'hapi-remote:local:abc',
        'hapi-remote:%:abc',
    ]) {
        assert.throws(() => parseSessionResourceId(bad), { name: 'Error', message: 'Invalid remote conversation address' }, bad)
    }

    // 7. parsePaneResource preserves invalid-ID rejection for empty/oversized/prototype IDs
    for (const invalidSessionId of ['', '__proto__', 'constructor', 'prototype', 'x'.repeat(257)]) {
        assert.throws(() => parsePaneResource({ kind: 'chat', sessionId: invalidSessionId }), /Invalid pane session identity/)
    }
})

test('WorkspaceRepository upgrades legacy workspace.json on read and converts old-tab legacy writes on Hub write', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hapi-dsh-canonical-ws-'))
    const file = join(dir, 'workspace.json')
    try {
        // Seed legacy double-encoded workspace.json on disk
        await writeFile(file, JSON.stringify({
            revision: 3,
            operationId: 'legacy-op',
            state: makeWorkspaceWithSession(legacyDoubleId, 'w1', 'p1', 3),
        }), 'utf8')

        const repo = new WorkspaceRepository(file)
        const loaded = await repo.get()
        assert.equal(loaded.revision, 3)
        const readPane = panes(loaded.state!.windows[0]!.root)[0]!
        assert.deepEqual(readPane.resource, { kind: 'chat', sessionId: canonicalSingleId })

        // Simulate an unrefreshed old browser tab submitting a legacy hapi-remote: layout write
        const secondId = `hhpi:${machineId}:win-codex:codex:thread-99`
        const legacyWriteId = `hapi-remote:${encodeURIComponent(machineId)}:${encodeURIComponent(secondId)}`
        const result = await repo.put({
            expectedRevision: 3,
            operationId: 'old-tab-write',
            state: makeWorkspaceWithSession(legacyWriteId, 'w1', 'p1', 4),
        })
        assert.equal(result.status, 'applied')
        assert.deepEqual(panes(result.state!.windows[0]!.root)[0]!.resource, { kind: 'chat', sessionId: `hhpi-route:${secondId}` })

        const diskText = await readFile(file, 'utf8')
        assert.equal(diskText.includes('hapi-remote:'), false, 'workspace.json on disk must contain only canonical single-layer hhpi-route:')
        assert.equal(diskText.includes('%3A'), false)
        assert.equal(diskText.includes(`hhpi-route:${secondId}`), true)
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
})

test('WorkspaceController upgrades current, syncBase, and layoutRecovery in localStorage in lockstep and workspace-boot accepts both formats', () => {
    const secondInner = `hhpi:${machineId}:win-claude:claude:sync-thread`
    const thirdInner = `hhpi:${machineId}:win-codex:codex:recovery-thread`
    const legacyCurrent = makeWorkspaceWithSession(legacyDoubleId, 'w-cur', 'p-cur', 5)
    const legacySyncBase = makeWorkspaceWithSession(`hapi-remote:${encodeURIComponent(machineId)}:${encodeURIComponent(secondInner)}`, 'w-base', 'p-base', 4)
    const legacyRecovery = makeWorkspaceWithSession(`hapi-remote:${encodeURIComponent(machineId)}:${encodeURIComponent(thirdInner)}`, 'w-rec', 'p-rec', 3)

    const memory = new Map<string, string>()
    const storageKey = 'hapi-dsh:workspace:v1:https://example.invalid/'
    memory.set(storageKey, JSON.stringify({
        ...legacyCurrent,
        syncBase: legacySyncBase,
        layoutRecovery: legacyRecovery,
    }))
    const storage = {
        getItem: (key: string) => memory.get(key) ?? null,
        setItem: (key: string, value: string) => { memory.set(key, value) },
    }

    // Boot preview script renders both legacy pre-upgrade and canonical post-upgrade localStorage cleanly
    const require = createRequire(import.meta.url)
    const { createWindow } = require('@mixmark-io/domino') as { createWindow(html: string, url: string): Window }
    const runBootPreview = (rawValue: string): number => {
        const href = 'https://example.invalid/'
        const html = deferWorkspaceEntry(`<!doctype html><html><head><script type="module" src="./assets/index-test.js"></script></head><body><script>${WORKSPACE_BOOT_SCRIPT}</script></body></html>`)
        const doc = createWindow(html, href).document
        const origCreate = doc.createElement.bind(doc)
        const ext = (el: HTMLElement): HTMLElement => {
            if (typeof el.dataset === 'undefined') Object.defineProperty(el, 'dataset', { value: new Proxy({}, {
                set(_t, k, v) { el.setAttribute(`data-${String(k).replace(/[A-Z]/g, l => `-${l.toLowerCase()}`)}`, String(v)); return true },
            }) })
            if (typeof el.append !== 'function') el.append = (...nodes) => { for (const n of nodes) el.appendChild(typeof n === 'string' ? doc.createTextNode(n) : n) }
            if (typeof el.replaceChildren !== 'function') el.replaceChildren = (...nodes) => { while (el.firstChild) el.removeChild(el.firstChild); el.append(...nodes) }
            return el
        }
        doc.createElement = ((name: string) => ext(origCreate(name))) as Document['createElement']
        for (const el of doc.querySelectorAll<HTMLElement>('*')) ext(el)
        const loc = new URL(href) as URL & { reload(): void }
        loc.reload = () => {}
        runInNewContext(WORKSPACE_BOOT_SCRIPT, {
            document: doc, location: loc, URL, navigator: { language: 'en' },
            matchMedia(q: string) { assert.equal(q, COMPACT_WORKSPACE_QUERY); return { matches: false } },
            localStorage: { getItem: () => rawValue },
            performance: { mark() {} },
            setTimeout: () => 1, clearTimeout() {},
            MutationObserver: class { observe() {} disconnect() {} },
        }, { timeout: 1_000 })
        return doc.querySelectorAll('[data-boot-pane]').length
    }

    assert.equal(runBootPreview(memory.get(storageKey)!), 1)

    const controller = new WorkspaceController(minimalControllerOptions(storage, storageKey))
    try {
        assert.deepEqual(panes(controller.getSnapshot().layout.windows[0]!.root)[0]!.resource, {
            kind: 'chat', sessionId: canonicalSingleId,
        })
        const upgradedRaw = memory.get(storageKey)!
        assert.equal(upgradedRaw.includes('hapi-remote:'), false, 'all 3 localStorage layout copies must upgrade one-way')
        const parsedStorage = JSON.parse(upgradedRaw)
        assert.equal(parsedStorage.windows[0].root.resource.sessionId, canonicalSingleId)
        assert.equal(parsedStorage.syncBase.windows[0].root.resource.sessionId, `hhpi-route:${secondInner}`)
        assert.equal(parsedStorage.layoutRecovery.windows[0].root.resource.sessionId, `hhpi-route:${thirdInner}`)

        assert.equal(runBootPreview(upgradedRaw), 1)

        controller.restoreLayoutRecovery()
        assert.deepEqual(panes(controller.getSnapshot().layout.windows[0]!.root)[0]!.resource, {
            kind: 'chat', sessionId: `hhpi-route:${thirdInner}`,
        })
    } finally {
        controller.dispose()
    }
})

test('SidebarState and KnownSessionTitles canonicalize legacy keys, merge collisions so newer wins, and keep HHPI pins as source IDs', () => {
    const secondInner = `hhpi:${machineId}:win-codex:codex:second`
    const legacySecond = `hapi-remote:${encodeURIComponent(machineId)}:${encodeURIComponent(secondInner)}`
    const canonicalSecond = `hhpi-route:${secondInner}`

    const memory = new Map<string, string>()
    const storage = {
        getItem: (key: string) => memory.get(key) ?? null,
        setItem: (key: string, value: string) => { memory.set(key, value) },
    }

    // Seed collisions:
    // - innerId: legacy seen=500 > canonical seen=200 (newer legacy timestamp wins: 500), and seen 500 > legacy unread 300 clears stale unread
    // - secondInner: canonical unread=900 > legacy unread=400 (newer canonical unread wins: 900)
    // - expanded has both legacy and canonical duplicates
    // - pinned has bare HHPI source ID
    memory.set('sidebar-upgrade', JSON.stringify({
        baseline: 100,
        pinned: [innerId],
        unpinned: [],
        seen: { [legacyDoubleId]: 500, [canonicalSingleId]: 200 },
        unread: { [legacyDoubleId]: 300, [legacySecond]: 400, [canonicalSecond]: 900 },
        readStatus: { [legacyDoubleId]: 'ready' },
        preferences: { mode: 'recent', filter: 'all', engine: '', machine: '', collapsed: ['sec:1'], expanded: [legacyDoubleId, canonicalSingleId, legacySecond], folderOrder: [] },
    }))

    const sidebar = new SidebarState(storage, 'sidebar-upgrade')
    const snap = sidebar.getSnapshot()
    assert.deepEqual(snap.pinned, [innerId], 'HHPI pins must remain bare source IDs')
    assert.deepEqual(snap.seen, { [canonicalSingleId]: 500 })
    assert.deepEqual(snap.unread, { [canonicalSecond]: 900 })
    assert.deepEqual(snap.preferences.expanded, [canonicalSingleId, canonicalSecond])
    assert.equal(sidebar.isUnread(legacyDoubleId, 500), false)
    assert.equal(sidebar.isUnread(legacySecond, 900), true)
    sidebar.setReadStatus(legacyDoubleId, 'ready')
    assert.deepEqual(sidebar.getSnapshot().readStatus, { [canonicalSingleId]: 'ready' })
    assert.equal(memory.get('sidebar-upgrade')!.includes('hapi-remote:'), false)

    // KnownSessionTitles (`hapi.session-titles.v1`) upgrades legacy keys and lets later/newer entry win
    memory.set('hapi.session-titles.v1', JSON.stringify({
        scope: 'acct-1',
        titles: [
            [legacyDoubleId, 'Older Legacy Title'],
            [canonicalSingleId, 'Newer Canonical Title'],
            [legacySecond, 'Upgraded Legacy Title'],
        ],
    }))
    const titles = new KnownSessionTitles('acct-1', storage)
    assert.equal(titles.get(canonicalSingleId), 'Newer Canonical Title')
    assert.equal(titles.get(legacyDoubleId), 'Newer Canonical Title')
    assert.equal(titles.get(canonicalSecond), 'Upgraded Legacy Title')
    assert.equal(memory.get('hapi.session-titles.v1')!.includes('hapi-remote:'), false)
})

test('composer-autosave draft keys and :recovered migration work identically across bare, legacy hapi-remote:, and canonical hhpi-route:', () => {
    const bareV2 = accountComposerDraftKey('scope-1', machineId, innerId)
    const legacyV2 = accountComposerDraftKey('scope-1', 'local', legacyDoubleId)
    const canonicalV2 = accountComposerDraftKey('scope-1', 'local', canonicalSingleId)
    assert.equal(legacyV2, bareV2)
    assert.equal(canonicalV2, bareV2)

    const bareV1 = composerDraftKey(machineId, innerId)
    assert.equal(composerDraftKey('local', legacyDoubleId), bareV1)
    assert.equal(composerDraftKey('local', canonicalSingleId), bareV1)

    const legacyMap = new Map<string, string>([
        [legacyV2, JSON.stringify({ version: 1, draft: { text: 'Base draft', references: [] } })],
        [`${legacyV2}:recovered`, JSON.stringify([{ text: 'Recovered tail', references: [] }])],
    ])
    const store = new ComposerDraftStore({
        getItem: key => legacyMap.get(key) ?? null,
        setItem: (key, value) => { legacyMap.set(key, value) },
        removeItem: key => { legacyMap.delete(key) },
    })
    const hydrated = JSON.parse(store.get(canonicalV2)!)
    assert.equal(hydrated.draft.text, 'Base draft\n\nRecovered tail')
})

test('SourceReadSync keeps appReadStates keyed by { hostId, innerSourceSessionId } in SQLite while projecting onto canonical hhpi-route: rows', async () => {
    const scope = { accountId: 'acct', origin: 'https://workspace.example' }
    const route = sourceRoute(machineId, innerId, 'local')
    assert.deepEqual({ kind: route.kind, hostId: route.hostId, sessionId: route.sessionId }, {
        kind: 'hhpi',
        hostId: machineId,
        sessionId: innerId,
    })

    const service = new ReadStateService({ path: ':memory:' })
    const context = { scope, authorizeSource() {} }
    await service.appReadStateWrite(context, {
        source: route,
        deviceId: 'dev-1',
        operationId: 'op-seen-1',
        expectedRevision: 0,
        intent: { kind: 'seen', position: { kind: 'hhpi', epoch: 'ep-1', seq: 12 }, at: 1200 },
    })

    const memory = new Map<string, string>()
    const storage = { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => { memory.set(k, v) } }
    const sidebar = new SidebarState(storage, 'sidebar-sync')
    const row = { id: canonicalSingleId, hostId: machineId, sourceSessionId: innerId, updatedAt: 1200 }
    const snapshot = { catalog: { byId: { [canonicalSingleId]: row } } }
    const controller = {
        sidebar,
        options: { storageKey: 'ws', storage },
        getSnapshot: () => snapshot,
        store: { focusedPane: () => ({ resource: { kind: 'chat', sessionId: canonicalSingleId } }) },
        subscribe: () => () => {},
        report() {},
    } as unknown as WorkspaceController

    const requestedSources: Array<{ hostId: string; sessionId: string }> = []
    const sync = new SourceReadSync(controller, {
        appReadState: async input => ({ ok: true, value: await service.appReadState(context, input) }),
        appReadStates: async input => {
            requestedSources.push(...input.sources.map(s => ({ hostId: s.hostId, sessionId: s.sessionId })))
            return { ok: true, value: await service.appReadStates(context, input) }
        },
        appReadStateWrite: async input => ({ ok: true, value: await service.appReadStateWrite(context, input) }),
    }, {
        scope,
        deviceId: 'dev-2',
        routeForRow: () => route,
        headForRow: async () => ({ position: { kind: 'hhpi', epoch: 'ep-1', seq: 12 }, at: 1200 }),
    })

    try {
        await sync.refresh()
        for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve))
        assert.deepEqual(requestedSources, [{ hostId: machineId, sessionId: innerId }])
        assert.equal(sidebar.getSnapshot().seen[canonicalSingleId], 1200)
        assert.equal(sidebar.getSnapshot().readStatus[canonicalSingleId], 'ready')

        // Commit reading even if caller passes legacy hapi-remote: rowId
        sync.commitReading(legacyDoubleId, route, { kind: 'hhpi', epoch: 'ep-1', seq: 15 }, 1500)
        for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve))
        assert.equal((await service.appReadState(context, { source: route }))?.seen?.position.seq, 15)
        assert.equal(sidebar.getSnapshot().seen[canonicalSingleId], 1500)
    } finally {
        sync.dispose()
        service.close()
    }
})
