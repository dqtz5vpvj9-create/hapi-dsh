/** Shard 2 adversarial & full-coverage real DOM tests for source-file-actions.tsx (37) and sidebar-search-controls.tsx (27). */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { createRef, useRef, useState, type ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { NativeDocumentJournal } from '../../src/client/native-document-journal.ts'
import { SourceActions, SourceTools } from '../../src/client/source-file-actions.tsx'
import { createSourceFileMutations } from '../../src/client/source-file-mutation-journal.ts'
import type { SourceFileClient, SourceFileContext } from '../../src/client/source-workspace-provider.ts'
import { NativeSourceSearchPanel, SidebarSearchControls } from '../../src/client/sidebar-search-controls.tsx'
import { NativeSourceSearch, type NativeHistoryTarget, type NativeSourceQueryApi } from '../../src/client/sidebar-search-query.ts'
import type { WorkspaceTranslate } from '../../src/client/locales.ts'
import type { CodexCall } from '../../src/remote/codex-access.ts'
import { MAX_DOCUMENT_BYTES } from '../../src/workbench-types.ts'
import type { WorkspaceEntry, WorkspaceServices, WorkspaceUploadTransfer } from '../../src/workspace/service-types.ts'
import { SourceFileLocksFixture, SourceFileStorageFixture, deferred } from '../source-file-mutation-fixture.ts'
import { documentJournalFixture, fileContext } from '../source-file-context-fixture.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: "button", Input: "input",
  CodeBlock: ({ code, lang }: { code: string; lang?: string }) => <pre data-lang={lang ?? ''}>{code}</pre>,
}))

beforeEach(() => {
  const prototype = HTMLDialogElement.prototype
  const show = Object.getOwnPropertyDescriptor(prototype, 'showModal')
  const close = Object.getOwnPropertyDescriptor(prototype, 'close')
  Object.defineProperty(prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(prototype, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false } })
  onTestFinished(() => {
    if (show) Object.defineProperty(prototype, 'showModal', show); else Reflect.deleteProperty(prototype, 'showModal')
    if (close) Object.defineProperty(prototype, 'close', close); else Reflect.deleteProperty(prototype, 'close')
  })
})

const localeState = { active: 'en' }
const t = (key: string) => key

function inspectedEntry(path = '/source/file.txt', type: 'file' | 'directory' = 'file', version = 'stat:v1'): WorkspaceEntry {
  return { absolutePath: path, name: path.split('/').at(-1) || path, type, version, bytes: type === 'file' ? 12 : 0, entryCount: 1 }
}

function mountSourceTools(options?: {
  context?: SourceFileContext
  client?: SourceFileClient
  writable?: boolean
  directory?: boolean
  absolutePath?: string
  documentJournal?: NativeDocumentJournal
  storage?: SourceFileStorageFixture
}) {
  const context = options?.context ?? fileContext()
  const client = options?.client ?? { resolve: async () => context }
  const writable = options?.writable ?? true
  const directory = options?.directory ?? false
  const absolutePath = options?.absolutePath ?? '/source/file.txt'
  const documentJournal = options?.documentJournal ?? documentJournalFixture()
  const storage = options?.storage ?? new SourceFileStorageFixture()
  const journal = createSourceFileMutations({ storage, locks: new SourceFileLocksFixture(), channel: null })
  const actions = new SourceActions(client, t, journal, documentJournal)
  const openResource = vi.fn()
  const sessionId = context.owner.binding.target.sessionId
  const ctx = {
    get: () => undefined,
    locale: { subscribe: () => () => {}, getSnapshot: () => localeState },
    sidebarRight: { mounted: { getSnapshot: () => sessionId }, openResourceIn: openResource },
  } as unknown as Context
  const props = { absolutePath, sessionId, useAccess: () => writable } as ComponentProps<typeof SourceTools>['props']
  const view = render(<SourceTools ctx={ctx} actions={actions} props={props} directory={directory} t={t}/>)
  onTestFinished(() => { view.unmount(); actions.dispose(); journal.dispose() })
  return { context, actions, storage, journal, openResource, ...view }
}

describe('Shard 2: source-file-actions.tsx adversarial & full handler coverage', () => {
  test('resolution failure shows retry button and header/footer close & nav tabs switch modes safely', async () => {
    const context = fileContext()
    let calls = 0
    const resolve = vi.fn(async () => {
      calls += 1
      if (calls === 1) throw new Error('Source workspace unreachable')
      return context
    })
    mountSourceTools({ context, client: { resolve } })

    // BoundSourceTools::button::onClick@0 (retry after resolution failure)
    const refreshBtn = await screen.findByRole('button', { name: 'refresh' })
    expect(screen.getByRole('alert')).toHaveTextContent('Source workspace unreachable')
    fireEvent.click(refreshBtn)

    const toolsBtn = await screen.findByRole('button', { name: 'tools' })
    expect(resolve).toHaveBeenCalledTimes(2)
    fireEvent.click(toolsBtn)

    // BoundSourceTools::button::onClick@4 (nav tabs: search -> edit -> manage)
    const nav = screen.getByRole('navigation', { name: 'tools' })
    expect(nav).toBeVisible()
    fireEvent.click(within(nav).getByRole('button', { name: 'search' }))
    expect(screen.getByLabelText('query')).toBeVisible()
    fireEvent.click(within(nav).getByRole('button', { name: 'edit' }))
    expect(await screen.findByRole('textbox', { name: 'content' })).toHaveValue('original')
    fireEvent.click(within(nav).getByRole('button', { name: 'manage' }))
    expect(screen.getByLabelText('operation')).toBeVisible()

    // SourceDialog::button::onClick@0 (header close button ×)
    const closeButtons = screen.getAllByRole('button', { name: 'close' })
    expect(closeButtons.length).toBe(2)
    fireEvent.click(closeButtons[0]!)
    expect(screen.queryByRole('navigation', { name: 'tools' })).not.toBeInTheDocument()

    // Reopen and close via footer close button (BoundSourceTools::button::onClick@5)
    fireEvent.click(toolsBtn)
    expect(screen.getByRole('navigation', { name: 'tools' })).toBeVisible()
    fireEvent.click(screen.getAllByRole('button', { name: 'close' }).at(-1)!)
    expect(screen.queryByRole('navigation', { name: 'tools' })).not.toBeInTheDocument()
  })

  test('SourceEdit covers Ctrl+S, discard cancel/confirm, draft download, read-only guard, and conflict inspect keep/useCurrent', async () => {
    const context = fileContext()
    let remoteText = 'original'
    let remoteVersion = 'stat:v1'
    context.services.documents.open = vi.fn(async () => ({
      resource: { target: context.owner.binding.target, document: { kind: 'file', path: '/source/file.txt' } },
      absolutePath: '/source/file.txt', fileName: 'file.txt', mimeType: 'text/plain',
      text: remoteText, writable: true, version: remoteVersion, bytes: remoteText.length,
    }))
    const saveMock = vi.fn(async (req: Parameters<NonNullable<WorkspaceServices['mutations']>['save']>[0]) => ({
      status: 'conflict' as const, operationId: req.operationId, message: 'version mismatch',
    }))
    context.services.mutations!.save = saveMock

    const confirmSpy = vi.spyOn(window, 'confirm')
    const createObjectURL = vi.fn(() => 'blob:draft-1')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }))
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    mountSourceTools({ context })
    fireEvent.click(await screen.findByRole('button', { name: 'edit' }))
    const editorBox = await screen.findByRole('textbox', { name: 'content' }) as HTMLTextAreaElement
    expect(editorBox).toHaveValue('original')

    // Edit text and test downloadDraft (SourceEdit::button::onClick@3)
    fireEvent.change(editorBox, { target: { value: 'edited draft text' } })
    expect(editorBox).toHaveValue('edited draft text')
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'downloadDraft' }))
    expect(createObjectURL).toHaveBeenCalledOnce()
    expect(anchorClick).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(30_000)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:draft-1')
    vi.useRealTimers()

    // Discard cancel keeps draft; confirm discards (SourceEdit::button::onClick@2)
    confirmSpy.mockReturnValueOnce(false)
    fireEvent.click(screen.getByRole('button', { name: 'discard' }))
    expect(editorBox).toHaveValue('edited draft text')

    confirmSpy.mockReturnValueOnce(true)
    fireEvent.click(screen.getByRole('button', { name: 'discard' }))
    expect(editorBox).toHaveValue('original')

    // Edit again and trigger Ctrl+S shortcut (SourceEdit::textarea::onKeyDown@0) -> save returns conflict -> uncertain
    fireEvent.change(editorBox, { target: { value: 'local conflict draft' } })
    expect(editorBox).toHaveValue('local conflict draft')
    fireEvent.keyDown(editorBox, { key: 'a' }) // non-S key no-op
    expect(saveMock).not.toHaveBeenCalled()
    fireEvent.keyDown(editorBox, { key: 's', ctrlKey: true })
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('button', { name: 'inspect' })).toBeVisible()

    // SourceEdit::button::onClick@6 (inspect current remote version)
    remoteText = 'remote changed v2'
    remoteVersion = 'stat:v2'
    fireEvent.click(screen.getByRole('button', { name: 'inspect' }))
    expect(await screen.findByText('stat:v2')).toBeVisible()

    // SourceEdit::button::onClick@7 (keepDraft adopts remote baseline while preserving local draft)
    fireEvent.click(screen.getByRole('button', { name: 'keepDraft' }))
    expect(editorBox).toHaveValue('local conflict draft')
    expect(screen.queryByRole('button', { name: 'keepDraft' })).not.toBeInTheDocument()

    // Trigger another conflict and useCurrent (SourceEdit::button::onClick@8)
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2))
    fireEvent.click(await screen.findByRole('button', { name: 'inspect' }))
    expect(await screen.findByRole('button', { name: 'useCurrent' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'useCurrent' }))
    expect(editorBox).toHaveValue('remote changed v2')
  })

  test('SourceEdit read-only synthetic change is rejected and browser draft conflict supports inspectBrowser, keepBrowser, and useBrowser', async () => {
    const context = fileContext()
    const journal = documentJournalFixture()

    // First verify read-only guard on textarea onChange
    const roContext = fileContext()
    roContext.services.documents.open = vi.fn(async () => ({
      resource: { target: roContext.owner.binding.target, document: { kind: 'file', path: '/source/file.txt' } },
      absolutePath: '/source/file.txt', fileName: 'file.txt', mimeType: 'text/plain',
      text: 'immutable', writable: false, version: 'stat:ro', bytes: 9,
    }))
    const ro = mountSourceTools({ context: roContext, writable: true })
    fireEvent.click(await within(ro.container).findByRole('button', { name: 'edit' }))
    const roBox = await within(ro.container).findByRole('textbox', { name: 'content' })
    expect(roBox).toHaveAttribute('readonly')
    fireEvent.change(roBox, { target: { value: 'forged edit' } })
    expect(roBox).toHaveValue('immutable')
    expect([...ro.actions.edits.values()][0]!.dirty).toBe(false)
    ro.unmount()

    // Now simulate two views writing conflicting browser drafts
    const first = mountSourceTools({ context, documentJournal: journal })
    fireEvent.click(await within(first.container).findByRole('button', { name: 'edit' }))
    const inputA = await within(first.container).findByRole('textbox', { name: 'content' })
    expect(inputA).toBeVisible()
    fireEvent.change(inputA, { target: { value: 'draft-A' } })
    expect(inputA).toHaveValue('draft-A')
    await act(async () => { await [...first.actions.edits.values()][0]!.checkpoint() })

    const second = mountSourceTools({ context, documentJournal: journal })
    fireEvent.click(await within(second.container).findByRole('button', { name: 'edit' }))
    const inputB = await within(second.container).findByRole('textbox', { name: 'content' })
    expect(inputB).toBeVisible()
    fireEvent.change(inputB, { target: { value: 'draft-B-from-other-tab' } })
    expect(inputB).toHaveValue('draft-B-from-other-tab')
    await act(async () => { await [...second.actions.edits.values()][0]!.checkpoint() })

    // Trigger CAS conflict in first view
    fireEvent.change(inputA, { target: { value: 'draft-A-conflict' } })
    await waitFor(() => expect(within(first.container).getByRole('alert')).toHaveTextContent('newer draft'))

    // SourceEdit::button::onClick@0 (inspectBrowser)
    fireEvent.click(within(first.container).getByRole('button', { name: 'inspectBrowser' }))
    expect(await within(first.container).findByText('draft-B-from-other-tab')).toBeVisible()

    // SourceEdit::button::onClick@5 (useBrowser cancel keeps local draft; confirm adopts browser draft)
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValueOnce(false)
    fireEvent.click(within(first.container).getByRole('button', { name: 'useBrowser' }))
    expect(inputA).toHaveValue('draft-A-conflict')

    confirmSpy.mockReturnValueOnce(true)
    fireEvent.click(within(first.container).getByRole('button', { name: 'useBrowser' }))
    await waitFor(() => expect(inputA).toHaveValue('draft-B-from-other-tab'))

    // Trigger another conflict and resolve via keepBrowser (SourceEdit::button::onClick@4)
    fireEvent.change(inputB, { target: { value: 'draft-B-later' } })
    await waitFor(() => expect(within(second.container).getByRole('alert')).toHaveTextContent('newer draft'))
    fireEvent.click(within(second.container).getByRole('button', { name: 'inspectBrowser' }))
    expect(await within(second.container).findByRole('button', { name: 'keepBrowser' })).toBeVisible()
    fireEvent.click(within(second.container).getByRole('button', { name: 'keepBrowser' }))
    await waitFor(() => expect(within(second.container).queryByRole('button', { name: 'keepBrowser' })).not.toBeInTheDocument())
    expect(inputB).toHaveValue('draft-B-later')
  })

  test('SourceSearch handles query debounce, RPC error without false empty notice, and opening file vs directory', async () => {
    const context = fileContext()
    const searchMock = vi.fn(async (query: string) => {
      if (query === 'boom') throw new Error('Search RPC timeout')
      if (query === 'empty') return []
      return [
        inspectedEntry('/source/sub', 'directory'),
        inspectedEntry('/source/sub/hello.ts', 'file'),
      ]
    })
    context.services.documents.search = searchMock
    const f = mountSourceTools({ context, directory: true })

    fireEvent.click(await screen.findByRole('button', { name: 'tools' }))
    const queryInput = await screen.findByLabelText('query')

    // SourceSearch::input::onChange@0
    fireEvent.change(queryInput, { target: { value: 'hello' } })
    const fileBtn = await screen.findByRole('button', { name: 'hello.ts' })
    expect(screen.getByRole('button', { name: 'sub' })).toBeVisible()

    // Error injection clears stale files and suppresses false 'none' text
    fireEvent.change(queryInput, { target: { value: 'boom' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Search RPC timeout')
    expect(screen.queryByRole('button', { name: 'hello.ts' })).not.toBeInTheDocument()
    expect(screen.queryByText('none')).not.toBeInTheDocument()

    // Valid empty query shows 'none'
    fireEvent.change(queryInput, { target: { value: 'empty' } })
    expect(await screen.findByText('none')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // SourceSearch::button::onClick@0 — click directory switches to manage mode for that directory
    fireEvent.change(queryInput, { target: { value: 'sub' } })
    fireEvent.click(await screen.findByRole('button', { name: 'sub' }))
    expect(await screen.findByLabelText('path')).toHaveValue('/source/sub')

    // Switch back to search and click file -> opens preview & closes dialog
    fireEvent.click(within(screen.getByRole('navigation', { name: 'tools' })).getByRole('button', { name: 'search' }))
    const searchBoxAgain = screen.getByLabelText('query')
    expect(searchBoxAgain).toBeVisible()
    fireEvent.change(searchBoxAgain, { target: { value: 'hello' } })
    expect(searchBoxAgain).toHaveValue('hello')
    fireEvent.click(await screen.findByRole('button', { name: 'hello.ts' }))
    expect(f.openResource).toHaveBeenCalledOnce()
    expect(screen.queryByRole('navigation', { name: 'tools' })).not.toBeInTheDocument()
    expect(fileBtn).not.toBeInTheDocument()
  })

  test('SourceManage adversarial validation (invalid names, self-containment, delete cancel/draft-cancel, double-submit, uncertain inspect & review, storageError readReceipt)', async () => {
    const context = fileContext()
    context.services.documents.inspect = vi.fn(async (p: string) => inspectedEntry(p, p.endsWith('dir') ? 'directory' : 'file', 'stat:v9'))
    const manageSpy = vi.spyOn(context.services.mutations!, 'manage')
    const storage = new SourceFileStorageFixture()
    const origRead = storage.read.bind(storage)
    let failStorageRead = true
    storage.read = async (owner) => {
      if (failStorageRead) throw new Error('IDB read blocked')
      return origRead(owner)
    }

    const f = mountSourceTools({ context, storage })
    fireEvent.click(await screen.findByRole('button', { name: 'tools' }))

    // SourceManage::button::onClick@2 (storageError -> readReceipt recovers)
    const readReceiptBtn = await screen.findByRole('button', { name: 'readReceipt' })
    expect(screen.getByRole('alert')).toHaveTextContent('IDB read blocked')
    failStorageRead = false
    fireEvent.click(readReceiptBtn)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'readReceipt' })).not.toBeInTheDocument())

    const form = screen.getByLabelText('operation').closest('form')!
    const nameInput = () => screen.getByLabelText('name')

    // Adversarial rename inputs: whitespace, traversal, path separator, drive prefix, control char, same name
    for (const badName of ['   ', '..', 'a/b', 'a\\b', 'C:evil', 'bad\u0000name']) {
      fireEvent.change(nameInput(), { target: { value: badName } })
      expect(nameInput()).toHaveValue(badName)
      fireEvent.submit(form)
      expect(await screen.findByRole('alert')).toHaveTextContent('invalidName')
    }
    fireEvent.change(nameInput(), { target: { value: 'file.txt' } })
    expect(nameInput()).toHaveValue('file.txt')
    fireEvent.submit(form)
    expect(await screen.findByRole('alert')).toHaveTextContent('invalidDestination')
    expect(manageSpy).not.toHaveBeenCalled()

    // Adversarial move into self/descendant
    fireEvent.change(screen.getByLabelText('operation'), { target: { value: 'move' } })
    expect(screen.getByLabelText('operation')).toHaveValue('move')
    fireEvent.change(screen.getByLabelText('path'), { target: { value: '/source/dir' } })
    expect(screen.getByLabelText('path')).toHaveValue('/source/dir')
    fireEvent.change(screen.getByLabelText('destination'), { target: { value: '/source/dir/child' } })
    expect(screen.getByLabelText('destination')).toHaveValue('/source/dir/child')
    fireEvent.submit(form)
    expect(await screen.findByRole('alert')).toHaveTextContent('invalidDestination')
    expect(manageSpy).not.toHaveBeenCalled()

    // Delete cancel on deleteConfirm -> 0 RPCs
    const confirmSpy = vi.spyOn(window, 'confirm')
    fireEvent.change(screen.getByLabelText('path'), { target: { value: '/source/file.txt' } })
    expect(screen.getByLabelText('path')).toHaveValue('/source/file.txt')
    fireEvent.change(screen.getByLabelText('operation'), { target: { value: 'delete' } })
    expect(screen.getByLabelText('operation')).toHaveValue('delete')
    confirmSpy.mockReturnValueOnce(false)
    fireEvent.submit(form)
    await act(async () => { await Promise.resolve() })
    expect(manageSpy).not.toHaveBeenCalled()

    // Delete confirmed, but dirty editor triggers mutationDraftAsk cancel -> 0 RPCs & draft preserved
    const editor = f.actions.editor(context, '/source/file.txt')
    await act(async () => { await editor.load(); editor.edit('unsaved dirty work') })
    confirmSpy.mockReturnValueOnce(true).mockReturnValueOnce(false)
    fireEvent.submit(form)
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(3))
    expect(manageSpy).not.toHaveBeenCalled()
    expect(editor.dirty).toBe(true)

    // Delete confirmed + draft discard confirmed, but RPC throws -> uncertain -> inspect -> review (SourceManage::button::onClick@6)
    const pendingDelete = deferred<never>()
    manageSpy.mockImplementationOnce(() => pendingDelete.promise)
    confirmSpy.mockReturnValueOnce(true).mockReturnValueOnce(true)
    fireEvent.submit(form)
    expect(screen.getByLabelText('operation')).toBeDisabled()
    fireEvent.submit(form) // double-submit guard: must only send once
    await waitFor(() => expect(manageSpy).toHaveBeenCalledTimes(1))
    await act(async () => { pendingDelete.reject(new Error('Connection reset during delete')); await Promise.resolve() })

    const inspectBtn = await screen.findByRole('button', { name: 'inspect' })
    expect(editor.dirty).toBe(false)
    fireEvent.click(inspectBtn)
    const reviewBtn = await screen.findByRole('button', { name: 'review' })
    await waitFor(() => expect(reviewBtn).toBeEnabled())
    fireEvent.click(reviewBtn)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'review' })).not.toBeInTheDocument())
    expect(screen.getByText('reviewed')).toBeVisible()
  })

  test('SourceManage upload validation, chunked upload, interrupted resumeUpload, and reselectUpload after reload', async () => {
    const context = fileContext()
    let failAppend = false
    let received = 0
    const beginMock = vi.fn(async (req: Parameters<NonNullable<WorkspaceServices['uploads']>['begin']>[0]): Promise<WorkspaceUploadTransfer> => {
      received = 0
      return { uploadId: 'up-1', operationId: req.operationId, target: req.target, destination: req.destination, bytes: req.bytes, chunkBytes: 4, receivedBytes: 0 }
    })
    const appendMock = vi.fn(async (req: Parameters<NonNullable<WorkspaceServices['uploads']>['append']>[0]) => {
      if (failAppend) throw new Error('Chunk network drop')
      received = req.offset + req.data.length
      return { uploadId: req.uploadId, receivedBytes: received }
    })
    const finishMock = vi.fn(async (req: Parameters<NonNullable<WorkspaceServices['uploads']>['finish']>[0]) => ({
      status: 'applied' as const,
      operationId: lastOpId,
      value: { kind: 'file' as const, resource: { target: req.target, document: { kind: 'file' as const, path: '/source/uploads/ok.txt' } },
        file: { absolutePath: '/source/uploads/ok.txt', version: 'stat:up1', bytes: received } },
    }))
    let lastOpId = ''
    const statusMock = vi.fn(async (req: Parameters<NonNullable<WorkspaceServices['uploads']>['status']>[0]) => ({
      state: 'uploading' as const,
      transfer: { uploadId: req.uploadId, operationId: lastOpId, target: req.target, destination: { kind: 'file' as const, path: '/source/uploads/ok.txt', baseline: { kind: 'absent' as const } },
        bytes: 6, chunkBytes: 4, receivedBytes: received },
    }))
    const cancelMock = vi.fn(async () => ({ state: 'cancelled' as const }))
    context.services.uploads = {
      begin: async (req) => { lastOpId = req.operationId; return beginMock(req) },
      append: appendMock,
      finish: finishMock,
      status: statusMock,
      cancel: cancelMock,
    }

    const storage = new SourceFileStorageFixture()
    const f = mountSourceTools({ context, storage })
    fireEvent.click(await screen.findByRole('button', { name: 'tools' }))

    // SourceManage::input::onChange@2 (change uploadDirectory)
    const uploadDirInput = screen.getByLabelText('uploadDirectory')
    fireEvent.change(uploadDirInput, { target: { value: '/source/uploads' } })
    expect(uploadDirInput).toHaveValue('/source/uploads')

    // SourceManage::button::onClick@1 (click upload button triggers hidden file input click)
    const inputClickSpy = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {})
    fireEvent.click(screen.getByRole('button', { name: 'upload' }))
    expect(inputClickSpy).toHaveBeenCalledOnce()

    // SourceManage::input::onChange@3 — invalid filename rejected before begin
    const uploadInput = screen.getByLabelText('upload', { selector: 'input[type="file"]' })
    const badFile = new File(['abc'], '../evil.txt', { type: 'text/plain' })
    fireEvent.change(uploadInput, { target: { files: [badFile] } })
    expect(await screen.findByRole('alert')).toHaveTextContent('invalidName')
    expect(beginMock).not.toHaveBeenCalled()

    // Oversized file (>64 MiB) rejected before begin
    const hugeFile = new File(['x'], 'huge.bin', { type: 'application/octet-stream' })
    Object.defineProperty(hugeFile, 'size', { value: MAX_DOCUMENT_BYTES + 1 })
    fireEvent.change(uploadInput, { target: { files: [hugeFile] } })
    expect(await screen.findByRole('alert')).toHaveTextContent('tooLarge')
    expect(beginMock).not.toHaveBeenCalled()

    // Interrupted upload with in-memory file -> resumeUpload (SourceManage::button::onClick@3 with hasUploadFile=true)
    failAppend = true
    const goodFile = new File(['hello!'], 'ok.txt', { type: 'text/plain' })
    fireEvent.change(uploadInput, { target: { files: [goodFile] } })
    expect(await screen.findByRole('button', { name: 'resumeUpload' })).toBeVisible()

    failAppend = false
    fireEvent.click(screen.getByRole('button', { name: 'resumeUpload' }))
    expect(await screen.findByText('completed')).toBeVisible()
    expect(finishMock).toHaveBeenCalledTimes(1)
    f.unmount()

    // Now test reselectUpload (SourceManage::button::onClick@3 with hasUploadFile=false + SourceManage::input::onChange@4)
    const storage2 = new SourceFileStorageFixture()
    const opId2 = crypto.randomUUID()
    lastOpId = opId2
    received = 2
    await storage2.write(context.owner, null, {
      operationId: opId2, phase: 'unknown', createdAt: 1, updatedAt: 1,
      request: { action: 'upload', path: '/source/uploads/ok.txt', bytes: 6, mimeType: 'text/plain', fileName: 'ok.txt', uploadId: 'up-2' },
      result: null, observed: null, error: 'Disconnected mid-upload', omittedPaths: 0,
    })
    mountSourceTools({ context, storage: storage2 })
    fireEvent.click(await screen.findByRole('button', { name: 'tools' }))
    const reselectBtn = await screen.findByRole('button', { name: 'reselectUpload' })
    expect(reselectBtn).toBeVisible()
    inputClickSpy.mockClear()
    fireEvent.click(reselectBtn)
    expect(inputClickSpy).toHaveBeenCalledOnce()

    const resumeInput = screen.getByLabelText('reselectUpload', { selector: 'input[type="file"]' })
    const confirmSpy = vi.spyOn(window, 'confirm')

    // Reselect cancelled -> does not call status/append
    confirmSpy.mockReturnValueOnce(false)
    fireEvent.change(resumeInput, { target: { files: [goodFile] } })
    expect(statusMock).toHaveBeenCalledTimes(1) // only from previous test

    // Reselect wrong file -> rejected with mismatch error
    confirmSpy.mockReturnValueOnce(true)
    fireEvent.change(resumeInput, { target: { files: [new File(['wrong'], 'other.txt', { type: 'text/plain' })] } })
    expect(await screen.findByRole('alert')).toHaveTextContent('does not match')

    // Reselect matching file -> resumes & completes!
    confirmSpy.mockReturnValueOnce(true)
    fireEvent.change(resumeInput, { target: { files: [goodFile] } })
    expect(await screen.findByText('completed')).toBeVisible()
    expect(finishMock).toHaveBeenCalledTimes(2)
  })
})

const sidebarT: WorkspaceTranslate = ((key: string) => key) as WorkspaceTranslate

function SidebarSearchHarness(props: { initialQuery?: string; initialStart?: string; initialEnd?: string; initialExpanded?: boolean; persistent?: boolean; activityDates?: ReadonlySet<string> }) {
  const [query, setQuery] = useState(props.initialQuery ?? '')
  const [start, setStart] = useState(props.initialStart ?? '')
  const [end, setEnd] = useState(props.initialEnd ?? '')
  const [expanded, setExpanded] = useState(props.initialExpanded ?? false)
  const inputRef = useRef<HTMLInputElement>(null)
  return <div>
    <SidebarSearchControls
      query={query} onQueryChange={setQuery}
      start={start} end={end} onDatesChange={(s, e) => { setStart(s); setEnd(e) }}
      activityDates={props.activityDates ?? new Set(['2026-05-10'])}
      expanded={expanded} onExpandedChange={setExpanded}
      inputRef={inputRef} t={sidebarT} persistent={props.persistent}
    />
    <output data-testid="state">{JSON.stringify({ query, start, end, expanded })}</output>
  </div>
}

describe('Shard 2: sidebar-search-controls.tsx — SidebarSearchControls & SidebarCalendar', () => {
  test('search open/type/clear in expanded & collapsed modes, Escape hierarchy, and persistent guard', () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { cb(0); return 1 })
    const view = render(<SidebarSearchHarness initialQuery="alpha" initialExpanded={false}/>)
    const state = () => JSON.parse(screen.getByTestId('state').textContent!)

    // Collapsed chip clear (SidebarSearchControls::button::onClick@2)
    const collapsedClear = view.container.querySelector('[data-agent-id="dsh.web.sidebar.search.clear"]')!
    fireEvent.click(collapsedClear)
    expect(state().query).toBe('')

    // Open search chip (SidebarSearchControls::button::onClick@1)
    fireEvent.click(view.container.querySelector('[data-agent-id="dsh.web.sidebar.search.open"]')!)
    expect(state().expanded).toBe(true)

    // Type into expanded search input (SidebarSearchControls::input::onChange@0)
    const input = view.container.querySelector('[data-agent-id="dsh.web.sidebar.search"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'beta' } })
    expect(state().query).toBe('beta')

    // Non-Escape keydown is ignored (SidebarSearchControls::div::onKeyDown@0)
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(state().expanded).toBe(true)

    // Clear while expanded (SidebarSearchControls::button::onClick@0)
    fireEvent.click(view.container.querySelector('[data-agent-id="dsh.web.sidebar.search.clear"]')!)
    expect(state().query).toBe('')
    expect(document.activeElement).toBe(input)

    // Open calendar -> Escape closes calendar first while keeping search expanded
    fireEvent.click(view.container.querySelector('[data-agent-id="dsh.web.sidebar.date-range"]')!)
    expect(screen.getByRole('dialog', { name: 'dateRange' })).toBeVisible()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'dateRange' })).not.toBeInTheDocument()
    expect(state().expanded).toBe(true)

    // Second Escape collapses non-persistent search
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(state().expanded).toBe(false)
    raf.mockRestore()
    view.unmount()

    // Persistent search does NOT collapse on Escape
    const onExpanded = vi.fn()
    const persistentView = render(
      <SidebarSearchControls query="keep" onQueryChange={() => {}} start="" end="" onDatesChange={() => {}}
        activityDates={new Set()} expanded={false} onExpandedChange={onExpanded}
        inputRef={createRef<HTMLInputElement>()} t={sidebarT} persistent/>,
    )
    fireEvent.keyDown(persistentView.container.querySelector('[data-agent-id="dsh.web.sidebar.search"]')!, { key: 'Escape' })
    expect(onExpanded).not.toHaveBeenCalled()
  })

  test('SidebarCalendar covers trigger toggle, backdrop close, prev/next month, reverse day pick auto-swap, date inputs, and clearDateRange', () => {
    const view = render(<SidebarSearchHarness initialStart="2026-05-10" initialEnd="" initialExpanded={true} activityDates={new Set(['2026-05-10', '2026-05-15'])}/>)
    const state = () => JSON.parse(screen.getByTestId('state').textContent!)

    // Open calendar via date-range trigger (SidebarSearchControls::button::onClick@3)
    const trigger = view.container.querySelector('[data-agent-id="dsh.web.sidebar.date-range"]')!
    fireEvent.click(trigger)
    expect(screen.getByRole('dialog', { name: 'dateRange' })).toBeVisible()

    // Backdrop close (SidebarSearchControls::button::onClick@4)
    fireEvent.click(screen.getByRole('button', { name: 'closeDateRange' }))
    expect(screen.queryByRole('dialog', { name: 'dateRange' })).not.toBeInTheDocument()

    // Reopen and navigate months (SidebarCalendar::button::onClick@0 & @1)
    fireEvent.click(trigger)
    expect(screen.getByRole('dialog', { name: 'dateRange' })).toBeVisible()
    const heading = () => screen.getByRole('dialog', { name: 'dateRange' }).querySelector('strong')!.textContent
    const mayHeading = heading()
    fireEvent.click(screen.getByRole('button', { name: 'previousMonth' }))
    expect(heading()).not.toBe(mayHeading)
    fireEvent.click(screen.getByRole('button', { name: 'nextMonth' }))
    expect(heading()).toBe(mayHeading)

    // Manual date inputs (SidebarCalendar::input::onChange@0 & @1)
    const fromInput = screen.getByLabelText('dateFrom')
    const throughInput = screen.getByLabelText('dateThrough')
    fireEvent.change(fromInput, { target: { value: '2026-05-12' } })
    expect(fromInput).toHaveValue('2026-05-12')
    fireEvent.change(throughInput, { target: { value: '2026-05-18' } })
    expect(state()).toMatchObject({ start: '2026-05-12', end: '2026-05-18' })

    // Clear date range (SidebarCalendar::button::onClick@3)
    fireEvent.click(screen.getByRole('button', { name: 'clearDateRange' }))
    expect(state()).toMatchObject({ start: '', end: '' })

    // Reverse day selection via grid buttons (SidebarCalendar::button::onClick@2): click 20 then 10 -> swaps to 10..20 and closes calendar
    const day20 = screen.getByRole('dialog', { name: 'dateRange' }).querySelector('button[data-date="2026-05-20"]')!
    const day10 = screen.getByRole('dialog', { name: 'dateRange' }).querySelector('button[data-date="2026-05-10"]')!
    expect(day10).toHaveAttribute('data-activity', 'true')
    fireEvent.click(day20)
    expect(state()).toMatchObject({ start: '2026-05-20', end: '' })
    fireEvent.click(day10)
    expect(state()).toMatchObject({ start: '2026-05-10', end: '2026-05-20' })
    expect(screen.queryByRole('dialog', { name: 'dateRange' })).not.toBeInTheDocument()
  })
})

const route = { hostId: 'host-s2', machineId: 'machine-s2', sourceId: 'source-s2', engine: 'codex' }
const threadRow = (id: string, name = `Thread ${id}`) => ({
  id, name, cwd: '/workspace/app', createdAt: 1, updatedAt: 2, status: { type: 'notLoaded' }, parentThreadId: null,
})

function makeNativeApi(reply: (request: CodexCall) => unknown | Promise<unknown>): NativeSourceQueryApi {
  return {
    nativeCapabilities: async () => ({
      ok: true,
      value: {
        protocolVersion: '0.165.0', runtime: 'fixture',
        methods: { 'thread/search': 'read', 'thread/searchOccurrences': 'read', 'thread/read': 'read' },
        unavailable: {},
      },
    }),
    nativeCall: async (request) => ({ ok: true, value: { status: 'accepted', message: '', result: await reply(request) } }),
  }
}

describe('Shard 2: sidebar-search-controls.tsx — NativeSourceSearchPanel adversarial & full handler coverage', () => {
  const disposers: Array<() => void> = []
  afterEach(() => { for (const d of disposers.splice(0)) d() })

  test('covers scope radio switch, archived checkbox, load more matches, open conversation + error clear, cancel/paginate/back occurrences', async () => {
    const user = userEvent.setup()
    const calls: CodexCall[] = []
    let failNextOpen = true
    let holdOccurrenceLookup: ReturnType<typeof deferred<unknown>> | null = null
    let stallOccurrenceCursor = false

    const source = makeNativeApi(async (req) => {
      calls.push(req)
      if (req.method === 'thread/search') {
        const cursor = req.params?.cursor as string | null
        if (req.params?.archived) {
          return { data: [{ thread: threadRow('arch-1', 'Archived hit'), snippet: 'archived needle' }], nextCursor: null }
        }
        // Return 8 pages so the first scan pauses with nextCursor = 'p8' -> shows Load more matches!
        const pageNum = cursor ? Number(cursor.slice(1)) : 0
        if (pageNum < 8) {
          return { data: [{ thread: threadRow(`t-${pageNum}`), snippet: `match page ${pageNum}` }], nextCursor: `p${pageNum + 1}` }
        }
        return { data: [{ thread: threadRow('t-8'), snippet: 'match page 8 extra' }], nextCursor: null }
      }
      if (req.method === 'thread/read') {
        if (failNextOpen) { failNextOpen = false; throw new Error('Thread read RPC failed') }
        return { thread: threadRow(String(req.params?.threadId)) }
      }
      if (req.method === 'thread/searchOccurrences') {
        if (holdOccurrenceLookup) return holdOccurrenceLookup.promise
        const cursor = req.params?.cursor as string | null
        if (!cursor) {
          return {
            data: [{ turnId: 'turn-1', itemId: 'item-1', turnCursor: 'tc-1', snippet: 'first needle hit', snippetMatchRange: { start: 6, end: 12 } }],
            nextCursor: 'occ-2',
          }
        }
        if (stallOccurrenceCursor) return { data: [], nextCursor: 'occ-2' } // non-advancing cursor fault!
        return {
          data: [{ turnId: 'turn-2', itemId: 'item-2', turnCursor: 'tc-2', snippet: 'second needle hit', snippetMatchRange: { start: 7, end: 13 } }],
          nextCursor: null,
        }
      }
      throw new Error(`Unexpected method ${req.method}`)
    })

    const open = vi.fn(async (_target: NativeHistoryTarget) => {})
    const origin: NativeHistoryTarget = { hostId: route.hostId, sessionId: `hhpi:${route.machineId}:${route.sourceId}:codex:current` }
    const controller = new NativeSourceSearch(route, source, () => true)
    disposers.push(() => controller.dispose())

    render(<NativeSourceSearchPanel controller={controller} open={open} origin={origin} conversationSessionId={origin.sessionId} language="zh-CN"/>)

    // Blank/whitespace submit sends 0 RPCs
    const searchInput = screen.getByRole('searchbox', { name: '正文查询' })
    fireEvent.change(searchInput, { target: { value: '   ' } })
    expect(searchInput).toHaveValue('   ')
    fireEvent.submit(searchInput.closest('form')!)
    expect(calls).toHaveLength(0)

    // Run source search -> 8 pages pause with nextCursor='p8'
    fireEvent.change(searchInput, { target: { value: 'needle' } })
    expect(searchInput).toHaveValue('needle')
    await user.click(screen.getByRole('button', { name: '搜索会话消息' }))
    expect(await screen.findByText('match page 7')).toBeVisible()

    // NativeSourceSearchPanel::button::onClick@3 (Load more matches)
    const loadMore = screen.getByRole('button', { name: '加载更多结果' })
    await user.click(loadMore)
    expect(await screen.findByText('match page 8 extra')).toBeVisible()

    // NativeSourceSearchPanel::button::onClick@1 (Open conversation — first fails, then clears error on next action, then succeeds)
    const openBtns = screen.getAllByRole('button', { name: '打开此会话' })
    await user.click(openBtns[0]!)
    expect(await screen.findByRole('alert')).toHaveTextContent('搜索失败，请重新搜索。')

    // NativeSourceSearchPanel::button::onClick@5 (Cancel message lookup during occurrenceBusy + stale error cleared by select)
    holdOccurrenceLookup = deferred<unknown>()
    const showMatchBtns = screen.getAllByRole('button', { name: '查看正文命中' })
    await user.click(showMatchBtns[0]!)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    const cancelLookupBtn = await screen.findByRole('button', { name: '取消查找位置' })
    await user.click(cancelLookupBtn)
    await act(async () => {
      holdOccurrenceLookup!.resolve({ data: [{ turnId: 'late', itemId: 'late', turnCursor: 'late', snippet: 'late ignored', snippetMatchRange: { start: 0, end: 4 } }], nextCursor: null })
      await Promise.resolve()
    })
    expect(screen.queryByText('late ignored')).not.toBeInTheDocument()
    holdOccurrenceLookup = null

    // Load occurrences page 1, then trigger non-advancing cursor fault on page 2, then succeed on page 2 (NativeSourceSearchPanel::button::onClick@7)
    await user.click(showMatchBtns[0]!)
    expect(await screen.findByRole('button', { name: '读取下一页正文命中' })).toBeVisible()
    expect(screen.getByText(/first/)).toBeVisible()
    stallOccurrenceCursor = true
    await user.click(screen.getByRole('button', { name: '读取下一页正文命中' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('无法继续加载搜索结果')

    stallOccurrenceCursor = false
    await user.click(screen.getByRole('button', { name: '读取下一页正文命中' }))
    expect(await screen.findByText(/second/)).toBeVisible()

    // Open occurrence match (button::onClick@6) and Open conversation (button::onClick@1 success)
    await user.click(screen.getAllByRole('button', { name: '打开此处' })[0]!)
    await waitFor(() => expect(open).toHaveBeenCalledWith(expect.objectContaining({ turnCursor: 'tc-1' })))

    // NativeSourceSearchPanel::button::onClick@4 (Back to results closes occurrences panel)
    await user.click(screen.getByRole('button', { name: '返回搜索结果' }))
    expect(screen.queryByRole('region', { name: '正文命中' })).not.toBeInTheDocument()

    // Open conversation succeeds now
    await user.click(screen.getAllByRole('button', { name: '打开此会话' })[0]!)
    await waitFor(() => expect(open).toHaveBeenCalledWith({ hostId: route.hostId, sessionId: `hhpi:${route.machineId}:${route.sourceId}:codex:t-0` }))

    // NativeSourceSearchPanel::input::onChange@3 (archived checkbox triggers archived search)
    const archivedBox = screen.getByRole('checkbox', { name: '搜索已归档历史' })
    await user.click(archivedBox)
    expect(await screen.findByText('archived needle')).toBeVisible()
    expect(archivedBox).toBeChecked()

    // NativeSourceSearchPanel::input::onChange@0 (switch radio to Current conversation)
    await user.click(screen.getByRole('radio', { name: '当前会话' }))
    expect(screen.getByRole('heading', { name: '搜索当前会话' })).toBeVisible()

    // Switch back to source scope (input::onChange@1)
    await user.click(screen.getByRole('radio', { name: '此 Agent 的会话' }))
    expect(screen.getByRole('heading', { name: '搜索消息内容' })).toBeVisible()
  })

  test('NativeSourceSearchPanel surfaces RPC rejection, malformed payload, and returnToOrigin rejection cleanly', async () => {
    const user = userEvent.setup()
    let mode: 'reject' | 'malformed' = 'reject'
    const source = makeNativeApi(async () => {
      if (mode === 'reject') throw new Error('Native history search is not connected.')
      return { data: [{ bad: true }], nextCursor: null }
    })
    const open = vi.fn(async () => { throw new Error('Origin pane unavailable') })
    const origin: NativeHistoryTarget = { hostId: route.hostId, sessionId: `hhpi:${route.machineId}:${route.sourceId}:codex:root` }
    const controller = new NativeSourceSearch(route, source, () => true)
    disposers.push(() => controller.dispose())

    render(<NativeSourceSearchPanel controller={controller} open={open} origin={origin} language="zh-CN"/>)
    const probeBox = screen.getByRole('searchbox', { name: '正文查询' })
    await user.type(probeBox, 'probe')
    expect(probeBox).toHaveValue('probe')
    await user.click(screen.getByRole('button', { name: '搜索会话消息' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('历史搜索尚未连接')

    mode = 'malformed'
    await user.click(screen.getByRole('button', { name: '搜索会话消息' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('无法读取搜索结果')

    // Clear search error by returning to origin, whose open callback rejects -> surfaces origin error
    await user.click(screen.getByRole('button', { name: '返回原入口' }))
    expect(open).toHaveBeenCalledWith(origin)
    expect(await screen.findByRole('alert')).toBeVisible()
  })
})

describe('Shard 2: 3-Step Transient Fault Recoverability (healthy -> transientFault -> recovered)', () => {
  const disposers: Array<() => void> = []
  afterEach(() => { for (const d of disposers.splice(0)) d() })

  test('SourceEdit 3-Step: load 503 -> reopen recovers; save & Ctrl+S 503 -> inspect 503 -> inspect succeeds -> keepDraft/save & discard recover; dialog close/tabs unlock', async () => {
    const context = fileContext()
    let failOpen = false
    let failSave = false
    let failReceipt = false
    let remoteText = 'v1-text'
    let remoteVersion = 'stat:v1'
    const openMock = vi.fn(async () => {
      if (failOpen) throw new Error('503 Service Unavailable during open')
      return {
        resource: { target: context.owner.binding.target, document: { kind: 'file' as const, path: '/source/file.txt' } },
        absolutePath: '/source/file.txt', fileName: 'file.txt', mimeType: 'text/plain',
        text: remoteText, writable: true, version: remoteVersion, bytes: remoteText.length,
      }
    })
    context.services.documents.open = openMock
    const saveMock = vi.fn(async (req: Parameters<NonNullable<WorkspaceServices['mutations']>['save']>[0]) => {
      if (failSave) throw new Error('503 Service Unavailable during save')
      remoteText = req.text
      remoteVersion = `stat:v${Number(remoteVersion.slice(6)) + 1}`
      return { status: 'applied' as const, operationId: req.operationId, value: { absolutePath: req.path, version: remoteVersion, bytes: req.text.length } }
    })
    const receiptMock = vi.fn(async () => {
      if (failReceipt) throw new Error('503 Service Unavailable during receipt')
      return null
    })
    context.services.mutations!.save = saveMock
    context.services.mutations!.receipt = receiptMock

    // Step 1 (healthy) -> Step 2 (transientFault on initial load) -> Step 3 (recovered via close + reopen 'edit')
    failOpen = true
    mountSourceTools({ context })
    fireEvent.click(await screen.findByRole('button', { name: 'edit' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Service Unavailable during open')
    expect(screen.queryByRole('textbox', { name: 'content' })).not.toBeInTheDocument()

    // Recover open by closing dialog and clicking edit ('✎') again
    failOpen = false
    fireEvent.click(screen.getAllByRole('button', { name: 'close' })[0]!)
    expect(screen.queryByRole('navigation', { name: 'tools' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'edit' }))
    const editorBox = await screen.findByRole('textbox', { name: 'content' })
    expect(editorBox).toHaveValue('v1-text')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // Step 1 (healthy save via Save file)
    fireEvent.change(editorBox, { target: { value: 'v2-healthy' } })
    expect(editorBox).toHaveValue('v2-healthy')
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    expect(await screen.findByText('saved')).toBeVisible()
    expect(remoteVersion).toBe('stat:v2')

    // Step 2 (transientFault on save via Ctrl+S -> uncertain; close/nav unlock; inspect hits transient 503 too)
    failSave = true
    failReceipt = true
    fireEvent.change(editorBox, { target: { value: 'v3-after-503' } })
    expect(editorBox).toHaveValue('v3-after-503')
    fireEvent.keyDown(editorBox, { key: 's', ctrlKey: true })
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Service Unavailable during save')
    expect(screen.getByRole('button', { name: 'save' })).toBeDisabled()
    // Header close, footer close, and nav tabs must be unlocked after 503 settles
    expect(screen.getAllByRole('button', { name: 'close' })[0]!).toBeEnabled()
    expect(screen.getAllByRole('button', { name: 'close' }).at(-1)!).toBeEnabled()
    expect(within(screen.getByRole('navigation', { name: 'tools' })).getByRole('button', { name: 'git' })).toBeEnabled()

    // Refresh status (inspect) hits transient 503 -> must stay unlocked for retry
    fireEvent.click(screen.getByRole('button', { name: 'inspect' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Service Unavailable during receipt')
    expect(screen.getByRole('button', { name: 'inspect' })).toBeEnabled()

    // Step 3 (recovered: inspect succeeds -> keepDraft unlocks -> Ctrl+S commits cleanly)
    failReceipt = false
    failSave = false
    fireEvent.click(screen.getByRole('button', { name: 'inspect' }))
    expect(await screen.findByRole('button', { name: 'keepDraft' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'keepDraft' }))
    expect(screen.getByRole('button', { name: 'save' })).toBeEnabled()
    fireEvent.keyDown(editorBox, { key: 's', ctrlKey: true })
    expect(await screen.findByText('saved')).toBeVisible()
    expect(remoteText).toBe('v3-after-503')

    // Verify Discard draft escape hatch after transient save 503
    failSave = true
    fireEvent.change(editorBox, { target: { value: 'v4-to-discard' } })
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Service Unavailable during save')
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValueOnce(true)
    fireEvent.click(screen.getByRole('button', { name: 'discard' }))
    expect(editorBox).toHaveValue('v3-after-503')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    confirmSpy.mockRestore()
  })

  test('SourceEdit browser draft journal 3-Step: healthy persist -> transient IDB read/write fault -> storage recovers & inspectBrowser/keepBrowser/edit recover', async () => {
    const context = fileContext()
    const baseJournal = documentJournalFixture()
    let failWrite = false
    let failRead = false
    const flakyJournal: NativeDocumentJournal = {
      read: async (key) => {
        if (failRead) throw new Error('IDB transiently locked on read')
        return baseJournal.read(key)
      },
      write: async (key, expectedRevision, draft) => {
        if (failWrite) throw new Error('IDB transiently locked on write')
        return baseJournal.write(key, expectedRevision, draft)
      },
    }

    const f = mountSourceTools({ context, documentJournal: flakyJournal })
    fireEvent.click(await screen.findByRole('button', { name: 'edit' }))
    const editorBox = await screen.findByRole('textbox', { name: 'content' })
    const editor = [...f.actions.edits.values()][0]!

    // Step 1 (healthy journal persist)
    fireEvent.change(editorBox, { target: { value: 'persisted-ok' } })
    await act(async () => { await editor.checkpoint() })
    expect(editor.retained).toBe(true)

    // Step 2 (transient write fault + transient inspectBrowser read fault)
    failWrite = true
    failRead = true
    fireEvent.change(editorBox, { target: { value: 'persisted-during-fault' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('IDB transiently locked on write')
    expect(editor.retained).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'inspectBrowser' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('IDB transiently locked on read')
    expect(screen.getByRole('button', { name: 'inspectBrowser' })).toBeEnabled()

    // Step 3 (storage recovers -> inspectBrowser & keepBrowser succeed and restore retained=true)
    failRead = false
    failWrite = false
    fireEvent.click(screen.getByRole('button', { name: 'inspectBrowser' }))
    expect(await screen.findByRole('button', { name: 'keepBrowser' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'keepBrowser' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'keepBrowser' })).not.toBeInTheDocument())
    expect(editorBox).toHaveValue('persisted-during-fault')
    expect(editor.retained).toBe(true)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  test('SourceSearch retry and official Git navigation keep the selected source', async () => {
    const context = fileContext()
    let failSearch = false
    context.services.documents.search = vi.fn(async (q: string) => {
      if (failSearch) throw new Error('503 Search backend offline')
      return [
        inspectedEntry('/source/dirA', 'directory'),
        inspectedEntry(`/source/${q || 'index'}.ts`, 'file'),
      ]
    })

    let mountedSession = context.owner.binding.target.sessionId
    const storage = new SourceFileStorageFixture()
    const journal = createSourceFileMutations({ storage, locks: new SourceFileLocksFixture(), channel: null })
    const actions = new SourceActions({ resolve: async () => context }, t, journal, documentJournalFixture())
    const openResource = vi.fn()
    const ctx = {
      get: () => undefined,
      locale: { subscribe: () => () => {}, getSnapshot: () => localeState },
      sidebarRight: { mounted: { getSnapshot: () => mountedSession }, openResourceIn: openResource },
    } as unknown as Context
    const props = { absolutePath: '/source/file.txt', sessionId: mountedSession, useAccess: () => true } as ComponentProps<typeof SourceTools>['props']
    const view = render(<SourceTools ctx={ctx} actions={actions} props={props} directory={true} t={t}/>)
    onTestFinished(() => { view.unmount(); actions.dispose(); journal.dispose() })

    fireEvent.click(await screen.findByRole('button', { name: 'tools' }))

    // SourceSearch 3-Step: healthy -> 503 -> recovered
    const queryInput = await screen.findByLabelText('query')
    fireEvent.change(queryInput, { target: { value: 'ok' } })
    expect(await screen.findByRole('button', { name: 'ok.ts' })).toBeVisible()

    failSearch = true
    fireEvent.change(queryInput, { target: { value: 'fault' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Search backend offline')
    expect(screen.queryByRole('button', { name: 'ok.ts' })).not.toBeInTheDocument()

    failSearch = false
    fireEvent.change(queryInput, { target: { value: 'recovered' } })
    expect(await screen.findByRole('button', { name: 'recovered.ts' })).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // BoundSourceTools sourceChanged 3-Step (Bug #2 fix): transient sidebarRight mismatch -> recovers & clears alert!
    mountedSession = 'other-session'
    fireEvent.click(screen.getByRole('button', { name: 'dirA' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('sourceChanged')

    mountedSession = context.owner.binding.target.sessionId
    fireEvent.click(screen.getByRole('button', { name: 'dirA' }))
    expect(await screen.findByLabelText('path')).toHaveValue('/source/dirA')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // The official Changes resource owns refresh, staged writes and diff recovery.
    mountedSession='wrong-session'
    fireEvent.click(screen.getByRole('button',{name:'git'}))
    expect(await screen.findByRole('alert')).toHaveTextContent('sourceChanged')
    expect(openResource).not.toHaveBeenCalled()
    mountedSession=context.owner.binding.target.sessionId
    fireEvent.click(screen.getByRole('button',{name:'git'}))
    expect(openResource).toHaveBeenCalledWith(mountedSession,'dsh-resource://forge-changes/'+encodeURIComponent(mountedSession)+'/local')
  })

  test('SourceManage & Upload 3-Step: inspect 503, manage 503 -> recover toolbar -> inspect 503 -> review storage fault -> readReceipt unlocks; upload resume & cancel 503 recover', async () => {
    const context = fileContext()
    let failInspect = false
    let failManage = false
    let failReceipt = false
    let failAppend = false
    let failStatus = false
    let failCancel = false
    let received = 0
    let lastOpId = ''

    context.services.documents.inspect = vi.fn(async (p: string) => {
      if (failInspect) throw new Error('503 Inspect RPC unavailable')
      return inspectedEntry(p, 'file', 'stat:v10')
    })
    context.services.mutations!.manage = vi.fn(async (req) => {
      if (failManage) throw new Error('503 Manage RPC dropped')
      return { status: 'applied' as const, operationId: req.operationId, value: inspectedEntry('/source/created.txt', 'file', 'stat:v11') }
    })
    context.services.mutations!.receipt = vi.fn(async () => {
      if (failReceipt) throw new Error('503 Receipt lookup unavailable')
      return null
    })
    context.services.uploads = {
      begin: vi.fn(async (req) => {
        lastOpId = req.operationId
        received = 0
        return { uploadId: 'up-r3', operationId: req.operationId, target: req.target, destination: req.destination, bytes: req.bytes, chunkBytes: 4, receivedBytes: 0 }
      }),
      append: vi.fn(async (req) => {
        if (failAppend) throw new Error('503 Chunk append dropped')
        received = req.offset + req.data.length
        return { uploadId: req.uploadId, receivedBytes: received }
      }),
      finish: vi.fn(async (req) => ({
        status: 'applied' as const, operationId: lastOpId,
        value: { kind: 'file' as const, resource: { target: req.target, document: { kind: 'file' as const, path: '/source/chunked.txt' } },
          file: { absolutePath: '/source/chunked.txt', version: 'stat:up3', bytes: received } },
      })),
      status: vi.fn(async (req) => {
        if (failStatus) throw new Error('503 Upload status unavailable')
        return {
          state: 'uploading' as const,
          transfer: { uploadId: req.uploadId, operationId: lastOpId, target: req.target,
            destination: { kind: 'file' as const, path: '/source/chunked.txt', baseline: { kind: 'absent' as const } },
            bytes: 6, chunkBytes: 4, receivedBytes: received },
        }
      }),
      cancel: vi.fn(async () => {
        if (failCancel) throw new Error('503 Upload cancel unavailable')
        return { state: 'cancelled' as const }
      }),
    }

    const storage = new SourceFileStorageFixture()
    const origWrite = storage.write.bind(storage)
    let failStorageWrite = false
    storage.write = async (owner, expectedRevision, receipt) => {
      if (failStorageWrite) throw new Error('IDB write quota lock')
      return origWrite(owner, expectedRevision, receipt)
    }

    const f = mountSourceTools({ context, storage })
    fireEvent.click(await screen.findByRole('button', { name: 'tools' }))
    expect(screen.getByRole('navigation', { name: 'tools' })).toBeVisible()

    // 1. Inspect target 3-Step: healthy -> 503 -> recovered
    fireEvent.click(screen.getByRole('button', { name: 'target' }))
    expect(await screen.findByText(/stat:v10/)).toBeVisible()

    failInspect = true
    fireEvent.click(screen.getByRole('button', { name: 'target' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Inspect RPC unavailable')

    failInspect = false
    fireEvent.click(screen.getByRole('button', { name: 'target' }))
    expect(await screen.findByText(/stat:v10/)).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // 2. Manage submit 3-Step + recover toolbar button + inspect 503 + review storage fault -> readReceipt unlocks
    fireEvent.change(screen.getByLabelText('operation'), { target: { value: 'create-file' } })
    expect(screen.getByLabelText('operation')).toHaveValue('create-file')
    fireEvent.change(screen.getByLabelText('name'), { target: { value: 'created.txt' } })
    expect(screen.getByLabelText('name')).toHaveValue('created.txt')
    failManage = true
    fireEvent.submit(screen.getByLabelText('operation').closest('form')!)
    expect(await screen.findByRole('button', { name: 'inspect' })).toBeVisible()
    expect(screen.getByLabelText('operation')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'upload' })).toBeDisabled()

    // Close dialog -> BoundSourceTools::button::onClick@3 ('recover') appears -> click to reopen manage
    fireEvent.click(screen.getAllByRole('button', { name: 'close' })[0]!)
    const recoverBtn = await screen.findByRole('button', { name: 'recover' })
    expect(recoverBtn).toBeVisible()
    fireEvent.click(recoverBtn)

    // Inspect hits transient 503 -> must stay unlocked for retry
    const inspectAfterRecover = await screen.findByRole('button', { name: 'inspect' })
    expect(inspectAfterRecover).toBeVisible()
    failReceipt = true
    fireEvent.click(inspectAfterRecover)
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Receipt lookup unavailable')
    expect(screen.getByRole('button', { name: 'inspect' })).toBeEnabled()

    // Inspect recovers -> review hits transient storage write error -> readReceipt + review unlocks!
    failReceipt = false
    fireEvent.click(screen.getByRole('button', { name: 'inspect' }))
    const reviewBtn = await screen.findByRole('button', { name: 'review' })
    await waitFor(() => expect(reviewBtn).toBeEnabled())

    failStorageWrite = true
    fireEvent.click(reviewBtn)
    const readReceiptBtn = await screen.findByRole('button', { name: 'readReceipt' })
    expect(screen.getByRole('alert')).toHaveTextContent('IDB write quota lock')

    failStorageWrite = false
    fireEvent.click(readReceiptBtn)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'readReceipt' })).not.toBeInTheDocument())
    fireEvent.click(await screen.findByRole('button', { name: 'inspect' }))
    const reviewBtn2 = await screen.findByRole('button', { name: 'review' })
    await waitFor(() => expect(reviewBtn2).toBeEnabled())
    fireEvent.click(reviewBtn2)
    await waitFor(() => expect(screen.getByLabelText('operation')).toBeEnabled())
    expect(screen.queryByRole('button', { name: 'recover' })).not.toBeInTheDocument()

    // Healthy submit succeeds after full recovery -> opens created file & closes dialog; reopen tools to see 'completed' receipt
    failManage = false
    fireEvent.change(screen.getByLabelText('name'), { target: { value: 'created.txt' } })
    fireEvent.submit(screen.getByLabelText('operation').closest('form')!)
    await waitFor(() => expect(f.openResource).toHaveBeenCalledOnce())
    fireEvent.click(screen.getByRole('button', { name: 'tools' }))
    expect(await screen.findByText('completed')).toBeVisible()

    // 3. Upload resume 3-Step: append 503 -> resumeUpload status 503 -> retry resumeUpload finishes!
    const uploadInput = screen.getByLabelText('upload', { selector: 'input[type="file"]' })
    failAppend = true
    fireEvent.change(uploadInput, { target: { files: [new File(['hello!'], 'chunked.txt', { type: 'text/plain' })] } })
    const resumeBtn = await screen.findByRole('button', { name: 'resumeUpload' })

    failAppend = false
    failStatus = true
    fireEvent.click(resumeBtn)
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Upload status unavailable')
    expect(screen.getByRole('button', { name: 'resumeUpload' })).toBeEnabled()

    failStatus = false
    fireEvent.click(screen.getByRole('button', { name: 'resumeUpload' }))
    expect(await screen.findByText('completed')).toBeVisible()
    expect(screen.getByRole('button', { name: 'upload' })).toBeEnabled()

    // 4. Upload cancel 3-Step: append 503 -> cancelUpload 503 -> retry cancelUpload settles & unlocks!
    failAppend = true
    fireEvent.change(uploadInput, { target: { files: [new File(['hello!'], 'chunked.txt', { type: 'text/plain' })] } })
    const cancelBtn = await screen.findByRole('button', { name: 'cancelUpload' })

    failCancel = true
    fireEvent.click(cancelBtn)
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Upload cancel unavailable')
    expect(screen.getByRole('button', { name: 'cancelUpload' })).toBeEnabled()

    failCancel = false
    fireEvent.click(screen.getByRole('button', { name: 'cancelUpload' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'upload' })).toBeEnabled())
    expect(screen.queryByRole('button', { name: 'cancelUpload' })).not.toBeInTheDocument()
  })

  test('NativeSourceSearchPanel 3-Step: capabilities/search/archived/loadMore/occurrences/open/returnToOrigin 503 & stalled cancel all recover cleanly (incl. Bug #3)', async () => {
    const user = userEvent.setup()
    let failCaps = false
    let failSearch = false
    let failLoadMore = false
    let failOcc = false
    let failRead = false
    let failOpen = false
    let holdSearch: ReturnType<typeof deferred<unknown>> | null = null

    const api: NativeSourceQueryApi = {
      nativeCapabilities: vi.fn(async () => {
        if (failCaps) return { ok: false as const, error: new Error('503 Capabilities temporarily unavailable') }
        return {
          ok: true as const,
          value: {
            protocolVersion: '0.165.0', runtime: 'fixture',
            methods: { 'thread/search': 'read', 'thread/searchOccurrences': 'read', 'thread/read': 'read' },
            unavailable: {},
          },
        }
      }),
      nativeCall: vi.fn(async (req) => {
        if (req.method === 'thread/search') {
          if (holdSearch) return { ok: true as const, value: { status: 'accepted' as const, message: '', result: await holdSearch.promise } }
          if (failSearch) throw new Error('503 Thread search unavailable')
          const cursor = req.params?.cursor as string | null
          if (req.params?.archived) {
            return { ok: true as const, value: { status: 'accepted' as const, message: '', result: { data: [{ thread: threadRow('arch-r'), snippet: 'arch recovered' }], nextCursor: null } } }
          }
          const pageNum = cursor ? Number(cursor.slice(1)) : 0
          if (pageNum === 8 && failLoadMore) throw new Error('503 Load more page failed')
          if (pageNum < 8) {
            return { ok: true as const, value: { status: 'accepted' as const, message: '', result: { data: [{ thread: threadRow(`r-${pageNum}`), snippet: `row ${pageNum}` }], nextCursor: `p${pageNum + 1}` } } }
          }
          return { ok: true as const, value: { status: 'accepted' as const, message: '', result: { data: [{ thread: threadRow('r-8'), snippet: 'row 8 recovered' }], nextCursor: null } } }
        }
        if (req.method === 'thread/searchOccurrences') {
          if (failOcc) throw new Error('503 Occurrence lookup unavailable')
          const cursor = req.params?.cursor as string | null
          if (!cursor) {
            return { ok: true as const, value: { status: 'accepted' as const, message: '', result: {
              data: [{ turnId: 't1', itemId: 'i1', turnCursor: 'tc1', snippet: 'alpha hit one', snippetMatchRange: { start: 0, end: 5 } }],
              nextCursor: 'occ-p2',
            } } }
          }
          return { ok: true as const, value: { status: 'accepted' as const, message: '', result: {
            data: [{ turnId: 't2', itemId: 'i2', turnCursor: 'tc2', snippet: 'alpha hit two', snippetMatchRange: { start: 0, end: 5 } }],
            nextCursor: null,
          } } }
        }
        if (req.method === 'thread/read') {
          if (failRead) throw new Error('503 Thread read unavailable')
          return { ok: true as const, value: { status: 'accepted' as const, message: '', result: { thread: threadRow(String(req.params?.threadId)) } } }
        }
        throw new Error(`Unexpected ${req.method}`)
      }),
    }

    const open = vi.fn(async (_target: NativeHistoryTarget) => {
      if (failOpen) throw new Error('503 Origin pane temporarily offline')
    })
    const origin: NativeHistoryTarget = { hostId: route.hostId, sessionId: `hhpi:${route.machineId}:${route.sourceId}:codex:orig` }
    const controller = new NativeSourceSearch(route, api, () => true)
    disposers.push(() => controller.dispose())

    render(<NativeSourceSearchPanel controller={controller} open={open} origin={origin} conversationSessionId={origin.sessionId} language="en"/>)
    const box = screen.getByRole('searchbox', { name: 'Message query' })
    const submitBtn = () => screen.getByRole('button', { name: 'Search conversations' })

    // 1. Capabilities 503 must NOT poison NativeSourceReads.capabilities cache
    failCaps = true
    await user.type(box, 'alpha')
    expect(box).toHaveValue('alpha')
    await user.click(submitBtn())
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Capabilities temporarily unavailable')
    expect(submitBtn()).toBeEnabled()

    failCaps = false
    await user.click(submitBtn())
    expect(await screen.findByText('row 7')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // 2. Load more matches 503 -> re-search -> Load more succeeds
    failLoadMore = true
    await user.click(screen.getByRole('button', { name: 'Load more matches' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Load more page failed')
    failLoadMore = false
    await user.click(submitBtn())
    expect(await screen.findByRole('button', { name: 'Load more matches' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Load more matches' }))
    expect(await screen.findByText('row 8 recovered')).toBeVisible()

    // 3. Hung search -> Cancel search unlocks -> immediate next search succeeds
    holdSearch = deferred<unknown>()
    await user.click(submitBtn())
    const cancelBtn = await screen.findByRole('button', { name: 'Cancel search' })
    expect(cancelBtn).toBeVisible()
    await user.click(cancelBtn)
    await act(async () => { holdSearch!.resolve({ data: [{ thread: threadRow('late'), snippet: 'stale late' }], nextCursor: null }); await Promise.resolve() })
    expect(screen.queryByText('stale late')).not.toBeInTheDocument()
    holdSearch = null
    await user.click(submitBtn())
    expect(await screen.findByText('row 0')).toBeVisible()

    // 4. Show message matches 503 -> retry loads page 1 -> Open this match 503 -> Read next matches clears stale open error (Bug #3) & loads page 2!
    failOcc = true
    await user.click(screen.getAllByRole('button', { name: 'Show message matches' })[0]!)
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Occurrence lookup unavailable')

    failOcc = false
    await user.click(screen.getAllByRole('button', { name: 'Show message matches' })[0]!)
    expect(await screen.findByText(/hit one/)).toBeVisible()

    // Trigger transient open error on match 1 -> then Read next matches clears stale local error (Bug #3) and loads page 2
    failRead = true
    await user.click(screen.getAllByRole('button', { name: 'Open this match' })[0]!)
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Thread read unavailable')
    failRead = false
    await user.click(screen.getByRole('button', { name: 'Read next matches' }))
    expect(await screen.findByText(/hit two/)).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // Open this match recovers cleanly
    await user.click(screen.getAllByRole('button', { name: 'Open this match' })[0]!)
    await waitFor(() => expect(open).toHaveBeenCalledWith(expect.objectContaining({ turnCursor: 'tc1' })))

    // Back to results & Open conversation 503 -> recovers
    await user.click(screen.getByRole('button', { name: 'Back to results' }))
    expect(screen.queryByRole('button', { name: 'Back to results' })).not.toBeInTheDocument()
    failRead = true
    await user.click(screen.getAllByRole('button', { name: 'Open conversation' })[0]!)
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Thread read unavailable')
    failRead = false
    await user.click(screen.getAllByRole('button', { name: 'Open conversation' })[0]!)
    await waitFor(() => expect(open).toHaveBeenCalledWith({ hostId: route.hostId, sessionId: `hhpi:${route.machineId}:${route.sourceId}:codex:r-0` }))

    // Archived checkbox 503 -> recovers
    failSearch = true
    const archivedBox = screen.getByRole('checkbox', { name: 'Search archived history' })
    await user.click(archivedBox)
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Thread search unavailable')
    expect(archivedBox).toBeEnabled()
    failSearch = false
    await user.click(submitBtn())
    expect(await screen.findByText('arch recovered')).toBeVisible()

    // Scope radio 503 recovery (conversation scope thread/read 503 -> switch back to source & retry conversation)
    await user.click(screen.getByRole('radio', { name: 'Current conversation' }))
    expect(screen.getByRole('button', { name: 'Search conversation' })).toBeVisible()
    failRead = true
    await user.click(screen.getByRole('button', { name: 'Search conversation' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Thread read unavailable')
    expect(screen.getByRole('radio', { name: 'This Agent’s conversations' })).toBeEnabled()
    failRead = false
    await user.click(screen.getByRole('button', { name: 'Search conversation' }))
    expect(await screen.findByText(/hit one/)).toBeVisible()
    await user.click(screen.getByRole('radio', { name: 'This Agent’s conversations' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // Return to origin 503 -> recovers
    failOpen = true
    await user.click(screen.getByRole('button', { name: 'Return to origin' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('503 Origin pane temporarily offline')
    failOpen = false
    await user.click(screen.getByRole('button', { name: 'Return to origin' }))
    await waitFor(() => expect(open).toHaveBeenLastCalledWith(origin))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

import { SourceRepository } from '../../src/client/source-repository.tsx'
test('Source repository choice is explicit, recovers and releases on pane close',async()=>{
  const results={ok:true,value:{root:'C:/Documents',workspaceId:'workspace',paths:['thesis','papers/other']}}
  const repositories=vi.fn().mockResolvedValueOnce(results).mockRejectedValueOnce(Error('source offline')).mockResolvedValue(results)
  const selection=new Map()
  const ctx={locale:{getSnapshot:()=>({active:'en'})},remote:{sourceWorkspace:{repositories}},hapiForgeSelection:selection,
    get:(name:string)=>name==='remote.sourceWorkspace'?{repositories}:selection,modules:{subscribeModules:()=>()=>{},activeRecords:()=>[]}} as unknown as Context
  const view=()=>render(<SourceRepository ctx={ctx} id="hhpi:test"><span>official</span></SourceRepository>)
  const first=view()
  expect(await screen.findByRole('button',{name:'thesis'})).toBeVisible()
  expect(selection.size).toBe(0)
  first.unmount()
  const next=view()
  fireEvent.click(await screen.findByRole('button',{name:'Try again'}))
  expect(await screen.findByRole('button',{name:'papers/other'})).toBeVisible()
  expect(screen.queryByText('official')).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'thesis'}))
  expect(selection.get('hhpi:test')).toEqual({sessionId:'hhpi:test',workspaceId:'workspace',path:'thesis'})
  expect(screen.getByText('official')).toBeVisible()
  next.unmount()
  expect(selection.size).toBe(0)
})
