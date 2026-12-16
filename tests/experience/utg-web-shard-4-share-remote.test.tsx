/**
 * Shard 4 Adversarial & Real DOM Runtime Verification Suite.
 *
 * Covers all 11 assigned UI modules (68 cataloged JSX interactive actions,
 * eliminating all 38 zero-hit runtime handlers) with adversarial & fault tests:
 *  1. src/client/turn-share.tsx
 *  2. src/client/remote-codex-actions.tsx
 *  3. src/client/composer-attachment-recovery.tsx
 *  4. src/client/remote-native-services.tsx
 *  5. src/client/artifact-preview.tsx
 *  6. src/client/composer-picker/index.tsx
 *  7. src/client/composer-picker/presentation.tsx
 *  8. src/client/source-plan.tsx
 *  9. src/client/federation.tsx
 * 10. src/client/remote-controls.tsx
 * 11. src/client/remote-native-history.tsx
 */
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer'
import { createElement, useState, type ComponentProps, type ComponentType, type ReactNode } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { newTestSession } from '../rc2-session.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionBinding, SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ComposerAttachment, ComposerAttachmentsProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'

import { installTurnSharing } from '../../src/client/turn-share.tsx'
import { CodexActions } from '../../src/client/remote-codex-actions.tsx'
import { installComposerAttachmentRecovery } from '../../src/client/composer-attachment-recovery.tsx'
import { installSourceComposerBridge } from '../../src/client/source-composer.tsx'
import { RemoteNativeServicesPanel } from '../../src/client/remote-native-services.tsx'
import { ArtifactContent } from '../../src/client/artifact-preview.tsx'
import { SourceControls, type InputProps } from '../../src/client/composer-picker/index.tsx'
import { EffortChoices, SourceControlRow } from '../../src/client/composer-picker/presentation.tsx'
import type { PickerData, PickerPending } from '../../src/client/composer-picker/data.ts'
import { SourcePlanActions, proposedPlanText } from '../../src/client/source-plan.tsx'
import { installFederation } from '../../src/client/federation.tsx'
import { SourceApprovalControl, SourceDeliveryStatus } from '../../src/client/remote-controls.tsx'
import { NativeThreadHistory, RemoteNativeHistoryPanel } from '../../src/client/remote-native-history.tsx'
import { NativeActionOwner } from '../../src/client/remote-native-actions.ts'
import { SourceDirectory } from '../../src/client/source-capabilities.ts'
import { WorkspaceApplicationIdentity } from '../../src/client/application-identity.ts'
import { createWorkspaceUpdatePreparations } from '../../src/client/update-preparation.ts'
import { WorkspacePaneProvider } from '../../src/client/surface/pane-context.tsx'
import type { WorkspacePaneNavigation } from '../../src/client/pane-navigation.ts'
import { workspaceDocumentAddress } from '../../src/workspace/artifacts.ts'
import type { WorkspaceResource } from '../../src/workbench-types.ts'
import type { WorkspaceDocument } from '../../src/workspace/service-types.ts'
import type { SourceApproval, SourceSession } from '../../src/remote/protocol.ts'
import type { CodexCall, CodexCallResult } from '../../src/remote/codex-access.ts'
import type { HhpiRemoteApi } from '../../src/hhpi-api.ts'
import type { RemoteSourceSession } from '../../src/client/remote-sessions.ts'
import type { SourceDelivery } from '../../src/client/remote-outbox.ts'
import type { NativeHistoryTarget, NativeSourceQueryApi } from '../../src/client/sidebar-search-query.ts'
import type { AppShareTarget } from '../../src/workspace/app-service-types.ts'
import { sessionResourceId, type WorkspaceController, type WorkspaceRenderOptions } from '../../src/client/controller.ts'
import type { createWorkspaceUiBridge } from '../../src/client/workspace-ui.ts'
import { officialChat } from '../official-conversation-fixture.ts'
import { fileContext } from '../source-file-context-fixture.ts'
import { memoryOperations } from '../fixtures/operation-transactions.ts'
import { mcpServer, nativeServicesFixture } from '../fixtures/native-services.ts'
import { input as editorFixture, pane as paneFixture } from './fixtures.tsx'

const captureState = vi.hoisted(() => ({
  html2canvas: vi.fn(async () => ({
    toBlob: (cb: (blob: Blob | null) => void) => cb(new Blob(['png-bytes'], { type: 'image/png' })),
  })),
  captureShareTurn: vi.fn(async () => ({
    html: '<pre><code>const longLine = "hello world";</code></pre><p>answer</p>',
    text: 'answer',
    styles: { '--bg-primary': '#ffffff' },
  })),
}))

vi.mock('../../src/client/turn-share-dom.ts', () => ({
  hasShareTurnDom: () => true,
  captureShareTurn: (...args: unknown[]) => captureState.captureShareTurn(...(args as [])),
}))

vi.mock('../../src/client/client-chunks.ts', () => ({
  loadCapture: async () => ({ default: captureState.html2canvas }),
  loadVoiceComposer: async () => ({}),
}))

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const { nativeTaskPrimitives } = await import('../fixtures/native-task-primitives.tsx')
  return {
    ...nativeTaskPrimitives,
    CodeBlock: ({ code, wrap }: { code: string; wrap?: boolean }) => <pre data-testid="code-block" data-wrap={String(wrap)}>{code}</pre>,
    ImageLightbox: ({ src, alt, onClose, labels }: { src: string; alt: string; onClose: () => void; labels?: { dialog?: string; close?: string } }) => (
      <div role="dialog" aria-label={labels?.dialog ?? 'Image'}>
        <img src={src} alt={alt} />
        <button type="button" onClick={onClose}>{labels?.close ?? 'Close'}</button>
      </div>
    ),
    languageForPath: () => 'typescript',
    MarkdownDelegateProvider: ({ children }: { children: ReactNode }) => children,
    MarkdownText: ({ text }: { text?: string }) => <div data-testid="md-text">{text ?? ''}</div>,
  }
})

beforeEach(() => {
  captureState.html2canvas.mockReset()
  captureState.html2canvas.mockImplementation(async () => ({
    toBlob: (cb: (blob: Blob | null) => void) => cb(new Blob(['png-bytes'], { type: 'image/png' })),
  }))
  captureState.captureShareTurn.mockReset()
  captureState.captureShareTurn.mockImplementation(async () => ({
    html: '<pre><code>const longLine = "hello world";</code></pre><p>answer</p>',
    text: 'answer',
    styles: { '--bg-primary': '#ffffff' },
  }))
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } },
  })
})

// ============================================================================
// 1. src/client/turn-share.tsx (all 7 missed handlers + adversarial failures)
// ============================================================================
describe('Shard 4: turn-share.tsx', () => {
  function turnShareFixture(options?: { createError?: Error }) {
    const native = newTestSession(SessionId('share-s4')), chat = officialChat()
    const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'question' }] })
    native.append('user/message', user, { surfaceOp: 'append' })
    native.append('turn/start', { turn: 1 })
    native.append('step/start', { turn: 1, step: 1 })
    const message = createAssistantMessage({ source: { provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: 'answer' }] })
    const body = native.append('assistant/message', { turn: 1, step: 1, stream: [], message }, { surfaceOp: 'append' })
    native.append('step/end', { turn: 1, step: 1 })
    native.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const entries: SessionEventLikeEntry[] = native.snapshotEvents().map(event => ({ type: 'event', event }))
    chat.assembler.replaceWindow(entries as Parameters<typeof chat.assembler.replaceWindow>[0], false)
    chat.assembler.activateTarget('chat')
    chat.assembler.flush()
    const snapshot = chat.assembler.snapshot('chat') as unknown as ChatSnapshot
    const sessionId = 'ordinary-share-s4'
    const binding = {
      sessionId,
      session: { getSnapshot: () => ({ removed: false }), sourceEpoch: 'epoch-1' },
      eventSource: { getSnapshot: () => ({ entries, hasMore: false, revision: 1 }) },
    } as unknown as SessionBinding
    const create = vi.fn(async (_target: AppShareTarget) => {
      if (options?.createError) throw options.createError
      return 'https://share.invalid/s4'
    })
    const conversation = {
      activate() {},
      target: () => ({ getSnapshot: () => snapshot }),
      readingView: { snapshot: { getSnapshot: () => ({ phase: 'ready', busy: false, version: 'v1', entries }) } },
    }
    let Action: ComponentType<Record<string, unknown>> | undefined
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en' }) },
      sessions: { binding: () => binding },
      uiConversation: { binding: () => conversation },
      get: (key: string) => (key === 'sourceSharing' ? { create } : undefined),
      slots: {
        inject: (_name: string, cb: () => unknown) => cb(),
        register: (_def: unknown, component: typeof Action) => { Action = component; return () => {} },
      },
    } as unknown as Context
    const stop = installTurnSharing(ctx)
    const props = {
      sessionId,
      sessionBinding: binding,
      messageId: message.id,
      useChat: (selector: (value: ChatSnapshot) => unknown) => selector(snapshot),
      useSessions: (selector: (value: unknown) => unknown) => selector({ byId: { [sessionId]: { displayTitle: 'Shard 4 Share Title' } } }),
    }
    const pane = { hostId: 'host-s4', paneId: 'pane-s4' } as WorkspacePaneNavigation
    const ShareAction = Action!
    const View = () => (
      <WorkspacePaneProvider value={pane}>
        <section data-pane-id="pane-s4"><ShareAction {...props} /></section>
      </WorkspacePaneProvider>
    )
    return { View, create, body, close: async () => { stop(); await chat.close() } }
  }

  test('toggles metadata/width/wrap, runs Save PNG, Copy image, Share image, and Close with failure & AbortError recovery', async () => {
    const f = turnShareFixture({ createError: new Error('Share link server 503') })
    onTestFinished(async () => { await f.close() })

    const createUrl = vi.fn(() => 'blob:turn-png')
    const revokeUrl = vi.fn()
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: createUrl, revokeObjectURL: revokeUrl }))
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 960, 480))
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const clipboardWrite = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: clipboardWrite } })
    vi.stubGlobal('ClipboardItem', class MockClipboardItem {
      constructor(public items: Record<string, unknown>) {}
    })
    const canShare = vi.fn(() => true)
    const share = vi.fn(async () => {})
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: canShare })
    Object.defineProperty(navigator, 'share', { configurable: true, value: share })

    const view = render(<f.View />)
    fireEvent.click(screen.getByRole('button', { name: 'Share this turn' }))

    // Wait for snapshot capture to enable Save PNG
    const saveBtn = await screen.findByRole('button', { name: 'Save PNG' })
    await waitFor(() => expect(saveBtn).toBeEnabled())

    // 1) Toggle metadata checkbox (line 159) — uncheck Title, check Machine
    const titleBox = screen.getByLabelText('Title') as HTMLInputElement
    const machineBox = screen.getByLabelText('Machine') as HTMLInputElement
    expect(titleBox.checked).toBe(true)
    expect(machineBox.checked).toBe(false)
    fireEvent.click(titleBox)
    expect(titleBox.checked).toBe(false)
    fireEvent.click(machineBox)
    expect(machineBox.checked).toBe(true)
    expect(view.container.querySelector('.hapi-turn-share-metadata')).toHaveTextContent('host-s4')

    // 2) Change Image width select (line 163)
    const widthSelect = screen.getByLabelText('Image width') as HTMLSelectElement
    fireEvent.change(widthSelect, { target: { value: '1200' } })
    expect(widthSelect.value).toBe('1200')
    expect((view.container.querySelector('.hapi-turn-share-image') as HTMLElement).style.width).toBe('1200px')

    // 3) Toggle Wrap code lines checkbox (line 165)
    const wrapBox = screen.getByLabelText('Wrap code lines') as HTMLInputElement
    expect(wrapBox.checked).toBe(true)
    fireEvent.click(wrapBox)
    expect(wrapBox.checked).toBe(false)
    expect(view.container.querySelector('.hapi-turn-share-image')).not.toHaveClass('hapi-share-wrap')

    // 4) Save PNG success (line 175)
    fireEvent.click(saveBtn)
    await waitFor(() => expect(screen.getByText('Image ready.')).toBeVisible())
    expect(anchorClick).toHaveBeenCalledTimes(1)
    expect(createUrl).toHaveBeenCalledTimes(1)

    // 5) Save PNG adversarial failure when canvas.toBlob returns null
    captureState.html2canvas.mockImplementationOnce(async () => ({
      toBlob: (cb: (blob: Blob | null) => void) => cb(null),
    }))
    fireEvent.click(saveBtn)
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not create a PNG|PNG/i)

    // 6) Copy image success & synchronous ClipboardItem rejection + async clipboard rejection (line 176)
    const copyBtn = screen.getByRole('button', { name: 'Copy image' })
    fireEvent.click(copyBtn)
    await waitFor(() => expect(clipboardWrite).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('Image ready.')).toBeVisible())

    // Adversarial: clipboard.write rejects AND html2canvas rejects (must not leak unhandled rejection!)
    clipboardWrite.mockRejectedValueOnce(new Error('Clipboard permission denied'))
    captureState.html2canvas.mockRejectedValueOnce(new Error('Canvas tainted'))
    fireEvent.click(copyBtn)
    expect(await screen.findByRole('alert')).toBeVisible()
    await waitFor(() => expect(copyBtn).toBeEnabled())

    // 7) Share image: canShare=false error, AbortError silent dismiss, and success (line 177)
    const shareBtn = screen.getByRole('button', { name: 'Share image…' })
    canShare.mockReturnValueOnce(false)
    fireEvent.click(shareBtn)
    expect(await screen.findByRole('alert')).toHaveTextContent(/File sharing is unavailable/i)

    // AbortError must NOT show error alert
    canShare.mockReturnValueOnce(true)
    share.mockRejectedValueOnce(new DOMException('User cancelled', 'AbortError'))
    fireEvent.click(shareBtn)
    await waitFor(() => expect(shareBtn).toBeEnabled())
    expect(screen.queryByRole('alert')).toBeNull()

    // Share image success
    canShare.mockReturnValueOnce(true)
    share.mockResolvedValueOnce(undefined)
    fireEvent.click(shareBtn)
    await waitFor(() => expect(screen.getByText('Image ready.')).toBeVisible())

    // 8) Create account link failure surfaces alert and re-enables button (line 178)
    const linkBtn = screen.getByRole('button', { name: 'Create account link' })
    fireEvent.click(linkBtn)
    expect(await screen.findByRole('alert')).toBeVisible()
    await waitFor(() => expect(linkBtn).toBeEnabled())

    // 9) Close share preview button unmounts dialog (line 156)
    fireEvent.click(screen.getByRole('button', { name: 'Close share preview' }))
    expect(screen.queryByRole('dialog', { name: 'Share this turn' })).toBeNull()
  })
})

// ============================================================================
// 2. src/client/remote-codex-actions.tsx (all 6 missed handlers + faults)
// ============================================================================
describe('Shard 4: remote-codex-actions.tsx', () => {
  function codexFixture(overrides?: Partial<SourceSession>, methodModes?: Record<string, string>) {
    const metadata: SourceSession = {
      id: 'hhpi:m1:src1:codex:thread-1',
      machineId: 'm1',
      sourceId: 'src1',
      engine: 'codex',
      nativeId: 'thread-1',
      title: 'Codex task',
      cwd: '/repo',
      status: 'idle',
      updatedAt: 1,
      activeTurnId: null,
      pendingRequests: [],
      capabilities: { send: true, steer: true, cancel: true, approve: true, files: true },
      codex: { model: 'gpt-5', reasoningEffort: 'high', parentThreadId: null, agentNickname: null, settings: { collaborationMode: { mode: 'default' } } },
      ...overrides,
    }
    const calls: CodexCall[] = []
    let callImpl: (req: CodexCall) => Promise<CodexCallResult> = async (req) => {
      if (req.method === 'thread/fork') return { status: 'accepted', message: 'Forked', targetNativeId: 'thread-forked-99' }
      return { status: 'accepted', message: 'OK' }
    }
    let receiptImpl: () => Promise<CodexCallResult> = async () => ({ status: 'accepted', message: 'Recovered', targetNativeId: 'thread-forked-99' })
    const api = {
      nativeCapabilities: vi.fn(async () => ({
        ok: true,
        value: {
          sourceId: 'src1',
          methods: methodModes ?? {
            'thread/settings/update': 'write',
            'thread/compact/start': 'write',
            'review/start': 'write',
            'thread/fork': 'write',
          },
          unavailable: {},
        },
      })),
      nativeCall: vi.fn(async (req: CodexCall) => {
        calls.push(req)
        return { ok: true, value: await callImpl(req) }
      }),
      nativeReceipt: vi.fn(async () => ({ ok: true, value: await receiptImpl() })),
    } as unknown as HhpiRemoteApi
    const actions = new NativeActionOwner({
      call: async (req) => { const r = await api.nativeCall!(req); if (!r.ok) throw r.error; return r.value },
      receipt: async (req) => { const r = await api.nativeReceipt!(req); if (!r.ok) throw r.error; return r.value },
    }, { createLedger: memoryOperations })
    actions.setStorage({ storage: localStorage, scope: crypto.randomUUID() })
    const directory = new SourceDirectory(api, 'src1')
    const openSession = vi.fn()
    const pane = { hostId: 'm1', paneId: 'pane-c', openSession } as unknown as WorkspacePaneNavigation
    const session = {
      sessionId: metadata.id,
      nativeActions: actions,
      sourceDirectory: () => directory,
      metadata: { getSnapshot: () => metadata, subscribe: () => () => {} },
    } as unknown as RemoteSourceSession
    const ctx = {
      get: (k: string) => (k === 'hapiWorkspacePane' ? pane : undefined),
      remote: { hhpi: api },
      hhpiSessions: { captureWorkspaceAccess: () => ({ signal: new AbortController().signal, assertCurrent() {} }) },
    } as unknown as Context
    onTestFinished(() => { actions.dispose(); directory.dispose() })
    return {
      ctx, session, metadata, actions, directory, api, calls, openSession,
      setCallImpl(fn: typeof callImpl) { callImpl = fn },
      setReceiptImpl(fn: typeof receiptImpl) { receiptImpl = fn },
    }
  }

  test('executes plan toggle, compact, review, fork, open forked session, and unresolved recovery + failure rejection', async () => {
    const f = codexFixture()
    const user = userEvent.setup()
    render(<CodexActions ctx={f.ctx} session={f.session} metadata={f.metadata} zh={false} />)

    const planBtn = screen.getByRole('button', { name: 'Switch to plan mode' })
    const compactBtn = screen.getByRole('button', { name: 'Compact context' })
    const reviewBtn = screen.getByRole('button', { name: 'Review uncommitted changes' })
    const forkBtn = screen.getByRole('button', { name: 'Fork conversation' })
    await waitFor(() => expect(planBtn).toBeEnabled())

    // 1) Switch to plan mode (line 77)
    await user.click(planBtn)
    await waitFor(() => expect(f.calls.some(c => c.method === 'thread/settings/update')).toBe(true))
    expect(screen.getByRole('status')).toHaveTextContent('Action complete.')

    // 2) Compact context (line 80) — first simulate RPC rejection (adversarial)
    f.setCallImpl(async () => ({ status: 'rejected', message: 'Compact rejected by engine' }))
    await user.click(compactBtn)
    expect(await screen.findByRole('alert')).toBeVisible()
    await waitFor(() => expect(compactBtn).toBeEnabled())

    // Compact succeeds on retry
    f.setCallImpl(async () => ({ status: 'accepted', message: 'Compacted' }))
    await user.click(compactBtn)
    await waitFor(() => expect(f.calls.filter(c => c.method === 'thread/compact/start')).toHaveLength(2))

    // 3) Review uncommitted changes (line 81) — indeterminate triggers unresolved recovery button (line 86)
    f.setCallImpl(async () => ({ status: 'indeterminate', message: 'Lost ack' }))
    await user.click(reviewBtn)
    const refreshStatusBtn = await screen.findByRole('button', { name: 'Refresh status' })
    expect(reviewBtn).toBeDisabled()

    // Click Refresh status (line 86) to recover review via nativeReceipt
    f.setReceiptImpl(async () => ({ status: 'accepted', message: 'Review started' }))
    await user.click(refreshStatusBtn)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Refresh status' })).toBeNull())
    expect(screen.getByRole('status')).toHaveTextContent('Action complete.')

    // 4) Fork conversation (line 82) -> opens forked session & renders Open forked conversation (line 83)
    f.setCallImpl(async () => ({ status: 'accepted', message: 'Forked', result: { thread: { id: 'thread-forked-99' } } }))
    await user.click(forkBtn)
    const openForkBtn = await screen.findByRole('button', { name: 'Open forked conversation' })
    expect(f.openSession).toHaveBeenCalledTimes(1)

    // 5) Click Open forked conversation (line 83)
    await user.click(openForkBtn)
    expect(f.openSession).toHaveBeenCalledTimes(2)
  })

  test('disables idle-only actions while running, hides plan toggle without model, and guards offline state', async () => {
    const f = codexFixture({
      status: 'running',
      codex: { model: null, reasoningEffort: null, parentThreadId: null, agentNickname: null },
      connection: { state: 'offline' } as SourceSession['connection'],
    })
    render(<CodexActions ctx={f.ctx} session={f.session} metadata={f.metadata} zh={false} />)
    expect(screen.queryByRole('button', { name: /plan mode|execution mode/i })).toBeNull()
    expect(screen.getByRole('button', { name: 'Compact context' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Review uncommitted changes' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Fork conversation' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Fork conversation' }))
    expect(f.calls).toHaveLength(0)
  })
})

// ============================================================================
// 3. src/client/composer-attachment-recovery.tsx (all 5 missed handlers + faults)
// ============================================================================
describe('Shard 4: composer-attachment-recovery.tsx', () => {
  function idbBoundary() {
    const records = new Map<string, unknown>()
    let seededValue: unknown = undefined
    let seededApplied = false
    let failNextRead: Error | null = null
    let failNextWrite: Error | null = null
    const database = {
      onversionchange: undefined as (() => void) | undefined,
      close() {},
      transaction(_name: string, mode?: string) {
        const staged = new Map<string, unknown>()
        let aborted = false
        const tx = {
          error: null as Error | null,
          oncomplete: undefined as (() => void) | undefined,
          onabort: undefined as (() => void) | undefined,
          onerror: undefined as (() => void) | undefined,
          abort() { aborted = true; queueMicrotask(() => tx.onabort?.()) },
          objectStore() {
            return {
              get(key: string) {
                const req = { result: undefined as unknown, error: null as Error | null, onsuccess: undefined as (() => void) | undefined, onerror: undefined as (() => void) | undefined }
                queueMicrotask(() => {
                  if (mode !== 'readwrite' && failNextRead) {
                    req.error = failNextRead; failNextRead = null; req.onerror?.(); return
                  }
                  if (!seededApplied && seededValue !== undefined && !records.has(key)) {
                    records.set(key, seededValue)
                    seededApplied = true
                  }
                  req.result = records.get(key)
                  req.onsuccess?.()
                  if (mode === 'readwrite' && !aborted) {
                    if (failNextWrite) {
                      tx.error = failNextWrite; failNextWrite = null; tx.onerror?.(); return
                    }
                    queueMicrotask(() => {
                      if (!aborted) {
                        for (const [k, v] of staged) records.set(k, v)
                        tx.oncomplete?.()
                      }
                    })
                  }
                })
                return req
              },
              put(value: unknown, key: string) { staged.set(key, value) },
            }
          },
        }
        return tx
      },
    }
    const indexedDB = {
      open() {
        const req = { result: database, onsuccess: undefined as (() => void) | undefined }
        queueMicrotask(() => req.onsuccess?.())
        return req
      },
    }
    return {
      indexedDB, records,
      close() { database.onversionchange?.() },
      seedDefault(val: unknown) { seededValue = val },
      failReadOnce(err: Error) { failNextRead = err },
      failWriteOnce(err: Error) { failNextWrite = err },
    }
  }

  test('exercises review latest copy, save original (current & previous), restore failure, and discard confirm/cancel flows', async () => {
    vi.stubGlobal('Blob', NodeBlob)
    vi.stubGlobal('File', NodeFile)
    const db = idbBoundary()
    vi.stubGlobal('indexedDB', db.indexedDB)
    const createUrl = vi.fn(() => 'blob:recovered-file')
    const revokeUrl = vi.fn()
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: createUrl, revokeObjectURL: revokeUrl }))
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    const sessionId = 'hhpi:m4:src4:codex:attach-s4' as SessionId
    const application = new WorkspaceApplicationIdentity()
    application.set({ accountId: 'acct-s4', origin: 'https://s4.invalid' }, 'device')
    const sourceCatalog = createSnapshotStore(0)
    const sourceLifetime = new AbortController()
    const sourceAuthority = {
      list: sourceCatalog,
      captureWorkspaceAccess: () => ({ scope: 'scope-s4', signal: sourceLifetime.signal, assertCurrent() {} }),
    }
    const editor = editorFixture('Unsent text')
    const sessionSnapshot = { pendingSubmissions: [] as Array<{ requestId: string }> }
    const session = {
      getSnapshot: () => sessionSnapshot,
      subscribe: () => () => {},
      projections: { faceOf: () => ({ getSnapshot: () => undefined }) },
    }
    const currentBinding = {
      sessionId,
      ctx: editor,
      session,
      eventSource: { getSnapshot: () => ({ entries: [] }), subscribe: () => () => {} },
    }
    const updates = createWorkspaceUpdatePreparations()
    const services = new Map<string, unknown>()
    let Seat!: ComponentType<PropsRuntime<'conversation.input.dock'>>
    let DetailsSlot: ComponentType<{ inputActions: unknown }> | null = null
    const slotListeners = new Set<() => void>()
    let AttachmentsSeat!: ComponentType<ComposerAttachmentsProps>
    const native = { options: {}, component: () => null }
    const ctx = {
      locale: { getSnapshot: () => ({ active: 'en' }) },
      get: (name: string) => (name === 'hhpiSessions' ? sourceAuthority : services.get(name)),
      inject: (_deps: unknown, apply: (owner: Context) => () => void) => { const stop = apply(ctx); return { dispose: async () => stop() } },
      reflect: { provide: (name: string, val: unknown) => { services.set(name, val); return () => { services.delete(name) } } },
      sessions: { binding: () => currentBinding, ownsBinding: () => true },
      conversation: { input: { for: () => editor.composer } },
      hapiWorkspaceUi: { updates, application },
      slots: {
        entries: () => [native],
        subscribe: () => () => {},
        inject: (_name: string, register: () => () => void) => register(),
        register(options: { name: string; id: string }, component: ComponentType<never>) {
          if (options.name === 'conversation.input.attachments') AttachmentsSeat = component as unknown as typeof AttachmentsSeat
          else if (options.name === 'conversation.input.dock') Seat = component as unknown as typeof Seat
          else if (options.name === 'hapi.source.composer-details') {
            DetailsSlot = component as unknown as ComponentType<{ inputActions: unknown }>
            for (const listener of slotListeners) listener()
          }
          return () => {}
        },
      },
    } as unknown as Context

    const bridge = installSourceComposerBridge(ctx)
    const stopRecovery = installComposerAttachmentRecovery(ctx, bridge, application)
    onTestFinished(() => { stopRecovery(); bridge.dispose(); db.close() })

    // Pre-populate IndexedDB with a pending copy + an earlier previous copy!
    const currentBlob = new NodeBlob(['current-content'], { type: 'text/plain' })
    const earlierBlob = new NodeBlob(['earlier-content'], { type: 'text/plain' })
    db.seedDefault({
      version: 1,
      revision: 'rev-1',
      value: {
        version: 1,
        mode: 'pending',
        text: 'Pending draft text',
        savedAt: Date.now() - 1000,
        files: [{ name: 'current.txt', type: 'text/plain', lastModified: 100, blob: currentBlob }],
        previous: [{
          text: 'Earlier draft text',
          savedAt: Date.now() - 5000,
          files: [{ name: 'earlier.txt', type: 'text/plain', lastModified: 50, blob: earlierBlob }],
        }],
      },
    })

    // First initial read fails -> displays error + "Review latest saved copy" (line 296)!
    db.failReadOnce(new Error('IndexedDB transient read error'))

    function DetailsMount() {
      const [, tick] = useState(0)
      useState(() => {
        const listener = () => tick(v => v + 1)
        slotListeners.add(listener)
        return () => { slotListeners.delete(listener) }
      })
      return DetailsSlot ? createElement(DetailsSlot, { inputActions: editor.actions }) : null
    }

    function Harness() {
      const [attachments] = useState<ComposerAttachment[]>([])
      const dockProps = {
        sessionId,
        sessionBinding: currentBinding,
        inputActions: editor.actions,
        useInput: editor.useInput,
        useSession: (sel: (v: typeof sessionSnapshot) => unknown) => sel(sessionSnapshot),
      } as unknown as PropsRuntime<'conversation.input.dock'>
      return (
        <WorkspacePaneProvider value={paneFixture('fixture-host')}>
          <AttachmentsSeat {...(dockProps as unknown as ComposerAttachmentsProps)} attachments={attachments} uploads={{}} canAcceptDrop
            onAddFiles={() => { throw new Error('Simulated restore rejection') }} onRemoveAttachment={() => {}} onRetryFile={() => {}}
            t={((k: string) => k) as ComposerAttachmentsProps['t']} uploadFailureText={() => ''} />
          <Seat {...dockProps} />
          <DetailsMount />
        </WorkspacePaneProvider>
      )
    }

    render(<Harness />)

    // 1) Initial read failed -> "Review latest saved copy" button appears (line 296)
    const reviewBtn = await screen.findByRole('button', { name: 'Review latest saved copy' })
    expect(screen.getByRole('alert')).toBeVisible()
    fireEvent.click(reviewBtn)

    // After review succeeds, current & previous backup controls appear!
    const saveCurrentBtn = await screen.findByRole('button', { name: /Save original · current\.txt/ })
    const saveEarlierBtn = screen.getByRole('button', { name: /Save original · earlier\.txt/ })
    expect(saveCurrentBtn).toBeVisible()
    expect(saveEarlierBtn).toBeInTheDocument()

    // 2) Download current saved file (line 303) & download earlier saved file (line 315)
    fireEvent.click(saveCurrentBtn)
    expect(anchorClick).toHaveBeenCalledTimes(1)
    expect(createUrl).toHaveBeenCalledTimes(1)
    fireEvent.click(saveEarlierBtn)
    expect(anchorClick).toHaveBeenCalledTimes(2)
    expect(createUrl).toHaveBeenCalledTimes(2)

    // 3) Adversarial: Restore saved attachments fails cleanly and keeps review open (line 304)
    const restoreBtn = screen.getByRole('button', { name: 'Restore saved attachments' })
    fireEvent.click(restoreBtn)
    expect(await screen.findByRole('alert')).toBeVisible()

    // 4) Adversarial: Discard saved copy CANCELLED via window.confirm -> no write, copy stays (line 305)
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValueOnce(false)
    const discardCurrentBtn = screen.getByRole('button', { name: 'Discard saved copy' })
    fireEvent.click(discardCurrentBtn)
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: /Save original · current\.txt/ })).toBeVisible()

    // 5) Discard saved copy CONFIRMED (line 305) -> clears current copy while keeping earlier previous copies!
    confirmSpy.mockReturnValueOnce(true)
    fireEvent.click(discardCurrentBtn)
    await waitFor(() => expect(screen.queryByRole('button', { name: /Save original · current\.txt/ })).toBeNull())
    expect(screen.getByRole('button', { name: /Save original · earlier\.txt/ })).toBeInTheDocument()

    // 6) Discard earlier saved copies CANCELLED then CONFIRMED (line 316)
    const discardEarlierBtn = screen.getByRole('button', { name: 'Discard earlier saved copies' })
    confirmSpy.mockReturnValueOnce(false)
    fireEvent.click(discardEarlierBtn)
    expect(screen.getByRole('button', { name: /Save original · earlier\.txt/ })).toBeInTheDocument()

    // Adversarial: write failure surfaces alert without losing earlier copy
    db.failWriteOnce(new Error('QuotaExceededError'))
    confirmSpy.mockReturnValueOnce(true)
    fireEvent.click(discardEarlierBtn)
    expect(await screen.findByRole('alert')).toBeVisible()

    // Confirmed retry succeeds
    confirmSpy.mockReturnValueOnce(true)
    fireEvent.click(screen.getByRole('button', { name: 'Discard earlier saved copies' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Discard earlier saved copies' })).toBeNull())
  })
})

// ============================================================================
// 4. src/client/remote-native-services.tsx (all 4 missed handlers + stop fault)
// ============================================================================
describe('Shard 4: remote-native-services.tsx', () => {
  test('paginates MCP & background work, refreshes background work, and handles Stop failure without unhandled rejection', async () => {
    const f = nativeServicesFixture()
    const user = userEvent.setup()
    let terminateOutcome: 'throw' | 'reject' | 'accept' = 'throw'
    let bgStopped = false
    const readCalls: Array<{ method: string; cursor: unknown }> = []

    f.onRead(async (request) => {
      readCalls.push({ method: request.method, cursor: request.params?.cursor })
      if (request.method === 'mcpServerStatus/list') {
        if (!request.params?.cursor) {
          return { status: 'accepted', message: 'p1', result: { data: [{ ...mcpServer(), name: 'mcp-1', serverInfo: { title: 'MCP Page 1' } }], nextCursor: 'mcp-c2' } }
        }
        return { status: 'accepted', message: 'p2', result: { data: [{ ...mcpServer(), name: 'mcp-2', serverInfo: { title: 'MCP Page 2' } }], nextCursor: null } }
      }
      if (request.method === 'thread/backgroundTerminals/list') {
        if (bgStopped) return { status: 'accepted', message: 'empty', result: { data: [], nextCursor: null } }
        if (!request.params?.cursor) {
          return {
            status: 'accepted', message: 'bg1',
            result: {
              data: [{ processId: 'bg-1', itemId: 'item-1', title: 'Worker 1', command: 'node worker1.js', cwd: '/app', osPid: 101, rssKb: 4096, startedAt: Date.now() - 5000, logTail: 'running...' }],
              nextCursor: 'bg-c2',
            },
          }
        }
        return {
          status: 'accepted', message: 'bg2',
          result: {
            data: [{ processId: 'bg-2', itemId: 'item-2', title: 'Worker 2', command: 'node worker2.js', cwd: '/app', osPid: 102, rssKb: 8192, startedAt: Date.now() - 90000 }],
            nextCursor: null,
          },
        }
      }
      if (request.method === 'thread/backgroundTerminals/terminate') {
        if (terminateOutcome === 'throw') throw new Error('Transport broken during terminate')
        if (terminateOutcome === 'reject') return { status: 'rejected', message: 'Process not found' }
        bgStopped = true
        return { status: 'accepted', message: 'Stopped' }
      }
      return { status: 'accepted', message: 'ok', result: { data: [], nextCursor: null } }
    })

    const back = vi.fn()
    const view = render(<RemoteNativeServicesPanel session={f.session} api={f.api} captureAccess={f.captureAccess} chinese={false} back={back} />)
    onTestFinished(() => { view.unmount(); f.close() })

    expect(await screen.findByText('MCP Page 1')).toBeVisible()
    expect(screen.getByText('Worker 1')).toBeVisible()

    // 1) More connections (line 56)
    await user.click(screen.getByRole('button', { name: 'More connections' }))
    expect(await screen.findByText('MCP Page 2')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'More connections' })).toBeNull()

    // 2) More background work (line 84)
    await user.click(screen.getByRole('button', { name: 'More background work' }))
    expect(await screen.findByText('Worker 2')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'More background work' })).toBeNull()

    // 3) Refresh background work (line 60)
    const beforeRefresh = readCalls.filter(c => c.method === 'thread/backgroundTerminals/list').length
    await user.click(screen.getByRole('button', { name: 'Refresh background work' }))
    await waitFor(() => expect(readCalls.filter(c => c.method === 'thread/backgroundTerminals/list').length).toBeGreaterThan(beforeRefresh))

    // 4) Adversarial Stop background process (line 78): transport throw must NOT cause unhandled rejection & MUST show alert!
    const stopBtn = screen.getAllByRole('button', { name: 'Stop' })[0]!
    await user.click(stopBtn)
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not stop this background process/i)
    expect(stopBtn).toBeEnabled()

    // Adversarial Stop: RPC rejected status also shows alert
    terminateOutcome = 'reject'
    await user.click(stopBtn)
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not stop this background process/i)

    // Stop succeeds and clears alert + refreshes background list
    terminateOutcome = 'accept'
    await user.click(stopBtn)
    await waitFor(() => expect(screen.getByText('No background processes are currently running.')).toBeVisible())
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

// ============================================================================
// 5. src/client/artifact-preview.tsx (all 3 missed handlers + download failure)
// ============================================================================
describe('Shard 4: artifact-preview.tsx', () => {
  function artifactFixture(doc: { fileName: string; mimeType: string; text: string | null; data?: Uint8Array<ArrayBuffer>; viewer?: 'image' | 'markdown' | 'code' | 'text' | 'html' }) {
    const context = fileContext()
    const target = context.owner.binding.target
    const sessionId = target.sessionId as SessionId
    const resource: WorkspaceResource = { target, document: { kind: 'file', path: doc.fileName } }
    const rawBytes = doc.data ?? new Uint8Array([137, 80, 78, 71])
    let failBytes = false
    context.services.documents.open = vi.fn(async (): Promise<WorkspaceDocument> => ({
      resource,
      fileName: doc.fileName,
      mimeType: doc.mimeType,
      bytes: doc.text !== null ? doc.text.length : rawBytes.length,
      version: 'v1',
      text: doc.text,
      writable: false,
    }))
    context.services.documents.bytes = vi.fn(async () => {
      if (failBytes) throw new Error('Download stream reset')
      return { absolutePath: doc.fileName, version: 'v1', bytes: rawBytes.length, data: rawBytes, offset: 0, eof: true }
    })
    context.services.files.readBytes = context.services.documents.bytes as any
    const client = { resolve: vi.fn(async () => context) }
    const navigate = vi.fn()
    const locale = { active: 'en' }
    const definitions: readonly [] = []
    const ctx = {
      get: (k: string) => (k === 'sourceWorkspaceTransport' ? { hostId: target.hostId } : undefined),
      sourceFiles: client,
      hhpiSessions: { captureWorkspaceAccess: () => ({ scope: context.owner.scope, signal: new AbortController().signal, assertCurrent() {} }) },
      locale: { subscribe: () => () => {}, getSnapshot: () => locale },
      fileDrag: { actions: {} },
      documentPreviews: { subscribe: () => () => {}, getSnapshot: () => definitions, candidates: () => [] },
      sidebarRight: { openResourceIn: navigate, tabDomain: { navigate } },
      resources: { pin: vi.fn() },
    } as unknown as Context
    const tab = {
      id: 'tab-s4',
      contentId: workspaceDocumentAddress(resource),
      signal: new AbortController().signal,
      visible: true,
      navigation: { params: doc.viewer ? { viewer: doc.viewer, wrap: true } : { wrap: true } },
      actions: { bindCommands: () => () => {}, openResource: navigate },
    }
    const renderSlot = vi.fn(() => <div data-testid="slot-body">slot</div>)
    const props = { ctx, client, resource, sessionId, language: 'en', useTabInfo: () => ({ tab }), renderSlot } as unknown as ComponentProps<typeof ArtifactContent>
    return { props, navigate, setFailBytes(v: boolean) { failBytes = v } }
  }

  test('opens image lightbox on ArtifactImage button click and closes lightbox when tab hides', async () => {
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: vi.fn(() => 'blob:img-s4'), revokeObjectURL: vi.fn() }))
    const f = artifactFixture({ fileName: 'diagram.png', mimeType: 'image/png', text: null })
    const user = userEvent.setup()
    render(<ArtifactContent {...f.props} />)
    const openBtn = await screen.findByRole('button', { name: 'Open original image' })
    await user.click(openBtn)
    expect(screen.getByRole('dialog', { name: 'Image' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog', { name: 'Image' })).toBeNull()
  })

  test('switches Document viewer select, toggles Wrap checkbox, reloads, and surfaces download error', async () => {
    const f = artifactFixture({ fileName: 'guide.md', mimeType: 'text/markdown', text: '# Hello\n```ts\nconst x = 1\n```', viewer: 'code' })
    const user = userEvent.setup()
    render(<ArtifactContent {...f.props} />)

    // Wait for document to load
    const viewerSelect = await screen.findByLabelText('Document viewer') as HTMLSelectElement
    expect(viewerSelect.value).toBe('code')

    // 1) Change Document viewer select (line 135)
    fireEvent.change(viewerSelect, { target: { value: 'markdown' } })
    expect(f.navigate).toHaveBeenCalledWith(f.props.sessionId, 'tab-s4', expect.objectContaining({
      params: expect.objectContaining({ viewer: 'markdown' }),
    }))

    // 2) Toggle Wrap checkbox (line 136)
    const wrapCheckbox = screen.getByLabelText('Wrap') as HTMLInputElement
    expect(wrapCheckbox.checked).toBe(true)
    fireEvent.click(wrapCheckbox)
    expect(f.navigate).toHaveBeenLastCalledWith(f.props.sessionId, 'tab-s4', expect.objectContaining({
      params: expect.objectContaining({ wrap: false }),
    }))

    // 3) Adversarial: Download original fails -> shows alert and re-enables button
    f.setFailBytes(true)
    await user.click(screen.getByRole('button', { name: 'Download original' }))
    expect(await screen.findByRole('alert', undefined, { timeout: 3000 })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Download original' })).toBeEnabled()

    // 4) Reload clears error
    await user.click(screen.getByRole('button', { name: 'Reload' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })
})

// ============================================================================
// 6 & 7. src/client/composer-picker/index.tsx & presentation.tsx
// ============================================================================
describe('Shard 4: composer-picker index.tsx & presentation.tsx', () => {
  const pickerData: PickerData = {
    model: 'first',
    models: [{ value: 'first', label: 'First' }, { value: 'second', label: 'Second' }],
    effort: 'medium',
    efforts: [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }],
    permission: ':read-only',
    permissions: [':read-only', ':workspace'],
    approvalPolicy: 'on-request',
    approvalPolicies: ['untrusted', 'on-request', 'never'],
    serviceTier: null,
    fast: false,
    collaboration: 'default',
    editable: { model: true, effort: true, permission: true, approvalPolicy: true, fast: true, collaboration: true },
    warnings: [],
    fastAvailable: true,
    readOnly: false,
  }

  test('hits Close picker in settings popover, Refresh status while pending, Retry on error, and guards IME Escape', async () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 740, 700, 44))
    const refresh = vi.fn(async () => {})
    const apply = vi.fn(async () => true)
    const ctx = {
      get: () => undefined,
      locale: { getSnapshot: () => ({ active: 'en' }), subscribe: () => () => {} },
    } as unknown as Context
    const props = {
      sessionId: 'picker-s4',
      sessionBinding: { session: { metadata: { getSnapshot: () => ({ capabilities: {} }) } } },
      useInput: () => false,
      useSession: () => false,
      renderSlot: () => null,
    } as unknown as InputProps

    const pending: PickerPending = { operationId: 'op-p1', change: { kind: 'model', value: 'second' } }
    const renderControls = (opts: { loading?: boolean; busy?: boolean; pending?: PickerPending | null; error?: string | null }) => (
      <SourceControls
        ctx={ctx} props={props}
        initial={{ model: 'First', effort: 'medium', permission: ':read-only', serviceTier: null }}
        permissionCapable data={pickerData}
        loading={opts.loading ?? false} busy={opts.busy ?? false}
        pending={opts.pending ?? null} error={opts.error ?? null}
        sourceLocked={false} refresh={refresh} apply={apply}
      />
    )

    const view = render(renderControls({ pending, error: 'Host temporarily unreachable' }))

    // Open settings popover (Choose model)
    const modelTrigger = screen.getByRole('button', { name: 'First' })
    fireEvent.click(modelTrigger)
    const dialog = screen.getByRole('dialog', { name: 'Choose model' })
    expect(dialog).toBeVisible()

    // Adversarial: Escape during IME composition must NOT close picker
    fireEvent.keyDown(document, { key: 'Escape', isComposing: true })
    expect(screen.getByRole('dialog', { name: 'Choose model' })).toBeVisible()

    // 1) Refresh status button when pending (line 189)
    const callsBefore = refresh.mock.calls.length
    fireEvent.click(within(dialog).getByRole('button', { name: 'Refresh status' }))
    expect(refresh).toHaveBeenCalledTimes(callsBefore + 1)

    // 2) Retry button when error && !loading && !busy (line 194)
    expect(within(dialog).getByRole('alert')).toBeVisible()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }))
    expect(refresh).toHaveBeenCalledTimes(callsBefore + 2)

    // Negative guard: while loading=true, Refresh status is disabled and Retry is hidden
    view.rerender(renderControls({ loading: true, pending, error: 'Host temporarily unreachable' }))
    expect(within(dialog).getByRole('button', { name: 'Refresh status' })).toBeDisabled()
    expect(within(dialog).queryByRole('button', { name: 'Retry' })).toBeNull()

    // 3) Close picker button inside settings popover (line 146) closes dialog & restores focus
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close picker' }))
    expect(screen.queryByRole('dialog', { name: 'Choose model' })).toBeNull()
    expect(modelTrigger).toHaveFocus()
  })

  test('EffortChoices range slider previews on onChange, clamps out-of-bounds values, commits via keyboard/blur, and cancels via pointerCancel', () => {
    const select = vi.fn()
    const tr = (en: string) => en
    const { rerender } = render(<EffortChoices data={pickerData} disabled={false} select={select} tr={tr} name="s4-effort" />)

    const slider = screen.getByRole('slider') as HTMLInputElement
    expect(slider.value).toBe('1') // medium

    // 1) Range onChange previews High without immediately committing (line 126)
    fireEvent.change(slider, { target: { value: '2' } })
    expect(slider.value).toBe('2')
    expect(select).not.toHaveBeenCalled()

    // Pointer cancel clears preview without committing
    fireEvent.pointerCancel(slider)
    expect(slider.value).toBe('1')
    expect(select).not.toHaveBeenCalled()

    // Adversarial: negative/out-of-bounds value is clamped to valid stop [0, max]
    fireEvent.change(slider, { target: { value: '-5' } })
    expect(Number(slider.value)).toBeGreaterThanOrEqual(0)
    expect(slider.getAttribute('aria-valuetext')).toBeTruthy()

    // Non-navigation key (e.g. 'a') does NOT commit
    fireEvent.change(slider, { target: { value: '2' } })
    fireEvent.keyUp(slider, { key: 'a' })
    expect(select).not.toHaveBeenCalled()

    // ArrowRight commits effort='high'
    fireEvent.keyUp(slider, { key: 'ArrowRight' })
    expect(select).toHaveBeenCalledExactlyOnceWith({ kind: 'effort', value: 'high' })

    // Change to 0 and blur commits effort='low'
    fireEvent.change(slider, { target: { value: '0' } })
    fireEvent.blur(slider)
    expect(select).toHaveBeenLastCalledWith({ kind: 'effort', value: 'low' })

    // Negative guard: <2 efforts disables range slider
    rerender(<EffortChoices data={{ ...pickerData, efforts: [{ value: 'medium', label: 'Medium' }] }} disabled={false} select={select} tr={tr} name="s4-effort" />)
    expect(screen.getByRole('slider')).toBeDisabled()

    // Also verify SourceControlRow Plan trigger disabled while pending
    const onToggle = vi.fn(), onTogglePlan = vi.fn()
    render(<SourceControlRow summary={{ model: 'First', effort: 'medium', permission: ':read-only', permissionAvailable: true, serviceTier: null, collaboration: 'default', collaborationEditable: true }}
      sessionId="s4" open={null} panelId="p" pending={true} attention={false} tr={tr} onToggle={onToggle} onTogglePlan={onTogglePlan} />)
    expect(screen.getByRole('button', { name: 'Plan' })).toBeDisabled()
  })
})

// ============================================================================
// 8. src/client/source-plan.tsx (all 3 missed handlers + fault & guard tests)
// ============================================================================
describe('Shard 4: source-plan.tsx', () => {
  function planFixture(overrides?: Partial<SourceSession>, capabilitiesMethods?: Record<string, string>) {
    const metadata: SourceSession = {
      id: 'hhpi:m1:src1:codex:plan-1',
      machineId: 'm1',
      sourceId: 'src1',
      engine: 'codex',
      nativeId: 'plan-1',
      title: 'Plan task',
      cwd: '/repo',
      status: 'idle',
      updatedAt: 1,
      activeTurnId: null,
      pendingRequests: [],
      capabilities: { send: true, steer: false, cancel: true, approve: true, files: false },
      codex: { model: 'gpt-5', reasoningEffort: 'medium', parentThreadId: null, agentNickname: null },
      ...overrides,
    }
    const calls: CodexCall[] = []
    let callImpl: (req: CodexCall) => Promise<CodexCallResult> = async () => ({ status: 'accepted', message: 'Started' })
    let receiptImpl: () => Promise<CodexCallResult> = async () => ({ status: 'accepted', message: 'Recovered' })
    const api = {
      nativeCapabilities: vi.fn(async () => ({
        ok: true,
        value: {
          sourceId: 'src1',
          methods: capabilitiesMethods ?? { 'turn/start': 'write' },
          unavailable: capabilitiesMethods ? { 'turn/start': 'Turn start unsupported' } : {},
        },
      })),
      nativeCall: vi.fn(async (req: CodexCall) => {
        calls.push(req)
        return { ok: true, value: await callImpl(req) }
      }),
      nativeReceipt: vi.fn(async () => ({ ok: true, value: await receiptImpl() })),
    } as unknown as HhpiRemoteApi
    const actions = new NativeActionOwner({
      call: async (req) => { const r = await api.nativeCall!(req); if (!r.ok) throw r.error; return r.value },
      receipt: async (req) => { const r = await api.nativeReceipt!(req); if (!r.ok) throw r.error; return r.value },
    }, { createLedger: memoryOperations })
    actions.setStorage({ storage: localStorage, scope: crypto.randomUUID() })
    const directory = new SourceDirectory(api, 'src1')
    const metaStore = createSnapshotStore(metadata)
    const session = {
      sessionId: metadata.id,
      nativeActions: actions,
      sourceDirectory: () => directory,
      metadata: metaStore,
    } as unknown as RemoteSourceSession
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en' }) },
      sessions: { binding: () => ({ session }) },
    } as unknown as Context
    onTestFinished(() => { actions.dispose(); directory.dispose() })
    return {
      ctx, session, calls, metaStore,
      setCallImpl(fn: typeof callImpl) { callImpl = fn },
      setReceiptImpl(fn: typeof receiptImpl) { receiptImpl = fn },
    }
  }

  test('executes Implement plan, Continue planning, pending recovery button, and failure/rejection guards', async () => {
    expect(proposedPlanText([{ kind: 'text', text: 'Intro <proposed_plan>Step 1</proposed_plan>' }])).toBe('Step 1')
    expect(proposedPlanText([{ kind: 'text', text: 'No plan tag' }])).toBeNull()

    // Case A: Implement plan (line 98) — fail first, then indeterminate, then recover via pending button (line 100)
    const f1 = planFixture()
    const user = userEvent.setup()
    const v1 = render(<SourcePlanActions ctx={f1.ctx} sessionId={f1.session.sessionId as SessionId} planId="plan-a" text="Build feature X" session={f1.session} />)
    const implBtn = screen.getByRole('button', { name: 'Implement plan' })
    await waitFor(() => expect(implBtn).toBeEnabled())

    // Adversarial: RPC rejects -> shows alert and keeps button enabled for retry
    f1.setCallImpl(async () => ({ status: 'rejected', message: 'Plan turn/start rejected' }))
    await user.click(implBtn)
    expect(await screen.findByRole('alert')).toBeVisible()
    await waitFor(() => expect(implBtn).toBeEnabled())

    // Indeterminate result -> disables both primary buttons & shows Refresh status (line 100)
    f1.setCallImpl(async () => ({ status: 'indeterminate', message: 'Pending confirmation' }))
    await user.click(implBtn)
    const recoverBtn = await screen.findByRole('button', { name: 'Refresh status' })
    expect(implBtn).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Continue planning' })).toBeDisabled()

    // Click pending recovery button (line 100) -> resolves accepted (applied), keeps primary buttons disabled
    f1.setReceiptImpl(async () => ({ status: 'accepted', message: 'Applied' }))
    await user.click(recoverBtn)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Refresh status' })).toBeNull())
    expect(implBtn).toBeDisabled()
    expect(f1.calls[0]?.params).toMatchObject({ collaborationMode: { mode: 'default' } })
    v1.unmount()

    // Case B: Continue planning (line 99) sends mode='plan'
    const f2 = planFixture()
    const v2 = render(<SourcePlanActions ctx={f2.ctx} sessionId={f2.session.sessionId as SessionId} planId="plan-b" text="Refine design" session={f2.session} />)
    const contBtn = screen.getByRole('button', { name: 'Continue planning' })
    await waitFor(() => expect(contBtn).toBeEnabled())
    await user.click(contBtn)
    await waitFor(() => expect(f2.calls).toHaveLength(1))
    expect(f2.calls[0]?.params).toMatchObject({ collaborationMode: { mode: 'plan' } })
    v2.unmount()

    // Case C: Negative guard when turn/start capability is unavailable -> both buttons disabled + alert reason
    const f3 = planFixture({}, { 'turn/start': 'none' })
    render(<SourcePlanActions ctx={f3.ctx} sessionId={f3.session.sessionId as SessionId} planId="plan-c" text="Blocked" session={f3.session} />)
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Implement plan' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Continue planning' })).toBeDisabled()
  })
})

// ============================================================================
// 9. src/client/federation.tsx (both missed handlers: fail line 992 & draw line 926)
// ============================================================================
describe('Shard 4: federation.tsx', () => {
  test('triggers permanent boot failure Retry button (line 992) and retired-terminal draw failure Retry button (line 926)', async () => {
    // 1. Set up a minimal local-host federation harness where `createPane` boots a non-shared pane.
    let bootstrapAttempts = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('hapi-dsh/bootstrap')) {
        bootstrapAttempts += 1
        if (bootstrapAttempts === 1) {
          // Permanent 403 -> triggers `fail()` immediately and renders the line 992 Retry button
          return new Response('Forbidden', { status: 403 })
        }
        // Subsequent attempts return valid empty graph so bootGraph succeeds cleanly
        return new Response(JSON.stringify({
          dshVersion: '0.3.0-rc.2',
          hostBuildId: 'build-s4',
          graph: { rev: 'r1', entries: [], batches: [] },
          globals: {},
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }))

    // Stub WebSocket and build-time module sources so createPane boots cleanly in jsdom
    vi.stubGlobal('WebSocket', class FakeWS extends EventTarget {
      readyState = 1
      close() {}
      send() {}
    })
    vi.stubGlobal('__HAPI_DSH_OFFICIAL_SLOTS_SOURCE__', 'var __HAPI_DSH_OFFICIAL_SLOTS__ = {};')
    vi.stubGlobal('__HAPI_DSH_OFFICIAL_STORE_SOURCE__', 'var __HAPI_DSH_OFFICIAL_STORE__ = {};')
    vi.stubGlobal(
      '__HAPI_DSH_OFFICIAL_MODULES_SOURCE__',
      'window.__ModuleLoader__.load({ factory: function() { return { createClientModuleSystem: function() { return { import: async function() { return {}; }, importError: function() { return undefined; }, entries: { start: async function() {} }, manifest: {} }; } }; } });',
    )

    const paneSessionId = 's-fed-1' as SessionId
    const paneResourceId = sessionResourceId('local', paneSessionId)
    const paneStoreListeners = new Set<() => void>()
    const paneState = {
      type: 'pane' as const,
      id: 'pane-fed-1',
      resource: { kind: 'view' as const, sessionId: paneResourceId, target: { type: 'tab' as const, kind: 'files' as const } } as unknown,
    }
    const workspaceStore = {
      getSnapshot: () => ({ windows: [{ id: 'w1', root: paneState }] }),
      subscribe: (l: () => void) => { paneStoreListeners.add(l); return () => { paneStoreListeners.delete(l) } },
      focusedPane: () => paneState,
      focus: vi.fn(),
    }

    let boundRenderer: NonNullable<import('../../src/client/controller.ts').WorkspaceHost['renderPane']> | undefined
    const workspace = {
      store: workspaceStore,
      subscribe: () => () => {},
      getSnapshot: () => ({ catalog: { byId: {} }, leases: new Map() }),
      pendingDirectoryMachineId: undefined,
      pendingStartupSourceId: undefined,
      installSourceResolver: () => () => {},
      installCatalogRefresh: () => () => {},
      registerPaneCloseGuard: () => () => {},
      registerSourceRouteCheckpoint: () => () => {},
      bindRenderer: (_hostId: string, renderer: typeof boundRenderer) => { boundRenderer = renderer; return () => {} },
      setHostDiscovery: vi.fn(),
      catalogHostReady: vi.fn(),
      catalogHostFailed: vi.fn(),
      catalogDiscoveryFailed: vi.fn(),
      readingIntent: () => undefined,
      locateInPane: vi.fn(),
      updateView: vi.fn(),
      openSession: vi.fn(),
      openResource: vi.fn(),
      openTab: vi.fn(),
      openPanel: vi.fn(),
      openView: vi.fn(),
      requestNewSession: vi.fn(),
      report: vi.fn(),
    } as unknown as WorkspaceController

    // Fake Cordis Loader plugin class that populates the minimal services `bootGraph` + `createPane` check
    class FakeLoaderPlugin {
      static name = 'loader'
      constructor(ctx: Context) {
        const listStore = createSnapshotStore({
          phase: 'ready',
          byId: { [paneSessionId]: { id: paneSessionId, displayTitle: 'Fed Session', retainedBy: {} } },
        })
        const binding = {
          sessionId: paneSessionId,
          session: { getSnapshot: () => ({ openState: 'open', blank: false }), subscribe: () => () => {} },
          eventSource: { getSnapshot: () => ({ entries: [] }), subscribe: () => () => {} },
        }
        const fakeRef = { binding, ready: Promise.resolve(), release: vi.fn() }
        const fakeSessions = {
          list: listStore,
          retain: vi.fn(() => fakeRef),
          binding: () => binding,
        }
        ctx.reflect.provide('loader', {
          internal: null,
          entries: () => [],
          await: async () => {},
        } as never)
        ctx.reflect.provide('sessions', fakeSessions as never)
        ctx.reflect.provide('uiWorkspace', { startSession: vi.fn(), openSession: vi.fn(), selectSession: vi.fn(), closeSession: vi.fn() } as never)
        ctx.reflect.provide('uiRenderer', {} as never)
        ctx.reflect.provide('locale', { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en' }), register: () => () => {}, bind: () => (k: string) => k } as never)
        ctx.reflect.provide('slots', {
          inject: (_n: string, fn: () => () => void) => fn(),
          register: () => () => {},
          entries: () => [],
          entriesOfSlot: () => [],
          subscribe: () => () => {},
          renderSlot: () => null,
        } as never)
        ctx.reflect.provide('layout', { selectPanel: vi.fn(), activePanel: createSnapshotStore(null), panelInfo: createSnapshotStore({ activePanelId: null }), subscribe: () => () => {} } as never)
        ctx.reflect.provide('sidebarRight', { isExpanded: () => false, toggleExpanded: vi.fn(), openResourceIn: vi.fn(), openTab: vi.fn(), tabDomain: { navigate: vi.fn() }, subscribe: () => () => {} } as never)
        ctx.reflect.provide('uiSession', { activeSessionId: createSnapshotStore(paneSessionId) } as never)
        ctx.reflect.provide('uiConversation', { binding: () => ({ activate() {}, target: () => createSnapshotStore(null) }) } as never)
        ctx.reflect.provide('conversation', {} as never)
        ctx.reflect.provide('hapiPaneNative', true as never)
        ctx.reflect.provide('mountedChatConsumer', true as never)
      }
    }

    const rootList = createSnapshotStore({ phase: 'ready', byId: {} })
    const rootCtx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en' }), register: () => () => {}, bind: () => (k: string) => k },
      sessions: { list: rootList, retain: vi.fn(), binding: () => undefined },
      workspaces: { list: createSnapshotStore({ archivedSessionIds: [] }) },
      uiConversation: { binding: () => ({ activate() {} }) },
      uiWorkspace: { startSession: vi.fn() },
      layout: { selectPanel: vi.fn(), activePanel: createSnapshotStore(null) },
      sidebarRight: { isExpanded: () => false, toggleExpanded: vi.fn(), openResourceIn: vi.fn(), openTab: vi.fn(), tabDomain: { navigate: vi.fn() } },
      reflect: { provide: () => () => {} },
      inject: (_deps: unknown, fn: (owner: Context) => () => void) => { const stop = fn(rootCtx); return { dispose: async () => stop?.() } },
      slots: { inject: (_n: string, fn: () => () => void) => fn(), register: () => () => {}, entries: () => [], entriesOfSlot: () => [], subscribe: () => () => {}, renderSlot: () => null },
      loader: Object.create(FakeLoaderPlugin.prototype),
      modules: { import: async () => ({}) },
      get: () => undefined,
      remote: {
        hapi: { catalog: async () => ({ ok: true, value: { hosts: [], hostsComplete: true } }) },
        sourceAliases: {},
      },
    } as unknown as Context

    const sharedUi = {
      root: {
        readCommits: { publish: vi.fn() },
        updates: { register: () => () => {} },
        application: {},
      },
      createScope: () => ({
        application: {},
        readCommits: { publish: vi.fn() },
        reportUploadFailure: vi.fn(),
        preferences: {},
        voice: {},
        shareInbox: {},
        sourceFileMutations: {},
        updates: { register: () => () => {} },
        stopOwnedVoice: async () => {},
        dispose: async () => {},
      }),
    } as unknown as ReturnType<typeof createWorkspaceUiBridge>

    const stopFederation = installFederation(rootCtx, workspace, sharedUi)
    onTestFinished(async () => { await stopFederation() })

    await waitFor(() => expect(boundRenderer).toBeDefined())

    // Mount the Files tab pane -> boots immediately, hits HTTP 403 -> renders `fail()` Retry button (line 992)!
    const options: WorkspaceRenderOptions = { paneId: 'pane-fed-1', focused: true, visible: true }
    const view = render(
      <div>{boundRenderer!({ hostId: 'local', sessionId: paneSessionId } as never, paneState.resource as never, options)}</div>,
    )

    const failRetryBtn = await screen.findByRole('button', { name: 'Retry opening' })
    expect(screen.getByRole('alert')).toBeVisible()
    expect(bootstrapAttempts).toBe(1)

    // Switch resource to a retired-source terminal (target: undefined) so when we click Retry opening (line 992),
    // boot succeeds and `draw()` throws retired-source error, rendering the `draw()` Retry button (line 926)!
    const retiredTerminal = { kind: 'terminal' as const, sessionId: paneResourceId }
    paneState.resource = retiredTerminal
    view.rerender(
      <div>{boundRenderer!({ hostId: 'local', sessionId: paneSessionId } as never, retiredTerminal as never, options)}</div>,
    )

    // Click line 992 Retry opening button -> re-runs start() -> succeeds -> calls draw() -> catches retired terminal error!
    fireEvent.click(failRetryBtn)

    // Wait for `draw()` catch UI (contains "retired source" or userErrorText + line 926 Retry opening button)
    await waitFor(() => expect(bootstrapAttempts).toBeGreaterThanOrEqual(2))
    const drawRetryBtn = await waitFor(() => {
      const alert = screen.getByRole('alert')
      expect(alert.textContent).toMatch(/retired|已退役|保存的引用|preserved|terminal/i)
      return within(alert).getByRole('button', { name: 'Retry opening' })
    })

    // Click line 926 Retry opening button -> invokes `draw()` directly!
    fireEvent.click(drawRetryBtn)
    expect(screen.getByRole('alert')).toBeVisible()
    view.unmount()
  })
})

// ============================================================================
// 10. src/client/remote-controls.tsx (all 2 missed handlers + faults)
// ============================================================================
describe('Shard 4: remote-controls.tsx', () => {
  test('cancels queued non-send delivery (line 59) and refreshes indeterminate approval status (line 151)', async () => {
    const user = userEvent.setup()

    // 1) SourceDeliveryStatus: queued cancel (lines 58-59) + rejected send (lines 61-62)
    const deliveries: SourceDelivery[] = [
      {
        operation: { operationId: 'op-cancel-1', kind: 'cancel', sessionId: 'hhpi:m:s:codex:t1' } as SourceDelivery['operation'],
        state: 'queued',
        message: 'Saved on this device. Waiting to send.',
        updatedAt: 1,
      },
      {
        operation: { operationId: 'op-send-1', kind: 'send', text: 'Retry message', sessionId: 'hhpi:m:s:codex:t1' } as SourceDelivery['operation'],
        state: 'rejected',
        message: 'Rejected by source',
        updatedAt: 2,
      },
    ]
    const store = createSnapshotStore(deliveries)
    const retrySubmission = vi.fn()
    const resendSubmission = vi.fn(async () => {})
    const discardSubmission = vi.fn()
    render(<SourceDeliveryStatus session={{ deliveries: store, retrySubmission, resendSubmission, discardSubmission }} zh={false} />)
    await user.click(screen.getByRole('button', { name: 'Continue sending' }))
    expect(retrySubmission).toHaveBeenCalledExactlyOnceWith('op-cancel-1')
    await user.click(screen.getByRole('button', { name: 'Cancel pending request' }))
    expect(discardSubmission).toHaveBeenCalledWith('op-cancel-1')
    await user.click(screen.getByRole('button', { name: 'Resend' }))
    expect(resendSubmission).toHaveBeenCalledExactlyOnceWith('op-send-1')
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    expect(discardSubmission).toHaveBeenLastCalledWith('op-send-1')

    // 2) SourceApprovalButtons: transient 503 error -> indeterminate -> Refresh approval status (line 151)
    const request: SourceApproval = {
      id: 'req-s4-1',
      kind: 'approval',
      method: 'item/commandExecution/requestApproval',
      turnId: 'turn-1',
      itemId: 'item-1',
      params: { command: 'rm -rf build', reason: 'Clean build dir' },
    } as unknown as SourceApproval

    let attempt = 0
    const operate = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) throw Object.assign(new Error('client api: hhpi/operate failed: HTTP 503 Service Unavailable'), { code: 'gateway/internal' })
      return { sessionId: 'hhpi:m:s:codex:t1', operationId: 'op-approve', status: 'accepted' as const, message: 'Approved' }
    })
    const metaStore = { getSnapshot: () => ({ pendingRequests: [request] }) }
    const approvalSession = { sessionId: 'hhpi:m:s:codex:t1', operate, metadata: metaStore }

    const approvalView = render(<SourceApprovalControl session={approvalSession} request={request} zh={false} />)
    await user.click(screen.getByRole('button', { name: 'Allow' }))

    // Transient 503 puts receipt into indeterminate & shows Refresh approval status (line 151)
    const refreshApprovalBtn = await screen.findByRole('button', { name: 'Refresh approval status' })
    expect(screen.getByRole('button', { name: 'Allow' })).toBeDisabled()

    // Negative guard: when offline (disabled=true), Refresh approval status is disabled and cannot fire
    approvalView.rerender(<SourceApprovalControl session={approvalSession} request={request} zh={false} disabled={true} />)
    expect(refreshApprovalBtn).toBeDisabled()
    fireEvent.click(refreshApprovalBtn)
    expect(operate).toHaveBeenCalledTimes(1)

    // Re-enable -> click Refresh approval status (line 151) -> resolves accepted with SAME operationId
    approvalView.rerender(<SourceApprovalControl session={approvalSession} request={request} zh={false} disabled={false} />)
    await user.click(refreshApprovalBtn)
    await waitFor(() => expect(within(approvalView.container).getByRole('status')).toHaveTextContent('Approval submitted.'))
    expect(operate).toHaveBeenCalledTimes(2)
    expect(operate.mock.calls[0]?.[0]).toEqual(operate.mock.calls[1]?.[0])
  })
})

// ============================================================================
// 11. src/client/remote-native-history.tsx (both missed handlers + faults)
// ============================================================================
describe('Shard 4: remote-native-history.tsx', () => {
  test('triggers Refresh tasks (line 30), More tasks pagination (line 58), and surfaces open/refresh faults', async () => {
    const user = userEvent.setup()
    const route = { hostId: 'host-h4', machineId: 'm-h4', sourceId: 's-h4', engine: 'codex' }
    const mkThread = (id: string, name: string, parentThreadId: string | null = 'root-h4') => ({
      id, name, cwd: '/workspace', createdAt: 1, updatedAt: 2, status: { type: 'idle' }, parentThreadId,
    })
    let listCalls = 0
    let failRefresh = false
    const api: NativeSourceQueryApi = {
      nativeCapabilities: async () => ({
        ok: true,
        value: {
          protocolVersion: '0.165.0',
          runtime: 'fixture',
          methods: { 'thread/read': 'read', 'thread/list': 'read', 'thread/turns/list': 'read' },
          unavailable: {},
        },
      }),
      nativeCall: async (request) => {
        if (failRefresh) throw new Error('History endpoint offline')
        if (request.method === 'thread/read') {
          return { ok: true, value: { status: 'accepted', message: '', result: { thread: mkThread('root-h4', 'Root Task', null) } } }
        }
        if (request.method === 'thread/list') {
          listCalls += 1
          if (!request.params?.cursor) {
            return { ok: true, value: { status: 'accepted', message: '', result: { data: [mkThread('child-1', 'Child One')], nextCursor: 'page-2' } } }
          }
          return { ok: true, value: { status: 'accepted', message: '', result: { data: [mkThread('child-2', 'Child Two')], nextCursor: null } } }
        }
        return { ok: true, value: { status: 'accepted', message: '', result: { data: [] } } }
      },
    }

    const controller = new NativeThreadHistory(route, api, () => true)
    onTestFinished(() => controller.dispose())
    const open = vi.fn(async (_target: NativeHistoryTarget) => { throw new Error('Pane open failed') })

    render(<RemoteNativeHistoryPanel controller={controller} threadId="root-h4" open={open} language="en" active={true} />)

    // Initial load brings Child One + More tasks button (line 58)
    expect(await screen.findByText('Child One')).toBeVisible()
    const moreBtn = screen.getByRole('button', { name: 'More tasks' })

    // 1) Click More tasks (line 58) -> loads page 2 (Child Two)
    await user.click(moreBtn)
    expect(await screen.findByText('Child Two')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'More tasks' })).toBeNull()

    // 2) Adversarial: open() throws -> displays error alert and re-enables row buttons
    await user.click(screen.getByRole('button', { name: 'Open task: Child One' }))
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Open task: Child One' })).toBeEnabled()

    // 3) Click Refresh tasks (line 30) -> re-fetches thread/list
    const beforeRefresh = listCalls
    await user.click(screen.getByRole('button', { name: 'Refresh tasks' }))
    await waitFor(() => expect(listCalls).toBeGreaterThan(beforeRefresh))

    // Adversarial: Refresh fails -> surfaces alert without crashing
    failRefresh = true
    await user.click(screen.getByRole('button', { name: 'Refresh tasks' }))
    expect(await screen.findByRole('alert')).toBeVisible()
  })
})

// ============================================================================
// 12. Recoverability 3-Step Round-Trip Suite (healthy -> transientFault -> recovered)
//     Covers all 11 Shard-4 modules and proves all 4 fixed recoverability bugs.
// ============================================================================
describe('Shard 4 Recoverability: 3-Step Round-Trip (healthy -> transientFault -> recovered)', () => {
  test('turn-share.tsx: Share action, Save PNG, Copy image, Share image, and Create account link all recover after transient faults', async () => {
    const native = newTestSession(SessionId('share-rt-s4')), chat = officialChat()
    const userMsg = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'q' }] })
    native.append('user/message', userMsg, { surfaceOp: 'append' })
    native.append('turn/start', { turn: 1 })
    native.append('step/start', { turn: 1, step: 1 })
    const message = createAssistantMessage({ source: { provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: 'a' }] })
    native.append('assistant/message', { turn: 1, step: 1, stream: [], message }, { surfaceOp: 'append' })
    native.append('step/end', { turn: 1, step: 1 })
    native.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const entries: SessionEventLikeEntry[] = native.snapshotEvents().map(event => ({ type: 'event', event }))
    chat.assembler.replaceWindow(entries as Parameters<typeof chat.assembler.replaceWindow>[0], false)
    chat.assembler.activateTarget('chat')
    chat.assembler.flush()
    const snapshot = chat.assembler.snapshot('chat') as unknown as ChatSnapshot
    const sessionId = 'ordinary-share-rt-s4'
    const binding = {
      sessionId,
      session: { getSnapshot: () => ({ removed: false }), sourceEpoch: 'epoch-rt' },
      eventSource: { getSnapshot: () => ({ entries, hasMore: false, revision: 1 }) },
    } as unknown as SessionBinding
    let failCreate = false
    const create = vi.fn(async (_target: AppShareTarget) => {
      if (failCreate) throw new Error('Share link server 503')
      return 'https://share.invalid/rt-ok'
    })
    const conversation = {
      activate() {},
      target: () => ({ getSnapshot: () => snapshot }),
      readingView: { snapshot: { getSnapshot: () => ({ phase: 'ready', busy: false, version: 'v1', entries }) } },
    }
    let Action: ComponentType<Record<string, unknown>> | undefined
    const ctx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en' }) },
      sessions: { binding: () => binding },
      uiConversation: { binding: () => conversation },
      get: (key: string) => (key === 'sourceSharing' ? { create } : undefined),
      slots: {
        inject: (_name: string, cb: () => unknown) => cb(),
        register: (_def: unknown, component: typeof Action) => { Action = component; return () => {} },
      },
    } as unknown as Context
    const stop = installTurnSharing(ctx)
    onTestFinished(async () => { stop(); await chat.close() })

    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: vi.fn(() => 'blob:rt-png'), revokeObjectURL: vi.fn() }))
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 960, 480))
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const clipboardWrite = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: clipboardWrite } })
    vi.stubGlobal('ClipboardItem', class MockClipboardItem { constructor(public items: Record<string, unknown>) {} })
    const canShare = vi.fn(() => true)
    const share = vi.fn(async () => {})
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: canShare })
    Object.defineProperty(navigator, 'share', { configurable: true, value: share })

    const ShareAction = Action!
    const props = {
      sessionId,
      sessionBinding: binding,
      messageId: message.id,
      useChat: (sel: (v: ChatSnapshot) => unknown) => sel(snapshot),
      useSessions: (sel: (v: unknown) => unknown) => sel({ byId: { [sessionId]: { displayTitle: 'RT Share' } } }),
    }
    render(
      <WorkspacePaneProvider value={{ hostId: 'host-rt', paneId: 'pane-rt' } as WorkspacePaneNavigation}>
        <section data-pane-id="pane-rt"><ShareAction {...props} /></section>
      </WorkspacePaneProvider>,
    )

    // Action::onClick@0 round-trip: healthy -> transient capture failure -> recovered reopen
    fireEvent.click(screen.getByRole('button', { name: 'Share this turn' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save PNG' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Close share preview' }))
    expect(screen.queryByRole('button', { name: 'Save PNG' })).toBeNull()

    captureState.captureShareTurn.mockRejectedValueOnce(new Error('Image asset fetch 503'))
    fireEvent.click(screen.getByRole('button', { name: 'Share this turn' }))
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Save PNG' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Close share preview' }))
    expect(screen.queryByRole('button', { name: 'Save PNG' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Share this turn' }))
    const saveBtn = await screen.findByRole('button', { name: 'Save PNG' })
    await waitFor(() => expect(saveBtn).toBeEnabled())
    expect(screen.queryByRole('alert')).toBeNull()

    // Save PNG: healthy -> transient toBlob null -> recovered clears alert
    fireEvent.click(saveBtn)
    await waitFor(() => expect(screen.getByText('Image ready.')).toBeVisible())
    captureState.html2canvas.mockImplementationOnce(async () => ({ toBlob: (cb: (b: Blob | null) => void) => cb(null) }))
    fireEvent.click(saveBtn)
    expect(await screen.findByRole('alert')).toBeVisible()
    await waitFor(() => expect(saveBtn).toBeEnabled())
    fireEvent.click(saveBtn)
    await waitFor(() => expect(screen.getByText('Image ready.')).toBeVisible())
    expect(screen.queryByRole('alert')).toBeNull()

    // Copy image: healthy -> transient clipboard rejection -> recovered clears alert
    const copyBtn = screen.getByRole('button', { name: 'Copy image' })
    clipboardWrite.mockRejectedValueOnce(new Error('Clipboard temporarily locked'))
    fireEvent.click(copyBtn)
    expect(await screen.findByRole('alert')).toBeVisible()
    await waitFor(() => expect(copyBtn).toBeEnabled())
    fireEvent.click(copyBtn)
    await waitFor(() => expect(screen.getByText('Image ready.')).toBeVisible())
    expect(screen.queryByRole('alert')).toBeNull()

    // Share image: transient share rejection -> recovered clears alert
    const shareBtn = screen.getByRole('button', { name: 'Share image…' })
    share.mockRejectedValueOnce(new Error('Share target busy'))
    fireEvent.click(shareBtn)
    expect(await screen.findByRole('alert')).toBeVisible()
    await waitFor(() => expect(shareBtn).toBeEnabled())
    fireEvent.click(shareBtn)
    await waitFor(() => expect(screen.getByText('Image ready.')).toBeVisible())
    expect(screen.queryByRole('alert')).toBeNull()

    // Create account link: transient 503 -> recovered clears alert & displays link
    const linkBtn = screen.getByRole('button', { name: 'Create account link' })
    failCreate = true
    fireEvent.click(linkBtn)
    expect(await screen.findByRole('alert')).toBeVisible()
    await waitFor(() => expect(linkBtn).toBeEnabled())
    failCreate = false
    fireEvent.click(linkBtn)
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(await screen.findByLabelText('Conversation share link')).toHaveValue('https://share.invalid/rt-ok')
  })

  test('remote-codex-actions.tsx: recovers from transient nativeCapabilities outage on actionsOpen reopen and transient RPC/receipt faults', async () => {
    const user = userEvent.setup()
    let failCaps = true
    let failCall: 'none' | 'reject' | 'indeterminate' = 'none'
    let failReceipt = false
    const metadata: SourceSession = {
      id: 'hhpi:m1:src1:codex:rt-codex',
      machineId: 'm1',
      sourceId: 'src1',
      engine: 'codex',
      nativeId: 'rt-codex',
      title: 'RT Codex',
      cwd: '/repo',
      status: 'idle',
      updatedAt: 1,
      activeTurnId: null,
      pendingRequests: [],
      capabilities: { send: true, steer: true, cancel: true, approve: true, files: true },
      codex: { model: 'gpt-5', reasoningEffort: 'high', parentThreadId: null, agentNickname: null, settings: { collaborationMode: { mode: 'default' } } },
      connection: { state: 'online' } as SourceSession['connection'],
    }
    const api = {
      nativeCapabilities: vi.fn(async () => {
        if (failCaps) return { ok: false, error: new Error('503 capabilities unavailable') }
        return {
          ok: true,
          value: {
            sourceId: 'src1',
            methods: { 'thread/settings/update': 'write', 'thread/compact/start': 'write', 'review/start': 'write', 'thread/fork': 'write' },
            unavailable: {},
          },
        }
      }),
      nativeCall: vi.fn(async (req: CodexCall) => {
        if (failCall === 'reject') return { ok: true, value: { status: 'rejected', message: 'Transient busy' } }
        if (failCall === 'indeterminate') return { ok: true, value: { status: 'indeterminate', message: 'Ack lost' } }
        if (req.method === 'thread/fork') return { ok: true, value: { status: 'accepted', message: 'Forked', result: { thread: { id: 'rt-fork-2' } } } }
        return { ok: true, value: { status: 'accepted', message: 'OK' } }
      }),
      nativeReceipt: vi.fn(async () => {
        if (failReceipt) throw new Error('Receipt transport timeout')
        return { ok: true, value: { status: 'accepted', message: 'Recovered' } }
      }),
    } as unknown as HhpiRemoteApi
    const actions = new NativeActionOwner({
      call: async (req) => { const r = await api.nativeCall!(req); if (!r.ok) throw r.error; return r.value },
      receipt: async (req) => { const r = await api.nativeReceipt!(req); if (!r.ok) throw r.error; return r.value },
    }, { createLedger: memoryOperations })
    actions.setStorage({ storage: localStorage, scope: crypto.randomUUID() })
    const directory = new SourceDirectory(api, 'src1')
    const openSession = vi.fn()
    const pane = { hostId: 'm1', paneId: 'pane-rt-c', openSession } as unknown as WorkspacePaneNavigation
    const session = {
      sessionId: metadata.id,
      nativeActions: actions,
      sourceDirectory: () => directory,
      metadata: { getSnapshot: () => metadata, subscribe: () => () => {} },
    } as unknown as RemoteSourceSession
    const ctx = {
      get: (k: string) => (k === 'hapiWorkspacePane' ? pane : undefined),
      remote: { hhpi: api },
      hhpiSessions: { captureWorkspaceAccess: () => ({ signal: new AbortController().signal, assertCurrent() {} }) },
    } as unknown as Context
    onTestFinished(() => { actions.dispose(); directory.dispose() })

    // Fault first: nativeCapabilities fails transiently while actionsOpen=true -> buttons disabled + alert
    const view = render(<CodexActions ctx={ctx} session={session} metadata={metadata} zh={false} actionsOpen={true} />)
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Switch to plan mode' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Compact context' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Review uncommitted changes' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Fork conversation' })).toBeDisabled()

    // Recover: backend capabilities heal, user closes & reopens actions popup (connection.state unchanged!)
    failCaps = false
    view.rerender(<CodexActions ctx={ctx} session={session} metadata={metadata} zh={false} actionsOpen={false} />)
    view.rerender(<CodexActions ctx={ctx} session={session} metadata={metadata} zh={false} actionsOpen={true} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Switch to plan mode' })).toBeEnabled())
    expect(screen.queryByRole('alert')).toBeNull()

    // Plan, Compact, Fork: transient rejection -> alert -> retry succeeds
    for (const label of ['Switch to plan mode', 'Compact context', 'Fork conversation'] as const) {
      failCall = 'reject'
      await user.click(screen.getByRole('button', { name: label }))
      expect(await screen.findByRole('alert')).toBeVisible()
      failCall = 'none'
      await user.click(screen.getByRole('button', { name: label }))
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    }
    expect(openSession).toHaveBeenCalledTimes(1)

    // Review + Refresh status: indeterminate -> transient receipt throw keeps Refresh status enabled -> retry receipt succeeds
    failCall = 'indeterminate'
    await user.click(screen.getByRole('button', { name: 'Review uncommitted changes' }))
    const refreshBtn = await screen.findByRole('button', { name: 'Refresh status' })
    expect(refreshBtn).toBeVisible()
    failReceipt = true
    await user.click(refreshBtn)
    await waitFor(() => expect(api.nativeReceipt).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh status' })).toBeEnabled())
    failReceipt = false
    await user.click(screen.getByRole('button', { name: 'Refresh status' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Refresh status' })).toBeNull())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('composer-attachment-recovery.tsx: Review, Restore, Discard current, and Discard earlier copies all clear alerts on retry recovery', async () => {
    vi.stubGlobal('Blob', NodeBlob)
    vi.stubGlobal('File', NodeFile)
    const records = new Map<string, unknown>()
    let failNextRead: Error | null = null
    let failNextWrite: Error | null = null
    const database = {
      onversionchange: undefined as (() => void) | undefined,
      close() {},
      transaction(_name: string, mode?: string) {
        const staged = new Map<string, unknown>()
        let aborted = false
        const tx = {
          error: null as Error | null,
          oncomplete: undefined as (() => void) | undefined,
          onabort: undefined as (() => void) | undefined,
          onerror: undefined as (() => void) | undefined,
          abort() { aborted = true; queueMicrotask(() => tx.onabort?.()) },
          objectStore() {
            return {
              get(key: string) {
                const req = { result: undefined as unknown, error: null as Error | null, onsuccess: undefined as (() => void) | undefined, onerror: undefined as (() => void) | undefined }
                queueMicrotask(() => {
                  if (mode !== 'readwrite' && failNextRead) { req.error = failNextRead; failNextRead = null; req.onerror?.(); return }
                  req.result = records.get(key)
                  req.onsuccess?.()
                  if (mode === 'readwrite' && !aborted) {
                    if (failNextWrite) { tx.error = failNextWrite; failNextWrite = null; tx.onerror?.(); return }
                    queueMicrotask(() => { if (!aborted) { for (const [k, v] of staged) records.set(k, v); tx.oncomplete?.() } })
                  }
                })
                return req
              },
              put(value: unknown, key: string) { staged.set(key, value) },
            }
          },
        }
        return tx
      },
    }
    vi.stubGlobal('indexedDB', {
      open() { const req = { result: database, onsuccess: undefined as (() => void) | undefined }; queueMicrotask(() => req.onsuccess?.()); return req },
    })

    const sessionId = 'hhpi:m4:src4:codex:attach-rt' as SessionId
    const application = new WorkspaceApplicationIdentity()
    application.set({ accountId: 'acct-rt', origin: 'https://rt.invalid' }, 'device')
    const key = `hapi-dsh-draft:device:acct-rt:https%3A%2F%2Frt.invalid:fixture-host:${sessionId}`
    // Seed via first read intercept key
    const seededRecord = {
      version: 1,
      revision: 'rev-rt-1',
      value: {
        version: 1,
        mode: 'pending',
        text: 'Pending RT draft',
        savedAt: Date.now() - 1000,
        files: [{ name: 'a.txt', type: 'text/plain', lastModified: 1, blob: new NodeBlob(['a'], { type: 'text/plain' }) }],
        previous: [{ text: 'Earlier RT', savedAt: Date.now() - 2000, files: [{ name: 'old.txt', type: 'text/plain', lastModified: 1, blob: new NodeBlob(['old'], { type: 'text/plain' }) }] }],
      },
    }
    // Populate actual key dynamically when first read arrives
    const origTx = database.transaction.bind(database)
    let seeded = false
    database.transaction = (name: string, mode?: string) => {
      const tx = origTx(name, mode)
      const origStore = tx.objectStore.bind(tx)
      tx.objectStore = () => {
        const s = origStore()
        const origGet = s.get.bind(s)
        s.get = (k: string) => { if (!seeded) { records.set(k, seededRecord); seeded = true } return origGet(k) }
        return s
      }
      return tx
    }
    void key

    const sourceCatalog = createSnapshotStore(0)
    const sourceAuthority = { list: sourceCatalog, captureWorkspaceAccess: () => ({ scope: 'scope-rt', signal: new AbortController().signal, assertCurrent() {} }) }
    const editor = editorFixture('')
    const sessionSnapshot = { pendingSubmissions: [] as Array<{ requestId: string }> }
    const session = { getSnapshot: () => sessionSnapshot, subscribe: () => () => {}, projections: { faceOf: () => ({ getSnapshot: () => undefined }) } }
    const currentBinding = { sessionId, ctx: editor, session, eventSource: { getSnapshot: () => ({ entries: [] }), subscribe: () => () => {} } }
    const updates = createWorkspaceUpdatePreparations()
    const services = new Map<string, unknown>()
    let Seat!: ComponentType<PropsRuntime<'conversation.input.dock'>>
    let DetailsSlot: ComponentType<{ inputActions: unknown }> | null = null
    const slotListeners = new Set<() => void>()
    let AttachmentsSeat!: ComponentType<ComposerAttachmentsProps>
    const ctx = {
      locale: { getSnapshot: () => ({ active: 'en' }) },
      get: (name: string) => (name === 'hhpiSessions' ? sourceAuthority : services.get(name)),
      inject: (_deps: unknown, apply: (owner: Context) => () => void) => { const stop = apply(ctx); return { dispose: async () => stop() } },
      reflect: { provide: (name: string, val: unknown) => { services.set(name, val); return () => { services.delete(name) } } },
      sessions: { binding: () => currentBinding, ownsBinding: () => true },
      conversation: { input: { for: () => editor.composer } },
      hapiWorkspaceUi: { updates, application },
      slots: {
        entries: () => [{ options: {}, component: () => null }],
        subscribe: () => () => {},
        inject: (_name: string, register: () => () => void) => register(),
        register(options: { name: string; id: string }, component: ComponentType<never>) {
          if (options.name === 'conversation.input.attachments') AttachmentsSeat = component as unknown as typeof AttachmentsSeat
          else if (options.name === 'conversation.input.dock') Seat = component as unknown as typeof Seat
          else if (options.name === 'hapi.source.composer-details') { DetailsSlot = component as unknown as ComponentType<{ inputActions: unknown }>; for (const l of slotListeners) l() }
          return () => {}
        },
      },
    } as unknown as Context

    const bridge = installSourceComposerBridge(ctx)
    const stopRecovery = installComposerAttachmentRecovery(ctx, bridge, application)
    onTestFinished(() => { stopRecovery(); bridge.dispose(); database.onversionchange?.() })

    let failRestore = true
    const addedFiles: File[] = []
    failNextRead = new Error('Transient IDB read fault')

    function DetailsMount() {
      const [, tick] = useState(0)
      useState(() => { const l = () => tick(v => v + 1); slotListeners.add(l); return () => { slotListeners.delete(l) } })
      return DetailsSlot ? createElement(DetailsSlot, { inputActions: editor.actions }) : null
    }
    function Harness() {
      const [attachments] = useState<ComposerAttachment[]>([])
      const dockProps = { sessionId, sessionBinding: currentBinding, inputActions: editor.actions, useInput: editor.useInput, useSession: (sel: (v: typeof sessionSnapshot) => unknown) => sel(sessionSnapshot) } as unknown as PropsRuntime<'conversation.input.dock'>
      return (
        <WorkspacePaneProvider value={paneFixture('fixture-host')}>
          <AttachmentsSeat {...(dockProps as unknown as ComposerAttachmentsProps)} attachments={attachments} uploads={{}} canAcceptDrop
            onAddFiles={(files) => { if (failRestore) throw new Error('Transient addFiles fault'); addedFiles.push(...files) }} onRemoveAttachment={() => {}} onRetryFile={() => {}}
            t={((k: string) => k) as ComposerAttachmentsProps['t']} uploadFailureText={() => ''} />
          <Seat {...dockProps} />
          <DetailsMount />
        </WorkspacePaneProvider>
      )
    }

    const v1 = render(<Harness />)

    // 1) Review latest saved copy: transient read fault -> retry succeeds & clears alert
    const reviewBtn = await screen.findByRole('button', { name: 'Review latest saved copy' })
    expect(screen.getByRole('alert')).toBeVisible()
    fireEvent.click(reviewBtn)
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(await screen.findByRole('button', { name: 'Restore saved attachments' })).toBeVisible()

    // 2) Restore saved attachments: transient addFiles fault -> alert & backup retained
    fireEvent.click(screen.getByRole('button', { name: 'Restore saved attachments' }))
    expect(await screen.findByRole('alert')).toBeVisible()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore saved attachments' })).toBeEnabled())

    // 3) Discard saved copy: transient write fault -> alert & copy intact -> retry clears alert & discards current copy (keeping previous)
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    failNextWrite = new Error('Transient discard write fault')
    fireEvent.click(screen.getByRole('button', { name: 'Discard saved copy' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/Transient discard write fault/))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Discard saved copy' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Discard saved copy' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Discard saved copy' })).toBeNull())
    expect(screen.queryByRole('alert')).toBeNull()

    // 4) Discard earlier saved copies (proves Bug #2 fix): transient write fault -> alert -> retry clears BOTH earlier copies AND alert!
    failNextWrite = new Error('QuotaExceededError')
    fireEvent.click(screen.getByRole('button', { name: 'Discard earlier saved copies' }))
    expect(await screen.findByRole('alert')).toBeVisible()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Discard earlier saved copies' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Discard earlier saved copies' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Discard earlier saved copies' })).toBeNull())
    expect(screen.queryByRole('alert')).toBeNull()
    confirmSpy.mockRestore()
    v1.unmount()

    // 5) Restore saved attachments recovery: fresh pending record -> transient addFiles fault -> retry succeeds & clears alert
    seeded = false
    records.clear()
    failRestore = true
    failNextRead = new Error('Re-seed via review')
    const v2 = render(<Harness />)
    const review2 = await within(v2.container).findByRole('button', { name: 'Review latest saved copy' })
    fireEvent.click(review2)
    const restore2 = await within(v2.container).findByRole('button', { name: 'Restore saved attachments' })
    expect(restore2).toBeVisible()
    fireEvent.click(restore2)
    expect(await within(v2.container).findByRole('alert')).toBeVisible()
    await waitFor(() => expect(restore2).toBeEnabled())
    failRestore = false
    fireEvent.click(restore2)
    await waitFor(() => expect(within(v2.container).queryByRole('alert')).toBeNull())
    await waitFor(() => expect(addedFiles.map(f => f.name)).toContain('a.txt'))
  })

  test('remote-native-services.tsx: Refresh/More MCP, Refresh/More background, and Stop all recover cleanly after transient faults', async () => {
    const f = nativeServicesFixture()
    const user = userEvent.setup()
    let failMcp = false
    let failBg = false
    let failStop = true
    let stopped = false

    f.onRead(async (request) => {
      if (request.method === 'mcpServerStatus/list') {
        if (failMcp) throw new Error('MCP transient 503')
        if (!request.params?.cursor) return { status: 'accepted', message: 'p1', result: { data: [{ ...mcpServer(), name: 'm1', serverInfo: { title: 'MCP 1' } }], nextCursor: 'mc2' } }
        return { status: 'accepted', message: 'p2', result: { data: [{ ...mcpServer(), name: 'm2', serverInfo: { title: 'MCP 2' } }], nextCursor: null } }
      }
      if (request.method === 'thread/backgroundTerminals/list') {
        if (failBg) throw new Error('BG transient 503')
        if (stopped) return { status: 'accepted', message: 'empty', result: { data: [], nextCursor: null } }
        if (!request.params?.cursor) return { status: 'accepted', message: 'b1', result: { data: [{ processId: 'p1', itemId: 'i1', title: 'BG 1', command: 'node a.js', cwd: '/', osPid: 1, rssKb: 1024, startedAt: Date.now() }], nextCursor: 'bc2' } }
        return { status: 'accepted', message: 'b2', result: { data: [{ processId: 'p2', itemId: 'i2', title: 'BG 2', command: 'node b.js', cwd: '/', osPid: 2, rssKb: 1024, startedAt: Date.now() }], nextCursor: null } }
      }
      if (request.method === 'thread/backgroundTerminals/terminate') {
        if (failStop) throw new Error('Terminate transient 503')
        stopped = true
        return { status: 'accepted', message: 'ok' }
      }
      return { status: 'accepted', message: 'ok', result: { data: [], nextCursor: null } }
    })

    const view = render(<RemoteNativeServicesPanel session={f.session} api={f.api} captureAccess={f.captureAccess} chinese={false} back={vi.fn()} />)
    onTestFinished(() => { view.unmount(); f.close() })

    expect(await screen.findByText('MCP 1')).toBeVisible()
    expect(screen.getByText('BG 1')).toBeVisible()

    // More connections: transient fault preserves MCP 1 + More button -> retry appends MCP 2
    failMcp = true
    await user.click(screen.getByRole('button', { name: 'More connections' }))
    expect(await screen.findByText(/Showing the last successful read/i)).toBeVisible()
    expect(screen.getByText('MCP 1')).toBeVisible()
    failMcp = false
    await user.click(screen.getByRole('button', { name: 'More connections' }))
    expect(await screen.findByText('MCP 2')).toBeVisible()

    // Refresh connections: transient fault -> recovered clears issue
    failMcp = true
    await user.click(screen.getByRole('button', { name: 'Refresh connections' }))
    expect(await screen.findByText(/Could not finish loading/i)).toBeVisible()
    failMcp = false
    await user.click(screen.getByRole('button', { name: 'Refresh connections' }))
    await waitFor(() => expect(screen.queryByText(/Could not finish loading/i)).toBeNull())

    // More background work: transient fault preserves BG 1 + More button -> retry appends BG 2
    failBg = true
    await user.click(screen.getByRole('button', { name: 'More background work' }))
    expect(await screen.findByText(/Could not finish loading/i)).toBeVisible()
    expect(screen.getByText('BG 1')).toBeVisible()
    failBg = false
    await user.click(screen.getByRole('button', { name: 'More background work' }))
    expect(await screen.findByText('BG 2')).toBeVisible()

    // Refresh background work: transient fault -> recovered clears issue
    failBg = true
    await user.click(screen.getByRole('button', { name: 'Refresh background work' }))
    expect(await screen.findByText(/Could not finish loading/i)).toBeVisible()
    failBg = false
    await user.click(screen.getByRole('button', { name: 'Refresh background work' }))
    await waitFor(() => expect(screen.queryByText(/Could not finish loading/i)).toBeNull())

    // Stop: transient fault shows alert -> retry clears alert & stops process
    const stopBtn = screen.getAllByRole('button', { name: 'Stop' })[0]!
    await user.click(stopBtn)
    expect(await screen.findByRole('alert')).toBeVisible()
    failStop = false
    await user.click(stopBtn)
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByText('No background processes are currently running.')).toBeVisible()
  })

  test('artifact-preview.tsx: Viewer switch, Reload, and Download original clear stale alerts on recovery (proves Bug #1 fix)', async () => {
    const context = fileContext()
    const target = context.owner.binding.target
    const sessionId = target.sessionId as SessionId
    const resource: WorkspaceResource = { target, document: { kind: 'file', path: 'readme.md' } }
    const rawBytes = new Uint8Array([35, 32, 72, 105])
    let failOpen = false
    let failBytes = false
    let currentViewer: 'code' | 'markdown' | 'text' = 'code'
    context.services.documents.open = vi.fn(async (): Promise<WorkspaceDocument> => {
      if (failOpen) throw new Error('Transient open 503')
      return { resource, fileName: 'readme.md', mimeType: 'text/markdown', bytes: rawBytes.length, version: 'v1', text: '# Hi', writable: false }
    })
    context.services.documents.bytes = vi.fn(async () => {
      if (failBytes) throw new Error('Transient download stream reset')
      return { absolutePath: 'readme.md', version: 'v1', bytes: rawBytes.length, data: rawBytes, offset: 0, eof: true }
    })
    context.services.files.readBytes = context.services.documents.bytes as any
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: vi.fn(() => 'blob:dl-rt'), revokeObjectURL: vi.fn() }))
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const client = { resolve: vi.fn(async () => context) }
    const navigate = vi.fn((_sid: unknown, _tid: unknown, next: { params?: { viewer?: 'code' | 'markdown' | 'text' } }) => {
      if (next.params?.viewer) currentViewer = next.params.viewer
    })
    const localeSnap = { active: 'en' }
    const definitionsSnap: readonly [] = []
    const ctx = {
      get: (k: string) => (k === 'sourceWorkspaceTransport' ? { hostId: target.hostId } : undefined),
      sourceFiles: client,
      hhpiSessions: { captureWorkspaceAccess: () => ({ scope: context.owner.scope, signal: new AbortController().signal, assertCurrent() {} }) },
      locale: { subscribe: () => () => {}, getSnapshot: () => localeSnap },
      fileDrag: { actions: {} },
      documentPreviews: { subscribe: () => () => {}, getSnapshot: () => definitionsSnap, candidates: () => [] },
      sidebarRight: { openResourceIn: navigate, tabDomain: { navigate } },
      resources: { pin: vi.fn() },
    } as unknown as Context
    const tabSignal = new AbortController().signal
    const tabActions = { bindCommands: () => () => {}, openResource: navigate }
    const tabContentId = workspaceDocumentAddress(resource)
    const makeProps = () => ({
      ctx, client, resource, sessionId, language: 'en',
      useTabInfo: () => ({
        tab: {
          id: 'tab-rt', contentId: tabContentId, signal: tabSignal, visible: true,
          navigation: { params: { viewer: currentViewer, wrap: true } },
          actions: tabActions,
        },
      }),
      renderSlot: () => <div data-testid="slot-rt">text</div>,
    }) as unknown as ComponentProps<typeof ArtifactContent>

    const user = userEvent.setup()
    const view = render(<ArtifactContent {...makeProps()} />)
    const dlBtn = await screen.findByRole('button', { name: 'Download original' })
    await waitFor(() => expect(dlBtn).toBeEnabled())

    // 1) Download original 3-step round-trip (proves Bug #1 fix: retry Download clears stale alert WITHOUT clicking Reload!)
    await user.click(dlBtn)
    await waitFor(() => expect(anchorClick).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).toBeNull()

    failBytes = true
    await user.click(dlBtn)
    expect(await screen.findByRole('alert', undefined, { timeout: 3000 })).toBeVisible()
    expect(dlBtn).toBeEnabled()

    failBytes = false
    await user.click(dlBtn)
    await waitFor(() => expect(anchorClick).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())

    // 2) Viewer select 3-step round-trip: switch to markdown fails -> alert -> switch back & to markdown recovers
    const select = screen.getByLabelText('Document viewer') as HTMLSelectElement
    failOpen = true
    fireEvent.change(select, { target: { value: 'markdown' } })
    view.rerender(<ArtifactContent {...makeProps()} />)
    expect(await screen.findByRole('alert')).toBeVisible()

    failOpen = false
    fireEvent.change(select, { target: { value: 'code' } })
    view.rerender(<ArtifactContent {...makeProps()} />)
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())

    // 3) Reload 3-step round-trip: Reload fails transiently -> alert & Reload enabled -> Reload recovers
    failOpen = true
    await user.click(screen.getByRole('button', { name: 'Reload' }))
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Reload' })).toBeEnabled()

    failOpen = false
    await user.click(screen.getByRole('button', { name: 'Reload' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(await screen.findByTestId('code-block')).toBeVisible()
  })

  test('composer-picker index.tsx & presentation.tsx: triggers, radios, switches, effort pills, Refresh status, and Retry all recover after lock/error', async () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 740, 700, 44))
    const baseData: PickerData = {
      model: 'first',
      models: [{ value: 'first', label: 'First' }, { value: 'second', label: 'Second' }],
      effort: 'medium',
      efforts: [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }],
      permission: ':read-only',
      permissions: [':read-only', ':workspace'],
      approvalPolicy: 'on-request',
      approvalPolicies: ['untrusted', 'on-request', 'never'],
      serviceTier: null,
      fast: false,
      collaboration: 'default',
      editable: { model: true, effort: true, permission: true, approvalPolicy: true, fast: true, collaboration: true },
      warnings: [],
      fastAvailable: true,
      readOnly: false,
    }
    const refresh = vi.fn(async () => {})
    const apply = vi.fn(async () => true)
    const ctx = { get: () => undefined, locale: { getSnapshot: () => ({ active: 'en' }), subscribe: () => () => {} } } as unknown as Context
    const props = {
      sessionId: 'picker-rt',
      sessionBinding: { session: { metadata: { getSnapshot: () => ({ capabilities: {} }) } } },
      useInput: () => false,
      useSession: () => false,
      renderSlot: () => null,
    } as unknown as InputProps

    const makeEl = (opts: { locked?: boolean; pending?: PickerPending | null; applied?: PickerPending | null; error?: string | null; permCap?: boolean }) => (
      <SourceControls
        ctx={ctx} props={props}
        initial={{ model: 'First', effort: 'medium', permission: ':read-only', serviceTier: null }}
        permissionCapable={opts.permCap ?? true} data={baseData}
        loading={false} busy={false}
        pending={opts.pending ?? null} applied={opts.applied ?? null} error={opts.error ?? null}
        sourceLocked={opts.locked ?? false} refresh={refresh} apply={apply}
      />
    )

    // 1) Healthy -> Transient sourceLocked=true -> Recovered sourceLocked=false across model/effort/permission/plan triggers
    const view = render(makeEl({}))
    expect(screen.getByRole('button', { name: 'First' })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Reasoning effort/ })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Session permissions/ })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Plan' })).toBeEnabled()

    view.rerender(makeEl({ locked: true, permCap: false }))
    expect(screen.getByRole('button', { name: 'First' })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Reasoning effort/ })).toBeDisabled()
    expect(screen.queryByRole('button', { name: /Session permissions/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Plan' })).toBeNull()

    view.rerender(makeEl({ locked: false, permCap: true }))
    fireEvent.click(screen.getByRole('button', { name: 'Plan' }))
    expect(apply).toHaveBeenCalledWith({ kind: 'collaboration', value: 'plan' })

    // 2) Model popover: model radio + footer Fast switch + pending Refresh status + error Retry round-trip
    fireEvent.click(screen.getByRole('button', { name: 'First' }))
    const modelDialog = screen.getByRole('dialog', { name: 'Choose model' })
    const pendingOp: PickerPending = { operationId: 'op-rt-1', change: { kind: 'model', value: 'second' } }
    view.rerender(makeEl({ pending: pendingOp, error: 'Host restarted' }))
    expect(within(modelDialog).getByRole('radio', { name: 'Second' })).toBeDisabled()
    expect(within(modelDialog).getByRole('switch', { name: 'Fast mode' })).toBeDisabled()
    const refreshBefore = refresh.mock.calls.length
    fireEvent.click(within(modelDialog).getByRole('button', { name: 'Refresh status' }))
    expect(refresh.mock.calls.length).toBe(refreshBefore + 1)
    fireEvent.click(within(modelDialog).getByRole('button', { name: 'Retry' }))
    expect(refresh.mock.calls.length).toBeGreaterThanOrEqual(2)

    view.rerender(makeEl({ pending: null, applied: pendingOp, error: null }))
    expect(within(modelDialog).queryByRole('alert')).toBeNull()
    expect(within(modelDialog).queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(within(modelDialog).getByRole('status')).toHaveTextContent(/Applied/)
    fireEvent.click(within(modelDialog).getByRole('switch', { name: 'Fast mode' }))
    expect(apply).toHaveBeenCalledWith({ kind: 'fast', value: true })
    fireEvent.click(within(modelDialog).getByRole('radio', { name: 'Second' }))
    expect(apply).toHaveBeenCalledWith({ kind: 'model', value: 'second' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Choose model' })).toBeNull())

    // 3) Effort popover: Fast mode switch & effort stop pill round-trip
    fireEvent.click(screen.getByRole('button', { name: /Reasoning effort/ }))
    const effortDialog = screen.getByRole('dialog', { name: 'Reasoning effort' })
    view.rerender(makeEl({ locked: true }))
    expect(within(effortDialog).getByRole('switch', { name: 'Fast mode' })).toBeDisabled()
    expect(within(effortDialog).getByRole('button', { name: 'High' })).toBeDisabled()
    view.rerender(makeEl({ locked: false }))
    fireEvent.click(within(effortDialog).getByRole('switch', { name: 'Fast mode' }))
    expect(apply).toHaveBeenLastCalledWith({ kind: 'fast', value: true })
    fireEvent.click(within(effortDialog).getByRole('button', { name: 'High' }))
    expect(apply).toHaveBeenCalledWith({ kind: 'effort', value: 'high' })

    // 4) Permission popover: permission mode & approval policy radios round-trip
    fireEvent.click(screen.getByRole('button', { name: /Session permissions/ }))
    const permDialog = screen.getByRole('dialog', { name: 'Permissions' })
    view.rerender(makeEl({ locked: true }))
    expect(within(permDialog).getByRole('radio', { name: 'Workspace access' })).toBeDisabled()
    expect(within(permDialog).getByRole('radio', { name: 'Never ask' })).toBeDisabled()
    view.rerender(makeEl({ locked: false }))
    fireEvent.click(within(permDialog).getByRole('radio', { name: 'Workspace access' }))
    expect(apply).toHaveBeenCalledWith({ kind: 'permission', value: ':workspace' })
    fireEvent.click(within(permDialog).getByRole('radio', { name: 'Never ask' }))
    expect(apply).toHaveBeenCalledWith({ kind: 'approvalPolicy', value: 'never' })
  })

  test('source-plan.tsx: recovers after transient nativeCapabilities failure on offline->online transition (proves Bug #3 fix) and pending check throw', async () => {
    const user = userEvent.setup()
    let failCaps = true
    let failReceipt = true
    let callMode: 'indeterminate' | 'accept' = 'indeterminate'
    const baseMeta: SourceSession = {
      id: 'hhpi:m1:src1:codex:plan-rt',
      machineId: 'm1',
      sourceId: 'src1',
      engine: 'codex',
      nativeId: 'plan-rt',
      title: 'Plan RT',
      cwd: '/repo',
      status: 'idle',
      updatedAt: 1,
      activeTurnId: null,
      pendingRequests: [],
      capabilities: { send: true, steer: false, cancel: true, approve: true, files: false },
      codex: { model: 'gpt-5', reasoningEffort: 'medium', parentThreadId: null, agentNickname: null },
      connection: { state: 'offline' } as SourceSession['connection'],
    }
    const metaStore = createSnapshotStore(baseMeta)
    const api = {
      nativeCapabilities: vi.fn(async () => {
        if (failCaps) return { ok: false, error: new Error('Target offline during capabilities') }
        return { ok: true, value: { sourceId: 'src1', methods: { 'turn/start': 'write' }, unavailable: {} } }
      }),
      nativeCall: vi.fn(async () => ({ ok: true, value: { status: callMode === 'indeterminate' ? 'indeterminate' : 'accepted', message: 'msg' } })),
      nativeReceipt: vi.fn(async () => {
        if (failReceipt) throw new Error('Transient receipt error')
        return { ok: true, value: { status: 'accepted', message: 'Applied' } }
      }),
    } as unknown as HhpiRemoteApi
    const actions = new NativeActionOwner({
      call: async (req) => { const r = await api.nativeCall!(req); if (!r.ok) throw r.error; return r.value },
      receipt: async (req) => { const r = await api.nativeReceipt!(req); if (!r.ok) throw r.error; return r.value },
    }, { createLedger: memoryOperations })
    actions.setStorage({ storage: localStorage, scope: crypto.randomUUID() })
    const directory = new SourceDirectory(api, 'src1')
    const session = { sessionId: baseMeta.id, nativeActions: actions, sourceDirectory: () => directory, metadata: metaStore } as unknown as RemoteSourceSession
    const ctx = { locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en' }) }, sessions: { binding: () => ({ session }) } } as unknown as Context
    onTestFinished(() => { actions.dispose(); directory.dispose() })

    render(<SourcePlanActions ctx={ctx} sessionId={baseMeta.id as SessionId} planId="plan-rt-1" text="Ship it" session={session} />)

    // Transient fault: mounted while offline & capabilities fail -> alert shown, both buttons disabled
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Implement plan' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Continue planning' })).toBeDisabled()

    // Recovered: connection returns online & capabilities succeed -> Bug #3 fix re-runs capabilities & re-enables BOTH buttons!
    failCaps = false
    act(() => { metaStore.set({ ...baseMeta, connection: { state: 'online' } as SourceSession['connection'] }) })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Implement plan' })).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Continue planning' })).toBeEnabled()
    expect(screen.queryByRole('alert')).toBeNull()

    // Pending recovery button 3-step round-trip: indeterminate -> receipt throw -> alert -> retry receipt succeeds
    await user.click(screen.getByRole('button', { name: 'Implement plan' }))
    const refreshBtn = await screen.findByRole('button', { name: 'Refresh status' })
    expect(refreshBtn).toBeVisible()
    await user.click(refreshBtn)
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(refreshBtn).toBeEnabled()
    failReceipt = false
    await user.click(refreshBtn)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Refresh status' })).toBeNull())
    expect(screen.queryByRole('alert')).toBeNull()

    // Continue planning also recovers after reconnect
    callMode = 'accept'
    const v2 = render(<SourcePlanActions ctx={ctx} sessionId={baseMeta.id as SessionId} planId="plan-rt-2" text="Keep planning" session={session} />)
    const contBtn = await waitFor(() => { const b = within(v2.container).getByRole('button', { name: 'Continue planning' }); expect(b).toBeEnabled(); return b })
    await user.click(contBtn)
    await waitFor(() => expect(contBtn).toBeDisabled())
  })

  test('federation.tsx: fail() Retry recovers boot to booted, and draw() Retry recovers view and clears hapiPaneBootFailed', async () => {
    let bootstrapAttempts = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('hapi-dsh/bootstrap')) {
        bootstrapAttempts += 1
        if (bootstrapAttempts === 1) return new Response('Forbidden', { status: 403 })
        return new Response(JSON.stringify({ dshVersion: '0.3.0-rc.2', hostBuildId: 'build-rt', graph: { rev: 'r1', entries: [], batches: [] }, globals: {} }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    vi.stubGlobal('WebSocket', class FakeWS extends EventTarget { readyState = 1; close() {}; send() {} })
    vi.stubGlobal('__HAPI_DSH_OFFICIAL_SLOTS_SOURCE__', 'var __HAPI_DSH_OFFICIAL_SLOTS__ = {};')
    vi.stubGlobal('__HAPI_DSH_OFFICIAL_STORE_SOURCE__', 'var __HAPI_DSH_OFFICIAL_STORE__ = {};')
    vi.stubGlobal('__HAPI_DSH_OFFICIAL_MODULES_SOURCE__', 'window.__ModuleLoader__.load({ factory: function() { return { createClientModuleSystem: function() { return { import: async function() { return {}; }, importError: function() { return undefined; }, entries: { start: async function() {} }, manifest: {} }; } }; } });')

    const paneSessionId = 's-fed-rt' as SessionId
    const paneResourceId = sessionResourceId('local', paneSessionId)
    const validFilesResource = { kind: 'view' as const, sessionId: paneResourceId, target: { type: 'tab' as const, kind: 'files' as const } }
    const retiredTerminal = { kind: 'terminal' as const, sessionId: paneResourceId }
    const paneState = { type: 'pane' as const, id: 'pane-fed-rt', resource: validFilesResource as unknown }
    const workspaceStore = { getSnapshot: () => ({ windows: [{ id: 'w1', root: paneState }] }), subscribe: () => () => {}, focusedPane: () => paneState, focus: vi.fn() }
    let boundRenderer: NonNullable<import('../../src/client/controller.ts').WorkspaceHost['renderPane']> | undefined
    const workspace = {
      store: workspaceStore, subscribe: () => () => {}, getSnapshot: () => ({ catalog: { byId: {} }, leases: new Map() }),
      installSourceResolver: () => () => {}, installCatalogRefresh: () => () => {}, registerPaneCloseGuard: () => () => {}, registerSourceRouteCheckpoint: () => () => {},
      bindRenderer: (_h: string, r: typeof boundRenderer) => { boundRenderer = r; return () => {} },
      setHostDiscovery: vi.fn(), catalogHostReady: vi.fn(), catalogHostFailed: vi.fn(), catalogDiscoveryFailed: vi.fn(),
      readingIntent: () => undefined, locateInPane: vi.fn(), updateView: vi.fn(), openSession: vi.fn(), openResource: vi.fn(), openTab: vi.fn(), openPanel: vi.fn(), openView: vi.fn(), requestNewSession: vi.fn(), report: vi.fn(),
    } as unknown as WorkspaceController

    class FakeLoaderPlugin {
      static name = 'loader'
      constructor(ctx: Context) {
        const binding = { sessionId: paneSessionId, session: { getSnapshot: () => ({ openState: 'open', blank: false }), subscribe: () => () => {} }, eventSource: { getSnapshot: () => ({ entries: [] }), subscribe: () => () => {} } }
        const fakeRef = { binding, ready: Promise.resolve(), release: vi.fn() }
        ctx.reflect.provide('loader', { internal: null, entries: () => [], await: async () => {} } as never)
        ctx.reflect.provide('sessions', { list: createSnapshotStore({ phase: 'ready', byId: { [paneSessionId]: { id: paneSessionId, displayTitle: 'Fed RT', retainedBy: {} } } }), retain: vi.fn(() => fakeRef), binding: () => binding } as never)
        ctx.reflect.provide('uiWorkspace', { startSession: vi.fn(), openSession: vi.fn(), selectSession: vi.fn(), closeSession: vi.fn() } as never)
        ctx.reflect.provide('uiRenderer', {} as never)
        ctx.reflect.provide('locale', { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en' }), register: () => () => {}, bind: () => (k: string) => k } as never)
        ctx.reflect.provide('slots', { inject: (_n: string, fn: () => () => void) => fn(), register: () => () => {}, entries: () => [], entriesOfSlot: () => [], subscribe: () => () => {}, renderSlot: () => null } as never)
        ctx.reflect.provide('layout', { selectPanel: vi.fn(), activePanel: createSnapshotStore(null), panelInfo: createSnapshotStore({ activePanelId: null }), subscribe: () => () => {} } as never)
        ctx.reflect.provide('sidebarRight', { isExpanded: () => false, toggleExpanded: vi.fn(), openResourceIn: vi.fn(), openTab: vi.fn(), tabDomain: { navigate: vi.fn() }, subscribe: () => () => {} } as never)
        ctx.reflect.provide('uiSession', { activeSessionId: createSnapshotStore(paneSessionId) } as never)
        ctx.reflect.provide('uiConversation', { binding: () => ({ activate() {}, target: () => createSnapshotStore(null) }) } as never)
        ctx.reflect.provide('conversation', {} as never)
        ctx.reflect.provide('hapiPaneNative', true as never)
        ctx.reflect.provide('mountedChatConsumer', true as never)
      }
    }
    const rootCtx = {
      locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'en' }), register: () => () => {}, bind: () => (k: string) => k },
      sessions: { list: createSnapshotStore({ phase: 'ready', byId: {} }), retain: vi.fn(), binding: () => undefined },
      workspaces: { list: createSnapshotStore({ archivedSessionIds: [] }) },
      uiConversation: { binding: () => ({ activate() {} }) }, uiWorkspace: { startSession: vi.fn() },
      layout: { selectPanel: vi.fn(), activePanel: createSnapshotStore(null) },
      sidebarRight: { isExpanded: () => false, toggleExpanded: vi.fn(), openResourceIn: vi.fn(), openTab: vi.fn(), tabDomain: { navigate: vi.fn() } },
      reflect: { provide: () => () => {} },
      inject: (_d: unknown, fn: (owner: Context) => () => void) => { const s = fn(rootCtx); return { dispose: async () => s?.() } },
      slots: { inject: (_n: string, fn: () => () => void) => fn(), register: () => () => {}, entries: () => [], entriesOfSlot: () => [], subscribe: () => () => {}, renderSlot: () => null },
      loader: Object.create(FakeLoaderPlugin.prototype), modules: { import: async () => ({}) }, get: () => undefined,
      remote: { hapi: { catalog: async () => ({ ok: true, value: { hosts: [], hostsComplete: true } }) }, sourceAliases: {} },
    } as unknown as Context
    const sharedUi = {
      root: { readCommits: { publish: vi.fn() }, updates: { register: () => () => {} }, application: {} },
      createScope: () => ({ application: {}, readCommits: { publish: vi.fn() }, reportUploadFailure: vi.fn(), preferences: {}, voice: {}, shareInbox: {}, sourceFileMutations: {}, updates: { register: () => () => {} }, stopOwnedVoice: async () => {}, dispose: async () => {} }),
    } as unknown as ReturnType<typeof createWorkspaceUiBridge>

    const stopFed = installFederation(rootCtx, workspace, sharedUi)
    onTestFinished(async () => { await stopFed() })
    await waitFor(() => expect(boundRenderer).toBeDefined())

    const options: WorkspaceRenderOptions = { paneId: 'pane-fed-rt', focused: true, visible: true }
    const view = render(<div>{boundRenderer!({ hostId: 'local', sessionId: paneSessionId } as never, validFilesResource as never, options)}</div>)

    // 1) fail() Retry round-trip: 403 boot fail -> Retry opening -> HTTP 200 boots cleanly!
    const failRetryBtn = await screen.findByRole('button', { name: 'Retry opening' })
    const surface = view.container.querySelector('.hapi-remote-pane') as HTMLElement
    expect(surface.dataset.hapiPaneBootFailed).toBe('true')
    fireEvent.click(failRetryBtn)
    await waitFor(() => expect(surface.dataset.hapiPaneBooted).toBe('true'))
    expect(surface.dataset.hapiPaneBootFailed).toBeUndefined()
    expect(screen.queryByRole('alert')).toBeNull()

    // 2) draw() Retry round-trip: retired terminal triggers draw() catch -> switch resource back to valid -> Retry opening clears alert & hapiPaneBootFailed!
    paneState.resource = retiredTerminal
    view.rerender(<div>{boundRenderer!({ hostId: 'local', sessionId: paneSessionId } as never, retiredTerminal as never, options)}</div>)
    const drawRetryBtn = await screen.findByRole('button', { name: 'Retry opening' })
    expect(surface.dataset.hapiPaneBootFailed).toBe('true')

    paneState.resource = validFilesResource
    view.rerender(<div>{boundRenderer!({ hostId: 'local', sessionId: paneSessionId } as never, validFilesResource as never, options)}</div>)
    fireEvent.click(drawRetryBtn)
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(surface.dataset.hapiPaneBootFailed).toBeUndefined()
    view.unmount()
  })

  test('remote-controls.tsx: delivery Continue/Cancel/Resend/Remove and approval decisions + Refresh approval status complete 3-step round-trips', async () => {
    const user = userEvent.setup()

    // 1) SourceDeliveryStatus: healthy empty -> fault queued/rejected -> recovered via Continue/Cancel/Resend/Remove
    const store = createSnapshotStore<readonly SourceDelivery[]>([])
    const retrySubmission = vi.fn((id: string) => { store.set(store.getSnapshot().filter(d => d.operation.operationId !== id)) })
    const resendSubmission = vi.fn(async (id: string) => { store.set(store.getSnapshot().filter(d => d.operation.operationId !== id)) })
    const discardSubmission = vi.fn((id: string) => { store.set(store.getSnapshot().filter(d => d.operation.operationId !== id)) })
    const deliveryView = render(<SourceDeliveryStatus session={{ deliveries: store, retrySubmission, resendSubmission, discardSubmission }} zh={false} />)
    expect(deliveryView.container).toBeEmptyDOMElement()

    act(() => {
      store.set([
        { operation: { operationId: 'op-q1', kind: 'cancel', sessionId: 'hhpi:m:s:codex:rt' } as SourceDelivery['operation'], state: 'queued', message: 'Saved on this device. Waiting to send.', updatedAt: 1 },
        { operation: { operationId: 'op-q2', kind: 'cancel', sessionId: 'hhpi:m:s:codex:rt' } as SourceDelivery['operation'], state: 'queued', message: 'Saved on this device. Waiting to send.', updatedAt: 2 },
        { operation: { operationId: 'op-s1', kind: 'send', text: 'msg1', sessionId: 'hhpi:m:s:codex:rt' } as SourceDelivery['operation'], state: 'rejected', message: 'Gateway 503', updatedAt: 3 },
        { operation: { operationId: 'op-s2', kind: 'send', text: 'msg2', sessionId: 'hhpi:m:s:codex:rt' } as SourceDelivery['operation'], state: 'rejected', message: 'Gateway 503', updatedAt: 4 },
      ])
    })
    await user.click(screen.getAllByRole('button', { name: 'Continue sending' })[0]!)
    expect(retrySubmission).toHaveBeenCalledWith('op-q1')
    await user.click(screen.getByRole('button', { name: 'Cancel pending request' }))
    expect(discardSubmission).toHaveBeenCalledWith('op-q2')
    await user.click(screen.getAllByRole('button', { name: 'Resend' })[0]!)
    expect(resendSubmission).toHaveBeenCalledWith('op-s1')
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    expect(discardSubmission).toHaveBeenCalledWith('op-s2')
    await waitFor(() => expect(deliveryView.container).toBeEmptyDOMElement())

    // 2) SourceApprovalButtons: permanent error reverts optimistic receipt & allows retry; 503 indeterminate -> repeated 503 -> recovered accepted
    const request: SourceApproval = {
      id: 'req-rt-1', kind: 'approval', method: 'item/commandExecution/requestApproval',
      turnId: 't1', itemId: 'i1', params: { command: 'echo ok' },
    } as unknown as SourceApproval
    let phase: 'permFail' | '503' | 'accept' = 'permFail'
    const operate = vi.fn(async () => {
      if (phase === 'permFail') throw new Error('Validation failed transiently')
      if (phase === '503') throw Object.assign(new Error('client api: hhpi/operate failed: HTTP 503 Service Unavailable'), { code: 'gateway/internal' })
      return { sessionId: 'hhpi:m:s:codex:rt', operationId: 'op-a', status: 'accepted' as const, message: 'OK' }
    })
    const approvalSession = { sessionId: 'hhpi:m:s:codex:rt', operate, metadata: { getSnapshot: () => ({ pendingRequests: [request] }) } }
    const v = render(<SourceApprovalControl session={approvalSession} request={request} zh={false} />)

    // Step 1/2: permanent error -> reverts optimistic receipt, shows alert, Allow stays enabled
    await user.click(screen.getByRole('button', { name: 'Allow' }))
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled()

    // Step 2b: transient 503 -> indeterminate -> second 503 keeps Refresh approval status enabled
    phase = '503'
    await user.click(screen.getByRole('button', { name: 'Allow' }))
    const refreshBtn = await screen.findByRole('button', { name: 'Refresh approval status' })
    expect(refreshBtn).toBeVisible()
    await user.click(refreshBtn)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh approval status' })).toBeEnabled(), { timeout: 3000 })

    // Step 3: recovered -> Refresh approval status reconciles to accepted
    phase = 'accept'
    await user.click(screen.getByRole('button', { name: 'Refresh approval status' }))
    await waitFor(() => expect(within(v.container).getByRole('status')).toHaveTextContent('Approval submitted.'))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('remote-native-history.tsx: all 7 async history actions recover cleanly after transient RPC/navigation faults', async () => {
    const user = userEvent.setup()
    const route = { hostId: 'h-rt', machineId: 'm-rt', sourceId: 's-rt', engine: 'codex' }
    const mkThread = (id: string, name: string, parentThreadId: string | null = 'root-rt') => ({
      id, name, cwd: '/ws', createdAt: 1, updatedAt: 2, status: { type: 'idle' }, parentThreadId,
    })
    let failList = false
    let failTurns = false
    let failOpen = false
    const api: NativeSourceQueryApi = {
      nativeCapabilities: async () => ({
        ok: true,
        value: { protocolVersion: '0.165.0', runtime: 'fixture', methods: { 'thread/read': 'read', 'thread/list': 'read', 'thread/turns/list': 'read' }, unavailable: {} },
      }),
      nativeCall: async (request) => {
        if (request.method === 'thread/read') {
          const id = String(request.params?.threadId)
          return { ok: true, value: { status: 'accepted', message: '', result: { thread: mkThread(id, `Title ${id}`, id === 'root-rt' ? 'parent-rt' : id === 'parent-rt' ? null : 'root-rt') } } }
        }
        if (request.method === 'thread/list') {
          if (failList) throw new Error('Transient list 503')
          if (!request.params?.cursor) return { ok: true, value: { status: 'accepted', message: '', result: { data: [mkThread('c1', request.params?.archived ? 'Archived C1' : 'Active C1')], nextCursor: 'p2' } } }
          return { ok: true, value: { status: 'accepted', message: '', result: { data: [mkThread('c2', 'Active C2')], nextCursor: null } } }
        }
        if (request.method === 'thread/turns/list') {
          if (failTurns) throw new Error('Transient turns 503')
          return { ok: true, value: { status: 'accepted', message: '', result: { data: [{ id: 'turn-1', status: 'completed' }], nextCursor: null } } }
        }
        return { ok: true, value: { status: 'accepted', message: '', result: { data: [] } } }
      },
    }
    const controller = new NativeThreadHistory(route, api, () => true)
    onTestFinished(() => controller.dispose())
    const open = vi.fn(async (_target: NativeHistoryTarget) => { if (failOpen) throw new Error('Transient navigation error') })
    const origin: NativeHistoryTarget = { hostId: 'h-rt', sessionId: 'hhpi:m-rt:s-rt:codex:origin-rt' }

    render(<RemoteNativeHistoryPanel controller={controller} threadId="root-rt" open={open} origin={origin} language="en" active={true} />)
    expect(await screen.findByText('Active C1')).toBeVisible()

    // 1) More tasks: transient fault preserves Active C1 & More tasks -> retry appends Active C2
    failList = true
    await user.click(screen.getByRole('button', { name: 'More tasks' }))
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.getByText('Active C1')).toBeVisible()
    failList = false
    await user.click(screen.getByRole('button', { name: 'More tasks' }))
    expect(await screen.findByText('Active C2')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()

    // 2) View result: transient turns error -> retry loads result cleanly
    failTurns = true
    await user.click(screen.getByRole('button', { name: 'View result: Active C1' }))
    expect(await screen.findByRole('alert')).toBeVisible()
    failTurns = false
    await user.click(screen.getByRole('button', { name: 'View result: Active C1' }))
    expect(await screen.findByText(/Latest result: Completed/)).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Close result' }))
    expect(screen.queryByText(/Latest result: Completed/)).toBeNull()

    // 3) Open task: transient open error -> retry succeeds & records origin
    failOpen = true
    await user.click(screen.getByRole('button', { name: 'Open task: Active C1' }))
    expect(await screen.findByRole('alert')).toBeVisible()
    failOpen = false
    await user.click(screen.getByRole('button', { name: 'Open task: Active C1' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())

    // 4) Parent task: transient open error -> retry succeeds
    failOpen = true
    await user.click(screen.getByRole('button', { name: 'Parent task' }))
    expect(await screen.findByRole('alert')).toBeVisible()
    failOpen = false
    await user.click(screen.getByRole('button', { name: 'Parent task' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())

    // 5) Return to conversation: transient open error -> retry succeeds
    failOpen = true
    await user.click(screen.getByRole('button', { name: 'Return to conversation' }))
    expect(await screen.findByRole('alert')).toBeVisible()
    failOpen = false
    await user.click(screen.getByRole('button', { name: 'Return to conversation' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())

    // 6) Archived tasks checkbox: transient list error -> retry loads archived
    failList = true
    await user.click(screen.getByLabelText('Archived tasks'))
    expect(await screen.findByRole('alert')).toBeVisible()
    failList = false
    await user.click(screen.getByRole('button', { name: 'Refresh tasks' }))
    expect(await screen.findByText('Archived C1')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
