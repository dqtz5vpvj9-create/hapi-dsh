/** Production Files accessories/editor/state; remote workspace and browser modal/storage are explicit boundaries. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ComponentProps } from 'react'
import type { NativeDocumentJournal } from '../../src/client/native-document-journal.ts'
import { discardSourceDocumentDraft } from '../../src/client/workbench-drafts.ts'
import { SourceActions, SourceTools } from '../../src/client/source-file-actions.tsx'
import { createSourceFileMutations } from '../../src/client/source-file-mutation-journal.ts'
import { createWorkspaceUpdatePreparations } from '../../src/client/update-preparation.ts'
import type { SourceFileClient, SourceFileContext } from '../../src/client/source-workspace-provider.ts'
import type { WorkspaceEntry } from '../../src/workspace/service-types.ts'
import { SourceFileLocksFixture, SourceFileStorageFixture } from '../source-file-mutation-fixture.ts'
import { documentJournalFixture, fileContext, fileOwner } from '../source-file-context-fixture.ts'

// Syntax highlighting is a presentation boundary; the textarea and all lifecycle logic are production.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({ CodeBlock: ({ code }: { code: string }) => <pre>{code}</pre> }))
beforeEach(() => {
  const prototype = HTMLDialogElement.prototype
  const show = Object.getOwnPropertyDescriptor(prototype, 'showModal'), close = Object.getOwnPropertyDescriptor(prototype, 'close')
  Object.defineProperty(prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(prototype, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false } })
  onTestFinished(() => {
    if (show) Object.defineProperty(prototype, 'showModal', show); else Reflect.deleteProperty(prototype, 'showModal')
    if (close) Object.defineProperty(prototype, 'close', close); else Reflect.deleteProperty(prototype, 'close')
  })
})
const locale = { active: 'en' }, t = (key: string) => key
function fixture(context = fileContext(), client: SourceFileClient = { resolve: async () => context }, writable = true, documentJournal: NativeDocumentJournal = documentJournalFixture()) {
  const storage = new SourceFileStorageFixture(), journal = createSourceFileMutations({ storage, locks: new SourceFileLocksFixture(), channel: null })
  const actions = new SourceActions(client, t, journal, documentJournal)
  let sessionId = context.owner.binding.target.sessionId
  const ctx = { get: () => undefined, locale: { subscribe: () => () => {}, getSnapshot: () => locale },
    sidebarRight: { mounted: { getSnapshot: () => sessionId }, openResource: vi.fn() } } as unknown as Context
  const props = () => ({ absolutePath: '/source/file.txt', sessionId, useAccess: () => writable }) as ComponentProps<typeof SourceTools>['props']
  const view = render(<SourceTools ctx={ctx} actions={actions} props={props()} directory={false} t={t}/> )
  onTestFinished(() => { view.unmount(); actions.dispose(); journal.dispose() })
  return { context, actions, storage, ...view, switchTo(next: string) { sessionId = next; view.rerender(<SourceTools ctx={ctx} actions={actions} props={props()} directory={false} t={t}/> ) } }
}

test('read-only source tools expose reading but disable every file mutation', async () => {
  const context = fileContext(), { mutations: _omitted, ...readonly } = context.services
  const f = fixture({ ...context, services: readonly }), user = userEvent.setup()
  expect(await screen.findByRole('button', { name: 'edit' })).toBeDisabled()
  await user.click(screen.getByRole('button', { name: 'tools' }))
  expect(await screen.findByText('readOnly')).toBeVisible()
  expect(screen.getByRole('button', { name: 'execute' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'upload' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'search' })).toBeEnabled()
  expect(f.actions.edits.size).toBe(0)
})

function inspectedFile(path = '/source/file.txt', version = 'stat:revision'): WorkspaceEntry {
  return { absolutePath: path, name: path.split('/').at(-1)!, type: 'file', version, bytes: 8, entryCount: 1 }
}

test('rename inspects on submit before debounce and sends the source version once', async () => {
  const context = fileContext(), inspect = vi.fn(async (path: string) => inspectedFile(path)), manage = vi.spyOn(context.services.mutations!, 'manage')
  context.services.documents.inspect = inspect
  fixture(context)
  fireEvent.click(await screen.findByRole('button', { name: 'tools' }))
  await waitFor(() => expect(screen.getByLabelText('name')).toBeEnabled())
  fireEvent.change(screen.getByLabelText('name'), { target: { value: 'renamed.txt' } })
  expect(screen.getByLabelText('name')).toHaveValue('renamed.txt')
  fireEvent.click(screen.getByRole('button', { name: 'execute' }))
  await waitFor(() => expect(manage).toHaveBeenCalledTimes(1))
  expect(inspect).toHaveBeenCalledTimes(1)
  expect(manage.mock.calls[0]![0].operation).toEqual({ action: 'rename', path: '/source/file.txt', destination: '/source/renamed.txt', expectedVersion: 'stat:revision' })
})

test('delete can execute during background inspection and keeps the fresh version and confirmation', async () => {
  const context = fileContext(), background = Promise.withResolvers<WorkspaceEntry | null>()
  const inspect = vi.fn().mockImplementationOnce(() => background.promise).mockImplementationOnce(async (path: string) => inspectedFile(path, 'stat:fresh'))
  context.services.documents.inspect = inspect
  const manage = vi.spyOn(context.services.mutations!, 'manage'), confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
  fixture(context)
  fireEvent.click(await screen.findByRole('button', { name: 'tools' }))
  await waitFor(() => expect(screen.getByLabelText('operation')).toBeEnabled())
  vi.useFakeTimers()
  try {
    fireEvent.change(screen.getByLabelText('path'), { target: { value: '/source/temporary.txt' } })
    fireEvent.change(screen.getByLabelText('path'), { target: { value: '/source/file.txt' } })
    act(() => vi.advanceTimersByTime(150))
    expect(inspect).toHaveBeenCalledTimes(1)
    const backgroundSignal = inspect.mock.calls[0]![1].signal as AbortSignal
    fireEvent.change(screen.getByLabelText('operation'), { target: { value: 'delete' } })
    expect(screen.getByRole('button', { name: 'execute' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'execute' }))
    expect(backgroundSignal.aborted).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'execute' }))
    await act(async () => { await Promise.resolve(); background.resolve(inspectedFile('/source/file.txt', 'stat:stale')); await Promise.resolve() })
  } finally { vi.useRealTimers() }
  await waitFor(() => expect(manage).toHaveBeenCalledTimes(1))
  expect(confirm).toHaveBeenCalledOnce(); expect(confirm.mock.calls[0]![0]).toContain('/source/file.txt')
  expect(manage.mock.calls[0]![0].operation).toEqual({ action: 'delete', path: '/source/file.txt', expectedVersion: 'stat:fresh', recursive: false })
  confirm.mockRestore()
})

test('a late automatic inspection cannot replace the newly selected path', async () => {
  const context = fileContext(), first = Promise.withResolvers<WorkspaceEntry | null>()
  const inspect = vi.fn().mockImplementationOnce(() => first.promise).mockImplementation(async (path: string) => inspectedFile(path, 'new-version'))
  context.services.documents.inspect = inspect; const manage = vi.spyOn(context.services.mutations!, 'manage'); fixture(context)
  fireEvent.click(await screen.findByRole('button', { name: 'tools' }))
  await waitFor(() => expect(screen.getByLabelText('path')).toBeEnabled())
  vi.useFakeTimers()
  try {
    fireEvent.change(screen.getByLabelText('path'), { target: { value: '/source/temporary.txt' } })
    fireEvent.change(screen.getByLabelText('path'), { target: { value: '/source/file.txt' } })
    act(() => vi.advanceTimersByTime(150))
    const signal = inspect.mock.calls[0]![1].signal as AbortSignal
    fireEvent.change(screen.getByLabelText('path'), { target: { value: '/source/other.txt' } })
    expect(signal.aborted).toBe(true)
    act(() => vi.advanceTimersByTime(150))
    await act(async () => { await Promise.resolve(); first.resolve(inspectedFile('/source/file.txt', 'stale-version')); await Promise.resolve() })
    expect(screen.queryByText(/new-version|stale-version/)).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('name'), { target: { value: 'renamed.txt' } })
    expect(screen.getByLabelText('name')).toHaveValue('renamed.txt')
    fireEvent.click(screen.getByRole('button', { name: 'execute' }))
  } finally { vi.useRealTimers() }
  await waitFor(() => expect(manage).toHaveBeenCalledTimes(1))
  expect(manage.mock.calls[0]![0].operation).toMatchObject({ path: '/source/other.txt', expectedVersion: 'new-version' })
})

test('manual inspection is not cancelled by the scheduled automatic check', async () => {
  const context = fileContext(), reply = Promise.withResolvers<WorkspaceEntry | null>()
  const inspect = vi.fn((_path: string, _access: Parameters<typeof context.services.documents.inspect>[1]) => reply.promise)
  context.services.documents.inspect = inspect; fixture(context)
  fireEvent.click(await screen.findByRole('button', { name: 'tools' }))
  await waitFor(() => expect(screen.getByLabelText('path')).toBeEnabled())
  vi.useFakeTimers()
  try {
    fireEvent.change(screen.getByLabelText('path'), { target: { value: '/source/manual.txt' } })
    fireEvent.click(screen.getByRole('button', { name: 'target' }))
    const signal = inspect.mock.calls[0]![1].signal as AbortSignal
    act(() => vi.advanceTimersByTime(150))
    expect(inspect).toHaveBeenCalledTimes(1); expect(signal.aborted).toBe(false)
    await act(async () => { reply.resolve(inspectedFile('/source/manual.txt')); await Promise.resolve() })
    expect(screen.getByText(/stat:revision/)).toBeVisible()
  } finally { vi.useRealTimers() }
})

test('ordinary DSH Files keep their native tools without resolving an HHPI workspace', () => {
  const context = fileContext(); context.owner.binding.target.sessionId = 'ordinary-dsh'
  const resolve = vi.fn(async () => { throw new Error('Ordinary Files must stay on the official DSH owner') })
  const view = fixture(context, { resolve })
  expect(view.container).toBeEmptyDOMElement(); expect(resolve).not.toHaveBeenCalled()
})

test('a late workspace resolution cannot reopen tools or send to a previous source session', async () => {
  const first = fileContext(), second = fileContext(fileOwner()), pending = Promise.withResolvers<SourceFileContext>(), signals: AbortSignal[] = []
  const secondRead = vi.fn(second.services.documents.open)
  second.services.documents.open = secondRead
  const client = { resolve: vi.fn((id: string, signal: AbortSignal) => { signals.push(signal); return id === first.owner.binding.target.sessionId ? pending.promise : Promise.resolve(second) }) }
  const f = fixture(first, client); f.switchTo(second.owner.binding.target.sessionId)
  await waitFor(() => expect(screen.getByRole('button', { name: 'edit' })).toBeEnabled())
  expect(signals[0]?.aborted).toBe(true)
  await act(async () => pending.resolve(first))
  await userEvent.click(screen.getByRole('button', { name: 'edit' }))
  expect(await screen.findByRole('textbox', { name: 'content' })).toHaveValue('original')
  expect(secondRead).toHaveBeenCalledOnce()
  expect([...f.actions.edits.values()][0]?.context.owner.binding.target).toEqual(second.owner.binding.target)
})

test('typing during a pending source save keeps the newer visible draft and never sends it implicitly', async () => {
  const context = fileContext(), entered = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>()
  const save = vi.fn(async (request: Parameters<NonNullable<typeof context.services.mutations>['save']>[0]) => {
    entered.resolve(); await reply.promise
    return { status: 'applied' as const, operationId: request.operationId, value: { absolutePath: '/source/file.txt', version: 'source:next', bytes: 10 } }
  })
  context.services.mutations!.save = save
  fixture(context); const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'edit' }))
  const input = await screen.findByRole('textbox', { name: 'content' })
  expect(input).toHaveValue('original')
  await user.clear(input); await user.type(input, 'submitted draft')
  expect(input).toHaveValue('submitted draft')
  await user.click(screen.getByRole('button', { name: 'save' })); await entered.promise
  expect(screen.getByRole('button', { name: 'save' })).toBeDisabled()
  fireEvent.keyDown(input, { key: 's', ctrlKey: true })
  expect(save).toHaveBeenCalledOnce()
  await user.clear(input); await user.type(input, 'later unsaved draft')
  await act(async () => reply.resolve())
  expect(input).toHaveValue('later unsaved draft')
  expect(screen.getByRole('button', { name: 'save' })).toBeEnabled()
  expect(save).toHaveBeenCalledOnce(); expect(save.mock.calls[0]?.[0].text).toBe('submitted draft')
})


test('closing and reopening a retained dirty editor restores its text and selection without a source save', async () => {
  const f = fixture(), user = userEvent.setup(), save = vi.spyOn(f.context.services.mutations!, 'save')
  await user.click(await screen.findByRole('button', { name: 'edit' }))
  const input = await screen.findByRole('textbox', { name: 'content' }) as HTMLTextAreaElement
  await user.clear(input); await user.type(input, 'retained cursor draft')
  input.setSelectionRange(2, 9, 'backward'); fireEvent.select(input)
  const editor = [...f.actions.edits.values()][0]!; await act(async () => editor.checkpoint())
  expect(f.actions.beforeClose()).toBe(true)
  await user.click(screen.getAllByRole('button', { name: 'close' }).at(-1)!)
  expect(screen.queryByRole('textbox', { name: 'content' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'edit' }))
  const reopened = await screen.findByRole('textbox', { name: 'content' }) as HTMLTextAreaElement
  expect(reopened).toHaveValue('retained cursor draft'); expect(reopened.selectionStart).toBe(2); expect(reopened.selectionEnd).toBe(9)
  expect(reopened.selectionDirection).toBe('backward'); expect(save).not.toHaveBeenCalled()
})

test('refreshing a dirty editor restores durable text and cursor after memory and view disposal', async () => {
  const context = fileContext(), journal = documentJournalFixture(), user = userEvent.setup()
  const first = fixture(context, undefined, true, journal)
  await user.click(await screen.findByRole('button', { name: 'edit' }))
  const input = await screen.findByRole('textbox', { name: 'content' }) as HTMLTextAreaElement
  await user.clear(input); await user.type(input, 'durable refresh draft')
  input.setSelectionRange(3, 8, 'forward'); fireEvent.select(input)
  await act(async () => first.actions.prepareReload()); expect(first.actions.preparedForReload).toBe(true)
  first.unmount(); first.actions.dispose(); discardSourceDocumentDraft(context.owner, { kind: 'file', path: '/source/file.txt' })
  fixture(context, undefined, true, journal)
  await user.click(await screen.findByRole('button', { name: 'edit' }))
  const restored = await screen.findByRole('textbox', { name: 'content' }) as HTMLTextAreaElement
  expect(restored).toHaveValue('durable refresh draft'); expect(restored.selectionStart).toBe(3); expect(restored.selectionEnd).toBe(8)
})

test('updating waits for document storage without mistaking its completion for another edit', async () => {
  const journal = documentJournalFixture(), write = journal.write
  let release!: () => void
  const durable = new Promise<void>(resolve => { release = resolve })
  const writeStarted = vi.fn()
  journal.write = async (...args) => { writeStarted(); await durable; return write(...args) }
  const f = fixture(fileContext(), undefined, true, journal)
  await userEvent.click(await screen.findByRole('button', { name: 'edit' }))
  const input = await screen.findByRole('textbox', { name: 'content' })
  fireEvent.change(input, { target: { value: 'keep this edit through update' } })
  await waitFor(() => expect(writeStarted).toHaveBeenCalled())
  const updates = createWorkspaceUpdatePreparations()
  onTestFinished(() => updates.dispose())
  updates.registerCheckpoint({ kind: 'document', label: 'Source file editors',
    revision: f.actions.getCheckpointRevision, current: () => true, save: () => f.actions.prepareReload() })
  let complete = false
  const pending = updates.checkpoint().then(() => { complete = true })
  await act(async () => { await Promise.resolve() })
  expect(complete).toBe(false)
  await act(async () => { release(); await pending })
  expect(complete).toBe(true)
  expect(input).toHaveValue('keep this edit through update')
  expect(f.actions.preparedForReload).toBe(true)
})

test('a durable unknown file operation releases its view and reopening only inspects the original receipt', async () => {
  const f = fixture(), manage = vi.fn(async () => { throw new Error('Lost source reply') }), receipt = vi.fn(async (_operationId: string) => null)
  f.context.services.mutations!.manage = manage; f.context.services.mutations!.receipt = receipt
  await waitFor(() => expect(screen.getByRole('button', { name: 'edit' })).toBeEnabled())
  const operation = f.actions.mutation(f.context)
  await act(async () => { await operation.manage({ action: 'create-file', path: '/source/new' }) })
  const id = operation.getSnapshot().operationId
  expect(operation.getSnapshot().uncertain).toBe(true); expect(f.actions.beforeClose()).toBe(true)
  await act(async () => f.actions.prepareReload()); expect(f.actions.preparedForReload).toBe(true)
  await userEvent.click(screen.getByRole('button', { name: 'recover' }))
  const inspectBtn = screen.getByRole('button', { name: 'inspect' })
  expect(inspectBtn).toBeVisible()
  await userEvent.click(inspectBtn)
  expect(receipt).toHaveBeenCalledOnce(); expect(receipt.mock.calls[0]?.[0]).toBe(id); expect(manage).toHaveBeenCalledOnce()
})


test('failed browser persistence keeps the editor visible and prevents close and reload', async () => {
  const context = fileContext(), journal = documentJournalFixture(), user = userEvent.setup()
  journal.write = async () => { throw new Error('Storage quota denied') }
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => {})
  const f = fixture(context, undefined, true, journal)
  await user.click(await screen.findByRole('button', { name: 'edit' }))
  const input = await screen.findByRole('textbox', { name: 'content' })
  await user.clear(input); await user.type(input, 'do not lose this draft')
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Storage quota denied'))
  expect(f.actions.beforeClose()).toBe(false); expect(alert).toHaveBeenCalledOnce()
  await expect(f.actions.prepareReload()).rejects.toThrow('Storage quota denied')
  expect(input).toHaveValue('do not lose this draft'); expect(f.actions.preparedForReload).toBe(false)
})

test('two editor views keep their own dirty text and selections when their browser drafts conflict', async () => {
  const context = fileContext(), journal = documentJournalFixture(), first = fixture(context, undefined, true, journal), user = userEvent.setup()
  await user.click(await within(first.container).findByRole('button', { name: 'edit' }))
  const inputA = await within(first.container).findByRole('textbox', { name: 'content' }) as HTMLTextAreaElement
  expect(inputA).toHaveValue('original')
  await user.clear(inputA); await user.type(inputA, 'first view draft')
  expect(inputA).toHaveValue('first view draft')
  inputA.setSelectionRange(1, 4, 'backward'); fireEvent.select(inputA)
  await act(async () => [...first.actions.edits.values()][0]!.checkpoint())
  const second = fixture(context, undefined, true, journal)
  await user.click(await within(second.container).findByRole('button', { name: 'edit' }))
  const inputB = await within(second.container).findByRole('textbox', { name: 'content' }) as HTMLTextAreaElement
  expect(inputB).toHaveValue('first view draft')
  await user.clear(inputB); await user.type(inputB, 'second view draft')
  expect(inputB).toHaveValue('second view draft')
  inputB.setSelectionRange(5, 8, 'forward'); fireEvent.select(inputB)
  await act(async () => [...second.actions.edits.values()][0]!.checkpoint())
  // The first editor cannot overwrite the second view's retained revision.
  await user.type(inputA, ' changed')
  await waitFor(() => expect(within(first.container).getByRole('alert')).toHaveTextContent('newer draft'))
  expect(inputA).toHaveValue('first view draft changed'); expect(inputB).toHaveValue('second view draft')
  expect(inputB.selectionStart).toBe(5); expect(inputB.selectionEnd).toBe(8)
  expect([...first.actions.edits.values()][0]!.getSnapshot().text).not.toBe([...second.actions.edits.values()][0]!.getSnapshot().text)
})

test.each([true, false])('an interrupted upload without a transfer ID can be cancelled from Files (writable=%s)', async writable => {
  const context = fileContext()
  const f = fixture(context, { resolve: async () => context }, writable)
  await f.storage.write(f.context.owner, null, {
    operationId: crypto.randomUUID(), phase: 'unknown', createdAt: 1, updatedAt: 1,
    request: { action: 'upload', path: '/source/missing.txt', bytes: 4, mimeType: 'text/plain' },
    result: null, observed: null, error: 'Begin response lost', omittedPaths: 0,
  })
  fireEvent.click(await screen.findByRole('button', { name: 'tools' }))
  const cancel = await screen.findByRole('button', { name: 'cancelUpload' })
  expect(cancel).toBeEnabled()
  fireEvent.click(cancel)
  await waitFor(() => expect(screen.queryByRole('button', { name: 'cancelUpload' })).not.toBeInTheDocument())
  expect(screen.getByText('uploadReviewed')).toBeVisible()
  expect((await f.storage.read(f.context.owner))?.receipt.phase).toBe('reviewed')
})
