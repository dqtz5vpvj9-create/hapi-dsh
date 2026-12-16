import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { SourceControls, type InputProps } from '../../src/client/composer-picker/index.tsx'
import { modelLabel, validPickerAction, type PickerData, type PickerPending } from '../../src/client/composer-picker/data.ts'
import { DirectSourceControls } from '../../src/client/remote-codex-controls.tsx'
import { NativeActionOwner } from '../../src/client/remote-native-actions.ts'
import { memoryOperations } from '../fixtures/operation-transactions.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => (await import('../fixtures/native-task-primitives.tsx')).nativeTaskPrimitives)

// Only the unavailable jsdom browser APIs/layout are fixtures. The production
// controls, retained subtree, focus, state and source callbacks run unchanged.
const restore: Array<() => void> = []
afterEach(() => { cleanup(); vi.restoreAllMocks(); for (const stop of restore.splice(0).reverse()) stop() })
function nativeBrowser(anchor = true) {
  const open = new Set<HTMLElement>(), proto = HTMLElement.prototype
  for (const name of ['popover', 'showPopover', 'hidePopover'] as const) {
    const before = Object.getOwnPropertyDescriptor(proto, name)
    Object.defineProperty(proto, name, { configurable: true, value: name === 'popover' ? null : function (this: HTMLElement) {
      const showing = name === 'showPopover'
      if (showing) for (const other of open) if (other !== this) other.hidePopover()
      if (showing) open.add(this); else open.delete(this)
      // jsdom's UA stylesheet hides [popover] but cannot render its top layer.
      this.style.display = showing ? 'block' : 'none'
      const event = new Event('toggle'); Object.defineProperty(event, 'newState', { value: showing ? 'open' : 'closed' })
      this.dispatchEvent(event)
    } })
    restore.push(() => { if (before) Object.defineProperty(proto, name, before); else Reflect.deleteProperty(proto, name) })
  }
  const matches = Element.prototype.matches
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector) { return selector === ':popover-open' ? open.has(this as HTMLElement) : matches.call(this, selector) })
  vi.stubGlobal('CSS', { supports: () => anchor })
  expect(CSS.supports('anchor-name', '--a')).toBe(anchor)
}
function bounds() {
  return vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return new DOMRect(40, this.matches('.hapi-pane') ? 50 : 740, 700, this.matches('.hapi-pane') ? 760 : 44)
  })
}
const data: PickerData = {
  model: 'first', models: [{ value: 'first', label: 'First' }, { value: 'second', label: 'Second' }],
  effort: 'medium', efforts: [{ value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }],
  permission: ':read-only', permissions: [':read-only', ':workspace'], serviceTier: null, fast: false,
  editable: { model: true, effort: true, permission: true, fast: true }, warnings: [], fastAvailable: true, readOnly: false,
}
function seat(id: string, apply = vi.fn(async () => true)) {
  let state = { focused: true, visible: true }; const listeners = new Set<() => void>()
  const pane = { paneId: id, state: { getSnapshot: () => state, subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) } } }
  const ctx = { get: (key: string) => key === 'hapiWorkspacePane' ? pane : undefined,
    locale: { getSnapshot: () => ({ active: 'en' }), subscribe: () => () => {} } } as unknown as Context
  const props = { sessionId: id, sessionBinding: { session: { metadata: { getSnapshot: () => ({ capabilities: {} }) } } }, useInput: () => false, useSession: () => false, renderSlot: () => null } as unknown as InputProps
  return { apply, hide: () => { state = { ...state, visible: false }; for (const listener of listeners) listener() },
    ui: <section className="hapi-pane" aria-label={id}><textarea aria-label={`${id} draft`} defaultValue={`Unsent ${id}`}/>
      <SourceControls ctx={ctx} props={props} initial={{ model: 'First', effort: 'medium', permission: ':read-only', serviceTier: null }}
        permissionCapable data={data} loading={false} busy={false} pending={null} error={null} sourceLocked={false}
        refresh={async () => {}} apply={apply} actionsContent={<input aria-label={`${id} parked draft`} defaultValue="Keep attachment note"/>}/>
    </section> }
}

test('native popover dismisses, reopens and returns Escape focus without measuring normal anchor scrolling', async () => {
  nativeBrowser(); const geometry = bounds(), f = seat('A'), user = userEvent.setup(); render(f.ui)
  const trigger = screen.getByRole('button', { name: 'First' })
  await user.click(trigger)
  const panel = screen.getByRole('dialog', { name: 'Choose model' })
  expect(panel).toHaveAttribute('popover', 'auto'); expect(panel).toHaveAttribute('data-picker-positioning', 'anchor')
  expect(screen.getByRole('radio', { name: 'First' })).toHaveFocus()
  const measured = geometry.mock.calls.length
  fireEvent.scroll(window); fireEvent.resize(window)
  expect(geometry.mock.calls.length).toBe(measured)
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('dialog', { name: 'Choose model' })).not.toBeInTheDocument(); expect(trigger).toHaveFocus()
  await user.click(trigger)
  act(() => { screen.getByRole('dialog', { name: 'Choose model' }).hidePopover() })
  expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await user.click(trigger)
  expect(screen.getByRole('dialog', { name: 'Choose model' })).toBeVisible()
  await user.click(trigger)
  expect(screen.queryByRole('dialog', { name: 'Choose model' })).not.toBeInTheDocument()
})

test('changing Pane closes its old popover, keeps both drafts and sends a selection only to its owner', async () => {
  nativeBrowser(); bounds(); const a = seat('A'), b = seat('B'), user = userEvent.setup(); render(<>{a.ui}{b.ui}</>)
  const panes = { a: within(screen.getByRole('region', { name: 'A' })), b: within(screen.getByRole('region', { name: 'B' })) }
  const draftA = panes.a.getByRole('textbox', { name: 'A draft' }), draftB = panes.b.getByRole('textbox', { name: 'B draft' })
  await user.click(panes.a.getByRole('button', { name: 'More input controls' }))
  const parked = screen.getByRole('textbox', { name: 'A parked draft' })
  expect(parked).toBeVisible()
  await user.type(parked, ' unsaved')
  await user.keyboard('{Escape}')
  expect(panes.a.getByRole('button', { name: 'More input controls' })).toHaveAttribute('aria-expanded', 'false')
  await user.click(panes.a.getByRole('button', { name: 'More input controls' }))
  expect(screen.getByRole('textbox', { name: 'A parked draft' })).toBe(parked); expect(parked).toHaveValue('Keep attachment note unsaved')
  await user.click(panes.b.getByRole('button', { name: 'First' }))
  expect(panes.a.getByRole('button', { name: 'More input controls' })).toHaveAttribute('aria-expanded', 'false')
  expect(screen.getByRole('dialog', { name: 'Choose model' })).toHaveAttribute('data-picker-session', 'B')
  await user.click(screen.getByRole('radio', { name: 'Second' }))
  expect(b.apply).toHaveBeenCalledExactlyOnceWith({ kind: 'model', value: 'second' }); expect(a.apply).not.toHaveBeenCalled()
  expect(draftA).toHaveValue('Unsent A'); expect(draftB).toHaveValue('Unsent B')
  await user.click(panes.b.getByRole('button', { name: /Session permissions/ }))
  act(b.hide)
  expect(screen.queryByRole('dialog', { name: 'Permissions' })).not.toBeInTheDocument()
})

test('native popover keeps measured placement in a reduced visual viewport and preserves permission/Fast semantics', async () => {
  nativeBrowser(); bounds()
  vi.stubGlobal('visualViewport', Object.assign(new EventTarget(), { width: 600, height: 400, offsetLeft: 0, offsetTop: 0 }))
  const f = seat('A'), user = userEvent.setup(); render(f.ui)
  await user.click(screen.getByRole('button', { name: /Session permissions/ }))
  const panel = screen.getByRole('dialog', { name: 'Permissions' })
  expect(panel).toHaveAttribute('popover', 'auto'); expect(panel).toHaveAttribute('data-picker-positioning', 'geometry')
  await user.click(screen.getByRole('radio', { name: 'Workspace access' }))
  expect(f.apply).toHaveBeenCalledExactlyOnceWith({ kind: 'permission', value: ':workspace' })
  await user.keyboard('{Escape}'); await user.click(screen.getByRole('button', { name: /Reasoning effort/ }))
  expect(screen.getByRole('dialog', { name: 'Reasoning effort' })).toBeVisible()
  await user.click(screen.getByRole('switch', { name: 'Fast mode' }))
  expect(f.apply).toHaveBeenLastCalledWith({ kind: 'fast', value: true })
})

test('interleaved popovers in the same Pane release only their own anchors', async () => {
  nativeBrowser(); bounds(); const a = seat('A'), b = seat('B')
  const view = render(<section className="hapi-pane">{a.ui.props.children}{b.ui.props.children}</section>)
  const triggers = screen.getAllByRole('button', { name: 'First' }), pane = view.container.firstElementChild as HTMLElement
  pane.style.setProperty('anchor-name', '--existing-host-anchor')
  fireEvent.click(triggers[0]!)
  expect(triggers[0]!).toHaveAttribute('aria-expanded', 'true')
  // Unlike user-event, this preserves focus so native auto-dismiss and React's
  // lifecycle release A after B has already contributed its Pane anchor.
  fireEvent.click(triggers[1]!)
  expect(triggers[1]!).toHaveAttribute('aria-expanded', 'true')
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(pane.style.getPropertyValue('anchor-name')).toBe('--existing-host-anchor')
  expect(triggers[0]!.style.getPropertyValue('anchor-name')).toBe('')
  expect(triggers[1]!.style.getPropertyValue('anchor-name')).toBe('')
})

test('browsers without native popover keep outside dismissal, Escape return and the original draft', async () => {
  bounds(); const f = seat('A'), user = userEvent.setup(); render(f.ui)
  const trigger = screen.getByRole('button', { name: 'First' }), draft = screen.getByRole('textbox', { name: 'A draft' })
  await user.click(trigger)
  expect(screen.getByRole('dialog', { name: 'Choose model' })).not.toHaveAttribute('popover')
  await user.click(draft); expect(screen.queryByRole('dialog', { name: 'Choose model' })).not.toBeInTheDocument()
  await user.click(trigger); await user.keyboard('{Escape}')
  expect(trigger).toHaveFocus(); expect(draft).toHaveValue('Unsent A')
})

test('an open picker does not poll or steal focus on refresh; pending changes reconcile', () => {
  vi.useFakeTimers()
  try {
    bounds()
    const refresh = vi.fn(async () => {}), ctx = { get: () => undefined, locale: { getSnapshot: () => ({ active: 'en' }), subscribe: () => () => {} } } as unknown as Context
    const props = { sessionId: 'A', sessionBinding: { session: { metadata: { getSnapshot: () => ({ capabilities: {} }) } } }, useInput: () => false, useSession: () => false, renderSlot: () => null } as unknown as InputProps
    const make = (value: PickerData, loading: boolean, pending: PickerPending | null) => <SourceControls ctx={ctx} props={props}
      initial={{ model: 'first', effort: null, permission: null, serviceTier: null }} permissionCapable data={value}
      loading={loading} busy={false} pending={pending} error={null} sourceLocked={false} refresh={refresh} apply={async () => true}/>
    const view = render(make(data, false, null))
    fireEvent.click(screen.getByRole('button', { name: 'First' }))
    const second = screen.getByRole('radio', { name: 'Second' }); second.focus()
    const calls = refresh.mock.calls.length
    view.rerender(make({ ...data }, true, null))
    expect(second).toHaveFocus()
    act(() => vi.advanceTimersByTime(9000)); expect(refresh).toHaveBeenCalledTimes(calls)
    view.rerender(make(data, false, { operationId: 'pending', change: { kind: 'model', value: 'second' } }))
    act(() => vi.advanceTimersByTime(3000)); expect(refresh).toHaveBeenCalledTimes(calls + 1)
  } finally { vi.useRealTimers() }
})

test('the internal host-settings placeholder never becomes a model caption', () => {
  expect(modelLabel('host-settings', [{ value: 'host-settings', label: 'host-settings' }])).toBeNull()
  expect(modelLabel('actual', [{ value: 'actual', label: 'host-settings' }])).toBeNull()
})

test('model popover exposes effort pills and Fast while retaining the standalone effort picker', async () => {
  bounds(); const f = seat('A'), user = userEvent.setup(); render(f.ui)
  await user.click(screen.getByRole('button', { name: 'First' }))
  let panel = screen.getByRole('dialog', { name: 'Choose model' })
  expect(panel).toBeVisible()
  await user.click(within(panel).getByRole('button', { name: 'High' }))
  expect(f.apply).toHaveBeenLastCalledWith({ kind: 'effort', value: 'high' })
  expect(panel).toBeVisible()
  await user.click(within(panel).getByRole('switch', { name: 'Fast mode' }))
  expect(f.apply).toHaveBeenLastCalledWith({ kind: 'fast', value: true })
  await user.keyboard('{Escape}')
  await user.click(screen.getByRole('button', { name: /Reasoning effort/ }))
  panel = screen.getByRole('dialog', { name: 'Reasoning effort' })
  expect(panel).toBeVisible()
  await user.click(within(panel).getByRole('button', { name: 'High' }))
  expect(f.apply).toHaveBeenLastCalledWith({ kind: 'effort', value: 'high' })
  expect(within(panel).getByRole('slider')).toBeEnabled()
  expect(within(panel).getByRole('switch', { name: 'Fast mode' })).toBeEnabled()
})

test('Plan dispatch accepts only advertised collaboration values', () => {
  expect(validPickerAction(data, { kind: 'collaboration', value: 'plan' })).toBe(false)
  const editable = { ...data, editable: { ...data.editable, collaboration: true } }
  expect(validPickerAction(editable, { kind: 'collaboration', value: 'plan' })).toBe(true)
  expect(validPickerAction(editable, { kind: 'collaboration', value: 'default' })).toBe(true)
  expect(validPickerAction(editable, { kind: 'collaboration', value: 'unknown' } as never)).toBe(false)
})

test.each(['antigravity', 'claude', 'future-acp'])('%s host-settings resolves its model and effort, and pending changes retain the correct target', async engine => {
  const ctx = { get: () => undefined, locale: { getSnapshot: () => ({ active: 'zh' }), subscribe: () => () => {} } } as unknown as Context
  const metadata = { id: 'A', sourceId: 'source', nativeId: 'thread', engine, capabilities: {}, status: 'idle',
    agent: engine === 'future-acp' ? undefined : { provider: engine, model: engine === 'claude' ? 'published-model' : 'host-settings', reasoningEffort: 'medium' } }
  const directory = { capabilities: async () => ({ methods: { 'session/models': 'read' } }) }
  let write = Promise.withResolvers<{ phase: string }>()
  const emptyActions: unknown[] = []
  const submit = vi.fn(async (_request: unknown) => {
    await write.promise
    return { ok: true, value: { status: 'accepted' } }
  })
  const session = { sourceDirectory: () => directory, metadata: { getSnapshot: () => metadata, subscribe: () => () => {} },
    nativeActions: { abandon: async () => {}, view: () => ({ getSnapshot: () => emptyActions, subscribe: () => () => {} }) } }
  const props = { sessionId: 'A', sessionBinding: { session }, useInput: () => false, useSession: () => false, renderSlot: () => null } as unknown as InputProps
  const current = { provider: engine, model: 'host-settings' }
  const api = { nativeCall: vi.fn(async (request: { method: string }) => request.method === 'session/selectModel' ? submit(request) : ({ ok: true, value: { status: 'accepted', result: {
    current: { ...current }, routable: true,
    groups: [{ id: engine, models: [{ id: 'real-model', name: 'Gemini 4 Carbon', reasoning: {
      defaultEffort: 'medium', efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }],
    } }, { id: 'other-model', name: 'Other model', reasoning: { defaultEffort: 'high', efforts: [{ id: 'high' }] } }] }], failures: [],
  } } })) }
  render(<DirectSourceControls ctx={ctx} props={props} api={api as never}/>)
  if (engine === 'claude') {
    expect(screen.getByRole('button', { name: 'published-model' })).toBeVisible()
    expect(screen.getByRole('button', { name: '推理强度 · 中' })).toBeVisible()
  }
  expect(await screen.findByRole('button', { name: 'Gemini 4 Carbon' })).toHaveAttribute('title', 'Gemini 4 Carbon')
  expect(api.nativeCall).toHaveBeenCalledTimes(1)
  expect(api.nativeCall).toHaveBeenCalledWith({ sourceId: 'source', method: 'session/models', params: { sessionId: 'thread' } })
  expect(screen.getByRole('button', { name: '推理强度 · 中' })).toBeVisible()
  expect(document.body).not.toHaveTextContent('host-settings')
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'Gemini 4 Carbon' }))
  const panel = screen.getByRole('dialog', { name: '选择模型' })
  expect(panel).toBeVisible()
  await user.click(within(panel).getByRole('button', { name: '高' }))
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({
    method: 'session/selectModel', params: { sessionId: 'thread', provider: engine, model: 'real-model', reasoningEffort: 'high' },
  }))
  expect(within(panel).getByText('推理强度: 高')).toBeVisible()
  expect(within(panel).getByRole('button', { name: '低' })).toBeDisabled()
  await act(async () => { write.resolve({ phase: 'accepted' }); await write.promise })
  write = Promise.withResolvers<{ phase: string }>()
  await user.click(within(panel).getByRole('radio', { name: 'Other model' }))
  expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
    params: { sessionId: 'thread', provider: engine, model: 'other-model', reasoningEffort: 'high' },
  }))
  expect(within(panel).getByText('模型: Other model')).toBeVisible()
  current.model = 'other-model'
  await user.keyboard('{Escape}')
  await user.click(screen.getByRole('button', { name: 'Gemini 4 Carbon' }))
  await screen.findByRole('button', { name: 'Other model' })
  expect(screen.getByText('模型: Other model')).toBeVisible()
  expect(screen.queryByText('推理强度: 高')).not.toBeInTheDocument()
  await act(async () => { write.resolve({ phase: 'accepted' }); await write.promise })
  expect(document.body).not.toHaveTextContent('host-settings')
})

test('a source without model metadata or catalog capability keeps its model picker hidden', async () => {
  const ctx = { get: () => undefined } as unknown as Context
  const metadata = { id: 'A' }, directory = { capabilities: vi.fn(async () => ({ methods: {} })) }
  const session = { metadata: { getSnapshot: () => metadata, subscribe: () => () => {} }, nativeActions: {}, sourceDirectory: () => directory }
  const props = { sessionId: 'A', sessionBinding: { session } } as unknown as InputProps
  const api = { nativeCall: vi.fn() }
  await act(async () => { render(<DirectSourceControls ctx={ctx} props={props} api={api as never}/>) })
  expect(directory.capabilities).toHaveBeenCalledOnce()
  expect(screen.queryByRole('button')).toBeNull()
  expect(api.nativeCall).not.toHaveBeenCalled()
})

test('read-only source metadata locks the model trigger while its capability read is pending', () => {
  const ctx = { get: () => undefined, locale: { getSnapshot: () => ({ active: 'en' }), subscribe: () => () => {} } } as unknown as Context
  const session = { metadata: { getSnapshot: () => metadata, subscribe: () => () => {} }, nativeActions: {
    view: () => ({ getSnapshot: () => records, subscribe: () => () => {} }), abandon: async () => {},
  }, sourceDirectory: () => ({ capabilities: () => new Promise(() => {}) }) }
  const records: unknown[] = []
  const metadata = { id: 'A', readOnly: true, engine: 'acp', sourceId: 'source', agent: { provider: 'acp', model: 'A long model name' } }
  const props = { sessionId: 'A', sessionBinding: { session }, useInput: () => false, useSession: () => false, renderSlot: () => null } as unknown as InputProps
  render(<DirectSourceControls ctx={ctx} props={props} api={{ nativeCall: () => new Promise(() => {}) } as never}/>)
  const model = screen.getByRole('button', { name: 'A long model name' })
  expect(model).toBeDisabled()
  expect(model).toHaveAttribute('title', 'A long model name')
})

test('ACP picker refresh preserves confirming/prepared settings records and enables permissions when advertised', async () => {
  const ctx = { get: () => undefined, locale: { getSnapshot: () => ({ active: 'en' }), subscribe: () => () => {} } } as unknown as Context
  const metadata = {
    id: 'hhpi:machine:source:antigravity:thread-perm',
    machineId: 'machine', sourceId: 'source', engine: 'antigravity', nativeId: 'thread-perm',
    title: 'ACP permissions', cwd: '/workspace', status: 'idle', updatedAt: 1, activeTurnId: null, pendingRequests: [],
    capabilities: { send: true, steer: true, cancel: true, approve: true, files: true },
    agent: { provider: 'antigravity', model: 'real-model' },
  }
  const abandon = vi.fn(async () => {})
  const submit = vi.fn(async () => ({ phase: 'accepted', intent: 'settings', kind: 'settings', request: { operationId: 'op-perm' } }))
  const confirmingRecord = { intent: 'settings', phase: 'confirming', kind: 'settings' }
  const actionRecords = [confirmingRecord]
  const directory = {
    capabilities: vi.fn(async () => ({
      methods: { 'session/models': 'read', 'permissionProfile/list': 'read', 'thread/settings/update': 'write', 'thread/read': 'read' },
      unavailable: {},
    })),
    list: vi.fn(async (method: string) => method === 'permissionProfile/list'
      ? [{ id: 'read-only', allowed: true }, { id: 'workspace-write', allowed: true }, { id: 'danger-full-access', allowed: true }]
      : []),
  }
  const session = {
    sourceDirectory: () => directory,
    metadata: { getSnapshot: () => metadata, subscribe: () => () => {} },
    nativeActions: {
      abandon,
      submit,
      get: (_id: string, intent: string) => intent === 'settings' ? confirmingRecord : undefined,
      view: () => ({ getSnapshot: () => actionRecords, subscribe: () => () => {} }),
    },
  }
  const props = { sessionId: metadata.id, sessionBinding: { session }, useInput: () => false, useSession: () => false, renderSlot: () => null } as unknown as InputProps
  const api = {
    nativeCall: vi.fn(async (request: { method: string }) => {
      if (request.method === 'session/models') {
        return {
          ok: true,
          value: {
            status: 'accepted',
            result: {
              current: { provider: 'antigravity', model: 'real-model' },
              routable: true,
              groups: [{ id: 'antigravity', models: [{ id: 'real-model', name: 'Gemini 4' }] }],
              failures: [],
            },
          },
        }
      }
      if (request.method === 'thread/read') {
        return {
          ok: true,
          value: {
            status: 'accepted',
            result: { thread: { id: 'thread-perm', threadSettings: { activePermissionProfile: { id: 'workspace-write' } } } },
          },
        }
      }
      return { ok: true, value: { status: 'accepted', result: {} } }
    }),
  }
  render(<DirectSourceControls ctx={ctx} props={props} api={api as never}/>)
  const permBtn = await screen.findByRole('button', { name: /Session permissions · Workspace access/ })
  expect(permBtn).toBeEnabled()
  expect(abandon).not.toHaveBeenCalled()
  const user = userEvent.setup()
  await user.click(permBtn)
  expect(screen.getByRole('dialog', { name: 'Permissions' })).toBeVisible()
  await user.click(screen.getByRole('radio', { name: 'Full access' }))
  await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({
    sessionId: metadata.id,
    intent: 'settings',
    kind: 'settings',
    request: expect.objectContaining({
      method: 'thread/settings/update',
      params: { threadId: 'thread-perm', permissions: 'danger-full-access' },
    }),
  })))
})

test('real NativeActionOwner confirming settings write survives AcpControls model picker refresh and remains recoverable', async () => {
  const ctx = { get: () => undefined, locale: { getSnapshot: () => ({ active: 'en' }), subscribe: () => () => {} } } as unknown as Context
  const metadata = {
    id: 'hhpi:machine:source:antigravity:thread-live-confirm',
    machineId: 'machine', sourceId: 'source', engine: 'antigravity', nativeId: 'thread-live-confirm',
    title: 'ACP confirming settings', cwd: '/workspace', status: 'idle', updatedAt: 1, activeTurnId: null, pendingRequests: [],
    capabilities: { send: true, steer: true, cancel: true, approve: true, files: true },
    agent: { provider: 'antigravity', model: 'real-model' },
  }
  const receiptCalls: Array<{ operationId?: string; method: string }> = []
  const actions = new NativeActionOwner({
    async call() { return { status: 'indeterminate', message: 'Network lost during settings update' } },
    async receipt(request) {
      receiptCalls.push({ operationId: request.operationId, method: request.method })
      return { status: 'accepted', message: 'Recovered original settings write' }
    },
  }, { createLedger: memoryOperations })
  actions.setStorage({ storage: localStorage, scope: `acp-confirm-${crypto.randomUUID()}` })
  const original = await actions.submit({
    sessionId: metadata.id,
    intent: 'settings',
    kind: 'settings',
    newAttempt: true,
    request: {
      sourceId: 'source',
      method: 'thread/settings/update',
      params: { threadId: 'thread-live-confirm', collaborationMode: { mode: 'plan' } },
    },
  })
  expect(original.phase).toBe('confirming')

  const directory = {
    capabilities: vi.fn(async () => ({ methods: { 'session/models': 'read' }, unavailable: {} })),
  }
  const session = {
    sourceDirectory: () => directory,
    metadata: { getSnapshot: () => metadata, subscribe: () => () => {} },
    nativeActions: actions,
  }
  const props = { sessionId: metadata.id, sessionBinding: { session }, useInput: () => false, useSession: () => false, renderSlot: () => null } as unknown as InputProps
  const api = {
    nativeCall: vi.fn(async () => ({
      ok: true,
      value: {
        status: 'accepted',
        result: {
          current: { provider: 'antigravity', model: 'real-model' },
          routable: true,
          groups: [{ id: 'antigravity', models: [{ id: 'real-model', name: 'Gemini 4' }] }],
          failures: [],
        },
      },
    })),
  }
  try {
    render(<DirectSourceControls ctx={ctx} props={props} api={api as never}/>)
    const modelBtn = await screen.findByRole('button', { name: 'Gemini 4' })
    // Open the picker to trigger a second refresh via SourceControls.
    await userEvent.setup().click(modelBtn)
    await waitFor(() => expect(api.nativeCall.mock.calls.length).toBeGreaterThanOrEqual(2))
    // The real confirming settings record must still be intact in NativeActionOwner.
    const retained = actions.get(metadata.id, 'settings')
    expect(retained?.phase).toBe('confirming')
    expect(retained?.request.operationId).toBe(original.request.operationId)
    // Recovery handle must still resolve the original operation.
    const recovered = await actions.recover(metadata.id, 'settings')
    expect(recovered?.phase).toBe('accepted')
    expect(receiptCalls).toEqual([{ operationId: original.request.operationId, method: 'thread/settings/update' }])
  } finally {
    actions.dispose()
  }
})
