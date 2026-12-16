import { render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { fileAddressFor } from '@deepseek-ai/dsh-util-workspace-path'
import { AntigravityStepCards } from '../../src/client/antigravity-cards.tsx'
import { SourceMarkdown } from '../../src/client/source-markdown.tsx'
import { fileContext } from '../source-file-context-fixture.ts'

test('the official Markdown renderer in an artifact modal opens the clicked source file at its first line', async () => {
    const files = fileContext(), sessionId = files.owner.binding.target.sessionId as SessionId
    const openResourceIn = vi.fn(), sourceFiles = { resolve: async () => files }
    const ctx = {
        locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en' }) },
        fileDrag: { actions: {} }, sidebarRight: { openResourceIn },
        get: (service: string) => service === 'sourceFiles' ? sourceFiles : undefined,
        hhpiSessions: { captureWorkspaceAccess: () => ({
            scope: files.owner.scope, signal: new AbortController().signal, assertCurrent() {},
        }) },
    } as unknown as Context
    const path = '/source/报告 (1).md'
    const args = { Path: '/source/design.md', Content: '<file://' + path + '#L10-L20>', ArtifactMetadata: { Summary: 'Report' } }
    render(<AntigravityStepCards ctx={ctx} sessionId={sessionId} blocks={[
        { kind: 'tool-call', name: 'write_file', callId: 'report', argsRaw: JSON.stringify(args) },
    ]}/>)
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    const modal = await screen.findByRole('dialog', { name: 'design.md' })
    expect(modal).toBeVisible()
    await userEvent.click(await within(modal).findByRole('button', { name: /报告 \(1\)\.md/ }))
    expect(openResourceIn).toHaveBeenCalledWith(sessionId, fileAddressFor(sessionId, '/source', path), { params: { line: 10 } })
    expect(screen.queryByRole('dialog')).toBeNull()
})

test('SVG source dependencies are rejected before any byte read or blob allocation', async () => {
    const files = fileContext()
    const open = vi.spyOn(files.services.documents, 'open')
    open.mockImplementation(async document => ({
        resource: { target: files.owner.binding.target, document }, fileName: 'diagram.svg',
        mimeType: 'image/svg+xml', version: 'v1', text: null, writable: false, bytes: 25,
    }))
    const read = vi.spyOn(files.services.documents, 'bytes')
    render(<SourceMarkdown text="![architecture](diagram.svg)" context={files} documentPath="/source/readme.md"
        complete language="en" fileDrag={{} as never} openFile={vi.fn()}/>)
    await screen.findByRole('alert')
    expect(open).toHaveBeenCalledTimes(1)
    expect(read).not.toHaveBeenCalled()
    expect(document.querySelector('img[src^="blob:"]')).toBeNull()
})

test('streaming display math holds only the unfinished equation outside literal code', async () => {
    const { streamingMarkdown } = await import('../../src/client/source-markdown.tsx')
    const prefix = '~~~tex\n$$\n~~~\n`$$`\n$$x$$\n'
    expect(streamingMarkdown(prefix + '$$y', false)).toBe(prefix)
    expect(streamingMarkdown(prefix + '$$y$$', false)).toBe(prefix + '$$y$$')
    expect(streamingMarkdown(prefix + '$$y', true)).toBe(prefix + '$$y')
})
