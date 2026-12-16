/** Real question component; the source operation is a controlled boundary. */
import { act, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'
import { SourceNativeQuestion } from '../../src/client/remote-native-question.tsx'
import { SourceApprovalControl } from '../../src/client/remote-controls.tsx'
import type { SourceApproval, SourceOperation, SourceReceipt } from '../../src/remote/protocol.ts'
vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => (await import('../fixtures/native-task-primitives.tsx')).nativeTaskPrimitives)
const request: SourceApproval = { id: 'native-question', method: 'item/tool/requestUserInput', turnId: 'turn', itemId: 'item', params: { questions: [{ id: 'choice', header: 'Choice', question: 'Which option?', options: [{ label: 'First', description: 'One' }, { label: 'Second', description: 'Two' }] }] } }
test('human answers retain native question IDs and cannot be submitted twice while pending', async () => {
  const pending = Promise.withResolvers<SourceReceipt>()
  const session = { sessionId: 'hhpi:a:b:codex:thread', operate: vi.fn((_request: SourceOperation) => pending.promise) }
  render(<SourceNativeQuestion session={session} request={request} zh={false}/>)
  const secondOption = screen.getByRole('radio', { name: /Second/ })
  await userEvent.click(secondOption)
  expect(secondOption).toBeChecked()
  await userEvent.click(screen.getByRole('button', { name: 'Submit answers' }))
  expect(screen.getByRole('button', { name: 'Submit answers' })).toBeDisabled()
  await waitFor(() => expect(session.operate).toHaveBeenCalledTimes(1))
  expect(session.operate.mock.calls[0]![0]).toMatchObject({ sessionId: session.sessionId, requestId: request.id, response: { answers: { choice: { answers: ['Second'] } } } })
  await act(async () => pending.resolve({ sessionId: session.sessionId, operationId: 'answer', status: 'indeterminate', message: 'Waiting for native confirmation' }))
  expect(screen.getByRole('status')).toHaveTextContent('Waiting for confirmation…')
  expect(session.operate).toHaveBeenCalledTimes(1)
})

test('free answers keep exact question IDs and an old card cannot answer a changed source request', async () => {
  const user = userEvent.setup(), pending: SourceApproval[] = [{ ...request, params: { questions: [{ id: 'free-id', header: 'Reply', question: 'Explain your choice', isOther: true, options: [{ label: 'Yes' }] }] } }]
  const session = { sessionId: 'hhpi:a:b:codex:thread', operate: vi.fn(async (_value: SourceOperation) => ({ sessionId: 'hhpi:a:b:codex:thread', operationId: 'same', status: 'accepted' as const, message: 'resolved' })), metadata: { getSnapshot: () => ({ pendingRequests: pending }) } }
  const view = render(<SourceNativeQuestion session={session} request={pending[0]!} zh={false}/> )
  await user.type(screen.getByRole('textbox', { name: 'Reply' }), 'My own detailed answer')
  expect(screen.getByRole('textbox', { name: 'Reply' })).toHaveValue('My own detailed answer')
  pending.length = 0
  await user.click(screen.getByRole('button', { name: 'Submit answers' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('resolved or changed')
  expect(session.operate).not.toHaveBeenCalled()
  const next = { ...request, id: 'new-question', params: { questions: [{ id: 'free-id', header: 'Reply', question: 'New question', isOther: true }] } }
  pending.push(next)
  view.rerender(<SourceNativeQuestion session={session} request={next} zh={false}/> )
  expect(screen.getByRole('textbox', { name: 'Reply' })).toHaveValue('')
  await user.type(screen.getByRole('textbox', { name: 'Reply' }), 'Fresh answer')
  await user.click(screen.getByRole('button', { name: 'Submit answers' }))
  await waitFor(() => expect(session.operate).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'new-question', response: { answers: { 'free-id': { answers: ['user_note: Fresh answer'] } } } })))
})

test('an uncertain structured answer checks its original payload and never offers a replacement answer', async () => {
  const user = userEvent.setup(), operate = vi.fn(async (_value: SourceOperation) => ({ sessionId: 'hhpi:a:b:codex:thread', operationId: 'original', status: 'indeterminate' as const, message: 'Awaiting original answer' }))
  render(<SourceNativeQuestion session={{ sessionId: 'hhpi:a:b:codex:thread', operate }} request={request} zh={false}/> )
  const secondOption = screen.getByRole('radio', { name: /Second/ })
  await user.click(secondOption)
  expect(secondOption).toBeChecked()
  await user.click(screen.getByRole('button', { name: 'Submit answers' }))
  expect(await screen.findByRole('status')).toHaveTextContent('Waiting for confirmation…')
  expect(screen.getByRole('radio', { name: /First/ })).toBeDisabled()
  await user.click(screen.getByRole('button', { name: 'Check original answer' }))
  await waitFor(() => expect(operate).toHaveBeenCalledTimes(2))
  expect(operate.mock.calls[1]?.[0]).toEqual(operate.mock.calls[0]?.[0])
})

test('additional permissions show their actual scope, strip null branches, and support turn or session grant', async () => {
  const operate = vi.fn(async (_value: SourceOperation) => ({ sessionId: 'hhpi:a:b:codex:thread', operationId: 'permission', status: 'accepted' as const, message: 'resolved' }))
  const permissions = { network: { enabled: true }, fileSystem: { read: ['/workspace/input'], write: ['/workspace/output'] } }
  render(<SourceNativeQuestion session={{ sessionId: 'hhpi:a:b:codex:thread', operate }} request={{ ...request, method: 'item/permissions/requestApproval', params: { permissions, cwd: '/workspace', reason: 'Write the requested output' } }} zh={false}/> )
  expect(screen.getByText('Network access')).toBeVisible()
  expect(screen.getByText('Read: /workspace/input')).toBeVisible()
  expect(screen.getByText('Write: /workspace/output')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Allow for this session' })).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Allow for this turn' }))
  await waitFor(() => expect(operate).toHaveBeenCalledWith(expect.objectContaining({ response: { permissions, scope: 'turn' } })))
})

test('additional permissions session grant strips null top-level branches for Codex GrantedPermissionProfile', async () => {
  const operate = vi.fn(async (_value: SourceOperation) => ({ sessionId: 'hhpi:a:b:codex:thread', operationId: 'permission-session', status: 'accepted' as const, message: 'resolved' }))
  render(<SourceNativeQuestion session={{ sessionId: 'hhpi:a:b:codex:thread', operate }} request={{ ...request, id: 'perm-session', method: 'item/permissions/requestApproval', params: { permissions: { network: null, fileSystem: { write: ['/workspace/out'] } }, cwd: '/workspace', reason: 'Write output' } }} zh={false}/> )
  await userEvent.click(screen.getByRole('button', { name: 'Allow for this session' }))
  await waitFor(() => expect(operate).toHaveBeenCalledWith(expect.objectContaining({ response: { permissions: { fileSystem: { write: ['/workspace/out'] } }, scope: 'session' } })))
})

test('simultaneous native questions keep answers and request identities separate', async () => {
  const pending = Promise.withResolvers<SourceReceipt>()
  const session = { sessionId: 'hhpi:a:b:codex:thread', operate: vi.fn((_value: SourceOperation) => pending.promise) }
  const first = { ...request, id: 'first-request' }, second = { ...request, id: 'second-request', turnId: 'next-turn' }
  const view = render(<><SourceNativeQuestion session={session} request={first} zh={false}/><SourceNativeQuestion session={session} request={second} zh={false}/></>)
  const [a, b] = screen.getAllByRole('region', { name: 'Question to answer' })
  const firstRadio = within(a!).getByRole('radio', { name: /First/ })
  await userEvent.click(firstRadio)
  expect(firstRadio).toBeChecked()
  const secondRadio = within(b!).getByRole('radio', { name: /Second/ })
  await userEvent.click(secondRadio)
  expect(secondRadio).toBeChecked()
  await userEvent.click(within(b!).getByRole('button', { name: 'Submit answers' }))
  await waitFor(() => expect(session.operate).toHaveBeenCalledWith(expect.objectContaining({ requestId: second.id, response: { answers: { choice: { answers: ['Second'] } } } })))
  expect(within(a!).getByRole('button', { name: 'Submit answers' })).toBeEnabled()
  expect(within(a!).getByRole('radio', { name: /First/ })).toBeChecked()
  view.unmount()
  await act(async () => pending.resolve({ sessionId: session.sessionId, operationId: 'second', status: 'accepted', message: 'resolved' }))
})

test('a replacement MCP form clears an old field even when the native request ID is unchanged', async () => {
  const session = { sessionId: 'hhpi:a:b:codex:thread', operate: vi.fn(async (_value: SourceOperation) => ({ sessionId: 'hhpi:a:b:codex:thread', operationId: 'form', status: 'accepted' as const, message: 'resolved' })) }
  const form = { ...request, method: 'mcpServer/elicitation/request', params: { mode: 'form', message: 'Service question', requestedSchema: { type: 'object', properties: { answer: { type: 'string', title: 'Answer' } } } } }
  const view = render(<SourceNativeQuestion session={session} request={form} zh={false}/> )
  await userEvent.type(screen.getByRole('textbox', { name: 'Answer' }), 'old answer')
  view.rerender(<SourceNativeQuestion session={session} request={{ ...form, params: { ...form.params, message: 'Replacement service question' } }} zh={false}/> )
  expect(screen.getByRole('textbox', { name: 'Answer' })).toHaveValue('')
  expect(session.operate).not.toHaveBeenCalled()
})

test('native multi-select, optional unanswered fields, and free-text Other preserve the source answer shape', async () => {
  const user = userEvent.setup(), operate = vi.fn(async (_request: SourceOperation) => ({
    sessionId: 'hhpi:a:b:codex:thread', operationId: 'answer', status: 'accepted' as const, message: 'Source accepted'
  }))
  const session = { sessionId: 'hhpi:a:b:codex:thread', operate }
  const questions = [{ id: 'multi', question: 'Choose platforms', multiple: true, options: [{ label: 'Linux' }, { label: 'macOS' }] },
    { id: 'optional', question: 'Extra notes', required: false }, { id: 'choice', question: 'Choose color', header: 'Specify color', isOther: true, options: [{ label: 'Red' }] }]
  render(<SourceNativeQuestion session={session} request={{ ...request, params: { questions } }} zh/>)
  const linux = screen.getByRole('checkbox', { name: 'Linux' })
  await user.click(linux)
  expect(linux).toBeChecked()
  const macos = screen.getByRole('checkbox', { name: 'macOS' })
  await user.click(macos)
  expect(macos).toBeChecked()
  await user.type(screen.getByRole('textbox', { name: 'Specify color' }), 'blue')
  expect(screen.getByRole('textbox', { name: 'Specify color' })).toHaveValue('blue')
  await user.click(screen.getByRole('button', { name: '提交回答' }))
  expect(operate.mock.calls[0]?.[0].response).toEqual({ answers: { multi: { answers: ['Linux', 'macOS'] },
    optional: { answers: [] }, choice: { answers: ['None of the above', 'user_note: blue'] } } })
  expect(await screen.findByRole('status')).toHaveTextContent('已提交回答')
})

test('command approval renders Codex 0.171 execpolicy/network amendments, writeStdin title, and submits structured decision response', async () => {
  const operate = vi.fn(async (_value: SourceOperation) => ({ sessionId: 'hhpi:a:b:codex:thread', operationId: 'cmd-amend', status: 'accepted' as const, message: 'resolved' }))
  const cmdReq: SourceApproval = {
    id: 'cmd-171',
    method: 'item/commandExecution/requestApproval',
    turnId: 'turn',
    itemId: 'item',
    params: {
      kind: 'writeStdin',
      command: 'git status',
      networkApprovalContext: { host: 'api.example.com', protocol: 'https' },
      availableDecisions: [
        'accept',
        { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } },
        { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'api.example.com', action: 'allow' } } },
        'cancel',
      ],
    },
  }
  render(<SourceApprovalControl session={{ sessionId: 'hhpi:a:b:codex:thread', operate }} request={cmdReq} zh={false}/>)
  expect(screen.getByRole('heading', { name: 'Send input to a running command' })).toBeVisible()
  expect(screen.getByText(/https:\/\/api\.example\.com/)).toBeVisible()
  expect(screen.getByRole('button', { name: 'Always allow api.example.com' })).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Always allow "git status"' }))
  await waitFor(() => expect(operate).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'approve',
    requestId: 'cmd-171',
    response: { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } } },
  })))
})
