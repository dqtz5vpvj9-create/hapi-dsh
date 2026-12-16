import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { build } from 'esbuild'
import type { Context } from '@deepseek-ai/cordis'
import type { SourceSession } from '../src/remote/protocol.ts'
import type { RemoteSourceSession } from '../src/client/remote-sessions.ts'
import type { NativeActionRecord } from '../src/client/remote-operation-contracts.ts'

// Render the real action menu. RPC capabilities and the DSH button primitive are the boundaries.
test('all four authorized Codex actions are enabled, with only outstanding intents blocked', async t => {
    const require = createRequire(import.meta.url)
    const { JSDOM } = require('jsdom') as { JSDOM: new (html: string) => { window: Window & typeof globalThis } }
    const dom = new JSDOM('<main></main>')
    for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key)
        Object.defineProperty(globalThis, key, { configurable: true, value })
        t.after(() => { if (previous) Object.defineProperty(globalThis, key, previous); else Reflect.deleteProperty(globalThis, key) })
    }
    const script = await build({ entryPoints: ['src/client/remote-codex-actions.tsx'], bundle: true, packages: 'external',
        platform: 'node', format: 'cjs', write: false })
    const module = { exports: {} as typeof import('../src/client/remote-codex-actions.tsx') }
    new Function('require', 'module', 'exports', script.outputFiles[0]!.text)(
        (id: string) => id === '@deepseek-ai/dsh-client-ui-primitives' ? { Button: 'button' } : require(id), module, module.exports)
    const root = createRoot(dom.window.document.querySelector('main')!)
    const metadata = { id: 'hhpi:machine:source:codex:test', status: 'idle', codex: { model: 'fixture' } } as SourceSession
    const methods = {
        ...Object.fromEntries(['thread/settings/update', 'thread/compact/start', 'review/start', 'thread/fork'].map(method => [method, 'write'])),
        'collaborationMode/list': 'read',
    }
    let records: NativeActionRecord[] = [], notify = () => {}
    let collabModes: Array<{ mode: string; id: string }> = [{ mode: 'default', id: 'default' }, { mode: 'plan', id: 'plan' }]
    const session = { sourceDirectory: () => ({ capabilities: async () => ({ methods }), list: async () => collabModes }),
        nativeActions: { view: () => ({ getSnapshot: () => records, subscribe: (fn: () => void) => { notify = fn; return () => {} } }) } } as unknown as RemoteSourceSession
    const button = (label: string) => [...dom.window.document.querySelectorAll('button')].find(item => item.textContent === label)
    try {
        await act(async () => { root.render(createElement(module.exports.CodexActions, { ctx: { get: () => undefined } as unknown as Context, metadata, session, zh: true })) })
        for (const label of ['切换为规划模式', '压缩上下文', '审查未提交更改', '分支会话']) assert.equal(button(label)?.disabled, false, label)
        records = [{ intent: 'compact', phase: 'confirming' }, { intent: 'fork', phase: 'accepted' }] as NativeActionRecord[]
        await act(() => notify())
        assert.equal(button('压缩上下文')?.disabled, true)
        assert.equal(button('分支会话')?.disabled, false)
        assert.equal(dom.window.document.querySelectorAll('[role=status]').length, 1)

        const acpMeta = { id: 'hhpi:machine:source:antigravity:acp', engine: 'antigravity', status: 'idle', agent: { provider: 'antigravity', model: 'gemini-4', mode: 'plan' } } as unknown as SourceSession
        await act(async () => { root.render(createElement(module.exports.CodexActions, { ctx: { get: () => undefined } as unknown as Context, metadata: acpMeta, session, zh: true })) })
        assert.equal(button('切换为执行模式')?.disabled, false)

        collabModes = [{ mode: 'default', id: 'default' }]
        const claudeMeta = { id: 'hhpi:machine:source:claude:acp', engine: 'claude', status: 'idle', agent: { provider: 'claude', model: 'claude-sonnet' } } as unknown as SourceSession
        await act(async () => { root.render(createElement(module.exports.CodexActions, { ctx: { get: () => undefined } as unknown as Context, metadata: claudeMeta, session, zh: true })) })
        assert.equal(Boolean(button('切换为规划模式')), false, 'Claude must not expose Plan toggle when unsupported')
    } finally { await act(() => root.unmount()); dom.window.close() }
})
