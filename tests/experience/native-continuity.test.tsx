/** Production RemoteSourceControls + NativeContinuity UI with synthetic nativeContinuity RPC fixtures. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import type { Context } from '@deepseek-ai/cordis'
import type { ReactNode } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { sourceSessionId, type SourceSession } from '../../src/remote/protocol.ts'
import type {
  ContinuityOptionsResponse,
  NativeContinuityApi,
} from '../../src/workspace/native-continuity-api.ts'
import type {
  ContinuityStatusResponse,
  HandoffLinkView,
  NativeSessionRef,
  RecoveryPlanView,
} from '../../src/workspace/native-continuity-types.ts'
import { SourceControlRow } from '../../src/client/composer-picker/presentation.tsx'
import { installRemoteSourceControls } from '../../src/client/remote-controls.tsx'
import { WorkspacePaneProvider } from '../../src/client/surface/pane-context.tsx'
import type { WorkspacePaneNavigation } from '../../src/client/pane-navigation.ts'
import type { RemoteSourceSession } from '../../src/client/remote-sessions.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const base = (await import('../fixtures/native-task-primitives.tsx')).nativeTaskPrimitives
  return {
    ...base,
    Modal: ({ open, title, children, footer }: { open: boolean; title: string; children?: ReactNode; footer?: ReactNode }) =>
      open ? <div role="dialog" aria-modal="true" aria-label={title}>{children}{footer}</div> : null,
  }
})

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const stop of cleanups.splice(0)) stop()
})

const SCOPE = { accountId: 'owner-scope', origin: 'https://native-continuity.local' }

function makeSession(nativeId: string, overrides?: Partial<SourceSession>): { metadata: SourceSession; ref: NativeSessionRef } {
  const identity = { machineId: 'workstation-1', sourceId: 'agy-main', engine: 'antigravity', nativeId }
  const id = sourceSessionId(identity)
  const metadata: SourceSession = {
    id,
    ...identity,
    title: `Task ${nativeId}`,
    cwd: '/mnt/cache/src/hapi-dsh',
    updatedAt: 1000,
    status: 'idle',
    activeTurnId: null,
    connection: { state: 'online', observedAt: 1000 },
    capabilities: { send: true, steer: true, cancel: true, approve: true, files: true },
    pendingRequests: [],
    agent: { provider: 'google', model: 'gemini-4', inputIssue: 'quota_exhausted' },
    ...overrides,
  }
  return { metadata, ref: { kind: 'hhpi', hostId: 'local', sessionId: id, identity } }
}

const EMPTY_DELIVERIES: readonly never[] = []
function makeFakeSession(metadata: SourceSession): RemoteSourceSession {
  const noopSub = () => () => {}
  const face = { subscribe: noopSub, getSnapshot: () => undefined }
  return {
    sessionId: metadata.id,
    metadata: { subscribe: noopSub, getSnapshot: () => metadata },
    controlStatus: { subscribe: noopSub, getSnapshot: () => null },
    deliveries: { subscribe: noopSub, getSnapshot: () => EMPTY_DELIVERIES },
    projections: { faceOf: () => face },
    getSnapshot: () => ({ removed: false }),
    discardSubmission: () => {},
  } as unknown as RemoteSourceSession
}

function makePane(hostId = 'local', paneId = 'pane-1', visible = true) {
  let state = { focused: true, visible }
  const listeners = new Set<() => void>()
  const openSession = vi.fn()
  const pane = {
    paneId,
    hostId,
    state: {
      getSnapshot: () => state,
      subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } },
    },
    catalog: {
      getSnapshot: () => ({ hostLabel: 'Linux Dev Box' }),
      subscribe: () => () => {},
    },
    openSession,
  } as unknown as WorkspacePaneNavigation
  return {
    pane,
    openSession,
    setVisible: (next: boolean) => {
      state = { ...state, visible: next }
      for (const l of listeners) l()
    },
  }
}

function mountHostControls(api: Partial<NativeContinuityApi>, locale = 'zh-CN') {
  const slots = new Map<string, (props: Record<string, unknown>) => ReactNode>()
  const remote = { nativeContinuity: api }
  const ctx = {
    remote,
    get: (key: string) => key === 'remote' ? remote : undefined,
    locale: { getSnapshot: () => ({ active: locale }), subscribe: () => () => {} },
    sessions: { binding: () => undefined },
    slots: {
      inject: (_name: string, install: () => () => void) => install(),
      register: (spec: { name: string }, entry: (props: Record<string, unknown>) => ReactNode) => {
        slots.set(spec.name, entry)
        return () => { slots.delete(spec.name) }
      },
    },
  } as unknown as Context
  const stop = installRemoteSourceControls(ctx)
  cleanups.push(stop)
  return {
    ctx,
    Dock: slots.get('conversation.input.dock')!,
    Handoff: slots.get('hapi.source.model-actions')!,
    oldMenu: slots.get('hapi.source.composer-navigation'),
  }
}

test('reading continuity through fresh RPC proxies does not refetch on a status render', async () => {
  const { metadata, ref } = makeSession('proxy-1')
  const status = vi.fn(async () => ({
    ok: true as const,
    value: { scope: SCOPE, session: ref, recovery: null, outgoingHandoffs: [], incomingHandoffs: [] },
  }))
  const { ctx, Dock } = mountHostControls({ status })
  // Return a new namespace and method wrapper on access, like the runtime.
  const get = vi.fn(() => ({ get nativeContinuity() { return { status: status.bind(null) } } }))
  Object.assign(ctx, { get })
  const { pane } = makePane()
  const session = makeFakeSession(metadata)
  const element = () => <WorkspacePaneProvider value={pane}>
    <Dock sessionId={metadata.id} sessionBinding={{ session }} />
  </WorkspacePaneProvider>
  const view = render(element())
  await act(async () => {})
  view.rerender(element())
  await act(async () => {})
  expect(status).toHaveBeenCalledTimes(1)
})

test('quota notice opens continuity dialog on demand, schedules and cancels same-session recovery, and never writes on open', async () => {
  const user = userEvent.setup()
  const { metadata, ref } = makeSession('conv-1')
  const resetAt = Date.UTC(2026, 11, 13, 18, 30, 0)

  let currentPlan: RecoveryPlanView | null = null
  const statusFn = vi.fn(async () => ({
    ok: true as const,
    value: { scope: SCOPE, session: ref, recovery: currentPlan, outgoingHandoffs: [], incomingHandoffs: [] } satisfies ContinuityStatusResponse,
  }))
  let available = true
  const optionsFn = vi.fn(async () => ({
    ok: true as const,
    value: {
      session: ref,
      capabilities: { canResumeSameSession: available, canRelay: available, canHandoff: true, canQueryQuota: true },
      currentModel: 'gemini-4',
      currentAccount: 'dev-primary',
      quota: { source: 'account/usage/read' as const, checkedAt: 1000, exhausted: true, resetAt, account: 'dev-primary', model: 'gemini-4', bucketSummary: '1/1 exhausted' },
      targets: [{
        hostId: 'local' as const, sourceId: 'codex-native', machineId: 'workstation-1', engine: 'codex',
        online: true, canCreate: true, supportsModelSelection: true, supportsAccountSelection: false,
        models: [{ id: 'gpt-6.2-sol', label: 'GPT 6.2 Sol', reasoningEfforts: ['medium', 'high'] }],
        accounts: [],
      }],
    } satisfies ContinuityOptionsResponse,
  }))
  const armFn = vi.fn(async (req: Parameters<NativeContinuityApi['arm']>[0]) => {
    currentPlan = {
      id: 'rec-1', scope: SCOPE, source: ref, mode: req.mode, status: 'armed', resumeAt: req.resumeAt,
      baselineCursor: { epoch: 'ep-1', seq: 2, turnCount: 1, userMessageCount: 1, lastUserSeq: 1 },
      baselineCwd: metadata.cwd, target: null, note: req.note ?? null,
      deliverOperationId: 'del-1', createOperationId: null, linkId: null,
      stopReason: null, errorMessage: null, observed: null, createdAt: 1000, updatedAt: 1000, executedAt: null,
    }
    return { ok: true as const, value: { plan: currentPlan, reused: false } }
  })
  const cancelFn = vi.fn(async () => {
    const cancelled = currentPlan ? { ...currentPlan, status: 'cancelled' as const } : null
    currentPlan = null
    return { ok: true as const, value: { cancelled: true, plan: cancelled } }
  })

  const { Dock, Handoff } = mountHostControls({ status: statusFn, options: optionsFn, arm: armFn, cancel: cancelFn })
  const { pane } = makePane()
  const session = makeFakeSession(metadata)

  render(
    <WorkspacePaneProvider value={pane}>
      <Dock sessionId={metadata.id} sessionBinding={{ session }} />
      <Handoff source={{ sessionId: metadata.id }} />
    </WorkspacePaneProvider>,
  )

  // Authorized status loads once; options/arm are NOT called during normal render.
  const resumeBtn = await screen.findByRole('button', { name: '重置后继续' })
  expect(screen.getAllByRole('button', { name: '交接' })).toHaveLength(1)
  expect(screen.getByRole('alert')).toContainElement(screen.getByRole('button', { name: '交接' }))
  expect(statusFn).toHaveBeenCalledTimes(1)
  expect(optionsFn).toHaveBeenCalledTimes(0)
  expect(armFn).toHaveBeenCalledTimes(0)

  // Clicking "重置后继续" opens dialog and loads options (still zero writes!).
  await user.click(resumeBtn)
  const dialog = await screen.findByRole('dialog', { name: '续跑与交接' })
  await waitFor(() => expect(optionsFn).toHaveBeenCalledTimes(1))
  expect(within(dialog).getByText('Linux Dev Box')).toBeInTheDocument()
  expect(within(dialog).getByText('dev-primary')).toBeInTheDocument()
  expect(armFn).toHaveBeenCalledTimes(0)

  const scheduled = within(dialog)
  await user.click(scheduled.getByRole('tab', { name: '定时发送' }))
  const when = '2039-12-12T10:00'
  fireEvent.change(scheduled.getByLabelText(/发送时间/), { target: { value: when } })
  fireEvent.change(scheduled.getByLabelText('消息内容'), { target: { value: '检查构建结果' } })
  expect(armFn).not.toHaveBeenCalled()
  await user.click(scheduled.getByRole('button', { name: '预约发送' }))
  expect(armFn).toHaveBeenCalledWith(expect.objectContaining({ mode: 'scheduled-message', message: '检查构建结果', resumeAt: new Date(when).getTime() }))
  await user.click(await scheduled.findByRole('button', { name: '取消当前预约' }))
  expect(cancelFn).toHaveBeenCalledTimes(1)
  armFn.mockClear(); cancelFn.mockClear()
  await user.click(scheduled.getByRole('tab', { name: '重置后继续' }))

  // Re-read both capabilities on every refresh without latching a temporary loss.
  for (const enabled of [false, true]) {
    available = enabled
    await user.click(within(dialog).getByRole('button', { name: '刷新额度' }))
    expect(within(dialog).getByRole('button', { name: '预约重置后继续' })).toHaveProperty('disabled', !enabled)
    await user.click(within(dialog).getByRole('tab', { name: '交接任务' }))
    expect(within(dialog).getByRole('button', { name: '重置后交接' })).toHaveProperty('disabled', !enabled)
    await user.click(within(dialog).getByRole('tab', { name: '重置后继续' }))
  }
  expect(armFn).not.toHaveBeenCalled()
  // Schedule recovery -> appears in dock strip -> cancel from dock strip.
  await user.click(within(dialog).getByRole('button', { name: '预约重置后继续' }))
  await waitFor(() => expect(armFn).toHaveBeenCalledTimes(1))
  expect(within(dialog).getByRole('button', { name: '取消当前预约' })).toBeEnabled()
  await user.click(within(dialog).getByRole('button', { name: '关闭' }))

  const strip = screen.getByText(/已预约重置后继续/)
  expect(strip).toBeInTheDocument()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '交接' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: '取消预约' }))
  await waitFor(() => expect(cancelFn).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(screen.queryByText(/已预约重置后继续/)).not.toBeInTheDocument())

  // Direct quota action, model, effort and scheduled relay share the same panel.
  await user.click(screen.getByRole('button', { name: '交接' }))
  const panel = within(await screen.findByRole('dialog', { name: '续跑与交接' }))
  expect(panel.getByRole('tab', { name: '交接任务' })).toHaveAttribute('aria-selected', 'true')
  await user.selectOptions(await panel.findByLabelText(/目标模型/), 'gpt-6.2-sol')
  await user.selectOptions(panel.getByLabelText('推理强度'), 'high')
  await user.click(panel.getByRole('button', { name: '重置后交接' }))
  await user.type(panel.getByLabelText(/交接目标/), 'Verify the build')
  await user.click(panel.getByRole('button', { name: '确认重置后交接' }))
  await user.click(panel.getByRole('button', { name: '返回修改' }))
  expect(armFn).toHaveBeenCalledTimes(1)
  await user.click(panel.getByRole('button', { name: '确认重置后交接' }))
  await user.click(panel.getByRole('button', { name: '确认预约接力' }))
  expect(armFn.mock.calls[1]?.[0]).toMatchObject({
    mode: 'relay', resumeAt: resetAt, note: 'Verify the build',
    target: { sourceId: 'codex-native', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
  })
  expect(await screen.findByText(/已预约重置后交接/)).toBeInTheDocument()
  await user.click(panel.getByRole('tab', { name: '重置后继续' }))
  await user.click(panel.getByRole('button', { name: '取消当前预约' }))
  await waitFor(() => expect(screen.queryByText(/已预约重置后交接/)).not.toBeInTheDocument())
})

test('unknown reset disables auto-resume, manual handoff shows confirmation replacing old schedule, never auto-switches account, and deduplicates double clicks', async () => {
  const user = userEvent.setup()
  const { metadata, ref } = makeSession('conv-unknown')
  const { ref: targetRef } = makeSession('conv-target', { sourceId: 'agy-alt' })

  const existingPlan: RecoveryPlanView = {
    id: 'rec-old', scope: SCOPE, source: ref, mode: 'same-session', status: 'armed', resumeAt: Date.UTC(2026, 11, 13, 20, 0, 0),
    baselineCursor: { epoch: 'ep-1', seq: 1, turnCount: 1, userMessageCount: 1, lastUserSeq: 1 },
    baselineCwd: metadata.cwd, target: null, note: null, deliverOperationId: 'del-old', createOperationId: null, linkId: null,
    stopReason: null, errorMessage: null, observed: null, createdAt: 1000, updatedAt: 1000, executedAt: null,
  }
  const activeLink: HandoffLinkView = {
    id: 'link-1', scope: SCOPE, source: ref, target: targetRef, cwd: metadata.cwd,
    targetSpec: { hostId: 'local', sourceId: 'agy-alt', model: 'gemini-4-pro' },
    status: 'active', createOperationId: 'c1', deliverOperationId: 'd1',
    sourceDeliveredCursor: { epoch: 'ep-1', seq: 1, turnCount: 1, userMessageCount: 1, lastUserSeq: 1 },
    targetReturnedCursor: { epoch: 'ep-t', seq: 0, turnCount: 0, userMessageCount: 1, lastUserSeq: 0 },
    returnCount: 0, lastReturnAt: null, pendingReturnDelivery: null, recoveryPlanId: null,
    stopReason: null, errorMessage: null, createdAt: 1000, updatedAt: 1000,
  }

  let plan: RecoveryPlanView | null = existingPlan
  let outgoing: HandoffLinkView[] = []
  const handoffDeferred = Promise.withResolvers<{ ok: true; value: { status: 'delivered'; delivered: true; reused: false; link: HandoffLinkView; stopReason: null; errorMessage: null } }>()

  const statusFn = vi.fn(async () => ({
    ok: true as const,
    value: { scope: SCOPE, session: ref, recovery: plan, outgoingHandoffs: outgoing, incomingHandoffs: [] } satisfies ContinuityStatusResponse,
  }))
  const optionsFn = vi.fn(async () => ({
    ok: true as const,
    value: {
      session: ref,
      capabilities: { canResumeSameSession: true, canRelay: true, canHandoff: true, canQueryQuota: true },
      currentModel: 'gemini-4',
      currentAccount: 'acct-1',
      quota: { source: 'account/usage/read' as const, checkedAt: 1000, exhausted: true, resetAt: null, account: 'acct-1', model: 'gemini-4', bucketSummary: null },
      targets: [{
        hostId: 'local' as const, sourceId: 'agy-alt', machineId: 'workstation-1', engine: 'antigravity',
        online: true, canCreate: true, supportsModelSelection: true, supportsAccountSelection: true,
        models: [{ id: 'gemini-4-pro', label: 'Gemini 4 Pro' }],
        accounts: [{ id: 'acct-1', label: 'Account 1', isDefault: true }, { id: 'acct-2', label: 'Account 2' }],
      }],
    } satisfies ContinuityOptionsResponse,
  }))
  const handoffFn = vi.fn(async (_req: Parameters<NativeContinuityApi['handoff']>[0]) => {
    const res = await handoffDeferred.promise
    plan = null
    outgoing = [activeLink]
    return res
  })
  const cancelFn = vi.fn(async () => {
    plan = null
    return { ok: true as const, value: { cancelled: true, plan: null } }
  })

  const { Dock } = mountHostControls({ status: statusFn, options: optionsFn, handoff: handoffFn, cancel: cancelFn })
  const { pane, openSession } = makePane()
  render(
    <WorkspacePaneProvider value={pane}>
      <Dock sessionId={metadata.id} sessionBinding={{ session: makeFakeSession(metadata) }} />
    </WorkspacePaneProvider>,
  )

  await user.click(await screen.findByRole('button', { name: '查看' }))
  const dialog = await screen.findByRole('dialog', { name: '续跑与交接' })
  await waitFor(() => expect(within(dialog).getByText(/未获取到重置时间/)).toBeInTheDocument())
  expect(within(dialog).getByRole('button', { name: '预约重置后继续' })).toBeDisabled()

  // Switch to manual handoff: account defaults to "" (no auto-switch), relay disabled due to unknown reset.
  await user.click(within(dialog).getByRole('button', { name: '改为手动交接' }))
  const accountSelect = within(dialog).getByLabelText(/指定账号/) as HTMLSelectElement
  expect(accountSelect.value).toBe('')
  expect(within(dialog).getByRole('button', { name: '重置后交接' })).toBeDisabled()

  // Review confirmation discloses filtered history AND replacing old schedule.
  await user.click(within(dialog).getByRole('button', { name: '确认交接' }))
  expect(within(dialog).getByText(/将任务、约束和近期进展交给.*并取消原预约/)).toBeInTheDocument()

  // Rapid double-click must dispatch handoff ONLY ONCE.
  const confirmBtn = within(dialog).getByRole('button', { name: '确认立即交接' })
  await Promise.all([user.click(confirmBtn), user.click(confirmBtn)])
  expect(handoffFn).toHaveBeenCalledTimes(1)
  expect(handoffFn.mock.calls[0]?.[0]).toMatchObject({ target: { hostId: 'local', sourceId: 'agy-alt' } })
  expect(handoffFn.mock.calls[0]?.[0].target.account).toBeUndefined()

  await act(async () => {
    handoffDeferred.resolve({
      ok: true,
      value: { status: 'delivered', delivered: true, reused: false, link: activeLink, stopReason: null, errorMessage: null },
    })
  })
  expect(cancelFn).not.toHaveBeenCalled()

  // Jump to handoff target session navigates cleanly without sending anything.
  await user.click(within(dialog).getByRole('button', { name: '查看接手会话' }))
  expect(openSession).toHaveBeenCalledWith(targetRef.sessionId, { beside: 'horizontal' })
})

test('handoff target session separates navigation back to origin from independent returnProgress', async () => {
  const user = userEvent.setup()
  const { ref: originRef } = makeSession('conv-origin')
  const { metadata: childMeta, ref: childRef } = makeSession('conv-child', { agent: { provider: 'google', model: 'gemini-4' } })

  const link: HandoffLinkView = {
    id: 'link-9', scope: SCOPE, source: originRef, target: childRef, cwd: childMeta.cwd,
    targetSpec: { hostId: 'local', sourceId: 'agy-main' }, status: 'active',
    createOperationId: 'c9', deliverOperationId: 'd9',
    sourceDeliveredCursor: { epoch: 'ep-o', seq: 2, turnCount: 1, userMessageCount: 1, lastUserSeq: 1 },
    targetReturnedCursor: { epoch: 'ep-c', seq: 0, turnCount: 0, userMessageCount: 1, lastUserSeq: 0 },
    returnCount: 0, lastReturnAt: null, pendingReturnDelivery: null, recoveryPlanId: null,
    stopReason: null, errorMessage: null, createdAt: 1000, updatedAt: 1000,
  }
  const returnDeferred = Promise.withResolvers<{ ok: true; value: { status: 'delivered'; delivered: true; reused: false; link: HandoffLinkView; delivery: null; stopReason: null; errorMessage: null } }>()
  const statusFn = vi.fn(async () => ({
    ok: true as const,
    value: { scope: SCOPE, session: childRef, recovery: null, outgoingHandoffs: [], incomingHandoffs: [link] } satisfies ContinuityStatusResponse,
  }))
  const returnFn = vi.fn(async () => returnDeferred.promise)

  const { Dock } = mountHostControls({ status: statusFn, returnProgress: returnFn })
  const { pane, openSession } = makePane()

  render(
    <WorkspacePaneProvider value={pane}>
      <Dock sessionId={childMeta.id} sessionBinding={{ session: makeFakeSession(childMeta) }} />
    </WorkspacePaneProvider>,
  )

  // Clicking "回到原会话" ONLY navigates — zero returnProgress calls!
  const backBtn = await screen.findByRole('button', { name: '回到原会话' })
  await user.click(backBtn)
  expect(openSession).toHaveBeenCalledWith(originRef.sessionId, { beside: 'horizontal' })
  expect(returnFn).toHaveBeenCalledTimes(0)

  // Clicking "将新增进展交回" twice rapidly dispatches returnProgress once.
  const returnBtn = screen.getByRole('button', { name: '将新增进展交回' })
  await Promise.all([user.click(returnBtn), user.click(returnBtn)])
  expect(returnFn).toHaveBeenCalledTimes(1)
  await act(async () => {
    returnDeferred.resolve({ ok: true, value: { status: 'delivered', delivered: true, reused: false, link: { ...link, returnCount: 1 }, delivery: null, stopReason: null, errorMessage: null } })
  })
  await waitFor(() => expect(screen.getByText('已将新增进展交回原会话。')).toBeInTheDocument())
})

test('switching panes cancels in-flight reads, drops stale responses, and upgraded runners regain controls', async () => {
  const { metadata: metaA, ref: refA } = makeSession('conv-a')
  const { metadata: metaB, ref: refB } = makeSession('conv-b')

  // 1. Late response isolation on session switch.
  const deferredA = Promise.withResolvers<{ ok: true; value: ContinuityStatusResponse }>()
  let abortedA = false
  const statusSwitch = vi.fn(async (req: { session: NativeSessionRef }, signal?: AbortSignal) => {
    if (req.session.sessionId === refA.sessionId) {
      signal?.addEventListener('abort', () => { abortedA = true })
      return deferredA.promise
    }
    return { ok: true as const, value: { scope: SCOPE, session: refB, recovery: null, outgoingHandoffs: [], incomingHandoffs: [] } }
  })
  const { Dock: Dock1 } = mountHostControls({ status: statusSwitch })
  const { pane: pane1 } = makePane('host-live')
  const view = render(
    <WorkspacePaneProvider value={pane1}>
      <Dock1 sessionId={metaA.id} sessionBinding={{ session: makeFakeSession(metaA) }} />
    </WorkspacePaneProvider>,
  )
  await waitFor(() => expect(statusSwitch).toHaveBeenCalledTimes(1))

  view.rerender(
    <WorkspacePaneProvider value={pane1}>
      <Dock1 sessionId={metaB.id} sessionBinding={{ session: makeFakeSession(metaB) }} />
    </WorkspacePaneProvider>,
  )
  expect(abortedA).toBe(true)

  // Resolve stale A response with an active recovery plan — must NOT appear on B!
  await act(async () => {
    deferredA.resolve({
      ok: true,
      value: {
        scope: SCOPE,
        session: refA,
        recovery: {
          id: 'rec-stale-a', scope: SCOPE, source: refA, mode: 'same-session', status: 'armed', resumeAt: Date.UTC(2026, 11, 13, 21, 0, 0),
          baselineCursor: { epoch: 'ep', seq: 1, turnCount: 1, userMessageCount: 1, lastUserSeq: 1 },
          baselineCwd: metaA.cwd, target: null, note: null, deliverOperationId: 'd', createOperationId: null, linkId: null,
          stopReason: null, errorMessage: null, observed: null, createdAt: 1, updatedAt: 1, executedAt: null,
        },
        outgoingHandoffs: [],
        incomingHandoffs: [],
      },
    })
  })
  expect(screen.queryByText(/已预约重置后继续/)).not.toBeInTheDocument()
  view.unmount()

  // 2. The same runner can upgrade between session opens.
  let upgraded = false
  const unsupportedStatus = vi.fn(async () => upgraded ? { ok: true, value: { scope: SCOPE, session: refB, recovery: null, outgoingHandoffs: [], incomingHandoffs: [] } } : ({
    ok: false as const,
    error: { code: 'gateway/not-found', message: 'method nativeContinuity/status not found' },
  }))
  const { Dock: Dock2 } = mountHostControls({ status: unsupportedStatus as unknown as NativeContinuityApi['status'] })
  const { pane: oldRunnerPane } = makePane('old-runner-host')

  const view2 = render(
    <WorkspacePaneProvider value={oldRunnerPane}>
      <Dock2 sessionId={metaA.id} sessionBinding={{ session: makeFakeSession(metaA) }} />
    </WorkspacePaneProvider>,
  )
  await waitFor(() => expect(unsupportedStatus).toHaveBeenCalledTimes(1))
  // Existing quota notice remains intact without continuity buttons or raw errors.
  expect(screen.getByText(/上次请求的模型额度已用尽/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '重置后继续' })).not.toBeInTheDocument()
  expect(screen.queryByText(/not found/i)).not.toBeInTheDocument()

  upgraded = true
  view2.rerender(
    <WorkspacePaneProvider value={oldRunnerPane}>
      <Dock2 sessionId={metaB.id} sessionBinding={{ session: makeFakeSession(metaB) }} />
    </WorkspacePaneProvider>,
  )
  await act(async () => { await Promise.resolve() })
  expect(unsupportedStatus).toHaveBeenCalledTimes(2)
  expect(await screen.findByRole('button', { name: '重置后继续' })).toBeEnabled()
})

test('handoff sits next to the model, opens target selection directly and follows quota changes in this pane only', async () => {
  const user = userEvent.setup()
  const { metadata, ref } = makeSession('direct', { agent: { provider: 'google', model: 'gemini-4' } })
  const { pane } = makePane()
  const { pane: other } = makePane('local', 'other')
  const handoff = vi.fn()
  const status = vi.fn(async () => ({ ok: true as const, value: {
    scope: SCOPE, session: ref, recovery: null, outgoingHandoffs: [], incomingHandoffs: [],
  } }))
  const { Dock, Handoff, oldMenu } = mountHostControls({ status, handoff })
  expect(oldMenu).toBeUndefined()
  const draw = (data: SourceSession) => <>
    <WorkspacePaneProvider value={pane}>
      <Dock sessionId={data.id} sessionBinding={{ session: makeFakeSession(data) }} />
      <SourceControlRow summary={{ model: 'Gemini 4 Neon', effort: 'high', permission: null, permissionAvailable: false, serviceTier: null }}
        sessionId={data.id} open={null} panelId="model-panel" pending={false} attention={false} onToggle={() => {}} tr={(_, zh) => zh}
        modelActions={<Handoff source={{ sessionId: data.id }} />} />
    </WorkspacePaneProvider>
    <WorkspacePaneProvider value={other}><Handoff source={{ sessionId: data.id }} /></WorkspacePaneProvider>
  </>
  const view = render(draw(metadata))
  const button = await screen.findByRole('button', { name: '交接' })
  expect(button.previousElementSibling).toHaveAttribute('data-hapi-composer-picker', 'model')
  await user.click(button)
  const dialog = await screen.findByRole('dialog')
  expect(within(dialog).getByRole('tab', { name: '交接任务' })).toHaveAttribute('aria-selected', 'true')
  await user.click(within(dialog).getByRole('button', { name: '关闭' }))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  view.rerender(draw(makeSession('direct').metadata))
  expect(screen.getByRole('alert')).toContainElement(screen.getByRole('button', { name: '交接' }))
  view.rerender(draw(metadata))
  expect(screen.getByRole('button', { name: '交接' }).previousElementSibling).toHaveAttribute('data-hapi-composer-picker', 'model')
  expect(handoff).not.toHaveBeenCalled()
  expect(status).toHaveBeenCalledTimes(1)
})
