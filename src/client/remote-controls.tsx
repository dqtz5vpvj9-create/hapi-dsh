import { userErrorText } from './error-policy.ts'
import { useDebouncedOffline } from './lifecycle-resilience.ts'
import { SourceNativeQuestion } from './remote-native-question.tsx'
import { approvalActionOptions, nativePermissionDescriptions, type ApprovalActionOption } from './native-tool-admission.ts'
import { sourceControlOperationId } from '../shared/source-operation-policy.ts'
/** Additive controls for capabilities owned by the native source engine. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { isSourceSessionId, type SourceApproval, type SourceReceipt } from '../remote/protocol.ts'
import type { RemoteSourceSession } from './remote-sessions.ts'
import type { QueueRecoveryState } from './remote-native-task-state.ts'
import type { SourceDelivery } from './remote-outbox.ts'
import { sourceIsOffline } from '../shared/source-connectivity.ts'
import { sourceReadFailureCode } from './remote-read-recovery.ts'
import { NATIVE_ASYNC_QUESTION } from '../shared/native-async-questions.ts'
import { readableHost } from './locales.ts'
import { useWorkspacePane } from './surface/pane-context.tsx'
import type {} from './composer-picker/slots.ts'
import {
  NATIVE_CONTINUITY_STYLES,
  NativeContinuityDialog,
  NativeContinuityStatusStrip,
  useNativeContinuityStatus,
  type ContinuityTab,
} from './native-continuity.tsx'

function awaitingControlReceipt(error: unknown): boolean {
  const code = sourceReadFailureCode(error)
  if (code === 'OUTCOME_UNKNOWN' || code === 'outcome_unknown' || code === 'TARGET_UNAVAILABLE') return true
  if (code !== 'gateway/internal' || !(error instanceof Error) || !/^client api: hhpi\/(?:operate|receipt) failed: /.test(error.message)) return false
  const http = /HTTP (\d{3})\b/.exec(error.message)
  return http ? [408, 425, 429].includes(Number(http[1])) || Number(http[1]) >= 500 : /fetch|network|connection|socket|offline|timed? ?out/i.test(error.message)
}

const deliveryMessages = new Map<string, readonly [string, string]>([
  ['The source operation may have been dispatched. It will not be retried automatically.', ['Delivery is unconfirmed. You can still send new messages.', '尚未确认上一条消息是否送达，你仍可发送新消息。']],
  ['Waiting to confirm delivery. The saved message will keep the same identity.', ['Checking whether the message was delivered…', '正在确认消息是否送达…']],
  ['Confirming the saved operation.', ['Checking whether the message was delivered…', '正在确认消息是否送达…']],
  ['Waiting for a readable receipt. No new native operation was dispatched.', ['Checking whether the message was delivered…', '正在确认消息是否送达…']],
  ['Saved on this device. Waiting to send.', ['Saved on this device. Waiting to send.', '已保存在本机，等待发送。']],
  ['Sending the saved operation.', ['Sending…', '正在发送…']],
])

function formatDeliveryMessage(delivery: SourceDelivery, zh: boolean): string {
  if (delivery.state === 'accepted' || delivery.state === 'owner-accepted') return zh ? '消息已发送。' : 'Message sent.'
  const message = deliveryMessages.get(delivery.message)
  return message?.[zh ? 1 : 0] ?? userErrorText(delivery.message, zh ? 'zh' : 'en',
    '暂时无法确认消息发送状态。', 'Could not confirm delivery status.')
}

function canRemoveDelivery(delivery: SourceDelivery): boolean {
  return delivery.state === 'rejected' || delivery.state === 'confirming'
}

export function SourceDeliveryStatus({ session, zh }: { session: Pick<RemoteSourceSession, 'deliveries' | 'discardSubmission'> & Partial<Pick<RemoteSourceSession, 'retrySubmission' | 'resendSubmission'>>; zh: boolean }) {
  const all = useSyncExternalStore(session.deliveries.subscribe, session.deliveries.getSnapshot)
  const deliveries = all.filter(delivery => canRemoveDelivery(delivery)
    || delivery.operation.kind !== 'send' && delivery.operation.kind !== 'steer' && delivery.state === 'queued')
  if (!deliveries.length) return null
  return <div className="hhpi-source-deliveries">{deliveries.map(delivery => {
    const recoverableMessage = ['send', 'steer'].includes(delivery.operation.kind) && (delivery.state === 'confirming' || delivery.state === 'rejected')
    const text = delivery.operation.text ?? ''
    const preview = recoverableMessage && text.match(/^.{1,40}/su)?.[0]
    return <p key={delivery.operation.operationId} role={delivery.state === 'rejected' ? 'alert' : 'status'} data-hhpi-delivery={delivery.state} data-hhpi-delivery-id={delivery.operation.operationId} tabIndex={-1}>
      {formatDeliveryMessage(delivery, zh)}{preview && ` 「${preview}${preview.length < text.length ? '…' : ''}」`}
      {delivery.operation.kind !== 'send' && delivery.state === 'queued' && session.retrySubmission && <Button size="sm" variant="ghost" onClick={() => { session.retrySubmission?.(delivery.operation.operationId) }}>{zh ? '继续发送' : 'Continue sending'}</Button>}
      {delivery.operation.kind !== 'send' && delivery.state === 'queued' && <Button size="sm" variant="ghost" onClick={() => { session.discardSubmission(delivery.operation.operationId) }}>{zh ? '取消待发请求' : 'Cancel pending request'}</Button>}
      {recoverableMessage && session.resendSubmission
        && <Button size="sm" variant="outline" onClick={() => { void session.resendSubmission?.(delivery.operation.operationId) }}>{zh ? '重新发送' : 'Resend'}</Button>}
      {canRemoveDelivery(delivery) && <Button size="sm" variant="ghost" onClick={() => { session.discardSubmission(delivery.operation.operationId) }}>{zh ? '移除' : 'Remove'}</Button>}
    </p>
  })}</div>
}

interface ApprovalProps {
  session: Pick<RemoteSourceSession, 'sessionId' | 'operate'> & { metadata?: { getSnapshot(): { pendingRequests: readonly SourceApproval[] } } }
  request: SourceApproval
  zh: boolean
  disabled?: boolean
}
export function SourceApprovalControl(props: ApprovalProps) {
  // The official user-questions composer owns nonblocking native questions.
  if (props.request.method === NATIVE_ASYNC_QUESTION) return null
  if (['item/tool/requestUserInput', 'item/permissions/requestApproval', 'mcpServer/elicitation/request', 'item/tool/call'].includes(props.request.method)) return <SourceNativeQuestion key={JSON.stringify([props.session.sessionId, props.request.id])} {...props}/>
  return <SourceApprovalButtons key={JSON.stringify([props.session.sessionId, props.request.id])} {...props}/>
}
function SourceApprovalButtons({ session, request, zh, disabled = false }: ApprovalProps) {
  const [receipt, setReceipt] = useState<SourceReceipt | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const disabledNow = useRef(disabled)
  disabledNow.current = disabled
  const chosen = useRef<ApprovalActionOption | undefined>(undefined)
  const signature = JSON.stringify([request.id, request.method, request.turnId, request.itemId, request.params])
  const actions = approvalActionOptions(request, zh)
  const lifetime = useRef(0)
  // A reconnect may replace the Session face without changing its native ID.
  // Invalidate old callbacks before the new owner can receive an input event.
  useLayoutEffect(() => {
    ++lifetime.current; inFlight.current = false; chosen.current = undefined
    setReceipt(undefined); setError(undefined); setBusy(false)
    return () => { ++lifetime.current }
  }, [session, signature])
  const pendingMessage = zh ? '正在确认审批结果，连接恢复后会自动同步。' : 'Confirming the approval. The result will sync when the connection is restored.'
  const answer = async (action: ApprovalActionOption, checking = false): Promise<void> => {
    if (!actions.some(item => item.key === action.key) || disabled || inFlight.current || receipt?.status === 'accepted' || receipt?.status === 'indeterminate' && (!checking || chosen.current?.key !== action.key)) return
    inFlight.current = true; chosen.current = action; setBusy(true); setError(undefined)
    const generation = lifetime.current
    const priorReceipt = receipt
    let operationId = ''
    try {
      const assertRequest = () => {
        if (!session.metadata) return
        const current = session.metadata.getSnapshot().pendingRequests.find(value => value.id === request.id)
        if (!current || JSON.stringify([current.id, current.method, current.turnId, current.itemId, current.params]) !== signature) throw new Error(zh ? '该审批请求已结束或已更新，无需重复提交。' : 'This approval has ended or changed. No need to submit it again.')
      }
      assertRequest()
      operationId = await sourceControlOperationId(session.sessionId, 'approve', request.id)
      if (generation !== lifetime.current || disabledNow.current) return
      assertRequest()
      // Local-first optimistic feedback (<16ms) before cross-machine RPC round-trip
      setReceipt({ sessionId: session.sessionId, operationId, status: 'accepted', message: '' })
      const payload = action.response !== undefined
        ? { sessionId: session.sessionId, operationId, kind: 'approve' as const, requestId: request.id, response: structuredClone(action.response) }
        : { sessionId: session.sessionId, operationId, kind: 'approve' as const, requestId: request.id, decision: action.decision! }
      const result = await session.operate(payload)
      if (generation === lifetime.current) setReceipt(result)
    } catch (cause) {
      if (generation === lifetime.current) {
        if (awaitingControlReceipt(cause)) setReceipt({ sessionId: session.sessionId, operationId, status: 'indeterminate',
          message: pendingMessage })
        else {
          setReceipt(priorReceipt)
          setError(userErrorText(cause, zh ? 'zh' : 'en'))
        }
      }
    }
    finally { if (generation === lifetime.current) { inFlight.current = false; setBusy(false) } }
  }
  const command = request.method === 'item/commandExecution/requestApproval', files = request.method === 'item/fileChange/requestApproval', acpPermission = request.method === 'session/request_permission'
  const acpToolCall = acpPermission && request.params.toolCall && typeof request.params.toolCall === 'object' ? request.params.toolCall as Record<string, unknown> : undefined
  const acpRawInput = acpToolCall?.rawInput && typeof acpToolCall.rawInput === 'object' ? acpToolCall.rawInput as Record<string, unknown> : undefined
  const acpCommand = typeof acpRawInput?.command === 'string' ? acpRawInput.command : typeof acpToolCall?.title === 'string' ? acpToolCall.title : undefined
  const networkContext = command && request.params.networkApprovalContext && typeof request.params.networkApprovalContext === 'object'
    ? request.params.networkApprovalContext as Record<string, unknown> : undefined
  const title = command ? (request.params.kind === 'writeStdin' || request.params.kind === 'stdin') ? zh ? '向运行中的命令发送输入' : 'Send input to a running command' : zh ? '执行命令审批' : 'Command approval'
    : files ? zh ? '文件修改审批' : 'File change approval'
    : acpPermission ? zh ? '工具权限审批' : 'Permission approval'
    : zh ? '需要专用确认' : 'Confirmation required'
  const permissions = nativePermissionDescriptions(request.params.additionalPermissions, zh)
  return <section className="hhpi-source-approval" data-hhpi-request={request.id} tabIndex={-1} aria-label={zh ? '操作审批' : 'Action approval'}>
    <h3>{title}</h3>
    {typeof request.params.reason === 'string' && <p>{request.params.reason}</p>}
    {command && typeof request.params.command === 'string' && <pre aria-label={zh ? '待执行命令' : 'Requested command'}>{request.params.command}</pre>}
    {networkContext && typeof networkContext.host === 'string' && <p>{zh ? '网络目标：' : 'Network target: '}{typeof networkContext.protocol === 'string' ? `${networkContext.protocol}://` : ''}{networkContext.host}</p>}
    {acpPermission && acpCommand && <pre aria-label={zh ? '待执行操作' : 'Requested action'}>{acpCommand}</pre>}
    {typeof request.params.cwd === 'string' && <p>{zh ? '工作目录：' : 'Working directory: '}{request.params.cwd}</p>}
    {files && <p>{typeof request.params.grantRoot === 'string' ? `${zh ? '请求写入目录：' : 'Requested write root: '}${request.params.grantRoot}` : zh ? '请先查看会话中的文件变更内容再决定。' : 'Review the file changes in the conversation before deciding.'}</p>}
    {!!permissions.length && <ul>{permissions.map((permission, index) => <li key={index}>{permission}</li>)}</ul>}
    {!actions.length && <p>{zh ? '此请求需要在对应客户端中确认，暂不支持在此直接批准。' : 'Confirm this request in the app that owns it.'}</p>}
    <details><summary>{zh ? '技术详情' : 'Technical details'}</summary><p>{request.method}</p><p>{zh ? '请求：' : 'Request: '}{request.id} · {zh ? '轮次：' : 'Turn: '}{request.turnId ?? '—'} · {zh ? '项目：' : 'Item: '}{request.itemId ?? '—'}</p><pre>{JSON.stringify(request.params, null, 2)}</pre></details>
    <div className="hhpi-approval-actions">{actions.map(action => <Button key={action.key} size="sm" variant={action.variant} type="button" disabled={disabled || busy || receipt?.status === 'accepted' || receipt?.status === 'indeterminate'} onClick={() => { void answer(action) }}>{action.label}</Button>)}
      {receipt?.status === 'indeterminate' && chosen.current && <Button size="sm" variant="outline" type="button" disabled={disabled || busy} onClick={() => { void answer(chosen.current!, true) }}>{zh ? '刷新审批状态' : 'Refresh approval status'}</Button>}
    </div>
    {receipt && <p role={receipt.status === 'rejected' ? 'alert' : 'status'}>{receipt.status === 'accepted' ? (zh ? '已提交审批。' : 'Approval submitted.')
      : receipt.status === 'indeterminate' ? pendingMessage : userErrorText(receipt.message, zh ? 'zh' : 'en',
        '未能提交审批，请重试。', 'Could not submit approval. Try again.')}</p>}
    {error && <p role="alert">{error}</p>}
  </section>
}

function SourceUnverifiedQueueNotice({ session, recovery, zh, disabled }: {
  session: RemoteSourceSession
  recovery: QueueRecoveryState
  zh: boolean
  disabled: boolean
}) {
  const [busyChoice, setBusyChoice] = useState<'resend_copy' | 'skip_and_continue' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const item = recovery.unverifiedItem
  const resolve = async (choice: 'resend_copy' | 'skip_and_continue') => {
    if (!item || busyChoice) return
    setBusyChoice(choice); setError(null)
    try {
      await session.resolveUnverifiedQueueItem(item.itemId, item.version, choice)
    } catch (cause) {
      setError(userErrorText(cause, zh ? 'zh' : 'en', '处理未核实消息失败，请重试。', 'Could not resolve unverified message. Please try again.'))
    } finally {
      setBusyChoice(null)
    }
  }
  if (item) {
    return <div className="hhpi-unverified-queue-notice" data-agent-id="dsh.web.queue.dock.unverified_card" role="status">
      <p>{zh ? '队列已暂停。这条消息可能已送达，重新发送可能会执行两次。' : 'Queue paused. This message may have been delivered. Sending another copy could run it twice.'}</p>
      {item.previewText && <p className="hhpi-unverified-queue-preview">{item.previewText}</p>}
      <div className="hhpi-approval-actions">
        <Button size="sm" variant="primary" type="button" data-agent-id="dsh.web.queue.dock.unverified.resend" disabled={disabled || busyChoice !== null} onClick={() => { void resolve('resend_copy') }}>{zh ? '重新发送一份' : 'Send another copy'}</Button>
        <Button size="sm" variant="outline" type="button" data-agent-id="dsh.web.queue.dock.unverified.skip" disabled={disabled || busyChoice !== null} onClick={() => { void resolve('skip_and_continue') }}>{zh ? '跳过此条并继续' : 'Skip and continue'}</Button>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  }
  const statusText = recovery.evidenceUnreadable
    ? (zh ? '源机证据暂不可读，无法核实队首消息投递结果，队列已暂停保护。' : 'Source evidence is temporarily unreadable; queue paused to avoid duplicate delivery.')
    : (recovery.honestStatus || (zh ? '正在核实队首消息投递状态，队列已暂停保护。' : 'Verifying queued head delivery; queue paused.'))
  return <div className="hhpi-unverified-queue-notice" data-agent-id="dsh.web.queue.dock.unverified_status" role="status">
    <p>{statusText}</p>
  </div>
}

function pausedQueueMessage(reason: string | null, honestStatus: string | null, zh: boolean): string {
  switch (reason) {
    case 'user_cancel':
      return zh ? '上一轮次已取消，排队消息已暂停自动发送。' : 'Previous turn was cancelled; queued auto-send is paused.'
    case 'turn_error':
      return zh ? '上一轮次执行失败，排队消息已暂停自动发送。' : 'Previous turn failed; queued auto-send is paused.'
    case 'broker_engine_exit':
      return zh ? '源机引擎重启中断，排队消息已暂停自动发送。' : 'Source engine restarted; queued auto-send is paused.'
    case 'confirmed_received_still_running':
      return zh ? '源机确认已收到上一条消息但尚未结算，队列暂不自动发送。' : 'Previous prompt was received without completion proof; queue auto-send is paused.'
    case 'pre_admission_retry_exhausted':
      return zh ? '上一条排队消息连续投递失败（已耗尽重试），队列已暂停。请确认后恢复或重新发送。' : 'Previous queued message failed after retries; queue auto-send is paused.'
    case 'user_paused':
      return zh ? '消息队列已手动暂停自动发送。' : 'Message queue auto-send is paused.'
    default:
      return honestStatus || (zh ? '消息队列已暂停自动发送。' : 'Message queue auto-send is paused.')
  }
}

function SourcePausedQueueNotice({ session, recovery, zh, disabled }: {
  session: RemoteSourceSession
  recovery: QueueRecoveryState
  zh: boolean
  disabled: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const canResume = recovery.pauseReason !== 'confirmed_received_still_running'
  const resume = async () => {
    if (busy || !canResume) return
    setBusy(true); setError(null)
    try {
      await session.resumePausedQueue(recovery.executorRevision)
    } catch (cause) {
      setError(userErrorText(cause, zh ? 'zh' : 'en', '恢复队列失败，请刷新状态后重试。', 'Could not resume queue. Refresh and try again.'))
    } finally {
      setBusy(false)
    }
  }
  return <div className="hhpi-unverified-queue-notice" data-agent-id="dsh.web.queue.dock.paused_card" role="status">
    <p>{pausedQueueMessage(recovery.pauseReason, recovery.honestStatus, zh)}</p>
    {recovery.lastFailedItem?.previewText && <p className="hhpi-unverified-queue-preview">{recovery.lastFailedItem.previewText}</p>}
    {canResume && <div className="hhpi-approval-actions">
      <Button size="sm" variant="primary" type="button" data-agent-id="dsh.web.queue.dock.resume" disabled={disabled || busy} onClick={() => { void resume() }}>{zh ? '恢复队列并继续发送' : 'Resume queue'}</Button>
    </div>}
    {error && <p role="alert">{error}</p>}
  </div>
}

const emptyPaneSubscribe = (): (() => void) => () => {}
const defaultPaneState = { focused: true, visible: true }
const defaultPaneSnapshot = () => defaultPaneState

export function installRemoteSourceControls(ctx: Context): () => void {
  // The action and its dialog belong to a specific pane, even if two panes show the same thread.
  const handoffByPane = new Map<string, () => void>()
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const notify = () => { for (const listener of listeners) listener() }

  const DockBody = ({ session }: { session: RemoteSourceSession }) => {
    const metadata = useSyncExternalStore(session.metadata.subscribe, session.metadata.getSnapshot)
    const controlStatus = useSyncExternalStore(session.controlStatus.subscribe, session.controlStatus.getSnapshot)
    const imagePreparation = session.projections.faceOf('hhpiPreparingImages')
    const preparingImages = useSyncExternalStore(imagePreparation.subscribe, imagePreparation.getSnapshot)
    const queueRecoveryFace = session.projections.faceOf('hhpiQueueRecovery')
    const queueRecovery = useSyncExternalStore(queueRecoveryFace.subscribe, queueRecoveryFace.getSnapshot) as QueueRecoveryState | null | undefined
    const zh = useSyncExternalStore(listener => ctx.locale.subscribe(listener), () => ctx.locale.getSnapshot().active).startsWith('zh')
    const pane = useWorkspacePane(ctx)
    const paneState = useSyncExternalStore(pane?.state.subscribe ?? emptyPaneSubscribe, pane?.state.getSnapshot ?? defaultPaneSnapshot)
    const rawOffline = sourceIsOffline(metadata)
    const showOfflineNotice = useDebouncedOffline(rawOffline)
    const hostKey = pane?.hostId ?? metadata.machineId
    // Cordis may return a fresh RPC proxy on every lookup. The injected context
    // owns the connection, and a state update must not start another request.
    const remote = useMemo(() => (typeof ctx.get === 'function' ? ctx.get('remote') : undefined)
      ?? (ctx as unknown as { remote?: unknown }).remote, [ctx, hostKey, session])
    const paneKey = `${pane?.paneId ?? 'default'}\0${metadata.id}`
    const continuity = useNativeContinuityStatus({ remote, hostKey, metadata, visible: paneState.visible, offline: rawOffline })
    const [dialogTab, setDialogTab] = useState<ContinuityTab>('resume')
    const [dialogOpen, setDialogOpen] = useState(false)

    const recovery = continuity.status?.recovery
    const hasSchedule = recovery && ['armed', 'dispatching', 'indeterminate'].includes(recovery.status)
    const quotaNotice = !rawOffline && metadata.capabilities.send && metadata.status === 'idle'
      && metadata.agent?.inputIssue === 'quota_exhausted' && !hasSchedule
    const showHandoff = continuity.authorized && paneState.visible && !rawOffline && !quotaNotice
      && !hasSchedule && !('readOnly' in metadata && metadata.readOnly === true)

    useLayoutEffect(() => {
      if (!showHandoff) return
      const open = () => { setDialogTab('handoff'); setDialogOpen(true) }
      handoffByPane.set(paneKey, open)
      notify()
      return () => {
        if (handoffByPane.get(paneKey) === open) {
          handoffByPane.delete(paneKey)
          notify()
        }
      }
    }, [paneKey, showHandoff])

    useEffect(() => {
      if (!paneState.visible) setDialogOpen(false)
    }, [paneState.visible, metadata.id])

    const catalogRow = pane?.catalog.getSnapshot() as { hostLabel?: string; hostName?: string } | undefined
    const hostLabel = readableHost(catalogRow?.hostLabel ?? catalogRow?.hostName ?? (pane?.hostId && pane.hostId !== 'local' ? pane.hostId : undefined) ?? metadata.machineId)
      || (zh ? '本机' : 'This machine')
    const openSession = (targetSessionId: string) => {
      if (pane && pane.state.getSnapshot().visible && !session.getSnapshot().removed) {
        pane.openSession(targetSessionId, { beside: 'horizontal' })
      }
    }
    const disabled = showOfflineNotice || ('readOnly' in metadata && metadata.readOnly === true)

    return <div className="hhpi-source-dock" data-hhpi-source={metadata.id}>
      {preparingImages === true && <p role="status">{zh ? '正在本机优化图片…' : 'Optimizing images on this device…'}</p>}
      {controlStatus && <p role="alert">{userErrorText(controlStatus, zh ? 'zh' : 'en')}</p>}
      {!rawOffline && metadata.capabilities.queueOwner === 'client' && !metadata.capabilities.send &&
        <p role="status">{zh ? '历史可读，终端输入暂不可用。' : 'History is available. Terminal input is temporarily unavailable.'}</p>}
      {quotaNotice &&
        <div className="hhpi-cont-quota-row" role="alert" data-agent-id="dsh.web.composer.quota">
          <span>{continuity.authorized
            ? (zh ? '当前模型额度已用尽' : 'Model quota reached')
            : (zh ? '上次请求的模型额度已用尽。请切换模型或等待额度重置。' : 'The last request hit the model quota. Switch models or wait for the quota to reset.')}</span>
          {continuity.authorized && <>
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => { setDialogTab('resume'); setDialogOpen(true) }}>
              {zh ? '重置后继续' : 'Resume after reset'}
            </Button>
            <Button size="sm" variant="ghost" disabled={disabled} onClick={() => { setDialogTab('handoff'); setDialogOpen(true) }}>
              {zh ? '交接' : 'Handoff'}
            </Button>
          </>}
        </div>}
      {continuity.authorized && <NativeContinuityStatusStrip
        status={continuity.status} zh={zh} disabled={disabled} api={continuity.api} metadata={metadata}
        onOpenSession={openSession} onStatusUpdated={continuity.setStatus}
        onOpenDialog={tab => { setDialogTab(tab); setDialogOpen(true) }} />}
      <SourceDeliveryStatus session={session} zh={zh}/>
      {queueRecovery?.hasUnverified && <SourceUnverifiedQueueNotice session={session} recovery={queueRecovery} zh={zh} disabled={disabled}/>}
      {queueRecovery && !queueRecovery.hasUnverified && queueRecovery.queuePaused && <SourcePausedQueueNotice session={session} recovery={queueRecovery} zh={zh} disabled={disabled}/>}
      {metadata.pendingRequests.map(request => <SourceApprovalControl key={request.id} session={session} request={request} zh={zh} disabled={disabled}/>)}
      {continuity.authorized && <NativeContinuityDialog
        open={dialogOpen} initialTab={dialogTab} zh={zh} hostLabel={hostLabel}
        metadata={metadata} status={continuity.status} api={continuity.api}
        onClose={() => setDialogOpen(false)} onStatusUpdated={continuity.setStatus} onOpenSession={openSession} />}
    </div>
  }
  const Dock = (props: PropsRuntime<'conversation.input.dock'>) => {
    if (!isSourceSessionId(props.sessionId)) return null
    const session = (props.sessionBinding ?? ctx.sessions.binding(props.sessionId))?.session as RemoteSourceSession | undefined
    return session ? <DockBody session={session}/> : null
  }
  const HandoffTrigger = (props: PropsRuntime<'hapi.source.model-actions'>) => {
    const pane = useWorkspacePane(ctx)
    const zh = useSyncExternalStore(listener => ctx.locale.subscribe(listener), () => ctx.locale.getSnapshot().active).startsWith('zh')
    const paneKey = `${pane?.paneId ?? 'default'}\0${props.source.sessionId}`
    const open = useSyncExternalStore(subscribe, () => handoffByPane.get(paneKey))
    if (!open) return null
    return <button type="button" className="hapi-picker-capsule hhpi-handoff-trigger" data-agent-id="dsh.web.composer.continuity"
      aria-haspopup="dialog" title={zh ? '交给其他模型或账号继续' : 'Continue with another model or account'} onClick={open}>
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2 12v-2a5 5 0 0 1 5-5h7m-4-3 4 3-4 3"/>
      </svg>
      {zh ? '交接' : 'Handoff'}
    </button>
  }

  const dock = ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({ name: 'conversation.input.dock', id: 'hhpi.source-approval', order: -90 }, Dock))
  const handoff = ctx.slots.inject('hapi.source.model-actions', () => ctx.slots.register({ name: 'hapi.source.model-actions', id: 'hhpi.native-continuity', order: 30 }, HandoffTrigger))
  const style = document.createElement('style')
  style.textContent = `.hhpi-source-dock:empty{display:none}.hhpi-source-dock{max-width:960px;margin:0 auto;font:13px/1.5 system-ui;padding:0 12px}.hhpi-source-dock p{margin:4px 0}.hhpi-source-dock [role=alert]{color:var(--text-error,#c44)}.hhpi-unverified-queue-notice{border:1px solid var(--dsw-alias-border-l2,#d8dce0);border-radius:10px;padding:8px 12px;margin:6px 0;background:var(--dsw-alias-bg-layer-2,#f7f8fa)}.hhpi-unverified-queue-preview{color:var(--dsw-alias-label-secondary,#65717b);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}${NATIVE_CONTINUITY_STYLES}`
  document.head.append(style)
  return () => { dock(); handoff(); style.remove() }
}
