/** Compact Web UI for native session Recovery & Handoff. Zero engine branching; capability-driven only. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { SourceSession } from '../remote/protocol.ts'
import type {
  ContinuityOptionsResponse,
  ContinuityTargetOption,
  NativeContinuityApi,
} from '../workspace/native-continuity-api.ts'
import type {
  ContinuityStatusResponse,
  HandoffLinkView,
  NativeSessionRef,
  RecoveryPlanView,
} from '../workspace/native-continuity-types.ts'
import { userErrorText } from './error-policy.ts'

export type ContinuityTab = 'resume' | 'handoff' | 'schedule'

export function localNativeRef(metadata: SourceSession): NativeSessionRef {
  return {
    kind: 'hhpi',
    hostId: 'local',
    sessionId: metadata.id,
    identity: {
      machineId: metadata.machineId,
      sourceId: metadata.sourceId,
      engine: metadata.engine,
      nativeId: metadata.nativeId,
    },
  }
}

export function continuityApiOf(remote: unknown): NativeContinuityApi | undefined {
  const api = (remote as { nativeContinuity?: NativeContinuityApi } | undefined)?.nativeContinuity
  return api && typeof api.status === 'function' ? api : undefined
}

function formatTime(ts: number, zh: boolean): string {
  try {
    return new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en-US', {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    }).format(new Date(ts))
  } catch { return new Date(ts).toISOString() }
}

function unwrap<T>(res: RemoteResult<T>): T {
  if (!res.ok) throw res.error
  return res.value
}

function newOpId(prefix: string): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? `${prefix}-${crypto.randomUUID()}`
    : `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export const NATIVE_CONTINUITY_STYLES = `
.hhpi-cont-strip{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;padding:4px 0;font-size:12px;color:var(--dsw-alias-label-secondary,#5c6670)}
.hhpi-cont-strip-item{display:inline-flex;flex-wrap:wrap;align-items:center;gap:6px}
.hhpi-cont-quota-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px}
.hhpi-cont-dialog{display:flex;flex-direction:column;gap:12px;font-size:13px;color:var(--dsw-alias-label-primary,inherit)}
.hhpi-cont-meta{display:flex;flex-wrap:wrap;gap:6px 12px;font-size:12px;color:var(--dsw-alias-label-secondary,#5c6670);padding:6px 8px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,#f4f6f8)}
.hhpi-cont-tabs{display:flex;flex-wrap:wrap;gap:6px}
.hhpi-cont-field{display:flex;flex-direction:column;gap:4px}
.hhpi-cont-field label{font-size:12px;color:var(--dsw-alias-label-secondary,#5c6670)}
.hhpi-cont-select{height:32px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,#cfd6de);background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;padding:0 8px;font:inherit}
.hhpi-cont-box{border:1px solid var(--dsw-alias-border-l2,#d8dce0);border-radius:8px;padding:8px 10px;background:var(--dsw-alias-bg-layer-2,#f7f8fa);display:flex;flex-direction:column;gap:6px}
.hhpi-cont-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;justify-content:space-between}
.hhpi-cont-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
`

export function useNativeContinuityStatus({
  remote,
  hostKey,
  metadata,
  visible,
  offline,
}: {
  remote: unknown
  hostKey: string
  metadata: SourceSession
  visible: boolean
  offline: boolean
}) {
  const [status, setStatus] = useState<ContinuityStatusResponse | null>(null)
  const [authorized, setAuthorized] = useState(false)
  const gen = useRef(0)
  const sessionId = metadata.id
  const api = useMemo(() => continuityApiOf(remote), [remote, hostKey])

  const sessionRef = useMemo<NativeSessionRef>(() => ({
    kind: 'hhpi',
    hostId: 'local',
    sessionId: metadata.id,
    identity: {
      machineId: metadata.machineId,
      sourceId: metadata.sourceId,
      engine: metadata.engine,
      nativeId: metadata.nativeId,
    },
  }), [metadata.id, metadata.machineId, metadata.sourceId, metadata.engine, metadata.nativeId])

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!api || offline) return
    const ticket = ++gen.current
    try {
      const next = unwrap(await api.status({ session: sessionRef }, signal))
      if (ticket !== gen.current || signal?.aborted) return
      setAuthorized(true)
      setStatus(next)
    } catch {
      if (ticket !== gen.current || signal?.aborted) return
      setAuthorized(false)
      setStatus(null)
    }
  }, [api, remote, hostKey, sessionRef, offline])

  useEffect(() => {
    const abort = new AbortController()
    ++gen.current
    setStatus(null)
    setAuthorized(false)
    if (visible && !offline && api) void refresh(abort.signal)
    return () => { ++gen.current; abort.abort() }
  }, [sessionId, hostKey, visible, offline, api, refresh])

  // Poll only visible, due plans while the source is dispatching.
  useEffect(() => {
    const plan = status?.recovery
    if (!visible || offline || !plan || !['armed', 'dispatching'].includes(plan.status)) return
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const schedule = () => {
      if (abort.signal.aborted) return
      const delay = Math.max(5000, Math.min(2_000_000_000, plan.resumeAt - Date.now() + 1000))
      timer = setTimeout(() => {
        if (Date.now() < plan.resumeAt) schedule()
        else void refresh(abort.signal).finally(schedule)
      }, delay)
    }
    schedule()
    return () => { abort.abort(); clearTimeout(timer) }
  }, [visible, offline, status?.recovery, refresh])

  return { api, status, authorized, setStatus, refresh }
}

export function NativeContinuityStatusStrip({
  status,
  zh,
  disabled,
  api,
  metadata,
  onOpenSession,
  onStatusUpdated,
  onOpenDialog,
}: {
  status: ContinuityStatusResponse | null
  zh: boolean
  disabled: boolean
  api: NativeContinuityApi | undefined
  metadata: SourceSession
  onOpenSession(sessionId: string): void
  onStatusUpdated(next: ContinuityStatusResponse): void
  onOpenDialog(tab: ContinuityTab): void
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ kind: 'status' | 'alert'; text: string } | null>(null)
  const lockRef = useRef(false)
  const retOpRef = useRef<Map<string, string>>(new Map())
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    setNotice(null)
    setBusy(null)
    lockRef.current = false
    return () => { mounted.current = false }
  }, [metadata.id])

  const tr = (en: string, cn: string) => zh ? cn : en
  const recovery = status?.recovery && ['armed', 'dispatching', 'indeterminate'].includes(status.recovery.status) ? status.recovery : null
  const outgoing = status?.outgoingHandoffs.filter(link => link.status === 'active') ?? []
  const incoming = status?.incomingHandoffs.filter(link => link.status === 'active') ?? []
  if (!recovery && outgoing.length === 0 && incoming.length === 0 && !notice) return null

  const cancelRecovery = async (plan: RecoveryPlanView) => {
    if (!api || lockRef.current || disabled) return
    lockRef.current = true; setBusy(`cancel:${plan.id}`); setNotice(null)
    try {
      unwrap(await api.cancel({ session: localNativeRef(metadata), planId: plan.id }))
      const refreshed = unwrap(await api.status({ session: localNativeRef(metadata) }))
      if (mounted.current) onStatusUpdated(refreshed)
    } catch (err) {
      if (mounted.current) setNotice({ kind: 'alert', text: userErrorText(err, zh ? 'zh' : 'en', '取消预约失败，请重试。', 'Could not cancel schedule.') })
    } finally {
      lockRef.current = false
      if (mounted.current) setBusy(null)
    }
  }

  const returnNewProgress = async (link: HandoffLinkView) => {
    if (!api || lockRef.current || disabled) return
    lockRef.current = true; setBusy(`ret:${link.id}`); setNotice(null)
    const opId = retOpRef.current.get(link.id) ?? newOpId('ret')
    retOpRef.current.set(link.id, opId)
    try {
      const res = unwrap(await api.returnProgress({ linkId: link.id, fromSession: localNativeRef(metadata), operationId: opId }))
      if (!mounted.current) return
      if (res.status === 'delivered') {
        retOpRef.current.delete(link.id)
        setNotice({ kind: 'status', text: tr('Returned new progress to the original session.', '已将新增进展交回原会话。') })
      } else if (res.status === 'no_new_progress') {
        retOpRef.current.delete(link.id)
        setNotice({ kind: 'status', text: tr('No new progress since the last return.', '自上次交回以来暂无新增进展。') })
      } else if (res.status === 'indeterminate') {
        setNotice({ kind: 'status', text: tr('Return delivery is unconfirmed. Check the original session before retrying.', '交回结果未确认，请先查看原会话，暂不重复发送。') })
      } else {
        retOpRef.current.delete(link.id)
        setNotice({ kind: 'alert', text: userErrorText(res.errorMessage ?? 'Could not return progress.', zh ? 'zh' : 'en', '暂时无法交回进展。', 'Could not return progress right now.') })
      }
      const refreshed = unwrap(await api.status({ session: localNativeRef(metadata) }))
      if (mounted.current) onStatusUpdated(refreshed)
    } catch (err) {
      retOpRef.current.delete(link.id)
      if (mounted.current) setNotice({ kind: 'alert', text: userErrorText(err, zh ? 'zh' : 'en', '交回进展失败，请重试。', 'Could not return progress.') })
    } finally {
      lockRef.current = false
      if (mounted.current) setBusy(null)
    }
  }

  return <div className="hhpi-cont-strip" data-agent-id="dsh.web.continuity.strip">
    {recovery && <span className="hhpi-cont-strip-item" data-continuity-recovery={recovery.status}>
      <span>{recovery.status === 'indeterminate'
        ? tr('Resume outcome unconfirmed; check this conversation.', '预约恢复结果未确认，请先核对本会话。')
        : recovery.mode === 'scheduled-message'
          ? tr(`Scheduled send · ${formatTime(recovery.resumeAt, false)}`, `定时发送 · ${formatTime(recovery.resumeAt, true)}`)
        : recovery.mode === 'relay'
          ? tr(`Relay scheduled (${formatTime(recovery.resumeAt, false)})`, `已预约重置后交接（${formatTime(recovery.resumeAt, true)}）`)
          : tr(`Resume scheduled (${formatTime(recovery.resumeAt, false)})`, `已预约重置后继续（${formatTime(recovery.resumeAt, true)}）`)}</span>
      <Button size="sm" variant="ghost" disabled={disabled || busy !== null} onClick={() => onOpenDialog(recovery.mode === 'scheduled-message' ? 'schedule' : recovery.mode === 'relay' ? 'handoff' : 'resume')}>{tr('Details', '查看')}</Button>
      <Button size="sm" variant="ghost" disabled={disabled || busy !== null} onClick={() => { void cancelRecovery(recovery) }}>{tr('Cancel schedule', '取消预约')}</Button>
    </span>}
    {outgoing.map(link => <span key={link.id} className="hhpi-cont-strip-item" data-continuity-outgoing={link.id}>
      <span>{tr(`Handed off to ${link.targetSpec.sourceId}${link.targetSpec.model ? ` · ${link.targetSpec.model}` : ''}`, `已交接至 ${link.targetSpec.sourceId}${link.targetSpec.model ? ` · ${link.targetSpec.model}` : ''}`)}</span>
      <Button size="sm" variant="outline" onClick={() => onOpenSession(link.target.sessionId)}>{tr('Open handoff session', '查看接手会话')}</Button>
    </span>)}
    {incoming.map(link => <span key={link.id} className="hhpi-cont-strip-item" data-continuity-incoming={link.id}>
      <span>{tr('Handed off from original session', '接手自原会话')}</span>
      <Button size="sm" variant="ghost" onClick={() => onOpenSession(link.source.sessionId)}>{tr('Open original', '回到原会话')}</Button>
      <Button size="sm" variant="outline" disabled={disabled || busy !== null || Boolean(link.pendingReturnDelivery)} onClick={() => { void returnNewProgress(link) }}>
        {tr('Return new progress', '将新增进展交回')}
      </Button>
    </span>)}
    {notice && <span role={notice.kind}>{notice.text}</span>}
  </div>
}

export interface NativeContinuityDialogProps {
  open: boolean
  initialTab: ContinuityTab
  zh: boolean
  hostLabel: string
  metadata: SourceSession
  status: ContinuityStatusResponse | null
  initialOptions?: ContinuityOptionsResponse | null
  api: NativeContinuityApi | undefined
  onClose(): void
  onStatusUpdated(next: ContinuityStatusResponse): void
  onOpenSession(sessionId: string): void
}

export function NativeContinuityDialog({
  open,
  initialTab,
  zh,
  hostLabel,
  metadata,
  status,
  initialOptions = null,
  api,
  onClose,
  onStatusUpdated,
  onOpenSession,
}: NativeContinuityDialogProps) {
  const tr = (en: string, cn: string) => zh ? cn : en
  const [tab, setTab] = useState<ContinuityTab>(initialTab)
  const [options, setOptions] = useState<ContinuityOptionsResponse | null>(initialOptions)
  const [loadingOpts, setLoadingOpts] = useState(false)
  const [targetSourceId, setTargetSourceId] = useState('')
  const [targetModel, setTargetModel] = useState('')
  const [targetEffort, setTargetEffort] = useState('')
  const [targetAccount, setTargetAccount] = useState('')
  const [handoffTiming, setHandoffTiming] = useState<'now' | 'relay'>('now')
  const [scheduledText, setScheduledText] = useState('')
  const [when, setWhen] = useState('')
  const [note, setNote] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: 'status' | 'alert'; text: string; openSessionId?: string } | null>(null)
  const lockRef = useRef(false)
  const opRef = useRef<string | null>(null)
  const reqGen = useRef(0)

  const syncSelection = useCallback((next: ContinuityOptionsResponse) => {
    const creatable = next.targets.filter(t => t.canCreate)
    setTargetSourceId(prev => creatable.some(t => t.sourceId === prev) ? prev : (creatable[0]?.sourceId ?? ''))
    setTargetAccount('')
    setTargetModel('')
    setTargetEffort('')
    setConfirming(false)
  }, [])

  const sessionRef = useMemo<NativeSessionRef>(() => ({
    kind: 'hhpi',
    hostId: 'local',
    sessionId: metadata.id,
    identity: {
      machineId: metadata.machineId,
      sourceId: metadata.sourceId,
      engine: metadata.engine,
      nativeId: metadata.nativeId,
    },
  }), [metadata.id, metadata.machineId, metadata.sourceId, metadata.engine, metadata.nativeId])

  const loadOptions = useCallback(async (signal?: AbortSignal) => {
    if (!api) return
    const ticket = ++reqGen.current
    setLoadingOpts(true)
    setFeedback(null)
    try {
      const next = unwrap(await api.options({ session: sessionRef, refreshQuota: true, includeTargets: true }, signal))
      if (ticket !== reqGen.current || signal?.aborted) return
      setOptions(next)
      syncSelection(next)
    } catch (err) {
      if (ticket !== reqGen.current || signal?.aborted) return
      setFeedback({ kind: 'alert', text: userErrorText(err, zh ? 'zh' : 'en', '暂时无法读取恢复与交接选项。', 'Could not load continuity options.') })
    } finally {
      if (ticket === reqGen.current) setLoadingOpts(false)
    }
  }, [api, sessionRef, syncSelection, zh])

  useEffect(() => {
    if (!open) { ++reqGen.current; return }
    setTab(initialTab)
    setHandoffTiming('now')
    setNote(''); setWhen(''); setScheduledText('')
    setTargetModel('')
    setTargetEffort('')
    setOptions(initialOptions)
    setConfirming(false)
    setFeedback(null)
    opRef.current = null
    if (initialOptions) { setOptions(initialOptions); syncSelection(initialOptions) }
    const abort = new AbortController()
    if (api) void loadOptions(abort.signal)
    return () => { ++reqGen.current; abort.abort() }
  }, [open, initialTab, metadata.id, api, initialOptions, loadOptions, syncSelection])

  const creatableTargets = options?.targets.filter(t => t.canCreate) ?? []
  const selectedTarget: ContinuityTargetOption | undefined = creatableTargets.find(t => t.sourceId === targetSourceId) ?? creatableTargets[0]
  const selectedModelMeta = selectedTarget?.models.find(m => m.id === targetModel)
  const activeRecovery = status?.recovery && ['armed', 'dispatching', 'indeterminate'].includes(status.recovery.status) ? status.recovery : null
  const resetAt = options?.quota?.exhausted ? options.quota.resetAt : null

  const refreshStatus = async () => {
    if (!api) return
    const next = unwrap(await api.status({ session: localNativeRef(metadata) }))
    onStatusUpdated(next)
  }

  const runAction = async (work: () => Promise<void>) => {
    if (!api || lockRef.current) return
    lockRef.current = true; setSubmitting(true); setFeedback(null)
    try { await work() }
    catch (err) { setFeedback({ kind: 'alert', text: userErrorText(err, zh ? 'zh' : 'en', '操作未能完成，请重试。', 'Action could not be completed.') }) }
    finally { lockRef.current = false; setSubmitting(false) }
  }

  const scheduleMessage = () => runAction(async () => {
    const time = new Date(when).getTime()
    if (!api || activeRecovery || !scheduledText.trim()) return
    if (!(time > Date.now())) {
      setFeedback({ kind: 'alert', text: tr('Choose a future time.', '请选择将来的发送时间。') })
      return
    }
    const operationId = opRef.current ?? newOpId('schedule')
    opRef.current = operationId
    unwrap(await api.arm({ session: localNativeRef(metadata), operationId, mode: 'scheduled-message', resumeAt: time, message: scheduledText }))
    setWhen(''); setScheduledText(''); opRef.current = null
    setFeedback({ kind: 'status', text: tr('Scheduled for this conversation.', '已为当前会话预约发送。') })
    await refreshStatus()
  })

  const scheduleResume = () => runAction(async () => {
    if (!api || resetAt === null) return
    const opId = opRef.current ?? newOpId('arm')
    opRef.current = opId
    unwrap(await api.arm({
      session: localNativeRef(metadata),
      operationId: opId,
      mode: 'same-session',
      resumeAt: resetAt,
      resetTimeKnown: true,
      ...(note.trim() ? { note: note.trim() } : {}),
    }))
    opRef.current = null
    await refreshStatus()
    setFeedback({ kind: 'status', text: tr(`Scheduled resume at ${formatTime(resetAt, false)}.`, `已预约在 ${formatTime(resetAt, true)} 继续当前会话。`) })
  })

  const cancelActive = () => runAction(async () => {
    if (!api || !activeRecovery) return
    unwrap(await api.cancel({ session: localNativeRef(metadata), planId: activeRecovery.id }))
    await refreshStatus()
    setFeedback({ kind: 'status', text: tr('Recovery schedule cancelled.', '已取消预约。') })
  })

  const submitHandoffOrRelay = () => runAction(async () => {
    if (!api || !selectedTarget) return
    const target = {
      hostId: 'local' as const,
      sourceId: selectedTarget.sourceId,
      ...(selectedTarget.supportsModelSelection && targetModel ? { model: targetModel } : {}),
      ...(selectedTarget.supportsModelSelection && targetEffort ? { reasoningEffort: targetEffort } : {}),
      ...(selectedTarget.supportsAccountSelection && targetAccount ? { account: targetAccount } : {}),
    }
    const opId = opRef.current ?? newOpId(handoffTiming === 'relay' ? 'relay' : 'handoff')
    opRef.current = opId
    if (handoffTiming === 'relay') {
      if (resetAt === null) return
      if (activeRecovery) return
      unwrap(await api.arm({
        session: localNativeRef(metadata),
        operationId: opId,
        mode: 'relay',
        resumeAt: resetAt,
        resetTimeKnown: true,
        target,
        ...(note.trim() ? { note: note.trim() } : {}),
      }))
      opRef.current = null
      setConfirming(false)
      await refreshStatus()
      setFeedback({ kind: 'status', text: tr(`Scheduled relay at ${formatTime(resetAt, false)}.`, `已预约在 ${formatTime(resetAt, true)} 接力到目标会话。`) })
      return
    }
    const res = unwrap(await api.handoff({
      source: localNativeRef(metadata),
      target,
      operationId: opId,
      ...(note.trim() ? { goal: note.trim() } : {}),
    }))
    setConfirming(false)
    if (res.delivered && res.link) {
      opRef.current = null
      await refreshStatus()
      setFeedback({
        kind: 'status',
        text: tr('Handoff delivered to the new native session.', '已交接至新原生会话。'),
        openSessionId: res.link.target.sessionId,
      })
    } else if (res.status === 'indeterminate') {
      setFeedback({ kind: 'status', text: tr('Handoff delivery is unconfirmed. Check the target session before retrying.', '交接结果未确认，请先检查目标会话，暂不重复发送。') })
      await refreshStatus()
    } else {
      opRef.current = null
      setFeedback({ kind: 'alert', text: userErrorText(res.errorMessage ?? 'Handoff failed.', zh ? 'zh' : 'en', '交接未能完成，请重试。', 'Handoff could not be completed.') })
    }
  })

  const defaultAccount = selectedTarget?.accounts.find(a => a.isDefault)?.label
  const targetSummary = selectedTarget
    ? [selectedTarget.sourceId, selectedModelMeta?.label || targetModel, selectedTarget.accounts.find(a => a.id === targetAccount)?.label || targetAccount || defaultAccount].filter(Boolean).join(' · ')
    : ''

  const footer: ReactNode = <div className="hhpi-cont-actions">
    <Button size="sm" variant="ghost" onClick={onClose}>{tr('Close', '关闭')}</Button>
  </div>

  return <Modal open={open} onClose={onClose} title={tr('Resume & Handoff', '续跑与交接')} closeLabel={tr('Close', '关闭')} footer={footer}>
    <div className="hhpi-cont-dialog" data-agent-id="dsh.web.continuity.dialog">
      <div className="hhpi-cont-meta">
        <span>{tr('Host', '主机')}: <strong>{hostLabel}</strong></span>
        <span>{tr('Source', '来源')}: <strong>{metadata.sourceId}</strong></span>
        <span>{tr('Model', '模型')}: <strong>{options?.currentModel ?? metadata.codex?.model ?? metadata.agent?.model ?? tr('Default', '默认')}</strong></span>
        {options?.currentAccount && <span>{tr('Account', '账户')}: <strong>{options.currentAccount}</strong></span>}
      </div>

      <div className="hhpi-cont-tabs" role="tablist">
        <Button size="sm" variant={tab === 'resume' ? 'primary' : 'outline'} role="tab" aria-selected={tab === 'resume'}
          onClick={() => { setTab('resume'); setConfirming(false); opRef.current = null }}>{tr('Resume after reset', '重置后继续')}</Button>
        <Button size="sm" variant={tab === 'handoff' ? 'primary' : 'outline'} role="tab" aria-selected={tab === 'handoff'}
          onClick={() => { setTab('handoff'); setConfirming(false); opRef.current = null }}>{tr('Handoff / Relay', '交接任务')}</Button>
        <Button size="sm" variant={tab === 'schedule' ? 'primary' : 'outline'} role="tab" aria-selected={tab === 'schedule'}
          disabled={submitting} data-agent-id="dsh.web.continuity.schedule"
          onClick={() => { setTab('schedule'); setFeedback(null); setConfirming(false); opRef.current = null }}>{tr('Schedule message', '定时发送')}</Button>
        {tab !== 'schedule' && options?.capabilities.canQueryQuota && <Button size="sm" variant="ghost" disabled={loadingOpts || submitting}
          onClick={() => { void loadOptions() }}>{loadingOpts ? tr('Checking…', '检查中…') : tr('Refresh quota', '刷新额度')}</Button>}
      </div>

      {tab === 'schedule' && <div className="hhpi-cont-box" data-agent-id="dsh.web.continuity.schedule.form">
        <div className="hhpi-cont-row">{tr('Send once to', '发送一次至')} <strong>{metadata.title || metadata.sourceId}</strong></div>
        {status?.recovery?.mode === 'scheduled-message' && !activeRecovery && <p role="status">
          {new Date(status.recovery.resumeAt).toLocaleString()} · {
            status.recovery.status === 'completed' ? tr('Delivered', '已送达')
            : status.recovery.status === 'cancelled' ? tr('Cancelled', '已取消')
            : status.recovery.status === 'superseded' ? tr('Replaced', '已由新预约替代')
            : status.recovery.stopReason === 'session_busy' ? tr('Not sent. Session busy.', '未发送，会话忙碌。')
            : status.recovery.stopReason === 'pending_approval' ? tr('Not sent. Approval pending.', '未发送，仍在等待审批。')
            : status.recovery.stopReason === 'source_offline' ? tr('Not sent. Source offline.', '未发送，源机离线。')
            : tr('Delivery stopped. Check the conversation before scheduling again.', '投递已停止，请先核对会话记录再决定是否重新预约。')
          }
        </p>}
        {activeRecovery?.status === 'indeterminate' && <p role="status">{tr('Checking delivery. No automatic resend.', '正在核对回执，不会自动重发。')}</p>}
        {activeRecovery ? <>
          <p>{activeRecovery.mode === 'scheduled-message' ? tr('Scheduled send', '定时发送') : tr('A recovery is scheduled', '已有续跑或交接预约')} · {new Date(activeRecovery.resumeAt).toLocaleString()}</p>
          {activeRecovery.mode === 'scheduled-message' && <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '12em', overflow: 'auto' }}>{activeRecovery.note}</div>}
          <Button size="sm" variant="outline" disabled={submitting || activeRecovery.status !== 'armed'} onClick={() => { void cancelActive() }}>{tr('Cancel schedule', '取消当前预约')}</Button>
        </> : <>
          <div className="hhpi-cont-field">
            <label htmlFor="hhpi-send-time">{tr('Local time', '发送时间')} · {Intl.DateTimeFormat().resolvedOptions().timeZone}</label>
            <Input id="hhpi-send-time" type="datetime-local" disabled={submitting} value={when}
              onChange={(event: import('react').ChangeEvent<HTMLInputElement>) => { setWhen(event.currentTarget.value); opRef.current = null }} />
          </div>
          <div className="hhpi-cont-field">
            <label htmlFor="hhpi-send-message">{tr('Message', '消息内容')}</label>
            <textarea id="hhpi-send-message" rows={4} maxLength={32768} value={scheduledText} disabled={submitting}
              style={{ width: '100%', padding: 10, boxSizing: 'border-box', font: 'inherit', color: 'inherit', background: 'transparent', border: '1px solid var(--hapi-border)', borderRadius: 8 }}
              onChange={event => { setScheduledText(event.currentTarget.value); opRef.current = null }} />
          </div>
          <small>{tr('If the session is busy, offline or awaiting approval when due, delivery stops.', '到时若会话忙碌、离线或等待审批，任务会停止。')}</small>
          <div className="hhpi-cont-actions"><Button size="sm" variant="primary" disabled={submitting || !scheduledText.trim() || !when || !metadata.capabilities.send}
            data-agent-id="dsh.web.continuity.schedule.submit" onClick={() => { void scheduleMessage() }}>{tr('Schedule once', '预约发送')}</Button></div>
        </>}
      </div>}

      {tab === 'resume' && <div className="hhpi-cont-box">
        <div className="hhpi-cont-row">
          <span>{resetAt !== null
            ? tr(`Expected reset time: ${formatTime(resetAt, false)}`, `预计重置时间：${formatTime(resetAt, true)}`)
            : loadingOpts
              ? tr('Checking source quota…', '正在读取源端额度重置时间…')
              : options?.quota?.exhausted === false
                ? tr('Quota is still available. No resume needed.', '当前还有可用额度，无需预约续跑。')
                : tr('Reset time is unknown. Auto-resume is unavailable; use manual handoff instead.', '未获取到重置时间，暂不能自动续跑，可改用手动交接。')}</span>
        </div>
        {resetAt === null && !loadingOpts && <div className="hhpi-cont-actions">
          <Button size="sm" variant="outline" onClick={() => setTab('handoff')}>{tr('Switch to manual handoff', '改为手动交接')}</Button>
        </div>}
        <div className="hhpi-cont-field">
          <label htmlFor="hhpi-cont-resume-note">{tr('Continuation note (optional)', '续跑说明（可选）')}</label>
          <Input id="hhpi-cont-resume-note" value={note} disabled={submitting}
            onChange={(e: import("react").ChangeEvent<HTMLInputElement>) => setNote(e.currentTarget.value)} placeholder={tr('Continue where the task stopped', '从当前进度继续执行')} />
        </div>
        <div className="hhpi-cont-actions">
          <Button size="sm" variant="primary" disabled={submitting || loadingOpts || resetAt === null || !options?.capabilities.canResumeSameSession || Boolean(activeRecovery)}
            onClick={() => { void scheduleResume() }}>{tr('Schedule resume', '预约重置后继续')}</Button>
          {activeRecovery && <Button size="sm" variant="outline" disabled={submitting} onClick={() => { void cancelActive() }}>{tr('Cancel current schedule', '取消当前预约')}</Button>}
        </div>
      </div>}

      {tab === 'handoff' && <div className="hhpi-cont-box">
        {creatableTargets.length === 0
          ? <p>{loadingOpts ? tr('Loading targets…', '正在读取可用目标…') : tr('No target sources available on this workspace.', '当前工作区暂无可用目标来源。')}</p>
          : <>
            <div className="hhpi-cont-field">
              <label htmlFor="hhpi-cont-target">{tr('Target source (same workspace)', '目标来源（同工作区）')}</label>
              <select id="hhpi-cont-target" className="hhpi-cont-select" value={selectedTarget?.sourceId ?? ''} disabled={submitting}
                onChange={e => { setTargetSourceId(e.currentTarget.value); setTargetModel(''); setTargetEffort(''); setTargetAccount(''); setConfirming(false) }}>
                {creatableTargets.map(t => <option key={t.sourceId} value={t.sourceId}>{t.sourceId}</option>)}
              </select>
            </div>
            {selectedTarget?.supportsModelSelection && selectedTarget.models.length > 0 && <div className="hhpi-cont-field">
              <label htmlFor="hhpi-cont-model">{tr('Model (optional)', '目标模型（可选）')}</label>
              <select id="hhpi-cont-model" className="hhpi-cont-select" value={targetModel} disabled={submitting}
                onChange={e => { setTargetModel(e.currentTarget.value); setTargetEffort(''); setConfirming(false) }}>
                <option value="">{tr('Use target default', '沿用目标默认')}</option>
                {selectedTarget.models.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
              </select>
            </div>}
            {selectedModelMeta?.reasoningEfforts && selectedModelMeta.reasoningEfforts.length > 0 && <div className="hhpi-cont-field">
              <label htmlFor="hhpi-cont-effort">{tr('Reasoning effort', '推理强度')}</label>
              <select id="hhpi-cont-effort" className="hhpi-cont-select" value={targetEffort} disabled={submitting}
                onChange={e => { setTargetEffort(e.currentTarget.value); setConfirming(false) }}>
                <option value="">{tr('Default', '默认')}</option>
                {selectedModelMeta.reasoningEfforts.map(e => <option key={e} value={e}>{e}</option>)}
              </select>
            </div>}
            {selectedTarget?.supportsAccountSelection && selectedTarget.accounts.length > 0 && <div className="hhpi-cont-field">
              <label htmlFor="hhpi-cont-account">{tr('Account (explicit selection only)', '指定账号（不改变默认登录）')}</label>
              <select id="hhpi-cont-account" className="hhpi-cont-select" value={targetAccount} disabled={submitting}
                onChange={e => { setTargetAccount(e.currentTarget.value); setConfirming(false) }}>
                <option value="">{tr('Use target default account', '使用目标默认账号')}{defaultAccount ? ' · ' + defaultAccount : ''}</option>
                {selectedTarget.accounts.map(a => <option key={a.id} value={a.id}>{a.label}{a.isDefault ? tr(' (default)', '（默认）') : ''}</option>)}
              </select>
            </div>}
            <div className="hhpi-cont-actions">
              <Button size="sm" variant={handoffTiming === 'now' ? 'primary' : 'outline'} disabled={submitting}
                onClick={() => { setHandoffTiming('now'); setConfirming(false); opRef.current = null }}>{tr('Handoff now', '立即交接')}</Button>
              <Button size="sm" variant={handoffTiming === 'relay' ? 'primary' : 'outline'} disabled={submitting || resetAt === null || Boolean(activeRecovery) || !options?.capabilities.canRelay}
                onClick={() => { setHandoffTiming('relay'); setConfirming(false); opRef.current = null }}>{tr('Relay after reset', '重置后交接')}</Button>
            </div>
            <div className="hhpi-cont-field">
              <label htmlFor="hhpi-cont-goal">{tr('Handoff goal (optional)', '交接目标（可选）')}</label>
              <Input id="hhpi-cont-goal" value={note} disabled={submitting}
                onChange={(e: import("react").ChangeEvent<HTMLInputElement>) => setNote(e.currentTarget.value)} placeholder={tr('Describe the next goal for the target session', '说明交接后的下一步目标')} />
            </div>
            {!confirming
              ? <div className="hhpi-cont-actions">
                  <Button size="sm" variant="primary" disabled={submitting || !selectedTarget || (handoffTiming === 'relay' && (resetAt === null || Boolean(activeRecovery) || !options?.capabilities.canRelay))}
                    onClick={() => setConfirming(true)}>
                    {handoffTiming === 'relay' ? tr('Review scheduled relay', '确认重置后交接') : tr('Review handoff', '确认交接')}
                  </Button>
                </div>
              : <div className="hhpi-cont-box" role="region" aria-label={tr('Handoff confirmation', '交接确认')}>
                  <p>{tr(
                    `Filtered task context, constraints, and recent progress will be handed to "${targetSummary}" (excluding raw tool arguments, and attachments)${activeRecovery ? ', replacing your existing recovery schedule' : ''}.`,
                    `将任务、约束和近期进展交给「${targetSummary}」（不附带原始工具参数和附件）${activeRecovery ? '，并取消原预约' : ''}。`,
                  )}</p>
                  <div className="hhpi-cont-actions">
                    <Button size="sm" variant="primary" disabled={submitting} onClick={() => { void submitHandoffOrRelay() }}>
                      {handoffTiming === 'relay' ? tr('Confirm relay schedule', '确认预约接力') : tr('Confirm handoff now', '确认立即交接')}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={submitting} onClick={() => setConfirming(false)}>{tr('Back', '返回修改')}</Button>
                  </div>
                </div>}
          </>}
      </div>}

      {feedback && <div className="hhpi-cont-row" role={feedback.kind}>
        <span>{feedback.text}</span>
        {feedback.openSessionId && <Button size="sm" variant="outline" onClick={() => { onOpenSession(feedback.openSessionId!); onClose() }}>{tr('Open handoff session', '查看接手会话')}</Button>}
      </div>}
    </div>
  </Modal>
}
