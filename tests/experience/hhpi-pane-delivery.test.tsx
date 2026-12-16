/** Production Pane, owner, outbox and delivery UI; only source RPC/storage are bounded fixtures. */
import { fileContext } from '../source-file-context-fixture.ts'
import { SharedResourcePane } from '../../src/client/surface/shared-resource-pane.tsx'
import { sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { expect, test, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { SourceDeliveryStatus } from '../../src/client/remote-controls.tsx'
import { RemoteOutbox } from '../../src/client/remote-outbox.ts'
import { RemoteSourceHistory } from '../../src/client/remote-history.ts'
import { RemoteSourceSession as Owner } from '../../src/client/remote-sessions.ts'
import { RemotePaneSession as Pane } from '../../src/client/remote-reading-session.ts'
import type { SourcePage, SourceSession } from '../../src/remote/protocol.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { HhpiRemoteApi } from '../../src/hhpi-api.ts'
import { memoryOperations } from '../fixtures/operation-transactions.ts'

// Load the pinned public event/lifecycle contract without installing the whole Client graph.
vi.mock('@deepseek-ai/dsh-api-session-controller/client', () => import('../fixtures/client-session-contract.ts'))
vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => ({ ...(await import('../fixtures/native-task-primitives.tsx')).nativeTaskPrimitives,
  MarkdownDelegateProvider: ({ children }: { children: import('react').ReactNode }) => children,
  MarkdownText: ({ text }: { text: string }) => <div data-testid="markdown">{text}</div>,
}))

test('a staged control can be continued from its Pane and still dispatches only the original request', async () => {
  const source: SourceSession = { id: 'hhpi:machine:source:codex:thread', machineId: 'machine', sourceId: 'source', engine: 'codex', nativeId: 'thread',
    title: 'Synthetic source', cwd: '/synthetic', updatedAt: 1, status: 'waiting', activeTurnId: 'turn',
    pendingRequests: [{ id: 'approval', method: 'item/commandExecution/requestApproval', turnId: 'turn', itemId: null, params: {} }],
    capabilities: { send: true, steer: true, cancel: true, approve: true, files: false } }
  const page: SourcePage = { session: source, epoch: 'epoch', version: 1, entries: [], before: null, after: null, hasBefore: false, hasAfter: false, context: [] }
  const calls: string[] = []
  const outbox = new RemoteOutbox(async request => {
    calls.push(request.requestId!)
    return { sessionId: request.sessionId, operationId: request.operationId, status: 'accepted', message: 'Accepted' }
  }, undefined, undefined, memoryOperations)
  outbox.setStorage({ storage: localStorage, scope: 'pane-approval' })
  outbox.enqueue({ sessionId: source.id, operationId: 'original', kind: 'approve', requestId: 'approval', decision: 'accept' })
  outbox.acceptCatalog([source])
  const history = new RemoteSourceHistory(source.id, { read: async () => page, async *changes() {} })
  const owner = new Owner(source.id as SessionId, source, history, {} as HhpiRemoteApi, outbox)
  const pane = new Pane(owner, Promise.resolve({} as SessionBinding), 'pane')
  try {
    await owner.ready
    render(<SourceDeliveryStatus session={pane} zh/>)
    expect(calls).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: '继续发送' }))
    await waitFor(() => expect(calls).toEqual(['approval']))
    expect(screen.queryByRole('button', { name: '继续发送' })).not.toBeInTheDocument()
  } finally { pane.dispose(); owner.dispose(); history.dispose(); outbox.dispose() }
})

test.each(['full', 'restricted', 'reclaimed'] as const)('a %s local journal still dispatches exactly the admitted operation', async mode => {
  const session: SourceSession = { id: 'hhpi:machine:source:codex:thread', machineId: 'machine', sourceId: 'source', engine: 'codex', nativeId: 'thread',
    title: 'Synthetic', cwd: '/', updatedAt: 1, status: 'idle', activeTurnId: null, pendingRequests: [],
    capabilities: { send: true, steer: false, cancel: false, approve: false, files: false } }
  const send = vi.fn(async (operation: { operationId: string; sessionId: string }) => ({
    ...operation, status: 'accepted' as const, message: 'accepted',
  }))
  const outbox = new RemoteOutbox(send, undefined, undefined, memoryOperations)
  const orphan = 'hapi-dsh:host:synthetic:pane:obsolete:unused'
  try {
    if (mode !== 'restricted') {
      localStorage.setItem(orphan, 'synthetic')
      const original = Storage.prototype.setItem
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
        if (mode === 'full' || this.getItem(orphan)) throw new DOMException('Quota', 'QuotaExceededError')
        original.call(this, key, value)
      })
      outbox.setStorage({ storage: localStorage, scope: 'synthetic-quota' })
    }
    outbox.acceptCatalog([session])
    const op = { operationId: 'quota-' + mode, sessionId: session.id, kind: 'send' as const, text: 'Synthetic' }
    const entry = await outbox.enqueue(op)
    expect(!!entry.volatile).toBe(mode === 'restricted')
    expect(localStorage.getItem(orphan)).toBeNull()
    outbox.start(op.operationId)
    await waitFor(() => expect(outbox.get(op.operationId)?.state).toBe('accepted'))
    expect(send.mock.calls.map(([request]) => request.operationId)).toEqual([op.operationId])
  } finally { outbox.dispose(); vi.restoreAllMocks(); localStorage.clear() }
})

test('a shared source pane highlights the linked line, switches back to Markdown and releases a revoked document', async () => {
  const { act } = await import('@testing-library/react')
  const context = fileContext(), target = context.owner.binding.target
  const read = vi.fn(async (document: Parameters<typeof context.services.documents.open>[0]) => ({
    resource: { target, document }, fileName: 'readme.md', mimeType: 'text/markdown', text: '# Intro\nlinked line',
    writable: true, version: '1', bytes: 19,
  }))
  context.services.documents.open = read
  const access = new AbortController(), resolve = vi.fn(async () => context)
  const ctx = { get: (name: string) => ['sourceFiles', 'hhpiSessions'].includes(name) || undefined, fileDrag: { actions: {} }, sourceFiles: { resolve }, locale: { getSnapshot: () => ({ active: 'en' }) },
    hhpiSessions: { captureWorkspaceAccess: () => ({ signal: access.signal, scope: context.owner.scope, assertCurrent() {} }) } }
  render(<SharedResourcePane ctx={ctx as never} {...target} address={sessionFileAddress(target.sessionId, 'docs/readme.md')} line={2}
    guard={() => () => {}} focusConversation={() => 'chat'} open={vi.fn()}/>)
  expect((await screen.findByText('linked line')).tagName).toBe('MARK')
  await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
  expect(screen.getByTestId('markdown')).toHaveTextContent('linked line')
  expect(screen.getByRole('button', { name: 'Edit' })).toBeEnabled()
  expect(resolve).toHaveBeenCalledOnce()
  expect(read.mock.calls[0]?.[0]).toEqual({ kind: 'file', path: 'docs/readme.md' })
  act(() => access.abort())
  expect(screen.queryByTestId('markdown')).toBeNull()
  expect(screen.getByRole('alert')).toBeVisible()
})

test.each(['pending', 'failed', 'pptx'] as const)('source path and original download are independent of a %s preview', async mode => {
  const context = fileContext(), target = context.owner.binding.target, access = new AbortController()
  const name = mode === 'pptx' ? '图解 实操.pptx' : '图解 实操.pdf', path = '/source/day1/' + name
  const open = vi.fn(async (): Promise<never> => {
    if (mode === 'failed') throw new Error('Preview failed')
    return new Promise(() => {})
  })
  context.services.documents.open = open
  const bytes = vi.spyOn(context.services.documents, 'bytes')
  const fetchFile = vi.fn(async (_url: string) => new Response(new Uint8Array([80, 75]), { headers: { 'content-length': '2' } }))
  const ctx = { get: () => true, locale: { getSnapshot: () => ({ active: 'zh-CN' }) },
    sourceFiles: { resolve: async () => ({ ...context, transport: { hostId: target.hostId, fetch: fetchFile } }) },
    hhpiSessions: { captureWorkspaceAccess: () => ({ signal: access.signal, scope: context.owner.scope, assertCurrent() {} }) } }
  const links: string[] = []
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { links.push(this.download) })
  class DownloadURL extends URL {
    static override createObjectURL() { return 'blob:original' }
    static override revokeObjectURL() {}
  }
  vi.stubGlobal('URL', DownloadURL)
  try {
    render(<SharedResourcePane ctx={ctx as never} {...target} address={sessionFileAddress(target.sessionId, path)}
      guard={() => () => {}} focusConversation={() => 'chat'} open={vi.fn()}/>)
    expect(screen.getByText(path)).toBeVisible()
    const button = screen.getByRole('button', { name: '下载原件' })
    expect(button).toBeEnabled()
    if (mode === 'failed') await screen.findByRole('alert')
    if (mode === 'pptx') await screen.findByText(/暂不支持预览/)
    if (mode === 'pending') expect(screen.getByText('正在打开文件…')).toBeVisible()
    expect(fetchFile).not.toHaveBeenCalled()
    await userEvent.click(button)
    await waitFor(() => expect(links).toEqual([name]))
    const url = new URL(fetchFile.mock.calls[0]![0], 'https://host.test')
    expect(url.pathname).toBe('/api/hhpi/workspace/download')
    expect(Object.fromEntries(url.searchParams)).toEqual({ sessionId: target.sessionId, path })
    expect(open).toHaveBeenCalledTimes(mode === 'pptx' ? 0 : 1)
    expect(bytes).not.toHaveBeenCalled()
  } finally { click.mockRestore(); vi.unstubAllGlobals() }
})

test('a foreign session file cannot expose a download action or path', async () => {
  const target = fileContext().owner.binding.target
  const ctx = { locale: { getSnapshot: () => ({ active: 'en' }) } }
  render(<SharedResourcePane ctx={ctx as never} {...target} address={sessionFileAddress('other', '/private/report.pptx')}
    guard={() => () => {}} focusConversation={() => 'chat'} open={vi.fn()}/>)
  await screen.findByRole('alert')
  expect(screen.queryByText('/private/report.pptx')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Download original' })).toBeNull()
})

test('a failed download can retry and the in-flight retry survives preview completion', async () => {
  const { act } = await import('@testing-library/react')
  const pending = Promise.withResolvers<void>(), transfer = Promise.withResolvers<void>()
  const path = 'guide.md', sessionId = 'dsh-session-1'
  const read = async () => {
    await pending.promise
    return { ok: true, value: { absolutePath: '/repo/guide.md', version: 'v1', text: '# Guide', offset: 1, lines: 1, eof: true } }
  }
  const readBytes = vi.fn().mockRejectedValueOnce(new Error('Network error')).mockImplementationOnce(async () => {
    await transfer.promise
    return { ok: true, value: { data: new Uint8Array([1]), bytes: 1, offset: 0, eof: true } }
  })
  const ctx = { locale: { getSnapshot: () => ({ active: 'en' }) }, remote: { workspaceFiles: { read, readBytes } } }
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL() { return 'blob:original' }
    static override revokeObjectURL() {}
  })
  try {
    render(<SharedResourcePane ctx={ctx as never} hostId="local" sessionId={sessionId} address={sessionFileAddress(sessionId, path)}
      guard={() => () => {}} focusConversation={() => 'chat'} open={vi.fn()}/>)
    const button = screen.getByRole('button', { name: 'Download original' })
    await userEvent.click(button)
    await screen.findByRole('alert')
    expect(button).toBeEnabled()
    await userEvent.click(button)
    await act(async () => pending.resolve())
    expect(await screen.findByText('/repo/guide.md')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Cancel download' })).toBeEnabled()
    await act(async () => transfer.resolve())
    await waitFor(() => expect(click).toHaveBeenCalledOnce())
    expect(screen.getByRole('link', { name: 'Download original' })).toHaveAttribute('download', path)
  } finally { click.mockRestore(); vi.unstubAllGlobals() }
})
