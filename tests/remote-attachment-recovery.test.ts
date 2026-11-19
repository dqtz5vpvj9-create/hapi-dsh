import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { installComposerAttachmentRecovery } from '../src/client/composer-attachment-recovery.tsx'
import type { SourceComposerBridge } from '../src/client/source-composer.tsx'

for (const failure of ['open', 'write']) test(`an attachment database ${failure} failure leaves the mounted upload checkpoint usable for the current account`, async () => {
  const dom = new JSDOM('<main></main>')
  const restore: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(globalThis)
  let writes = 0
  const database = { transaction(_store: string, mode: string) {
    if (mode === 'readwrite') { writes++; throw new Error('Quota exceeded') }
    return { objectStore: () => ({ get() {
      const request = { result: null, onsuccess: () => {} }
      queueMicrotask(() => request.onsuccess()); return request
    } }) }
  } }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true,
    indexedDB: { open() {
      if (failure === 'open') throw new Error('Attachment storage denied')
      const request = { result: database, onsuccess: () => {} }
      queueMicrotask(() => request.onsuccess()); return request
    } } })
  const root = createRoot(dom.window.document.querySelector('main')!)
  const identity = new AbortController(), account = { scope: 'scope', signal: identity.signal }
  const actions = { persistDraft() {} }, input = { draft: '', draftRev: 0, phase: 'plain', attachmentIds: ['local-file'], queue: [] }
  const session = { pendingSubmissions: [] }, binding = { eventSource: { getSnapshot: () => ({ entries: [] }) },
    session: { getSnapshot: () => session, projections: { faceOf: () => ({ getSnapshot: () => undefined }) } } }
  const pane = { hostId: 'test-host' }
  type Props = PropsRuntime<'conversation.input.dock'>
  let Seat!: ComponentType<Props>, checkpoint!: () => Promise<void>
  const authority = { list: { subscribe: () => () => {}, getSnapshot: () => 0 },
    captureWorkspaceAccess: () => ({ scope: 'source-account', signal: identity.signal, assertCurrent: () => identity.signal.throwIfAborted() }) }
  const ctx = { get: (name: string) => name === 'hhpiSessions' ? authority : pane, sessions: { binding: () => binding },
    conversation: { input: { for: () => ({ state: { getSnapshot: () => input } }) } },
    locale: { getSnapshot: () => ({ active: 'en' }) }, hapiWorkspaceUi: { updates: { registerCheckpoint: () => () => {} } },
    inject(_names: unknown, fn: (owner: unknown) => () => void) { return { dispose: fn(ctx) } },
    slots: { inject(_name: string, fn: () => void) { return fn() }, register(options: { id: string }, view: ComponentType<Props>) {
      if (options.id === 'hapi.attachment-recovery') Seat = view
      return () => {}
    } },
  }
  const file = new File(['original image'], 'image.png')
  const bridge = { captureFiles: () => [{ id: 'local-file', kind: 'file', file }], registerUploadCheckpoint(owner: unknown, fn: () => Promise<void>) {
    assert.equal(owner, actions); checkpoint = fn; return () => {}
  } }
  const stop = installComposerAttachmentRecovery(ctx as unknown as Context, bridge as unknown as SourceComposerBridge,
    { subscribe: () => () => {}, getSnapshot: () => account })
  try {
    const props = { sessionId: 'hhpi:machine:source:codex:fixture', sessionBinding: binding, inputActions: actions,
      useSession: (select: (value: typeof session) => unknown) => select(session),
      useInput: (select: (value: typeof input) => unknown) => select(input) }
    await act(async () => { root.render(createElement(Seat, props as unknown as Props)) })
    await act(async () => { await checkpoint() })
    if (failure === 'write') assert.ok(writes > 0)
    identity.abort()
    await assert.rejects(checkpoint(), { name: 'AbortError' })
  } finally {
    await act(async () => root.unmount())
    stop(); dom.window.close()
    for (const key of ['window', 'document', 'indexedDB', 'IS_REACT_ACT_ENVIRONMENT']) {
      const descriptor = restore[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})
