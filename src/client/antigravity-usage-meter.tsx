import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { Context } from '@deepseek-ai/cordis'
import { useAnchoredPosition } from './useAnchoredPosition.ts'
import { useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { isSourceSessionId } from '../remote/protocol.ts'
import type { HhpiRemoteApi } from '../hhpi-api.ts'
import { sourceIsOffline } from '../shared/source-connectivity.ts'

export interface AgyUsageBucket {
  id: string
  name: string
  window: string
  remainingFraction: number
  usedPercent: number
  resetTime?: string
  description?: string
}

export interface AgyUsageGroup {
  name: string
  description?: string
  buckets: AgyUsageBucket[]
}

export interface AgyAccountUsage {
  provider: 'antigravity'
  fetchedAt: string
  account?: string
  description?: string
  groups: AgyUsageGroup[]
}

export interface AgyAccountsState {
  supported: boolean
  accounts: string[]
  defaultEmail: string | null
  sessionEmail: string | null
  effectiveEmail: string | null
  fallbackEmail?: string | null
  recoveryStatus?: string | null
  warning?: { window: string; remaining: number }
}

export function parseAgyAccountsResult(raw: unknown): AgyAccountsState | null {
  const rec = asRecord(raw)
  if (!rec || typeof rec.supported !== 'boolean' || !Array.isArray(rec.accounts)) return null
  const warning = asRecord(rec.warning)
  const email = (value: unknown) => typeof value === 'string' && value ? value : null
  return {
    supported: rec.supported,
    accounts: rec.accounts.filter((item): item is string => typeof item === 'string' && item.length > 0),
    defaultEmail: email(rec.defaultEmail),
    sessionEmail: email(rec.sessionEmail),
    effectiveEmail: email(rec.effectiveEmail),
    fallbackEmail: email(rec.fallbackEmail),
    recoveryStatus: email(rec.recoveryStatus),
    ...(warning && typeof warning.remaining === 'number' && warning.remaining >= 0 && warning.remaining <= .15 &&
      (warning.window === 'weekly' || warning.window === '5h') ?
      { warning: { window: warning.window, remaining: warning.remaining } } : {}),
  }
}

const RADIUS = 5.5
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

export function parseAgyAccountUsageResult(raw: unknown): AgyAccountUsage | null {
  const rec = asRecord(raw)
  if (!rec || !Array.isArray(rec.groups)) return null
  const groups: AgyUsageGroup[] = []
  for (const item of rec.groups) {
    const g = asRecord(item)
    if (!g || typeof g.name !== 'string' || !Array.isArray(g.buckets)) continue
    const buckets: AgyUsageBucket[] = []
    for (const rawBucket of g.buckets) {
      const b = asRecord(rawBucket)
      if (!b || typeof b.id !== 'string' || typeof b.name !== 'string' || typeof b.window !== 'string') continue
      const remainingFraction = typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction)
        ? Math.max(0, Math.min(1, b.remainingFraction))
        : undefined
      if (remainingFraction === undefined) continue
      const usedPercent = typeof b.usedPercent === 'number' && Number.isFinite(b.usedPercent)
        ? b.usedPercent
        : Math.round((1 - remainingFraction) * 1000) / 10
      buckets.push({
        id: b.id,
        name: b.name,
        window: b.window,
        remainingFraction,
        usedPercent,
        ...(typeof b.resetTime === 'string' && b.resetTime ? { resetTime: b.resetTime } : {}),
        ...(typeof b.description === 'string' && b.description ? { description: b.description } : {}),
      })
    }
    if (!buckets.length) continue
    groups.push({
      name: g.name,
      ...(typeof g.description === 'string' && g.description ? { description: g.description } : {}),
      buckets,
    })
  }
  if (!groups.length) return null
  return {
    provider: 'antigravity',
    fetchedAt: typeof rec.fetchedAt === 'string' ? rec.fetchedAt : '',
    ...(typeof rec.account === 'string' && rec.account ? { account: rec.account } : {}),
    ...(typeof rec.description === 'string' && rec.description ? { description: rec.description } : {}),
    groups,
  }
}

function formatCompactTokens(value: number): string {
  const scaled = (n: number) => (n >= 100 ? String(Math.round(n)) : String(Math.round(n * 10) / 10))
  if (value < 1e3) return String(Math.round(value))
  if (value < 1e6) return `${scaled(value / 1e3)}K`
  return `${scaled(value / 1e6)}M`
}

function formatRemainingPercent(fraction: number): string {
  const pct = fraction * 100
  if (pct > 0 && pct < 1) return '<1%'
  return `${Math.round(pct)}%`
}

function formatResetTime(iso: string | undefined, zh: boolean): string | null {
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mi = String(date.getMinutes()).padStart(2, '0')
  return zh ? `${mm}/${dd} ${hh}:${mi} 重置` : `Resets ${mm}/${dd} ${hh}:${mi}`
}

function bucketLabel(bucket: AgyUsageBucket, zh: boolean): string {
  if (bucket.window === '5h') return zh ? '5 小时剩余' : '5-hour remaining'
  if (bucket.window === 'weekly') return zh ? '每周剩余' : 'Weekly remaining'
  return bucket.name
}

function groupLabel(name: string, zh: boolean): string {
  if (!zh) return name
  if (/^gemini models$/i.test(name)) return 'Gemini 模型'
  if (/^claude and gpt models$/i.test(name)) return 'Claude / GPT 模型'
  return name
}

type DockProps = PropsRuntime<'conversation.composer.dock'>

function AntigravityUsageMeter({ ctx, api, props }: { ctx: Context; api: HhpiRemoteApi; props: DockProps }) {
  const locale = useSyncExternalStore(listener => ctx.locale.subscribe(listener), () => ctx.locale.getSnapshot().active)
  const zh = locale.startsWith('zh')
  const metadata = props.useProjection('hhpiSource')
  const isAntigravity = Boolean(props.sessionId && isSourceSessionId(props.sessionId) && metadata?.engine === 'antigravity')
  const pressure = metadata?.agent?.contextPressure
  const [open, setOpen] = useState(false)
  const [usage, setUsage] = useState<AgyAccountUsage | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [accounts, setAccounts] = useState<AgyAccountsState | null>(null)
  const [accountBusy, setAccountBusy] = useState(false)
  const rootRef = useRef<HTMLSpanElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const sourceId = metadata?.sourceId
  const threadId = metadata?.nativeId
  const offline = metadata ? sourceIsOffline(metadata) : true

  const position = useAnchoredPosition({
    open: open && isAntigravity,
    anchorRef: rootRef,
    panelRef,
    side: 'top',
    gap: 8,
    margin: 12,
  })
  useDismissOnOutsidePointer(rootRef, open && isAntigravity, setOpen, panelRef)

  const loadUsage = useCallback(async (force = false) => {
    if (!sourceId || !api.nativeCall) {
      setError(zh ? '当前主机不支持读取额度。' : 'Quota reading is unavailable on this host.')
      return
    }
    if (offline) {
      setError(zh ? '主机已离线。' : 'Host is offline.')
      return
    }
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setLoading(true)
    setError(null)
    try {
      const response = await api.nativeCall({ sourceId, method: 'account/usage/read', params: { ...(threadId ? { threadId } : {}), ...(force ? { force: true } : {}) } }, controller.signal)
      if (controller.signal.aborted) return
      if (!response.ok) {
        setError(response.error.message || (zh ? '无法读取额度。' : 'Could not load quota.'))
        return
      }
      if (response.value.status !== 'accepted') {
        setError(response.value.message || (zh ? '无法读取额度。' : 'Could not load quota.'))
        return
      }
      const parsed = parseAgyAccountUsageResult(response.value.result)
      if (!parsed) {
        setError(zh ? '额度数据格式不可用。' : 'Unexpected quota format.')
        return
      }
      setUsage(parsed)
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause instanceof Error ? cause.message : (zh ? '读取额度失败。' : 'Failed to read quota.'))
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }, [api, offline, sourceId, threadId, zh])

  const callAccounts = useCallback(async (method: 'account/list' | 'account/select', params: Record<string, unknown>) => {
    if (!sourceId || !api.nativeCall || offline) return null
    const response = await api.nativeCall({
      sourceId, method, params: { ...(threadId ? { threadId } : {}), ...params },
      ...(method === 'account/select' ? { operationId: crypto.randomUUID() } : {}),
    })
    if (!response.ok) throw new Error(response.error.message)
    if (response.value.status !== 'accepted') throw new Error(response.value.message)
    return parseAgyAccountsResult(response.value.result)
  }, [api, offline, sourceId, threadId])

  /** `forConversation` false changes the host default used by conversations without their own choice. */
  const selectAccount = useCallback(async (email: string | null, forConversation: boolean, backup = false) => {
    setAccountBusy(true)
    setError(null)
    try {
      let next = await callAccounts('account/select', backup ? { fallbackEmail: email } : forConversation ? { email } : { email, threadId: null })
      if (!forConversation) next = await callAccounts('account/list', {})
      if (next) setAccounts(next)
      if (!backup) await loadUsage(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : (zh ? '切换账号失败。' : 'Could not switch account.'))
    } finally {
      setAccountBusy(false)
    }
  }, [callAccounts, loadUsage, zh])

  useEffect(() => {
    setUsage(null)
    setAccounts(null)
    setError(null)
    setOpen(false)
    abortRef.current?.abort()
  }, [sourceId, threadId])

  useEffect(() => {
    if (!open || !isAntigravity) return
    void loadUsage(false)
    let active = true
    void callAccounts('account/list', {}).then(next => { if (active && next) setAccounts(next) }, () => { if (active) setAccounts(null) })
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      active = false
      document.removeEventListener('keydown', onKeyDown)
      abortRef.current?.abort()
    }
  }, [open, isAntigravity, loadUsage, callAccounts])

  const model = metadata?.agent?.model
  const [sample, setSample] = useState<AgyAccountsState | null>(null)
  useEffect(() => {
    setSample(null)
    if (!isAntigravity || offline || !threadId || !model || open) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const read = async () => {
      const next = document.hidden ? null : await callAccounts('account/list', { monitorModel: model }).catch(() => null)
      if (active) {
        setSample(next)
        timer = setTimeout(read, 120_000)
      }
    }
    void read()
    return () => { active = false; clearTimeout(timer) }
  }, [callAccounts, isAntigravity, offline, threadId, model, open, metadata?.agent?.inputIssue])
  if (!isAntigravity) return null
  const warning = sample?.warning
  const status = sample?.recoveryStatus
  const notice = status === 'waiting' ? (zh ? '等待可用额度' : 'Waiting for quota')
    : status === 'restarting' ? (zh ? '正在换号续跑' : 'Resuming')
    : status === 'unconfirmed' ? (zh ? '续跑待确认' : 'Resume unconfirmed')
    : status === 'blocked' ? (zh ? '续跑已暂停' : 'Resume paused')
    : warning ? (zh ? (warning.window === 'weekly' ? '周额度剩余 ' : '5 小时额度剩余 ') :
        (warning.window === 'weekly' ? 'Weekly quota left ' : '5h quota left ')) + formatRemainingPercent(warning.remaining) : null


  const usedTokens = pressure?.pressureTokens
  const contextWindow = pressure?.contextWindow
  const hasContext = typeof usedTokens === 'number' && typeof contextWindow === 'number' && contextWindow > 0
  const contextPercent = hasContext ? Math.min(100, Math.max(0, Math.round((usedTokens / contextWindow) * 100))) : null
  const triggerLabel = contextPercent !== null
    ? `${contextPercent}%`
    : (zh ? '额度' : 'Quota')

  return <span ref={rootRef} className="hapi-agy-meter">
    <button
      type="button"
      className="hapi-agy-meter-trigger"
      data-agent-id="dsh.web.composer.agy-usage"
      aria-label={contextPercent !== null ? (zh ? `上下文已用 ${contextPercent}% 与账户额度` : `${contextPercent}% context used and account quota`) : (zh ? '查看 Antigravity 账户额度' : 'View Antigravity quota')}
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={() => setOpen(v => !v)}
    >
      <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
        <circle className="hapi-agy-meter-track" cx="7" cy="7" r={RADIUS}/>
        <circle
          className="hapi-agy-meter-fill"
          cx="7"
          cy="7"
          r={RADIUS}
          strokeDasharray={`${CIRCUMFERENCE * (contextPercent ?? 100) / 100} ${CIRCUMFERENCE}`}
          transform="rotate(-90 7 7)"
        />
      </svg>
      <span>{triggerLabel}</span>
      {notice && <strong role="status" style={{ color: 'var(--color-danger, #b24828)' }}>{notice}</strong>}
    </button>
    {open && createPortal(
      <div
        ref={panelRef}
        className="hapi-agy-meter-panel"
        style={position ?? { visibility: 'hidden', left: 0, top: 0 }}
        role="dialog"
        aria-label={zh ? '上下文与账户额度' : 'Context and account quota'}
      >
        {hasContext && contextPercent !== null && (
          <div className="hapi-agy-meter-context">
            <div className="hapi-agy-meter-header">
              <span className="hapi-agy-meter-headline">{zh ? '上下文已用' : 'Context used'}</span>
              <span className="hapi-agy-meter-percent">{contextPercent}%</span>
              <span className="hapi-agy-meter-figures">{`~${formatCompactTokens(usedTokens)} / ${formatCompactTokens(contextWindow)}`}</span>
            </div>
            <div className="hapi-agy-meter-bar">
              <div className="hapi-agy-meter-segment" style={{ width: `${contextPercent}%` }}/>
            </div>
          </div>
        )}
        <div className={hasContext ? 'hapi-agy-meter-quota hapi-agy-meter-divider' : 'hapi-agy-meter-quota'}>
          <div className="hapi-agy-meter-quota-head">
            <span className="hapi-agy-meter-quota-title">{zh ? 'Antigravity 额度' : 'Antigravity Quota'}{usage?.account && usage.account !== accounts?.effectiveEmail ? ` · ${usage.account}` : ''}</span>
            <button
              type="button"
              className="hapi-agy-meter-refresh"
              disabled={loading || offline}
              onClick={() => { void loadUsage(true) }}
            >
              {loading ? (zh ? '刷新中…' : 'Refreshing…') : (zh ? '刷新' : 'Refresh')}
            </button>
          </div>
          {accounts?.supported && accounts.accounts.length > 0 && (
            <div className="hapi-agy-meter-accounts">
              <label className="hapi-agy-meter-account-row">
                <span>{zh ? '本会话账号' : 'This conversation'}</span>
                <select
                  data-agent-id="dsh.web.composer.agy-account"
                  value={accounts.sessionEmail ?? ''}
                  disabled={accountBusy || offline}
                  onChange={event => { void selectAccount(event.target.value || null, true) }}
                >
                  <option value="">{zh ? `跟随默认（${accounts.defaultEmail ?? accounts.effectiveEmail ?? '—'}）` : `Use default (${accounts.defaultEmail ?? accounts.effectiveEmail ?? '—'})`}</option>
                  {accounts.accounts.map(email => <option key={email} value={email}>{email}</option>)}
                </select>
              </label>
              {threadId && accounts.accounts.length > 1 && <>
                <label className="hapi-agy-meter-account-row">
                  <span>{zh ? '额度耗尽后切换并续跑' : 'Switch and resume when quota runs out'}</span>
                  <select data-agent-id="dsh.web.composer.agy-fallback"
                    value={accounts.fallbackEmail ?? ''}
                    disabled={accountBusy || offline}
                    onChange={event => { void selectAccount(event.target.value || null, true, true) }}>
                    <option value="">{zh ? '不自动切换' : 'Do not switch automatically'}</option>
                    {accounts.accounts.filter(email => email !== accounts.effectiveEmail).map(email =>
                      <option key={email} value={email}>{email}</option>)}
                  </select>
                </label>
                {accounts.fallbackEmail && <p className="hapi-agy-meter-status">{zh ? '仅本会话。自动切换成功后，原账号会成为备用账号。' : 'Only this conversation. After an automatic switch, the previous account becomes the backup.'}</p>}
                {accounts.recoveryStatus === 'resumed' && <p className="hapi-agy-meter-status">{zh ? '已换号并提交续跑请求' : 'Switched accounts and submitted a continuation'}</p>}
              </>}
              <label className="hapi-agy-meter-account-row">
                <span>{zh ? '默认账号' : 'Default'}</span>
                <select
                  data-agent-id="dsh.web.composer.agy-default-account"
                  value={accounts.defaultEmail ?? ''}
                  disabled={accountBusy || offline}
                  onChange={event => { void selectAccount(event.target.value || null, false) }}
                >
                  <option value="">{zh ? '未设置（沿用当前登录）' : 'Not set (current sign-in)'}</option>
                  {accounts.accounts.map(email => <option key={email} value={email}>{email}</option>)}
                </select>
              </label>
              <p className="hapi-agy-meter-status">{zh ? '更换后，本会话空闲时会自动重启 agy 窗格并用新账号登录。' : 'After a change, this conversation restarts its agy pane with the new account when idle.'}</p>
            </div>
          )}
          {loading && !usage && <p className="hapi-agy-meter-status">{zh ? '正在读取额度…' : 'Loading quota…'}</p>}
          {error && <p className="hapi-agy-meter-error" role="alert">{error}</p>}
          {usage && usage.groups.map(group => (
            <div key={group.name} className="hapi-agy-meter-group">
              <div className="hapi-agy-meter-group-name">{groupLabel(group.name, zh)}</div>
              {group.buckets.map(bucket => {
                const remainPct = Math.round(bucket.remainingFraction * 100)
                const tone = remainPct <= 15 ? 'danger' : remainPct <= 35 ? 'warning' : 'ok'
                const reset = formatResetTime(bucket.resetTime, zh)
                return (
                  <div key={bucket.id} className="hapi-agy-meter-bucket">
                    <div className="hapi-agy-meter-bucket-row">
                      <span className="hapi-agy-meter-bucket-label">{bucketLabel(bucket, zh)}</span>
                      <span className="hapi-agy-meter-bucket-val" data-tone={tone}>{formatRemainingPercent(bucket.remainingFraction)}</span>
                    </div>
                    <div className="hapi-agy-meter-bar hapi-agy-meter-bar-sm">
                      <div className="hapi-agy-meter-segment" data-tone={tone} style={{ width: `${Math.max(bucket.remainingFraction > 0 ? 2 : 0, remainPct)}%` }}/>
                    </div>
                    {reset && <div className="hapi-agy-meter-reset">{reset}</div>}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      </div>,
      document.body,
    )}
  </span>
}

export function installAntigravityUsageMeter(ctx: Context, api: HhpiRemoteApi = ctx.remote.hhpi): () => void {
  return ctx.slots.inject('conversation.composer.dock', () =>
    ctx.slots.register(
      { name: 'conversation.composer.dock', id: 'hapi.antigravity-usage', order: 95 },
      (props: DockProps) => <AntigravityUsageMeter key={props.sessionId} ctx={ctx} api={api} props={props}/>,
    ),
  )
}
