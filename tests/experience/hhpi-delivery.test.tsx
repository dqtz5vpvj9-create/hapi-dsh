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
import type { SourceReceipt, SourceSession } from '../../src/remote/protocol.ts'

// Button presentation is the existing bounded UI fixture; delivery/state owners are real.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => (await import('../fixtures/native-task-primitives.tsx')).nativeTaskPrimitives)

afterEach(cleanup)
const metadata: SourceSession = { id: 'hhpi:machine:source:codex:thread', machineId: 'machine', sourceId: 'source', engine: 'codex', nativeId: 'thread', title: 'Synthetic source',
  cwd: '/synthetic', updatedAt: 1, status: 'idle', activeTurnId: null, pendingRequests: [], capabilities: { send: true, steer: false, cancel: false, approve: false, files: false } }

test('unconfirmed acceptance exposes the receipt until its message is observed', async () => {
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
    expect(await screen.findByRole('status')).toHaveTextContent('Synthetic native acceptance')
    expect(screen.getByRole('button', { name: '移除' })).toBeEnabled()
    expect(outbox.get(operation.operationId)).toBeDefined()
    outbox.observe(metadata.id, [{ type: 'event', event: { type: 'user/message', seq: SessionSeq(1), time: 1, surfaceOp: 'append',
      data: { id: MessageId('synthetic-message'), role: 'user', content: [{ type: 'text', text: operation.text }], source: { kind: 'user', rpcId: operation.operationId as SessionRequestId } } } }])
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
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
    expect(await screen.findByRole('alert')).toHaveTextContent('Synthetic permission refused')
    expect(screen.queryByText(operation.text)).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '移除' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument(); expect(calls).toBe(1)
  } finally { outbox.dispose() }
})

test('owner handoff can be dismissed without duplicating or resending the message', async () => {
  const operation = { sessionId: metadata.id, operationId: 'owner-receipt', kind: 'send' as const, text: '原执行端保存的完整消息' }
  const outbox = new RemoteOutbox(async request => ({ sessionId: request.sessionId, operationId: request.operationId, status: 'accepted',
    message: 'Saved by original owner', ownerAdmission: { localId: request.operationId, state: 'consumed' } }), undefined, undefined, memoryOperations)
  outbox.setStorage({ storage: localStorage, scope: 'dock-owner' })
  try {
    const ui = render(<SourceDeliveryStatus session={{ deliveries: outbox.view(metadata.id), discardSubmission: id => outbox.discard(id) }} zh/>)
    outbox.enqueue(operation); outbox.start(operation.operationId); outbox.acceptCatalog([metadata])
    await waitFor(() => expect(outbox.get(operation.operationId)?.state).toBe('owner-accepted'))
    expect(screen.getByRole('button', { name: '移除' })).toBeEnabled()
    expect(screen.queryByText(operation.text)).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Saved by original owner')
    expect(ui.container.querySelector('details')).toBeNull()
    expect(outbox.get(operation.operationId)?.operation.text).toBe(operation.text)
    expect(outbox.get(operation.operationId)?.attempts).toBe(1)
    await userEvent.click(screen.getByRole('button', { name: '移除' }))
    await waitFor(() => expect(ui.container).toBeEmptyDOMElement())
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
