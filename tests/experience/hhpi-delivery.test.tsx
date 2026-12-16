/** Real delivery dock and durable outbox; the source operation boundary is controlled. */
import { afterEach, expect, test, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import { SourceDeliveryStatus } from '../../src/client/remote-controls.tsx'
import { memoryOperations } from '../fixtures/operation-transactions.ts'
import { RemoteOutbox } from '../../src/client/remote-outbox.ts'
import { SourceDirectories } from '../../src/client/source-capabilities.ts'
import { CODEX_SKILL_REFERENCE, nativeReferencePart } from '../../src/client/remote-structured-input.ts'
import { RemoteSourceSession } from '../../src/client/remote-sessions.ts'
import { RemotePaneSession } from '../../src/client/remote-reading-session.ts'
import { RemoteSourceHistory } from '../../src/client/remote-history.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { HhpiRemoteApi } from '../../src/hhpi-api.ts'
import type { SourceOperation, SourceReceipt, SourceSession } from '../../src/remote/protocol.ts'

// Button presentation is the existing bounded UI fixture; delivery/state owners are real.
vi.mock('@deepseek-ai/dsh-api-session-controller/client', () => import('../fixtures/client-session-contract.ts'))
vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => (await import('../fixtures/native-task-primitives.tsx')).nativeTaskPrimitives)

afterEach(cleanup)
const metadata: SourceSession = { id: 'hhpi:machine:source:codex:thread', machineId: 'machine', sourceId: 'source', engine: 'codex', nativeId: 'thread', title: 'Synthetic source',
  cwd: '/synthetic', updatedAt: 1, status: 'idle', activeTurnId: null, pendingRequests: [], capabilities: { send: true, steer: false, cancel: false, approve: false, files: false } }

test('client-owned skill prompts resolve the catalog of the selected source before sending', async () => {
  const source: SourceSession = { ...metadata, id: 'hhpi:machine:agy:antigravity:thread', sourceId: 'agy', engine: 'antigravity',
    capabilities: { ...metadata.capabilities, queueOwner: 'client' } }
  const page = { session: source, epoch: 'epoch', version: 1, entries: [], before: null, after: null, hasBefore: false, hasAfter: false, context: [] }
  const history = new RemoteSourceHistory(source.id, { read: async () => page, async *changes() {} })
  const ref = '/synthetic/skills/review/SKILL.md'
  const nativeCall = vi.fn(async () => ({ ok: true, value: { status: 'accepted', result: {
    data: [{ skills: [{ name: 'review', path: ref, enabled: true }] }],
  } } }))
  const operate = vi.fn(async (op: SourceOperation) => ({ ok: true, value: { sessionId: source.id, operationId: op.operationId, status: 'accepted' } }))
  const api = { nativeCall, nativeCapabilities: async () => ({ ok: true, value: { methods: { 'skills/list': 'read' } } }),
    operate, read: async () => ({ ok: true, value: page }) } as unknown as HhpiRemoteApi
  const directories = new SourceDirectories(api, source.machineId, 'account', 1)
  const owner = new RemoteSourceSession(source.id as SessionId, source, history, api, undefined, directories)
  try {
    await owner.ready
    const skill = nativeReferencePart({ source: CODEX_SKILL_REFERENCE, ref, name: 'review', label: 'Review', description: '' })
    const content = [skill, { type: 'text' as const, text: 'please' }]
    const { requestId } = owner.beginSubmission({ content, text: 'Review please', mode: 'queue', attachments: [] })
    expect(await owner.prompt(content, 'queue', undefined, requestId)).toMatchObject({ ok: true })
    expect(nativeCall).toHaveBeenCalledWith({ sourceId: 'agy', method: 'skills/list', params: { cwds: [source.cwd] } }, expect.any(AbortSignal))
    expect(operate).toHaveBeenCalledWith(expect.objectContaining({ sessionId: source.id, operationId: requestId, text: '/review please' }))
  } finally { owner.dispose(); history.dispose(); directories.dispose() }
})

test('accepted delivery stays silent in the status bar while outbox retains it until its message is observed', async () => {
  const receipt = Promise.withResolvers<SourceReceipt>(), operation = { sessionId: metadata.id, operationId: 'receipt-wait', kind: 'send' as const, text: 'Synthetic saved text' }
  const outbox = new RemoteOutbox(() => receipt.promise, undefined, undefined, memoryOperations)
  outbox.setStorage({ storage: localStorage, scope: 'dock-ack' })
  try {
    render(<SourceDeliveryStatus session={{ deliveries: outbox.view(metadata.id), discardSubmission: id => outbox.discard(id) }} zh/>)
    outbox.enqueue(operation); outbox.start(operation.operationId)
    expect(outbox.get(operation.operationId)?.state).toBe('queued')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    outbox.acceptCatalog([metadata])
    await waitFor(() => expect(outbox.get(operation.operationId)?.state).toBe('sending'))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    receipt.resolve({ ...operation, status: 'accepted', message: 'Synthetic native acceptance' })
    await waitFor(() => expect(outbox.view(metadata.id).getSnapshot()[0]?.state).toBe('accepted'))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(outbox.get(operation.operationId)).toBeDefined()
    outbox.observe(metadata.id, [{ type: 'event', event: { type: 'user/message', seq: SessionSeq(1), time: 1, surfaceOp: 'append',
      data: { id: MessageId('synthetic-message'), role: 'user', content: [{ type: 'text', text: operation.text }], source: { kind: 'user', rpcId: operation.operationId as SessionRequestId } } } }])
    await waitFor(() => expect(outbox.get(operation.operationId)).toBeUndefined())
  } finally { outbox.dispose() }
})

test('a refused saved message explains its outcome and can be explicitly dismissed without another send', async () => {
  let calls = 0
  const operation = { sessionId: metadata.id, operationId: 'denied-dock', kind: 'send' as const, text: 'Synthetic denied text' }
  const outbox = new RemoteOutbox(async request => { calls++; return { sessionId: request.sessionId, operationId: request.operationId, status: 'rejected', message: 'Synthetic permission refused' } }, undefined, undefined, memoryOperations)
  outbox.setStorage({ storage: localStorage, scope: 'dock-denied' })
  try {
    render(<SourceDeliveryStatus session={{ deliveries: outbox.view(metadata.id), discardSubmission: id => outbox.discard(id) }} zh/>)
    outbox.enqueue(operation); outbox.start(operation.operationId); outbox.acceptCatalog([metadata])
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法确认消息发送状态。')
    expect(screen.getByRole('alert')).toHaveTextContent(`「${operation.text}」`)
    await userEvent.click(screen.getByRole('button', { name: '移除' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument(); expect(calls).toBe(1)
  } finally { outbox.dispose() }
})

test('owner handoff stays silent in the status bar while retaining the saved receipt', async () => {
  const operation = { sessionId: metadata.id, operationId: 'owner-receipt', kind: 'send' as const, text: '原执行端保存的完整消息' }
  const outbox = new RemoteOutbox(async request => ({ sessionId: request.sessionId, operationId: request.operationId, status: 'accepted',
    message: 'Saved by original owner', ownerAdmission: { localId: request.operationId, state: 'consumed' } }), undefined, undefined, memoryOperations)
  outbox.setStorage({ storage: localStorage, scope: 'dock-owner' })
  try {
    const ui = render(<SourceDeliveryStatus session={{ deliveries: outbox.view(metadata.id), discardSubmission: id => outbox.discard(id) }} zh/>)
    outbox.enqueue(operation); outbox.start(operation.operationId); outbox.acceptCatalog([metadata])
    await waitFor(() => expect(outbox.get(operation.operationId)?.state).toBe('owner-accepted'))
    expect(ui.container).toBeEmptyDOMElement()
    expect(outbox.get(operation.operationId)?.operation.text).toBe(operation.text)
    expect(outbox.get(operation.operationId)?.attempts).toBe(1)
  } finally { outbox.dispose() }
})

test('an uncertain send can be dismissed while an observed receipt needs no action', async () => {
  const discard = vi.fn()
  const operation = { sessionId: metadata.id, operationId: 'waiting-for-receipt', kind: 'send' as const, text: 'continue' }
  const waiting = { operation, state: 'confirming' as const, message: 'Connection closed before acknowledgement', attempts: 1, createdAt: 1, retryAt: 0 }
  const observed = { ...waiting, operation: { ...operation, operationId: 'seen' }, state: 'accepted' as const,
    receipt: { sessionId: metadata.id, operationId: 'seen', status: 'accepted' as const, message: 'Already in transcript', observed: { epoch: 'epoch', seq: 3 } } }
  const rows = [waiting, observed]
  render(<SourceDeliveryStatus session={{ deliveries: { subscribe: () => () => {}, getSnapshot: () => rows }, discardSubmission: discard }} zh={false}/>)
  expect(screen.getByRole('status')).toHaveTextContent(waiting.message)
  await userEvent.click(screen.getByRole('button', { name: 'Remove' }))
  expect(discard).toHaveBeenCalledExactlyOnceWith(operation.operationId)
})

test('an indeterminate message shows the Chinese delivery explanation and independent resend and remove actions', async () => {
  const operation = { sessionId: metadata.id, operationId: 'interrupted', kind: 'send' as const, text: '甲'.repeat(39) + '🙂截断内容' }
  const rows = [{ operation, state: 'confirming' as const, message: 'The source operation may have been dispatched. It will not be retried automatically.',
    createdAt: 1, retryAt: Infinity, attempts: 4 }]
  const resendSubmission = vi.fn(async () => {}), discardSubmission = vi.fn()
  const session = { deliveries: { getSnapshot: () => rows, subscribe: () => () => {} }, resendSubmission, discardSubmission }
  const ui = render(<SourceDeliveryStatus session={session} zh/>)
  expect(screen.getByRole('status')).toHaveTextContent('尚未确认上一条消息是否送达，你仍可发送新消息。')
  expect(screen.getByRole('status')).toHaveTextContent('「' + '甲'.repeat(39) + '🙂…」')
  expect(screen.getByRole('status')).not.toHaveTextContent('截断内容')
  expect(screen.queryByText(rows[0]!.message)).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: '重新发送' }))
  expect(resendSubmission).toHaveBeenCalledExactlyOnceWith(operation.operationId)
  expect(discardSubmission).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: '移除' }))
  expect(discardSubmission).toHaveBeenCalledExactlyOnceWith(operation.operationId)
  ui.rerender(<SourceDeliveryStatus session={session} zh={false}/>)
  expect(screen.getByRole('status')).toHaveTextContent('Delivery is unconfirmed. You can still send new messages.')
  expect(screen.getByRole('button', { name: 'Resend' })).toBeEnabled()
})

test.each(['send', 'steer'] as const)('resending %s through a pane preserves content and creates one fresh operation', async kind => {
  const source = { ...metadata, activeTurnId: 'original-turn', status: 'running' as const,
    capabilities: { ...metadata.capabilities, files: true, images: true, steer: true } }
  const saved: SourceOperation = { sessionId: source.id, operationId: 'original-request', kind, text: '图片和文件',
    images: [{ mediaType: 'image/png', data: 'cG5n' }], files: [crypto.randomUUID()], ...(kind === 'steer' ? { turnId: source.activeTurnId } : {}) }
  const calls: SourceOperation[] = []
  const outbox = new RemoteOutbox(async request => {
    calls.push(request)
    return { sessionId: source.id, operationId: request.operationId, status: calls.length === 1 ? 'indeterminate' : 'accepted', message: 'Source receipt' }
  }, undefined, undefined, memoryOperations)
  outbox.setStorage({ storage: localStorage, scope: 'resend-' + kind })
  const history = new RemoteSourceHistory(source.id, { read: async () => ({ session: source, epoch: 'epoch', version: 1,
    entries: [], before: null, after: null, hasBefore: false, hasAfter: false, context: [] }), async *changes() {} })
  const owner = new RemoteSourceSession(source.id as SessionId, source, history, {} as HhpiRemoteApi, outbox)
  const pane = new RemotePaneSession(owner, Promise.resolve({} as SessionBinding), 'original-pane')
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close() {} }))
  try {
    await owner.ready; outbox.acceptCatalog([source]); await outbox.admit(saved); outbox.start(saved.operationId)
    await waitFor(() => expect(outbox.get(saved.operationId)?.receipt?.status).toBe('indeterminate'))
    await Promise.all([pane.resendSubmission(saved.operationId), pane.resendSubmission(saved.operationId)])
    await waitFor(() => expect(calls).toHaveLength(2))
    const fresh = calls[1]!
    expect(fresh.operationId).not.toBe(saved.operationId)
    expect(fresh).toEqual({ ...saved, operationId: fresh.operationId })
    expect(outbox.get(saved.operationId)).toBeUndefined()
  } finally { pane.dispose(); owner.dispose(); history.dispose(); outbox.dispose() }
})

test('rejected and parked deliveries remain actionable in the dock without a transcript bubble', async () => {
  const respond = async (op: SourceOperation): Promise<SourceReceipt> => ({ sessionId: metadata.id, operationId: op.operationId,
    status: op.operationId === 'denied' ? 'rejected' : 'indeterminate', message: 'Synthetic result' })
  const outbox = new RemoteOutbox(respond, respond, undefined, memoryOperations)
  outbox.setStorage({ storage: localStorage, scope: 'dock-only' })
  const history = new RemoteSourceHistory(metadata.id, { read: async () => ({ session: metadata, epoch: 'epoch', version: 1,
    entries: [], before: null, after: null, hasBefore: false, hasAfter: false, context: [] }), async *changes() {} })
  const owner = new RemoteSourceSession(metadata.id as SessionId, metadata, history, {} as HhpiRemoteApi, outbox)
  try {
    await owner.ready
    outbox.acceptCatalog([metadata])
    for (const id of ['denied', 'parked']) {
      outbox.enqueue({ operationId: id, sessionId: metadata.id, kind: 'send', text: id })
      outbox.start(id)
      await waitFor(() => expect(outbox.get(id)?.receipt).toBeDefined())
    }
    expect(owner.getSnapshot().pendingSubmissions.map(entry => entry.requestId)).toEqual(['parked'])
    for (let attempts = 2; attempts <= 4; attempts++) {
      outbox.retry('parked')
      await waitFor(() => expect(outbox.get('parked')?.attempts).toBe(attempts))
    }
    expect(outbox.get('parked')?.retryAt).toBe(Infinity)
    expect(owner.getSnapshot().pendingSubmissions).toEqual([])
    render(<SourceDeliveryStatus session={owner} zh/>)
    expect(screen.getAllByRole('button', { name: '重新发送' })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: '移除' })).toHaveLength(2)
  } finally { owner.dispose(); history.dispose(); outbox.dispose() }
})
