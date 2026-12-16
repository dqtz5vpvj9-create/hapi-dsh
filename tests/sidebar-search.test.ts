import assert from 'node:assert/strict'
import test from 'node:test'
import { buildSidebarSearchIndex, compareSidebarSearch, type SidebarSearchRow } from '../src/workspace/sidebar-search.ts'
import { sessionLocation } from '../src/client/controller.ts'
import { isInternalIdentifier } from '../src/client/locales.ts'
import { KnownSessionTitles, paneTitle, windowTitle } from '../src/workspace/presentation.ts'

test('source names, machine labels, and engine identities outrank incidental title substrings', () => {
    const row = (id: string, displayTitle: string, hostLabel: string): SidebarSearchRow => ({
        id: id as SidebarSearchRow['id'], sourceSessionId: id, displayTitle, hostLabel, updatedAt: 0,
    })
    const source = row('hhpi:m:win-native:claude:a', 'New task', 'Windows native source')
    const other = row('hhpi:m:unix:codex:b', 'Darwin windowsill claudesque', 'Laptop')
    const rows = [other, source]
    for (const query of ['win', 'windows', 'claude', 'win-native']) {
        const index = buildSidebarSearchIndex(rows, query, sessionLocation)
        assert.equal(rows.filter(row => index.matchedIds.has(row.id)).sort((a, b) => compareSidebarSearch(a, b, index))[0], source)
    }
})

test('restored panes keep readable titles while the catalog is missing or contains route identifiers', () => {
    const values = new Map<string, string>()
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) } }
    const titles = new KnownSessionTitles('account', storage)
    const id = 'hapi-remote:work:hhpi%3Amachine%3Asource'
    const opened = new Set([id])
    titles.remember(id, 'Release notes', opened)
    for (let i = 0; i < 450; ++i) titles.remember(String(i), 'Session ' + i, opened)
    for (const raw of [id, 'HHPI%3aroute', 'hhpi:source', 'hapi-source%3Aroute', 'hapi-codex-' + 'a'.repeat(32)]) {
        assert.equal(isInternalIdentifier(raw), true)
        titles.remember(id, raw, opened)
        const root = { type: 'pane', id: 'pane', resource: { kind: 'chat', sessionId: raw } } as const
        assert.equal(windowTitle({ id: 'win', name: 'Window', root }, root.id, {}, 'Untitled'), 'Untitled')
    }
    titles.save()
    assert.equal(JSON.parse(values.get('hapi.session-titles.v1')!).titles.length, 400)
    const cached = new KnownSessionTitles('account', storage).get(id)
    assert.equal(cached, 'Release notes')
    const root = { type: 'pane', id: 'pane', resource: { kind: 'chat', sessionId: id } } as const
    assert.equal(paneTitle(root, {}, 'Untitled', { pane: cached! }), 'Release notes')
    // Generic engine fallback labels must not overwrite remembered real titles.
    titles.remember(id, 'Antigravity', opened)
    assert.equal(titles.get(id), 'Release notes')
    assert.equal(paneTitle(root, { [id]: { id: id as never, displayTitle: 'Antigravity', title: 'Antigravity', cwd: '/', updatedAt: 0, hostId: 'local', hostLabel: 'Local', hostOnline: true, sourceSessionId: id, archived: false, pinned: false, running: false, blank: false, retainedBy: {} } }, 'Untitled', { pane: cached! }), 'Release notes')
    assert.equal(new KnownSessionTitles('other account', storage).get(id), undefined)
})
