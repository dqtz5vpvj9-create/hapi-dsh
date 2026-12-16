import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import type { WorkspacePaneNavigation } from '../src/client/pane-navigation.ts'
import { installSharedRightbar } from '../src/client/surface/shared-rightbar.tsx'

test('file opens use the focused session pane directly and preserve native calls outside it', () => {
    const calls: unknown[] = []
    const sidebar = {
        openResource(address: string) { calls.push(['native', address]) },
        openResourceIn(session: string, address: string, options?: unknown) { calls.push([session, address, options]) },
    }
    const pane = { openResource: (...args: unknown[]) => calls.push(args) } as unknown as WorkspacePaneNavigation
    const stop = installSharedRightbar({ get: () => sidebar } as unknown as Context, id => !id || id === 'here' ? pane : undefined)
    sidebar.openResourceIn('here', 'file', { params: { line: 7 } })
    sidebar.openResourceIn('other', 'file')
    sidebar.openResource('artifact')
    const brainAddr = 'dsh-resource://file/session/hhpi:eb3551ef:win-antigravity:antigravity:422f0f07/C:/Users/alice/.gemini/antigravity-cli/brain/422f0f07/np_verification_checklist.md'
    const bySession = installSharedRightbar({ get: () => sidebar } as unknown as Context, id => id === 'hhpi:eb3551ef:win-antigravity:antigravity:422f0f07' ? pane : undefined)
    sidebar.openResource(brainAddr)
    bySession()
    stop(); sidebar.openResource('file')
    assert.deepEqual(calls, [
        ['file', { params: { line: 7 } }],
        ['other', 'file', undefined],
        ['artifact', {}],
        [brainAddr, {}],
        ['native', 'file'],
    ])
})

test('a shared pane waits for both source services and an unmounted pane never acquires access', async t => {
    const { captureReadySourceWorkspace } = await import('../src/client/source-workspace-client.ts')
    const ctx = new Context(), active = new AbortController(), closed = new AbortController()
    t.after(() => ctx.fiber.dispose())
    const calls: string[] = []
    const mounted = captureReadySourceWorkspace(ctx, 'active', active.signal)
    const abandoned = captureReadySourceWorkspace(ctx, 'closed', closed.signal)
    ctx.reflect.provide('sourceFiles', {} as Context['sourceFiles'])
    closed.abort()
    await assert.rejects(abandoned, { name: 'AbortError' })
    assert.deepEqual(calls, [])
    const access = { signal: active.signal, scope: 'account', assertCurrent() {} }
    ctx.reflect.provide('hhpiSessions', { captureWorkspaceAccess(id: string) { calls.push(id); return access } } as Context['hhpiSessions'])
    assert.equal(await mounted, access)
    assert.deepEqual(calls, ['active'])
})
