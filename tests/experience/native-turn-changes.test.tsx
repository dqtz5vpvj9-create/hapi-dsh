import { fireEvent, render } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { createElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { WorkspaceReviewLink } from '../../src/client/source-transcript.tsx'
import { hostRequestUrl } from '../../src/client/federation.tsx'

test('review opens the official DSH resource for this exact turn and routes file reads to its owner', () => {
    const sessionId = 'hhpi:win:source:antigravity:test' as SessionId
    const openResourceIn = vi.fn()
    const ctx = { sidebarRight: { openResourceIn }, locale: { subscribe: () => () => {}, getSnapshot: () => ({active:'zh'}) } } as unknown as Context
    const view = render(createElement(WorkspaceReviewLink, {ctx, sessionId, turn: 3, changes: {seq: 42, total: 2, added: 7, deleted: 1}}))
    const button = view.getByRole('button')
    expect(button.textContent).toContain('2 个文件')
    fireEvent.click(button)
    expect(openResourceIn).toHaveBeenCalledWith(sessionId, 'dsh-resource://changes-review/session/' + encodeURIComponent(sessionId) + '/42/3')
    const origin = 'https://test.example'
    const base = '/hapi-dsh/machine/remote/'
    for (const method of ['summary', 'diff']) {
        const route = 'changes.' + method + '?sessionId=' + encodeURIComponent(sessionId) + '&seq=42&index=0'
        expect(hostRequestUrl(base, 'api/' + route, origin)).toBe(origin + base + 'api/hhpi/' + route)
        expect(hostRequestUrl('/', 'api/' + route, origin)).toBe(origin + '/api/hhpi/' + route)
    }
    expect(hostRequestUrl(base, 'api/changes.summary?sessionId=ordinary', origin)).toBe(origin + base + 'api/changes.summary?sessionId=ordinary')
})
