import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { graphPlatform } from '../src/client/runtime-slots.ts'

test('packaged graph Slot core preserves delegated renderer injections independently of the shell', async () => {
    const path = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-client-ui-slots/client')
    const manifest: Awaited<ReturnType<typeof graphPlatform>> = []
    new Function('window', readFileSync(path, 'utf8'))({ __ModuleLoader__: { load: manifest.push.bind(manifest) } })
    const { SlotCore } = manifest[0]!.factory(null as never) as typeof import('@deepseek-ai/dsh-client-ui-slots/client')
    const core = new SlotCore()
    core.register({ name: 'root', children: { 'conversation.chat.node': { kind: 'keyed', scope: 'session' } } } as never, (() => null) as never)
    const presentation = { getSnapshot: () => 'complete', subscribe: () => () => {} }
    const fileMentions = () => 'file navigation'
    core.register({ name: 'conversation.chat.node', key: 'assistant-step',
        inject: () => ({ hooks: { presentation }, fileMentions }) } as never, (() => null) as never)
    const original = core.entries('conversation.chat.node')[0]!
    core.register({ name: 'conversation.chat.node', key: 'assistant-step', priority: -1, delegate: original } as never, (() => null) as never)
    const active = core.entries('conversation.chat.node')[0]!
    assert.equal(active.delegate, original)
    const injected = active.delegate!.inject!()
    assert.equal(injected.fileMentions, fileMentions)
    assert.equal((injected.hooks as { presentation: unknown }).presentation, presentation)
})

test('RC2 panes share the host React dispatcher and register UI slots through the pane graph', async () => {
    const imports = new Map<string, object>()
    const platform = await graphPlatform({ modules: { async import(id: string) {
        const value = { id }; imports.set(id, value); return value
    } } } as never)
    assert.equal(platform.some(item => item.id.includes('ui-slots')), false)
    const entry = platform.find(item => item.id === '@deepseek-ai/dsh-client-ui-react')!
    assert.equal(entry.factory(null as never), imports.get(entry.id))
    for (const id of ['react', 'react-dom/client', 'react/jsx-runtime']) {
        assert.ok(imports.has(id))
        assert.equal(entry.provides![id]!(null as never), imports.get(id))
    }
})
