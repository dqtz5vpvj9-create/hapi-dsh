import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isSourceSessionId } from '../remote/protocol.ts'
import type { RemoteSourceSession } from './remote-sessions.ts'
import { sourceIsOffline } from '../shared/source-connectivity.ts'
import { userErrorText } from './error-policy.ts'
import { useWorkspacePane } from './surface/pane-context.tsx'

interface LiveBgTask {
  processId: string
  kind: 'command' | 'subagent' | 'timer' | 'workflow' | 'swarm'
  status: 'running' | 'interrupted' | 'canceled'
  reason: string | null
  autoWakeup: boolean
  title: string | null
  command: string
  cwd: string
  osPid: number | null
  rssKb: number | null
  startedAt: number | null
  endedAt: number | null
  logTail: string
  logBytes: number | null
}

function normalizeTaskKind(raw: unknown): LiveBgTask['kind'] {
  if (raw === 'subagent' || raw === 'timer' || raw === 'workflow' || raw === 'swarm') return raw
  return 'command'
}

function parseBgTasks(raw: unknown): LiveBgTask[] {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { data?: unknown }).data)) return []
  const out: LiveBgTask[] = []
  for (const item of (raw as { data: unknown[] }).data) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    if (typeof r.processId !== 'string' || !r.processId) continue
    const osPid = typeof r.osPid === 'number' && Number.isFinite(r.osPid) && r.osPid > 0 ? r.osPid : null
    const rawStatus = r.status
    const status: LiveBgTask['status'] | null =
      rawStatus === 'running' || (rawStatus === undefined && osPid !== null)
        ? 'running'
        : rawStatus === 'interrupted'
          ? 'interrupted'
          : rawStatus === 'canceled'
            ? 'canceled'
            : null
    if (!status) continue
    out.push({
      processId: r.processId,
      kind: normalizeTaskKind(r.kind),
      status,
      reason: typeof r.reason === 'string' && r.reason.trim() ? r.reason.trim() : null,
      autoWakeup: r.autoWakeup !== false && status === 'running',
      title: typeof r.title === 'string' && r.title.trim() ? r.title.trim() : null,
      command: typeof r.command === 'string' ? r.command : r.processId,
      cwd: typeof r.cwd === 'string' ? r.cwd : '',
      osPid,
      rssKb: typeof r.rssKb === 'number' && Number.isFinite(r.rssKb) ? r.rssKb : null,
      startedAt: typeof r.startedAt === 'number' && Number.isFinite(r.startedAt) ? r.startedAt : null,
      endedAt: typeof r.endedAt === 'number' && Number.isFinite(r.endedAt) ? r.endedAt : null,
      logTail: typeof r.logTail === 'string' ? r.logTail : '',
      logBytes: typeof r.logBytes === 'number' && Number.isFinite(r.logBytes) ? r.logBytes : null,
    })
  }
  return out
}

function kindLabel(kind: LiveBgTask['kind'], zh: boolean): string {
  switch (kind) {
    case 'subagent': return zh ? '子代理' : 'Subagent'
    case 'timer': return zh ? '定时器' : 'Timer'
    case 'workflow': return zh ? '工作流' : 'Workflow'
    case 'swarm': return zh ? 'Swarm 成员' : 'Swarm worker'
    default: return zh ? '后台命令' : 'Command'
  }
}

function interruptReasonLabel(reason: string | null, zh: boolean): string {
  if (reason === 'server_restart' || reason === 'engine_restarted') {
    return zh ? '引擎已重启，任务被中断' : 'Engine restarted; task interrupted'
  }
  if (reason === 'user_force_cancellation' || reason === 'user_canceled') {
    return zh ? '用户已强制取消' : 'Force-canceled by user'
  }
  if (reason === 'provider_error' || reason === 'task_failed') {
    return zh ? '模型/接口异常，任务被中断' : 'Provider error; task interrupted'
  }
  return zh ? '后台任务已取消' : 'Background task canceled'
}

function formatElapsed(startedAt: number | null, now: number, zh: boolean): string {
  if (!startedAt) return ''
  const sec = Math.max(0, Math.floor((now - startedAt) / 1000))
  if (sec < 60) return zh ? `${sec}秒` : `${sec}s`
  const min = Math.floor(sec / 60), rem = sec % 60
  if (min < 60) return zh ? `${min}分${String(rem).padStart(2, '0')}秒` : `${min}m ${rem}s`
  return zh ? `${Math.floor(min / 60)}小时${min % 60}分` : `${Math.floor(min / 60)}h ${min % 60}m`
}

function BackgroundTasksDockCard({ session, ctx, visible }: { session: RemoteSourceSession; ctx: Context; visible: boolean }) {
  const metadata = useSyncExternalStore(session.metadata.subscribe, session.metadata.getSnapshot)
  const zh = useSyncExternalStore(listener => ctx.locale.subscribe(listener), () => ctx.locale.getSnapshot().active).startsWith('zh')
  const [supportedState, setSupportedState] = useState<{ session: RemoteSourceSession; value: boolean } | null>(null)
  const [tasks, setTasks] = useState<LiveBgTask[]>([])
  const [expanded, setExpanded] = useState(false)
  const [stoppingId, setStoppingId] = useState<string | null>(null), stoppingRef = useRef(false), mountedRef = useRef(true)
  const [resuming, setResuming] = useState(false)
  const [dismissing, setDismissing] = useState(false)
  const [dismissedMetaAt, setDismissedMetaAt] = useState(0)
  const [stopError, setStopError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const flight = useRef(false)
  const metadataRef = useRef(metadata); metadataRef.current = metadata
  const ctxRef = useRef(ctx); ctxRef.current = ctx
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])
  const supported = supportedState?.session === session ? supportedState.value : null, offline = sourceIsOffline(metadata)
  const bgMeta = metadata.backgroundActivity

  useEffect(() => { setTasks([]); setExpanded(false); setStopError(null); setDismissedMetaAt(0) }, [session])
  useEffect(() => {
    if (supported !== null || offline || !visible) return
    const dir = session.sourceDirectory()
    if (!dir) return
    const abort = new AbortController()
    void dir.capabilities(abort.signal).then(
      caps => { if (!abort.signal.aborted) setSupportedState({ session, value: caps.methods['thread/backgroundTerminals/list'] === 'read' }) },
      () => { /* Transient capability failure leaves supported=null so recovery can re-probe. */ },
    )
    return () => abort.abort()
  }, [session, supported, offline, visible, metadata.status, bgMeta?.state])


  const pollOnce = useCallback(async () => {
    const currentMeta = metadataRef.current
    const hhpi = ctxRef.current.remote.hhpi
    if (flight.current || !visible || supported !== true || !hhpi.nativeCall || sourceIsOffline(currentMeta)) return
    flight.current = true
    try {
      const res = await hhpi.nativeCall({
        sourceId: currentMeta.sourceId,
        method: 'thread/backgroundTerminals/list',
        params: { threadId: currentMeta.nativeId, sessionId: currentMeta.nativeId, limit: 20 },
      })
      if (mountedRef.current && res.ok && res.value.status === 'accepted') {
        const nextTasks = parseBgTasks(res.value.result)
        setTasks(prev => (prev.length === 0 && nextTasks.length === 0 ? prev : nextTasks))
        if (nextTasks.length > 0) setNow(Date.now())
      }
    } catch {
      // Passive dock bar never surfaces transient poll errors as alerts
    } finally {
      flight.current = false
    }
  }, [supported, visible])

  // Immediate check on visibility, capability ready, status, or discrete backgroundActivity count/state transitions
  // (never depend on continuous `bgMeta?.updatedAt` timestamps, which tick on every live stream/scroll read!).
  const bgRunningCount = bgMeta?.runningCount ?? 0
  const bgInterruptedCount = bgMeta?.interruptedCount ?? 0
  const bgInterruptionId = bgMeta?.interruptionId ?? null
  useEffect(() => {
    if (!visible || supported !== true || offline) return
    void pollOnce()
  }, [visible, supported, offline, metadata.status, bgMeta?.state, bgRunningCount, bgInterruptedCount, bgInterruptionId, pollOnce])

  const runningTasks = tasks.filter(t => t.status === 'running')
  const interruptedTasks = tasks.filter(t => t.status === 'interrupted' || t.status === 'canceled')

  // Adaptive live refresh while background tasks are running, awaiting wakeup, or turn is active
  useEffect(() => {
    if (!visible || supported !== true) return
    const hasRunning = runningTasks.length > 0 || bgMeta?.state === 'running'
    const turnBusy = metadata.status !== 'idle'
    if (!hasRunning && !turnBusy) return
    const intervalMs = hasRunning ? 2400 : 3600
    const timer = setInterval(() => { void pollOnce() }, intervalMs)
    return () => clearInterval(timer)
  }, [visible, supported, runningTasks.length, bgMeta?.state, metadata.status, pollOnce])

  // Smooth 1s elapsed clock tick only while running tasks are visible on screen
  useEffect(() => {
    if (!visible || runningTasks.length === 0) return
    const clock = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(clock)
  }, [visible, runningTasks.length])

  const terminateTask = async (processId: string) => {
    if (!ctx.remote.hhpi.nativeCall || stoppingRef.current || stoppingId) return
    stoppingRef.current = true; setStoppingId(processId); setStopError(null)
    try {
      const res = await ctx.remote.hhpi.nativeCall({
        operationId: crypto.randomUUID(),
        sourceId: metadata.sourceId,
        method: 'thread/backgroundTerminals/terminate',
        params: { threadId: metadata.nativeId, sessionId: metadata.nativeId, processId },
      })
      if (res && typeof res === 'object' && 'ok' in res) {
        if (!res.ok) throw res.error
        if (res.value && typeof res.value === 'object' && 'status' in res.value && res.value.status === 'rejected') {
          throw new Error(typeof res.value.message === 'string' && res.value.message
            ? res.value.message
            : (zh ? '停止后台进程失败，请稍后重试。' : 'Could not stop the background process.'))
        }
      }
      if (mountedRef.current) await pollOnce()
    } catch (cause) {
      if (mountedRef.current) {
        setStopError(userErrorText(
          cause,
          zh ? 'zh' : 'en',
          '停止后台进程失败，请稍后重试。',
          'Could not stop the background process. Please try again.',
        ))
      }
    } finally { stoppingRef.current = false; if (mountedRef.current) setStoppingId(null) }
  }

  const dismissInterrupted = async () => {
    if (!ctx.remote.hhpi.nativeCall || dismissing) return
    setDismissing(true); setStopError(null)
    try {
      const processIds = interruptedTasks.map(t => t.processId).filter(id => id && !id.startsWith('meta:'))
      const maxInterruptedTs = interruptedTasks.reduce(
        (max, t) => Math.max(max, t.endedAt ?? t.startedAt ?? 0),
        bgMeta?.updatedAt ?? 0,
      )
      const outcome = await ctx.remote.hhpi.nativeCall({
        operationId: crypto.randomUUID(),
        sourceId: metadata.sourceId,
        method: 'thread/backgroundTerminals/dismiss',
        params: {
          threadId: metadata.nativeId,
          sessionId: metadata.nativeId,
          ...(processIds.length > 0 ? { processIds } : {}),
          ...(maxInterruptedTs > 0 ? { expectedUpdatedAt: maxInterruptedTs } : {}),
        },
      })
      if (!outcome || typeof outcome !== 'object' || outcome.ok !== true || outcome.value?.status !== 'accepted') {
        const msg = outcome && typeof outcome === 'object' && 'value' in outcome && outcome.value && typeof outcome.value === 'object' && 'message' in outcome.value && typeof (outcome.value as { message?: unknown }).message === 'string'
          ? (outcome.value as { message: string }).message
          : (outcome && typeof outcome === 'object' && 'error' in outcome && outcome.error && typeof outcome.error === 'object' && 'message' in outcome.error && typeof (outcome.error as { message?: unknown }).message === 'string'
            ? (outcome.error as { message: string }).message
            : undefined)
        throw new Error(msg || 'Dismiss not confirmed')
      }
      if (mountedRef.current) {
        // Use the EXACT same cutoff sent in the request (maxInterruptedTs) so even when bgMeta is absent,
        // a newer same-name instance B arriving while dismiss was in-flight is NOT wiped locally!
        const expectedCutoff = maxInterruptedTs
        const metaIntCount = Math.max(0, bgMeta?.interruptedCount ?? 0)
        // Only advance the whole-batch metadata watermark when dismissing the entire batch
        // (pure-metadata dismiss OR every reported interrupted item is included in processIds).
        if (bgMeta?.updatedAt && bgMeta.updatedAt > 0 && (processIds.length === 0 || processIds.length >= metaIntCount)) {
          setDismissedMetaAt(prev => Math.max(prev, bgMeta.updatedAt))
        }
        const dismissedSet = new Set(processIds)
        setTasks(prev => prev.filter(t => {
          if (t.status === 'running') return true
          const itemTs = t.endedAt ?? t.startedAt ?? 0
          if (dismissedSet.size > 0) {
            if (!dismissedSet.has(t.processId)) return true
            // Honor expectedCutoff so a newer same-name instance (e.g. swarm:review@3000) survives an older dismiss!
            return expectedCutoff > 0 && itemTs > expectedCutoff
          }
          // Pure-metadata dismiss: only remove non-running items up to expectedCutoff so newer interruptions survive.
          return expectedCutoff > 0 && itemTs > expectedCutoff
        }))
        await pollOnce()
      }
    } catch (cause) {
      if (mountedRef.current) {
        setStopError(userErrorText(
          cause,
          zh ? 'zh' : 'en',
          '忽略中断记录失败，请重试。',
          'Could not dismiss interrupted notice. Please try again.',
        ))
      }
    } finally {
      if (mountedRef.current) setDismissing(false)
    }
  }

  const resumeInterrupted = async () => {
    if (resuming) return
    setResuming(true); setStopError(null)
    try {
      const isUserCanceled = bgMeta?.cause === 'user_canceled'
        || (interruptedTasks.length > 0 && interruptedTasks.every(t => t.status === 'canceled' && t.reason === 'user_force_cancellation'))
      const isProviderError = !isUserCanceled && (bgMeta?.cause === 'provider_error'
        || (interruptedTasks.length > 0 && interruptedTasks.every(t => t.reason === 'provider_error')))
      const isTaskCanceled = !isUserCanceled && !isProviderError && (bgMeta?.cause === 'task_canceled'
        || (interruptedTasks.length > 0 && interruptedTasks.every(t => t.reason === 'task_canceled' || t.status === 'canceled')))
      // Canonical locale-independent resume prompt so Web & Flutter (even under different UI locales)
      // send the byte-identical operationId + text fingerprint for true cross-client deduplication.
      const promptText = isUserCanceled
        ? 'Previous background tasks were canceled. Please check current status and continue. / 之前的后台任务已被取消，请检查当前状态并继续后续工作。'
        : isProviderError
          ? 'Previous background tasks were interrupted by a provider error. Please check status and continue. / 之前的后台任务因模型/接口异常中断，请检查当前状态并继续完成未完工作。'
          : isTaskCanceled
            ? 'Previous background tasks stopped. Please check current status and continue. / 之前的后台任务已中止，请检查当前状态并继续后续工作。'
            : 'Previous background tasks were interrupted by an engine restart. Please check status and continue. / 之前的后台任务因引擎重启被中断，请检查现状并继续完成未完工作。'
      const authoritativeId = bgMeta?.interruptionId
      const maxLegacyTs = interruptedTasks.reduce(
        (max, t) => Math.max(max, t.endedAt ?? t.startedAt ?? 0),
        bgMeta?.updatedAt ?? 0,
      )
      const operationId = authoritativeId
        ? `resume-bg:${metadata.nativeId}:${authoritativeId}`
        : `resume-bg-legacy:${metadata.nativeId}:${maxLegacyTs > 0 ? maxLegacyTs : 'legacy'}`
      const receipt = await session.operate({
        sessionId: metadata.id,
        operationId,
        kind: 'send',
        text: promptText,
      })
      if (!receipt || typeof receipt !== 'object' || !('status' in receipt) || (receipt as { status?: string }).status !== 'accepted') {
        const msg = receipt && typeof receipt === 'object' && 'message' in receipt && typeof (receipt as { message?: unknown }).message === 'string'
          ? (receipt as { message: string }).message
          : undefined
        throw new Error(msg || `Resume ${(receipt as { status?: string } | undefined)?.status || 'not confirmed'}`)
      }
      if (mountedRef.current) await pollOnce()
    } catch (cause) {
      if (mountedRef.current) {
        setStopError(userErrorText(
          cause,
          zh ? 'zh' : 'en',
          '恢复继续失败，请重试。',
          'Could not resume automatically. Please try again.',
        ))
      }
    } finally {
      if (mountedRef.current) setResuming(false)
    }
  }

  // Synthesize missing delta items from pushed backgroundActivity metadata so banner, detail list, and sidebar badge counts always match.
  const metaRunningCount = bgMeta && (bgMeta.state === 'running' || bgMeta.runningCount > 0) ? Math.max(0, bgMeta.runningCount) : 0
  const metaHasInterrupted = (bgMeta?.interruptedCount ?? 0) > 0 && (bgMeta?.updatedAt ?? 0) > dismissedMetaAt
  const metaInterruptedCount = metaHasInterrupted ? Math.max(0, bgMeta!.interruptedCount) : 0
  const missingRunningDelta = Math.max(0, metaRunningCount - runningTasks.length)
  const missingInterruptedDelta = Math.max(0, metaInterruptedCount - interruptedTasks.length)
  const syntheticRunningItems: LiveBgTask[] = Array.from({ length: missingRunningDelta }, (_, i) => ({
    processId: `meta:running:${runningTasks.length + i}`,
    kind: 'command',
    status: 'running',
    reason: null,
    autoWakeup: bgMeta?.awaitingWakeup === true,
    title: bgMeta?.summary || (zh ? '后台任务运行中' : 'Background task running'),
    command: bgMeta?.summary || '',
    cwd: '',
    osPid: null,
    rssKb: null,
    startedAt: bgMeta?.updatedAt ?? null,
    endedAt: null,
    logTail: '',
    logBytes: null,
  }))
  const syntheticInterruptedItems: LiveBgTask[] = Array.from({ length: missingInterruptedDelta }, (_, i) => ({
    processId: `meta:interrupted:${interruptedTasks.length + i}`,
    kind: 'command',
    status: bgMeta?.cause === 'user_canceled' ? 'canceled' : 'interrupted',
    reason: bgMeta?.cause ?? null,
    autoWakeup: false,
    title: bgMeta?.summary || (zh ? '后台任务已中断' : 'Background task interrupted'),
    command: bgMeta?.summary || '',
    cwd: '',
    osPid: null,
    rssKb: null,
    startedAt: bgMeta?.updatedAt ?? null,
    endedAt: bgMeta?.updatedAt ?? null,
    logTail: '',
    logBytes: null,
  }))
  const mergedRunningTasks = missingRunningDelta > 0 ? [...runningTasks, ...syntheticRunningItems] : runningTasks
  const mergedInterruptedTasks = missingInterruptedDelta > 0 ? [...interruptedTasks, ...syntheticInterruptedItems] : interruptedTasks
  if (mergedRunningTasks.length === 0 && mergedInterruptedTasks.length === 0) {
    return null
  }

  const isRunningMode = mergedRunningTasks.length > 0
  const hasInterrupted = mergedInterruptedTasks.length > 0
  const displayCount = isRunningMode ? mergedRunningTasks.length : mergedInterruptedTasks.length
  const lead = isRunningMode ? mergedRunningTasks[0] : mergedInterruptedTasks[0]
  const leadTitle = lead ? (lead.title || lead.command) : (bgMeta?.summary || '')
  const leadElapsed = isRunningMode && lead ? formatElapsed(lead.startedAt, now, zh) : ''
  const autoWakeup = isRunningMode && (mergedRunningTasks.some(t => t.autoWakeup) || bgMeta?.awaitingWakeup === true)
  const isUserCanceled = bgMeta?.cause === 'user_canceled'
    || (mergedInterruptedTasks.length > 0 && mergedInterruptedTasks.every(t => t.status === 'canceled' && t.reason === 'user_force_cancellation'))
  const isProviderError = !isUserCanceled && (bgMeta?.cause === 'provider_error'
    || (mergedInterruptedTasks.length > 0 && mergedInterruptedTasks.every(t => t.reason === 'provider_error')))
  const isTaskCanceled = !isUserCanceled && !isProviderError && (bgMeta?.cause === 'task_canceled'
    || (mergedInterruptedTasks.length > 0 && mergedInterruptedTasks.every(t => t.reason === 'task_canceled' || t.status === 'canceled')))
  const interruptedSuffix = isRunningMode && hasInterrupted
    ? (zh ? ` · ${mergedInterruptedTasks.length} 项中断` : ` · ${mergedInterruptedTasks.length} interrupted`)
    : ''
  const badgeText = isRunningMode
    ? (autoWakeup
      ? (zh ? `等待 ${displayCount} 项后台工作 · 完成后自动继续${interruptedSuffix}` : `Waiting on ${displayCount} background ${displayCount === 1 ? 'task' : 'tasks'} · auto-resumes${interruptedSuffix}`)
      : (zh ? `${displayCount} 个后台进程运行中${interruptedSuffix}` : `${displayCount} background ${displayCount === 1 ? 'task' : 'tasks'} running${interruptedSuffix}`))
    : (isUserCanceled || isTaskCanceled
      ? (zh ? `${displayCount} 项后台任务已取消（不会自动继续）` : `${displayCount} background ${displayCount === 1 ? 'task' : 'tasks'} canceled`)
      : isProviderError
        ? (zh ? `模型/接口异常，${displayCount} 项后台任务中断（不会自动继续）` : `Provider error · ${displayCount} background ${displayCount === 1 ? 'task' : 'tasks'} interrupted`)
        : (zh ? `引擎已重启，${displayCount} 项后台任务中断（不会自动继续）` : `Engine restarted · ${displayCount} background ${displayCount === 1 ? 'task' : 'tasks'} interrupted`))

  const visibleTasks = isRunningMode
    ? (hasInterrupted ? [...mergedRunningTasks, ...mergedInterruptedTasks] : mergedRunningTasks)
    : mergedInterruptedTasks

  return <section className={`hhpi-bg-tasks-dock${isRunningMode ? '' : ' is-interrupted'}`} data-hhpi-bg-tasks-dock={metadata.id} data-bg-state={isRunningMode ? 'running' : 'interrupted'} aria-label={badgeText}>
    <div className="hhpi-bg-tasks-row">
      <button type="button" className="hhpi-bg-tasks-pill" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
        <span className={`hhpi-bg-tasks-dot${isRunningMode ? '' : ' is-interrupted'}`} aria-hidden="true"/>
        <strong className="hhpi-bg-tasks-badge">{badgeText}</strong>
        {leadTitle && <span className="hhpi-bg-tasks-summary">{leadTitle}</span>}
        {leadElapsed && <span className="hhpi-bg-tasks-elapsed">{leadElapsed}</span>}
        <span className="hhpi-bg-tasks-chevron" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
      </button>
      {hasInterrupted && (
        <div className="hhpi-bg-tasks-quick-actions">
          <Button type="button" size="sm" variant="primary" disabled={resuming || metadata.capabilities?.send === false} onClick={() => { void resumeInterrupted() }}>
            {resuming ? (zh ? '恢复中…' : 'Resuming…') : (zh ? '恢复并继续' : 'Resume')}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={dismissing} onClick={() => { void dismissInterrupted() }}>
            {zh ? '忽略' : 'Dismiss'}
          </Button>
        </div>
      )}
    </div>
    {!expanded && stopError && <p className="hhpi-bg-task-error" role="alert">{stopError}</p>}
    {expanded && <div className="hhpi-bg-tasks-list">
      {stopError && <p className="hhpi-bg-task-error" role="alert">{stopError}</p>}
      {visibleTasks.map(task => {
        const elapsed = task.status === 'running' ? formatElapsed(task.startedAt, now, zh) : ''
        const mem = typeof task.rssKb === 'number' && Number.isFinite(task.rssKb) ? `${Math.max(1, Math.round(task.rssKb / 1024))} MiB` : ''
        const statusDesc = task.status === 'running'
          ? (task.autoWakeup ? (zh ? '运行中 · 自动唤醒' : 'Running · auto-resumes') : (zh ? '后台运行中' : 'Running'))
          : interruptReasonLabel(task.reason, zh)
        const meta = [kindLabel(task.kind, zh), task.osPid ? `PID ${task.osPid}` : task.processId, statusDesc, elapsed, mem].filter(Boolean).join(' · ')
        return <article key={`${task.processId}@${task.startedAt ?? 0}`} className="hhpi-bg-task-card" data-process-id={task.processId} data-task-status={task.status}>
          <header className="hhpi-bg-task-head">
            <strong>{task.title || kindLabel(task.kind, zh)}</strong>
            <span className="hhpi-bg-task-meta">{meta}</span>
            <Button type="button" size="sm" variant="ghost" onClick={() => { void pollOnce() }}>{zh ? '刷新' : 'Refresh'}</Button>
            {task.status === 'running' && task.kind === 'command' && (
              <Button type="button" size="sm" variant="outline" disabled={stoppingId === task.processId} onClick={() => { void terminateTask(task.processId) }}>
                {stoppingId === task.processId ? (zh ? '停止中…' : 'Stopping…') : (zh ? '停止' : 'Stop')}
              </Button>
            )}
          </header>
          <code className="hhpi-bg-task-cmd">{task.command}</code>
          {task.status === 'running' && (
            <pre className="hhpi-bg-task-log">{task.logTail || (task.kind === 'subagent' ? (zh ? '子代理正在独立会话中执行，完成后自动回报主会话…' : 'Subagent running; will automatically report back on completion…') : (zh ? '进程正在后台执行（等待标准输出刷新）…' : 'Process running in background (waiting for stdout flush)…'))}</pre>
          )}
        </article>
      })}
    </div>}
  </section>
}

export function installRemoteBackgroundTasksDock(ctx: Context): () => void {
  const Dock = (props: PropsRuntime<'conversation.input.dock'>) => {
    const pane = useWorkspacePane(ctx)
    const visible = useSyncExternalStore(pane?.state.subscribe ?? (() => () => {}), () => pane?.state.getSnapshot().visible ?? true)
    if (!isSourceSessionId(props.sessionId)) return null
    const optBinding = (props as { sessionBinding?: { session?: unknown } }).sessionBinding
    const session = (optBinding ?? ctx.sessions.binding(props.sessionId))?.session as RemoteSourceSession | undefined
    return session ? <BackgroundTasksDockCard session={session} ctx={ctx} visible={visible}/> : null
  }
  const stop = ctx.slots.inject('conversation.input.dock', () =>
    ctx.slots.register({ name: 'conversation.input.dock', id: 'hhpi.background-tasks', order: -88 }, Dock))
  const style = document.createElement('style')
  style.textContent = bgDockStyles
  document.head.append(style)
  return () => { stop(); style.remove() }
}

const bgDockStyles = `
.hhpi-bg-tasks-dock{max-width:960px;margin:0 auto 6px;padding:0 12px;font:13px/1.45 system-ui,-apple-system,sans-serif}
.hhpi-bg-tasks-row{display:flex;align-items:center;gap:8px;min-width:0}
.hhpi-bg-tasks-pill{flex:1 1 auto;display:flex;align-items:center;gap:8px;padding:7px 11px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.07));color:var(--dsw-alias-label-primary,inherit);cursor:pointer;text-align:left;min-width:0}
.hhpi-bg-tasks-dock.is-interrupted .hhpi-bg-tasks-pill{border-color:rgba(217,119,6,.42);background:rgba(245,158,11,.10)}
.hhpi-bg-tasks-pill:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
.hhpi-bg-tasks-quick-actions{display:flex;align-items:center;gap:6px;flex:0 0 auto}
.hhpi-bg-tasks-dot{width:8px;height:8px;border-radius:50%;flex:0 0 8px;background:#2563eb;box-shadow:0 0 0 3px rgba(37,99,235,.2);animation:hhpiBgPulse 1.6s ease-in-out infinite}
.hhpi-bg-tasks-dot.is-interrupted{background:#d97706;box-shadow:0 0 0 3px rgba(217,119,6,.22);animation:none}
@keyframes hhpiBgPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.88)}}
.hhpi-bg-tasks-badge{flex:0 0 auto;font-size:12.5px;font-weight:600}
.hhpi-bg-tasks-summary{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,#64748b);font-size:12.5px}
.hhpi-bg-tasks-elapsed{flex:0 0 auto;font-size:12px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary,#64748b)}
.hhpi-bg-tasks-chevron{flex:0 0 auto;color:var(--dsw-alias-label-tertiary,#64748b);font-size:12px}
.hhpi-bg-tasks-list{display:grid;gap:8px;margin-top:6px;padding:10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24));background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.96));max-height:280px;overflow-y:auto}
.hhpi-bg-task-card{display:grid;gap:6px;min-width:0}
.hhpi-bg-task-card+.hhpi-bg-task-card{padding-top:8px;border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18))}
.hhpi-bg-task-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.hhpi-bg-task-head strong{font-size:13px;font-weight:600;margin-right:auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hhpi-bg-task-meta{font-size:11.5px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary,#64748b)}
.hhpi-bg-task-cmd{display:block;font:11.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dsw-alias-label-secondary,#475569);background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));padding:4px 7px;border-radius:6px;overflow-x:auto;white-space:pre}
.hhpi-bg-task-log{margin:0;font:11.5px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-bg-layer-2,rgba(15,23,42,.05));padding:7px 9px;border-radius:6px;max-height:140px;overflow:auto;white-space:pre-wrap;word-break:break-word}
.hhpi-bg-task-error{margin:0;font-size:12px;color:var(--dsw-alias-text-danger,#dc2626)}
`
